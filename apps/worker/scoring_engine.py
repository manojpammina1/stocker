"""Deterministic financial scoring, technical indicators, ticker cap, and portfolio math.

Hard Constraint #4: All Conviction Scores, RSI, MA, Traffic Lights, P&L, Risk-to-Reward,
and 366-day tax timers are computed strictly in deterministic Python/SQL—never via LLMs.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from datetime import date, timedelta
from typing import Any

WEIGHTS: dict[str, float] = {
    "fundamentals": 0.40,
    "technicals": 0.25,
    "valuation": 0.20,
    "news": 0.15,
}

URGENT_RISK_PENALTY_PER_EVENT = 25.0
MAX_ACTIVE_TICKERS = 50


def _clamp(value: float, low: float = 0.0, high: float = 100.0) -> float:
    return max(low, min(high, float(value)))


def get_action_label(score: float) -> str:
    """Map deterministic 0-100 conviction score to beginner-friendly action label."""
    clamped = _clamp(score, 0.0, 100.0)
    if clamped >= 80.0:
        return "Strong Add"
    if clamped >= 65.0:
        return "Accumulate on Dip"
    if clamped >= 45.0:
        return "Hold"
    if clamped >= 30.0:
        return "Trim / Overheated"
    return "Review to Sell"


def calculate_conviction_score(
    fundamentals_score: float,
    technicals_score: float,
    valuation_score: float,
    news_score: float,
    urgent_risks_14d: int = 0,
) -> dict[str, Any]:
    """Compute weighted Conviction Score (0-100) using 40/25/20/15 weights.

    Each urgent_risk event in the past 14 days deducts from the news sub-score before weighting.
    """
    risk_count = max(0, int(urgent_risks_14d))

    f_score = _clamp(fundamentals_score)
    t_score = _clamp(technicals_score)
    v_score = _clamp(valuation_score)
    raw_news = _clamp(news_score)
    adjusted_news = _clamp(raw_news - (risk_count * URGENT_RISK_PENALTY_PER_EVENT))

    weighted_total = (
        f_score * WEIGHTS["fundamentals"]
        + t_score * WEIGHTS["technicals"]
        + v_score * WEIGHTS["valuation"]
        + adjusted_news * WEIGHTS["news"]
    )
    total_score = round(_clamp(weighted_total), 2)

    return {
        "total_score": total_score,
        "action_label": get_action_label(total_score),
        "weights": dict(WEIGHTS),
        "sub_scores": {
            "fundamentals": round(f_score, 2),
            "technicals": round(t_score, 2),
            "valuation": round(v_score, 2),
            "news": round(adjusted_news, 2),
        },
        "urgent_risks_14d": risk_count,
    }


def enforce_ticker_cap(
    existing_symbols: Iterable[str],
    new_symbol: str,
    max_tickers: int = MAX_ACTIVE_TICKERS,
) -> set[str]:
    """Enforce the Finnhub single-stream cap of <= 50 unique active symbols."""
    normalized_new = new_symbol.strip().upper()
    if not normalized_new:
        raise ValueError("Ticker symbol cannot be empty.")

    normalized_existing = {
        sym.strip().upper() for sym in existing_symbols if sym and sym.strip()
    }
    if normalized_new in normalized_existing:
        return normalized_existing

    if len(normalized_existing) >= max_tickers:
        raise ValueError(
            f"Cannot add {normalized_new}: active watchlist reached hard cap of {max_tickers} unique tickers."
        )

    return normalized_existing | {normalized_new}


def compute_rsi_14(closes: Sequence[float], period: int = 14) -> float | None:
    """Compute Wilder's 14-day Relative Strength Index deterministically."""
    if len(closes) < period + 1:
        return None

    deltas = [closes[i] - closes[i - 1] for i in range(1, len(closes))]
    gains = [max(d, 0.0) for d in deltas]
    losses = [abs(min(d, 0.0)) for d in deltas]

    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period

    for i in range(period, len(deltas)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period

    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return round(100.0 - (100.0 / (1.0 + rs)), 2)


def compute_moving_averages(closes: Sequence[float]) -> dict[str, float | None]:
    """Compute deterministic 50-day and 200-day simple moving averages."""
    ma_50 = round(sum(closes[-50:]) / 50.0, 4) if len(closes) >= 50 else None
    ma_200 = round(sum(closes[-200:]) / 200.0, 4) if len(closes) >= 200 else None
    return {"ma_50": ma_50, "ma_200": ma_200}


def compute_traffic_lights(
    revenue_growth_pct: float | None,
    operating_margin_pct: float | None,
    debt_to_equity: float | None,
    pe_ratio: float | None,
    sector_pe: float | None = 25.0,
) -> dict[str, dict[str, str]]:
    """Generate deterministic Green/Yellow/Red Traffic-Light Report Card."""

    def _growing() -> dict[str, str]:
        if revenue_growth_pct is None:
            return {"status": "yellow", "summary": "Revenue growth data pending."}
        if revenue_growth_pct >= 10.0:
            return {"status": "green", "summary": f"Sales grew {revenue_growth_pct:.1f}% YoY (healthy expansion)."}
        if revenue_growth_pct >= 2.0:
            return {"status": "yellow", "summary": f"Modest {revenue_growth_pct:.1f}% YoY sales growth."}
        return {"status": "red", "summary": f"Slow or shrinking sales ({revenue_growth_pct:.1f}% YoY)."}

    def _profitable() -> dict[str, str]:
        if operating_margin_pct is None:
            return {"status": "yellow", "summary": "Profitability data pending."}
        if operating_margin_pct >= 15.0:
            return {"status": "green", "summary": f"Strong {operating_margin_pct:.1f}% operating margin."}
        if operating_margin_pct >= 5.0:
            return {"status": "yellow", "summary": f"Positive but thin {operating_margin_pct:.1f}% margin."}
        return {"status": "red", "summary": f"Low or negative margin ({operating_margin_pct:.1f}%)."}

    def _safe_debt() -> dict[str, str]:
        if debt_to_equity is None:
            return {"status": "yellow", "summary": "Balance sheet debt ratio pending."}
        if debt_to_equity <= 1.0:
            return {"status": "green", "summary": f"Conservative debt-to-equity ({debt_to_equity:.2f}x)."}
        if debt_to_equity <= 2.2:
            return {"status": "yellow", "summary": f"Manageable leverage ({debt_to_equity:.2f}x D/E)."}
        return {"status": "red", "summary": f"Elevated debt load ({debt_to_equity:.2f}x D/E)."}

    def _fair_price() -> dict[str, str]:
        if pe_ratio is None or pe_ratio <= 0:
            return {"status": "red", "summary": "No positive P/E ratio (unprofitable or unavailable)."}
        benchmark = sector_pe if sector_pe and sector_pe > 0 else 25.0
        ratio = pe_ratio / benchmark
        if ratio <= 1.05:
            return {"status": "green", "summary": f"P/E {pe_ratio:.1f}x is in line or cheaper than peers ({benchmark:.1f}x)."}
        if ratio <= 1.45:
            return {"status": "yellow", "summary": f"P/E {pe_ratio:.1f}x trades at a moderate premium to peers ({benchmark:.1f}x)."}
        return {"status": "red", "summary": f"P/E {pe_ratio:.1f}x is stretched vs peers ({benchmark:.1f}x)."}

    return {
        "growing": _growing(),
        "profitable": _profitable(),
        "safe_debt": _safe_debt(),
        "fair_price": _fair_price(),
    }


def compute_tax_timer(purchase_date: date, as_of: date | None = None) -> dict[str, Any]:
    """IRS-accurate long-term capital gains holding clock (leap-year safe, SQL/JS parity).

    IRS Pub 550 requires holding MORE than 1 full calendar year (strictly after the
    1-year calendar anniversary: e.g. Mar 1, 2027 -> eligible Mar 2, 2028;
    Feb 29, 2028 -> anniversary Feb 28, 2029 -> eligible Mar 1, 2029, matching
    PostgreSQL `(purchase_date + INTERVAL '1 year')::date`).
    """
    reference = as_of or date.today()
    days_held = max(0, (reference - purchase_date).days)
    # 1-year calendar anniversary (Feb 29 -> Feb 28 in non-leap years so Mar 1 is long-term)
    try:
        anniversary = date(purchase_date.year + 1, purchase_date.month, purchase_date.day)
    except ValueError:
        anniversary = date(purchase_date.year + 1, 2, 28)
    eligible_date = anniversary + timedelta(days=1)
    is_long_term = reference >= eligible_date
    days_remaining = 0 if is_long_term else max(1, (eligible_date - reference).days)
    return {
        "days_held": days_held,
        "days_remaining": days_remaining,
        "is_long_term": is_long_term,
        "eligible_date": eligible_date.isoformat(),
    }


def compute_position_pnl(shares: float, entry_price: float, current_price: float) -> dict[str, float]:
    """Deterministic dollar and percentage P&L for a position."""
    cost_basis = shares * entry_price
    market_value = shares * current_price
    unrealized_pnl = market_value - cost_basis
    pnl_pct = (unrealized_pnl / cost_basis * 100.0) if cost_basis > 0 else 0.0
    return {
        "cost_basis": round(cost_basis, 2),
        "market_value": round(market_value, 2),
        "unrealized_pnl": round(unrealized_pnl, 2),
        "pnl_pct": round(pnl_pct, 2),
    }


def compute_risk_reward(
    entry_price: float,
    profit_target_pct: float = 15.0,
    stop_loss_pct: float = 8.0,
) -> dict[str, float]:
    """Deterministic target price, stop price, and risk-to-reward ratio."""
    target_price = round(entry_price * (1.0 + profit_target_pct / 100.0), 4)
    stop_price = round(entry_price * (1.0 - abs(stop_loss_pct) / 100.0), 4)
    reward = max(0.0, target_price - entry_price)
    risk = max(0.0001, entry_price - stop_price)
    return {
        "target_price": target_price,
        "stop_price": stop_price,
        "risk_reward_ratio": round(reward / risk, 2),
    }


def derive_sub_scores_from_metrics(
    *,
    revenue_growth_pct: float | None,
    operating_margin_pct: float | None,
    debt_to_equity: float | None,
    rsi_14: float | None,
    last_price: float | None,
    ma_50: float | None,
    ma_200: float | None,
    pe_ratio: float | None,
    sector_pe: float | None = 25.0,
    catalyst_count_14d: int = 0,
) -> dict[str, float]:
    """Convert raw financial & technical metrics into deterministic 0-100 sub-scores."""
    # Fundamentals (growth + margin + balance sheet)
    f_pts = 50.0
    if revenue_growth_pct is not None:
        f_pts += max(-20.0, min(25.0, revenue_growth_pct * 1.2))
    if operating_margin_pct is not None:
        f_pts += max(-20.0, min(20.0, (operating_margin_pct - 5.0) * 0.8))
    if debt_to_equity is not None:
        f_pts += 10.0 if debt_to_equity <= 1.0 else (-10.0 if debt_to_equity > 2.2 else 0.0)

    # Technicals (trend above 50/200 MA + RSI sweet spot 35-65)
    t_pts = 50.0
    if last_price and ma_50:
        t_pts += 15.0 if last_price >= ma_50 else -10.0
    if last_price and ma_200:
        t_pts += 15.0 if last_price >= ma_200 else -15.0
    if rsi_14 is not None:
        if 35.0 <= rsi_14 <= 60.0:
            t_pts += 15.0
        elif rsi_14 < 35.0:
            t_pts += 20.0  # oversold dip opportunity
        elif rsi_14 > 75.0:
            t_pts -= 20.0  # overheated

    # Valuation vs peer P/E
    v_pts = 50.0
    if pe_ratio is not None and pe_ratio > 0:
        bench = sector_pe if sector_pe and sector_pe > 0 else 25.0
        ratio = pe_ratio / bench
        if ratio <= 0.85:
            v_pts = 90.0
        elif ratio <= 1.05:
            v_pts = 75.0
        elif ratio <= 1.35:
            v_pts = 55.0
        elif ratio <= 1.75:
            v_pts = 35.0
        else:
            v_pts = 20.0
    elif pe_ratio is not None and pe_ratio <= 0:
        v_pts = 25.0

    # News base score (catalysts boost up to 100; urgent risks deducted in calculate_conviction_score)
    n_pts = _clamp(70.0 + catalyst_count_14d * 10.0)

    return {
        "fundamentals_score": round(_clamp(f_pts), 2),
        "technicals_score": round(_clamp(t_pts), 2),
        "valuation_score": round(_clamp(v_pts), 2),
        "news_score": round(n_pts, 2),
    }
