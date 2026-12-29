-- Migration 012: Deterministic Execution Sequence FIFO, Atomic Historical Backfill Rebuild,
-- Pre-011 Upgrade Reconstruction (original_shares & acquisition_fees), Legacy Reference Aliasing,
-- Reverse Manual-to-CSV Reconciliation, Conflicting Correction Detection, and Restart-Safe
-- Alert Outbox Reclaim with Strict Daily Quota Enforcement.
-- Remediates Extended Edge-Case Audit Findings: E1, E2, E6–E12, E17, E18.

-- ---------------------------------------------------------------------------
-- 1. E1, E6, E7, E8, E10: Deterministic Sequence, Legacy Alias, Pre-011 Reconstruction
-- ---------------------------------------------------------------------------

CREATE SEQUENCE IF NOT EXISTS public.lot_execution_seq;

ALTER TABLE public.portfolio_lots
    ADD COLUMN IF NOT EXISTS execution_seq bigint NOT NULL DEFAULT 0;

ALTER TABLE public.transactions
    ADD COLUMN IF NOT EXISTS execution_seq bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS legacy_ref text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_user_legacy_ref
    ON public.transactions (user_id, legacy_ref)
    WHERE legacy_ref IS NOT NULL;

-- E6, E7, E8: Reconstruct true original_shares & acquisition_fees for pre-011 populated databases
UPDATE public.portfolio_lots l
SET original_shares = GREATEST(
        COALESCE(l.original_shares, l.shares),
        COALESCE(
            (
                SELECT t.shares
                FROM public.transactions t
                WHERE t.lot_id = l.id AND t.action = 'buy'
                ORDER BY t.executed_at ASC
                LIMIT 1
            ),
            0
        ),
        l.shares + COALESCE(
            (
                SELECT SUM(a.shares_sold)
                FROM public.lot_sale_allocations a
                WHERE a.lot_id = l.id
            ),
            0
        )
    ),
    acquisition_fees = CASE
        WHEN COALESCE(l.acquisition_fees, 0) = 0 THEN COALESCE(
            (
                SELECT t.fees
                FROM public.transactions t
                WHERE t.lot_id = l.id AND t.action = 'buy'
                ORDER BY t.executed_at ASC
                LIMIT 1
            ),
            0
        )
        ELSE l.acquisition_fees
    END;

-- Backfill deterministic execution_seq for any existing rows with execution_seq = 0
WITH numbered_lots AS (
    SELECT id,
           ROW_NUMBER() OVER (
               ORDER BY purchase_date ASC, created_at ASC, COALESCE(manual_ref, csv_ref, external_ref, '') ASC, id ASC
           ) AS rn
    FROM public.portfolio_lots
    WHERE execution_seq = 0
)
UPDATE public.portfolio_lots l
SET execution_seq = n.rn
FROM numbered_lots n
WHERE l.id = n.id;

WITH numbered_tx AS (
    SELECT id,
           ROW_NUMBER() OVER (
               ORDER BY executed_at ASC, COALESCE(external_ref, '') ASC, id ASC
           ) AS rn
    FROM public.transactions
    WHERE execution_seq = 0
)
UPDATE public.transactions t
SET execution_seq = n.rn
FROM numbered_tx n
WHERE t.id = n.id;

SELECT setval(
    'public.lot_execution_seq',
    GREATEST(
        1,
        COALESCE((SELECT MAX(execution_seq) FROM public.portfolio_lots), 0),
        COALESCE((SELECT MAX(execution_seq) FROM public.transactions), 0)
    ),
    TRUE
);

-- ---------------------------------------------------------------------------
-- 2. E2: Atomic Symbol FIFO Ledger Rebuild (for Historical Backfills Predating Sales)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.rebuild_symbol_fifo(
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
      AND l.symbol = p_symbol;

    -- Reset all lots back to their immutable original_shares
    UPDATE public.portfolio_lots
    SET shares = COALESCE(original_shares, shares),
        status = 'open',
        updated_at = NOW()
    WHERE user_id = p_user_id AND symbol = p_symbol;

    -- Replay every sell transaction strictly chronologically with deterministic tie-breakers
    FOR v_sale IN
        SELECT id, shares, price, COALESCE(fees, 0) AS fees, executed_at, external_ref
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
            v_lot_proceeds := (v_take * v_sale.price) - (v_sale.fees * (v_take / v_sale.shares));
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

-- ---------------------------------------------------------------------------
-- 3. E1, E2, E9, E10, E12: Deterministic Atomic Robinhood CSV Import RPC
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.import_robinhood_csv(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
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
    v_sleeve text;
    v_desc text;
    v_trans_code text;
    v_lot_id uuid;
    v_tx_id uuid;
    v_match_count integer;
    v_existing_lot_id uuid;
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
    v_rebuilt_symbols text[] := ARRAY[]::text[];
    v_skipped integer := 0;
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the portfolio owner can import real brokerage transactions.';
    END IF;

    IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
        RAISE EXCEPTION 'p_rows must be a JSON array of parsed transactions.';
    END IF;

    -- Serialize all ledger mutations for this owner across concurrent imports
    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || v_uid::text));

    -- Deterministic chronological processing preserving explicit rowOrder within same day (E1!)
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
        v_fees := GREATEST(0, COALESCE((v_row->>'fees')::numeric(14, 4), 0));
        v_desc := COALESCE(v_row->>'description', '');
        v_trans_code := UPPER(COALESCE(v_row->>'transCode', v_action));

        IF v_ext_ref IS NULL OR v_symbol = '' OR v_date IS NULL THEN
            RAISE EXCEPTION 'Invalid CSV row: missing externalRef, symbol, or activityDate.';
        END IF;

        -- Canonical sleeve classification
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

        -- 1. Check exact external_ref match (E12: reject conflicting corrections under same reference!)
        SELECT id, symbol, action, COALESCE(shares, 0) AS shares, COALESCE(price, 0) AS price,
               COALESCE(total_amount, 0) AS total_amount, COALESCE(fees, 0) AS fees
        INTO v_existing_tx
        FROM public.transactions
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR legacy_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            IF v_existing_tx.symbol <> v_symbol
               OR v_existing_tx.action <> v_action
               OR (v_action IN ('buy', 'sell') AND (
                    v_existing_tx.shares <> v_shares
                    OR v_existing_tx.price <> v_price
                    OR v_existing_tx.fees <> v_fees
               ))
               OR (v_action = 'dividend' AND v_existing_tx.total_amount <> v_amount)
            THEN
                RAISE EXCEPTION 'Conflicting correction detected for existing reference % (% %): stored data differs from incoming CSV row. Reconcile manually instead of overwriting.',
                    v_ext_ref, v_symbol, v_action;
            END IF;
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        -- 2. E9 & E10: Backward-compatible pre-010 6-decimal / legacy dividend match.
        -- Only matches an unclaimed pre-010 row (external_ref = v_legacy_ref AND legacy_ref IS NULL),
        -- and upgrades it to v_ext_ref + legacy_ref so a second distinct fractional fill is NEVER dropped!
        IF v_legacy_ref IS NOT NULL AND v_legacy_ref <> v_ext_ref THEN
            SELECT id, lot_id, symbol, action, COALESCE(shares, 0) AS shares,
                   COALESCE(price, 0) AS price, COALESCE(total_amount, 0) AS total_amount
            INTO v_existing_tx
            FROM public.transactions
            WHERE user_id = v_uid
              AND external_ref = v_legacy_ref
              AND legacy_ref IS NULL
            LIMIT 1
            FOR UPDATE;

            IF FOUND AND v_existing_tx.symbol = v_symbol AND v_existing_tx.action = v_action THEN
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
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid buy row for %: shares and price must be strictly positive.', v_symbol;
            END IF;

            -- C1.3: Reconcile against an unlinked confirmed manual fill using IMMUTABLE original_shares
            SELECT COUNT(*), MIN(id::text)::uuid INTO v_match_count, v_existing_lot_id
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
            ELSIF v_match_count = 1 AND v_existing_lot_id IS NOT NULL THEN
                UPDATE public.portfolio_lots
                SET csv_ref = v_ext_ref,
                    acquisition_fees = GREATEST(acquisition_fees, v_fees),
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')'),
                    updated_at = NOW()
                WHERE id = v_existing_lot_id;

                -- Record alias on existing buy transaction so reimporting CSV skips cleanly
                UPDATE public.transactions
                SET legacy_ref = COALESCE(legacy_ref, external_ref),
                    external_ref = v_ext_ref,
                    fees = GREATEST(COALESCE(fees, 0), v_fees),
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')')
                WHERE lot_id = v_existing_lot_id AND action = 'buy';

                v_reconciled := v_reconciled + 1;
                CONTINUE;
            END IF;

            -- Check if this buy predates or matches an existing sell (E2 historical backfill!)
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

            -- E2: If this buy predates or falls on an existing sell date, rebuild symbol FIFO atomically!
            IF v_max_sell_date IS NOT NULL AND v_date <= v_max_sell_date THEN
                PERFORM private.rebuild_symbol_fifo(v_uid, v_symbol);
                IF NOT (v_symbol = ANY(v_rebuilt_symbols)) THEN
                    v_rebuilt_symbols := array_append(v_rebuilt_symbols, v_symbol);
                END IF;
            END IF;

            v_buys_added := v_buys_added + 1;

        -- 4. SELL (Exact NUMERIC(18,8) Deterministic FIFO with proportional acquisition_fees)
        ELSIF v_action = 'sell' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid sell row for %: shares and price must be strictly positive.', v_symbol;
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

            v_seq := nextval('public.lot_execution_seq');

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
                v_lot_proceeds := (v_take * v_price) - (v_fees * (v_take / v_shares));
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
                RAISE EXCEPTION 'FIFO allocation integrity failure for % on %: sold %, allocated %, residual %.',
                    v_symbol, v_date, v_shares, v_allocated_sum, v_remaining;
            END IF;

            UPDATE public.transactions
            SET realized_pnl = ROUND(v_total_realized, 2)
            WHERE id = v_tx_id;

            v_sells_added := v_sells_added + 1;

        -- 5. DIVIDEND (Preserves signed reversals & checks legacy/new refs)
        ELSIF v_action = 'dividend' THEN
            v_seq := nextval('public.lot_execution_seq');
            INSERT INTO public.transactions (
                user_id, lot_id, symbol, action, shares, price, total_amount, fees,
                executed_at, notes, external_ref, legacy_ref, execution_seq
            ) VALUES (
                v_uid, NULL, v_symbol, 'dividend', NULL, NULL,
                v_amount, 0,
                (v_date::text || 'T19:45:00Z')::timestamptz,
                CONCAT('Robinhood CSV (', v_trans_code, '): ', LEFT(v_desc, 120)),
                v_ext_ref, NULL, v_seq
            );
            v_divs_added := v_divs_added + 1;

        ELSE
            RAISE EXCEPTION 'Unsupported action "%" in CSV import batch.', v_action;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'buys_added', v_buys_added,
        'sells_added', v_sells_added,
        'dividends_added', v_divs_added,
        'reconciled', v_reconciled,
        'rebuilt_symbols', to_jsonb(v_rebuilt_symbols),
        'skipped', v_skipped
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. C3, E1, E2, E11, E12: Atomic Confirmed Manual Fills RPC (with CSV Reconciliation)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_confirmed_fills(p_fills jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_fill jsonb;
    v_symbol text;
    v_sleeve text;
    v_shares numeric(18, 8);
    v_price numeric(14, 4);
    v_fees numeric(14, 4);
    v_date date;
    v_ext_ref text;
    v_existing_lot record;
    v_match_count integer;
    v_csv_lot_id uuid;
    v_max_sell_date date;
    v_seq bigint;
    v_lot_id uuid;
    v_inserted integer := 0;
    v_reconciled integer := 0;
    v_skipped integer := 0;
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the portfolio owner can record confirmed brokerage fills.';
    END IF;

    IF p_fills IS NULL OR jsonb_typeof(p_fills) <> 'array' THEN
        RAISE EXCEPTION 'p_fills must be a JSON array.';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || v_uid::text));

    FOR v_fill IN SELECT * FROM jsonb_array_elements(p_fills)
    LOOP
        v_symbol := UPPER(TRIM(COALESCE(v_fill->>'symbol', '')));
        v_shares := COALESCE((v_fill->>'shares')::numeric(18, 8), 0);
        v_price := COALESCE((v_fill->>'price')::numeric(14, 4), 0);
        v_fees := GREATEST(0, COALESCE((v_fill->>'fees')::numeric(14, 4), 0));
        v_date := COALESCE(NULLIF(v_fill->>'purchaseDate', '')::date, CURRENT_DATE);
        v_ext_ref := NULLIF(TRIM(COALESCE(v_fill->>'externalRef', '')), '');

        IF v_symbol = '' OR v_shares <= 0 OR v_price <= 0 OR v_ext_ref IS NULL THEN
            RAISE EXCEPTION 'Each confirmed fill requires valid symbol, shares > 0, price > 0, and externalRef.';
        END IF;

        IF v_symbol IN ('SGOV', 'SHV', 'BIL', 'USFR', 'TFLO') THEN
            v_sleeve := 'reserve';
        ELSIF v_symbol IN ('VOO', 'VXUS', 'SCHD', 'QQQM', 'SPY', 'VTI', 'QQQ') THEN
            v_sleeve := 'core';
        ELSE
            v_sleeve := LOWER(COALESCE(NULLIF(v_fill->>'sleeve', ''), 'satellite'));
            IF v_sleeve NOT IN ('core', 'satellite', 'reserve') THEN
                v_sleeve := 'satellite';
            END IF;
        END IF;

        -- Exact duplicate / conflict check on immutable manual_ref or external_ref (C1.3 & E12)
        SELECT id, symbol, COALESCE(original_shares, shares) AS orig_shares, entry_price, COALESCE(acquisition_fees, 0) AS acq_fees
        INTO v_existing_lot
        FROM public.portfolio_lots
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR manual_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            IF v_existing_lot.symbol <> v_symbol
               OR v_existing_lot.orig_shares <> v_shares
               OR v_existing_lot.entry_price <> v_price
            THEN
                RAISE EXCEPTION 'Conflicting manual fill detected for existing reference % (%): stored lot differs.',
                    v_ext_ref, v_symbol;
            END IF;
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        -- E11: Reverse reconciliation — if CSV purchase was already imported first, link manual_ref instead of duplicating!
        SELECT COUNT(*), MIN(id::text)::uuid INTO v_match_count, v_csv_lot_id
        FROM public.portfolio_lots
        WHERE user_id = v_uid
          AND symbol = v_symbol
          AND purchase_date = v_date
          AND csv_ref IS NOT NULL
          AND manual_ref IS NULL
          AND COALESCE(original_shares, shares) = v_shares
          AND ABS(entry_price - v_price) <= 0.01;

        IF v_match_count > 1 THEN
            RAISE EXCEPTION 'Ambiguous CSV reconciliation for manual fill % on % (% shares @ %): % matching CSV lots found.',
                v_symbol, v_date, v_shares, v_price, v_match_count;
        ELSIF v_match_count = 1 AND v_csv_lot_id IS NOT NULL THEN
            UPDATE public.portfolio_lots
            SET manual_ref = v_ext_ref,
                acquisition_fees = GREATEST(acquisition_fees, v_fees),
                updated_at = NOW()
            WHERE id = v_csv_lot_id;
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
            external_ref, manual_ref, execution_seq
        ) VALUES (
            v_uid, v_symbol, v_sleeve, v_shares, v_shares, v_price, v_fees,
            v_date,
            CASE WHEN v_sleeve = 'core' THEN 25 WHEN v_sleeve = 'reserve' THEN 0 ELSE 10 END,
            CASE WHEN v_sleeve = 'reserve' THEN NULL ELSE 25 END,
            CASE WHEN v_sleeve = 'reserve' THEN NULL WHEN v_sleeve = 'core' THEN 20 ELSE 15 END,
            'open',
            'Confirmed Robinhood execution',
            v_ext_ref, v_ext_ref, v_seq
        )
        RETURNING id INTO v_lot_id;

        INSERT INTO public.transactions (
            user_id, lot_id, symbol, action, shares, price, total_amount, fees,
            executed_at, notes, external_ref, execution_seq
        ) VALUES (
            v_uid, v_lot_id, v_symbol, 'buy', v_shares, v_price,
            ROUND((v_shares * v_price) + v_fees, 2), v_fees,
            (v_date::text || 'T19:45:00Z')::timestamptz,
            'Confirmed Robinhood execution',
            v_ext_ref, v_seq
        );

        IF v_max_sell_date IS NOT NULL AND v_date <= v_max_sell_date THEN
            PERFORM private.rebuild_symbol_fifo(v_uid, v_symbol);
        END IF;

        v_inserted := v_inserted + 1;
    END LOOP;

    RETURN jsonb_build_object(
        'inserted', v_inserted,
        'reconciled', v_reconciled,
        'skipped', v_skipped
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. E17 & E18: Restart-Safe Alert Outbox Reclaim + Quota Check on Retries
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_alert_outbox(
    p_dedupe_key text,
    p_event_type text,
    p_symbol text,
    p_trading_date_et date,
    p_daily_limit integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing record;
    v_daily_count integer;
    v_has_prior_delivery boolean := FALSE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('stocker_alert_outbox:' || p_event_type || ':' || p_trading_date_et::text));

    SELECT dedupe_key, status, updated_at, COALESCE(channels_delivered, '{}'::jsonb) AS channels_delivered
    INTO v_existing
    FROM public.alert_outbox
    WHERE dedupe_key = p_dedupe_key
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing.status = 'sent' THEN
            RETURN jsonb_build_object(
                'claimed', false,
                'reason', 'already_sent',
                'channels_delivered', v_existing.channels_delivered
            );
        END IF;
        -- Active in-flight claim (< 2 min old) blocks concurrent duplicate sends
        IF v_existing.status = 'claimed' AND v_existing.updated_at > NOW() - INTERVAL '2 minutes' THEN
            RETURN jsonb_build_object(
                'claimed', false,
                'reason', 'in_flight',
                'channels_delivered', v_existing.channels_delivered
            );
        END IF;

        -- E18: Enforce daily quota on retries too (unless this alert already partially delivered to a channel
        -- and is only completing its remaining failed channels).
        v_has_prior_delivery :=
            COALESCE((v_existing.channels_delivered->>'discord')::boolean, FALSE)
            OR COALESCE((v_existing.channels_delivered->>'resend')::boolean, FALSE)
            OR COALESCE((v_existing.channels_delivered->>'web_push_count')::integer, 0) > 0;

        IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 AND NOT v_has_prior_delivery THEN
            SELECT COUNT(*) INTO v_daily_count
            FROM public.alert_outbox
            WHERE event_type = p_event_type
              AND trading_date_et = p_trading_date_et
              AND dedupe_key <> p_dedupe_key
              AND (
                  status = 'sent'
                  OR (status = 'claimed' AND updated_at > NOW() - INTERVAL '2 minutes')
              );
            IF v_daily_count >= p_daily_limit THEN
                RETURN jsonb_build_object(
                    'claimed', false,
                    'reason', 'daily_quota_reached',
                    'daily_count', v_daily_count,
                    'channels_delivered', v_existing.channels_delivered
                );
            END IF;
        END IF;

        -- E17: Return persisted channels_delivered on reclaim so restarted worker never resends succeeded channels!
        UPDATE public.alert_outbox
        SET status = 'claimed',
            attempts = attempts + 1,
            updated_at = NOW()
        WHERE dedupe_key = p_dedupe_key;

        RETURN jsonb_build_object(
            'claimed', true,
            'reason', 'reclaimed_retry',
            'channels_delivered', v_existing.channels_delivered
        );
    END IF;

    IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 THEN
        SELECT COUNT(*) INTO v_daily_count
        FROM public.alert_outbox
        WHERE event_type = p_event_type
          AND trading_date_et = p_trading_date_et
          AND (
              status = 'sent'
              OR (status = 'claimed' AND updated_at > NOW() - INTERVAL '2 minutes')
          );
        IF v_daily_count >= p_daily_limit THEN
            RETURN jsonb_build_object(
                'claimed', false,
                'reason', 'daily_quota_reached',
                'daily_count', v_daily_count
            );
        END IF;
    END IF;

    INSERT INTO public.alert_outbox (dedupe_key, event_type, symbol, trading_date_et, status, attempts, updated_at)
    VALUES (p_dedupe_key, p_event_type, p_symbol, p_trading_date_et, 'claimed', 1, NOW());

    RETURN jsonb_build_object(
        'claimed', true,
        'reason', 'new_claim',
        'channels_delivered', '{}'::jsonb
    );
END;
$$;

-- Enforce least-privilege grants
REVOKE ALL ON FUNCTION private.rebuild_symbol_fifo(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM authenticated;
        GRANT USAGE, SELECT ON SEQUENCE public.lot_execution_seq TO authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT USAGE, SELECT ON SEQUENCE public.lot_execution_seq TO service_role;
        GRANT EXECUTE ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) TO service_role;
    END IF;
END $$;
