"""Regression test suite verifying EVERY worker & math finding from the Codex pre-launch audit."""

from __future__ import annotations

import sys
from datetime import date, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from ai_cache import GeminiFlashLiteClient  # noqa: E402
from alert_dispatcher import AlertDispatcher, classify_market_session  # noqa: E402
from config import WorkerSettings  # noqa: E402
from discovery_engine import DiscoveryEngine  # noqa: E402
from finnhub_ws import FinnhubWebSocketClient  # noqa: E402
from position_monitor import PositionMonitor  # noqa: E402
from redaction import redact_exc, redact_text  # noqa: E402
from scoring_engine import compute_tax_timer  # noqa: E402

ET = ZoneInfo("America/New_York")


class _AuditFakeDB:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {
            "alert_outbox": [],
            "validation_log": [],
            "shared_tickers": [],
            "portfolio_lots": [],
            "virtual_trades": [],
            "profiles": [
                {"id": "owner-uuid", "role": "owner"},
                {"id": "friend-uuid", "role": "friend"},
            ],
            "web_push_subscriptions": [
                {"user_id": "owner-uuid", "endpoint": "https://push/owner", "p256dh": "k1", "auth": "a1"},
                {"user_id": "friend-uuid", "endpoint": "https://push/friend", "p256dh": "k2", "auth": "a2"},
            ],
            "market_radar_events": [],
            "ipo_calendar_cache": [],
            "seasonal_top50_picks": [],
        }

    async def select(self, table: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        rows = list(self.tables.get(table, []))
        if params:
            for k, v in params.items():
                if k in ("select", "order", "limit"):
                    continue
                if isinstance(v, str) and v.startswith("eq."):
                    rows = [r for r in rows if str(r.get(k)) == v[3:]]
            if "limit" in params:
                try:
                    rows = rows[: int(params["limit"])]
                except ValueError:
                    pass
        return rows

    async def insert(
        self,
        table: str,
        payload: dict[str, Any] | list[dict[str, Any]],
        upsert: bool = False,
        on_conflict: str | None = None,
    ) -> list[dict[str, Any]]:
        items = payload if isinstance(payload, list) else [payload]
        bucket = self.tables.setdefault(table, [])
        for item in items:
            if upsert and on_conflict and on_conflict in item:
                bucket[:] = [r for r in bucket if r.get(on_conflict) != item[on_conflict]]
            bucket.append(dict(item))
        return items

    async def update(self, table: str, match: dict[str, str], payload: dict[str, Any]) -> list[dict[str, Any]]:
        rows = self.tables.get(table, [])
        updated = []
        for r in rows:
            matched = True
            for k, v in match.items():
                if isinstance(v, str) and v.startswith("eq.") and str(r.get(k)) != v[3:]:
                    matched = False
                    break
            if matched:
                r.update(payload)
                updated.append(r)
        return updated

    async def delete(self, table: str, match: dict[str, str]) -> list[dict[str, Any]]:
        rows = self.tables.get(table, [])
        kept = []
        removed = []
        for r in rows:
            matched = True
            for k, v in match.items():
                if isinstance(v, str) and v.startswith("eq.") and str(r.get(k)) != v[3:]:
                    matched = False
                    break
            if matched:
                removed.append(r)
            else:
                kept.append(r)
        self.tables[table] = kept
        return removed


def test_h2_redaction_scrubs_finnhub_token_and_discord_webhook() -> None:
    raw = (
        "HTTP 429 for https://finnhub.io/api/v1/quote?symbol=NVDA&token=SECRET_FINNHUB_123 "
        "and https://discord.com/api/webhooks/123456789/SECRET_WEBHOOK_TOKEN_XYZ "
        "Bearer SUPER_SECRET_JWT re_live_secretkey999"
    )
    cleaned = redact_text(raw)
    assert "SECRET_FINNHUB_123" not in cleaned
    assert "SECRET_WEBHOOK_TOKEN_XYZ" not in cleaned
    assert "SUPER_SECRET_JWT" not in cleaned
    assert "re_live_secretkey999" not in cleaned
    exc_cleaned = redact_exc(RuntimeError(raw))
    assert "SECRET_FINNHUB_123" not in exc_cleaned
    assert "SECRET_WEBHOOK_TOKEN_XYZ" not in exc_cleaned


def test_m7_nyse_holidays_and_early_closes() -> None:
    # Jan 1, 2027 10:00 AM ET is New Year's Day holiday -> MUST be closed
    assert classify_market_session(datetime(2027, 1, 1, 10, 0, tzinfo=ET)) == "closed"
    # Black Friday Nov 26, 2027 closes at 1:00 PM ET -> 1:30 PM ET is after_hours
    assert classify_market_session(datetime(2027, 11, 26, 13, 30, tzinfo=ET)) == "after_hours"
    # Normal Tuesday 10:00 AM ET -> regular
    assert classify_market_session(datetime(2027, 1, 5, 10, 0, tzinfo=ET)) == "regular"


def test_m1_leap_year_irs_tax_timer() -> None:
    # Bought Mar 1, 2027 -> Mar 1, 2028 is 366 days (2028 is leap year) -> STILL short-term per IRS Pub 550!
    on_anniversary = compute_tax_timer(date(2027, 3, 1), as_of=date(2028, 3, 1))
    assert on_anniversary["days_held"] == 366
    assert on_anniversary["is_long_term"] is False
    assert on_anniversary["days_remaining"] == 1

    day_after = compute_tax_timer(date(2027, 3, 1), as_of=date(2028, 3, 2))
    assert day_after["is_long_term"] is True
    assert day_after["days_remaining"] == 0


@pytest.mark.asyncio
async def test_h9_durable_outbox_survives_300_events_and_retries_429() -> None:
    class _FlakyHttp:
        def __init__(self) -> None:
            self.fail_next = True
            self.posts = 0

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            self.posts += 1
            if self.fail_next:
                raise RuntimeError("HTTP 429 Too Many Requests")

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    db = _AuditFakeDB()
    http = _FlakyHttp()
    settings = WorkerSettings(discord_webhook_url="https://discord.com/api/webhooks/111/secret_token")
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]

    # 1. First attempt fails (429) -> must NOT claim dispatched or permanently suppress!
    r1 = await dispatcher.dispatch_alert(
        dedupe_key="dip:TXN:2027-W01",
        symbol="TXN",
        event_type="dip_sniper_opportunity",
        trigger_source="test",
        market_session="regular",
        title="Dip TXN",
        body="Body",
        details={},
    )
    assert r1["dispatched"] is False
    assert r1["delivery_failed"] is True
    assert len(db.tables["validation_log"]) == 0

    # 2. Retry once Discord recovers -> MUST deliver cleanly!
    http.fail_next = False
    r2 = await dispatcher.dispatch_alert(
        dedupe_key="dip:TXN:2027-W01",
        symbol="TXN",
        event_type="dip_sniper_opportunity",
        trigger_source="test",
        market_session="regular",
        title="Dip TXN",
        body="Body",
        details={},
    )
    assert r2["dispatched"] is True
    assert len(db.tables["validation_log"]) == 1

    # 3. Push 300 newer validation_log entries & simulate restart -> alert_outbox STILL deduplicates!
    for i in range(300):
        db.tables["validation_log"].insert(0, {"details": {"dedupe_key": f"other:{i}"}})
    restarted = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    r3 = await restarted.dispatch_alert(
        dedupe_key="dip:TXN:2027-W01",
        symbol="TXN",
        event_type="dip_sniper_opportunity",
        trigger_source="test",
        market_session="regular",
        title="Dip TXN",
        body="Body",
        details={},
    )
    assert r3["deduplicated"] is True
    assert http.posts == 2


@pytest.mark.asyncio
async def test_h11_and_h6_monitor_checks_partial_skips_archived_and_reserve() -> None:
    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [
        {"symbol": "ARCH", "status": "archived", "regular_price_updated_at": datetime.now(ZoneInfo("UTC")).isoformat(), "last_price": 50.0},
        {"symbol": "PART", "status": "active", "regular_price_updated_at": datetime.now(ZoneInfo("UTC")).isoformat(), "last_price": 80.0},
        {"symbol": "SGOV", "status": "active", "regular_price_updated_at": datetime.now(ZoneInfo("UTC")).isoformat(), "last_price": 100.0},
    ]
    db.tables["portfolio_lots"] = [
        {"id": "l-arch", "symbol": "ARCH", "sleeve": "satellite", "entry_price": 100.0, "stop_loss_pct": 15.0, "profit_target_pct": 25.0, "status": "open"},
        {"id": "l-part", "symbol": "PART", "sleeve": "satellite", "entry_price": 100.0, "stop_loss_pct": 15.0, "profit_target_pct": 25.0, "status": "partial"},
        {"id": "l-res", "symbol": "SGOV", "sleeve": "reserve", "entry_price": 100.0, "stop_loss_pct": 0.1, "profit_target_pct": 0.1, "status": "open"},
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="regular")
    assert len(res["portfolio_lot_alerts"]) == 1
    assert db.tables["validation_log"][0]["symbol"] == "PART"
    assert db.tables["validation_log"][0]["details"]["owner_only"] is True


@pytest.mark.asyncio
async def test_h12_and_m3_radar_sanitizes_malformed_enforces_daily_quota_and_ipo_dates() -> None:
    class _HostileMarketData:
        async def fetch_market_movers(self) -> dict[str, Any]:
            return {
                "gainers": [
                    {"symbol": "BAD", "name": "Bad Price", "price": "N/A", "changesPercentage": 50.0},
                    {"symbol": "EDGE", "name": "Just Under", "price": 9.99999, "changesPercentage": 19.996},
                    {"symbol": "M1", "name": "Mover 1", "price": 20.0, "changesPercentage": 25.0},
                    {"symbol": "M2", "name": "Mover 2", "price": 21.0, "changesPercentage": 26.0},
                    {"symbol": "M3", "name": "Mover 3", "price": 22.0, "changesPercentage": 27.0},
                    {"symbol": "M4", "name": "Mover 4", "price": 23.0, "changesPercentage": 28.0},
                ],
                "losers": [None],
                "actives": [],
            }

        async def fetch_general_market_news(self, limit: int = 40) -> list[Any]:
            return []

        async def fetch_ipo_calendar(self, days_back: int = 14, days_ahead: int = 60) -> list[Any]:
            return [
                None,
                {"symbol": "WDRN", "name": "Withdrawn Co", "date": "2027-01-16", "price": "25-30", "status": "withdrawn"},
                {"symbol": "IPO1", "name": "Real IPO 1", "date": "2027-01-16", "price": "20-24", "status": "expected"},
            ]

        async def fetch_fast_eod_closes(self, symbol: str) -> list[dict[str, Any]]:
            # 40 duplicate copies of the SAME date -> MUST be rejected by distinct-date check!
            return [{"date": "2026-12-20", "close": 50.0}] * 40

        async def fetch_historical_earnings(self, symbol: str, limit: int = 6) -> list[dict[str, Any]]:
            return []

        async def fetch_next_earnings_date(self, symbol: str) -> str | None:
            return None

    db = _AuditFakeDB()
    settings = WorkerSettings()
    dispatcher = AlertDispatcher(settings, db)  # type: ignore[arg-type]
    engine = DiscoveryEngine(db, _HostileMarketData(), GeminiFlashLiteClient(settings), alerts=dispatcher)  # type: ignore[arg-type]

    # Run 1: BAD/None ignored, EDGE ($9.99999/19.996%) rejected, WDRN ignored, capped at 3 movers + 1 IPO
    r1 = await engine.refresh_market_radar(today=date(2027, 1, 15))
    assert r1["wildcard_alerts"] == 3
    assert r1["ipo_alerts"] == 1
    alerted = [r["symbol"] for r in db.tables["validation_log"]]
    assert "EDGE" not in alerted
    assert "WDRN" not in alerted
    assert "M4" not in alerted

    # Run 2 (30 mins later same day): M4 must STILL be blocked by persistent daily quota (already at 3/3!)
    r2 = await engine.refresh_market_radar(today=date(2027, 1, 15))
    assert r2["wildcard_alerts"] == 0

    # M3: Auto-IPO graduation rejects future-dated IPOs AND 40 duplicate-date bars
    db.tables["ipo_calendar_cache"] = [
        {"id": "fut", "symbol": "FUTR", "company_name": "Future Co", "ipo_date": "2099-01-01", "status": "expected"},
        {"id": "dup", "symbol": "DUPE", "company_name": "Dupe Bars Co", "ipo_date": "2026-01-01", "status": "priced"},
    ]
    top_res = await engine.refresh_top50_screener(max_symbols=0)
    assert top_res["graduated_scored"] == 0


@pytest.mark.asyncio
async def test_m11_ws_consume_message_ignores_malformed_frames() -> None:
    db = _AuditFakeDB()
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    ws = FinnhubWebSocketClient(WorkerSettings(), db, dispatcher)  # type: ignore[arg-type]
    await ws._consume_message("not-json")
    await ws._consume_message('{"type": "trade", "data": "bad"}')
    await ws._consume_message(
        '{"type": "trade", "data": [null, {"s": "NVDA", "p": "NaN"}, {"s": "NVDA", "p": -5}, '
        '{"s": "NVDA", "p": true}, {"s": "NVDA", "p": false}, {"s": "NVDA", "p": 1e500}]}'
    )
    assert db.tables["validation_log"] == []
    assert ws._last_write_ts == {}


def test_h2_global_log_filter_and_versioned_discord_and_token_redaction() -> None:
    import logging
    from redaction import RedactingLogFilter

    raw = (
        "Failed https://discord.com/api/v10/webhooks/999888/SECRET_V10_HOOK "
        "Authorization: Token TIINGO_SECRET_987654321 "
        "sb_secret_LIVE_KEY_ABCDEF AIzaSySecretGeminiKey123456"
    )
    cleaned = redact_text(raw)
    assert "SECRET_V10_HOOK" not in cleaned
    assert "TIINGO_SECRET_987654321" not in cleaned
    assert "LIVE_KEY_ABCDEF" not in cleaned
    assert "AIzaSySecretGeminiKey123456" not in cleaned

    rec = logging.LogRecord("test", logging.WARNING, "f.py", 1, "HTTP fail: %s", (raw,), None)
    flt = RedactingLogFilter()
    assert flt.filter(rec) is True
    assert "SECRET_V10_HOOK" not in rec.getMessage()
    assert "TIINGO_SECRET_987654321" not in rec.getMessage()


def test_m1_feb29_leap_year_parity_with_postgres() -> None:
    # Bought Feb 29, 2028 -> 1-year anniversary is Feb 28, 2029 -> Mar 1, 2029 is long-term!
    feb28 = compute_tax_timer(date(2028, 2, 29), as_of=date(2029, 2, 28))
    assert feb28["is_long_term"] is False
    assert feb28["days_remaining"] == 1
    assert feb28["eligible_date"] == "2029-03-01"

    mar1 = compute_tax_timer(date(2028, 2, 29), as_of=date(2029, 3, 1))
    assert mar1["is_long_term"] is True
    assert mar1["days_remaining"] == 0


@pytest.mark.asyncio
async def test_h9_concurrent_dispatch_and_partial_channel_retry_without_duplicate() -> None:
    import asyncio

    class _PartialFlakyHttp:
        def __init__(self) -> None:
            self.discord_calls = 0
            self.resend_calls = 0
            self.fail_discord = True

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            await asyncio.sleep(0.01)
            if "discord" in url:
                self.discord_calls += 1
                if self.fail_discord:
                    raise RuntimeError("HTTP 503 Discord down")
            elif "resend" in url:
                self.resend_calls += 1

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    db = _AuditFakeDB()
    http = _PartialFlakyHttp()
    settings = WorkerSettings(
        discord_webhook_url="https://discord.com/api/webhooks/111/secret_token",
        resend_api_key="re_secret_123456789",
        alert_email_to="owner@example.com",
    )
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]

    # 1. Two concurrent sends with Discord down, Email up: serialized by per-key lock,
    #    Email sends ONCE (not twice!), overall marked failed so Discord can retry later.
    r1a, r1b = await asyncio.gather(
        dispatcher.dispatch_alert(
            dedupe_key="conc:NVDA:1",
            symbol="NVDA",
            event_type="urgent_risk_news",
            trigger_source="test",
            market_session="regular",
            title="Test",
            body="Body",
            details={},
        ),
        dispatcher.dispatch_alert(
            dedupe_key="conc:NVDA:1",
            symbol="NVDA",
            event_type="urgent_risk_news",
            trigger_source="test",
            market_session="regular",
            title="Test",
            body="Body",
            details={},
        ),
    )
    assert r1a["delivery_failed"] is True
    assert r1b["delivery_failed"] is True
    assert http.resend_calls == 1  # Email succeeded once and was NOT duplicated!

    # 2. Discord recovers -> retry sends ONLY Discord (Email stays at 1!), marks sent!
    http.fail_discord = False
    r2 = await dispatcher.dispatch_alert(
        dedupe_key="conc:NVDA:1",
        symbol="NVDA",
        event_type="urgent_risk_news",
        trigger_source="test",
        market_session="regular",
        title="Test",
        body="Body",
        details={},
    )
    assert r2["dispatched"] is True
    assert http.resend_calls == 1
    assert len(db.tables["validation_log"]) == 1


@pytest.mark.asyncio
async def test_n5_count_sent_today_strict_projection_and_et_timezone() -> None:
    class _StrictProjectionDB(_AuditFakeDB):
        async def select(self, table: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
            rows = await super().select(table, params)
            if params and params.get("select") and params["select"] != "*":
                cols = {c.strip() for c in str(params["select"]).split(",")}
                return [{k: r.get(k) for k in cols} for r in rows]
            return rows

    db = _StrictProjectionDB()
    db.tables["alert_outbox"] = [
        {"dedupe_key": "w1", "event_type": "wildcard_mover", "trading_date_et": "2027-01-15", "status": "sent"},
        {"dedupe_key": "w2", "event_type": "wildcard_mover", "trading_date_et": "2027-01-15", "status": "sent"},
        {"dedupe_key": "w3", "event_type": "wildcard_mover", "trading_date_et": "2027-01-15", "status": "failed"},
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    # Strict PostgREST projection must return 2 (not 0!)
    assert await dispatcher.count_sent_today("wildcard_mover", "2027-01-15") == 2

    # Fallback validation_log converts late-evening ET timestamp (next day in UTC!) to ET date
    db.tables["alert_outbox"] = []
    db.tables["validation_log"] = [
        {"event_type": "wildcard_mover", "event_time": "2027-01-16T02:30:00+00:00"},  # 9:30 PM ET on Jan 15!
    ]
    assert await dispatcher.count_sent_today("wildcard_mover", "2027-01-15") == 1
    assert await dispatcher.count_sent_today("wildcard_mover", "2027-01-16") == 0


@pytest.mark.asyncio
async def test_n6_news_watcher_retries_failed_urgent_alert_without_re_calling_gemini() -> None:
    from news_watcher import NewsWatcher

    class _FlakyHttp:
        def __init__(self) -> None:
            self.fail = True

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            if self.fail:
                raise RuntimeError("Discord 429")

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    class _CountingAI:
        def __init__(self) -> None:
            self.calls = 0

        async def triage_news_headline(self, symbol: str, headline: str, summary: str = "") -> dict[str, Any]:
            self.calls += 1
            return {
                "category": "urgent_risk",
                "severity_score": 9,
                "ai_summary": "Major SEC fraud probe announced.",
            }

    db = _AuditFakeDB()
    db.tables["news_events"] = []
    http = _FlakyHttp()
    ai = _CountingAI()
    settings = WorkerSettings(discord_webhook_url="https://discord.com/api/webhooks/1/secret")
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    watcher = NewsWatcher(db, None, ai, dispatcher)  # type: ignore[arg-type]

    item = {"id": "news-999", "headline": "SEC fraud probe", "summary": "Details", "datetime": 1800000000}
    res1 = await watcher.process_news_item("NVDA", item, market_session="regular")
    assert res1["alert"]["delivery_failed"] is True
    assert db.tables["news_events"][0]["alert_sent"] is False
    assert ai.calls == 1

    # Next 5-min poll with Discord back up: retries alert & sets alert_sent=True with ZERO extra Gemini call!
    http.fail = False
    res2 = await watcher.process_news_item("NVDA", item, market_session="regular")
    assert res2["retried_alert"] is True
    assert res2["alert"]["dispatched"] is True
    assert db.tables["news_events"][0]["alert_sent"] is True
    assert ai.calls == 1


@pytest.mark.asyncio
async def test_c2_and_h6_archived_top50_price_excluded_and_legacy_sgov_skipped() -> None:
    db = _AuditFakeDB()
    # ARCH is archived in shared_tickers, STILL present in seasonal_top50_picks -> MUST be excluded!
    db.tables["seasonal_top50_picks"] = [
        {"symbol": "ARCH", "last_price": 50.0},
        {"symbol": "SGOV", "last_price": 80.0},
    ]
    db.tables["shared_tickers"] = [
        {"symbol": "ARCH", "status": "archived", "last_price": 50.0},
        {"symbol": "SGOV", "status": "active", "last_price": 80.0},
    ]
    db.tables["portfolio_lots"] = [
        {"id": "l1", "symbol": "ARCH", "sleeve": "satellite", "entry_price": 100.0, "stop_loss_pct": 15.0, "status": "partial"},
        # Legacy SGOV lot mistakenly labeled satellite -> MUST STILL be skipped by RESERVE_SYMBOLS!
        {"id": "l2", "symbol": "SGOV", "sleeve": "satellite", "entry_price": 100.0, "stop_loss_pct": 5.0, "status": "open"},
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="regular")
    assert res["portfolio_lot_alerts"] == []
    assert db.tables["validation_log"] == []


def test_m4_short_history_returns_null_not_fabricated_5y_or_90d() -> None:
    from playbooks_engine import score_seasonal_candidate

    bars = [{"date": f"2026-10-{d:02d}", "close": 50.0 + d * 0.2} for d in range(1, 25)] + [
        {"date": f"2026-11-{d:02d}", "close": 55.0 + d * 0.2} for d in range(1, 22)
    ]
    scored = score_seasonal_candidate("NEWI", "New IPO Inc", "Recent IPO", bars)
    assert scored["return_1y_pct"] is None
    assert scored["return_5y_pct"] is None
    assert scored["expected_90d_return_pct"] is None
    assert scored["stress_worst_90d_pct"] is None
    assert scored["stress_win_rate_90d"] is None
    assert scored["factor_scores"]["samples_90d"] == 0


@pytest.mark.asyncio
async def test_m3_future_bars_rejected_and_m5_stale_top50_pruned() -> None:
    class _StaleTop50MarketData:
        async def fetch_fast_eod_closes(self, symbol: str) -> list[dict[str, Any]]:
            if symbol == "FUTBAR":
                # 45 distinct dates, but all in year 2099 -> MUST be rejected!
                return [{"date": f"2099-01-{(i % 28) + 1:02d}", "close": 30.0} for i in range(45)]
            # Valid 45 past dates for MSFT
            return [
                {"date": date.fromordinal(date(2026, 1, 1).toordinal() + i).isoformat(), "close": 400.0 + i}
                for i in range(45)
            ]

        async def fetch_historical_earnings(self, symbol: str, limit: int = 6) -> list[dict[str, Any]]:
            return []

        async def fetch_next_earnings_date(self, symbol: str) -> str | None:
            return None

    db = _AuditFakeDB()
    db.tables["seasonal_top50_picks"] = [{"symbol": "STALE_OLD", "rank": 50, "last_price": 10.0}]
    db.tables["ipo_calendar_cache"] = [
        {"id": "fb", "symbol": "FUTBAR", "company_name": "Future Bar Co", "ipo_date": "2026-01-01", "status": "priced"}
    ]
    engine = DiscoveryEngine(db, _StaleTop50MarketData(), GeminiFlashLiteClient(WorkerSettings()))  # type: ignore[arg-type]
    res = await engine.refresh_top50_screener(max_symbols=1)
    assert res["graduated_scored"] == 0
    assert res["pruned_stale"] == 1
    syms = [r["symbol"] for r in db.tables["seasonal_top50_picks"]]
    assert "STALE_OLD" not in syms
    assert "MSFT" in syms


@pytest.mark.asyncio
async def test_e13_zero_dollar_quote_never_triggers_stop_or_sandbox_closure() -> None:
    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [{"symbol": "NVDA", "status": "active", "last_price": 0.0}]
    db.tables["portfolio_lots"] = [
        {"id": "l1", "symbol": "NVDA", "sleeve": "satellite", "shares": 2, "entry_price": 100.0, "stop_loss_pct": 15.0, "status": "open"}
    ]
    db.tables["virtual_trades"] = [
        {"id": "vt1", "symbol": "NVDA", "entry_price": 100.0, "profit_target_pct": 15.0, "stop_loss_pct": 8.0, "status": "open"}
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(price_overrides={"NVDA": 0.0}, market_session="regular")
    assert res["portfolio_lot_alerts"] == []
    assert res["sandbox_alerts"] == []
    assert db.tables["virtual_trades"][0]["status"] == "open"


@pytest.mark.asyncio
async def test_e14_out_of_order_ws_trades_never_overwrite_newer_price(monkeypatch) -> None:
    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [{"symbol": "NVDA", "status": "active", "last_price": 100.0}]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    ws = FinnhubWebSocketClient(WorkerSettings(), db, dispatcher, write_throttle_seconds=0.0)  # type: ignore[arg-type]

    import json
    import time
    monkeypatch.setattr("finnhub_ws.classify_market_session", lambda now=None: "regular")
    newest = int(time.time() * 1000) - 10
    for timestamp, price in [(newest, 100), (newest - 1000, 80)]:
        await ws._consume_message(json.dumps({"type": "trade", "data": [{"s": "NVDA", "p": price, "t": timestamp}]}))
    assert ws._last_trade_ts_ms["NVDA"] == newest
    assert db.tables["shared_tickers"][0]["last_price"] == 100.0


@pytest.mark.asyncio
async def test_e15_stale_extended_hours_quote_never_triggers_alert() -> None:
    from datetime import timedelta, timezone

    db = _AuditFakeDB()
    stale_ts = (datetime.now(timezone.utc) - timedelta(hours=8)).isoformat()
    db.tables["shared_tickers"] = [
        {"symbol": "NVDA", "status": "active", "last_price": 100.0, "extended_price": 70.0, "updated_at": stale_ts}
    ]
    db.tables["portfolio_lots"] = [
        {"id": "l1", "symbol": "NVDA", "sleeve": "satellite", "shares": 2, "entry_price": 100.0, "stop_loss_pct": 15.0, "status": "open"}
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="after_hours")
    assert res["portfolio_lot_alerts"] == []
    assert db.tables["validation_log"] == []


@pytest.mark.asyncio
async def test_e16_24_monthly_lots_consolidate_into_one_notification() -> None:
    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [{"symbol": "NVDA", "status": "active", "regular_price_updated_at": datetime.now(ZoneInfo("UTC")).isoformat(), "last_price": 80.0}]
    db.tables["portfolio_lots"] = [
        {
            "id": f"lot-{i}",
            "symbol": "NVDA",
            "sleeve": "satellite",
            "shares": 1.0,
            "entry_price": 100.0,
            "stop_loss_pct": 15.0,
            "status": "open",
        }
        for i in range(24)
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="regular")
    assert len(res["portfolio_lot_alerts"]) == 1
    assert len(db.tables["validation_log"]) == 1
    details = db.tables["validation_log"][0]["details"]
    assert details["affected_lot_count"] == 24
    assert len(details["affected_lot_ids"]) == 24


@pytest.mark.asyncio
async def test_e17_restart_safe_reclaim_never_resends_succeeded_email() -> None:
    class _ReclaimMockDB(_AuditFakeDB):
        @property
        def configured(self) -> bool:
            return True

        async def rpc(self, fn_name: str, payload: dict[str, Any] | None = None) -> Any:
            assert fn_name == "claim_alert_outbox"
            key = (payload or {})["p_dedupe_key"]
            existing = next((r for r in self.tables["alert_outbox"] if r["dedupe_key"] == key), None)
            if existing is None:
                existing = {"dedupe_key": key, "channels_delivered": {}, "attempts": 0}
                self.tables["alert_outbox"].append(existing)
            existing.update(status="claimed", attempts=existing["attempts"] + 1)
            return {
                "claimed": True,
                "reason": "reclaimed_retry", "attempts": existing["attempts"],
                "channels_delivered": dict(existing.get("channels_delivered") or {}),
            }

    class _Http:
        def __init__(self) -> None:
            self.fail_discord = True
            self.discord_calls = 0
            self.resend_calls = 0

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            if "discord" in url:
                self.discord_calls += 1
                if self.fail_discord:
                    raise RuntimeError("Discord down")
            elif "resend" in url:
                self.resend_calls += 1

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    db = _ReclaimMockDB()
    http = _Http()
    settings = WorkerSettings(
        discord_webhook_url="https://discord.com/api/webhooks/1/secret",
        resend_api_key="re_secret_123456789",
        alert_email_to="owner@example.com",
    )

    # Worker process #1: Discord fails, Email succeeds
    worker1 = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    r1 = await worker1.dispatch_alert(
        dedupe_key="restart:NVDA:1",
        symbol="NVDA",
        event_type="urgent_risk_news",
        trigger_source="test",
        market_session="regular",
        title="Risk",
        body="Body",
        details={},
    )
    assert r1["delivery_failed"] is True
    assert http.resend_calls == 1

    # Worker process #2 (brand new instance simulating restart): Discord recovers -> ONLY Discord sent, Email stays 1!
    http.fail_discord = False
    worker2 = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    r2 = await worker2.dispatch_alert(
        dedupe_key="restart:NVDA:1",
        symbol="NVDA",
        event_type="urgent_risk_news",
        trigger_source="test",
        market_session="regular",
        title="Risk",
        body="Body",
        details={},
    )
    assert r2["dispatched"] is True
    assert http.discord_calls == 2
    assert http.resend_calls == 1  # NEVER resent after restart!


@pytest.mark.asyncio
async def test_e19_4_996_pct_regular_drop_does_not_fire_5_pct_alert() -> None:
    db = _AuditFakeDB()
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    # -4.996% drop (95.004 / 100.0) rounds to -5.00% at 2dp, MUST NOT trigger -5.0% alert!
    r_under = await dispatcher.evaluate_price_drop(
        symbol="NVDA",
        current_price=95.004,
        prev_close=100.0,
        market_session="regular",
        event_date="2027-01-15",
    )
    assert r_under["dispatched"] is False
    assert r_under["reason"] == "above_threshold"

    # True -5.00% drop (95.00 / 100.0) MUST trigger!
    r_hit = await dispatcher.evaluate_price_drop(
        symbol="NVDA",
        current_price=95.0,
        prev_close=100.0,
        market_session="regular",
        event_date="2027-01-15",
    )
    assert r_hit["dispatched"] is True


@pytest.mark.asyncio
async def test_h1_mixed_portfolio_and_sandbox_earnings_never_leak_portfolio_to_friend() -> None:
    """H1: When a stock is in BOTH private portfolio_lots and shared virtual_trades,
    owner gets a private alert and friends get ONLY a public Swing Sandbox alert (never '2027 Portfolio')."""
    from news_watcher import NewsWatcher

    db = _AuditFakeDB()
    db.tables["profiles"] = [
        {"id": "owner-1", "role": "owner"},
        {"id": "friend-1", "role": "friend"},
    ]
    db.tables["web_push_subscriptions"] = [
        {"user_id": "owner-1", "endpoint": "https://push.test/owner", "p256dh": "k", "auth": "a"},
        {"user_id": "friend-1", "endpoint": "https://push.test/friend", "p256dh": "k", "auth": "a"},
    ]
    db.tables["shared_tickers"] = [
        {"symbol": "NVDA", "status": "active", "next_earnings_date": "2027-01-16"}
    ]
    db.tables["portfolio_lots"] = [
        {"id": "lot-1", "symbol": "NVDA", "status": "open", "shares": 5, "entry_price": 120.0}
    ]
    db.tables["virtual_trades"] = [
        {"id": "vt-1", "symbol": "NVDA", "status": "open", "entry_price": 120.0}
    ]

    delivered_pushes: list[tuple[str, str, str]] = []
    import json as _json
    import sys as _sys
    import types as _types

    fake_pywebpush = _types.ModuleType("pywebpush")

    def _fake_webpush(subscription_info: dict[str, Any], data: str, **kwargs: Any) -> None:
        payload = _json.loads(data)
        delivered_pushes.append((str(subscription_info["endpoint"]), payload["title"], payload["body"]))

    fake_pywebpush.webpush = _fake_webpush  # type: ignore[attr-defined]
    prev_mod = _sys.modules.get("pywebpush")
    _sys.modules["pywebpush"] = fake_pywebpush
    try:
        settings = WorkerSettings(vapid_private_key="fake_vapid_key")
        dispatcher = AlertDispatcher(settings, db)  # type: ignore[arg-type]
        watcher = NewsWatcher(db, None, GeminiFlashLiteClient(settings), dispatcher)  # type: ignore[arg-type]

        results = await watcher.check_upcoming_earnings_48h(today=date(2027, 1, 15))
    finally:
        if prev_mod is None:
            _sys.modules.pop("pywebpush", None)
        else:
            _sys.modules["pywebpush"] = prev_mod

    assert len(results) == 2  # Separate private + public alerts

    friend_pushes = [p for p in delivered_pushes if p[0] == "https://push.test/friend"]
    owner_pushes = [p for p in delivered_pushes if p[0] == "https://push.test/owner"]
    assert len(friend_pushes) == 1
    assert "2027 Portfolio" not in friend_pushes[0][2]
    assert "Swing Sandbox" in friend_pushes[0][2]
    assert any("2027 Portfolio" in p[2] for p in owner_pushes)


def test_h2_redaction_scrubs_custom_secret_headers() -> None:
    """H2: X-Worker-Secret, X-Finnhub-Token, and X-Api-Key headers must be redacted."""
    raw = (
        "X-Worker-Secret: super-secret-worker-123 "
        "X-Finnhub-Token: finn_live_9999 "
        "x-api-key=secret_key_xyz"
    )
    cleaned = redact_text(raw)
    assert "super-secret-worker-123" not in cleaned
    assert "finn_live_9999" not in cleaned
    assert "secret_key_xyz" not in cleaned


@pytest.mark.asyncio
async def test_h9_outbox_retry_replays_failed_sandbox_alert() -> None:
    """H9: Failed sandbox/position alerts stored in alert_outbox.payload are retried by retry_failed_outbox()."""

    class _FlakyHttp:
        def __init__(self) -> None:
            self.fail = True
            self.calls = 0

        async def post(self, url: str, json: dict[str, Any], headers: Any = None, timeout: float = 15.0) -> Any:
            self.calls += 1
            if self.fail:
                raise RuntimeError("Discord 503 outage")

            class _Ok:
                def raise_for_status(self) -> None:
                    return None

            return _Ok()

    db = _AuditFakeDB()
    http = _FlakyHttp()
    settings = WorkerSettings(discord_webhook_url="https://discord.com/api/webhooks/1/secret")
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]

    r1 = await dispatcher.dispatch_alert(
        dedupe_key="sandbox:vt-42:closed_target",
        symbol="NVDA",
        event_type="sandbox_closed_target",
        trigger_source="position_monitor",
        market_session="regular",
        title="SANDBOX CLOSED_TARGET [NVDA]",
        body="Closed in profit.",
        details={"virtual_trade_id": "vt-42"},
        owner_only=False,
    )
    assert r1["delivery_failed"] is True
    assert db.tables["alert_outbox"][0]["status"] == "failed"
    assert db.tables["alert_outbox"][0]["payload"]["title"] == "SANDBOX CLOSED_TARGET [NVDA]"

    # Discord recovers -> scheduled retry_failed_outbox() replays and succeeds!
    http.fail = False
    retry_res = await dispatcher.retry_failed_outbox(limit=10, ignore_backoff=True)
    assert retry_res["succeeded"] == 1
    assert db.tables["alert_outbox"][0]["status"] == "sent"
    assert len(db.tables["validation_log"]) == 1


@pytest.mark.asyncio
async def test_h10_rate_limiter_persists_window_across_restarts(tmp_path: Any) -> None:
    """H10: SlidingWindowRateLimiter shares its 60s window across container restarts via state_file."""
    from rate_limiter import SlidingWindowRateLimiter

    state_file = str(tmp_path / "finnhub_rl.json")
    lim1 = SlidingWindowRateLimiter(max_calls=3, period_seconds=60.0, state_file=state_file)
    await lim1.acquire()
    await lim1.acquire()
    await lim1.acquire()
    assert lim1.recent_call_count == 3

    # Brand new instance simulating a freshly restarted container!
    lim2 = SlidingWindowRateLimiter(max_calls=3, period_seconds=60.0, state_file=state_file)
    assert lim2.recent_call_count == 3


@pytest.mark.asyncio
async def test_h12_ipo_graduation_rejects_reversed_penny_bars_and_prelisting_bars() -> None:
    """H12 / M3: Reversed bars whose chronological latest close is < $10 AND pre-listing bars before ipo_date are rejected."""

    class _EdgeIpoMarketData:
        async def fetch_fast_eod_closes(self, symbol: str) -> list[dict[str, Any]]:
            if symbol == "REVPENNY":
                # Reverse-ordered: newest date is $5.00 (< $10 penny!), oldest date is $25.00
                return [
                    {"date": date.fromordinal(date(2026, 12, 20).toordinal() - i).isoformat(), "close": 5.0 if i == 0 else 25.0}
                    for i in range(45)
                ]
            if symbol == "PRELIST":
                # IPO listed 2026-12-20, but feed includes 45 pre-listing SPAC bars from Oct-Nov 2026
                return [
                    {"date": date.fromordinal(date(2026, 10, 1).toordinal() + i).isoformat(), "close": 30.0}
                    for i in range(45)
                ]
            return []

        async def fetch_historical_earnings(self, symbol: str, limit: int = 6) -> list[dict[str, Any]]:
            return []

        async def fetch_next_earnings_date(self, symbol: str) -> str | None:
            return None

    db = _AuditFakeDB()
    db.tables["ipo_calendar_cache"] = [
        {"id": "rp", "symbol": "REVPENNY", "company_name": "Reverse Penny", "ipo_date": "2026-01-01", "status": "priced"},
        {"id": "pl", "symbol": "PRELIST", "company_name": "Pre Listing Co", "ipo_date": "2026-12-20", "status": "priced"},
    ]
    engine = DiscoveryEngine(db, _EdgeIpoMarketData(), GeminiFlashLiteClient(WorkerSettings()))  # type: ignore[arg-type]
    res = await engine.refresh_top50_screener(max_symbols=0)
    assert res["graduated_scored"] == 0


def test_m4_strict_252_and_1250_bar_return_thresholds() -> None:
    """M4: 1Y return requires >= 252 trading bars and 5Y return requires >= 1250 trading bars."""
    from playbooks_engine import score_seasonal_candidate

    bars_200 = [
        {"date": date.fromordinal(date(2026, 1, 1).toordinal() + i).isoformat(), "close": 100.0 + i * 0.1}
        for i in range(200)
    ]
    s200 = score_seasonal_candidate("SHORT200", "Short 200", "Tech", bars_200)
    assert s200["return_1y_pct"] is None
    assert s200["return_5y_pct"] is None

    bars_500 = [
        {"date": date.fromordinal(date(2025, 1, 1).toordinal() + i).isoformat(), "close": 100.0 + i * 0.1}
        for i in range(500)
    ]
    s500 = score_seasonal_candidate("MED500", "Med 500", "Tech", bars_500)
    assert s500["return_1y_pct"] is not None
    assert s500["return_5y_pct"] is None


@pytest.mark.asyncio
async def test_m5_sec_13f_prunes_removed_holdings() -> None:
    """M5: When a 13F manager exits a position in a newer filing, the exited row is pruned from superinvestor_holdings."""
    from sec_13f import SEC13FTracker

    class _Mock13FTracker(SEC13FTracker):
        async def fetch_manager_latest_13f(self, manager: dict[str, str]) -> list[dict[str, Any]]:
            if manager["cik"] == "0001067983":
                return [
                    {
                        "id": "0001067983:AAPL",
                        "cik": "0001067983",
                        "manager_name": manager["manager_name"],
                        "fund_name": manager["fund_name"],
                        "symbol": "AAPL",
                        "issuer_name": "APPLE INC",
                        "shares": 1000,
                        "value_usd": 200000,
                        "portfolio_weight_pct": 100.0,
                        "filing_date": "2027-02-14",
                    }
                ]
            return []

    db = _AuditFakeDB()
    db.tables["superinvestor_holdings"] = [
        {"id": "0001067983:EXITED", "cik": "0001067983", "symbol": "EXITED", "filing_date": "2026-11-14"},
        {"id": "0001067983:AAPL", "cik": "0001067983", "symbol": "AAPL", "filing_date": "2026-11-14"},
    ]
    tracker = _Mock13FTracker(db)  # type: ignore[arg-type]
    res = await tracker.sync_all_superinvestors()
    assert res["holdings_pruned"] >= 1
    remaining_syms = [r["symbol"] for r in db.tables["superinvestor_holdings"] if r["cik"] == "0001067983"]
    assert "EXITED" not in remaining_syms
    assert "AAPL" in remaining_syms


@pytest.mark.asyncio
async def test_m11_e14_e15_ws_bytes_missing_ts_and_malformed_quote_ts() -> None:
    """M11/E14/E15: Invalid UTF-8 bytes ignored, missing trade timestamp doesn't overwrite newer trade,
    and malformed or missing extended-hours updated_at never triggers stops."""
    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [{"symbol": "NVDA", "status": "active", "last_price": 100.0}]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    ws = FinnhubWebSocketClient(WorkerSettings(), db, dispatcher, write_throttle_seconds=0.0)  # type: ignore[arg-type]

    # Invalid binary frame -> safely ignored (no UnicodeDecodeError!)
    await ws._consume_message(b"\xff\xfe\x00invalid")
    # Valid timestamped trade at t=5000 ($100) followed by missing-timestamp trade ($80) -> MUST NOT overwrite!
    await ws._consume_message('{"type": "trade", "data": [{"s": "NVDA", "p": 100.0, "t": 5000}]}')
    await ws._consume_message('{"type": "trade", "data": [{"s": "NVDA", "p": 80.0}]}')
    assert db.tables["shared_tickers"][0]["last_price"] == 100.0

    # E15: Malformed updated_at AND missing updated_at in after_hours must NOT fire stops!
    db.tables["shared_tickers"] = [
        {"symbol": "NVDA", "status": "active", "last_price": 100.0, "extended_price": 60.0, "updated_at": "not-a-timestamp"},
        {"symbol": "AMD", "status": "active", "last_price": 100.0, "extended_price": 60.0},
    ]
    db.tables["portfolio_lots"] = [
        {"id": "l1", "symbol": "NVDA", "sleeve": "satellite", "shares": 1, "entry_price": 100.0, "stop_loss_pct": 15.0, "status": "open"},
        {"id": "l2", "symbol": "AMD", "sleeve": "satellite", "shares": 1, "entry_price": 100.0, "stop_loss_pct": 15.0, "status": "open"},
    ]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]
    res = await monitor.check_positions(market_session="after_hours")
    assert res["portfolio_lot_alerts"] == []


@pytest.mark.asyncio
async def test_m12_virtual_trade_close_freezes_spy_exit_price() -> None:
    """M12: Closing a virtual trade freezes spy_exit_price inside factor_snapshot for frozen SPY benchmark."""
    db = _AuditFakeDB()
    db.tables["shared_tickers"] = [
        {"symbol": "NVDA", "status": "active", "regular_price_updated_at": datetime.now(ZoneInfo("UTC")).isoformat(), "last_price": 120.0},
        {"symbol": "SPY", "status": "active", "regular_price_updated_at": datetime.now(ZoneInfo("UTC")).isoformat(), "last_price": 612.50},
    ]
    db.tables["virtual_trades"] = [
        {
            "id": "vt-99",
            "symbol": "NVDA",
            "entry_price": 100.0,
            "profit_target_pct": 15.0,
            "stop_loss_pct": 8.0,
            "status": "open",
            "factor_snapshot": {"spy_entry_price": 600.0},
        }
    ]
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]
    res = await monitor.check_positions(market_session="regular")
    assert len(res["sandbox_alerts"]) == 1
    vt = db.tables["virtual_trades"][0]
    assert vt["status"] == "closed_target"
    assert vt["factor_snapshot"]["spy_exit_price"] == 612.50


@pytest.mark.asyncio
async def test_h13_ready_endpoint_fails_closed_when_unconfigured() -> None:
    """H13: GET /ready must raise HTTP 503 when scheduler isn't running or DB probe fails."""
    from fastapi import HTTPException
    import main as worker_main

    with pytest.raises(HTTPException) as exc_info:
        await worker_main.ready()
    assert exc_info.value.status_code == 503
    assert exc_info.value.detail["status"] == "not_ready"
