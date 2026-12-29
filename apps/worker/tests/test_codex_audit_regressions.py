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
        return [payload]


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
        {"symbol": "ARCH", "status": "archived", "last_price": 50.0},
        {"symbol": "PART", "status": "active", "last_price": 80.0},
        {"symbol": "SGOV", "status": "active", "last_price": 100.0},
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
    await ws._consume_message('{"type": "trade", "data": [null, {"s": "NVDA", "p": "NaN"}, {"s": "NVDA", "p": -5}]}')
    assert db.tables["validation_log"] == []
