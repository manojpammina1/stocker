#!/usr/bin/env bash
# Isolated Disposable Local PostgreSQL Verification Harness for Migrations 001–014 (R1–R14)
# NEVER touches production Supabase! Spins up a temporary local PostgreSQL cluster in /tmp,
# runs fresh 001->014, populated upgrades (010->014, 012->014, 013->014), RLS verification,
# concurrent multi-session locking tests, and cleans up automatically on exit.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PG_BASE="/tmp/stocker_isolated_pg_$$"
PG_DATA="${PG_BASE}/data"
PG_SOCK="${PG_BASE}/sock"
PG_LOG="${PG_BASE}/pg.log"
PG_PORT="$(( 55400 + ($$ % 400) ))"

cleanup() {
  if [ -d "${PG_DATA}" ]; then
    /opt/homebrew/bin/pg_ctl -D "${PG_DATA}" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "${PG_BASE}"
}
trap cleanup EXIT

mkdir -p "${PG_DATA}" "${PG_SOCK}"
/opt/homebrew/bin/initdb -D "${PG_DATA}" -U postgres --auth=trust --no-locale --encoding=UTF8 >/dev/null
/opt/homebrew/bin/pg_ctl -D "${PG_DATA}" -l "${PG_LOG}" -o "-p ${PG_PORT} -k ${PG_SOCK} -c listen_addresses=127.0.0.1" start >/dev/null

PSQL="/opt/homebrew/bin/psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -v ON_ERROR_STOP=1"

bootstrap_supabase_shims() {
  local db="$1"
  ${PSQL} -d "${db}" >/dev/null <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN CREATE ROLE supabase_realtime_admin NOLOGIN; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY,
  email text,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'role', ''), current_user);
$$;

-- Supabase Realtime publication shim
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;
SQL
}

apply_migrations_range() {
  local db="$1"
  local min_num="$2"
  local max_num="$3"
  for f in $(ls "${REPO_DIR}"/supabase/migrations/*.sql | sort); do
    local base num
    base="$(basename "${f}")"
    num="${base%%_*}"
    if [ "$((10#${num}))" -ge "$((10#${min_num}))" ] && [ "$((10#${num}))" -le "$((10#${max_num}))" ]; then
      ${PSQL} -d "${db}" -f "${f}" >/dev/null
    fi
  done
  # Ensure authenticated & service_role have base schema/table privileges matching Supabase PostgREST defaults
  ${PSQL} -d "${db}" >/dev/null <<'SQL'
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
SQL
}

seed_users() {
  local db="$1"
  ${PSQL} -d "${db}" >/dev/null <<'SQL'
INSERT INTO auth.users (id, email) VALUES
  ('11111111-1111-1111-1111-111111111111', 'owner@stocker.local'),
  ('22222222-2222-2222-2222-222222222222', 'friend@stocker.local')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email, display_name, role) VALUES
  ('11111111-1111-1111-1111-111111111111', 'owner@stocker.local', 'Manoj Secret Name', 'owner'),
  ('22222222-2222-2222-2222-222222222222', 'friend@stocker.local', 'Friend Tester', 'friend')
ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, display_name = EXCLUDED.display_name;
SQL
}

echo "=== [1/5] Fresh Install Test (Migrations 001 -> 014) + RLS Verification ==="
${PSQL} -d postgres -c "CREATE DATABASE stocker_fresh;" >/dev/null
bootstrap_supabase_shims stocker_fresh
apply_migrations_range stocker_fresh 1 14
seed_users stocker_fresh

# Run official RLS verification harness against isolated DB!
ISOLATED_TEST_DB_URL="postgresql://postgres@127.0.0.1:${PG_PORT}/stocker_fresh"
/opt/homebrew/bin/psql "${ISOLATED_TEST_DB_URL}" -v ON_ERROR_STOP=1 -f "${REPO_DIR}/supabase/tests/rls_verification.sql" >/dev/null
echo "✅ Official supabase/tests/rls_verification.sql PASSED on isolated PostgreSQL (001->014)!"

echo "=== [2/5] Functional SQL Regression Tests (R1, R3, R5, R6b, R7, R8, R9, R13, 1250-tx Wash-Sale, Friend Isolation) ==="
${PSQL} -d stocker_fresh <<'SQL'
DO $$
DECLARE
  v_owner uuid := '11111111-1111-1111-1111-111111111111';
  v_friend uuid := '22222222-2222-2222-2222-222222222222';
  v_res jsonb;
  v_pnl numeric;
  v_tot numeric;
  v_price numeric;
  v_fees numeric;
  v_cnt int;
  v_clear date;
  v_sum record;
  v_err boolean;
  v_ext_before timestamptz;
  v_ext_after timestamptz;
  v_reg_after timestamptz;
  v_i int;
BEGIN
  -- Authenticated OWNER context
  PERFORM set_config('role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner::text, 'role', 'authenticated')::text, true);

  -- === R1: Manual -> CSV reconciliation updates authoritative broker price ($10 -> $10.009) ===
  v_res := public.record_confirmed_fills('[
    {"externalRef":"manual:r1:price:1","symbol":"PRICE","purchaseDate":"2026-12-01","shares":100,"price":10,"fees":0,"sleeve":"satellite"}
  ]'::jsonb);
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r1:price:buy","symbol":"PRICE","action":"buy","activityDate":"2026-12-01","shares":100,"price":10.009,"amount":1000.90,"fees":0,"sleeve":"satellite","rowOrder":1},
    {"externalRef":"csv:r1:price:sell","symbol":"PRICE","action":"sell","activityDate":"2026-12-02","shares":100,"price":10.005,"amount":1000.50,"fees":0,"sleeve":"satellite","rowOrder":2}
  ]'::jsonb);

  SELECT realized_pnl INTO v_pnl FROM public.transactions WHERE external_ref = 'csv:r1:price:sell';
  SELECT total_amount, price INTO v_tot, v_price FROM public.transactions WHERE external_ref = 'csv:r1:price:buy';
  SELECT COUNT(*) INTO v_cnt FROM public.transactions WHERE symbol = 'PRICE';
  IF v_pnl IS DISTINCT FROM -0.40 OR v_tot IS DISTINCT FROM 1000.90 OR v_price IS DISTINCT FROM 10.009 OR v_cnt <> 2 THEN
    RAISE EXCEPTION 'R1 FAILED: pnl=%, buy_tot=%, buy_price=%, tx_cnt=%', v_pnl, v_tot, v_price, v_cnt;
  END IF;

  -- Wash-sale lock active on 2027-01-01 (day 30), clears on 2027-01-02 (day 31)!
  SELECT COUNT(*), MAX(clear_date) INTO v_cnt, v_clear
  FROM public.get_active_wash_sale_locks('2027-01-01'::date)
  WHERE symbol = 'PRICE';
  IF v_cnt <> 1 OR v_clear IS DISTINCT FROM '2027-01-02'::date THEN
    RAISE EXCEPTION 'R1 WASH-SALE FAILED: cnt=%, clear_date=%', v_cnt, v_clear;
  END IF;
  SELECT COUNT(*) INTO v_cnt
  FROM public.get_active_wash_sale_locks('2027-01-02'::date)
  WHERE symbol = 'PRICE';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'R1 WASH-SALE CLEAR FAILED: still locked on 2027-01-02';
  END IF;

  -- Repeated CSV import AND repeated manual fill MUST both skip idempotently!
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r1:price:buy","symbol":"PRICE","action":"buy","activityDate":"2026-12-01","shares":100,"price":10.009,"amount":1000.90,"fees":0,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  IF (v_res->>'skipped')::int <> 1 THEN RAISE EXCEPTION 'R1 repeat CSV not skipped: %', v_res; END IF;
  v_res := public.record_confirmed_fills('[
    {"externalRef":"manual:r1:price:1","symbol":"PRICE","purchaseDate":"2026-12-01","shares":100,"price":10,"fees":0,"sleeve":"satellite"}
  ]'::jsonb);
  IF (v_res->>'skipped')::int <> 1 THEN RAISE EXCEPTION 'R1 repeat manual not skipped: %', v_res; END IF;

  -- R1 Reverse order (CSV first -> manual second) preserves authoritative CSV price ($10.009)!
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r1rev:buy","symbol":"PRICEREV","action":"buy","activityDate":"2026-12-01","shares":100,"price":10.009,"amount":1000.90,"fees":0,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  v_res := public.record_confirmed_fills('[
    {"externalRef":"manual:r1rev:buy","symbol":"PRICEREV","purchaseDate":"2026-12-01","shares":100,"price":10,"fees":0,"sleeve":"satellite"}
  ]'::jsonb);
  SELECT entry_price INTO v_price FROM public.portfolio_lots WHERE symbol = 'PRICEREV';
  IF (v_res->>'reconciled')::int <> 1 OR v_price IS DISTINCT FROM 10.009 THEN
    RAISE EXCEPTION 'R1 REVERSE FAILED: res=%, entry_price=%', v_res, v_price;
  END IF;

  -- R1 Partially sold lot reconciled later rebuilds FIFO automatically!
  v_res := public.record_confirmed_fills('[
    {"externalRef":"manual:r1part:buy","symbol":"PARTIAL","purchaseDate":"2026-12-01","shares":100,"price":10,"fees":0,"sleeve":"satellite"}
  ]'::jsonb);
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r1part:sell","symbol":"PARTIAL","action":"sell","activityDate":"2026-12-02","shares":50,"price":10.005,"amount":500.25,"fees":0,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r1part:buy","symbol":"PARTIAL","action":"buy","activityDate":"2026-12-01","shares":100,"price":10.009,"amount":1000.90,"fees":0,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  SELECT realized_pnl INTO v_pnl FROM public.transactions WHERE external_ref = 'csv:r1part:sell';
  IF v_pnl IS DISTINCT FROM -0.20 THEN
    RAISE EXCEPTION 'R1 PARTIAL REBUILD FAILED: expected -0.20, got %', v_pnl;
  END IF;

  -- === R8 & R3: Increased & decreased fees reconcile total_amount ($21) + prorated basis ($10.50 -> -$0.25 at $10.25) ===
  v_res := public.record_confirmed_fills('[
    {"externalRef":"manual:r8:inc","symbol":"FEEINC","purchaseDate":"2026-12-01","shares":2,"price":10,"fees":0,"sleeve":"satellite"}
  ]'::jsonb);
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r8:inc","symbol":"FEEINC","action":"buy","activityDate":"2026-12-01","shares":2,"price":10,"amount":21.00,"fees":1,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  SELECT total_amount, fees INTO v_tot, v_fees FROM public.transactions WHERE external_ref = 'csv:r8:inc';
  IF v_tot IS DISTINCT FROM 21.00 OR v_fees IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'R8 INC FEE FAILED: total_amount=%, fees=%', v_tot, v_fees;
  END IF;

  -- R3 Check 2 shares @ $10 + $1 fee at $10.25 -> basis $21.00, MV $20.50, P&L -$0.50!
  SELECT * INTO v_sum FROM public.get_owner_portfolio_summary('{"FEEINC": 10.25}'::jsonb, '2026-12-29'::date) WHERE symbol = 'FEEINC';
  IF v_sum.cost_basis IS DISTINCT FROM 21.00 OR v_sum.market_value IS DISTINCT FROM 20.50 OR v_sum.pnl_usd IS DISTINCT FROM -0.50 THEN
    RAISE EXCEPTION 'R3 2-SHARE SUMMARY FAILED: %', v_sum;
  END IF;

  -- Sell 1 share -> remaining 1 share at $10.25: basis $10.50, MV $10.25, P&L -$0.25!
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r8:sell1","symbol":"FEEINC","action":"sell","activityDate":"2026-12-05","shares":1,"price":10.25,"amount":10.25,"fees":0,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  SELECT * INTO v_sum FROM public.get_owner_portfolio_summary('{"FEEINC": 10.25}'::jsonb, '2026-12-29'::date) WHERE symbol = 'FEEINC';
  IF v_sum.cost_basis IS DISTINCT FROM 10.50 OR v_sum.market_value IS DISTINCT FROM 10.25 OR v_sum.pnl_usd IS DISTINCT FROM -0.25 THEN
    RAISE EXCEPTION 'R3 1-SHARE REMAINING SUMMARY FAILED: %', v_sum;
  END IF;

  -- Missing live price -> NULL market_value and pnl_usd (never fakes entry_price)!
  SELECT * INTO v_sum FROM public.get_owner_portfolio_summary('{}'::jsonb, '2026-12-29'::date) WHERE symbol = 'FEEINC';
  IF v_sum.live_price IS NOT NULL OR v_sum.market_value IS NOT NULL OR v_sum.pnl_usd IS NOT NULL THEN
    RAISE EXCEPTION 'R3 MISSING PRICE FAILED: expected NULLs, got %', v_sum;
  END IF;

  -- R8 Decreased broker fee ($2 manual -> $0.50 CSV) reconciles downward and updates total_amount to $20.50!
  v_res := public.record_confirmed_fills('[
    {"externalRef":"manual:r8:dec","symbol":"FEEDEC","purchaseDate":"2026-12-01","shares":2,"price":10,"fees":2,"sleeve":"satellite"}
  ]'::jsonb);
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:r8:dec","symbol":"FEEDEC","action":"buy","activityDate":"2026-12-01","shares":2,"price":10,"amount":20.50,"fees":0.50,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);
  SELECT total_amount, fees INTO v_tot, v_fees FROM public.transactions WHERE external_ref = 'csv:r8:dec';
  IF v_tot IS DISTINCT FROM 20.50 OR v_fees IS DISTINCT FROM 0.50 THEN
    RAISE EXCEPTION 'R8 DECREASED FEE FAILED: total_amount=%, fees=%', v_tot, v_fees;
  END IF;

  -- === R7: Reject future-dated year 2099 fill in BOTH RPCs ===
  v_err := false;
  BEGIN
    PERFORM public.record_confirmed_fills('[{"externalRef":"manual:fut","symbol":"VOO","purchaseDate":"2099-01-01","shares":1,"price":500,"fees":0,"sleeve":"core"}]'::jsonb);
  EXCEPTION WHEN OTHERS THEN v_err := true; END;
  IF NOT v_err THEN RAISE EXCEPTION 'R7 FAILED: record_confirmed_fills accepted 2099-01-01'; END IF;

  v_err := false;
  BEGIN
    PERFORM public.import_robinhood_csv('[{"externalRef":"csv:fut","symbol":"VOO","action":"buy","activityDate":"2099-01-01","shares":1,"price":500,"amount":500,"fees":0,"sleeve":"core","rowOrder":1}]'::jsonb);
  EXCEPTION WHEN OTHERS THEN v_err := true; END;
  IF NOT v_err THEN RAISE EXCEPTION 'R7 FAILED: import_robinhood_csv accepted 2099-01-01'; END IF;

  -- === R13: Direct SQL RPC rejects cash mismatches (2 @ $10 with $2000; 1 @ $100 with $99 & $0 fee) ===
  v_err := false;
  BEGIN
    PERFORM public.import_robinhood_csv('[{"externalRef":"csv:r13a","symbol":"BAD1","action":"buy","activityDate":"2026-12-01","shares":2,"price":10,"amount":2000,"fees":0,"sleeve":"satellite","rowOrder":1}]'::jsonb);
  EXCEPTION WHEN OTHERS THEN v_err := true; END;
  IF NOT v_err THEN RAISE EXCEPTION 'R13 FAILED: RPC accepted 2 @ $10 with $2000 cash'; END IF;

  v_err := false;
  BEGIN
    PERFORM public.import_robinhood_csv('[{"externalRef":"csv:r13b","symbol":"BAD2","action":"buy","activityDate":"2026-12-01","shares":1,"price":100,"amount":99,"fees":0,"sleeve":"satellite","rowOrder":1}]'::jsonb);
  EXCEPTION WHEN OTHERS THEN v_err := true; END;
  IF NOT v_err THEN RAISE EXCEPTION 'R13 FAILED: RPC accepted 1 @ $100 with $99 cash & $0 fee'; END IF;

  -- === Mixed-lot wash-sale lock survives 1,250 subsequent transactions! ===
  v_res := public.import_robinhood_csv('[
    {"externalRef":"csv:voo:b1","symbol":"VOO","action":"buy","activityDate":"2026-12-01","shares":1,"price":20,"amount":20,"fees":0,"sleeve":"core","rowOrder":1},
    {"externalRef":"csv:voo:b2","symbol":"VOO","action":"buy","activityDate":"2026-12-02","shares":1,"price":5,"amount":5,"fees":0,"sleeve":"core","rowOrder":2},
    {"externalRef":"csv:voo:s1","symbol":"VOO","action":"sell","activityDate":"2026-12-20","shares":2,"price":14,"amount":28,"fees":0,"sleeve":"core","rowOrder":3}
  ]'::jsonb);
  FOR v_i IN 1..1250 LOOP
    INSERT INTO public.transactions (user_id, symbol, action, total_amount, executed_at, external_ref)
    VALUES (v_owner, 'MSFT', 'dividend', 1.00, NOW(), 'div:flood:' || v_i);
  END LOOP;
  SELECT COUNT(*) INTO v_cnt FROM public.get_active_wash_sale_locks('2026-12-29'::date) WHERE symbol = 'VOO';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'MIXED-LOT 1250-TX WASH-SALE FAILED: expected VOO locked, got %', v_cnt; END IF;

  -- === Friend isolation checks (authenticated friend JWT) ===
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_friend::text, 'role', 'authenticated')::text, true);
  SELECT COUNT(*) INTO v_cnt FROM public.get_active_wash_sale_locks('2026-12-29'::date);
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FRIEND ISOLATION FAILED on get_active_wash_sale_locks'; END IF;
  SELECT COUNT(*) INTO v_cnt FROM public.get_owner_portfolio_summary('{}'::jsonb, '2026-12-29'::date);
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FRIEND ISOLATION FAILED on get_owner_portfolio_summary'; END IF;
  SELECT COUNT(*) INTO v_cnt FROM public.dry_run_historical_fifo_audit();
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FRIEND ISOLATION FAILED on dry_run_historical_fifo_audit'; END IF;

  -- === service_role checks: R5 timestamps, R6b starvation-free retry, R9 50-ticker cap ===
  PERFORM set_config('role', 'service_role', true);

  -- R6b: 20 exhausted rows + 1 eligible row -> get_retryable_alert_outbox(20) returns the 21st!
  FOR v_i IN 1..20 LOOP
    INSERT INTO public.alert_outbox (dedupe_key, event_type, symbol, trading_date_et, status, attempts, payload, next_retry_at)
    VALUES ('r6b:ex:' || v_i, 'wildcard_mover', 'EX', '2026-12-29', 'failed', 10, '{"title":"Old"}'::jsonb, NOW() - INTERVAL '1 hour');
  END LOOP;
  INSERT INTO public.alert_outbox (dedupe_key, event_type, symbol, trading_date_et, status, attempts, payload, next_retry_at)
  VALUES ('r6b:ok:21', 'sandbox_closed_target', 'NVDA', '2026-12-29', 'failed', 1, '{"title":"Valid 21"}'::jsonb, NOW() - INTERVAL '1 minute');
  SELECT COUNT(*) INTO v_cnt FROM public.get_retryable_alert_outbox(20) WHERE dedupe_key = 'r6b:ok:21';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'R6b FAILED: 21st valid retry starved by 20 exhausted rows!'; END IF;

  -- R9 & R5: Fill 50 active slots, test symbol 51 rejected, missing row rejected, archived skipped, extended ts untouched!
  DELETE FROM public.shared_tickers;
  FOR v_i IN 1..50 LOOP
    PERFORM public.reserve_shared_ticker_slot('CAP' || LPAD(v_i::text, 2, '0'), v_owner, 'core', 'test');
  END LOOP;
  -- Symbol 51 via upsert_hydrated_ticker MUST FAIL!
  v_err := false;
  BEGIN
    PERFORM public.upsert_hydrated_ticker('{"symbol":"CAP51","last_price":100}'::jsonb);
  EXCEPTION WHEN OTHERS THEN v_err := true; END;
  IF NOT v_err THEN RAISE EXCEPTION 'R9 FAILED: upsert_hydrated_ticker bypassed 50-ticker cap for CAP51!'; END IF;

  -- Set stale extended_price_updated_at on CAP01 -> hydrate regular price -> extended_price_updated_at MUST NOT change!
  v_ext_before := NOW() - INTERVAL '8 hours';
  UPDATE public.shared_tickers
  SET extended_price = 50, extended_price_updated_at = v_ext_before
  WHERE symbol = 'CAP01';
  PERFORM public.upsert_hydrated_ticker('{"symbol":"CAP01","last_price":99}'::jsonb);
  SELECT extended_price_updated_at, regular_price_updated_at INTO v_ext_after, v_reg_after
  FROM public.shared_tickers WHERE symbol = 'CAP01';
  IF v_ext_after IS DISTINCT FROM v_ext_before OR v_reg_after IS NULL THEN
    RAISE EXCEPTION 'R5 SQL FAILED: extended_price_updated_at mutated (% -> %) or regular_price_updated_at null', v_ext_before, v_ext_after;
  END IF;

  -- Archive CAP02 -> upsert_hydrated_ticker MUST skip and never resurrect!
  UPDATE public.shared_tickers SET status = 'archived' WHERE symbol = 'CAP02';
  v_res := public.upsert_hydrated_ticker('{"symbol":"CAP02","last_price":500}'::jsonb);
  IF (v_res->>'skipped_archived')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'R9 ARCHIVED RESURRECTION FAILED: %', v_res;
  END IF;

  -- Missing unreserved symbol (even at 49 active!) MUST be rejected by upsert_hydrated_ticker!
  v_err := false;
  BEGIN
    PERFORM public.upsert_hydrated_ticker('{"symbol":"UNRESERVED","last_price":100}'::jsonb);
  EXCEPTION WHEN OTHERS THEN v_err := true; END;
  IF NOT v_err THEN RAISE EXCEPTION 'R9 FAILED: unreserved symbol was inserted by upsert_hydrated_ticker!'; END IF;

  RAISE NOTICE 'ALL_FRESH_SQL_R1_R13_PASSED';
END $$;
SQL
echo "✅ Fresh Install Functional SQL Tests PASSED!"

echo "=== [3/5] Populated Upgrade Path Test: 012 -> 013 -> 014 (R2 Zero-Fee Historical FIFO Repair + Dry-Run + Incomplete Flag) ==="
${PSQL} -d postgres -c "CREATE DATABASE stocker_upg_012;" >/dev/null
bootstrap_supabase_shims stocker_upg_012
apply_migrations_range stocker_upg_012 1 12
seed_users stocker_upg_012

# Reproduce R2 directly on Migration 012 (all fees zero!):
${PSQL} -d stocker_upg_012 <<'SQL'
DO $$
DECLARE
  v_owner uuid := '11111111-1111-1111-1111-111111111111';
  v_p10 numeric;
  v_p15 numeric;
BEGIN
  PERFORM set_config('role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner::text, 'role', 'authenticated')::text, true);

  PERFORM public.import_robinhood_csv('[
    {"externalRef":"r2:b1","symbol":"R2ZERO","action":"buy","activityDate":"2026-12-01","shares":1,"price":100,"amount":100,"fees":0,"sleeve":"satellite","rowOrder":1},
    {"externalRef":"r2:b2","symbol":"R2ZERO","action":"buy","activityDate":"2026-12-02","shares":1,"price":50,"amount":50,"fees":0,"sleeve":"satellite","rowOrder":2},
    {"externalRef":"r2:s15","symbol":"R2ZERO","action":"sell","activityDate":"2026-12-15","shares":1,"price":80,"amount":80,"fees":0,"sleeve":"satellite","rowOrder":3}
  ]'::jsonb);
  -- Backdated Dec 10 sell on Migration 012 produces WRONG P&L (+$40 / -$20)!
  PERFORM public.import_robinhood_csv('[
    {"externalRef":"r2:s10","symbol":"R2ZERO","action":"sell","activityDate":"2026-12-10","shares":1,"price":90,"amount":90,"fees":0,"sleeve":"satellite","rowOrder":1}
  ]'::jsonb);

  SELECT realized_pnl INTO v_p10 FROM public.transactions WHERE external_ref = 'r2:s10';
  SELECT realized_pnl INTO v_p15 FROM public.transactions WHERE external_ref = 'r2:s15';
  IF v_p10 IS DISTINCT FROM 40 OR v_p15 IS DISTINCT FROM -20 THEN
    RAISE EXCEPTION 'R2 REPRO PRECONDITION FAILED on 012: got Dec10=%, Dec15=%', v_p10, v_p15;
  END IF;
END $$;
SQL

# Upgrade to 013 -> verify 013 STILL skipped zero-fee R2ZERO (+40 / -20)!
${PSQL} -d stocker_upg_012 -f "${REPO_DIR}/supabase/migrations/013_p0_fifo_rebuild_washsale_quota_hardening.sql" >/dev/null
${PSQL} -d stocker_upg_012 -c "DO \$\$ DECLARE p10 numeric; p15 numeric; BEGIN SELECT realized_pnl INTO p10 FROM public.transactions WHERE external_ref='r2:s10'; SELECT realized_pnl INTO p15 FROM public.transactions WHERE external_ref='r2:s15'; IF p10 <> 40 OR p15 <> -20 THEN RAISE EXCEPTION 'Expected 013 to still miss zero-fee R2'; END IF; END \$\$;" >/dev/null

# Also inject an incomplete history symbol (orphan sell with no buy) to verify 014 flags it and NEVER invents missing buys!
${PSQL} -d stocker_upg_012 -c "INSERT INTO public.transactions (user_id, symbol, action, shares, price, total_amount, executed_at, external_ref) VALUES ('11111111-1111-1111-1111-111111111111', 'ORPHAN', 'sell', 5, 100, 500, '2026-12-10T19:45:00Z', 'orphan:s1');" >/dev/null

# Upgrade to 014 -> verify R2ZERO repaired to Dec 10 = -$10, Dec 15 = +$30, ORPHAN flagged as incomplete_history with 0 invented buys, AND repeat repair is idempotent!
${PSQL} -d stocker_upg_012 -f "${REPO_DIR}/supabase/migrations/014_final_ledger_and_runtime_hardening.sql" >/dev/null
${PSQL} -d stocker_upg_012 <<'SQL'
DO $$
DECLARE
  v_owner uuid := '11111111-1111-1111-1111-111111111111';
  v_p10 numeric;
  v_p15 numeric;
  v_orphan_lots int;
  v_r2_status text;
  v_orphan_status text;
  v_rep jsonb;
BEGIN
  PERFORM set_config('role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner::text, 'role', 'authenticated')::text, true);

  SELECT realized_pnl INTO v_p10 FROM public.transactions WHERE external_ref = 'r2:s10';
  SELECT realized_pnl INTO v_p15 FROM public.transactions WHERE external_ref = 'r2:s15';
  IF v_p10 IS DISTINCT FROM -10 OR v_p15 IS DISTINCT FROM 30 THEN
    RAISE EXCEPTION 'R2 REPAIR FAILED after 014: expected Dec10=-10, Dec15=+30, got %, %', v_p10, v_p15;
  END IF;

  SELECT status INTO v_r2_status FROM public.dry_run_historical_fifo_audit() WHERE symbol = 'R2ZERO';
  SELECT status INTO v_orphan_status FROM public.dry_run_historical_fifo_audit() WHERE symbol = 'ORPHAN';
  SELECT COUNT(*) INTO v_orphan_lots FROM public.portfolio_lots WHERE symbol = 'ORPHAN';
  IF v_r2_status <> 'ok' OR v_orphan_status <> 'incomplete_history' OR v_orphan_lots <> 0 THEN
    RAISE EXCEPTION 'R2 DRY-RUN AUDIT FAILED: r2=%, orphan=%, orphan_lots=%', v_r2_status, v_orphan_status, v_orphan_lots;
  END IF;

  -- Repeat repair execution MUST be safe and idempotent!
  v_rep := public.repair_owner_historical_fifo();
  IF (v_rep->>'already_ok_count')::int < 1 THEN
    RAISE EXCEPTION 'R2 REPEAT REPAIR FAILED: %', v_rep;
  END IF;
END $$;
SQL
echo "✅ Populated Upgrade 012 -> 013 -> 014 (R2 Zero-Fee Repair + Dry-Run + Incomplete Flag) PASSED!"

echo "=== [4/5] Populated Upgrade Paths: 010 -> 014 and 013 -> 014 ==="
${PSQL} -d postgres -c "CREATE DATABASE stocker_upg_010;" >/dev/null
bootstrap_supabase_shims stocker_upg_010
apply_migrations_range stocker_upg_010 1 10
seed_users stocker_upg_010
apply_migrations_range stocker_upg_010 11 14
echo "✅ Upgrade 010 -> 014 PASSED!"

${PSQL} -d postgres -c "CREATE DATABASE stocker_upg_013;" >/dev/null
bootstrap_supabase_shims stocker_upg_013
apply_migrations_range stocker_upg_013 1 13
seed_users stocker_upg_013
apply_migrations_range stocker_upg_013 14 14
echo "✅ Upgrade 013 -> 014 PASSED!"

echo "=== [5/5] True Concurrent Multi-Session PostgreSQL Locking Test (2 Parallel psql Sessions at Slot 50) ==="
${PSQL} -d stocker_fresh -c "DELETE FROM public.shared_tickers;" >/dev/null
${PSQL} -d stocker_fresh -c "DO \$\$ BEGIN FOR i IN 1..49 LOOP PERFORM public.reserve_shared_ticker_slot('CONC' || LPAD(i::text, 2, '0'), '11111111-1111-1111-1111-111111111111', 'core', 'test'); END LOOP; END \$\$;" >/dev/null

# Launch two independent concurrent psql sessions racing for slot #50!
(${PSQL} -d stocker_fresh -c "SET ROLE service_role; SELECT public.reserve_shared_ticker_slot('RACE_A', '11111111-1111-1111-1111-111111111111', 'core', 'race');" >/dev/null 2>&1 || true) &
P1=$!
(${PSQL} -d stocker_fresh -c "SET ROLE service_role; SELECT public.reserve_shared_ticker_slot('RACE_B', '11111111-1111-1111-1111-111111111111', 'core', 'race');" >/dev/null 2>&1 || true) &
P2=$!
wait ${P1} ${P2}

ACTIVE_CNT="$(${PSQL} -d stocker_fresh -tAc "SELECT COUNT(*) FROM public.shared_tickers WHERE status IN ('active','hydrating');")"
if [ "${ACTIVE_CNT}" -ne 50 ]; then
  echo "CONCURRENT CAP TEST FAILED: expected exactly 50 active/hydrating rows, got ${ACTIVE_CNT}"
  exit 1
fi
echo "✅ Concurrent Multi-Session Cap Test PASSED (exactly ${ACTIVE_CNT}/50 admitted; 2nd racer rejected cleanly)!"
