-- Holding an ETF and recording a stock fill cannot claim the same pending dollars.
BEGIN;

INSERT INTO public.shared_tickers(symbol,status,last_price,regular_price_updated_at)
VALUES ('SGOV','active',100,now()), ('SHV','active',100,now()), ('SATRES','active',50,now())
ON CONFLICT (symbol) DO UPDATE SET status=excluded.status, last_price=excluded.last_price,
    regular_price_updated_at=excluded.regular_price_updated_at;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';
SELECT public.confirm_satellite_cycle(
    date_trunc('month',now() AT TIME ZONE 'America/New_York')::date,
    public.confirm_satellite_cash_source('custody-transfer-500', (now() AT TIME ZONE 'America/New_York')::date - 2, 500),
    500
);
RESET ROLE;
-- Simulate a cycle that had already been activated when the historical trades occurred.
UPDATE public.satellite_budget_cycles SET effective_date = (now() AT TIME ZONE 'America/New_York')::date - 2;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

DO $$
DECLARE
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    parked_id uuid;
    sale_id uuid;
    optional_source uuid;
    optional_etf uuid;
    current_cycle uuid;
    budget jsonb;
BEGIN
    BEGIN
        PERFORM public.confirm_satellite_cash_source('custody-transfer-retyped', today_et - 2, 500);
        RAISE EXCEPTION 'A retyped transfer reference duplicated the funding evidence.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE 'A transfer on this date for this amount is already recorded.%' THEN RAISE; END IF;
    END;

    optional_source := public.confirm_satellite_cash_source('optional-reserve-shv-1625', today_et-3, 1625, 1500, 125);
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SHV','shares',16.25,'price',100,'purchaseDate',today_et-3,'externalRef','reserve-optional-buy')));
    SELECT id INTO optional_etf FROM public.transactions WHERE external_ref = 'reserve-optional-buy';
    PERFORM public.confirm_satellite_reserve_parking(optional_etf, 1500, 'scheduled');
    PERFORM public.confirm_satellite_reserve_parking(optional_etf, 125, 'dip');
    BEGIN
        PERFORM public.confirm_satellite_reserve_parking(optional_etf, 1, 'pending');
        RAISE EXCEPTION 'The optional ETF purchase was reused for a third category.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'The same reserve ETF purchase cannot fund categories beyond its confirmed cost.' THEN RAISE; END IF;
    END;
    BEGIN
        PERFORM public.confirm_satellite_cycle((date_trunc('month',today_et) + interval '1 month')::date,
            optional_source, 500, true);
        RAISE EXCEPTION 'A parked scheduled reserve funded a new cycle before confirmed cash settlement.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This funding already backs a reserve category or another confirmed cycle.' THEN RAISE; END IF;
    END;

    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SGOV','shares',1.5,'price',100,'purchaseDate',today_et-2,'externalRef','reserve-custody-buy')));
    SELECT id INTO parked_id FROM public.transactions WHERE external_ref = 'reserve-custody-buy';
    PERFORM public.confirm_satellite_reserve_parking(parked_id, 150);
    PERFORM public.record_confirmed_satellite_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SATRES','shares',1,'price',50,'purchaseDate',today_et-1,'externalRef','reserve-custody-old-stock',
        'usePendingSatellite',true)));
    budget := public.get_pending_satellite_budget();
    IF (budget->>'pending')::numeric <> 150 OR (budget->>'parked')::numeric <> 150
        OR (budget->>'flagged_purchases')::int <> 1 OR EXISTS (SELECT 1 FROM public.satellite_budget_debits) THEN
        RAISE EXCEPTION 'ETF principal was simultaneously deducted as stock funding: %', budget;
    END IF;

    PERFORM public.import_robinhood_csv(jsonb_build_array(jsonb_build_object(
        'symbol','SGOV','action','sell','shares',0.75,'price',93.3333,'amount',70,'activityDate',today_et-1,
        'externalRef','rh:' || (today_et-1) || ':sell:SGOV:0.75000000:93.3333:70.00')));
    SELECT id INTO sale_id FROM public.transactions WHERE symbol = 'SGOV' AND action = 'sell';
    PERFORM public.verify_satellite_settled_cash(420);
    IF (public.get_pending_satellite_budget()->>'cash_available')::numeric <> 0 THEN
        RAISE EXCEPTION 'An unconfirmed reserve sale released pending cash.';
    END IF;
    PERFORM public.confirm_satellite_reserve_settlement(parked_id, sale_id, today_et);
    PERFORM public.verify_satellite_settled_cash(420);
    budget := public.get_pending_satellite_budget();
    IF (budget->>'cash_available')::numeric <> 70 OR (budget->>'parked')::numeric <> 75
        OR EXISTS (SELECT 1 FROM public.satellite_budget_debits) THEN
        RAISE EXCEPTION 'ETF release exceeded sale proceeds or retroactively deducted an older fill: %', budget;
    END IF;

    PERFORM public.record_confirmed_satellite_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SATRES','shares',1,'price',50,'purchaseDate',today_et,'externalRef','reserve-custody-new-stock',
        'usePendingSatellite',true)));
    PERFORM public.verify_satellite_settled_cash(370);
    budget := public.get_pending_satellite_budget();
    IF (budget->>'pending')::numeric <> 95 OR (budget->>'cash_available')::numeric <> 20
        OR (budget->>'parked')::numeric <> 75 OR (SELECT sum(amount) FROM public.satellite_budget_debits) <> 50 THEN
        RAISE EXCEPTION 'Verified after-sale cash and reserve custody overlap: %', budget;
    END IF;
    current_cycle := (budget->>'cycle_id')::uuid;
    PERFORM public.reduce_satellite_budget(current_cycle, 20, 'custody-budget-adjustment', 'Reduce unused cash');
    IF public.reduce_satellite_budget(current_cycle, 20, 'custody-budget-adjustment', 'Reduce unused cash')
        OR (public.get_pending_satellite_budget()->>'pending')::numeric <> 75 THEN
        RAISE EXCEPTION 'An earmark adjustment did not preserve the parked dollars or replay twice.';
    END IF;
END;
$$;

-- F3 & F5 regressions: Partial-lot remaining cost cap (F3) and multi-fill 100% settlement zero-residual release (F5)
SAVEPOINT f3_f5_check;
RESET ROLE;
DELETE FROM public.satellite_reserve_settlements;
DELETE FROM public.satellite_reserve_parking_earmarks;
DELETE FROM public.satellite_reserve_parking;
DELETE FROM public.satellite_budget_debits;
DELETE FROM public.satellite_budget_purchases;
DELETE FROM public.satellite_reserve_earmarks;
DELETE FROM public.satellite_budget_cycles;
DELETE FROM public.satellite_reserve_sources;
DELETE FROM public.lot_sale_allocations;
DELETE FROM public.transactions;
DELETE FROM public.portfolio_lots;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

DO $$
DECLARE
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    src uuid;
    shv_buy uuid;
    scheduled_source uuid;
    sgov_buy uuid;
    s1 uuid;
    s2 uuid;
    s3 uuid;
    budget jsonb;
BEGIN
    src := public.confirm_satellite_cash_source('f3-f5-source-500', today_et - 3, 500);
    PERFORM public.confirm_satellite_cycle(date_trunc('month', today_et)::date, src, 500);
    -- Set effective_date in-place via valid month start or test on today_et-3..today_et:
END;
$$;
RESET ROLE;
UPDATE public.satellite_budget_cycles SET effective_date = (now() AT TIME ZONE 'America/New_York')::date - 3;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

DO $$
DECLARE
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    shv_buy uuid;
    scheduled_source uuid;
    sgov_buy uuid;
    s1 uuid;
    s2 uuid;
    s3 uuid;
    budget jsonb;
BEGIN
    -- F3: Buy 2 SHV @ $100 = $200, sell 1 SHV ($100) so only $100 open cost basis remains, then attempt to park $150 pending.
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SHV','shares',2,'price',100,'purchaseDate',today_et-3,'externalRef','f3-shv-buy-200')));
    SELECT id INTO shv_buy FROM public.transactions WHERE external_ref = 'f3-shv-buy-200';
    PERFORM public.import_robinhood_csv(jsonb_build_array(jsonb_build_object(
        'symbol','SHV','action','sell','shares',1,'price',100,'amount',100,'activityDate',today_et-2,
        'externalRef','rh:' || (today_et-2) || ':sell:SHV:1.00000000:100.0000:100.00')));
    BEGIN
        PERFORM public.confirm_satellite_reserve_parking(shv_buy, 150, 'pending');
        RAISE EXCEPTION 'F3 failed: allowed parking $150 on a partially-sold $200 lot with $100 remaining.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'The same reserve ETF purchase cannot fund categories beyond its confirmed cost.' THEN RAISE; END IF;
    END;

    -- F5: Buy 3 SGOV @ $50 = $150, park $100 pending, sell 1 share in 3 separate fills (1 + 1 + 1 = 3 shares),
    -- confirm settlement on all 3, and verify 0.00 parked (no $0.01 rounding residual stranded).
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SGOV','shares',3,'price',50,'purchaseDate',today_et-3,'externalRef','f5-sgov-buy-150')));
    SELECT id INTO sgov_buy FROM public.transactions WHERE external_ref = 'f5-sgov-buy-150';
    PERFORM public.confirm_satellite_reserve_parking(sgov_buy, 100, 'pending');

    PERFORM public.import_robinhood_csv(jsonb_build_array(
        jsonb_build_object('symbol','SGOV','action','sell','shares',1,'price',50,'amount',50,'activityDate',today_et-1,
            'externalRef','rh:' || (today_et-1) || ':sell:SGOV:1.00000000:50.0000:50.00#1'),
        jsonb_build_object('symbol','SGOV','action','sell','shares',1,'price',50,'amount',50,'activityDate',today_et-1,
            'externalRef','rh:' || (today_et-1) || ':sell:SGOV:1.00000000:50.0000:50.00#2'),
        jsonb_build_object('symbol','SGOV','action','sell','shares',1,'price',50,'amount',50,'activityDate',today_et-1,
            'externalRef','rh:' || (today_et-1) || ':sell:SGOV:1.00000000:50.0000:50.00#3')
    ));
    SELECT id INTO s1 FROM public.transactions WHERE external_ref LIKE '%:sell:SGOV:%#1';
    SELECT id INTO s2 FROM public.transactions WHERE external_ref LIKE '%:sell:SGOV:%#2';
    SELECT id INTO s3 FROM public.transactions WHERE external_ref LIKE '%:sell:SGOV:%#3';
    PERFORM public.confirm_satellite_reserve_settlement(sgov_buy, s1, today_et);
    PERFORM public.confirm_satellite_reserve_settlement(sgov_buy, s2, today_et);
    PERFORM public.confirm_satellite_reserve_settlement(sgov_buy, s3, today_et);

    PERFORM public.verify_satellite_settled_cash(500);
    budget := public.get_pending_satellite_budget();
    IF (budget->>'parked')::numeric <> 0 OR (budget->>'cash_available')::numeric <> 150 THEN
        RAISE EXCEPTION 'F5 failed: multi-fill 100%% settled reserve sale left stranded parked residual: %', budget;
    END IF;

    scheduled_source := public.confirm_satellite_cash_source('f3-existing-shv-100', today_et - 3, 100, 100, 0);
    PERFORM public.confirm_satellite_reserve_parking(shv_buy, 100, 'scheduled');
    SELECT id INTO s1 FROM public.transactions WHERE symbol = 'SHV' AND action = 'sell';
    PERFORM public.confirm_satellite_reserve_settlement(shv_buy, s1, today_et - 1);
    BEGIN
        PERFORM public.confirm_satellite_cycle((date_trunc('month',today_et) + interval '1 month')::date,
            scheduled_source, 50, true);
        RAISE EXCEPTION 'The sale of the unassigned first share freed the parked second share.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This funding already backs a reserve category or another confirmed cycle.' THEN RAISE; END IF;
    END;

    PERFORM public.import_robinhood_csv(jsonb_build_array(
        jsonb_build_object('symbol','SHV','action','sell','shares',0.25,'price',40,'amount',10,
            'activityDate',today_et-1,'externalRef','reserve-loss-first-settlement'),
        jsonb_build_object('symbol','SHV','action','sell','shares',0.75,'price',40,'amount',30,
            'activityDate',today_et-1,'externalRef','reserve-loss-second-settlement')
    ));
    SELECT id INTO s2 FROM public.transactions WHERE external_ref = 'reserve-loss-first-settlement';
    SELECT id INTO s3 FROM public.transactions WHERE external_ref = 'reserve-loss-second-settlement';
    PERFORM public.confirm_satellite_reserve_settlement(shv_buy,s2,today_et);
    PERFORM public.confirm_satellite_reserve_settlement(shv_buy,s3,today_et);
    IF public.confirm_satellite_reserve_settlement(shv_buy,s3,today_et) THEN
        RAISE EXCEPTION 'Reserve settlement replay was applied again.';
    END IF;
    budget := public.get_pending_satellite_budget();
    IF (budget->>'scheduled_reserve')::numeric <> 40 OR (budget->>'reserve_loss')::numeric <> 60 THEN
        RAISE EXCEPTION 'Settlement did not remove the actual loss from the scheduled earmark: %', budget;
    END IF;
    BEGIN
        PERFORM public.confirm_satellite_cycle((date_trunc('month',today_et) + interval '1 month')::date,
            scheduled_source, 100, true);
        RAISE EXCEPTION 'Below-cost sale funded a cycle at original principal.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This funding already backs a reserve category or another confirmed cycle.' THEN RAISE; END IF;
    END;
    PERFORM public.confirm_satellite_cycle((date_trunc('month',today_et) + interval '1 month')::date,
        scheduled_source, 40, true);
    PERFORM public.verify_satellite_settled_cash(700);


END;
$$;
RESET ROLE;
UPDATE public.lot_sale_allocations AS a SET proceeds = 27
FROM public.transactions AS t
WHERE t.id = a.transaction_id AND t.external_ref = 'reserve-loss-second-settlement';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';
DO $$
DECLARE budget jsonb := public.get_pending_satellite_budget();
BEGIN
    IF (budget->>'scheduled_shortfall')::numeric <> 3
        OR (budget->>'scheduled_reserve')::numeric <> 0
        OR (budget->>'reserve_loss')::numeric <> 63
        OR (budget->>'cash_available')::numeric <> 0
        OR (budget->>'optional_reserve_recorded')::boolean IS DISTINCT FROM true
        OR budget->>'cash_verified_at' IS NOT NULL THEN
        RAISE EXCEPTION 'A correction after funding failed to expose the shortfall and invalidate cash: %', budget;
    END IF;
END;
$$;

-- Finding #2 regression: downward manual-to-CSV buy price reconciliation caps cumulative multi-category parking at confirmed.total_amount.
SAVEPOINT downward_buy_corr_check;
DO $$
DECLARE
    d date := (now() AT TIME ZONE 'America/New_York')::date;
    buy_id uuid;
BEGIN
    PERFORM public.confirm_satellite_cash_source('f2-corr-200', d - 2, 200, 100, 100);
    PERFORM public.record_confirmed_fills(jsonb_build_array(jsonb_build_object(
        'symbol','SGOV','shares',2,'price',100,'purchaseDate',d - 2,'externalRef','f2-corr-buy')));
    SELECT id INTO buy_id FROM public.transactions WHERE external_ref = 'f2-corr-buy';
    PERFORM public.confirm_satellite_reserve_parking(buy_id, 100, 'scheduled');
    PERFORM public.import_robinhood_csv(jsonb_build_array(jsonb_build_object(
        'symbol','SGOV','action','buy','shares',2,'price',99.99,'amount',-199.98,'activityDate',d - 2,
        'externalRef','f2-corr-csv')));
    BEGIN
        PERFORM public.confirm_satellite_reserve_parking(buy_id, 100, 'dip');
        RAISE EXCEPTION 'Downward buy reconciliation allowed parking $200.00 against a $199.98 confirmed buy.';
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'The same reserve ETF purchase cannot fund categories beyond its confirmed cost.' THEN RAISE; END IF;
    END;
    IF NOT public.confirm_satellite_reserve_parking(buy_id, 99.98, 'dip') THEN
        RAISE EXCEPTION 'Parking the remaining $99.98 confirmed cost should succeed.';
    END IF;
END;
$$;
ROLLBACK TO SAVEPOINT downward_buy_corr_check;
ROLLBACK TO SAVEPOINT f3_f5_check;

ROLLBACK;

