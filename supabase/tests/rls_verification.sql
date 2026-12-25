-- Step 1 RLS Verification Harness
-- Simulates an authenticated `friend` JWT and raises an exception if SELECT COUNT(*)
-- on owner-only tables (`portfolio_lots`, `transactions`, `validation_log`) returns > 0.
-- Wrapped in a transaction that always rolls back so no test data persists.

BEGIN;

DO $$
DECLARE
    v_owner_id uuid := '11111111-1111-4111-8111-111111111111';
    v_friend_id uuid := '22222222-2222-4222-8222-222222222222';
    v_lot_id uuid := '33333333-3333-4333-8333-333333333333';
BEGIN
    -- Seed auth.users rows if Supabase auth.users exists in this Postgres instance.
    IF to_regclass('auth.users') IS NOT NULL THEN
        INSERT INTO auth.users (id, email)
        VALUES
            (v_owner_id, 'rls-owner-test@example.com'),
            (v_friend_id, 'rls-friend-test@example.com')
        ON CONFLICT (id) DO NOTHING;
    END IF;

    -- Seed owner and friend profiles.
    INSERT INTO public.profiles (id, email, display_name, role)
    VALUES
        (v_owner_id, 'rls-owner-test@example.com', 'Owner Test', 'owner'),
        (v_friend_id, 'rls-friend-test@example.com', 'Friend Test', 'friend')
    ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role;

    -- Ensure a reference ticker exists for foreign keys.
    INSERT INTO public.shared_tickers (symbol, added_by, status)
    VALUES ('AAPL', v_owner_id, 'active')
    ON CONFLICT (symbol) DO NOTHING;

    -- Seed one private row in each owner-only table.
    INSERT INTO public.portfolio_lots (
        id, user_id, symbol, sleeve, shares, entry_price, purchase_date,
        target_weight_pct, profit_target_pct, stop_loss_pct, status
    ) VALUES (
        v_lot_id, v_owner_id, 'AAPL', 'core', 5.0, 200.00, CURRENT_DATE - 30,
        25.0, 25.0, 10.0, 'open'
    ) ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.transactions (
        user_id, lot_id, symbol, action, shares, price, total_amount, notes
    ) VALUES (
        v_owner_id, v_lot_id, 'AAPL', 'buy', 5.0, 200.00, 1000.00, 'RLS harness seed'
    );

    INSERT INTO public.validation_log (
        market_session, symbol, event_type, trigger_source, details, expected_vs_actual, accuracy_verified
    ) VALUES (
        'after_hours', 'AAPL', 'price_drop', 'rls_harness',
        '{"pct_change": -4.2}'::jsonb, 'Alert expected', true
    );
END $$;

-- Switch to Supabase authenticated role with a simulated `friend` JWT.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
SELECT set_config(
    'request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated","email":"rls-friend-test@example.com"}',
    true
);

DO $$
DECLARE
    v_lots_count integer;
    v_tx_count integer;
    v_val_count integer;
BEGIN
    SELECT COUNT(*) INTO v_lots_count FROM public.portfolio_lots;
    IF v_lots_count > 0 THEN
        RAISE EXCEPTION 'RLS VIOLATION: friend user read % rows from portfolio_lots (expected 0)', v_lots_count;
    END IF;

    SELECT COUNT(*) INTO v_tx_count FROM public.transactions;
    IF v_tx_count > 0 THEN
        RAISE EXCEPTION 'RLS VIOLATION: friend user read % rows from transactions (expected 0)', v_tx_count;
    END IF;

    SELECT COUNT(*) INTO v_val_count FROM public.validation_log;
    IF v_val_count > 0 THEN
        RAISE EXCEPTION 'RLS VIOLATION: friend user read % rows from validation_log (expected 0)', v_val_count;
    END IF;

    RAISE NOTICE 'PASS [friend]: portfolio_lots=0, transactions=0, validation_log=0';
END $$;

-- Verify that the `owner` JWT CAN still read the owner-only tables (prevents vacuous pass).
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config(
    'request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated","email":"rls-owner-test@example.com"}',
    true
);

DO $$
DECLARE
    v_lots_count integer;
    v_tx_count integer;
    v_val_count integer;
BEGIN
    SELECT COUNT(*) INTO v_lots_count FROM public.portfolio_lots;
    SELECT COUNT(*) INTO v_tx_count FROM public.transactions;
    SELECT COUNT(*) INTO v_val_count FROM public.validation_log;

    IF v_lots_count < 1 OR v_tx_count < 1 OR v_val_count < 1 THEN
        RAISE EXCEPTION 'RLS ERROR: owner user could not read owner tables (lots=%, tx=%, val=%)',
            v_lots_count, v_tx_count, v_val_count;
    END IF;

    RAISE NOTICE 'PASS [owner]: portfolio_lots=%, transactions=%, validation_log=%',
        v_lots_count, v_tx_count, v_val_count;
END $$;

ROLLBACK;
