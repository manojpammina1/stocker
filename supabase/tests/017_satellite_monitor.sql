-- Exercise cached screening and transition persistence without provider connections.
BEGIN;

INSERT INTO public.shared_tickers(symbol,status,last_price,ma_200,high_52w,regular_price_updated_at)
VALUES ('SPY','active',490,450,500,now()), ('VOO','active',350,290,355,now()),
    ('SATMONA','active',125,100,128,now()), ('SATMONB','active',80,60,85,now()),
    ('SATMONC','active',100,90,110,now()), ('SATMOND','active',55,40,57,now())
ON CONFLICT (symbol) DO UPDATE SET status=excluded.status, last_price=excluded.last_price,
    ma_200=excluded.ma_200, high_52w=excluded.high_52w, regular_price_updated_at=excluded.regular_price_updated_at;

INSERT INTO public.seasonal_top50_picks(symbol,rank,company_name,sector,season_bucket,
    momentum_12_1_pct,rsi_14,quality_momentum_score,updated_at)
VALUES ('SATMONA',1,'Fixture A','Semiconductors','test',25,60,90,now()),
    ('SATMONB',2,'Fixture B','Financials','test',25,75,89,now()),
    ('SATMONC',3,'Fixture C','AI cloud','test',25,63,88,now()),
    ('SATMOND',4,'Fixture D','Healthcare','test',22,62,85,now());

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

DO $$
DECLARE day_et date := (now() AT TIME ZONE 'America/New_York')::date;
    funding_id uuid;
BEGIN
    PERFORM public.confirm_satellite_cash_source('monitor-initial-1625', day_et, 1625, 1500, 125);
    funding_id := public.confirm_satellite_cash_source('monitor-transfer-500', day_et, 500);
    PERFORM public.confirm_satellite_cycle(date_trunc('month',day_et)::date, funding_id, 500);
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','VOO','shares',1,'price',350,'purchaseDate',day_et,'externalRef','monitor-core')));
    PERFORM public.verify_satellite_settled_cash(1625);
    IF (public.get_pending_satellite_budget()->>'cash_available')::numeric <> 0 THEN
        RAISE EXCEPTION 'Other reserve categories were counted toward deployable satellite cash.';
    END IF;
END;
$$;

RESET ROLE;
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

DO $$
DECLARE conditional_events jsonb;
BEGIN
    conditional_events := public.scan_satellite_opportunities(true, true, now() + interval '1 hour');
    IF jsonb_array_length(conditional_events) <> 2 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(conditional_events) WHERE value->>'event_type' <> 'satellite_opportunity'
    ) THEN RAISE EXCEPTION 'Conditional opportunities should surface without a funded review reminder.'; END IF;
END;
$$;

RESET ROLE;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

DO $$
DECLARE review jsonb;
BEGIN
    review := public.get_pending_satellite_review();
    IF review->>'status' <> 'funding_required' OR public.review_satellite_order('SATMONA', 1) IS NOT NULL THEN
        RAISE EXCEPTION 'Unverified cash permitted an executable manual ticket.';
    END IF;
    PERFORM public.verify_satellite_settled_cash(1775);
    IF (public.get_pending_satellite_budget()->>'cash_available')::numeric <> 150 THEN
        RAISE EXCEPTION 'Verified cash was not limited to the distinct funded satellite amount.';
    END IF;
END;
$$;

RESET ROLE;
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

DO $$
DECLARE market_day date := (now() AT TIME ZONE 'America/New_York')::date;
    scan_close timestamptz := now() + interval '1 hour';
    initial_events jsonb;
    repeated_events jsonb;
    event_row jsonb;
BEGIN
    initial_events := public.scan_satellite_opportunities(true, true, scan_close);
    repeated_events := public.scan_satellite_opportunities(true, true, scan_close);
    IF jsonb_array_length(initial_events) <> 3 OR initial_events <> repeated_events THEN
        RAISE EXCEPTION 'Opportunity/duplicate-reminder regression: % vs %', initial_events, repeated_events;
    END IF;
    IF (SELECT array_agg(symbol ORDER BY symbol) FROM public.satellite_opportunities WHERE eligible)
        IS DISTINCT FROM ARRAY['SATMONA','SATMOND'] THEN
        RAISE EXCEPTION 'RSI and sector filters did not select the expected two stocks.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.satellite_opportunities WHERE maximum_amount > 61.76 OR projected_exposure > 15) THEN
        RAISE EXCEPTION 'The maximum used reserve value or optimistic equity in the denominator.';
    END IF;
    FOR event_row IN SELECT value FROM jsonb_array_elements(initial_events) LOOP
        IF NOT public.satellite_event_is_actionable((event_row->>'id')::uuid, event_row->>'event_type', market_day) THEN
            RAISE EXCEPTION 'Fresh durable event unexpectedly failed revalidation.';
        END IF;
    END LOOP;
END;
$$;

RESET ROLE;
UPDATE public.shared_tickers SET regular_price_updated_at = now() - interval '25 minutes' WHERE symbol = 'SATMONA';
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

DO $$
DECLARE old_event uuid;
BEGIN
    SELECT id INTO old_event FROM public.satellite_monitor_events WHERE symbol = 'SATMONA';
    IF public.satellite_event_is_actionable(old_event, 'satellite_opportunity', (now() AT TIME ZONE 'America/New_York')::date) THEN
        RAISE EXCEPTION 'Stale quote remained actionable between worker scans.';
    END IF;
    PERFORM public.scan_satellite_opportunities(true, true, now() + interval '1 hour');
    IF EXISTS (SELECT 1 FROM public.satellite_opportunities WHERE symbol = 'SATMONA' AND eligible) THEN
        RAISE EXCEPTION 'The scan did not disable an ineligible stock.';
    END IF;
END;
$$;

RESET ROLE;
UPDATE public.shared_tickers SET last_price = 440 WHERE symbol = 'SPY';
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

DO $$
DECLARE
    restricted_events jsonb;
    monitor_status text;
BEGIN
    restricted_events := public.scan_satellite_opportunities(true, true, now() + interval '1 hour');
    SELECT status INTO monitor_status FROM public.satellite_monitor_runs
    WHERE user_id = '11111111-1111-1111-1111-111111111111';
    IF restricted_events <> '[]'::jsonb OR monitor_status IS DISTINCT FROM 'market_restricted' THEN
        RAISE EXCEPTION 'Market correction returned events %, status %.', restricted_events, monitor_status;
    END IF;
END;
$$;

RESET ROLE;
UPDATE public.shared_tickers SET last_price = 490 WHERE symbol = 'SPY';
UPDATE public.shared_tickers SET regular_price_updated_at = now() WHERE symbol = 'SATMONA';
INSERT INTO public.transactions(user_id, symbol, action, total_amount, realized_pnl, executed_at, external_ref)
VALUES ('11111111-1111-1111-1111-111111111111','SATMONA','sell',25,-5,now() - interval '1 day','monitor-wash-sale');

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';
SELECT public.verify_satellite_settled_cash(1775);

RESET ROLE;
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

DO $$
BEGIN
    PERFORM public.scan_satellite_opportunities(true, true, now() + interval '1 hour');
    IF EXISTS (SELECT 1 FROM public.satellite_opportunities WHERE symbol = 'SATMONA' AND eligible) THEN
        RAISE EXCEPTION 'The existing wash-sale restriction was bypassed by the worker.';
    END IF;
    PERFORM public.note_satellite_screen_result(false);
    PERFORM public.scan_satellite_opportunities(true, true, now() + interval '1 hour');
    IF (SELECT status FROM public.satellite_monitor_runs LIMIT 1) IS DISTINCT FROM 'screen_stale' THEN
        RAISE EXCEPTION 'Failed screening did not pause cached proposals.';
    END IF;
    PERFORM public.note_satellite_screen_result(true);
END;
$$;

RESET ROLE;
UPDATE public.shared_tickers SET last_price = NULL WHERE symbol = 'VOO';
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

DO $$
BEGIN
    PERFORM public.scan_satellite_opportunities(true, true, now() + interval '1 hour');
    IF (SELECT status FROM public.satellite_monitor_runs LIMIT 1) IS DISTINCT FROM 'prices_unavailable' THEN
        RAISE EXCEPTION 'Missing portfolio price did not block satellite monitoring.';
    END IF;
END;
$$;

RESET ROLE;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"22222222-2222-2222-2222-222222222222"}';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.satellite_monitor_runs)
        OR EXISTS (SELECT 1 FROM public.satellite_opportunities)
        OR EXISTS (SELECT 1 FROM public.satellite_monitor_events)
        OR EXISTS (SELECT 1 FROM public.satellite_cash_verifications) THEN
        RAISE EXCEPTION 'Friend can read private satellite monitoring data.';
    END IF;
    BEGIN
        PERFORM public.get_pending_satellite_review();
        RAISE EXCEPTION 'Friend can use the private review RPC.';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END;
$$;

ROLLBACK;
