-- Migration 013: Final Pre-Launch P0/P1 Database Hardening
-- Remediates Codex Final Re-Audit Findings:
--   C1-A: Authenticated owner-scoped FIFO rebuild (derives auth.uid() & checks private.is_owner())
--   C1-B: Backdated sales trigger atomic chronological FIFO reconstruction
--   C2 / N7: Atomic upsert_hydrated_ticker RPC locking row FOR UPDATE (eliminates hydration archive race)
--   H7 / E5: SQL-native unpaginated lot-level wash-sale lock RPC (catches mixed-lot losses)
--   H8: Rebuild sale allocations whenever acquisition fees change + backfill existing upgraded lots
--   H9 / E18: Permanent daily quota consumption once any user-facing channel delivers + outbox payload for retries
--   M9: SQL-native owner portfolio summary & tax timer RPC (AGENTS.md deterministic SQL math)
--   M10 / N10: Never expose custom owner display names in public RPC
--   E10 / E11 / E12: Clean repeated legacy-6dec imports, tolerance-safe reconciled matches, and manual fee/date conflict checks

-- ---------------------------------------------------------------------------
-- 1. H9: Store alert payload on alert_outbox so background retry job can replay failed events
-- ---------------------------------------------------------------------------

ALTER TABLE public.alert_outbox
    ADD COLUMN IF NOT EXISTS payload jsonb;

-- ---------------------------------------------------------------------------
-- 2. M10 / N10: Strict Owner Privacy on get_public_display_names()
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_public_display_names()
RETURNS TABLE (id uuid, display_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        p.id,
        CASE
            -- Never leak owner's custom display name or email local-part publicly
            WHEN p.role = 'owner' THEN 'Portfolio Owner'
            WHEN p.display_name IS NULL
              OR TRIM(p.display_name) = ''
              OR POSITION('@' IN p.display_name) > 0
              OR LOWER(TRIM(p.display_name)) = LOWER(split_part(COALESCE(p.email, ''), '@', 1))
            THEN 'Friend Guest'
            ELSE TRIM(p.display_name)
        END AS display_name
    FROM public.profiles p;
$$;

-- ---------------------------------------------------------------------------
-- 3. C1-A & C1-B: Owner-Authorized Atomic Symbol FIFO Rebuild
-- ---------------------------------------------------------------------------

-- Internal-only helper (cannot be called by anon or authenticated directly)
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

-- Owner-scoped session-derived wrapper callable from SECURITY INVOKER owner RPCs (Fixes C1-A!)
CREATE OR REPLACE FUNCTION private.rebuild_owner_symbol_fifo(p_symbol text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_clean text := UPPER(TRIM(COALESCE(p_symbol, '')));
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the authenticated portfolio owner can rebuild FIFO allocations.';
    END IF;
    IF v_clean = '' THEN
        RAISE EXCEPTION 'Symbol is required for FIFO rebuild.';
    END IF;
    PERFORM private.rebuild_symbol_fifo_internal(v_uid, v_clean);
END;
$$;

-- H8 Upgrade Backfill: Recalculate any existing pre-011/012 lots that have acquisition_fees > 0 AND sales
DO $$
DECLARE
    v_pair record;
BEGIN
    FOR v_pair IN
        SELECT DISTINCT l.user_id, l.symbol
        FROM public.portfolio_lots l
        WHERE COALESCE(l.acquisition_fees, 0) > 0
          AND EXISTS (
              SELECT 1 FROM public.transactions t
              WHERE t.user_id = l.user_id AND t.symbol = l.symbol AND t.action = 'sell'
          )
    LOOP
        PERFORM private.rebuild_symbol_fifo_internal(v_pair.user_id, v_pair.symbol);
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 4. C1-A, C1-B, H8, E10, E11, E12: Hardened import_robinhood_csv & record_confirmed_fills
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
    v_prev_acq_fee numeric(14, 4);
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
        v_fees := GREATEST(0, COALESCE((v_row->>'fees')::numeric(14, 4), 0));
        v_desc := COALESCE(v_row->>'description', '');
        v_trans_code := UPPER(COALESCE(v_row->>'transCode', v_action));

        IF v_ext_ref IS NULL OR v_symbol = '' OR v_date IS NULL THEN
            RAISE EXCEPTION 'Invalid CSV row: missing externalRef, symbol, or activityDate.';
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

        -- 1. Check exact external_ref match (E10, E11, E12)
        SELECT id, symbol, action, COALESCE(shares, 0) AS shares, COALESCE(price, 0) AS price,
               COALESCE(total_amount, 0) AS total_amount, COALESCE(fees, 0) AS fees,
               legacy_ref
        INTO v_existing_tx
        FROM public.transactions
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR legacy_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            -- E10: Upgraded 6-dec legacy rows tolerate <= 0.0000005 share rounding; reconciled manual rows tolerate <= $0.01 price rounding
            v_shares_match := CASE
                WHEN v_existing_tx.legacy_ref IS NOT NULL THEN ABS(v_existing_tx.shares - v_shares) <= 0.0000005
                ELSE v_existing_tx.shares = v_shares
            END;
            v_price_match := CASE
                WHEN v_existing_tx.legacy_ref IS NOT NULL THEN ABS(v_existing_tx.price - v_price) <= 0.01
                ELSE v_existing_tx.price = v_price
            END;

            IF v_existing_tx.symbol <> v_symbol
               OR v_existing_tx.action <> v_action
               OR (v_action IN ('buy', 'sell') AND (
                    NOT v_shares_match
                    OR NOT v_price_match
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
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid buy row for %: shares and price must be strictly positive.', v_symbol;
            END IF;

            -- C1.3 & H8: Reconcile against unlinked manual fill; rebuild FIFO if acquisition_fees changed!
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
                SELECT COALESCE(acquisition_fees, 0) INTO v_prev_acq_fee
                FROM public.portfolio_lots
                WHERE id = v_existing_lot_id
                FOR UPDATE;

                UPDATE public.portfolio_lots
                SET csv_ref = v_ext_ref,
                    acquisition_fees = GREATEST(acquisition_fees, v_fees),
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')'),
                    updated_at = NOW()
                WHERE id = v_existing_lot_id;

                UPDATE public.transactions
                SET legacy_ref = COALESCE(legacy_ref, external_ref),
                    external_ref = v_ext_ref,
                    fees = GREATEST(COALESCE(fees, 0), v_fees),
                    notes = CONCAT('Reconciled Robinhood CSV (', v_trans_code, ')')
                WHERE lot_id = v_existing_lot_id AND action = 'buy';

                -- H8: If acquisition fees increased and sales already exist for this symbol, schedule atomic FIFO rebuild!
                IF v_fees > v_prev_acq_fee AND EXISTS (
                    SELECT 1 FROM public.transactions
                    WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell'
                ) THEN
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

            -- E2: Backdated buy predating/matching existing sell schedules atomic FIFO rebuild!
            IF v_max_sell_date IS NOT NULL AND v_date <= v_max_sell_date THEN
                IF NOT (v_symbol = ANY(v_symbols_to_rebuild)) THEN
                    v_symbols_to_rebuild := array_append(v_symbols_to_rebuild, v_symbol);
                END IF;
            END IF;

            v_buys_added := v_buys_added + 1;

        -- 4. SELL (C1-B: backdated sells also trigger atomic chronological rebuild!)
        ELSIF v_action = 'sell' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid sell row for %: shares and price must be strictly positive.', v_symbol;
            END IF;

            SELECT MAX((executed_at AT TIME ZONE 'UTC')::date) INTO v_max_sell_date
            FROM public.transactions
            WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell';

            v_seq := nextval('public.lot_execution_seq');

            -- C1-B: If this symbol is already scheduled for rebuild OR this sell predates an existing sell,
            -- stage the sell row and let rebuild_owner_symbol_fifo compute exact chronological FIFO!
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

    -- C1-A, C1-B, H8: Rebuild affected symbols ONCE at end of batch inside the same owner-serialized transaction!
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
    v_prev_acq_fee numeric(14, 4);
    v_max_sell_date date;
    v_seq bigint;
    v_lot_id uuid;
    v_inserted integer := 0;
    v_reconciled integer := 0;
    v_skipped integer := 0;
    v_symbols_to_rebuild text[] := ARRAY[]::text[];
    v_sym_rebuild text;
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

        -- E12: Strict conflict check including purchase_date AND acquisition_fees!
        SELECT id, symbol, COALESCE(original_shares, shares) AS orig_shares,
               entry_price, COALESCE(acquisition_fees, 0) AS acq_fees, purchase_date, csv_ref
        INTO v_existing_lot
        FROM public.portfolio_lots
        WHERE user_id = v_uid
          AND (external_ref = v_ext_ref OR manual_ref = v_ext_ref)
        LIMIT 1;

        IF FOUND THEN
            IF v_existing_lot.symbol <> v_symbol
               OR v_existing_lot.orig_shares <> v_shares
               OR (CASE WHEN v_existing_lot.csv_ref IS NOT NULL THEN ABS(v_existing_lot.entry_price - v_price) > 0.01 ELSE v_existing_lot.entry_price <> v_price END)
               OR v_existing_lot.purchase_date <> v_date
               OR (CASE WHEN v_existing_lot.csv_ref IS NOT NULL THEN (v_fees <> 0 AND v_fees <> v_existing_lot.acq_fees) ELSE v_existing_lot.acq_fees <> v_fees END)
            THEN
                RAISE EXCEPTION 'Conflicting manual fill detected for existing reference % (%): stored lot differs in quantity, price, date, or fees.',
                    v_ext_ref, v_symbol;
            END IF;
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        -- E11 & H8: Reverse reconciliation against existing unlinked CSV lot; rebuild FIFO if fees changed!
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
            SELECT COALESCE(acquisition_fees, 0) INTO v_prev_acq_fee
            FROM public.portfolio_lots
            WHERE id = v_csv_lot_id
            FOR UPDATE;

            UPDATE public.portfolio_lots
            SET manual_ref = v_ext_ref,
                acquisition_fees = GREATEST(acquisition_fees, v_fees),
                updated_at = NOW()
            WHERE id = v_csv_lot_id;

            UPDATE public.transactions
            SET fees = GREATEST(COALESCE(fees, 0), v_fees)
            WHERE lot_id = v_csv_lot_id AND action = 'buy';

            IF v_fees > v_prev_acq_fee AND EXISTS (
                SELECT 1 FROM public.transactions
                WHERE user_id = v_uid AND symbol = v_symbol AND action = 'sell'
            ) THEN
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
-- 5. H7 & E5: SQL-Native Unpaginated Lot-Level Wash-Sale Lock RPC
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_active_wash_sale_locks(
    p_as_of date DEFAULT CURRENT_DATE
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
        -- Fallback for legacy sell rows without lot_sale_allocations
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

-- ---------------------------------------------------------------------------
-- 6. M9: Deterministic SQL Owner Portfolio Summary & Tax Timer RPC
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_owner_portfolio_summary(
    p_live_prices jsonb DEFAULT '{}'::jsonb,
    p_as_of date DEFAULT CURRENT_DATE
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
            COALESCE(
                NULLIF((p_live_prices ->> UPPER(l.symbol))::numeric, 0),
                l.entry_price
            )::numeric(14, 4) AS live_price,
            COALESCE(l.original_shares, l.shares) AS orig_shares,
            l.purchase_date
        FROM public.portfolio_lots l
        WHERE private.is_owner()
          AND l.user_id = auth.uid()
          AND l.status IN ('open', 'partial')
          AND l.shares > 0
    ),
    calc AS (
        SELECT
            b.*,
            ROUND(
                (b.shares * b.entry_price)
                + CASE WHEN b.orig_shares > 0 THEN b.acquisition_fees * (b.shares / b.orig_shares) ELSE 0 END,
                2
            )::numeric(18, 2) AS cost_basis,
            ROUND(b.shares * b.live_price, 2)::numeric(18, 2) AS market_value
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
        ROUND(c.market_value - c.cost_basis, 2)::numeric(18, 2) AS pnl_usd,
        CASE WHEN c.cost_basis > 0 THEN ROUND(((c.market_value - c.cost_basis) / c.cost_basis) * 100.0, 2)::numeric(10, 2) ELSE 0 END AS pnl_pct,
        GREATEST(0, (p_as_of - c.purchase_date))::integer AS days_held,
        public.days_until_long_term(c.purchase_date, p_as_of) AS days_remaining,
        public.is_long_term_eligible(c.purchase_date, p_as_of) AS is_long_term,
        ((c.purchase_date + INTERVAL '1 year')::date + 1)::date AS eligible_date
    FROM calc c
    ORDER BY c.purchase_date DESC, c.symbol ASC;
$$;

-- ---------------------------------------------------------------------------
-- 7. H9 & E18: Permanent Partial-Delivery Quota Accounting in claim_alert_outbox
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
        IF v_existing.status = 'claimed' AND v_existing.updated_at > NOW() - INTERVAL '2 minutes' THEN
            RETURN jsonb_build_object(
                'claimed', false,
                'reason', 'in_flight',
                'channels_delivered', v_existing.channels_delivered
            );
        END IF;

        v_has_prior_delivery :=
            COALESCE((v_existing.channels_delivered->>'discord')::boolean, FALSE)
            OR COALESCE((v_existing.channels_delivered->>'resend')::boolean, FALSE)
            OR COALESCE((v_existing.channels_delivered->>'web_push_count')::integer, 0) > 0;

        IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 AND NOT v_has_prior_delivery THEN
            -- H9/E18: Any row that delivered to >=1 user-facing channel permanently consumes a quota slot!
            SELECT COUNT(*) INTO v_daily_count
            FROM public.alert_outbox
            WHERE event_type = p_event_type
              AND trading_date_et = p_trading_date_et
              AND dedupe_key <> p_dedupe_key
              AND (
                  status = 'sent'
                  OR (status = 'claimed' AND updated_at > NOW() - INTERVAL '2 minutes')
                  OR COALESCE((channels_delivered->>'discord')::boolean, FALSE)
                  OR COALESCE((channels_delivered->>'resend')::boolean, FALSE)
                  OR COALESCE((channels_delivered->>'web_push_count')::integer, 0) > 0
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
        -- H9/E18: Count sent, active claimed, AND partially-delivered rows toward daily quota!
        SELECT COUNT(*) INTO v_daily_count
        FROM public.alert_outbox
        WHERE event_type = p_event_type
          AND trading_date_et = p_trading_date_et
          AND (
              status = 'sent'
              OR (status = 'claimed' AND updated_at > NOW() - INTERVAL '2 minutes')
              OR COALESCE((channels_delivered->>'discord')::boolean, FALSE)
              OR COALESCE((channels_delivered->>'resend')::boolean, FALSE)
              OR COALESCE((channels_delivered->>'web_push_count')::integer, 0) > 0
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

-- ---------------------------------------------------------------------------
-- 8. C2 / H11 / N7: Atomic Non-Resurrecting Ticker Hydration RPC (service_role ONLY)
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
BEGIN
    IF v_symbol = '' THEN
        RAISE EXCEPTION 'symbol is required for upsert_hydrated_ticker.';
    END IF;

    SELECT status INTO v_existing_status
    FROM public.shared_tickers
    WHERE symbol = v_symbol
    FOR UPDATE;

    IF FOUND AND LOWER(COALESCE(v_existing_status, 'active')) = 'archived' THEN
        RETURN jsonb_build_object('symbol', v_symbol, 'status', 'archived', 'skipped_archived', true);
    END IF;

    INSERT INTO public.shared_tickers (
        symbol, status, last_price, prev_close, rsi_14, ma_50, ma_200,
        high_52w, low_52w, next_earnings_date, conviction_score,
        score_breakdown, beginner_card, traffic_lights, fundamentals, updated_at
    ) VALUES (
        v_symbol,
        'active',
        NULLIF(p_row->>'last_price', '')::numeric,
        NULLIF(p_row->>'prev_close', '')::numeric,
        NULLIF(p_row->>'rsi_14', '')::numeric,
        NULLIF(p_row->>'ma_50', '')::numeric,
        NULLIF(p_row->>'ma_200', '')::numeric,
        NULLIF(p_row->>'high_52w', '')::numeric,
        NULLIF(p_row->>'low_52w', '')::numeric,
        NULLIF(p_row->>'next_earnings_date', '')::date,
        NULLIF(p_row->>'conviction_score', '')::numeric,
        p_row->'score_breakdown',
        p_row->'beginner_card',
        p_row->'traffic_lights',
        p_row->'fundamentals',
        COALESCE(NULLIF(p_row->>'updated_at', '')::timestamptz, NOW())
    )
    ON CONFLICT (symbol) DO UPDATE SET
        status = 'active',
        last_price = EXCLUDED.last_price,
        prev_close = EXCLUDED.prev_close,
        rsi_14 = EXCLUDED.rsi_14,
        ma_50 = EXCLUDED.ma_50,
        ma_200 = EXCLUDED.ma_200,
        high_52w = EXCLUDED.high_52w,
        low_52w = EXCLUDED.low_52w,
        next_earnings_date = EXCLUDED.next_earnings_date,
        conviction_score = EXCLUDED.conviction_score,
        score_breakdown = EXCLUDED.score_breakdown,
        beginner_card = EXCLUDED.beginner_card,
        traffic_lights = EXCLUDED.traffic_lights,
        fundamentals = EXCLUDED.fundamentals,
        updated_at = EXCLUDED.updated_at
    WHERE LOWER(COALESCE(public.shared_tickers.status, 'active')) <> 'archived';

    RETURN jsonb_build_object('symbol', v_symbol, 'status', 'active', 'skipped_archived', false);
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Strict Least-Privilege Grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.rebuild_symbol_fifo_internal(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.rebuild_owner_symbol_fifo(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_active_wash_sale_locks(date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_owner_portfolio_summary(jsonb, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.upsert_hydrated_ticker(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION private.rebuild_symbol_fifo_internal(uuid, text) FROM anon;
        REVOKE ALL ON FUNCTION private.rebuild_owner_symbol_fifo(text) FROM anon;
        REVOKE ALL ON FUNCTION public.get_active_wash_sale_locks(date) FROM anon;
        REVOKE ALL ON FUNCTION public.get_owner_portfolio_summary(jsonb, date) FROM anon;
        REVOKE ALL ON FUNCTION public.upsert_hydrated_ticker(jsonb) FROM anon;
        REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION private.rebuild_symbol_fifo_internal(uuid, text) FROM authenticated;
        REVOKE ALL ON FUNCTION public.upsert_hydrated_ticker(jsonb) FROM authenticated;
        REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM authenticated;
        -- C1-A: Grant schema usage + owner-validated wrapper to authenticated (checks private.is_owner() & auth.uid()!)
        GRANT USAGE ON SCHEMA private TO authenticated;
        GRANT EXECUTE ON FUNCTION private.rebuild_owner_symbol_fifo(text) TO authenticated;
        GRANT EXECUTE ON FUNCTION public.get_active_wash_sale_locks(date) TO authenticated;
        GRANT EXECUTE ON FUNCTION public.get_owner_portfolio_summary(jsonb, date) TO authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.upsert_hydrated_ticker(jsonb) TO service_role;
        GRANT EXECUTE ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) TO service_role;
    END IF;
END $$;
