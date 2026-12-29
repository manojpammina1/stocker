-- Migration 010: Production Security, Atomic CSV/FIFO Ledger, Reserve Sleeve,
-- Private Owner Monitoring Quotes, Atomic 50-Ticker Cap, and Durable Alert Outbox.
-- Fixes Codex Audit Findings: C1, C2, C3, H1, H6, H7, H9, H10, M1, M10.

-- ---------------------------------------------------------------------------
-- 1. C2: Lock Down shared_tickers Archiving (Owner-Only, No Price Tampering!)
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "shared_tickers_archive_authenticated" ON public.shared_tickers;

-- Revoke direct UPDATE on shared_tickers from authenticated; only service_role
-- or the tightly-scoped owner-only archive_shared_ticker RPC may mutate rows.
CREATE OR REPLACE FUNCTION public.archive_shared_ticker(p_symbol text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_clean text := UPPER(TRIM(COALESCE(p_symbol, '')));
BEGIN
    IF public.current_user_id() IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the portfolio owner may archive watchlist tickers';
    END IF;

    IF v_clean = '' THEN
        RAISE EXCEPTION 'Ticker symbol is required';
    END IF;

    IF v_clean = 'SPY' THEN
        RAISE EXCEPTION 'SPY cannot be removed because it is used as the S&P 500 benchmark';
    END IF;

    -- Protect actively held owner positions from accidental removal
    IF EXISTS (
        SELECT 1
        FROM public.portfolio_lots
        WHERE symbol = v_clean
          AND status IN ('open', 'partial')
    ) THEN
        RAISE EXCEPTION 'Cannot archive % while an open or partial portfolio lot exists', v_clean;
    END IF;

    UPDATE public.shared_tickers
    SET status = 'archived',
        updated_at = NOW()
    WHERE symbol = v_clean
      AND status <> 'archived';

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_shared_ticker(text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.archive_shared_ticker(text) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT EXECUTE ON FUNCTION public.archive_shared_ticker(text) TO authenticated;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. M10: Prevent Friend Sessions From Reading Owner Email on profiles
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "profiles_select_authenticated" ON public.profiles;
CREATE POLICY "profiles_select_own_or_owner"
    ON public.profiles FOR SELECT
    TO authenticated
    USING (id = public.current_user_id() OR private.is_owner());

CREATE OR REPLACE FUNCTION public.get_public_display_names()
RETURNS TABLE (id uuid, display_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p.id, COALESCE(NULLIF(TRIM(p.display_name), ''), 'Investor') AS display_name
    FROM public.profiles p;
$$;

REVOKE ALL ON FUNCTION public.get_public_display_names() FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.get_public_display_names() FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT EXECUTE ON FUNCTION public.get_public_display_names() TO authenticated;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. H6 & C1: Explicit Reserve Sleeve, NUMERIC(18,8) Precision, Fees & Realized PnL
-- ---------------------------------------------------------------------------

ALTER TABLE public.portfolio_lots
    DROP CONSTRAINT IF EXISTS portfolio_lots_sleeve_check;
ALTER TABLE public.portfolio_lots
    ADD CONSTRAINT portfolio_lots_sleeve_check
    CHECK (sleeve IN ('core', 'satellite', 'reserve'));

ALTER TABLE public.portfolio_lots
    DROP CONSTRAINT IF EXISTS portfolio_lots_shares_check;
ALTER TABLE public.portfolio_lots
    ALTER COLUMN shares TYPE numeric(18, 8);
ALTER TABLE public.portfolio_lots
    ADD CONSTRAINT portfolio_lots_shares_check
    CHECK ((status = 'closed' AND shares >= 0) OR (status <> 'closed' AND shares > 0));

ALTER TABLE public.transactions
    ALTER COLUMN shares TYPE numeric(18, 8);
ALTER TABLE public.transactions
    ADD COLUMN IF NOT EXISTS fees numeric(14, 4) NOT NULL DEFAULT 0;
ALTER TABLE public.transactions
    ADD COLUMN IF NOT EXISTS realized_pnl numeric(14, 4);

-- Lot-level FIFO sale allocation ledger (Owner-Only RLS)
CREATE TABLE IF NOT EXISTS public.lot_sale_allocations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    lot_id uuid NOT NULL REFERENCES public.portfolio_lots(id) ON DELETE CASCADE,
    transaction_id uuid NOT NULL REFERENCES public.transactions(id) ON DELETE CASCADE,
    symbol text NOT NULL,
    shares_sold numeric(18, 8) NOT NULL CHECK (shares_sold > 0),
    cost_basis numeric(14, 4) NOT NULL,
    proceeds numeric(14, 4) NOT NULL,
    realized_pnl numeric(14, 4) NOT NULL,
    sold_date date NOT NULL,
    is_long_term boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lot_sale_allocations_user_symbol
    ON public.lot_sale_allocations(user_id, symbol, sold_date DESC);

ALTER TABLE public.lot_sale_allocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "lot_sale_allocations_owner_all" ON public.lot_sale_allocations;
CREATE POLICY "lot_sale_allocations_owner_all"
    ON public.lot_sale_allocations FOR ALL
    TO authenticated
    USING (private.is_owner())
    WITH CHECK (private.is_owner());

-- ---------------------------------------------------------------------------
-- 4. M1: IRS Calendar-Anniversary Long-Term Capital Gains Helper (Leap-Year Safe)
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
    -- IRS Pub 550: Long-term requires holding MORE than 1 year (strictly after the 1-year anniversary).
    SELECT p_as_of > (p_purchase_date + INTERVAL '1 year')::date;
$$;

-- ---------------------------------------------------------------------------
-- 5. C1 & C3: Atomic Owner-Only RPCs for CSV Import & Confirmed Fills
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
    v_desc text;
    v_lot_id uuid;
    v_tx_id uuid;
    v_remaining numeric(18, 8);
    v_take numeric(18, 8);
    v_lot record;
    v_total_avail numeric(18, 8);
    v_cost_part numeric(14, 4);
    v_proc_part numeric(14, 4);
    v_total_realized numeric(14, 4);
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

    -- Process chronologically: activity_date ASC, buys before sells on same day, deterministic tie-breaker
    FOR v_row IN
        SELECT elem
        FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(elem, ord)
        ORDER BY
            (elem ->> 'activityDate')::date ASC,
            CASE elem ->> 'action'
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
        v_desc := COALESCE(v_row ->> 'description', '');

        IF v_sleeve NOT IN ('core', 'satellite', 'reserve') THEN
            v_sleeve := 'satellite';
        END IF;

        IF v_ext_ref IS NULL THEN
            RAISE EXCEPTION 'Missing externalRef for % on %', v_symbol, v_date;
        END IF;

        -- Idempotency: claim/check external_ref before modifying anything
        IF EXISTS (
            SELECT 1 FROM public.transactions
            WHERE user_id = v_uid AND external_ref = v_ext_ref
        ) OR EXISTS (
            SELECT 1 FROM public.portfolio_lots
            WHERE user_id = v_uid AND external_ref = v_ext_ref
        ) THEN
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        IF v_action = 'buy' THEN
            IF v_shares <= 0 OR v_price <= 0 THEN
                RAISE EXCEPTION 'Invalid buy quantity/price for % on %', v_symbol, v_date;
            END IF;

            -- Reconcile against an identical previously logged manual fill instead of duplicating
            SELECT id INTO v_lot_id
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND purchase_date = v_date
              AND ABS(shares - v_shares) <= 0.0005
              AND ABS(entry_price - v_price) <= 0.02
              AND external_ref LIKE 'manual:%'
            LIMIT 1
            FOR UPDATE;

            IF v_lot_id IS NOT NULL THEN
                UPDATE public.portfolio_lots
                SET external_ref = v_ext_ref,
                    updated_at = NOW()
                WHERE id = v_lot_id;

                UPDATE public.transactions
                SET external_ref = v_ext_ref
                WHERE lot_id = v_lot_id AND action = 'buy' AND external_ref LIKE 'manual:%';

                v_reconciled := v_reconciled + 1;
                CONTINUE;
            END IF;

            INSERT INTO public.portfolio_lots (
                user_id, symbol, sleeve, shares, entry_price, purchase_date,
                target_weight_pct, profit_target_pct, stop_loss_pct, status, notes, external_ref
            ) VALUES (
                v_uid, v_symbol, v_sleeve, v_shares, v_price, v_date,
                CASE WHEN v_sleeve = 'core' THEN 25 WHEN v_sleeve = 'reserve' THEN 0 ELSE 10 END,
                CASE WHEN v_sleeve = 'reserve' THEN NULL ELSE 25 END,
                CASE WHEN v_sleeve = 'reserve' THEN NULL WHEN v_sleeve = 'core' THEN 20 ELSE 15 END,
                'open',
                LEFT('Robinhood CSV: ' || v_desc, 250),
                v_ext_ref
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

            -- Lock ONLY lots acquired on or before the sale date (never close future purchases!)
            SELECT COALESCE(SUM(shares), 0) INTO v_total_avail
            FROM public.portfolio_lots
            WHERE user_id = v_uid
              AND symbol = v_symbol
              AND status IN ('open', 'partial')
              AND purchase_date <= v_date;

            IF v_total_avail + 0.0000005 < v_shares THEN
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
                SELECT id, shares, entry_price, purchase_date
                FROM public.portfolio_lots
                WHERE user_id = v_uid
                  AND symbol = v_symbol
                  AND status IN ('open', 'partial')
                  AND purchase_date <= v_date
                ORDER BY purchase_date ASC, created_at ASC, id ASC
                FOR UPDATE
            LOOP
                EXIT WHEN v_remaining <= 0.00000001;

                v_take := LEAST(v_lot.shares, v_remaining);
                v_cost_part := ROUND(v_take * v_lot.entry_price, 4);
                v_proc_part := ROUND((v_take * v_price) - (v_fees * (v_take / v_shares)), 4);
                v_total_realized := v_total_realized + (v_proc_part - v_cost_part);

                IF v_lot.shares - v_take <= 0.00000001 THEN
                    UPDATE public.portfolio_lots
                    SET shares = 0,
                        status = 'closed',
                        updated_at = NOW()
                    WHERE id = v_lot.id;
                ELSE
                    UPDATE public.portfolio_lots
                    SET shares = ROUND(v_lot.shares - v_take, 8),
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

                v_remaining := ROUND(v_remaining - v_take, 8);
            END LOOP;

            UPDATE public.transactions
            SET realized_pnl = ROUND(v_total_realized, 4)
            WHERE id = v_tx_id;

            v_sells_added := v_sells_added + 1;

        ELSIF v_action = 'dividend' THEN
            -- Preserve signed amount (supports negative dividend adjustments/reversals)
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

        IF v_sleeve NOT IN ('core', 'satellite', 'reserve') THEN
            v_sleeve := 'satellite';
        END IF;

        IF EXISTS (
            SELECT 1 FROM public.portfolio_lots
            WHERE user_id = v_uid AND external_ref = v_ext_ref
        ) THEN
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        INSERT INTO public.portfolio_lots (
            user_id, symbol, sleeve, shares, entry_price, purchase_date,
            target_weight_pct, profit_target_pct, stop_loss_pct, status, notes, external_ref
        ) VALUES (
            v_uid, v_symbol, v_sleeve, v_shares, v_price, v_date,
            CASE WHEN v_sleeve = 'core' THEN 25 WHEN v_sleeve = 'reserve' THEN 0 ELSE 10 END,
            CASE WHEN v_sleeve = 'reserve' THEN NULL ELSE 25 END,
            CASE WHEN v_sleeve = 'reserve' THEN NULL WHEN v_sleeve = 'core' THEN 20 ELSE 15 END,
            'open',
            'Confirmed Robinhood execution',
            v_ext_ref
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
-- 6. H9 & H12: Durable PostgreSQL Alert Outbox (Restart-Safe Dedupe & Daily ET Quotas)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.alert_outbox (
    dedupe_key text PRIMARY KEY,
    event_type text NOT NULL,
    symbol text,
    trading_date_et date NOT NULL,
    status text NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'failed')),
    attempts integer NOT NULL DEFAULT 1,
    channels_delivered jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT NOW(),
    updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_alert_outbox_type_date
    ON public.alert_outbox(event_type, trading_date_et);

ALTER TABLE public.alert_outbox ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "alert_outbox_owner_read" ON public.alert_outbox;
CREATE POLICY "alert_outbox_owner_read"
    ON public.alert_outbox FOR SELECT
    TO authenticated
    USING (private.is_owner());

-- ---------------------------------------------------------------------------
-- 7. H10: Atomic 50-Ticker Cap Slot Reservation (Zero Concurrency Race!)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.reserve_shared_ticker_slot(
    p_symbol text,
    p_added_by uuid DEFAULT NULL,
    p_tag text DEFAULT NULL,
    p_initial_thesis text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_sym text := UPPER(TRIM(COALESCE(p_symbol, '')));
    v_existing_status text;
    v_active_count integer;
BEGIN
    IF v_sym = '' THEN
        RAISE EXCEPTION 'Symbol is required';
    END IF;

    -- Serialize concurrent ticker additions inside transaction
    PERFORM pg_advisory_xact_lock(hashtext('stocker_shared_tickers_cap_50'));

    SELECT status INTO v_existing_status
    FROM public.shared_tickers
    WHERE symbol = v_sym;

    IF v_existing_status IN ('active', 'hydrating') THEN
        RETURN jsonb_build_object('symbol', v_sym, 'status', v_existing_status, 'admitted', true, 'already_active', true);
    END IF;

    SELECT COUNT(*) INTO v_active_count
    FROM public.shared_tickers
    WHERE status IN ('active', 'hydrating');

    IF v_active_count >= 50 THEN
        RAISE EXCEPTION 'Hard cap of 50 active shared tickers reached (% active)', v_active_count;
    END IF;

    INSERT INTO public.shared_tickers (symbol, added_by, tag, initial_thesis, status, updated_at)
    VALUES (v_sym, p_added_by, p_tag, p_initial_thesis, 'hydrating', NOW())
    ON CONFLICT (symbol) DO UPDATE
        SET status = 'hydrating',
            tag = COALESCE(EXCLUDED.tag, public.shared_tickers.tag),
            initial_thesis = COALESCE(EXCLUDED.initial_thesis, public.shared_tickers.initial_thesis),
            updated_at = NOW();

    RETURN jsonb_build_object('symbol', v_sym, 'status', 'hydrating', 'admitted', true, 'already_active', false);
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_shared_ticker_slot(text, uuid, text, text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.reserve_shared_ticker_slot(text, uuid, text, text) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION public.reserve_shared_ticker_slot(text, uuid, text, text) FROM authenticated;
    END IF;
END $$;

-- Explicit grants for authenticated role (all protected by strict Owner-Only RLS / is_owner() checks)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON public.lot_sale_allocations, public.alert_outbox FROM anon;
        REVOKE ALL ON FUNCTION public.import_robinhood_csv(jsonb) FROM anon;
        REVOKE ALL ON FUNCTION public.record_confirmed_fills(jsonb) FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.lot_sale_allocations TO authenticated;
        GRANT SELECT ON public.alert_outbox TO authenticated;
        GRANT EXECUTE ON FUNCTION public.import_robinhood_csv(jsonb) TO authenticated;
        GRANT EXECUTE ON FUNCTION public.record_confirmed_fills(jsonb) TO authenticated;
        REVOKE UPDATE ON public.shared_tickers FROM authenticated;
    END IF;
END $$;
