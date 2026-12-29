-- Migration 014: Final Pre-Launch Ledger, Timestamp, Outbox & 50-Ticker Cap Hardening
-- Forward-only migration (does NOT modify migrations 001–013).
-- Remediates Final Audit Findings:
--   R1 & R8: Authoritative broker economics reconciliation (price, increased/decreased fees, cash total)
--            with immutable manual/CSV references, idempotent replay, and atomic FIFO rebuild.
--   R2:      Full historical FIFO audit (dry-run) and safe idempotent chronological repair across ALL
--            owner/symbol histories containing sales, including zero-fee backdated sales.
--   R3:      Authoritative SQL portfolio summary preserves prorated fees, excludes future lots, and
--            returns NULL market value/P&L when live quote is missing (never fabricates entry_price).
--   R5:      Independent regular_price_updated_at and extended_price_updated_at timestamps on shared_tickers.
--   R6:      Alert outbox next_retry_at backoff + starvation-free get_retryable_alert_outbox() RPC.
--   R7:      America/New_York execution date validation rejecting future-dated fills in both ledger RPCs
--            plus get_future_dated_ledger_anomalies() review helper.
--   R9:      Serialized 50-ticker cap & mandatory slot reservation enforcement inside upsert_hydrated_ticker().
--   R13:     Strict SQL trade cash-equation validation (gross +/- fees within $0.05 tolerance).

-- ---------------------------------------------------------------------------
-- 1. Schema Additions (R1, R5, R6, R8)
-- ---------------------------------------------------------------------------

ALTER TABLE public.portfolio_lots
    ADD COLUMN IF NOT EXISTS reconciled_manual_price numeric(14, 4),
    ADD COLUMN IF NOT EXISTS reconciled_manual_fees numeric(14, 4);

UPDATE public.portfolio_lots
SET reconciled_manual_price = COALESCE(reconciled_manual_price, entry_price),
    reconciled_manual_fees = COALESCE(reconciled_manual_fees, COALESCE(acquisition_fees, 0))
WHERE manual_ref IS NOT NULL
  AND (reconciled_manual_price IS NULL OR reconciled_manual_fees IS NULL);

ALTER TABLE public.shared_tickers
    ADD COLUMN IF NOT EXISTS regular_price_updated_at timestamptz,
    ADD COLUMN IF NOT EXISTS extended_price_updated_at timestamptz;

UPDATE public.shared_tickers
SET regular_price_updated_at = updated_at
WHERE last_price IS NOT NULL
  AND regular_price_updated_at IS NULL;

UPDATE public.shared_tickers
SET extended_price_updated_at = updated_at
WHERE extended_price IS NOT NULL
  AND extended_price_updated_at IS NULL;

ALTER TABLE public.alert_outbox
    ADD COLUMN IF NOT EXISTS next_retry_at timestamptz DEFAULT NOW();

UPDATE public.alert_outbox
SET next_retry_at = COALESCE(next_retry_at, updated_at, created_at, NOW())
WHERE next_retry_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_alert_outbox_retry_eligible
    ON public.alert_outbox (next_retry_at ASC, updated_at ASC)
    WHERE status = 'failed' AND attempts < 10 AND payload IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. R2: Read-Only Dry-Run Historical FIFO Audit + Safe Owner Repair RPCs
-- ---------------------------------------------------------------------------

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
    v_mismatches jsonb := '[]'::jsonb;
BEGIN
    -- Flag corporate-action notes or same-day ambiguous ordering
    SELECT EXISTS (
        SELECT 1
        FROM public.transactions t
        WHERE t.user_id = p_user_id
          AND t.symbol = p_symbol
          AND COALESCE(t.notes, '') ~* '(split|reverse split|merger|spinoff|spin-off|corporate action)'
    ) INTO v_corp_action;

    SELECT EXISTS (
        SELECT 1
        FROM public.portfolio_lots l
        WHERE l.user_id = p_user_id
          AND l.symbol = p_symbol
        GROUP BY l.purchase_date, l.execution_seq
        HAVING COUNT(DISTINCT l.entry_price) > 1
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
        SELECT t.id, t.shares, t.price, COALESCE(t.fees, 0) AS fees, t.realized_pnl, t.executed_at, t.external_ref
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

        FOR v_i IN 1..v_n LOOP
            EXIT WHEN v_remaining = 0;
            IF v_lot_pdate[v_i] <= v_sale_date AND v_lot_rem[v_i] > 0 THEN
                v_take := LEAST(v_lot_rem[v_i], v_remaining);
                v_lot_rem[v_i] := v_lot_rem[v_i] - v_take;
                v_lot_cost := (v_take * v_lot_price[v_i]) + CASE
                    WHEN v_lot_orig[v_i] > 0 THEN v_lot_fees[v_i] * (v_take / v_lot_orig[v_i])
                    ELSE 0
                END;
                v_lot_proceeds := (v_take * v_sale.price) - (v_sale.fees * (v_take / v_sale.shares));
                v_lot_pnl := v_lot_proceeds - v_lot_cost;
                v_total_realized := v_total_realized + v_lot_pnl;
                v_remaining := v_remaining - v_take;
            END IF;
        END LOOP;

        SELECT COUNT(*), COALESCE(SUM(realized_pnl), 0)
        INTO v_alloc_count, v_alloc_pnl_sum
        FROM public.lot_sale_allocations
        WHERE transaction_id = v_sale.id;

        IF COALESCE(v_sale.realized_pnl, 0) IS DISTINCT FROM ROUND(v_total_realized, 2)
           OR v_alloc_count = 0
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
            'corporate_action_flagged', v_corp_action,
            'ambiguous_ordering', v_ambiguous,
            'sale_mismatches', v_mismatches
        );
END;
$$;

CREATE OR REPLACE FUNCTION private.audit_owner_symbol_fifo_readonly(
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
    v_uid uuid := auth.uid();
    v_clean text := UPPER(TRIM(COALESCE(p_symbol, '')));
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() OR v_clean = '' THEN
        RETURN;
    END IF;
    RETURN QUERY SELECT * FROM private.audit_symbol_fifo_readonly(v_uid, v_clean);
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
        SELECT DISTINCT UPPER(t.symbol) AS sym
        FROM public.transactions t
        WHERE t.user_id = v_uid
          AND t.action = 'sell'
          AND t.symbol IS NOT NULL
        ORDER BY 1 ASC
    LOOP
        RETURN QUERY SELECT * FROM private.audit_owner_symbol_fifo_readonly(v_sym.sym);
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.repair_owner_historical_fifo()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_audit record;
    v_repaired text[] := ARRAY[]::text[];
    v_skipped_incomplete text[] := ARRAY[]::text[];
    v_already_ok integer := 0;
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the authenticated portfolio owner can repair historical FIFO ledgers.';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || v_uid::text));

    FOR v_audit IN
        SELECT * FROM public.dry_run_historical_fifo_audit()
    LOOP
        IF v_audit.status = 'incomplete_history' THEN
            v_skipped_incomplete := array_append(v_skipped_incomplete, v_audit.symbol);
        ELSIF v_audit.status IN ('needs_repair', 'ambiguous_ordering', 'corporate_action_flagged')
              AND (v_audit.mismatched_sales > 0 OR v_audit.inventory_mismatches > 0)
        THEN
            PERFORM private.rebuild_owner_symbol_fifo(v_audit.symbol);
            v_repaired := array_append(v_repaired, v_audit.symbol);
        ELSE
            v_already_ok := v_already_ok + 1;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'repaired_symbols', to_jsonb(v_repaired),
        'skipped_incomplete_symbols', to_jsonb(v_skipped_incomplete),
        'already_ok_count', v_already_ok
    );
END;
$$;

-- R2 Upgrade Repair: Inspect EVERY owner/symbol history with sales (including zero-fee histories!),
-- repair valid histories chronologically & idempotently, and flag incomplete histories without inventing buys.
DO $$
DECLARE
    v_pair record;
    v_audit record;
BEGIN
    FOR v_pair IN
        SELECT DISTINCT t.user_id, UPPER(t.symbol) AS symbol
        FROM public.transactions t
        WHERE t.action = 'sell'
          AND t.symbol IS NOT NULL
        ORDER BY t.user_id, UPPER(t.symbol)
    LOOP
        PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || v_pair.user_id::text));

        SELECT * INTO v_audit
        FROM private.audit_symbol_fifo_readonly(v_pair.user_id, v_pair.symbol);

        IF v_audit.status = 'incomplete_history' THEN
            RAISE NOTICE 'Migration 014 FIFO audit skipped incomplete history for user % symbol %: %',
                v_pair.user_id, v_pair.symbol, v_audit.details->>'incomplete_reason';
        ELSIF v_audit.mismatched_sales > 0 OR v_audit.inventory_mismatches > 0 THEN
            PERFORM private.rebuild_symbol_fifo_internal(v_pair.user_id, v_pair.symbol);
            RAISE NOTICE 'Migration 014 FIFO audit repaired user % symbol % (mismatched_sales=%, inv_mismatches=%)',
                v_pair.user_id, v_pair.symbol, v_audit.mismatched_sales, v_audit.inventory_mismatches;
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. R1, R7, R8, R13: Hardened import_robinhood_csv & record_confirmed_fills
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
        SELECT id, symbol, action, COALESCE(shares, 0) AS shares, COALESCE(price, 0) AS price,
               COALESCE(total_amount, 0) AS total_amount, COALESCE(fees, 0) AS fees,
               legacy_ref
        INTO v_existing_tx
        FROM public.transactions
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR legacy_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            -- Upgraded 6-dec legacy rows (legacy_ref starts with 'rh:') tolerate <= 0.0000005 share rounding;
            -- Reconciled CSV rows MUST match exact authoritative CSV price, shares, fees, and cash total!
            v_shares_match := CASE
                WHEN v_existing_tx.legacy_ref LIKE 'rh:%' THEN ABS(v_existing_tx.shares - v_shares) <= 0.0000005
                ELSE v_existing_tx.shares = v_shares
            END;
            v_price_match := CASE
                WHEN v_existing_tx.legacy_ref LIKE 'rh:%' THEN ABS(v_existing_tx.price - v_price) <= 0.01
                ELSE v_existing_tx.price = v_price
            END;

            IF v_existing_tx.symbol <> v_symbol
               OR v_existing_tx.action <> v_action
               OR (v_action IN ('buy', 'sell') AND (
                    NOT v_shares_match
                    OR NOT v_price_match
                    OR v_existing_tx.fees <> v_fees
                    OR ABS(v_existing_tx.total_amount - ABS(v_amount)) > 0.05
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
            -- R1 & R8: Candidate matching uses <= $0.01 price tolerance ONLY for locating the manual lot;
            -- once unambiguously matched, authoritative broker CSV price, fees (higher OR lower!), and cash total
            -- are reconciled into BOTH portfolio_lots and transactions, and FIFO is rebuilt if sales exist!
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
                    total_amount = ROUND((v_shares * v_price) + v_fees, 2),
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')')
                WHERE lot_id = v_existing_lot.id AND action = 'buy';

                -- Rebuild FIFO whenever authoritative broker price OR fees changed (increased OR decreased!)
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
                ROUND((v_shares * v_price) + v_fees, 2), v_fees,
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

        -- 4. SELL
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
                    ROUND((v_shares * v_price) - v_fees, 2), v_fees, 0,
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
                ROUND((v_shares * v_price) - v_fees, 2), v_fees, 0,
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

CREATE OR REPLACE FUNCTION public.record_confirmed_fills(p_fills jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_today_et date := (NOW() AT TIME ZONE 'America/New_York')::date;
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
    v_csv_lot record;
    v_max_sell_date date;
    v_seq bigint;
    v_lot_id uuid;
    v_inserted integer := 0;
    v_reconciled integer := 0;
    v_skipped integer := 0;
    v_symbols_to_rebuild text[] := ARRAY[]::text[];
    v_sym_rebuild text;
    v_expected_manual_price numeric(14, 4);
    v_expected_manual_fees numeric(14, 4);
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
        v_fees := COALESCE((v_fill->>'fees')::numeric(14, 4), 0);
        v_date := COALESCE(NULLIF(v_fill->>'purchaseDate', '')::date, v_today_et);
        v_ext_ref := NULLIF(TRIM(COALESCE(v_fill->>'externalRef', '')), '');

        IF v_symbol = '' OR v_shares <= 0 OR v_price <= 0 OR v_fees < 0 OR v_ext_ref IS NULL THEN
            RAISE EXCEPTION 'Each confirmed fill requires valid symbol, shares > 0, price > 0, fees >= 0, and externalRef.';
        END IF;

        -- R7: Reject future execution dates using America/New_York market calendar
        IF v_date > v_today_et THEN
            RAISE EXCEPTION 'Future execution date % for % exceeds current market date % (America/New_York). Keep planned orders separate from confirmed fills.',
                v_date, v_symbol, v_today_et;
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

        -- R1, R8, E12: Exact idempotent replay against original accepted manual values; reject genuine conflicts!
        SELECT id, symbol, COALESCE(original_shares, shares) AS orig_shares,
               entry_price, COALESCE(acquisition_fees, 0) AS acq_fees,
               reconciled_manual_price, reconciled_manual_fees,
               purchase_date, csv_ref
        INTO v_existing_lot
        FROM public.portfolio_lots
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR manual_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            v_expected_manual_price := COALESCE(v_existing_lot.reconciled_manual_price, v_existing_lot.entry_price);
            v_expected_manual_fees := COALESCE(v_existing_lot.reconciled_manual_fees, v_existing_lot.acq_fees);

            IF v_existing_lot.symbol <> v_symbol
               OR v_existing_lot.orig_shares <> v_shares
               OR v_existing_lot.purchase_date <> v_date
               OR (v_price <> v_expected_manual_price AND v_price <> v_existing_lot.entry_price)
               OR (v_fees <> v_expected_manual_fees AND v_fees <> v_existing_lot.acq_fees)
            THEN
                RAISE EXCEPTION 'Conflicting manual fill detected for existing reference % (%): stored lot differs in quantity, price, date, or fees.',
                    v_ext_ref, v_symbol;
            END IF;
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        -- R1 & R8: Reverse reconciliation (CSV already imported -> manual fill links without corrupting broker CSV economics!)
        SELECT COUNT(*) INTO v_match_count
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
        ELSIF v_match_count = 1 THEN
            SELECT id, entry_price, COALESCE(acquisition_fees, 0) AS acq_fees
            INTO v_csv_lot
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND purchase_date = v_date
              AND csv_ref IS NOT NULL
              AND manual_ref IS NULL
              AND COALESCE(original_shares, shares) = v_shares
              AND ABS(entry_price - v_price) <= 0.01
            LIMIT 1
            FOR UPDATE;

            -- Preserve authoritative broker CSV entry_price, acquisition_fees, and cash total;
            -- store manual_ref + reconciled manual inputs so repeated replay is 100% idempotent.
            UPDATE public.portfolio_lots
            SET manual_ref = v_ext_ref,
                reconciled_manual_price = v_price,
                reconciled_manual_fees = v_fees,
                updated_at = NOW()
            WHERE id = v_csv_lot.id;

            v_reconciled := v_reconciled + 1;
            CONTINUE;
        END IF;

        SELECT MAX((executed_at AT TIME ZONE 'UTC')::date) INTO v_max_sell_date
        FROM public.transactions
        WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell';

        v_seq := nextval('public.lot_execution_seq');

        INSERT INTO public.portfolio_lots (
            user_id, symbol, sleeve, shares, original_shares, entry_price, acquisition_fees,
            reconciled_manual_price, reconciled_manual_fees,
            purchase_date, target_weight_pct, profit_target_pct, stop_loss_pct, status, notes,
            external_ref, manual_ref, execution_seq
        ) VALUES (
            v_uid, v_symbol, v_sleeve, v_shares, v_shares, v_price, v_fees,
            v_price, v_fees,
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
            IF NOT (v_symbol = ANY(v_symbols_to_rebuild)) THEN
                v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
            END IF;
        END IF;

        v_inserted := v_inserted + 1;
    END LOOP;

    FOREACH v_sym_rebuild IN ARRAY v_symbols_to_rebuild
    LOOP
        PERFORM private.rebuild_owner_symbol_fifo(v_sym_rebuild);
    END LOOP;

    RETURN jsonb_build_object(
        'inserted', v_inserted,
        'reconciled', v_reconciled,
        'rebuilt_symbols', to_jsonb(v_symbols_to_rebuild),
        'skipped', v_skipped
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. R3 & R7: Authoritative SQL Portfolio Summary, Wash-Sale Locks (ET) & Future Anomaly Review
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
    WITH lot_losses AS (
        SELECT UPPER(a.symbol) AS symbol, a.sold_date AS loss_date
        FROM public.lot_sale_allocations a
        WHERE private.is_owner()
          AND a.user_id = auth.uid()
          AND a.realized_pnl < 0
          AND a.sold_date <= p_as_of
          AND (p_as_of - a.sold_date) <= 30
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
          AND NOT EXISTS (
              SELECT 1 FROM public.lot_sale_allocations a WHERE a.transaction_id = t.id
          )
    ),
    combined AS (
        SELECT symbol, loss_date FROM lot_losses
        UNION ALL
        SELECT symbol, loss_date FROM legacy_tx_losses
    )
    SELECT
        symbol,
        MAX(loss_date) AS latest_loss_date,
        (MAX(loss_date) + 31)::date AS clear_date
    FROM combined
    GROUP BY symbol
    ORDER BY symbol ASC;
$$;

CREATE OR REPLACE FUNCTION public.get_owner_portfolio_summary(
    p_live_prices jsonb DEFAULT '{}'::jsonb,
    p_as_of date DEFAULT (NOW() AT TIME ZONE 'America/New_York')::date
)
RETURNS TABLE (
    lot_id uuid,
    symbol text,
    sleeve text,
    shares numeric(18, 8),
    entry_price numeric(14, 4),
    acquisition_fees numeric(14, 4),
    live_price numeric(14, 4),
    cost_basis numeric(18, 2),
    market_value numeric(18, 2),
    pnl_usd numeric(18, 2),
    pnl_pct numeric(10, 2),
    days_held integer,
    days_remaining integer,
    is_long_term boolean,
    eligible_date date
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
    WITH base AS (
        SELECT
            l.id AS lot_id,
            UPPER(l.symbol) AS symbol,
            CASE
                WHEN UPPER(l.symbol) IN ('SGOV', 'SHV', 'BIL', 'USFR', 'TFLO') THEN 'reserve'
                WHEN UPPER(l.symbol) IN ('VOO', 'VXUS', 'SCHD', 'QQQM', 'SPY', 'VTI', 'QQQ') THEN 'core'
                ELSE l.sleeve
            END AS sleeve,
            l.shares,
            l.entry_price,
            COALESCE(l.acquisition_fees, 0) AS acquisition_fees,
            GREATEST(COALESCE(l.original_shares, l.shares), l.shares) AS orig_shares,
            l.purchase_date,
            CASE
                WHEN (p_live_prices ->> UPPER(l.symbol)) IS NOT NULL
                 AND (p_live_prices ->> UPPER(l.symbol)) ~ '^[0-9]+(\.[0-9]+)?$'
                 AND ((p_live_prices ->> UPPER(l.symbol))::numeric) > 0
                THEN ((p_live_prices ->> UPPER(l.symbol))::numeric(14, 4))
                ELSE NULL::numeric(14, 4)
            END AS live_price
        FROM public.portfolio_lots l
        WHERE private.is_owner()
          AND l.user_id = auth.uid()
          AND l.status IN ('open', 'partial')
          AND l.shares > 0
          -- R7: Exclude future-dated acquisitions from current portfolio balances!
          AND l.purchase_date <= p_as_of
    ),
    calc AS (
        SELECT
            b.*,
            ROUND(
                (b.shares * b.entry_price)
                + CASE WHEN b.orig_shares > 0 THEN b.acquisition_fees * (b.shares / b.orig_shares) ELSE 0 END,
                2
            )::numeric(18, 2) AS cost_basis,
            CASE
                WHEN b.live_price IS NOT NULL THEN ROUND(b.shares * b.live_price, 2)::numeric(18, 2)
                ELSE NULL::numeric(18, 2)
            END AS market_value,
            ((b.purchase_date + INTERVAL '1 year')::date + 1) AS eligible_date
        FROM base b
    )
    SELECT
        c.lot_id,
        c.symbol,
        c.sleeve,
        c.shares,
        c.entry_price,
        c.acquisition_fees,
        c.live_price,
        c.cost_basis,
        c.market_value,
        CASE
            WHEN c.market_value IS NOT NULL THEN ROUND(c.market_value - c.cost_basis, 2)::numeric(18, 2)
            ELSE NULL::numeric(18, 2)
        END AS pnl_usd,
        CASE
            WHEN c.market_value IS NOT NULL AND c.cost_basis > 0
            THEN ROUND(((c.market_value - c.cost_basis) / c.cost_basis) * 100.0, 2)::numeric(10, 2)
            ELSE NULL::numeric(10, 2)
        END AS pnl_pct,
        GREATEST(0, (p_as_of - c.purchase_date))::integer AS days_held,
        GREATEST(0, (c.eligible_date - p_as_of))::integer AS days_remaining,
        public.is_long_term_eligible(c.purchase_date, p_as_of) AS is_long_term,
        c.eligible_date
    FROM calc c
    ORDER BY c.purchase_date DESC, c.symbol ASC;
$$;

CREATE OR REPLACE FUNCTION public.get_future_dated_ledger_anomalies(
    p_as_of date DEFAULT (NOW() AT TIME ZONE 'America/New_York')::date
)
RETURNS TABLE (
    source_table text,
    record_id uuid,
    symbol text,
    record_date date,
    shares numeric(18, 8)
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, private, pg_temp
AS $$
    SELECT 'portfolio_lots'::text, l.id, l.symbol, l.purchase_date, l.shares
    FROM public.portfolio_lots l
    WHERE private.is_owner()
      AND l.user_id = auth.uid()
      AND l.purchase_date > p_as_of
    UNION ALL
    SELECT 'transactions'::text, t.id, t.symbol, (t.executed_at AT TIME ZONE 'UTC')::date, t.shares
    FROM public.transactions t
    WHERE private.is_owner()
      AND t.user_id = auth.uid()
      AND (t.executed_at AT TIME ZONE 'UTC')::date > p_as_of
    ORDER BY 4 ASC, 3 ASC;
$$;

-- ---------------------------------------------------------------------------
-- 5. R6b: Starvation-Free Retryable Alert Outbox RPC (Filters BEFORE LIMIT!)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_retryable_alert_outbox(
    p_limit integer DEFAULT 20
)
RETURNS TABLE (
    dedupe_key text,
    event_type text,
    symbol text,
    trading_date_et date,
    attempts integer,
    payload jsonb,
    channels_delivered jsonb,
    next_retry_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        o.dedupe_key,
        o.event_type,
        o.symbol,
        o.trading_date_et,
        o.attempts,
        o.payload,
        o.channels_delivered,
        o.next_retry_at
    FROM public.alert_outbox o
    WHERE o.status = 'failed'
      AND o.attempts < 10
      AND o.payload IS NOT NULL
      AND COALESCE(o.payload->>'title', '') <> ''
      AND COALESCE(o.next_retry_at, o.updated_at, o.created_at) <= NOW()
    ORDER BY COALESCE(o.next_retry_at, o.updated_at, o.created_at) ASC, o.dedupe_key ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
$$;

-- ---------------------------------------------------------------------------
-- 6. R5 & R9: Serialized 50-Ticker Cap + Independent Timestamps in upsert_hydrated_ticker
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.upsert_hydrated_ticker(p_row jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_symbol text := UPPER(TRIM(COALESCE(p_row->>'symbol', '')));
    v_existing_status text;
    v_active_count integer;
    v_last_price numeric;
    v_reg_ts timestamptz;
BEGIN
    IF v_symbol = '' THEN
        RAISE EXCEPTION 'symbol is required for upsert_hydrated_ticker.';
    END IF;

    -- R9: Serialize against reserve_shared_ticker_slot using the EXACT same advisory lock!
    PERFORM pg_advisory_xact_lock(hashtext('stocker_shared_tickers_cap_50'));

    SELECT status INTO v_existing_status
    FROM public.shared_tickers
    WHERE symbol = v_symbol
    FOR UPDATE;

    -- Never resurrect archived symbols
    IF FOUND AND LOWER(COALESCE(v_existing_status, 'active')) = 'archived' THEN
        RETURN jsonb_build_object('symbol', v_symbol, 'status', 'archived', 'skipped_archived', true);
    END IF;

    -- R9: Require an existing admitted reservation (active/hydrating) AND enforce <= 50 cap!
    IF NOT FOUND THEN
        SELECT COUNT(*) INTO v_active_count
        FROM public.shared_tickers
        WHERE status IN ('active', 'hydrating');

        IF v_active_count >= 50 THEN
            RAISE EXCEPTION 'Hard cap of 50 active shared tickers reached (% active); cannot hydrate unreserved symbol %.',
                v_active_count, v_symbol;
        END IF;

        RAISE EXCEPTION 'Ticker % has no admitted reservation in shared_tickers; reserve via reserve_shared_ticker_slot before hydrating.',
            v_symbol;
    END IF;

    v_last_price := NULLIF(p_row->>'last_price', '')::numeric;
    v_reg_ts := COALESCE(
        NULLIF(p_row->>'regular_price_updated_at', '')::timestamptz,
        CASE WHEN v_last_price IS NOT NULL AND v_last_price > 0 THEN NOW() ELSE NULL END
    );

    -- R5: Update ONLY regular price & regular_price_updated_at; NEVER touch extended_price or extended_price_updated_at!
    UPDATE public.shared_tickers
    SET status = 'active',
        last_price = COALESCE(v_last_price, last_price),
        prev_close = COALESCE(NULLIF(p_row->>'prev_close', '')::numeric, prev_close),
        rsi_14 = NULLIF(p_row->>'rsi_14', '')::numeric,
        ma_50 = NULLIF(p_row->>'ma_50', '')::numeric,
        ma_200 = NULLIF(p_row->>'ma_200', '')::numeric,
        high_52w = NULLIF(p_row->>'high_52w', '')::numeric,
        low_52w = NULLIF(p_row->>'low_52w', '')::numeric,
        next_earnings_date = NULLIF(p_row->>'next_earnings_date', '')::date,
        conviction_score = NULLIF(p_row->>'conviction_score', '')::numeric,
        score_breakdown = COALESCE(p_row->'score_breakdown', score_breakdown, '{}'::jsonb),
        beginner_card = COALESCE(p_row->'beginner_card', beginner_card, '{}'::jsonb),
        traffic_lights = COALESCE(p_row->'traffic_lights', traffic_lights, '{}'::jsonb),
        fundamentals = COALESCE(p_row->'fundamentals', fundamentals, '{}'::jsonb),
        regular_price_updated_at = COALESCE(v_reg_ts, regular_price_updated_at),
        updated_at = COALESCE(NULLIF(p_row->>'updated_at', '')::timestamptz, NOW())
    WHERE symbol = v_symbol
      AND LOWER(COALESCE(status, 'active')) <> 'archived';

    RETURN jsonb_build_object('symbol', v_symbol, 'status', 'active', 'skipped_archived', false);
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Strict Least-Privilege Grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.audit_symbol_fifo_readonly(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.audit_owner_symbol_fifo_readonly(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dry_run_historical_fifo_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.repair_owner_historical_fifo() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_future_dated_ledger_anomalies(date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_retryable_alert_outbox(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.upsert_hydrated_ticker(jsonb) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION private.audit_symbol_fifo_readonly(uuid, text) FROM anon;
        REVOKE ALL ON FUNCTION private.audit_owner_symbol_fifo_readonly(text) FROM anon;
        REVOKE ALL ON FUNCTION public.dry_run_historical_fifo_audit() FROM anon;
        REVOKE ALL ON FUNCTION public.repair_owner_historical_fifo() FROM anon;
        REVOKE ALL ON FUNCTION public.get_future_dated_ledger_anomalies(date) FROM anon;
        REVOKE ALL ON FUNCTION public.get_retryable_alert_outbox(integer) FROM anon;
        REVOKE ALL ON FUNCTION public.upsert_hydrated_ticker(jsonb) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION private.audit_symbol_fifo_readonly(uuid, text) FROM authenticated;
        REVOKE ALL ON FUNCTION public.get_retryable_alert_outbox(integer) FROM authenticated;
        REVOKE ALL ON FUNCTION public.upsert_hydrated_ticker(jsonb) FROM authenticated;
        GRANT USAGE ON SCHEMA private TO authenticated;
        GRANT EXECUTE ON FUNCTION private.audit_owner_symbol_fifo_readonly(text) TO authenticated;
        GRANT EXECUTE ON FUNCTION public.dry_run_historical_fifo_audit() TO authenticated;
        GRANT EXECUTE ON FUNCTION public.repair_owner_historical_fifo() TO authenticated;
        GRANT EXECUTE ON FUNCTION public.get_future_dated_ledger_anomalies(date) TO authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.get_retryable_alert_outbox(integer) TO service_role;
        GRANT EXECUTE ON FUNCTION public.upsert_hydrated_ticker(jsonb) TO service_role;
    END IF;
END $$;
