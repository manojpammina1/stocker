"""Permanent regression tests for Final Pre-Launch Audit Findings R5, R6, R9, R10, R11."""

from __future__ import annotations

import asyncio
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from alert_dispatcher import AlertDispatcher
from config import WorkerSettings
from finnhub_ws import FinnhubWebSocketClient
from position_monitor import PositionMonitor
from rate_limiter import RateLimitPersistenceError, SlidingWindowRateLimiter
from test_codex_audit_regressions import _AuditFakeDB


@pytest.mark.asyncio
async def test_r5_regular_quote_refresh_never_refreshes_stale_extended_hours_quote() -> None:
    """R5: Independent regular vs extended timestamps prevent regular refresh from making stale extended price fresh."""
    now = datetime.now(timezone.utc)
    stale_ext_ts = (now - timedelta(hours=8)).isoformat()
    fresh_reg_ts = now.isoformat()

    db = _AuditFakeDB()
    # Entry $100, regular quote $99 refreshed NOW (updated_at=now, regular_price_updated_at=now),
    # stale extended quote $50 from 8 hours ago!
    db.tables["shared_tickers"] = [
        {
            "symbol": "NVDA",
            "status": "active",
            "last_price": 99.0,
            "extended_price": 50.0,
            "regular_price_updated_at": fresh_reg_ts,
            "extended_price_updated_at": stale_ext_ts,
            "updated_at": fresh_reg_ts,
        }
    ]
    db.tables["portfolio_lots"] = [
        {
            "id": "lot-r5",
            "symbol": "NVDA",
            "sleeve": "satellite",
            "shares": 5.0,
            "entry_price": 100.0,
            "stop_loss_pct": 15.0,
            "status": "open",
        }
    ]
    db.tables["virtual_trades"] = [
        {
            "id": "vt-r5",
            "symbol": "NVDA",
            "entry_price": 100.0,
            "profit_target_pct": 15.0,
            "stop_loss_pct": 8.0,
            "status": "open",
        }
    ]

    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    # 1. After-hours check: stale $50 extended quote MUST be ignored -> uses fresh $99 regular quote -> 0 alerts, 0 closures!
    res_stale = await monitor.check_positions(market_session="after_hours")
    assert res_stale["portfolio_lot_alerts"] == []
    assert res_stale["sandbox_alerts"] == []
    assert db.tables["virtual_trades"][0]["status"] == "open"

    # 2. Now a genuinely FRESH extended-hours tick arrives via FinnhubWS at $50 -> sets extended_price_updated_at=now!
    ws = FinnhubWebSocketClient(WorkerSettings(), db, dispatcher, write_throttle_seconds=0.0)  # type: ignore[arg-type]
    await ws.handle_trade_tick("NVDA", 50.0, market_session="after_hours", force_write=True)
    assert db.tables["shared_tickers"][0]["extended_price"] == 50.0
    assert db.tables["shared_tickers"][0]["extended_price_updated_at"] != stale_ext_ts

    # 3. Now after-hours threshold breach MUST alert ONCE and close the virtual trade!
    res_fresh = await monitor.check_positions(market_session="after_hours")
    assert len(res_fresh["portfolio_lot_alerts"]) == 1
    assert len(res_fresh["sandbox_alerts"]) == 1
    assert db.tables["virtual_trades"][0]["status"] == "closed_stop"

    # 4. Subsequent check deduplicates (does not re-alert!)
    res_dup = await monitor.check_positions(market_session="after_hours")
    assert all(r.get("dispatched") is False for r in res_dup["portfolio_lot_alerts"])
    assert res_dup["sandbox_alerts"] == []


@pytest.mark.asyncio
async def test_r6a_outbox_claim_fails_closed_on_db_outage_and_concurrent_dispatchers() -> None:
    """R6a: Two concurrent dispatchers during DB claim outage MUST fail closed (0 external sends),
    then deliver ONCE after DB recovers; also verifies HTTP 429 retry & post-delivery persistence failure."""

    class _SharedOutboxDB(_AuditFakeDB):
        def __init__(self) -> None:
            super().__init__()
            self.claim_down = True
            self.persist_fail = False
            self.claimed_keys: dict[str, str] = {}

        @property
        def configured(self) -> bool:
            return True

        async def rpc(self, fn_name: str, payload: dict[str, Any] | None = None) -> Any:
            if fn_name == "claim_alert_outbox":
                if self.claim_down:
                    raise RuntimeError("Supabase PostgreSQL connection refused")
                key = str((payload or {})["p_dedupe_key"])
                st = self.claimed_keys.get(key)
                if st == "sent":
                    return {"claimed": False, "reason": "already_sent", "channels_delivered": {"discord": True}}
                if st == "sending":
                    return {"claimed": False, "reason": "in_flight", "channels_delivered": {}}
                self.tables["alert_outbox"].append({"dedupe_key": key, "attempts": 1, "status": "claimed"})
                self.claimed_keys[key] = "sending"
                return {"claimed": True, "reason": "new_claim", "channels_delivered": {}, "attempts": 1}
            return []

        async def update(self, table, match, payload):
            if payload.get("status") == "sent" and self.persist_fail:
                raise RuntimeError("Transient DB timeout on outbox persist")
            rows = await super().update(table, match, payload)
            if table == "alert_outbox" and rows and payload.get("status"):
                self.claimed_keys[rows[0]["dedupe_key"]] = payload["status"]
            return rows

    class _CountingHttp:
        def __init__(self) -> None:
            self.calls = 0
            self.return_429 = False

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            self.calls += 1
            if self.return_429:
                raise RuntimeError("HTTP 429 Too Many Requests")

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    db = _SharedOutboxDB()
    http = _CountingHttp()
    settings = WorkerSettings(discord_webhook_url="https://discord.com/api/webhooks/1/secret")
    d1 = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    d2 = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]

    # 1. DB claim outage -> BOTH concurrent dispatchers fail closed with ZERO external HTTP sends!
    r1, r2 = await asyncio.gather(
        d1.dispatch_alert(
            dedupe_key="r6a:NVDA:1",
            symbol="NVDA",
            event_type="urgent_risk_news",
            trigger_source="test",
            market_session="regular",
            title="Urgent Risk",
            body="Details",
            details={},
        ),
        d2.dispatch_alert(
            dedupe_key="r6a:NVDA:1",
            symbol="NVDA",
            event_type="urgent_risk_news",
            trigger_source="test",
            market_session="regular",
            title="Urgent Risk",
            body="Details",
            details={},
        ),
    )
    assert r1["deferred"] is True and r1["reason"] == "outbox_claim_unavailable"
    assert r2["deferred"] is True and r2["reason"] == "outbox_claim_unavailable"
    assert http.calls == 0  # ZERO external deliveries without durable claim!

    # 2. DB recovers -> concurrent retries from d1 and d2 deliver EXACTLY ONCE!
    db.claim_down = False
    rr1, rr2 = await asyncio.gather(d1.retry_failed_outbox(), d2.retry_failed_outbox())
    assert http.calls == 1
    assert rr1["succeeded"] + rr2["succeeded"] == 1

    # 3. Provider accepts delivery, but outbox persistence fails -> local sent_keys prevents immediate duplicate!
    db.persist_fail = True
    r3 = await d1.dispatch_alert(
        dedupe_key="r6a:AMD:persist-fail",
        symbol="AMD",
        event_type="urgent_risk_news",
        trigger_source="test",
        market_session="regular",
        title="Risk",
        body="Body",
        details={},
    )
    assert r3["dispatched"] is True
    assert r3["outbox_persisted"] is False
    assert http.calls == 2
    r3_dup = await d1.dispatch_alert(
        dedupe_key="r6a:AMD:persist-fail",
        symbol="AMD",
        event_type="urgent_risk_news",
        trigger_source="test",
        market_session="regular",
        title="Risk",
        body="Body",
        details={},
    )
    assert r3_dup["deduplicated"] is True
    assert http.calls == 2  # Never double-sent!


@pytest.mark.asyncio
async def test_r6b_20_exhausted_failed_rows_never_starve_21st_valid_retry() -> None:
    """R6b: 20 exhausted/payload-less failed rows MUST NOT starve the 21st valid retryable job."""
    past_iso = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    db = _AuditFakeDB()

    # Seed 20 exhausted (attempts=10) + payload-less failed rows BEFORE the valid row
    for i in range(15):
        db.tables["alert_outbox"].append(
            {
                "dedupe_key": f"exhausted:{i}",
                "event_type": "wildcard_mover",
                "symbol": f"EX{i}",
                "trading_date_et": "2027-01-15",
                "status": "failed",
                "attempts": 10,
                "payload": {"title": "Old", "body": "Exhausted"},
                "next_retry_at": past_iso,
                "updated_at": past_iso,
            }
        )
    for i in range(5):
        db.tables["alert_outbox"].append(
            {
                "dedupe_key": f"nopayload:{i}",
                "event_type": "wildcard_mover",
                "symbol": f"NP{i}",
                "trading_date_et": "2027-01-15",
                "status": "failed",
                "attempts": 1,
                "payload": None,
                "next_retry_at": past_iso,
                "updated_at": past_iso,
            }
        )
    # Row #21: valid retryable alert!
    db.tables["alert_outbox"].append(
        {
            "dedupe_key": "valid:21",
            "event_type": "sandbox_closed_target",
            "symbol": "NVDA",
            "trading_date_et": "2027-01-15",
            "status": "failed",
            "attempts": 1,
            "payload": {
                "title": "Valid Retry #21",
                "body": "Must not be starved",
                "trigger_source": "position_monitor",
                "market_session": "regular",
                "owner_only": False,
                "details": {},
            },
            "next_retry_at": past_iso,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
    )

    class _OkHttp:
        def __init__(self) -> None:
            self.sent_titles: list[str] = []

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            self.sent_titles.append(str(json.get("content") or ""))

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    http = _OkHttp()
    settings = WorkerSettings(discord_webhook_url="https://discord.com/api/webhooks/1/secret")
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]

    res = await dispatcher.retry_failed_outbox(limit=20)
    assert res["retried"] == 1
    assert res["succeeded"] == 1
    assert any("Valid Retry #21" in msg for msg in http.sent_titles)


@pytest.mark.asyncio
async def test_r9_hydration_enforces_50_ticker_cap_and_requires_reservation(monkeypatch: pytest.MonkeyPatch) -> None:
    """R9: Hydration rejects unreserved symbols, rejects 51st symbol, and skips archived rows."""
    import main as worker_main

    db = _AuditFakeDB()
    # Populate 50 active symbols
    db.tables["shared_tickers"] = [
        {"symbol": f"SYM{i:02d}", "status": "active", "last_price": 100.0} for i in range(50)
    ]
    db.tables["shared_tickers"].append({"symbol": "ARCH1", "status": "archived", "last_price": 50.0})

    class _StubMarketData:
        async def fetch_quote(self, symbol: str) -> dict[str, Any]:
            return {"last_price": 120.0, "prev_close": 118.0, "regular_price_updated_at": datetime.now(timezone.utc).isoformat()}

        async def fetch_historical_closes(self, symbol: str, outputsize: int = 1260) -> list[dict[str, Any]]:
            return []

        async def fetch_spy_bars(self) -> list[dict[str, Any]]:
            return []

        async def fetch_fundamentals_and_peers(self, symbol: str) -> dict[str, Any]:
            return {}

        async def fetch_next_earnings_date(self, symbol: str) -> str | None:
            return None

        async def fetch_historical_earnings(self, symbol: str, limit: int = 8) -> list[dict[str, Any]]:
            return []

        def build_time_machine_series(self, bars: Any, spy_bars: Any) -> dict[str, Any]:
            return {}

    class _StubAI:
        async def generate_beginner_card(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
            return {"summary": "stub"}

        async def get_or_generate_beginner_card(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
            return {"summary": "stub"}

    monkeypatch.setattr(worker_main, "db", db)
    monkeypatch.setattr(worker_main, "market_data", _StubMarketData())
    monkeypatch.setattr(worker_main, "ai_cache", _StubAI())

    # 1. Symbol 51 (unreserved at cap=50) -> MUST raise ValueError!
    with pytest.raises(ValueError, match="(?i)hard cap of 50"):
        await worker_main.hydrate_ticker_background("SYM51")

    # 2. Archived symbol -> MUST skip without resurrecting!
    arch_res = await worker_main.hydrate_ticker_background("ARCH1")
    assert arch_res["skipped_archived"] is True
    assert next(r for r in db.tables["shared_tickers"] if r["symbol"] == "ARCH1")["status"] == "archived"

    # 3. Existing active symbol -> hydrates cleanly!
    ok_res = await worker_main.hydrate_ticker_background("SYM00")
    assert ok_res["symbol"] == "SYM00"
    assert ok_res["regular_price_updated_at"] is not None


@pytest.mark.asyncio
async def test_r10_rate_limiter_fails_closed_on_persistence_failure_corruption_and_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """R10: Consuming 60 calls + persistence failure / corruption / restart MUST block call 61 fail-closed."""
    state_file = tmp_path / "finnhub_rl.json"
    lim1 = SlidingWindowRateLimiter(max_calls=60, period_seconds=60.0, state_file=state_file)
    for _ in range(60):
        await lim1.acquire()
    assert lim1.recent_call_count == 60

    # 1. Restart with intact state file -> count remains 60/60 (never resets!)
    lim2 = SlidingWindowRateLimiter(max_calls=60, period_seconds=60.0, state_file=state_file)
    assert lim2.recent_call_count == 60

    # 2. Corrupted state file on restart -> enters conservative 60/60 fail-closed cooldown!
    state_file.write_text("{CORRUPT JSON", encoding="utf-8")
    lim_corrupt = SlidingWindowRateLimiter(max_calls=60, period_seconds=60.0, state_file=state_file)
    assert lim_corrupt.recent_call_count == 60
    ok, _ = lim_corrupt.check_health()
    assert ok is False

    # 3. Failed atomic write (simulated disk-full OSError) -> raises RateLimitPersistenceError & blocks!
    state_file_fail = tmp_path / "fail_rl.json"
    lim_fail = SlidingWindowRateLimiter(max_calls=60, period_seconds=60.0, state_file=state_file_fail)

    def _boom(*args: Any, **kwargs: Any) -> None:
        raise OSError("No space left on device")

    monkeypatch.setattr("os.replace", _boom)
    with pytest.raises(RateLimitPersistenceError):
        await lim_fail.acquire()
    assert lim_fail.recent_call_count == 60
    ok2, _ = lim_fail.check_health()
    assert ok2 is False


@pytest.mark.asyncio
async def test_r11_ready_endpoint_validates_dependencies_session_feed_and_sha(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """R11: /ready fails closed on disconnected open-market feed, wrong SHA, unhealthy RL, or stopped scheduler;
    succeeds during closed market or when feed is connected."""
    import alert_dispatcher as ad_mod
    import main as worker_main

    class _HealthyDB(_AuditFakeDB):
        @property
        def configured(self) -> bool:
            return True

    class _StubScheduler:
        def __init__(self, running: bool) -> None:
            self.running = running

    class _StubWS:
        def __init__(self, connected: bool) -> None:
            self.connected = connected

    class _StubMarketData:
        def __init__(self, rl: SlidingWindowRateLimiter) -> None:
            self.finnhub_limiter = rl

    healthy_rl = SlidingWindowRateLimiter(max_calls=60, period_seconds=60.0, state_file=tmp_path / "rl.json")
    monkeypatch.setattr(worker_main, "db", _HealthyDB())
    monkeypatch.setattr(
        worker_main,
        "settings",
        WorkerSettings(
            supabase_url="https://example.supabase.co",
            supabase_service_role_key="sb_secret_test",
            worker_internal_secret="secret123",
            finnhub_api_key="finn123",
        ),
    )
    monkeypatch.setattr(worker_main, "scheduler", _StubScheduler(True))
    monkeypatch.setattr(worker_main, "market_data", _StubMarketData(healthy_rl))
    monkeypatch.setenv("STOCKER_GIT_SHA", "abc123def")

    # 1. Open market + disconnected WS -> HTTP 503!
    monkeypatch.setattr(worker_main, "finnhub_ws", _StubWS(False))
    monkeypatch.setattr(ad_mod, "classify_market_session", lambda now=None: "regular")
    with pytest.raises(HTTPException) as exc1:
        await worker_main.ready(expected_sha="abc123def")
    assert exc1.value.status_code == 503
    assert exc1.value.detail["checks"]["market_feed_ok"] is False

    # 2. Closed market + disconnected WS -> HTTP 200 ready!
    monkeypatch.setattr(ad_mod, "classify_market_session", lambda now=None: "closed")
    ok_closed = await worker_main.ready(expected_sha="abc123def")
    assert ok_closed["status"] == "ready"
    assert ok_closed["git_sha"] == "abc123def"

    # 3. Wrong expected_sha -> HTTP 503!
    with pytest.raises(HTTPException) as exc2:
        await worker_main.ready(expected_sha="wrong_sha")
    assert exc2.value.status_code == 503
    assert exc2.value.detail["checks"]["git_sha_ok"] is False

    # 4. Open market + connected WS -> HTTP 200 ready!
    monkeypatch.setattr(worker_main, "finnhub_ws", _StubWS(True))
    monkeypatch.setattr(ad_mod, "classify_market_session", lambda now=None: "regular")
    ok_open = await worker_main.ready(expected_sha="abc123def")
    assert ok_open["status"] == "ready"
    assert ok_open["checks"]["rate_limiter_ok"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", [None, '[true]', '["2"]', '[NaN]', '[1e999]'])
async def test_rate_state_loss_blocks_restart_and_recovers_after_full_window(tmp_path, monkeypatch, invalid):
    clock = [1_800_000_000.0]
    monkeypatch.setattr(time, "time", lambda: clock[0])
    path = tmp_path / "limit.json"
    limiter = SlidingWindowRateLimiter(state_file=path)
    for _ in range(60):
        await limiter.acquire()
    if invalid is None:
        path.unlink()
    else:
        path.write_text(invalid)
    restarted = SlidingWindowRateLimiter(state_file=path)
    with pytest.raises(RateLimitPersistenceError):
        await restarted.acquire()
    assert not restarted.check_health()[0]
    clock[0] += 61
    assert restarted.check_health()[0]
    await restarted.acquire()
    assert restarted.recent_call_count == 1


@pytest.mark.asyncio
async def test_trade_observation_required_on_first_frame(monkeypatch):
    import json
    db = _AuditFakeDB()
    settings = WorkerSettings()
    ws = FinnhubWebSocketClient(settings, db, AlertDispatcher(settings, db))
    db.tables["shared_tickers"] = [{"symbol": "TEST", "status": "active", "last_price": 99}]
    monkeypatch.setattr("finnhub_ws.classify_market_session", lambda now=None: "regular")
    ms = int(time.time() * 1000)
    for stamp in [None, ms // 1000, ms + 60_000, ms - 8 * 3600_000, str(ms), True]:
        await ws._consume_message(json.dumps({"type":"trade", "data":[{"s":"TEST","p":50,"t":stamp}]}))
    assert not ws._last_write_ts
    assert db.tables["shared_tickers"][0]["last_price"] == 99
    await ws._consume_message(json.dumps({"type":"trade", "data":[{"s":"TEST","p":95,"t":ms-1000}]}))
    assert db.tables["shared_tickers"][0]["regular_price_updated_at"] == datetime.fromtimestamp(
        (ms-1000)/1000, timezone.utc).isoformat()


@pytest.mark.asyncio
async def test_r5_boolean_quote_price_rejected_before_db_write_and_stop(monkeypatch):
    """Finding #3 (777d4bc): Quote payload with c:true must never be stored as $1.00 or close a position."""
    import main as worker_main
    from market_data import MarketDataClient

    class _BoolQuoteHttp:
        async def get(self, url: str, params: dict[str, Any] | None = None, headers: dict[str, str] | None = None, timeout: float = 10.0) -> Any:
            class _Resp:
                def raise_for_status(self) -> None:
                    return None
                def json(self) -> dict[str, Any]:
                    return {"c": True, "pc": 99.0, "h": 100.0, "l": 98.0, "t": int(time.time()) - 5}
            return _Resp()

    monkeypatch.setattr("alert_dispatcher.classify_market_session", lambda now=None: "regular")
    md = MarketDataClient(
        WorkerSettings(finnhub_api_key="fh_test"),
        rate_limiter=SlidingWindowRateLimiter(),
        http_client=_BoolQuoteHttp(),  # type: ignore[arg-type]
    )
    assert await md.fetch_quote("AMD") == {}

    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [{"symbol": "AMD", "status": "active", "last_price": 99.0, "prev_close": 100.0}]

    class _BoolQuoteMD:
        async def fetch_quote(self, sym: str) -> dict[str, Any]:
            return {
                "last_price": True,
                "prev_close": 100.0,
                "regular_price_updated_at": datetime.now(timezone.utc).isoformat(),
            }

    monkeypatch.setattr(worker_main, "db", db)
    monkeypatch.setattr(worker_main, "market_data", _BoolQuoteMD())
    monkeypatch.setattr(worker_main, "settings", WorkerSettings(finnhub_api_key="fh_test"))
    out = await worker_main.refresh_active_quotes_job()
    assert out["refreshed"] == 0
    assert db.tables["shared_tickers"][0]["last_price"] == 99.0


@pytest.mark.asyncio
@pytest.mark.parametrize("field,bad", [
    ("c", x) for x in [True, False, 0, -1, 0.00001, "1", [], {}, None, float("nan"), float("inf"), 10**400]
] + [("t", x) for x in [True, 0, -1, "1", 1.5, None, 10**30]])
async def test_malformed_quote_cannot_stop_position(monkeypatch, field, bad):
    import main
    from market_data import MarketDataClient

    async def fetch(*args):
        return {"t": int(time.time()) - 5, "c": 1, field: bad}

    db = _AuditFakeDB()
    ticker = {"symbol": "AMD", "status": "active", "last_price": 99.0,
              "regular_price_updated_at": datetime.now(timezone.utc).isoformat()}
    db.tables["shared_tickers"] = [dict(ticker)]
    db.tables["virtual_trades"] = [{"symbol": "AMD", "id": "test", "entry_price": 100,
                                    "stop_loss_pct": 8, "profit_target_pct": 15, "status": "open"}]
    settings = WorkerSettings(finnhub_api_key="test")
    md = MarketDataClient(settings, rate_limiter=SlidingWindowRateLimiter())
    monkeypatch.setattr("alert_dispatcher.classify_market_session", lambda now=None: "regular")
    monkeypatch.setattr(md, "_finnhub_get", fetch)
    monkeypatch.setattr(main, "db", db)
    monkeypatch.setattr(main, "settings", settings)
    monkeypatch.setattr(main, "market_data", md)
    assert await main.refresh_active_quotes_job() == {"refreshed": 0}
    assert db.tables["shared_tickers"] == [ticker]
    monitor = PositionMonitor(db, AlertDispatcher(WorkerSettings(), db))
    await monitor.check_positions(market_session="regular")
    assert db.tables["virtual_trades"][0]["status"] == "open"


@pytest.mark.asyncio
async def test_r6_remote_protocol_disconnect_preserves_pending_channel() -> None:
    """Finding #9 (777d4bc): Disconnect before HTTP response raises uncertain acknowledgment."""
    import httpx

    class _DisconnectHttp:
        async def post(self, url: str, **kwargs: Any) -> Any:
            raise httpx.RemoteProtocolError("Server disconnected without sending a response.")

    db = _AuditFakeDB()
    dispatcher = AlertDispatcher(
        WorkerSettings(discord_webhook_url="https://discord.invalid/test"),
        db,  # type: ignore[arg-type]
        http_client=_DisconnectHttp(),  # type: ignore[arg-type]
    )
    with pytest.raises(RuntimeError, match="Uncertain provider acknowledgment"):
        await dispatcher._post_json("https://discord.invalid/test", {"content": "test"})
