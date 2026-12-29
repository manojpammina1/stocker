"""Sprint 2 Verification Tests: urgent_risk triage, -4% AH drop, validation_log insert & dedupe."""

from __future__ import annotations

import sys
from datetime import date
from pathlib import Path
from typing import Any

import pytest

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from ai_cache import GeminiFlashLiteClient  # noqa: E402
from alert_dispatcher import AlertDispatcher  # noqa: E402
from config import WorkerSettings  # noqa: E402
from finnhub_ws import FinnhubWebSocketClient  # noqa: E402
from market_data import MarketDataClient  # noqa: E402
from news_watcher import NewsWatcher  # noqa: E402


class InMemoryWorkerDB:
    """Fake SupabaseWorkerDB capturing inserts/updates for deterministic testing."""

    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {
            "shared_tickers": [
                {
                    "symbol": "ACME",
                    "status": "active",
                    "prev_close": 100.0,
                    "next_earnings_date": "2026-12-25",
                    "score_breakdown": {
                        "sub_scores": {
                            "fundamentals": 80.0,
                            "technicals": 70.0,
                            "valuation": 65.0,
                            "news": 70.0,
                        }
                    },
                }
            ],
            "news_events": [],
            "validation_log": [],
            "portfolio_lots": [{"symbol": "ACME", "status": "open"}],
            "virtual_trades": [],
            "web_push_subscriptions": [],
        }

    async def select(self, table: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        rows = list(self.tables.get(table, []))
        if not params:
            return rows
        for k, v in params.items():
            if k == "select":
                continue
            if isinstance(v, str) and v.startswith("eq."):
                target = v[3:]
                rows = [r for r in rows if str(r.get(k)) == target]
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

    async def update(
        self,
        table: str,
        match: dict[str, str],
        payload: dict[str, Any],
    ) -> list[dict[str, Any]]:
        updated: list[dict[str, Any]] = []
        for row in self.tables.get(table, []):
            ok = True
            for k, v in match.items():
                target = v[3:] if v.startswith("eq.") else v
                if str(row.get(k)) != target:
                    ok = False
                    break
            if ok:
                row.update(payload)
                updated.append(row)
        return updated


class FakeResponse:
    def raise_for_status(self) -> None:
        return None


class RecordingHttpClient:
    """Captures outgoing Discord/Resend POST calls without hitting the network."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def post(
        self,
        url: str,
        json: dict[str, Any],
        headers: dict[str, str] | None = None,
        timeout: float = 15.0,
    ) -> FakeResponse:
        self.calls.append((url, json))
        return FakeResponse()


class StubAIClient(GeminiFlashLiteClient):
    async def triage_news_headline(
        self, symbol: str, headline: str, summary: str = ""
    ) -> dict[str, Any]:
        return {
            "category": "urgent_risk",
            "severity_score": 9,
            "ai_summary": f"SEC accounting investigation disclosed for {symbol}.",
        }


@pytest.mark.asyncio
async def test_urgent_risk_headline_dispatches_logs_and_deduplicates() -> None:
    settings = WorkerSettings(
        discord_webhook_url="https://discord.example/webhook",
        resend_api_key="re_test_key",
        alert_email_to="owner@example.com",
    )
    db = InMemoryWorkerDB()
    http = RecordingHttpClient()
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    watcher = NewsWatcher(
        db=db,  # type: ignore[arg-type]
        market_data=MarketDataClient(settings),
        ai_cache=StubAIClient(settings),
        alert_dispatcher=dispatcher,
    )

    news_item = {
        "id": "finnhub-999001",
        "headline": "ACME discloses SEC accounting investigation and CFO resignation",
        "summary": "The company received a formal SEC subpoena.",
        "source": "Reuters",
        "url": "https://example.com/news/999001",
        "datetime": 1766600000,
    }

    first = await watcher.process_news_item("ACME", news_item, market_session="regular")
    assert first["processed"] is True
    assert first["alert"]["dispatched"] is True
    assert len(http.calls) == 2  # Discord + Resend
    assert len(db.tables["validation_log"]) == 1
    assert db.tables["validation_log"][0]["event_type"] == "urgent_risk_news"
    assert db.tables["validation_log"][0]["symbol"] == "ACME"
    assert len(db.tables["news_events"]) == 1
    assert db.tables["news_events"][0]["alert_sent"] is True

    # Re-processing exact same headline must deduplicate (no duplicate alert or validation_log row).
    second = await watcher.process_news_item("ACME", news_item, market_session="regular")
    assert second["processed"] is False
    assert second["deduplicated"] is True
    assert len(http.calls) == 2
    assert len(db.tables["validation_log"]) == 1


@pytest.mark.asyncio
async def test_after_hours_4pct_drop_dispatches_logs_and_deduplicates() -> None:
    settings = WorkerSettings(
        discord_webhook_url="https://discord.example/webhook",
        resend_api_key="re_test_key",
        alert_email_to="owner@example.com",
    )
    db = InMemoryWorkerDB()
    http = RecordingHttpClient()
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    ws_client = FinnhubWebSocketClient(settings, db, dispatcher, write_throttle_seconds=0.0)  # type: ignore[arg-type]
    await ws_client.refresh_symbols_from_db()

    # -4.0% during regular hours should NOT alert (regular threshold is <= -5%).
    regular_res = await ws_client.handle_trade_tick(
        "ACME", 96.0, market_session="regular", force_write=True
    )
    assert regular_res["alert"]["dispatched"] is False
    assert len(db.tables["validation_log"]) == 0

    # -4.0% during after_hours MUST alert (extended threshold is <= -3%).
    ah_res = await ws_client.handle_trade_tick(
        "ACME", 96.0, market_session="after_hours", force_write=True
    )
    assert ah_res["alert"]["dispatched"] is True
    assert len(http.calls) == 2  # Discord + Resend
    assert len(db.tables["validation_log"]) == 1
    log = db.tables["validation_log"][0]
    assert log["event_type"] == "price_drop"
    assert log["market_session"] == "after_hours"
    assert log["details"]["pct_change"] == pytest.approx(-4.0)

    # Another -4.2% tick in the same after-hours session must deduplicate.
    ah_dup = await ws_client.handle_trade_tick(
        "ACME", 95.8, market_session="after_hours", force_write=True
    )
    assert ah_dup["alert"]["dispatched"] is False
    assert ah_dup["alert"]["deduplicated"] is True
    assert len(http.calls) == 2
    assert len(db.tables["validation_log"]) == 1


@pytest.mark.asyncio
async def test_earnings_48h_and_daily_health_check() -> None:
    settings = WorkerSettings(discord_webhook_url="https://discord.example/webhook")
    db = InMemoryWorkerDB()
    http = RecordingHttpClient()
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    watcher = NewsWatcher(
        db=db,  # type: ignore[arg-type]
        market_data=MarketDataClient(settings),
        ai_cache=StubAIClient(settings),
        alert_dispatcher=dispatcher,
    )

    earnings_alerts = await watcher.check_upcoming_earnings_48h(today=date(2026, 12, 24))
    assert len(earnings_alerts) == 1
    assert earnings_alerts[0]["dispatched"] is True

    health = await dispatcher.dispatch_daily_health_check(
        active_ticker_count=12, ws_connected=True, day_key="2026-12-24"
    )
    assert health["dispatched"] is True
    assert len(db.tables["validation_log"]) == 2


@pytest.mark.asyncio
async def test_breaking_market_wire_alerts_fresh_and_skips_stale() -> None:
    import time

    settings = WorkerSettings(discord_webhook_url="https://discord.example/webhook")
    db = InMemoryWorkerDB()
    http = RecordingHttpClient()
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]

    now_ts = int(time.time())

    class StubWireMarketData(MarketDataClient):
        async def fetch_general_market_news(self, category: str = "general") -> list[dict[str, Any]]:
            return [
                {
                    "id": "88001",
                    "headline": "Fed Announces Emergency Inter-Meeting Rate Cut Amid Bank Stress",
                    "summary": "Markets react sharply to emergency Fed liquidity facility.",
                    "source": "Reuters",
                    "url": "https://example.com/fed-breaking",
                    "datetime": now_ts - 120,  # 2 minutes ago (fresh)
                },
                {
                    "id": "88002",
                    "headline": "Old Yesterday Headline Should Be Ignored",
                    "summary": "Stale story from 8 hours ago.",
                    "source": "Yahoo",
                    "url": "https://example.com/old",
                    "datetime": now_ts - (8 * 3600),  # 8 hours ago (stale > 3h)
                },
            ]

    watcher = NewsWatcher(
        db=db,  # type: ignore[arg-type]
        market_data=StubWireMarketData(settings),
        ai_cache=StubAIClient(settings),
        alert_dispatcher=dispatcher,
    )

    first = await watcher.poll_breaking_market_wire(max_age_hours=3)
    assert first["processed"] == 1
    assert first["alerts_fired"] == 1
    assert len(http.calls) == 1
    assert db.tables["news_events"][0]["external_id"] == "wire-88001"

    # Second run must deduplicate cleanly
    second = await watcher.poll_breaking_market_wire(max_age_hours=3)
    assert second["processed"] == 0
    assert second["alerts_fired"] == 0
    assert len(http.calls) == 1


@pytest.mark.asyncio
async def test_spy_urgent_war_alert_includes_gold_treasury_rotation_signal() -> None:
    settings = WorkerSettings(discord_webhook_url="https://discord.example/webhook")
    db = InMemoryWorkerDB()
    db.tables["seasonal_top50_picks"] = [
        {
            "symbol": "GLD",
            "season_bucket": "crisis_hedge",
            "momentum_12_1_pct": 38.5,
            "rsi_14": 58.0,
            "last_price": 265.0,
        },
        {
            "symbol": "SLV",
            "season_bucket": "crisis_hedge",
            "momentum_12_1_pct": 45.0,
            "rsi_14": 82.0,  # Overheated -> penalized so GLD ranks #1
            "last_price": 34.0,
        },
        {
            "symbol": "SGOV",
            "season_bucket": "crisis_hedge",
            "momentum_12_1_pct": 4.2,
            "rsi_14": 51.0,
            "last_price": 100.4,
        },
    ]
    http = RecordingHttpClient()
    dispatcher = AlertDispatcher(settings, db, http_client=http)  # type: ignore[arg-type]
    watcher = NewsWatcher(
        db=db,  # type: ignore[arg-type]
        market_data=MarketDataClient(settings),
        ai_cache=StubAIClient(settings),
        alert_dispatcher=dispatcher,
    )

    war_item = {
        "id": "wire-war-777",
        "headline": "Major Geopolitical Strike Triggers Oil & Trade Deficit Shock",
        "summary": "Markets tumble on geopolitical escalation.",
        "source": "Reuters",
        "url": "https://example.com/war-777",
        "datetime": 1766600100,
    }
    res = await watcher.process_news_item("SPY", war_item, market_session="regular")
    assert res["alert"]["dispatched"] is True
    discord_content = http.calls[0][1]["content"]
    assert "HOLD CORE SPY" in discord_content
    assert "GLD" in discord_content
    assert "Model Signal" in db.tables["news_events"][0]["ai_summary"]
