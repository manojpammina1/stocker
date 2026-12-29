-- Migration 011: Exact NUMERIC(18,8) FIFO Integrity, Acquisition Fees in Cost Basis,
-- Immutable Manual/CSV Reference Reconciliation, Legacy 6-Decimal Compatibility,
-- Reserve Sleeve Migration, Unified IRS Calendar-Anniversary Tax Logic,
-- Atomic Outbox Claim + ET Quota RPC, and Explicit Service-Role Grants.
-- Remediates Codex Re-Audit Findings: C1.1–C1.4, H6, H9, H10, H12, M1, N1, N3, N5, N10.

-- ---------------------------------------------------------------------------
-- 1. C1.2, C1.3, C1.4: Immutable References, Original Shares & Acquisition Fees
-- ---------------------------------------------------------------------------

ALTER TABLE public.portfolio_lots
    ADD COLUMN IF NOT EXISTS original_shares numeric(18, 8),
    ADD COLUMN IF NOT EXISTS acquisition_fees numeric(14, 4) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS csv_ref text,
    ADD COLUMN IF NOT EXISTS manual_ref text;

UPDATE public.portfolio_lots
SET original_shares = shares
WHERE original_shares IS NULL;

UPDATE public.portfolio_lots
SET manual_ref = external_ref
WHERE manual_ref IS NULL AND external_ref LIKE 'manual:%';

UPDATE public.portfolio_lots
SET csv_ref = external_ref
WHERE csv_ref IS NULL AND external_ref LIKE 'rh:%';

-- H6: Migrate any legacy Reserve T-Bill lots mistakenly stored as satellite/core
UPDATE public.portfolio_lots
SET sleeve = 'reserve',
    target_weight_pct = 0,
    profit_target_pct = NULL,
    stop_loss_pct = NULL,
    updated_at = NOW()
WHERE UPPER(symbol) IN ('SGOV', 'SHV', 'BIL', 'USFR', 'TFLO')
  AND sleeve <> 'reserve';

CREATE UNIQUE INDEX IF NOT EXISTS idx_portfolio_lots_user_csv_ref
    ON public.portfolio_lots (user_id, csv_ref)
    WHERE csv_ref IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_portfolio_lots_user_manual_ref
    ON public.portfolio_lots (user_id, manual_ref)
    WHERE manual_ref IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. M1: Unified IRS Calendar-Anniversary Tax Functions (Leap-Year Safe)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_long_term_eligible(
    p_purchase_date date,
    p_as_of date DEFAULT CURRENT_DATE
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
    -- IRS Pub 550: More than 1 calendar year (e.g. Mar 1, 2027 -> Mar 2, 2028; Feb 29, 2028 -> Mar 1, 2029)
    SELECT p_as_of > (p_purchase_date + INTERVAL '1 year')::date;
$$;

CREATE OR REPLACE FUNCTION public.days_until_long_term(
    p_purchase_date date,
    p_as_of date DEFAULT CURRENT_DATE
)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
    SELECT GREATEST(0, (((p_purchase_date + INTERVAL '1 year')::date + 1) - p_as_of));
$$;

-- ---------------------------------------------------------------------------
-- 3. N10: Privacy-Safe Public Display Names (Never Expose Email Local-Part)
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
            WHEN p.display_name IS NULL
              OR TRIM(p.display_name) = ''
              OR POSITION('@' IN p.display_name) > 0
              OR LOWER(TRIM(p.display_name)) = LOWER(split_part(COALESCE(p.email, ''), '@', 1))
            THEN CASE WHEN p.role = 'owner' THEN 'Portfolio Owner' ELSE 'Friend Guest' END
            ELSE TRIM(p.display_name)
        END AS display_name
    FROM public.profiles p;
$$;

-- ---------------------------------------------------------------------------
-- 4. C1.1–C1.4: Hardened Atomic import_robinhood_csv() RPC
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.import_robinhood_csv(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid uuid := public.current_user_id();
    v_row jsonb;
    v_action text;
    v_symbol text;
    v_sleeve text;
    v_date date;
    v_shares numeric(18, 8);
    v_price numeric(14, 4);
    v_amount numeric(14, 4);
    v_fees numeric(14, 4);
    v_ext_ref text;
    v_legacy_ref text;
    v_desc text;
    v_lot_id uuid;
    v_tx_id uuid;
    v_match_count integer;
    v_remaining numeric(18, 8);
    v_take numeric(18, 8);
    v_lot record;
    v_total_avail numeric(18, 8);
    v_orig_shares numeric(18, 8);
    v_fee_part numeric(14, 4);
    v_cost_part numeric(14, 4);
    v_proc_part numeric(14, 4);
    v_total_realized numeric(14, 4);
    v_alloc_sum numeric(18, 8);
    v_buys_added integer := 0;
    v_sells_added integer := 0;
    v_divs_added integer := 0;
    v_skipped integer := 0;
    v_reconciled integer := 0;
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Owner authentication required for portfolio import';
    END IF;

    IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
        RAISE EXCEPTION 'Import payload must be a JSON array';
    END IF;

    -- Serialize concurrent imports for this owner
    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger_import:' || v_uid::text));

    FOR v_row IN
        SELECT elem
        FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(elem, ord)
        ORDER BY
            (elem ->> 'activityDate')::date ASC,
            CASE LOWER(TRIM(COALESCE(elem ->> 'action', '')))
                WHEN 'buy' THEN 1
                WHEN 'dividend' THEN 2
                WHEN 'sell' THEN 3
                ELSE 4
            END ASC,
            ord ASC
    LOOP
        v_action := LOWER(TRIM(COALESCE(v_row ->> 'action', '')));
        v_symbol := UPPER(TRIM(COALESCE(v_row ->> 'symbol', '')));
        v_sleeve := LOWER(TRIM(COALESCE(v_row ->> 'sleeve', 'satellite')));
        v_date := (v_row ->> 'activityDate')::date;
        v_shares := COALESCE((v_row ->> 'shares')::numeric(18, 8), 0);
        v_price := COALESCE((v_row ->> 'price')::numeric(14, 4), 0);
        v_amount := COALESCE((v_row ->> 'amount')::numeric(14, 4), 0);
        v_fees := COALESCE((v_row ->> 'fees')::numeric(14, 4), 0);
        v_ext_ref := NULLIF(TRIM(COALESCE(v_row ->> 'externalRef', '')), '');
        v_legacy_ref := NULLIF(TRIM(COALESCE(v_row ->> 'legacyRef', '')), '');
        v_desc := COALESCE(v_row ->> 'description', '');

        IF v_symbol IN ('SGOV', 'SHV', 'BIL', 'USFR', 'TFLO') THEN
            v_sleeve := 'reserve';
        ELSIF v_sleeve NOT IN ('core', 'satellite', 'reserve') THEN
            v_sleeve := 'satellite';
        END IF;

        IF v_ext_ref IS NULL THEN
            RAISE EXCEPTION 'Missing externalRef for % on %', v_symbol, v_date;
        END IF;

        -- C1.2: Backward-compatible dedupe checking both 8-decimal externalRef AND legacy 6-decimal ref
        IF v_legacy_ref IS NULL AND v_action IN ('buy', 'sell') THEN
            v_legacy_ref := 'rh:' || v_date::text || ':' || v_action || ':' || v_symbol || ':'
                || to_char(v_shares, 'FM999999999990.000000') || ':'
                || to_char(v_price, 'FM999999999990.0000') || ':'
                || to_char(ABS(v_amount), 'FM999999999990.00');
        END IF;

        IF EXISTS (
            SELECT 1 FROM public.transactions
            WHERE user_id = v_uid
              AND (external_ref = v_ext_ref OR (v_legacy_ref IS NOT NULL AND external_ref = v_legacy_ref))
        ) OR EXISTS (
            SELECT 1 FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND (
                  external_ref = v_ext_ref
                  OR csv_ref = v_ext_ref
                  OR (v_legacy_ref IS NOT NULL AND (external_ref = v_legacy_ref OR csv_ref = v_legacy_ref))
              )
        ) THEN
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        IF v_action = 'buy' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid buy quantity/price for % on %', v_symbol, v_date;
            END IF;

            -- C1.3: Match against original manual buy quantity (never remaining partial shares!)
            -- and preserve manual_ref immutably while attaching csv_ref.
            SELECT COUNT(*) INTO v_match_count
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND purchase_date = v_date
              AND manual_ref IS NOT NULL
              AND csv_ref IS NULL
              AND ABS(COALESCE(original_shares, shares) - v_shares) <= 0.0005
              AND ABS(entry_price - v_price) <= 0.02;

            IF v_match_count > 1 THEN
                RAISE EXCEPTION 'Ambiguous reconciliation for % on % (% matching manual fills); resolve manually before importing',
                    v_symbol, v_date, v_match_count;
            END IF;

            IF v_match_count = 1 THEN
                SELECT id INTO v_lot_id
                FROM public.portfolio_lots
                WHERE user_id = v_uid
                  AND symbol = v_symbol
                  AND purchase_date = v_date
                  AND manual_ref IS NOT NULL
                  AND csv_ref IS NULL
                  AND ABS(COALESCE(original_shares, shares) - v_shares) <= 0.0005
                  AND ABS(entry_price - v_price) <= 0.02
                LIMIT 1
                FOR UPDATE;

                UPDATE public.portfolio_lots
                SET csv_ref = v_ext_ref,
                    acquisition_fees = GREATEST(acquisition_fees, v_fees),
                    updated_at = NOW()
                WHERE id = v_lot_id;

                v_reconciled := v_reconciled + 1;
                CONTINUE;
            END IF;

            INSERT INTO public.portfolio_lots (
                user_id, symbol, sleeve, shares, original_shares, entry_price, acquisition_fees,
                purchase_date, target_weight_pct, profit_target_pct, stop_loss_pct, status, notes,
                external_ref, csv_ref
            ) VALUES (
                v_uid, v_symbol, v_sleeve, v_shares, v_shares, v_price, v_fees,
                v_date,
                CASE WHEN v_sleeve = 'core' THEN 25 WHEN v_sleeve = 'reserve' THEN 0 ELSE 10 END,
                CASE WHEN v_sleeve = 'reserve' THEN NULL ELSE 25 END,
                CASE WHEN v_sleeve = 'reserve' THEN NULL WHEN v_sleeve = 'core' THEN 20 ELSE 15 END,
                'open',
                LEFT('Robinhood CSV: ' || v_desc, 250),
                v_ext_ref, v_ext_ref
            )
            RETURNING id INTO v_lot_id;

            INSERT INTO public.transactions (
                user_id, lot_id, symbol, action, shares, price, total_amount, fees, executed_at, notes, external_ref
            ) VALUES (
                v_uid, v_lot_id, v_symbol, 'buy', v_shares, v_price,
                ROUND(ABS(v_amount), 2), v_fees,
                (v_date::text || 'T14:30:00Z')::timestamptz,
                LEFT('Robinhood CSV buy: ' || v_desc, 250),
                v_ext_ref
            );

            v_buys_added := v_buys_added + 1;

        ELSIF v_action = 'sell' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid sell quantity/price for % on %', v_symbol, v_date;
            END IF;

            -- C1.1: Lock ALL eligible lots FIRST before computing availability (exact NUMERIC(18,8)!)
            PERFORM 1
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND status IN ('open', 'partial')
              AND purchase_date <= v_date
            FOR UPDATE;

            SELECT COALESCE(SUM(shares), 0) INTO v_total_avail
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND status IN ('open', 'partial')
              AND purchase_date <= v_date;

            IF v_total_avail < v_shares THEN
                RAISE EXCEPTION 'Cannot import sell of % shares of % on %: only % shares acquired on or before % are available. Import earlier buy history first.',
                    v_shares, v_symbol, v_date, v_total_avail, v_date;
            END IF;

            INSERT INTO public.transactions (
                user_id, symbol, action, shares, price, total_amount, fees, realized_pnl, executed_at, notes, external_ref
            ) VALUES (
                v_uid, v_symbol, 'sell', v_shares, v_price,
                ROUND(ABS(v_amount), 2), v_fees, 0,
                (v_date::text || 'T15:00:00Z')::timestamptz,
                LEFT('Robinhood CSV sell: ' || v_desc, 250),
                v_ext_ref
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
                  AND purchase_date <= v_date
                ORDER BY purchase_date ASC, created_at ASC, id ASC
                FOR UPDATE
            LOOP
                EXIT WHEN v_remaining = 0;

                v_take := LEAST(v_lot.shares, v_remaining);
                v_orig_shares := GREATEST(v_lot.orig_shares, v_lot.shares);
                -- C1.4: Include proportional acquisition fees in IRS Pub 550 cost basis!
                v_fee_part := CASE
                    WHEN v_orig_shares > 0 THEN ROUND(v_lot.acq_fees * (v_take / v_orig_shares), 4)
                    ELSE 0
                END;
                v_cost_part := ROUND((v_take * v_lot.entry_price) + v_fee_part, 4);
                v_proc_part := ROUND((v_take * v_price) - (v_fees * (v_take / v_shares)), 4);
                v_total_realized := v_total_realized + (v_proc_part - v_cost_part);

                IF v_lot.shares = v_take THEN
                    UPDATE public.portfolio_lots
                    SET shares = 0,
                        status = 'closed',
                        updated_at = NOW()
                    WHERE id = v_lot.id;
                ELSE
                    UPDATE public.portfolio_lots
                    SET shares = v_lot.shares - v_take,
                        status = 'partial',
                        updated_at = NOW()
                    WHERE id = v_lot.id;
                END IF;

                INSERT INTO public.lot_sale_allocations (
                    user_id, lot_id, transaction_id, symbol, shares_sold,
                    cost_basis, proceeds, realized_pnl, sold_date, is_long_term
                ) VALUES (
                    v_uid, v_lot.id, v_tx_id, v_symbol, v_take,
                    v_cost_part, v_proc_part, ROUND(v_proc_part - v_cost_part, 4),
                    v_date, public.is_long_term_eligible(v_lot.purchase_date, v_date)
                );

                v_remaining := v_remaining - v_take;
            END LOOP;

            -- C1.1: Strict post-allocation invariant assertion (zero silent inventory loss!)
            SELECT COALESCE(SUM(shares_sold), 0) INTO v_alloc_sum
            FROM public.lot_sale_allocations
            WHERE transaction_id = v_tx_id;

            IF v_remaining <> 0 OR v_alloc_sum <> v_shares THEN
                RAISE EXCEPTION 'FIFO allocation invariant violation for % on %: requested %, allocated %, residual %',
                    v_symbol, v_date, v_shares, v_alloc_sum, v_remaining;
            END IF;

            UPDATE public.transactions
            SET realized_pnl = ROUND(v_total_realized, 4)
            WHERE id = v_tx_id;

            v_sells_added := v_sells_added + 1;

        ELSIF v_action = 'dividend' THEN
            INSERT INTO public.transactions (
                user_id, symbol, action, shares, price, total_amount, fees, executed_at, notes, external_ref
            ) VALUES (
                v_uid, NULLIF(v_symbol, ''), 'dividend',
                CASE WHEN v_shares > 0 THEN v_shares ELSE NULL END,
                CASE WHEN v_price > 0 THEN v_price ELSE NULL END,
                ROUND(v_amount, 2), v_fees,
                (v_date::text || 'T16:00:00Z')::timestamptz,
                LEFT('Robinhood CSV dividend: ' || v_desc, 250),
                v_ext_ref
            );

            v_divs_added := v_divs_added + 1;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'buys_added', v_buys_added,
        'sells_added', v_sells_added,
        'dividends_added', v_divs_added,
        'reconciled', v_reconciled,
        'skipped', v_skipped
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. C3: Hardened Atomic record_confirmed_fills() Preserving Immutable manual_ref
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_confirmed_fills(p_fills jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid uuid := public.current_user_id();
    v_row jsonb;
    v_symbol text;
    v_sleeve text;
    v_date date;
    v_shares numeric(18, 8);
    v_price numeric(14, 4);
    v_fees numeric(14, 4);
    v_ext_ref text;
    v_lot_id uuid;
    v_inserted integer := 0;
    v_skipped integer := 0;
BEGIN
    IF v_uid IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Owner authentication required';
    END IF;

    IF p_fills IS NULL OR jsonb_typeof(p_fills) <> 'array' THEN
        RAISE EXCEPTION 'Fills payload must be a JSON array';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger_import:' || v_uid::text));

    FOR v_row IN SELECT elem FROM jsonb_array_elements(p_fills) AS elem
    LOOP
        v_symbol := UPPER(TRIM(COALESCE(v_row ->> 'symbol', '')));
        v_sleeve := LOWER(TRIM(COALESCE(v_row ->> 'sleeve', 'satellite')));
        v_date := (v_row ->> 'purchaseDate')::date;
        v_shares := COALESCE((v_row ->> 'shares')::numeric(18, 8), 0);
        v_price := COALESCE((v_row ->> 'price')::numeric(14, 4), 0);
        v_fees := COALESCE((v_row ->> 'fees')::numeric(14, 4), 0);
        v_ext_ref := NULLIF(TRIM(COALESCE(v_row ->> 'externalRef', '')), '');

        IF v_symbol = '' OR v_shares <= 0 OR v_price <= 0 OR v_ext_ref IS NULL THEN
            RAISE EXCEPTION 'Invalid confirmed fill for %: positive shares, price, and reference required', v_symbol;
        END IF;

        IF v_symbol IN ('SGOV', 'SHV', 'BIL', 'USFR', 'TFLO') THEN
            v_sleeve := 'reserve';
        ELSIF v_sleeve NOT IN ('core', 'satellite', 'reserve') THEN
            v_sleeve := 'satellite';
        END IF;

        -- Immutable idempotency check (survives CSV reconciliation because manual_ref is never overwritten!)
        IF EXISTS (
            SELECT 1 FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND (external_ref = v_ext_ref OR manual_ref = v_ext_ref)
        ) THEN
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        INSERT INTO public.portfolio_lots (
            user_id, symbol, sleeve, shares, original_shares, entry_price, acquisition_fees,
            purchase_date, target_weight_pct, profit_target_pct, stop_loss_pct, status, notes,
            external_ref, manual_ref
        ) VALUES (
            v_uid, v_symbol, v_sleeve, v_shares, v_shares, v_price, v_fees,
            v_date,
            CASE WHEN v_sleeve = 'core' THEN 25 WHEN v_sleeve = 'reserve' THEN 0 ELSE 10 END,
            CASE WHEN v_sleeve = 'reserve' THEN NULL ELSE 25 END,
            CASE WHEN v_sleeve = 'reserve' THEN NULL WHEN v_sleeve = 'core' THEN 20 ELSE 15 END,
            'open',
            'Confirmed Robinhood execution',
            v_ext_ref, v_ext_ref
        )
        RETURNING id INTO v_lot_id;

        INSERT INTO public.transactions (
            user_id, lot_id, symbol, action, shares, price, total_amount, fees, executed_at, notes, external_ref
        ) VALUES (
            v_uid, v_lot_id, v_symbol, 'buy', v_shares, v_price,
            ROUND((v_shares * v_price) + v_fees, 2), v_fees,
            (v_date::text || 'T19:45:00Z')::timestamptz,
            'Confirmed Robinhood execution',
            v_ext_ref
        );

        v_inserted := v_inserted + 1;
    END LOOP;

    RETURN jsonb_build_object('inserted', v_inserted, 'skipped', v_skipped);
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. H9 & H12: Atomic Alert Outbox Claim + Daily ET Quota Reservation RPC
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
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('stocker_alert_outbox:' || p_event_type || ':' || p_trading_date_et::text));

    SELECT dedupe_key, status, updated_at INTO v_existing
    FROM public.alert_outbox
    WHERE dedupe_key = p_dedupe_key
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing.status = 'sent' THEN
            RETURN jsonb_build_object('claimed', false, 'reason', 'already_sent');
        END IF;
        -- Active in-flight claim (< 2 min old) blocks concurrent duplicate sends
        IF v_existing.status = 'claimed' AND v_existing.updated_at > NOW() - INTERVAL '2 minutes' THEN
            RETURN jsonb_build_object('claimed', false, 'reason', 'in_flight');
        END IF;
        -- Stale claim or previous failed delivery -> reclaim for retry
        UPDATE public.alert_outbox
        SET status = 'claimed',
            attempts = attempts + 1,
            updated_at = NOW()
        WHERE dedupe_key = p_dedupe_key;
        RETURN jsonb_build_object('claimed', true, 'reason', 'reclaimed_retry');
    END IF;

    IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 THEN
        SELECT COUNT(*) INTO v_daily_count
        FROM public.alert_outbox
        WHERE event_type = p_event_type
          AND trading_date_et = p_trading_date_et
          AND status IN ('sent', 'claimed');
        IF v_daily_count >= p_daily_limit THEN
            RETURN jsonb_build_object('claimed', false, 'reason', 'daily_quota_reached', 'daily_count', v_daily_count);
        END IF;
    END IF;

    INSERT INTO public.alert_outbox (dedupe_key, event_type, symbol, trading_date_et, status, attempts, updated_at)
    VALUES (p_dedupe_key, p_event_type, p_symbol, p_trading_date_et, 'claimed', 1, NOW());

    RETURN jsonb_build_object('claimed', true, 'reason', 'new_claim');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) FROM authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT ALL ON public.alert_outbox, public.lot_sale_allocations TO service_role;
        GRANT EXECUTE ON FUNCTION public.reserve_shared_ticker_slot(text, uuid, text, text) TO service_role;
        GRANT EXECUTE ON FUNCTION public.claim_alert_outbox(text, text, text, date, integer) TO service_role;
    END IF;
END $$;
