"""Sprint 3 Verification Tests: 366-day tax timer, Risk:Reward, and position target/stop monitor."""

from __future__ import annotations

import sys
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import pytest

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from rate_limiter import SlidingWindowRateLimiter
from alert_dispatcher import AlertDispatcher  # noqa: E402
from config import WorkerSettings  # noqa: E402
from position_monitor import PositionMonitor  # noqa: E402
from scoring_engine import (  # noqa: E402
    compute_position_pnl,
    compute_risk_reward,
    compute_tax_timer,
)


class FakeDB:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {
            "shared_tickers": [
                {"symbol": "MSFT", "regular_price_updated_at": datetime.now(timezone.utc).isoformat(), "last_price": 465.0, "extended_price": 465.0},
                {"symbol": "NVDA", "regular_price_updated_at": datetime.now(timezone.utc).isoformat(), "last_price": 90.0, "extended_price": 90.0},
            ],
            "virtual_trades": [
                {
                    "id": "vt-1",
                    "symbol": "MSFT",
                    "entry_price": 400.0,
                    "stake_amount": 1000.0,
                    "profit_target_pct": 15.0,  # target 460.0 -> HIT
                    "stop_loss_pct": 8.0,
                    "status": "open",
                }
            ],
            "portfolio_lots": [
                {
                    "id": "lot-1",
                    "symbol": "NVDA",
                    "sleeve": "satellite",
                    "shares": 5.0,
                    "entry_price": 100.0,
                    "profit_target_pct": 25.0,
                    "stop_loss_pct": 10.0,  # stop 90.0 -> HIT
                    "status": "open",
                }
            ],
            "validation_log": [],
            "web_push_subscriptions": [],
        }

    async def select(self, table: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        rows = list(self.tables.get(table, []))
        if params:
            for k, v in params.items():
                if k == "select":
                    continue
                if isinstance(v, str) and v.startswith("eq."):
                    rows = [r for r in rows if str(r.get(k)) == v[3:]]
        return rows

    async def insert(
        self,
        table: str,
        payload: dict[str, Any] | list[dict[str, Any]],
        upsert: bool = False,
        on_conflict: str | None = None,
    ) -> list[dict[str, Any]]:
        items = payload if isinstance(payload, list) else [payload]
        self.tables.setdefault(table, []).extend(items)
        return items

    async def update(
        self,
        table: str,
        match: dict[str, str],
        payload: dict[str, Any],
    ) -> list[dict[str, Any]]:
        updated: list[dict[str, Any]] = []
        for row in self.tables.get(table, []):
            if all(str(row.get(k)) == (v[3:] if v.startswith("eq.") else v) for k, v in match.items()):
                row.update(payload)
                updated.append(row)
        return updated


def test_366_day_tax_timer_and_pnl() -> None:
    short_term = compute_tax_timer(date(2026, 6, 1), as_of=date(2026, 12, 24))
    assert short_term["is_long_term"] is False
    assert short_term["days_held"] == 206
    assert short_term["days_remaining"] == 160

    long_term = compute_tax_timer(date(2025, 12, 23), as_of=date(2026, 12, 24))
    assert long_term["is_long_term"] is True
    assert long_term["days_remaining"] == 0

    pnl = compute_position_pnl(shares=4.0, entry_price=100.0, current_price=125.0)
    assert pnl["cost_basis"] == 400.0
    assert pnl["market_value"] == 500.0
    assert pnl["unrealized_pnl"] == 100.0
    assert pnl["pnl_pct"] == 25.0


def test_risk_reward_defaults() -> None:
    rr = compute_risk_reward(entry_price=100.0, profit_target_pct=15.0, stop_loss_pct=8.0)
    assert rr["target_price"] == 115.0
    assert rr["stop_price"] == 92.0
    assert rr["risk_reward_ratio"] == pytest.approx(1.88, abs=0.01)


@pytest.mark.asyncio
async def test_position_monitor_fires_sandbox_target_and_lot_stop() -> None:
    db = FakeDB()
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="regular")
    assert len(res["sandbox_alerts"]) == 1
    assert res["sandbox_alerts"][0]["dispatched"] is True
    assert db.tables["virtual_trades"][0]["status"] == "closed_target"
    assert db.tables["virtual_trades"][0]["exit_price"] == 465.0

    assert len(res["portfolio_lot_alerts"]) == 1
    assert res["portfolio_lot_alerts"][0]["dispatched"] is True
    assert len(db.tables["validation_log"]) == 2


@pytest.mark.asyncio
async def test_position_monitor_skips_when_market_closed() -> None:
    db = FakeDB()
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="closed")
    assert res["sandbox_alerts"] == []
    assert res["portfolio_lot_alerts"] == []
    assert db.tables["virtual_trades"][0]["status"] == "open"


@pytest.mark.asyncio
async def test_dip_sniper_fires_only_above_200ma() -> None:
    db = FakeDB()
    db.tables["shared_tickers"] = [
        {"symbol": "VOO", "regular_price_updated_at": datetime.now(timezone.utc).isoformat(), "last_price": 650.0, "ma_50": 690.0, "ma_200": 620.0, "rsi_14": 36.0},
        {"symbol": "FALLING", "regular_price_updated_at": datetime.now(timezone.utc).isoformat(), "last_price": 80.0, "ma_50": 95.0, "ma_200": 100.0, "rsi_14": 29.0},
    ]
    db.tables["virtual_trades"] = []
    db.tables["portfolio_lots"] = []
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    res = await monitor.check_positions(market_session="regular")
    assert len(res["dip_alerts"]) == 1
    assert res["dip_alerts"][0]["dispatched"] is True
    assert db.tables["validation_log"][0]["symbol"] == "VOO"
    assert db.tables["validation_log"][0]["event_type"] == "dip_sniper_opportunity"

    # Second pass in same week must deduplicate cleanly
    res2 = await monitor.check_positions(market_session="regular")
    assert res2["dip_alerts"][0]["deduplicated"] is True
    assert len(db.tables["validation_log"]) == 1

    # Simulated Docker restart (brand-new AlertDispatcher reading validation_log) must ALSO deduplicate!
    fresh_dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    fresh_monitor = PositionMonitor(db, fresh_dispatcher)  # type: ignore[arg-type]
    res3 = await fresh_monitor.check_positions(market_session="regular")
    assert res3["dip_alerts"][0]["deduplicated"] is True
    assert len(db.tables["validation_log"]) == 1


@pytest.mark.asyncio
async def test_dip_sniper_skips_archived_tickers_and_premarket() -> None:
    db = FakeDB()
    db.tables["shared_tickers"] = [
        {"symbol": "MSFT", "status": "archived", "regular_price_updated_at": datetime.now(timezone.utc).isoformat(), "last_price": 466.0, "ma_50": 500.0, "ma_200": 450.0, "rsi_14": 34.0},
        {"symbol": "VOO", "status": "active", "regular_price_updated_at": datetime.now(timezone.utc).isoformat(), "last_price": 650.0, "ma_50": 690.0, "ma_200": 620.0, "rsi_14": 36.0},
    ]
    db.tables["virtual_trades"] = []
    db.tables["portfolio_lots"] = []
    dispatcher = AlertDispatcher(WorkerSettings(), db)  # type: ignore[arg-type]
    monitor = PositionMonitor(db, dispatcher)  # type: ignore[arg-type]

    # Pre-market must NOT fire dip alerts (avoid 6:17 AM stale pings)
    pre = await monitor.check_positions(market_session="pre_market")
    assert pre["dip_alerts"] == []

    # Regular hours: active VOO fires, archived MSFT is skipped!
    reg = await monitor.check_positions(market_session="regular")
    assert len(reg["dip_alerts"]) == 1
    assert db.tables["validation_log"][0]["symbol"] == "VOO"


@pytest.mark.asyncio
async def test_fetch_fundamentals_and_peers_populates_fcf_and_sector_pe() -> None:
    from market_data import MarketDataClient

    class FakeResp:
        def __init__(self, payload: Any) -> None:
            self._payload = payload

        def raise_for_status(self) -> None:
            return None

        def json(self) -> Any:
            return self._payload

    class StubHttp:
        async def get(self, url: str, params: dict[str, Any] | None = None, headers: Any = None, timeout: float = 20.0):
            sym = (params or {}).get("symbol", "")
            if "/stock/peers" in url:
                return FakeResp(["MSFT", "GOOGL", "AMZN"])
            if "/stable/profile" in url:
                names = {"MSFT": "Microsoft", "GOOGL": "Alphabet", "AMZN": "Amazon"}
                return FakeResp([{"companyName": names.get(sym, sym), "sector": "Technology"}])
            if "/stable/ratios-ttm" in url:
                pes = {"MSFT": 32.0, "GOOGL": 22.0, "AMZN": 38.0}
                return FakeResp([{"priceToEarningsRatioTTM": pes.get(sym, 25.0), "operatingProfitMarginTTM": 0.44, "debtToEquityRatioTTM": 0.35}])
            if "/stable/income-statement-growth" in url:
                return FakeResp([{"growthRevenue": 0.15}])
            if "/stable/cash-flow-statement" in url:
                return FakeResp([{"freeCashFlow": 74000000000}])
            return FakeResp([])

    client = MarketDataClient(
        WorkerSettings(finnhub_api_key="fh_test", fmp_api_key="fmp_test"),
        rate_limiter=SlidingWindowRateLimiter(),
        http_client=StubHttp(),  # type: ignore[arg-type]
    )
    data = await client.fetch_fundamentals_and_peers("MSFT")
    assert data["company_name"] == "Microsoft"
    assert data["free_cash_flow"] == 74000000000.0
    assert data["sector_pe"] == 30.0  # median of [22.0, 38.0]
    assert [p["symbol"] for p in data["peers"]] == ["MSFT", "GOOGL", "AMZN"]
