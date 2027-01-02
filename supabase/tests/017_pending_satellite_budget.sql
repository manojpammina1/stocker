-- Run against a disposable database with migrations 001–017 and seeded owner/friend profiles.
BEGIN;

INSERT INTO public.shared_tickers(symbol, status, last_price, regular_price_updated_at)
VALUES ('SATTESTA','active',75,now()), ('SATTESTB','active',75,now()), ('VOO','active',350,now())
ON CONFLICT (symbol) DO UPDATE SET status = EXCLUDED.status, last_price = EXCLUDED.last_price,
    regular_price_updated_at = EXCLUDED.regular_price_updated_at;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

DO $$
DECLARE
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    cycle_month date := date_trunc('month', today_et)::date;
    next_month date := (cycle_month + interval '1 month')::date;
    optional_source uuid;
    new_source uuid;
    current_cycle uuid;
    budget jsonb;
    fill_summary jsonb;
    fills jsonb;
BEGIN
    IF public.get_pending_satellite_budget()->>'pending' <> '0'
        OR EXISTS (SELECT 1 FROM public.satellite_budget_cycles) THEN
        RAISE EXCEPTION 'Opening Quick View created funded accounting.';
    END IF;

    optional_source := public.confirm_satellite_cash_source('optional-fixture-1625', today_et, 1625, 1500, 125);
    BEGIN
        PERFORM public.confirm_satellite_cycle(cycle_month, optional_source, 500);
        RAISE EXCEPTION 'Scheduled or dip money was also counted as new contribution.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This funding already backs a reserve category or another confirmed cycle.' THEN RAISE; END IF;
    END;

    new_source := public.confirm_satellite_cash_source('new-fixture-500', today_et, 500);
    IF new_source <> public.confirm_satellite_cash_source(' NEW-FIXTURE-500 ', today_et, 500) THEN
        RAISE EXCEPTION 'Funding replay returned a different transaction.';
    END IF;
    current_cycle := public.confirm_satellite_cycle(cycle_month, new_source, 500);
    IF current_cycle <> public.confirm_satellite_cycle(cycle_month, new_source, 500) THEN
        RAISE EXCEPTION 'Cycle replay returned a different cycle.';
    END IF;
    budget := public.get_pending_satellite_budget();
    IF (budget->>'pending')::numeric <> 150 OR (budget->>'scheduled_reserve')::numeric <> 1500
        OR (budget->>'dip_reserve')::numeric <> 125 THEN
        RAISE EXCEPTION 'Initial satellite and optional reserves are not separate: %', budget;
    END IF;

    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','VOO','shares',1,'price',350,'purchaseDate',today_et,'externalRef','sat-test-core')));
    fills := jsonb_build_array(jsonb_build_object('symbol','SATTESTA','shares',1,'price',50,
        'purchaseDate',today_et,'externalRef','sat-test-fill-a','usePendingSatellite',true));
    PERFORM public.record_confirmed_satellite_fills(fills);
    PERFORM public.record_confirmed_satellite_fills(fills);
    PERFORM public.import_robinhood_csv(jsonb_build_array(jsonb_build_object(
        'symbol','SATTESTA','action','buy','shares',1,'price',50,'amount',-50,'activityDate',today_et,
        'externalRef','rh:' || today_et || ':buy:SATTESTA:1.00000000:50.0000:50.00')));
    budget := public.get_pending_satellite_budget();
    IF (budget->>'pending')::numeric <> 100 OR (budget->>'confirmed_purchases')::numeric <> 50
        OR (SELECT count(*) FROM public.satellite_budget_debits) <> 1 THEN
        RAISE EXCEPTION 'Partial purchase or replay was misapplied: %', budget;
    END IF;

    PERFORM public.import_robinhood_csv(jsonb_build_array(jsonb_build_object(
        'symbol','SATTESTB','action','buy','shares',1,'price',50,'amount',-50,'activityDate',today_et,
        'externalRef','rh:' || today_et || ':buy:SATTESTB:1.00000000:50.0000:50.00')));
    PERFORM public.record_confirmed_satellite_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SATTESTB','shares',1,'price',50,'purchaseDate',today_et,'externalRef','sat-test-fill-b',
        'usePendingSatellite',true)));
    IF (public.get_pending_satellite_budget()->>'pending')::numeric <> 50 THEN
        RAISE EXCEPTION 'Second purchase did not leave $50.';
    END IF;
    BEGIN
        PERFORM public.confirm_satellite_cycle(next_month, new_source, 500);
        RAISE EXCEPTION 'A previously consumed contribution funded a second cycle.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This funding already backs a reserve category or another confirmed cycle.' THEN RAISE; END IF;
    END;

    PERFORM public.confirm_satellite_cycle(next_month, optional_source, 500, true);
    budget := public.get_pending_satellite_budget();
    IF (budget->>'pending')::numeric <> 200 OR (budget->>'previous_unused')::numeric <> 50
        OR (budget->>'original_allocation')::numeric <> 150 OR (budget->>'scheduled_reserve')::numeric <> 1000
        OR (budget->>'dip_reserve')::numeric <> 125 THEN
        RAISE EXCEPTION 'Month two failed conservation: %', budget;
    END IF;

    -- F1 & F4 regression: Two cycles share effective_date = today_et ($350 + $350 = $700 Core commitment, $350 paid above -> $350 unpaid).
    -- A dividend reinvestment (DRIP) into VOO MUST NOT satisfy the cash Core commitment.
    IF (budget->>'core_commitment')::numeric <> 350 THEN
        RAISE EXCEPTION 'Same-day multi-cycle Core commitment did not equal $350: %', budget;
    END IF;
    PERFORM public.import_robinhood_csv(jsonb_build_array(
        jsonb_build_object('symbol','VOO','action','dividend','shares',null,'price',null,'amount',350,
            'activityDate',today_et,'notes','Robinhood CSV (CDIV) Cash Dividend',
            'externalRef','rh:' || today_et || ':cdiv:VOO:350.00'),
        jsonb_build_object('symbol','VOO','action','buy','shares',2,'price',175,'amount',-350,
            'activityDate',today_et,'transCode',' DrIp ',
            'externalRef','rh:' || today_et || ':buy:VOO:2.00000000:175.0000:350.00')
    ));
    -- Verify $1350 cash ($1000 remaining scheduled + $125 dip + $225 unspent cash -> leaves $0 after $350 unpaid Core commitment).
    PERFORM public.verify_satellite_settled_cash(1350);
    budget := public.get_pending_satellite_budget();
    IF (budget->>'core_commitment')::numeric <> 350 OR (budget->>'cash_available')::numeric <> 0 THEN
        RAISE EXCEPTION 'DRIP reinvestment erroneously satisfied Core cash commitment: %', budget;
    END IF;

    -- Paying the second $350 Core order with actual cash satisfies both same-day cycles (F4) and unlocks the $200 pending cash.
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','VOO','shares',1,'price',350,'purchaseDate',today_et,'externalRef','sat-test-core-m2')));
    PERFORM public.verify_satellite_settled_cash(1325);
    budget := public.get_pending_satellite_budget();
    IF (budget->>'core_commitment')::numeric <> 0 OR (budget->>'cash_available')::numeric <> 200 THEN
        RAISE EXCEPTION 'Same-day multi-cycle cash Core fulfillment failed (F4): %', budget;
    END IF;

    -- F2 regression: Linking an older unlinked satellite purchase executed before all confirmed cycles raises a clear error,
    -- whereas re-linking an already-linked purchase returns false idempotently.
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SATTESTA','shares',1,'price',25,'purchaseDate',today_et - 45,'externalRef','sat-test-precycle')));
    BEGIN
        PERFORM public.link_confirmed_satellite_purchase(
            (SELECT id FROM public.transactions WHERE external_ref = 'sat-test-precycle')
        );
        RAISE EXCEPTION 'Linking a pre-cycle purchase silently succeeded instead of failing.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'No active investment cycle covers this purchase execution date. Confirm the matching cycle first.' THEN RAISE; END IF;
    END;
    fill_summary := public.record_confirmed_satellite_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SATTESTA','shares',1,'price',25,'purchaseDate',today_et - 45,
        'externalRef','sat-test-precycle','usePendingSatellite',true)));
    IF (fill_summary->>'pending_satellite_unlinked')::integer <> 1
        OR (fill_summary->>'pending_satellite_linked')::integer <> 0 THEN
        RAISE EXCEPTION 'The fill wrapper did not report a saved but unapplied execution: %', fill_summary;
    END IF;

    IF public.link_confirmed_satellite_purchase(
        (SELECT transaction_id FROM public.satellite_budget_purchases LIMIT 1)
    ) THEN
        RAISE EXCEPTION 'Re-linking an already-linked purchase was not idempotent.';
    END IF;
END;
$$;

SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"22222222-2222-2222-2222-222222222222"}';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.satellite_budget_cycles)
        OR EXISTS (SELECT 1 FROM public.satellite_reserve_sources)
        OR EXISTS (SELECT 1 FROM public.satellite_reserve_earmarks)
        OR EXISTS (SELECT 1 FROM public.satellite_budget_purchases)
        OR EXISTS (SELECT 1 FROM public.satellite_budget_debits)
        OR EXISTS (SELECT 1 FROM public.satellite_budget_audit) THEN
        RAISE EXCEPTION 'Friend can see owner satellite accounting.';
    END IF;
    BEGIN
        PERFORM public.get_pending_satellite_budget();
        RAISE EXCEPTION 'Friend was allowed to read the owner-only budget RPC.';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;
END;
$$;

ROLLBACK;
