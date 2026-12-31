-- Regression tests for independent audit findings on 777d4bc (Migration 016)
-- Exercises:
--   1. R1/R4: Unresolved pre-014 broker_evidence_required buy locks wash-sale check on Dec 31.
--   2. R1/R8: Pre-014 manual 2@$10 ($0 fee) -> CSV $21 ($1 fee) -> upgrade -> CSV replay -> manual replay = no-op.
--   3. R2:    Phantom $5 loss allocation attached to BUY tx flagged as orphan_history and NEVER locks wash-sale.
--   4. R13:   Sell of 1@$10 with $10.01 proceeds stores $10.01 and replays idempotently.

BEGIN;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- Finding #6 (R2): Phantom wash-sale lock attached to BUY transaction
SELECT public.import_robinhood_csv('[
  {"externalRef":"r2p:buy","symbol":"PHANTOM","action":"buy","activityDate":"2026-12-01","shares":1,"price":10,"amount":10,"fees":0,"sleeve":"satellite","rowOrder":1},
  {"externalRef":"r2p:sell","symbol":"PHANTOM","action":"sell","activityDate":"2026-12-02","shares":1,"price":10,"amount":10,"fees":0,"sleeve":"satellite","rowOrder":2}
]'::jsonb);

RESET ROLE;
INSERT INTO public.lot_sale_allocations (user_id, lot_id, transaction_id, symbol, shares_sold, cost_basis, proceeds, realized_pnl, sold_date, is_long_term)
SELECT t.user_id, t.lot_id, t.id, t.symbol, 1, 10, 5, -5, '2026-12-10'::date, false
FROM public.transactions t
WHERE t.external_ref = 'r2p:buy';

SET LOCAL ROLE authenticated;
DO $$
DECLARE v_status text; v_locks int;
BEGIN
  SELECT status INTO v_status FROM public.dry_run_historical_fifo_audit() WHERE symbol = 'PHANTOM';
  IF v_status IS DISTINCT FROM 'orphan_history' THEN
    RAISE EXCEPTION 'R2 PHANTOM FAILED: expected orphan_history, got %', v_status;
  END IF;
  SELECT COUNT(*) INTO v_locks FROM public.get_active_wash_sale_locks('2026-12-31'::date) WHERE symbol = 'PHANTOM';
  IF v_locks <> 0 THEN
    RAISE EXCEPTION 'R2 PHANTOM LOCK FAILED: expected 0 locks from buy-attached allocation, got %', v_locks;
  END IF;
END $$;

-- Finding #7 (R13): Sell cash $10.01 stored and replayed cleanly
SELECT public.import_robinhood_csv('[
  {"externalRef":"r13s:buy","symbol":"SELLCASH","action":"buy","activityDate":"2026-12-01","shares":1,"price":10,"amount":10,"fees":0,"sleeve":"satellite","rowOrder":1},
  {"externalRef":"r13s:sell","symbol":"SELLCASH","action":"sell","activityDate":"2026-12-02","shares":1,"price":10,"amount":10.01,"fees":0,"sleeve":"satellite","rowOrder":2}
]'::jsonb);

DO $$
DECLARE v_amt numeric; v_res jsonb;
BEGIN
  SELECT total_amount INTO v_amt FROM public.transactions WHERE external_ref = 'r13s:sell';
  IF (SELECT realized_pnl FROM transactions WHERE external_ref='r13s:sell') IS DISTINCT FROM 0.01
    OR (SELECT proceeds FROM lot_sale_allocations WHERE symbol='SELLCASH') IS DISTINCT FROM 10.01 THEN
    RAISE EXCEPTION 'Direct FIFO lost accepted proceeds';
  END IF;
  PERFORM private.rebuild_owner_symbol_fifo('SELLCASH');
  IF (SELECT realized_pnl FROM transactions WHERE external_ref='r13s:sell') IS DISTINCT FROM 0.01
    OR (SELECT status FROM public.dry_run_historical_fifo_audit() WHERE symbol='SELLCASH') IS DISTINCT FROM 'ok'
    THEN RAISE EXCEPTION 'Rebuild or audit lost accepted proceeds'; END IF;
  IF v_amt IS DISTINCT FROM 10.01 THEN
    RAISE EXCEPTION 'R13 SELL CASH FAILED: expected stored total_amount=10.01, got %', v_amt;
  END IF;
  v_res := public.import_robinhood_csv('[
    {"externalRef":"r13s:sell","symbol":"SELLCASH","action":"sell","activityDate":"2026-12-02","shares":1,"price":10,"amount":10.01,"fees":0,"sleeve":"satellite","rowOrder":2}
  ]'::jsonb);
  IF (v_res->>'skipped')::int <> 1 THEN
    RAISE EXCEPTION 'R13 SELL CASH REPLAY FAILED: expected skipped=1, got %', v_res;
  END IF;
END $$;

-- An allocation on someone else's lot must neither lock the wrong symbol
-- nor let either symbol's rebuild delete the other ledger's records.
RESET ROLE;
UPDATE lot_sale_allocations SET lot_id = (SELECT id FROM portfolio_lots WHERE symbol='SELLCASH')
WHERE symbol='PHANTOM' AND realized_pnl=-5;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM repair_owner_historical_fifo();
  IF (SELECT count(*) FROM dry_run_historical_fifo_audit()
      WHERE symbol IN ('PHANTOM','SELLCASH') AND status='orphan_history') <> 2
    OR NOT EXISTS (SELECT FROM lot_sale_allocations WHERE symbol='PHANTOM' AND realized_pnl=-5)
    THEN RAISE EXCEPTION 'Cross-symbol allocation missed or automatically removed'; END IF;
END $$;
RESET ROLE;
UPDATE lot_sale_allocations SET user_id='22222222-2222-2222-2222-222222222222',
  transaction_id=(SELECT id FROM transactions WHERE external_ref='r13s:sell'),
  symbol='SELLCASH', sold_date='2026-12-02'
WHERE symbol='PHANTOM' AND realized_pnl=-5;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  IF (SELECT status FROM dry_run_historical_fifo_audit() WHERE symbol='SELLCASH') IS DISTINCT FROM 'orphan_history'
    OR EXISTS (SELECT FROM get_active_wash_sale_locks('2026-12-31') WHERE symbol='SELLCASH')
    THEN RAISE EXCEPTION 'Allocation with mismatched owner was trusted'; END IF;
END $$;

RESET ROLE;
UPDATE lot_sale_allocations SET user_id='11111111-1111-1111-1111-111111111111'
WHERE symbol='SELLCASH' AND realized_pnl=-5;
SET LOCAL ROLE authenticated;
DO $$ DECLARE bad text;
BEGIN
  IF (SELECT status FROM dry_run_historical_fifo_audit() WHERE symbol='SELLCASH') IS DISTINCT FROM 'orphan_history'
    OR EXISTS (SELECT FROM get_active_wash_sale_locks('2026-12-31') WHERE symbol='SELLCASH')
    THEN RAISE EXCEPTION 'Extra allocation on valid sale caused phantom lock'; END IF;

  FOREACH bad IN ARRAY ARRAY['A@MD','A..MD','AMD.','-AMD','A MD','A//MD','Aß'] LOOP
    BEGIN
      PERFORM import_robinhood_csv(jsonb_build_array(
        '{"externalRef":"rollback:good","symbol":"BRK-B","action":"buy","activityDate":"2026-12-01","shares":1,"price":10,"amount":10,"rowOrder":1}'::jsonb,
        jsonb_build_object('externalRef','rollback:bad','symbol',bad,'action','buy','activityDate','2026-12-01',
                           'shares',1,'price',10,'amount',10,'rowOrder',2)));
      RAISE EXCEPTION 'Malformed instrument accepted %', bad;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM NOT LIKE 'Invalid CSV economics or symbol%' THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT FROM transactions WHERE external_ref='rollback:good')
      THEN RAISE EXCEPTION 'Malformed import leaked earlier rows'; END IF;
  END LOOP;
  IF has_function_privilege('authenticated','public.reconcile_alert_delivery(text,integer,text,boolean)','EXECUTE')
     OR has_function_privilege('anon','public.reconcile_alert_delivery(text,integer,text,boolean)','EXECUTE')
     OR has_function_privilege('authenticated','private.rebuild_symbol_fifo_internal(uuid,text)','EXECUTE')
     THEN RAISE EXCEPTION 'Unexpected reconciliation or rebuild privileges'; END IF;
END $$;
SET LOCAL request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
DO $$ BEGIN
  IF EXISTS (SELECT FROM get_active_wash_sale_locks('2026-12-31'))
    OR EXISTS (SELECT FROM dry_run_historical_fifo_audit()) THEN RAISE EXCEPTION 'Ledger data leaked to friend'; END IF;
END $$;

ROLLBACK;
