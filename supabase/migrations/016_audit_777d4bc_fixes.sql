-- Migration 016: Remediation of Independent Audit Findings on 777d4bc
-- Forward-only migration (does NOT modify migrations 001–015).
-- Fixes:
--   R1/R4: Unresolved pre-014 broker_evidence_required buy references lock wash-sale checks
--          until authoritative broker CSV evidence is replayed and reconciled.
--   R1/R8: Pre-014 fee reconciliation replay preserves original manual fee derived from
--          unreconciled 013 total_amount (2 @ $10, $0 -> $21 broker -> $0 manual replay = no-op).
--   R2:    Phantom lot_sale_allocations attached to non-sell/missing transactions are flagged
--          as orphan_history by audit_symbol_fifo_readonly and excluded from wash-sale locks.
--   R13:   import_robinhood_csv stores authoritative ABS(v_amount) on buys/sells so replay
--          checks match accepted broker proceeds (e.g. $10.01 sell cash).

-- ---------------------------------------------------------------------------
-- 1. R2: Audit phantom lot_sale_allocations (attached to buy/missing txs)
-- ---------------------------------------------------------------------------

-- Distribute actual net cash by differencing rounded balances. The last lot
-- absorbs any rounding residual, so proceeds always sum to the transaction.
CREATE OR REPLACE FUNCTION private.rebuild_symbol_fifo_internal(
    p_user_id uuid,
    p_symbol text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_sale record;
    v_lot record;
    v_avail numeric(18, 8);
    v_remaining numeric(18, 8);
    v_take numeric(18, 8);
    v_new_rem numeric(18, 8);
    v_lot_orig numeric(18, 8);
    v_alloc_acq_fee numeric(18, 6);
    v_lot_cost numeric(18, 6);
    v_lot_proceeds numeric(18, 6);
    v_lot_pnl numeric(18, 6);
    v_total_realized numeric(18, 6);
    v_allocated_sum numeric(18, 8);
    v_sale_date date;
BEGIN
    -- Lock all lots for this owner + symbol before resetting
    PERFORM 1
    FROM public.portfolio_lots
    WHERE user_id = p_user_id AND symbol = p_symbol
    FOR UPDATE;

    -- Remove prior FIFO sale allocations for this symbol
    DELETE FROM public.lot_sale_allocations a
    USING public.portfolio_lots l
    WHERE a.lot_id = l.id
      AND l.user_id = p_user_id
      AND l.symbol = p_symbol
      AND a.user_id = p_user_id AND a.symbol = p_symbol;

    -- Reset all lots back to their immutable original_shares
    UPDATE public.portfolio_lots
    SET shares = COALESCE(original_shares, shares),
        status = 'open',
        updated_at = NOW()
    WHERE user_id = p_user_id AND symbol = p_symbol;

    -- Replay every sell transaction strictly chronologically with deterministic tie-breakers
    FOR v_sale IN
        SELECT id, shares, price, total_amount, COALESCE(fees, 0) AS fees, executed_at, external_ref
        FROM public.transactions
        WHERE user_id = p_user_id
          AND symbol = p_symbol
          AND action = 'sell'
        ORDER BY (executed_at AT TIME ZONE 'UTC')::date ASC,
                 execution_seq ASC,
                 executed_at ASC,
                 COALESCE(external_ref, '') ASC
    LOOP
        v_sale_date := (v_sale.executed_at AT TIME ZONE 'UTC')::date;

        SELECT COALESCE(SUM(shares), 0) INTO v_avail
        FROM public.portfolio_lots
        WHERE user_id = p_user_id
          AND symbol = p_symbol
          AND status IN ('open', 'partial')
          AND shares > 0
          AND purchase_date <= v_sale_date;

        IF v_avail < v_sale.shares THEN
            RAISE EXCEPTION 'Historical FIFO rebuild failed for % on %: sell of % shares exceeds available % shares acquired on or before %.',
                p_symbol, v_sale_date, v_sale.shares, v_avail, v_sale_date;
        END IF;

        v_remaining := v_sale.shares;
        v_total_realized := 0;

        FOR v_lot IN
            SELECT id, shares, COALESCE(original_shares, shares) AS orig_shares,
                   entry_price, COALESCE(acquisition_fees, 0) AS acq_fees, purchase_date
            FROM public.portfolio_lots
            WHERE user_id = p_user_id
              AND symbol = p_symbol
              AND status IN ('open', 'partial')
              AND shares > 0
              AND purchase_date <= v_sale_date
            ORDER BY purchase_date ASC,
                     execution_seq ASC,
                     entry_price ASC,
                     COALESCE(manual_ref, csv_ref, external_ref, '') ASC
            FOR UPDATE
        LOOP
            EXIT WHEN v_remaining = 0;

            v_take := LEAST(v_lot.shares, v_remaining);
            v_new_rem := v_lot.shares - v_take;
            v_lot_orig := GREATEST(v_lot.orig_shares, v_lot.shares);
            v_alloc_acq_fee := CASE
                WHEN v_lot_orig > 0 THEN v_lot.acq_fees * (v_take / v_lot_orig)
                ELSE 0
            END;
            v_lot_cost := (v_take * v_lot.entry_price) + v_alloc_acq_fee;
            v_lot_proceeds := round(v_sale.total_amount * (v_remaining / v_sale.shares), 4)
                    - round(v_sale.total_amount * ((v_remaining - v_take) / v_sale.shares), 4);
            v_lot_pnl := v_lot_proceeds - v_lot_cost;
            v_total_realized := v_total_realized + v_lot_pnl;

            UPDATE public.portfolio_lots
            SET shares = v_new_rem,
                status = CASE WHEN v_new_rem = 0 THEN 'closed' ELSE 'partial' END,
                updated_at = NOW()
            WHERE id = v_lot.id;

            INSERT INTO public.lot_sale_allocations (
                user_id, lot_id, transaction_id, symbol,
                shares_sold, cost_basis, proceeds, realized_pnl, sold_date, is_long_term
            ) VALUES (
                p_user_id, v_lot.id, v_sale.id, p_symbol,
                v_take, ROUND(v_lot_cost, 4), ROUND(v_lot_proceeds, 4), ROUND(v_lot_pnl, 4),
                v_sale_date, public.is_long_term_eligible(v_lot.purchase_date, v_sale_date)
            );

            v_remaining := v_remaining - v_take;
        END LOOP;

        SELECT COALESCE(SUM(shares_sold), 0) INTO v_allocated_sum
        FROM public.lot_sale_allocations
        WHERE transaction_id = v_sale.id;

        IF v_remaining <> 0 OR v_allocated_sum <> v_sale.shares THEN
            RAISE EXCEPTION 'Historical FIFO rebuild invariant failed for % on %: sold %, allocated %, residual %.',
                p_symbol, v_sale_date, v_sale.shares, v_allocated_sum, v_remaining;
        END IF;

        UPDATE public.transactions
        SET realized_pnl = ROUND(v_total_realized, 2)
        WHERE id = v_sale.id;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION private.audit_symbol_fifo_readonly(
    p_user_id uuid,
    p_symbol text
)
RETURNS TABLE (
    symbol text,
    status text,
    sales_count integer,
    mismatched_sales integer,
    inventory_mismatches integer,
    details jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_sales_count integer := 0;
    v_mismatched_sales integer := 0;
    v_inv_mismatches integer := 0;
    v_phantom_allocs integer := 0;
    v_incomplete boolean := false;
    v_ambiguous boolean := false;
    v_corp_action boolean := false;
    v_incomplete_msg text := NULL;
    v_lot_ids uuid[] := ARRAY[]::uuid[];
    v_lot_rem numeric(18, 8)[] := ARRAY[]::numeric(18, 8)[];
    v_lot_orig numeric(18, 8)[] := ARRAY[]::numeric(18, 8)[];
    v_lot_price numeric(14, 4)[] := ARRAY[]::numeric(14, 4)[];
    v_lot_fees numeric(14, 4)[] := ARRAY[]::numeric(14, 4)[];
    v_lot_pdate date[] := ARRAY[]::date[];
    v_lot_stored numeric(18, 8)[] := ARRAY[]::numeric(18, 8)[];
    v_lot record;
    v_sale record;
    v_sale_date date;
    v_avail numeric(18, 8);
    v_remaining numeric(18, 8);
    v_take numeric(18, 8);
    v_lot_cost numeric(18, 6);
    v_lot_proceeds numeric(18, 6);
    v_lot_pnl numeric(18, 6);
    v_total_realized numeric(18, 6);
    v_i integer;
    v_n integer := 0;
    v_alloc_count integer;
    v_alloc_pnl_sum numeric(18, 4);
    v_expected_count integer;
    v_wrong_allocation boolean;
    v_mismatches jsonb := '[]'::jsonb;
    v_loss_dates date[] := '{}';
BEGIN
    -- Inspect all three endpoints. A foreign allocation can otherwise be
    -- invisible to the owner while still being deleted by a definer rebuild.
    SELECT count(*) INTO v_phantom_allocs
    FROM public.lot_sale_allocations a
    LEFT JOIN public.transactions t ON t.id = a.transaction_id
    LEFT JOIN public.portfolio_lots l ON l.id = a.lot_id
    WHERE ((a.user_id = p_user_id AND a.symbol = p_symbol)
        OR (t.user_id = p_user_id AND t.symbol = p_symbol)
        OR (l.user_id = p_user_id AND l.symbol = p_symbol))
      AND (t.action IS DISTINCT FROM 'sell'
        OR (t.user_id, t.symbol) IS DISTINCT FROM (a.user_id, a.symbol)
        OR (l.user_id, l.symbol) IS DISTINCT FROM (a.user_id, a.symbol)
        OR a.sold_date IS DISTINCT FROM (t.executed_at AT TIME ZONE 'UTC')::date
        OR a.sold_date < l.purchase_date
        OR a.shares_sold > t.shares OR a.shares_sold > l.original_shares);

    -- Flag corporate-action notes or same-day ambiguous ordering
    SELECT EXISTS (
        SELECT 1
        FROM public.transactions t
        WHERE t.user_id = p_user_id
          AND t.symbol = p_symbol
          AND COALESCE(t.notes, '') ~* '(split|reverse split|merger|spinoff|spin-off|corporate action)'
    ) OR EXISTS (
        SELECT 1 FROM public.portfolio_lots l WHERE l.user_id = p_user_id AND l.symbol = p_symbol
          AND l.notes ~* '(split|merger|spinoff|spin-off|corporate action)'
    ) INTO v_corp_action;

    SELECT EXISTS (
        SELECT 1
        FROM public.portfolio_lots l
        WHERE l.user_id = p_user_id
          AND l.symbol = p_symbol
        GROUP BY l.purchase_date, l.execution_seq
        HAVING COUNT(*) > 1
    ) OR EXISTS (
        SELECT 1 FROM public.transactions t WHERE t.user_id = p_user_id AND t.symbol = p_symbol
          AND t.action = 'sell' GROUP BY (t.executed_at AT TIME ZONE 'UTC')::date, t.execution_seq
        HAVING count(*) > 1
    ) INTO v_ambiguous;

    -- Load lots in exact deterministic FIFO order into in-memory arrays (ZERO table mutations!)
    FOR v_lot IN
        SELECT l.id,
               COALESCE(l.original_shares, l.shares) AS orig_shares,
               l.shares AS stored_shares,
               l.entry_price,
               COALESCE(l.acquisition_fees, 0) AS acq_fees,
               l.purchase_date
        FROM public.portfolio_lots l
        WHERE l.user_id = p_user_id
          AND l.symbol = p_symbol
        ORDER BY l.purchase_date ASC,
                 l.execution_seq ASC,
                 l.entry_price ASC,
                 COALESCE(l.manual_ref, l.csv_ref, l.external_ref, '') ASC
    LOOP
        v_n := v_n + 1;
        v_lot_ids := array_append(v_lot_ids, v_lot.id);
        v_lot_rem := array_append(v_lot_rem, v_lot.orig_shares);
        v_lot_orig := array_append(v_lot_orig, v_lot.orig_shares);
        v_lot_price := array_append(v_lot_price, v_lot.entry_price);
        v_lot_fees := array_append(v_lot_fees, v_lot.acq_fees);
        v_lot_pdate := array_append(v_lot_pdate, v_lot.purchase_date);
        v_lot_stored := array_append(v_lot_stored, v_lot.stored_shares);
    END LOOP;

    FOR v_sale IN
        SELECT t.id, t.shares, t.price, t.total_amount, COALESCE(t.fees, 0) AS fees, t.realized_pnl, t.executed_at, t.external_ref
        FROM public.transactions t
        WHERE t.user_id = p_user_id
          AND t.symbol = p_symbol
          AND t.action = 'sell'
        ORDER BY (t.executed_at AT TIME ZONE 'UTC')::date ASC,
                 t.execution_seq ASC,
                 t.executed_at ASC,
                 COALESCE(t.external_ref, '') ASC
    LOOP
        v_sales_count := v_sales_count + 1;
        v_sale_date := (v_sale.executed_at AT TIME ZONE 'UTC')::date;

        v_avail := 0;
        FOR v_i IN 1..v_n LOOP
            IF v_lot_pdate[v_i] <= v_sale_date AND v_lot_rem[v_i] > 0 THEN
                v_avail := v_avail + v_lot_rem[v_i];
            END IF;
        END LOOP;

        IF v_avail < v_sale.shares THEN
            v_incomplete := true;
            v_incomplete_msg := format(
                'Sell of %s shares on %s exceeds available %s shares acquired on/before %s.',
                v_sale.shares, v_sale_date, v_avail, v_sale_date
            );
            EXIT;
        END IF;

        v_remaining := v_sale.shares;
        v_total_realized := 0;
        v_expected_count := 0;
        v_wrong_allocation := false;

        FOR v_i IN 1..v_n LOOP
            EXIT WHEN v_remaining = 0;
            IF v_lot_pdate[v_i] <= v_sale_date AND v_lot_rem[v_i] > 0 THEN
                v_take := LEAST(v_lot_rem[v_i], v_remaining);
                v_lot_rem[v_i] := v_lot_rem[v_i] - v_take;
                v_lot_cost := (v_take * v_lot_price[v_i]) + CASE
                    WHEN v_lot_orig[v_i] > 0 THEN v_lot_fees[v_i] * (v_take / v_lot_orig[v_i])
                    ELSE 0
                END;
                v_lot_proceeds := round(v_sale.total_amount * (v_remaining / v_sale.shares), 4)
                    - round(v_sale.total_amount * ((v_remaining - v_take) / v_sale.shares), 4);
                v_lot_pnl := v_lot_proceeds - v_lot_cost;
                v_total_realized := v_total_realized + v_lot_pnl;
                v_expected_count := v_expected_count + 1;
                IF NOT EXISTS (
                    SELECT 1 FROM public.lot_sale_allocations a
                    WHERE a.transaction_id = v_sale.id AND a.lot_id = v_lot_ids[v_i]
                      AND a.user_id = p_user_id AND a.symbol = p_symbol
                      AND a.shares_sold = v_take AND a.cost_basis = round(v_lot_cost, 4)
                      AND a.proceeds = round(v_lot_proceeds, 4) AND a.realized_pnl = round(v_lot_pnl, 4)
                      AND a.sold_date = v_sale_date
                      AND a.is_long_term = public.is_long_term_eligible(v_lot_pdate[v_i], v_sale_date)
                ) THEN
                    v_wrong_allocation := true;
                ELSIF round(v_lot_pnl, 4) < 0 THEN
                    v_loss_dates := array_append(v_loss_dates, v_sale_date);
                END IF;
                v_remaining := v_remaining - v_take;
            END IF;
        END LOOP;

        SELECT COUNT(*), COALESCE(SUM(realized_pnl), 0)
        INTO v_alloc_count, v_alloc_pnl_sum
        FROM public.lot_sale_allocations
        WHERE transaction_id = v_sale.id;

        IF v_alloc_count > v_expected_count THEN
            v_phantom_allocs := v_phantom_allocs + v_alloc_count - v_expected_count;
        END IF;
        IF v_sale.realized_pnl IS DISTINCT FROM ROUND(v_total_realized, 2)
           OR v_wrong_allocation OR v_alloc_count <> v_expected_count
           OR ABS(v_alloc_pnl_sum - ROUND(v_total_realized, 4)) > 0.01
        THEN
            v_mismatched_sales := v_mismatched_sales + 1;
            v_mismatches := v_mismatches || jsonb_build_object(
                'transaction_id', v_sale.id,
                'sale_date', v_sale_date,
                'stored_pnl', v_sale.realized_pnl,
                'expected_pnl', ROUND(v_total_realized, 2),
                'allocations_count', v_alloc_count
            );
        END IF;
    END LOOP;

    IF NOT v_incomplete THEN
        FOR v_i IN 1..v_n LOOP
            IF v_lot_stored[v_i] IS DISTINCT FROM v_lot_rem[v_i] THEN
                v_inv_mismatches := v_inv_mismatches + 1;
            END IF;
        END LOOP;
    END IF;

    RETURN QUERY SELECT
        p_symbol,
        CASE
            WHEN v_incomplete THEN 'incomplete_history'
            WHEN v_phantom_allocs > 0 OR EXISTS (
        SELECT 1 FROM public.portfolio_lots l
        WHERE l.user_id = p_user_id AND l.symbol = p_symbol AND
          (SELECT count(*) FROM public.transactions b WHERE b.user_id = l.user_id
           AND b.lot_id = l.id AND b.action = 'buy' AND b.symbol = l.symbol
           AND b.shares = l.original_shares AND b.price = l.entry_price
           AND (b.executed_at AT TIME ZONE 'UTC')::date = l.purchase_date) <> 1
    ) OR EXISTS (
        SELECT 1 FROM public.transactions b WHERE b.user_id = p_user_id AND b.symbol = p_symbol
          AND b.action = 'buy' AND NOT EXISTS (SELECT 1 FROM public.portfolio_lots l
            WHERE l.id = b.lot_id AND l.user_id = b.user_id AND l.symbol = b.symbol)
    ) THEN 'orphan_history'
            WHEN EXISTS (
        SELECT 1 FROM public.transactions b
        WHERE b.user_id = p_user_id AND b.symbol = p_symbol AND b.action = 'buy'
          AND split_part(b.external_ref, '#', 1) ~ '^rh:[0-9-]+:buy:[A-Z0-9.-]+:[0-9.]+:[0-9.]+:[0-9.]+$'
          AND (split_part(b.external_ref, ':', 6)::numeric <> b.price OR
               split_part(split_part(b.external_ref, '#', 1), ':', 7)::numeric <> b.total_amount)
    ) THEN 'broker_evidence_required'
            WHEN v_corp_action THEN 'corporate_action_flagged'
            WHEN v_ambiguous THEN 'ambiguous_ordering'
            WHEN v_mismatched_sales > 0 OR v_inv_mismatches > 0 THEN 'needs_repair'
            ELSE 'ok'
        END,
        v_sales_count,
        v_mismatched_sales,
        v_inv_mismatches,
        jsonb_build_object(
            'incomplete_reason', v_incomplete_msg,
            'phantom_allocations', v_phantom_allocs,
            'verified_loss_dates', v_loss_dates,
            'corporate_action_flagged', v_corp_action,
            'ambiguous_ordering', v_ambiguous,
            'sale_mismatches', v_mismatches
        );
END;
$$;

CREATE OR REPLACE FUNCTION public.dry_run_historical_fifo_audit()
RETURNS TABLE (
    symbol text,
    status text,
    sales_count integer,
    mismatched_sales integer,
    inventory_mismatches integer,
    details jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_sym record;
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RETURN;
    END IF;

    FOR v_sym IN
        SELECT DISTINCT sym FROM (
            SELECT UPPER(t.symbol) AS sym
            FROM public.transactions t
            WHERE t.user_id = v_uid
              AND t.action IN ('buy', 'sell')
            UNION
            SELECT UPPER(l.symbol) FROM public.portfolio_lots l WHERE l.user_id = v_uid
            UNION
            SELECT UPPER(a.symbol) AS sym
            FROM public.lot_sale_allocations a
            WHERE a.user_id = v_uid
              AND a.symbol IS NOT NULL
        ) s
        ORDER BY 1 ASC
    LOOP
        RETURN QUERY SELECT * FROM private.audit_owner_symbol_fifo_readonly(v_sym.sym);
    END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. R1/R4 & R2: Fail-closed wash-sale locks (ignore phantom non-sell allocs,
--    include unresolved broker_evidence_required buy references!)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_active_wash_sale_locks(
    p_as_of date DEFAULT (NOW() AT TIME ZONE 'America/New_York')::date
)
RETURNS TABLE (
    symbol text,
    latest_loss_date date,
    clear_date date
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
    -- Only matching FIFO legs can establish a loss, even when the same
    -- transaction also has spurious allocations. Limit audits to candidates.
    WITH candidates AS (
        SELECT DISTINCT a.symbol
        FROM public.lot_sale_allocations a
        WHERE private.is_owner() AND a.user_id = auth.uid()
          AND a.realized_pnl < 0 AND a.sold_date BETWEEN p_as_of - 30 AND p_as_of
    ), lot_losses AS (
        SELECT c.symbol, d.loss_date::date
        FROM candidates c
        CROSS JOIN LATERAL private.audit_owner_symbol_fifo_readonly(c.symbol) f
        CROSS JOIN LATERAL jsonb_array_elements_text(f.details->'verified_loss_dates') d(loss_date)
        WHERE d.loss_date::date BETWEEN p_as_of - 30 AND p_as_of
    ),
    legacy_tx_losses AS (
        SELECT UPPER(t.symbol) AS symbol, (t.executed_at AT TIME ZONE 'UTC')::date AS loss_date
        FROM public.transactions t
        WHERE private.is_owner()
          AND t.user_id = auth.uid()
          AND t.action = 'sell'
          AND t.symbol IS NOT NULL
          AND (t.realized_pnl IS NULL OR t.realized_pnl < 0)
          AND (t.executed_at AT TIME ZONE 'UTC')::date <= p_as_of
          AND (p_as_of - (t.executed_at AT TIME ZONE 'UTC')::date) <= 30
          AND (t.realized_pnl < 0 OR NOT EXISTS (
              SELECT 1 FROM public.lot_sale_allocations a WHERE a.transaction_id = t.id
                AND a.user_id = t.user_id AND a.symbol = t.symbol
          ))
    ),
    unresolved_broker_evidence AS (
        -- R1/R4: Unresolved pre-014 broker reconciliation may conceal a realized loss.
        -- Fail closed and block purchases of this symbol until authoritative CSV evidence is replayed.
        SELECT UPPER(b.symbol) AS symbol, NULL::date AS loss_date
        FROM public.transactions b
        WHERE private.is_owner()
          AND b.user_id = auth.uid()
          AND b.action = 'buy'
          AND b.symbol IS NOT NULL
          AND split_part(COALESCE(b.external_ref, ''), '#', 1) ~ '^rh:[0-9-]+:buy:[A-Z0-9.-]+:[0-9.]+:[0-9.]+:[0-9.]+$'
          AND (
              split_part(b.external_ref, ':', 6)::numeric <> b.price
              OR split_part(split_part(b.external_ref, '#', 1), ':', 7)::numeric <> b.total_amount
          )
        GROUP BY UPPER(b.symbol)
    ),
    combined AS (
        SELECT symbol, loss_date FROM lot_losses
        UNION ALL
        SELECT symbol, loss_date FROM legacy_tx_losses
        UNION ALL
        SELECT symbol, loss_date FROM unresolved_broker_evidence
    )
    SELECT
        symbol,
        -- NULL identifies unresolved evidence without inventing a sale.
        -- Older clients still receive a rolling future eligibility boundary.
        CASE WHEN bool_or(loss_date IS NULL) THEN NULL ELSE max(loss_date) END,
        CASE WHEN bool_or(loss_date IS NULL) THEN p_as_of + 31 ELSE max(loss_date) + 31 END
    FROM combined
    GROUP BY symbol
    ORDER BY symbol ASC;
$$;

-- ---------------------------------------------------------------------------
-- 3. R1/R8 & R13: Restore original manual fee on pre-014 replay + store exact
--    ABS(v_amount) cash proceeds on sell/buy inserts so replays never conflict
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.import_robinhood_csv(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_today_et date := (NOW() AT TIME ZONE 'America/New_York')::date;
    v_row jsonb;
    v_ext_ref text;
    v_legacy_ref text;
    v_existing_tx record;
    v_symbol text;
    v_action text;
    v_date date;
    v_shares numeric(18, 8);
    v_price numeric(14, 4);
    v_amount numeric(14, 2);
    v_fees numeric(14, 4);
    v_expected_cash numeric(18, 6);
    v_sleeve text;
    v_desc text;
    v_trans_code text;
    v_lot_id uuid;
    v_tx_id uuid;
    v_match_count integer;
    v_existing_lot record;
    v_max_sell_date date;
    v_seq bigint;
    v_avail numeric(18, 8);
    v_remaining numeric(18, 8);
    v_lot record;
    v_take numeric(18, 8);
    v_new_rem numeric(18, 8);
    v_lot_orig numeric(18, 8);
    v_alloc_acq_fee numeric(18, 6);
    v_lot_cost numeric(18, 6);
    v_lot_proceeds numeric(18, 6);
    v_lot_pnl numeric(18, 6);
    v_total_realized numeric(18, 6);
    v_allocated_sum numeric(18, 8);
    v_buys_added integer := 0;
    v_sells_added integer := 0;
    v_divs_added integer := 0;
    v_reconciled integer := 0;
    v_symbols_to_rebuild text[] := ARRAY[]::text[];
    v_sym_rebuild text;
    v_skipped integer := 0;
    v_shares_match boolean;
    v_price_match boolean;
    v_orig_manual_fee numeric(14, 4);
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the portfolio owner can import real brokerage transactions.';
    END IF;

    IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
        RAISE EXCEPTION 'p_rows must be a JSON array of parsed transactions.';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || v_uid::text));

    FOR v_row IN
        SELECT elem
        FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(elem, ord)
        ORDER BY
            (elem->>'activityDate')::date ASC,
            CASE LOWER(COALESCE(elem->>'action', ''))
                WHEN 'buy' THEN 1
                WHEN 'dividend' THEN 2
                WHEN 'sell' THEN 3
                ELSE 4
            END ASC,
            COALESCE(NULLIF(elem->>'rowOrder', '')::bigint, ord) ASC,
            COALESCE(elem->>'externalRef', '') ASC
    LOOP
        v_ext_ref := NULLIF(TRIM(COALESCE(v_row->>'externalRef', '')), '');
        v_legacy_ref := NULLIF(TRIM(COALESCE(v_row->>'legacyRef', '')), '');
        v_symbol := UPPER(TRIM(COALESCE(v_row->>'symbol', '')));
        v_action := LOWER(TRIM(COALESCE(v_row->>'action', '')));
        v_date := (v_row->>'activityDate')::date;
        v_shares := COALESCE((v_row->>'shares')::numeric(18, 8), 0);
        v_price := COALESCE((v_row->>'price')::numeric(14, 4), 0);
        v_amount := COALESCE((v_row->>'amount')::numeric(14, 2), 0);
        v_fees := COALESCE((v_row->>'fees')::numeric(14, 4), 0);
        v_desc := COALESCE(v_row->>'description', '');
        v_trans_code := UPPER(COALESCE(v_row->>'transCode', v_action));

        IF v_ext_ref IS NULL OR v_symbol = '' OR v_date IS NULL THEN
            RAISE EXCEPTION 'Invalid CSV row: missing externalRef, symbol, or activityDate.';
        END IF;

        -- R7: Reject future execution dates using America/New_York market calendar
        IF v_date > v_today_et THEN
            RAISE EXCEPTION 'Future execution date % for % exceeds current market date % (America/New_York). Keep planned orders separate from confirmed fills.',
                v_date, v_symbol, v_today_et;
        END IF;

        IF jsonb_typeof(v_row->'amount') IS DISTINCT FROM 'number'
           OR (v_action IN ('buy','sell') AND
               (jsonb_typeof(v_row->'price') IS DISTINCT FROM 'number'
                OR jsonb_typeof(v_row->'shares') IS DISTINCT FROM 'number'))
           OR (v_action = 'dividend' AND v_amount = 0)
           OR jsonb_typeof(v_row->'symbol') IS DISTINCT FROM 'string'
           OR v_symbol = 'CASH' OR trim(v_row->>'symbol') COLLATE "C" !~ '^[A-Za-z0-9]+([.-][A-Za-z0-9]+)*$' THEN
            RAISE EXCEPTION 'Invalid CSV economics or symbol for % on %', v_symbol, v_date;
        END IF;
        IF v_action IN ('buy','sell') AND v_fees > greatest(5, v_shares*v_price*0.05) THEN
            RAISE EXCEPTION 'CSV fee exceeds reconciliation tolerance for %', v_symbol;
        END IF;
        IF v_fees < 0 THEN
            RAISE EXCEPTION 'Invalid negative fees (%) for % on %.', v_fees, v_symbol, v_date;
        END IF;

        IF v_symbol IN ('SGOV', 'SHV', 'BIL', 'USFR', 'TFLO') THEN
            v_sleeve := 'reserve';
        ELSIF v_symbol IN ('VOO', 'VXUS', 'SCHD', 'QQQM', 'SPY', 'VTI', 'QQQ') THEN
            v_sleeve := 'core';
        ELSE
            v_sleeve := LOWER(COALESCE(NULLIF(v_row->>'sleeve', ''), 'satellite'));
            IF v_sleeve NOT IN ('core', 'satellite', 'reserve') THEN
                v_sleeve := 'satellite';
            END IF;
        END IF;

        -- R13: Strict SQL trade cash-equation validation (within documented $0.05 rounding tolerance)
        IF v_action = 'buy' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid buy row for %: shares and price must be strictly positive.', v_symbol;
            END IF;
            v_expected_cash := (v_shares * v_price) + v_fees;
            IF ABS(v_amount) <= 0 OR ABS(ABS(v_amount) - v_expected_cash) > 0.05 THEN
                RAISE EXCEPTION 'Invalid buy cash amount for % on %: net cash ($%) disagrees with shares × price + fees ($%) beyond $0.05 tolerance.',
                    v_symbol, v_date, ABS(v_amount), ROUND(v_expected_cash, 2);
            END IF;
        ELSIF v_action = 'sell' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid sell row for %: shares and price must be strictly positive.', v_symbol;
            END IF;
            v_expected_cash := (v_shares * v_price) - v_fees;
            IF v_expected_cash < 0 OR ABS(v_amount) <= 0 OR ABS(ABS(v_amount) - v_expected_cash) > 0.05 THEN
                RAISE EXCEPTION 'Invalid sell cash amount for % on %: net proceeds ($%) disagree with shares × price - fees ($%) beyond $0.05 tolerance.',
                    v_symbol, v_date, ABS(v_amount), ROUND(v_expected_cash, 2);
            END IF;
        END IF;

        -- 1. Check exact external_ref match (E10, E11, E12, R1, R8)
        SELECT id, lot_id, external_ref, executed_at, symbol, action, COALESCE(shares, 0) AS shares, COALESCE(price, 0) AS price,
               COALESCE(total_amount, 0) AS total_amount, COALESCE(fees, 0) AS fees,
               legacy_ref
        INTO v_existing_tx
        FROM public.transactions
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR legacy_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            v_shares_match := CASE
                WHEN v_existing_tx.legacy_ref LIKE 'rh:%' THEN ABS(v_existing_tx.shares - v_shares) <= 0.0000005
                ELSE v_existing_tx.shares = v_shares
            END;
            v_price_match := v_existing_tx.price = v_price;

            -- 014/015 rounded proceeds to the trade equation. Only an exact
            -- stored parser reference can prove the previously accepted cash.
            IF v_action = 'sell' AND v_existing_tx.action = 'sell'
               AND v_existing_tx.external_ref = v_ext_ref
               AND v_existing_tx.symbol = v_symbol AND v_existing_tx.shares = v_shares
               AND (v_existing_tx.executed_at AT TIME ZONE 'UTC')::date = v_date
               AND v_existing_tx.price = v_price AND v_existing_tx.fees = v_fees
               AND v_existing_tx.total_amount = round(v_expected_cash, 2)
               AND v_existing_tx.total_amount <> abs(v_amount)
               AND split_part(v_ext_ref, '#', 1) = concat_ws(':', 'rh', v_date, 'sell', v_symbol,
                   v_shares::text, v_price::text, abs(v_amount)::text) THEN
                UPDATE public.transactions SET total_amount = abs(v_amount) WHERE id = v_existing_tx.id;
                v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
                v_reconciled := v_reconciled + 1;
                CONTINUE;
            END IF;

            -- A pre-014 reconciliation can retain manual economics (price or total_amount) under a broker reference.
            -- Require the stored parser-generated reference to attest the entire incoming trade.
            IF v_action = 'buy' AND v_existing_tx.action = 'buy'
               AND v_existing_tx.symbol = v_symbol AND v_existing_tx.shares = v_shares
               AND (v_existing_tx.executed_at AT TIME ZONE 'UTC')::date = v_date
               AND split_part(v_ext_ref, '#', 1) = concat_ws(':', 'rh', v_date, 'buy', v_symbol,
                   v_shares::text, v_price::text, abs(v_amount)::text)
               AND v_fees = (CASE WHEN abs(v_amount) - v_shares*v_price > 0.005
                   THEN round(abs(v_amount) - v_shares*v_price, 4) ELSE 0 END)
               AND (v_existing_tx.price <> v_price OR v_existing_tx.total_amount <> abs(v_amount))
               AND EXISTS (SELECT 1 FROM public.portfolio_lots l WHERE l.id = v_existing_tx.lot_id
                   AND l.user_id = v_uid AND l.symbol = v_symbol AND l.csv_ref = v_ext_ref
                   AND l.original_shares = v_shares AND l.purchase_date = v_date
                   AND abs(l.entry_price - v_price) <= 0.01)
               AND v_existing_tx.external_ref = v_ext_ref
               AND (SELECT count(*) FROM public.transactions WHERE lot_id = v_existing_tx.lot_id
                    AND action = 'buy') = 1 THEN
                -- R1/R8: Migration 013 bumped fees without updating total_amount, so Migration 014
                -- backfilled reconciled_manual_fees with the broker fee. Recover original manual fee from
                -- stored pre-014 total_amount so replaying the original manual ref succeeds as a no-op!
                v_orig_manual_fee := CASE
                    WHEN v_existing_tx.total_amount < abs(v_amount)
                         AND v_existing_tx.total_amount >= ROUND(v_existing_tx.shares * v_existing_tx.price, 2)
                    THEN ROUND(v_existing_tx.total_amount - (v_existing_tx.shares * v_existing_tx.price), 4)
                    ELSE NULL
                END;

                UPDATE public.portfolio_lots
                SET reconciled_manual_price = CASE
                        WHEN manual_ref IS NOT NULL THEN COALESCE(reconciled_manual_price, entry_price)
                        ELSE reconciled_manual_price
                    END,
                    reconciled_manual_fees = CASE
                        WHEN manual_ref IS NOT NULL AND v_orig_manual_fee IS NOT NULL
                             AND COALESCE(reconciled_manual_fees, COALESCE(acquisition_fees, 0)) = v_existing_tx.fees
                        THEN v_orig_manual_fee
                        WHEN manual_ref IS NOT NULL THEN COALESCE(reconciled_manual_fees, COALESCE(acquisition_fees, 0))
                        ELSE reconciled_manual_fees
                    END,
                    entry_price = v_price,
                    acquisition_fees = v_fees,
                    updated_at = NOW()
                WHERE id = v_existing_tx.lot_id;
                UPDATE public.transactions SET price = v_price, fees = v_fees, total_amount = abs(v_amount)
                WHERE id = v_existing_tx.id;
                v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
                v_reconciled := v_reconciled + 1;
                CONTINUE;
            END IF;
            IF (v_existing_tx.executed_at AT TIME ZONE 'UTC')::date IS DISTINCT FROM v_date
               OR v_existing_tx.symbol <> v_symbol
               OR v_existing_tx.action <> v_action
               OR (v_action IN ('buy', 'sell') AND (
                    NOT v_shares_match
                    OR NOT v_price_match
                    OR v_existing_tx.fees <> v_fees
                    OR v_existing_tx.total_amount <> ABS(v_amount)
               ))
               OR (v_action = 'dividend' AND v_existing_tx.total_amount <> v_amount)
            THEN
                RAISE EXCEPTION 'Conflicting correction detected for existing reference % (% %): stored data differs from incoming CSV row. Reconcile manually instead of overwriting.',
                    v_ext_ref, v_symbol, v_action;
            END IF;
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        -- 2. E9 & E10: Backward-compatible pre-010 6-decimal / legacy dividend match
        IF v_legacy_ref IS NOT NULL AND v_legacy_ref <> v_ext_ref THEN
            SELECT id, lot_id, executed_at, fees, symbol, action, COALESCE(shares, 0) AS shares,
                   COALESCE(price, 0) AS price, COALESCE(total_amount, 0) AS total_amount
            INTO v_existing_tx
            FROM public.transactions
            WHERE user_id = v_uid
              AND external_ref = v_legacy_ref
              AND legacy_ref IS NULL
            LIMIT 1
            FOR UPDATE;

            IF FOUND THEN
                IF v_existing_tx.symbol <> v_symbol OR v_existing_tx.action <> v_action
                   OR (v_existing_tx.executed_at AT TIME ZONE 'UTC')::date <> v_date
                   OR abs(v_existing_tx.shares - v_shares) > 0.0000005
                   OR v_existing_tx.price <> v_price OR coalesce(v_existing_tx.fees, 0) <> v_fees
                   OR v_existing_tx.total_amount <> (CASE WHEN v_action = 'dividend' THEN v_amount ELSE abs(v_amount) END)
                THEN RAISE EXCEPTION 'Conflicting legacy reference %', v_legacy_ref; END IF;
                UPDATE public.transactions
                SET external_ref = v_ext_ref,
                    legacy_ref = v_legacy_ref
                WHERE id = v_existing_tx.id;

                IF v_existing_tx.lot_id IS NOT NULL THEN
                    UPDATE public.portfolio_lots
                    SET csv_ref = v_ext_ref
                    WHERE id = v_existing_tx.lot_id AND (csv_ref IS NULL OR csv_ref = v_legacy_ref);
                END IF;

                v_skipped := v_skipped + 1;
                CONTINUE;
            END IF;
        END IF;

        -- 3. BUY (including DRIP / REINVEST)
        IF v_action = 'buy' THEN
            SELECT COUNT(*) INTO v_match_count
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND purchase_date = v_date
              AND manual_ref IS NOT NULL
              AND csv_ref IS NULL
              AND COALESCE(original_shares, shares) = v_shares
              AND ABS(entry_price - v_price) <= 0.01;

            IF v_match_count > 1 THEN
                RAISE EXCEPTION 'Ambiguous manual reconciliation for % on % (% shares @ %): % matching manual lots found. Reconcile manually.',
                    v_symbol, v_date, v_shares, v_price, v_match_count;
            ELSIF v_match_count = 1 THEN
                SELECT id, entry_price, COALESCE(acquisition_fees, 0) AS acq_fees
                INTO v_existing_lot
                FROM public.portfolio_lots
                WHERE user_id = v_uid
                  AND symbol = v_symbol
                  AND purchase_date = v_date
                  AND manual_ref IS NOT NULL
                  AND csv_ref IS NULL
                  AND COALESCE(original_shares, shares) = v_shares
                  AND ABS(entry_price - v_price) <= 0.01
                LIMIT 1
                FOR UPDATE;

                UPDATE public.portfolio_lots
                SET csv_ref = v_ext_ref,
                    reconciled_manual_price = COALESCE(reconciled_manual_price, entry_price),
                    reconciled_manual_fees = COALESCE(reconciled_manual_fees, COALESCE(acquisition_fees, 0)),
                    entry_price = v_price,
                    acquisition_fees = v_fees,
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')'),
                    updated_at = NOW()
                WHERE id = v_existing_lot.id;

                UPDATE public.transactions
                SET legacy_ref = COALESCE(legacy_ref, external_ref),
                    external_ref = v_ext_ref,
                    price = v_price,
                    fees = v_fees,
                    total_amount = ABS(v_amount),
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')')
                WHERE lot_id = v_existing_lot.id AND action = 'buy';

                IF (v_price IS DISTINCT FROM v_existing_lot.entry_price
                    OR v_fees IS DISTINCT FROM v_existing_lot.acq_fees)
                   AND EXISTS (
                       SELECT 1 FROM public.transactions
                       WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell'
                   )
                THEN
                    IF NOT (v_symbol = ANY(v_symbols_to_rebuild)) THEN
                        v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
                    END IF;
                END IF;

                v_reconciled := v_reconciled + 1;
                CONTINUE;
            END IF;

            SELECT MAX((executed_at AT TIME ZONE 'UTC')::date) INTO v_max_sell_date
            FROM public.transactions
            WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell';

            v_seq := nextval('public.lot_execution_seq');

            INSERT INTO public.portfolio_lots (
                user_id, symbol, sleeve, shares, original_shares, entry_price, acquisition_fees,
                purchase_date, target_weight_pct, profit_target_pct, stop_loss_pct, status, notes,
                external_ref, csv_ref, execution_seq
            ) VALUES (
                v_uid, v_symbol, v_sleeve, v_shares, v_shares, v_price, v_fees,
                v_date,
                CASE WHEN v_sleeve = 'core' THEN 25 WHEN v_sleeve = 'reserve' THEN 0 ELSE 10 END,
                CASE WHEN v_sleeve = 'reserve' THEN NULL ELSE 25 END,
                CASE WHEN v_sleeve = 'reserve' THEN NULL WHEN v_sleeve = 'core' THEN 20 ELSE 15 END,
                'open',
                CONCAT('Robinhood CSV (', v_trans_code, '): ', LEFT(v_desc, 120)),
                v_ext_ref, v_ext_ref, v_seq
            )
            RETURNING id INTO v_lot_id;

            INSERT INTO public.transactions (
                user_id, lot_id, symbol, action, shares, price, total_amount, fees,
                executed_at, notes, external_ref, legacy_ref, execution_seq
            ) VALUES (
                v_uid, v_lot_id, v_symbol, 'buy', v_shares, v_price,
                ABS(v_amount), v_fees,
                (v_date::text || 'T19:45:00Z')::timestamptz,
                CONCAT('Robinhood CSV (', v_trans_code, '): ', LEFT(v_desc, 120)),
                v_ext_ref, NULL, v_seq
            );

            IF v_max_sell_date IS NOT NULL AND v_date <= v_max_sell_date THEN
                IF NOT (v_symbol = ANY(v_symbols_to_rebuild)) THEN
                    v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
                END IF;
            END IF;

            v_buys_added := v_buys_added + 1;

        -- 4. SELL (R13: persist exact accepted ABS(v_amount) so replay matches!)
        ELSIF v_action = 'sell' THEN
            SELECT MAX((executed_at AT TIME ZONE 'UTC')::date) INTO v_max_sell_date
            FROM public.transactions
            WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell';

            v_seq := nextval('public.lot_execution_seq');

            IF (v_symbol = ANY(v_symbols_to_rebuild)) OR (v_max_sell_date IS NOT NULL AND v_date <= v_max_sell_date) THEN
                INSERT INTO public.transactions (
                    user_id, lot_id, symbol, action, shares, price, total_amount, fees,
                    realized_pnl, executed_at, notes, external_ref, legacy_ref, execution_seq
                ) VALUES (
                    v_uid, NULL, v_symbol, 'sell', v_shares, v_price,
                    ABS(v_amount), v_fees, 0,
                    (v_date::text || 'T19:45:00Z')::timestamptz,
                    CONCAT('Robinhood CSV (SELL): ', LEFT(v_desc, 120)),
                    v_ext_ref, NULL, v_seq
                );
                IF NOT (v_symbol = ANY(v_symbols_to_rebuild)) THEN
                    v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
                END IF;
                v_sells_added := v_sells_added + 1;
                CONTINUE;
            END IF;

            PERFORM 1
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND status IN ('open', 'partial')
              AND shares > 0
              AND purchase_date <= v_date
            FOR UPDATE;

            SELECT COALESCE(SUM(shares), 0) INTO v_avail
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND status IN ('open', 'partial')
              AND shares > 0
              AND purchase_date <= v_date;

            IF v_avail < v_shares THEN
                RAISE EXCEPTION 'Cannot import sell of % shares of % on %: only % shares acquired on or before % are available. Import earlier buy history first.',
                    v_shares, v_symbol, v_date, v_avail, v_date;
            END IF;

            INSERT INTO public.transactions (
                user_id, lot_id, symbol, action, shares, price, total_amount, fees,
                realized_pnl, executed_at, notes, external_ref, legacy_ref, execution_seq
            ) VALUES (
                v_uid, NULL, v_symbol, 'sell', v_shares, v_price,
                ABS(v_amount), v_fees, 0,
                (v_date::text || 'T19:45:00Z')::timestamptz,
                CONCAT('Robinhood CSV (SELL): ', LEFT(v_desc, 120)),
                v_ext_ref, NULL, v_seq
            )
            RETURNING id INTO v_tx_id;

            v_remaining := v_shares;
            v_total_realized := 0;

            FOR v_lot IN
                SELECT id, shares, COALESCE(original_shares, shares) AS orig_shares,
                       entry_price, COALESCE(acquisition_fees, 0) AS acq_fees, purchase_date
                FROM public.portfolio_lots
                WHERE user_id = v_uid
                  AND symbol = v_symbol
                  AND status IN ('open', 'partial')
                  AND shares > 0
                  AND purchase_date <= v_date
                ORDER BY purchase_date ASC,
                         execution_seq ASC,
                         entry_price ASC,
                         COALESCE(manual_ref, csv_ref, external_ref, '') ASC
                FOR UPDATE
            LOOP
                EXIT WHEN v_remaining = 0;

                v_take := LEAST(v_lot.shares, v_remaining);
                v_new_rem := v_lot.shares - v_take;
                v_lot_orig := GREATEST(v_lot.orig_shares, v_lot.shares);
                v_alloc_acq_fee := CASE
                    WHEN v_lot_orig > 0 THEN v_lot.acq_fees * (v_take / v_lot_orig)
                    ELSE 0
                END;
                v_lot_cost := (v_take * v_lot.entry_price) + v_alloc_acq_fee;
                v_lot_proceeds := round(abs(v_amount) * (v_remaining / v_shares), 4)
                    - round(abs(v_amount) * ((v_remaining - v_take) / v_shares), 4);
                v_lot_pnl := v_lot_proceeds - v_lot_cost;
                v_total_realized := v_total_realized + v_lot_pnl;

                UPDATE public.portfolio_lots
                SET shares = v_new_rem,
                    status = CASE WHEN v_new_rem = 0 THEN 'closed' ELSE 'partial' END,
                    updated_at = NOW()
                WHERE id = v_lot.id;

                INSERT INTO public.lot_sale_allocations (
                    user_id, lot_id, transaction_id, symbol,
                    shares_sold, cost_basis, proceeds, realized_pnl, sold_date, is_long_term
                ) VALUES (
                    v_uid, v_lot.id, v_tx_id, v_symbol,
                    v_take, ROUND(v_lot_cost, 4), ROUND(v_lot_proceeds, 4), ROUND(v_lot_pnl, 4),
                    v_date, public.is_long_term_eligible(v_lot.purchase_date, v_date)
                );

                v_remaining := v_remaining - v_take;
            END LOOP;

            SELECT COALESCE(SUM(shares_sold), 0) INTO v_allocated_sum
            FROM public.lot_sale_allocations
            WHERE transaction_id = v_tx_id;

            IF v_remaining <> 0 OR v_allocated_sum <> v_shares THEN
                RAISE EXCEPTION 'FIFO integrity violation for % on %: sold %, allocated %, residual %.',
                    v_symbol, v_date, v_shares, v_allocated_sum, v_remaining;
            END IF;

            UPDATE public.transactions
            SET realized_pnl = ROUND(v_total_realized, 2)
            WHERE id = v_tx_id;

            v_sells_added := v_sells_added + 1;

        -- 5. DIVIDEND (preserves signed reversals)
        ELSIF v_action = 'dividend' THEN
            v_seq := nextval('public.lot_execution_seq');
            INSERT INTO public.transactions (
                user_id, lot_id, symbol, action, shares, price, total_amount, fees,
                executed_at, notes, external_ref, legacy_ref, execution_seq
            ) VALUES (
                v_uid, NULL, v_symbol, 'dividend', NULLIF(v_shares, 0), NULLIF(v_price, 0),
                v_amount, 0,
                (v_date::text || 'T19:45:00Z')::timestamptz,
                CONCAT('Robinhood Dividend (', v_trans_code, '): ', LEFT(v_desc, 120)),
                v_ext_ref, NULL, v_seq
            );
            v_divs_added := v_divs_added + 1;
        ELSE
            RAISE EXCEPTION 'Unsupported action "%" in CSV import batch.', v_action;
        END IF;
    END LOOP;

    FOREACH v_sym_rebuild IN ARRAY v_symbols_to_rebuild
    LOOP
        PERFORM private.rebuild_owner_symbol_fifo(v_sym_rebuild);
    END LOOP;

    RETURN jsonb_build_object(
        'buys_added', v_buys_added,
        'sells_added', v_sells_added,
        'dividends_added', v_divs_added,
        'reconciled', v_reconciled,
        'rebuilt_symbols', to_jsonb(v_symbols_to_rebuild),
        'skipped', v_skipped
    );
END;
$$;

-- Operator-only reconciliation after checking provider records. Never infer
-- failure from elapsed time. Existing SQL attempt limits and backoff remain.
CREATE OR REPLACE FUNCTION public.reconcile_alert_delivery(
    p_key text, p_attempt integer, p_channel text, p_delivered boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.alert_outbox
    SET channels_delivered = CASE WHEN p_delivered THEN
            coalesce(channels_delivered, '{}'::jsonb) || jsonb_build_object(p_channel, true)
            ELSE channels_delivered END,
        pending_channel = NULL, status = 'failed', updated_at = now(),
        last_error = 'Provider review completed. Resume outstanding channels only.'
    WHERE dedupe_key = p_key AND attempts = p_attempt AND status = 'claimed'
      AND pending_channel = p_channel AND p_channel IN ('discord', 'resend')
      AND p_delivered IS NOT NULL AND updated_at <= now() - interval '2 minutes';
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.reconcile_alert_delivery(text, integer, text, boolean)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_alert_delivery(text, integer, text, boolean)
    TO service_role;
