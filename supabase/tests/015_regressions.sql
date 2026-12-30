-- The fresh-install harness has seeded PRICE and VOO using the owner RPCs.
BEGIN;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
DO $$
DECLARE failed boolean; modified jsonb; original jsonb;
BEGIN
  original := '{"externalRef":"csv:r1:price:buy","symbol":"PRICE","action":"buy","activityDate":"2026-12-01","shares":100,"price":10.009,"amount":1000.90,"fees":0}';
  FOREACH modified IN ARRAY ARRAY[
    original || '{"activityDate":"2026-12-02"}'::jsonb,
    original || '{"fees":1,"amount":1001.90}'::jsonb,
    original || '{"activityDate":null}'::jsonb
  ] LOOP
    failed := false;
    BEGIN
      PERFORM public.import_robinhood_csv(jsonb_build_array(original ||
        '{"externalRef":"atomic-test","symbol":"BATCH","activityDate":"2026-11-30"}'::jsonb, modified));
    EXCEPTION WHEN raise_exception THEN failed := true;
    END;
    IF NOT failed OR EXISTS (SELECT FROM transactions WHERE external_ref='atomic-test') THEN
      RAISE EXCEPTION 'Conflicting replay did not roll back the batch';
    END IF;
  END LOOP;
  PERFORM public.record_confirmed_fills('[{"externalRef":"manual:A","symbol":"AMB","purchaseDate":"2026-12-01","shares":2,"price":10},{"externalRef":"manual:B","symbol":"AMB","purchaseDate":"2026-12-01","shares":2,"price":10}]');
  failed := false;
  BEGIN
    PERFORM public.import_robinhood_csv('[{"externalRef":"csv:amb","symbol":"AMB","action":"buy","activityDate":"2026-12-01","shares":2,"price":10,"amount":20}]');
  EXCEPTION WHEN raise_exception THEN failed := SQLERRM LIKE 'Ambiguous%'; END;
  IF NOT failed THEN RAISE EXCEPTION 'Expected ambiguous manual candidate rejection'; END IF;
END $$;
RESET ROLE;

-- Skip unsafe automatic repairs and preserve the damaged rows for manual review.
UPDATE portfolio_lots SET notes='broker corporate action' WHERE symbol='VOO';
UPDATE lot_sale_allocations SET realized_pnl=1.5 WHERE symbol='VOO';
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM public.dry_run_historical_fifo_audit()
                 WHERE symbol='VOO' AND status='corporate_action_flagged') THEN
    RAISE EXCEPTION 'Missing corporate action review flag';
  END IF;
  PERFORM public.repair_owner_historical_fifo();
  IF EXISTS (SELECT FROM lot_sale_allocations WHERE symbol='VOO' AND realized_pnl<>1.5)
    THEN RAISE EXCEPTION 'Unsafe automatic repair'; END IF;
END $$;
SET LOCAL request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
DO $$
DECLARE tbl text; stmt text; denied boolean;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['portfolio_lots','transactions','validation_log','lot_sale_allocations'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT FROM %I)', tbl) INTO denied;
    IF denied THEN RAISE EXCEPTION 'Friend saw private %', tbl; END IF;
    -- Row filters must also make updates to existing private records impossible.
    EXECUTE format('DELETE FROM %I RETURNING true', tbl) INTO denied;
    IF denied THEN RAISE EXCEPTION 'Friend deleted private %', tbl; END IF;
  END LOOP;
  FOREACH stmt IN ARRAY ARRAY[
    'SELECT public.record_confirmed_fills(''[]'')','SELECT public.import_robinhood_csv(''[]'')',
    'SELECT public.repair_owner_historical_fifo()',
    'SELECT private.audit_symbol_fifo_readonly(NULL,''VOO'')',
    'SELECT public.claim_alert_outbox(''x'',''x'',''x'',CURRENT_DATE,NULL,''{}'')',
    'INSERT INTO public.validation_log (event_type,trigger_source) VALUES (''test'',''test'')'
  ] LOOP
    denied := false;
    BEGIN EXECUTE stmt;
    EXCEPTION WHEN insufficient_privilege OR raise_exception THEN denied := true; END;
    IF NOT denied THEN RAISE EXCEPTION 'Friend permitted private operation: %', stmt; END IF;
  END LOOP;
END $$;
RESET ROLE;
SET LOCAL ROLE service_role;
DO $$
DECLARE denied boolean := false;
BEGIN
  DELETE FROM shared_tickers;
  FOR i IN 1..50 LOOP PERFORM reserve_shared_ticker_slot('T' || i); END LOOP;
  INSERT INTO shared_tickers(symbol,status) VALUES ('ERR','error'),('ARCH','archived');
  BEGIN PERFORM upsert_hydrated_ticker('{"symbol":"ERR","last_price":1}');
  EXCEPTION WHEN raise_exception THEN denied := SQLERRM LIKE 'Hard cap%'; END;
  IF NOT denied THEN RAISE EXCEPTION 'Hydrated error row without reservation'; END IF;
  DELETE FROM shared_tickers WHERE symbol='T1';
  PERFORM reserve_shared_ticker_slot('ERR');
  PERFORM upsert_hydrated_ticker('{"symbol":"ERR"}');
  IF (SELECT status FROM shared_tickers WHERE symbol='ERR') <> 'active' OR
     (reserve_shared_ticker_slot('ARCH')->>'admitted')::boolean THEN
    RAISE EXCEPTION 'Invalid reservation transition';
  END IF;
END $$;
ROLLBACK;
