"""Unit tests for deterministic Earnings Playbook, Next-Day Range, 12-Month Seasonality,
7-day Pre-Earnings Alerts, and Market Radar Discovery Engine.
"""

from __future__ import annotations

import sys
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from ai_cache import GeminiFlashLiteClient
from alert_dispatcher import AlertDispatcher
from config import WorkerSettings
from discovery_engine import DiscoveryEngine
from news_watcher import NewsWatcher
from playbooks_engine import (
    compute_earnings_playbook,
    compute_monthly_seasonality,
    compute_next_day_model,
    score_seasonal_candidate,
)


def _generate_synthetic_bars(days: int = 800, start_price: float = 100.0) -> list[dict[str, Any]]:
    """Generate deterministic trading-day bars spanning ~3+ years with realistic monthly drift."""
    bars: list[dict[str, Any]] = []
    cur = date(2023, 1, 2)
    price = start_price
    while len(bars) < days:
        if cur.weekday() < 5:
            # Give Jan (1) and Nov (11) strong upward bias, Sep (9) mild pullback
            if cur.month in (1, 11):
                price *= 1.0035
            elif cur.month == 9:
                price *= 0.9985
            else:
                price *= 1.0008
            bars.append({"date": cur.isoformat(), "close": round(price, 4)})
        cur += timedelta(days=1)
    return bars


def test_earnings_playbook_computes_pre_next_and_window_2d() -> None:
    bars = _generate_synthetic_bars(days=260, start_price=100.0)
    # Inject deterministic earnings reactions at indices 60, 120, 180
    ev_dates = []
    for idx, jump in ((60, 1.08), (120, 1.06), (180, 0.93)):
        # Bump next day close relative to event day
        base = bars[idx]["close"]
        bars[idx + 1]["close"] = round(base * jump, 4)
        bars[idx + 2]["close"] = round(base * jump * 1.01, 4)
        ev_dates.append(
            {
                "date": bars[idx]["date"],
                "eps_actual": 2.20,
                "eps_estimated": 2.00,
            }
        )

    pb = compute_earnings_playbook(bars, ev_dates)
    assert pb["quarters_analyzed"] == 3
    assert pb["next_day_win_rate"] == pytest.approx(66.7, abs=0.2)
    assert pb["best_next_day_pct"] == pytest.approx(8.0, abs=0.2)
    assert pb["worst_next_day_pct"] == pytest.approx(-7.0, abs=0.2)
    assert pb["window_2d_avg_pct"] is not None
    assert len(pb["quarters"]) == 3


def test_next_day_model_returns_expected_band_and_setup_samples() -> None:
    bars = _generate_synthetic_bars(days=400, start_price=150.0)
    model = compute_next_day_model(bars)
    assert model["typical_daily_move_pct"] is not None and model["typical_daily_move_pct"] > 0
    assert model["expected_low"] < bars[-1]["close"] < model["expected_high"]
    assert model["sample_count"] > 0
    assert 0.0 <= model["next_5d_win_rate"] <= 100.0


def test_monthly_seasonality_identifies_best_jan_nov_and_weak_sep() -> None:
    bars = _generate_synthetic_bars(days=780, start_price=100.0)
    seas = compute_monthly_seasonality(bars, reference_month=12)
    assert len(seas["months"]) == 12
    assert "Jan" in seas["best_months"] or "Nov" in seas["best_months"]
    assert "Sep" in seas["weak_months"]
    assert seas["current_month_label"] == "Dec"
    assert seas["next_month_label"] == "Jan"
    assert seas["next_month_avg_pct"] > 0


def test_score_seasonal_candidate_is_bounded_0_to_100() -> None:
    bars = _generate_synthetic_bars(days=780, start_price=100.0)
    scored = score_seasonal_candidate(
        symbol="NVDA",
        company_name="NVIDIA Corporation",
        sector="AI Semiconductors",
        bars=bars,
        reference_month=12,
    )
    assert 0.0 <= scored["all_year_score"] <= 100.0
    assert 0 <= scored["positive_months_count"] <= 12
    assert scored["symbol"] == "NVDA"
    assert "Jan" in scored["rationale"]
    assert scored["suggested_hold_days"] in (30, 60, 90)
    assert scored["hold_window_label"]
    assert scored["buy_reason"]
    assert scored["expected_90d_return_pct"] > 0
    assert scored["stress_win_rate_90d"] > 50.0
    assert scored["factor_scores"]["est_cost_100_usd"] > 0


class _FakeDB:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {
            "shared_tickers": [
                {
                    "symbol": "AAPL",
                    "status": "active",
                    "next_earnings_date": "2027-01-05",
                    "fundamentals": {
                        "earnings_playbook": {
                            "suggested_approach": "Pre-Earnings Run-Up (Exit Before Call)"
                        }
                    },
                }
            ],
            "validation_log": [],
            "market_radar_events": [],
            "ipo_calendar_cache": [],
            "seasonal_top50_picks": [],
            "push_subscriptions": [],
        }

    async def select(self, table: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        return list(self.tables.get(table, []))

    async def insert(
        self,
        table: str,
        payload: dict[str, Any] | list[dict[str, Any]],
        upsert: bool = False,
        on_conflict: str | None = None,
    ) -> list[dict[str, Any]]:
        rows = [payload] if isinstance(payload, dict) else list(payload)
        self.tables.setdefault(table, []).extend(rows)
        return rows

    async def update(self, table: str, match: dict[str, str], payload: dict[str, Any]) -> list[dict[str, Any]]:
        return [payload]


class _FakeMarketData:
    async def fetch_market_movers(self) -> dict[str, list[dict[str, Any]]]:
        return {
            "gainers": [
                {"symbol": "GME", "name": "GameStop Corp.", "price": 32.50, "changesPercentage": 28.4},
                {"symbol": "PENNY", "name": "Micro Penny Inc.", "price": 0.45, "changesPercentage": 150.0},
            ],
            "losers": [
                {"symbol": "NVDA", "name": "NVIDIA Corp.", "price": 124.00, "changesPercentage": -11.2},
            ],
            "actives": [],
        }

    async def fetch_general_market_news(self, limit: int = 40) -> list[dict[str, Any]]:
        return [
            {
                "id": "999001",
                "headline": "Anthropic prepares landmark AI IPO filing at $60B valuation",
                "summary": "AI lab Anthropic is reportedly interviewing underwriters for a potential IPO.",
                "source": "Reuters",
                "url": "https://example.com/anthropic-ipo",
                "datetime": 1798310000,
            }
        ]

    async def fetch_ipo_calendar(self, days_back: int = 14, days_ahead: int = 60) -> list[dict[str, Any]]:
        return [
            {
                "symbol": "ANTH",
                "name": "Anthropic PBC",
                "date": "2027-02-15",
                "exchange": "NASDAQ",
                "price": "45-52",
                "numberOfShares": 25000000,
                "status": "expected",
            }
        ]


@pytest.mark.asyncio
async def test_earnings_7d_playbook_alert_fires_and_deduplicates() -> None:
    db = _FakeDB()
    settings = WorkerSettings()
    dispatcher = AlertDispatcher(settings, db)  # type: ignore[arg-type]
    watcher = NewsWatcher(db, _FakeMarketData(), GeminiFlashLiteClient(settings), dispatcher)  # type: ignore[arg-type]

    first = await watcher.check_upcoming_earnings_7d(today=date(2026, 12, 30))
    assert len(first) == 1
    assert first[0]["dispatched"] is True
    assert db.tables["validation_log"][0]["event_type"] == "earnings_7d_playbook"

    second = await watcher.check_upcoming_earnings_7d(today=date(2026, 12, 30))
    assert len(second) == 1
    assert second[0]["deduplicated"] is True


@pytest.mark.asyncio
async def test_market_radar_filters_penny_stocks_and_captures_movers_and_ipos() -> None:
    db = _FakeDB()
    settings = WorkerSettings()
    engine = DiscoveryEngine(db, _FakeMarketData(), GeminiFlashLiteClient(settings))  # type: ignore[arg-type]

    res = await engine.refresh_market_radar()
    assert res["movers_saved"] == 2  # GME + NVDA kept; PENNY ($0.45) filtered out!
    assert res["news_saved"] == 1  # Anthropic IPO buzz captured!
    assert res["ipos_saved"] == 1

    symbols_saved = [r["symbol"] for r in db.tables["market_radar_events"] if r.get("symbol")]
    assert "GME" in symbols_saved
    assert "NVDA" in symbols_saved
    assert "PENNY" not in symbols_saved
    ipo_buzz = [r for r in db.tables["market_radar_events"] if r["event_kind"] == "ipo_buzz"]
    assert len(ipo_buzz) == 1


def test_momentum_12_1_and_sec_13f_xml_parsing() -> None:
    from playbooks_engine import compute_momentum_12_1
    from sec_13f import parse_13f_infotable_xml

    bars = _generate_synthetic_bars(days=300, start_price=100.0)
    mom = compute_momentum_12_1(bars)
    assert mom is not None and mom > 0

    scored = score_seasonal_candidate(
        symbol="AAPL",
        company_name="Apple Inc.",
        sector="Consumer Tech",
        bars=bars,
        superinvestor_names=["Warren Buffett (Berkshire Hathaway)", "Terry Smith (Fundsmith LLP)"],
    )
    assert scored["superinvestor_count"] == 2
    assert scored["quality_momentum_score"] > 0
    assert scored["factor_scores"]["superinvestor_count"] == 2

    sample_xml = b"""<?xml version="1.0" encoding="UTF-8"?>
    <informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
      <infoTable>
        <nameOfIssuer>APPLE INC</nameOfIssuer>
        <cusip>037833100</cusip>
        <value>60000000</value>
        <shrsOrPrnAmt><sshPrnamt>300000</sshPrnamt></shrsOrPrnAmt>
      </infoTable>
      <infoTable>
        <nameOfIssuer>APPLE INC</nameOfIssuer>
        <cusip>037833100</cusip>
        <value>20000000</value>
        <shrsOrPrnAmt><sshPrnamt>100000</sshPrnamt></shrsOrPrnAmt>
      </infoTable>
      <infoTable>
        <nameOfIssuer>MICROSOFT CORP</nameOfIssuer>
        <cusip>594918104</cusip>
        <value>20000000</value>
        <shrsOrPrnAmt><sshPrnamt>50000</sshPrnamt></shrsOrPrnAmt>
      </infoTable>
    </informationTable>"""

    parsed = parse_13f_infotable_xml(sample_xml)
    assert len(parsed) == 2
    assert parsed[0]["symbol"] == "AAPL"
    assert parsed[0]["shares"] == 400000
    assert parsed[0]["portfolio_weight_pct"] == pytest.approx(80.0, abs=0.1)
    assert parsed[1]["symbol"] == "MSFT"
    assert parsed[1]["portfolio_weight_pct"] == pytest.approx(20.0, abs=0.1)


def test_classify_market_regime_bull_correction_and_covid_2008_crash() -> None:
    from playbooks_engine import classify_market_regime

    bull = classify_market_regime(spy_price=740.0, spy_ma_200=680.0, spy_high_52w=755.0)
    assert bull["regime"] == "bull"
    assert bull["below_ma200"] is False

    corr = classify_market_regime(spy_price=650.0, spy_ma_200=680.0, spy_high_52w=755.0)
    assert corr["regime"] == "correction"
    assert corr["below_ma200"] is True

    crash = classify_market_regime(spy_price=580.0, spy_ma_200=680.0, spy_high_52w=755.0)
    assert crash["regime"] == "systemic_crash"
    assert crash["drawdown_pct"] <= -20.0
    assert "3 staged tranches" in crash["action_summary"]


@pytest.mark.asyncio
async def test_wildcard_and_ipo_discord_alerts_block_penny_stocks_and_deduplicate() -> None:
    db = _FakeDB()
    settings = WorkerSettings()
    dispatcher = AlertDispatcher(settings, db)  # type: ignore[arg-type]
    engine = DiscoveryEngine(db, _FakeMarketData(), GeminiFlashLiteClient(settings), alerts=dispatcher)  # type: ignore[arg-type]

    first = await engine.refresh_market_radar(today=date(2027, 1, 15))
    assert first["wildcard_alerts"] == 1  # GME ($32.50, +28.4%) fires; PENNY ($0.45) & NVDA (-11.2%) do NOT!
    assert first["ipo_alerts"] == 1  # Anthropic mega-IPO ($45-52) fires!

    event_types = [row["event_type"] for row in db.tables["validation_log"]]
    assert "wildcard_mover" in event_types
    assert "ipo_launch" in event_types
    alerted_syms = [row["symbol"] for row in db.tables["validation_log"]]
    assert "GME" in alerted_syms
    assert "ANTH" in alerted_syms
    assert "PENNY" not in alerted_syms

    # Second run on same day deduplicates cleanly (0 duplicate Discord pings)
    second = await engine.refresh_market_radar(today=date(2027, 1, 15))
    assert second["wildcard_alerts"] == 0
    assert second["ipo_alerts"] == 0


@pytest.mark.asyncio
async def test_top50_screener_auto_graduates_non_penny_ipos_and_blocks_penny_ipos() -> None:
    class _IpoMarketData(_FakeMarketData):
        async def fetch_fast_eod_closes(self, symbol: str) -> list[dict[str, Any]]:
            if symbol == "ANTH":
                return _generate_synthetic_bars(days=60, start_price=48.0)
            if symbol == "PENY":
                return _generate_synthetic_bars(days=60, start_price=2.5)
            return _generate_synthetic_bars(days=60, start_price=100.0)

        async def fetch_historical_earnings(self, symbol: str, limit: int = 6) -> list[dict[str, Any]]:
            return []

        async def fetch_next_earnings_date(self, symbol: str) -> str | None:
            return None

    db = _FakeDB()
    db.tables["ipo_calendar_cache"] = [
        {"id": "1", "symbol": "ANTH", "company_name": "Anthropic PBC", "ipo_date": "2026-10-01"},
        {"id": "2", "symbol": "PENY", "company_name": "Penny Shell Corp", "ipo_date": "2026-10-02"},
    ]
    settings = WorkerSettings()
    engine = DiscoveryEngine(db, _IpoMarketData(), GeminiFlashLiteClient(settings))  # type: ignore[arg-type]

    res = await engine.refresh_top50_screener(max_symbols=3)
    assert res["graduated_scored"] == 1  # ANTH ($48) graduated; PENY ($2.50) blocked!
    saved_syms = {r["symbol"] for r in db.tables.get("seasonal_top50_picks", [])}
    assert "ANTH" in saved_syms
    assert "PENY" not in saved_syms
