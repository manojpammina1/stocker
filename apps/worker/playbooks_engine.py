"""Deterministic Historical Earnings Playbook, Next-Day Range & 12-Month Seasonality Engine.

Hard Constraint #4: All statistical probabilities, earnings reactions, expected move bands,
and 12-month seasonality rankings are computed deterministically in Python—NEVER via LLM prompts.
"""

from __future__ import annotations

import bisect
from collections import defaultdict
from datetime import date
from typing import Any

from scoring_engine import compute_moving_averages, compute_rsi_14

MONTH_LABELS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
]


def _clamp(value: float, low: float = 0.0, high: float = 100.0) -> float:
    return max(low, min(high, value))


def _pct(start: float, end: float) -> float:
    if start <= 0:
        return 0.0
    return ((end - start) / start) * 100.0


def compute_earnings_playbook(
    bars: list[dict[str, Any]],
    earnings_events: list[dict[str, Any]],
    max_quarters: int = 8,
) -> dict[str, Any]:
    """Compute historical Pre-Earnings Drift (T-5d->T0), Next-Day Jump (T0->T+1),
    and T-2d->T+2d swing window returns from real historical OHLCV bars + earnings dates.
    """
    if len(bars) < 20 or not earnings_events:
        return {
            "quarters_analyzed": 0,
            "pre_5d_avg_pct": None,
            "pre_5d_win_rate": None,
            "next_day_avg_pct": None,
            "next_day_win_rate": None,
            "best_next_day_pct": None,
            "worst_next_day_pct": None,
            "window_2d_avg_pct": None,
            "window_2d_win_rate": None,
            "worst_window_2d_pct": None,
            "suggested_approach": "Insufficient historical earnings data",
            "quarters": [],
        }

    ordered = sorted(bars, key=lambda b: str(b["date"]))
    dates = [str(b["date"])[:10] for b in ordered]
    closes = [float(b["close"]) for b in ordered]
    latest_bar_date = dates[-1]

    # Deduplicate and keep past earnings dates within our bar window
    seen_dates: set[str] = set()
    valid_events: list[dict[str, Any]] = []
    for ev in earnings_events:
        raw_d = str(ev.get("date") or ev.get("period") or "")[:10]
        if not raw_d or raw_d in seen_dates or raw_d > latest_bar_date:
            continue
        if raw_d < dates[0]:
            continue
        seen_dates.add(raw_d)
        valid_events.append({**ev, "date": raw_d})

    # Most recent first, capped to max_quarters
    valid_events.sort(key=lambda e: e["date"], reverse=True)

    quarters: list[dict[str, Any]] = []
    for ev in valid_events:
        if len(quarters) >= max_quarters:
            break
        ev_date = ev["date"]
        idx = bisect.bisect_left(dates, ev_date)
        if idx >= len(dates):
            continue
        # Ensure we have at least 5 trading days before and 2 trading days after
        if idx < 5 or idx + 2 >= len(closes):
            continue

        pre_5d = round(_pct(closes[idx - 5], closes[idx]), 2)
        next_day = round(_pct(closes[idx], closes[idx + 1]), 2)
        window_2d = round(_pct(closes[idx - 2], closes[idx + 2]), 2)

        surprise_pct = ev.get("surprise_pct")
        if surprise_pct is None and ev.get("eps_actual") is not None and ev.get("eps_estimated"):
            est = float(ev["eps_estimated"])
            if abs(est) > 1e-6:
                surprise_pct = round(((float(ev["eps_actual"]) - est) / abs(est)) * 100.0, 2)

        quarters.append(
            {
                "date": ev_date,
                "eps_actual": ev.get("eps_actual"),
                "eps_estimated": ev.get("eps_estimated"),
                "surprise_pct": round(float(surprise_pct), 2) if surprise_pct is not None else None,
                "pre_5d_pct": pre_5d,
                "next_day_pct": next_day,
                "window_2d_pct": window_2d,
            }
        )

    if not quarters:
        return {
            "quarters_analyzed": 0,
            "pre_5d_avg_pct": None,
            "pre_5d_win_rate": None,
            "next_day_avg_pct": None,
            "next_day_win_rate": None,
            "best_next_day_pct": None,
            "worst_next_day_pct": None,
            "window_2d_avg_pct": None,
            "window_2d_win_rate": None,
            "worst_window_2d_pct": None,
            "suggested_approach": "Insufficient historical earnings data",
            "quarters": [],
        }

    n = len(quarters)
    pre_vals = [q["pre_5d_pct"] for q in quarters]
    next_vals = [q["next_day_pct"] for q in quarters]
    win2_vals = [q["window_2d_pct"] for q in quarters]

    pre_avg = round(sum(pre_vals) / n, 2)
    pre_win = round((sum(1 for v in pre_vals if v > 0) / n) * 100.0, 1)
    next_avg = round(sum(next_vals) / n, 2)
    next_win = round((sum(1 for v in next_vals if v > 0) / n) * 100.0, 1)
    win2_avg = round(sum(win2_vals) / n, 2)
    win2_win = round((sum(1 for v in win2_vals if v > 0) / n) * 100.0, 1)
    best_next = round(max(next_vals), 2)
    worst_next = round(min(next_vals), 2)
    worst_win2 = round(min(win2_vals), 2)

    if pre_win >= 60.0 and pre_avg >= 1.0 and worst_next <= -5.0:
        approach = "Pre-Earnings Run-Up (Exit Before Call to Avoid Overnight Gap)"
    elif win2_win >= 65.0 and win2_avg >= 2.0:
        approach = "Historically Positive T-2d -> T+2d Window (Use Small Size; Overnight Gap Risk)"
    elif next_win <= 40.0 and next_avg < 0:
        approach = "High Post-Earnings Drop Risk (Wait Until After Call)"
    elif pre_win >= 65.0 and pre_avg > 0.5:
        approach = "Steady Pre-Earnings Drift (T-5d -> T-0 Historically Favored)"
    else:
        approach = "Mixed / Coin-Flip Around Earnings — Test in Sandbox First"

    return {
        "quarters_analyzed": n,
        "pre_5d_avg_pct": pre_avg,
        "pre_5d_win_rate": pre_win,
        "next_day_avg_pct": next_avg,
        "next_day_win_rate": next_win,
        "best_next_day_pct": best_next,
        "worst_next_day_pct": worst_next,
        "window_2d_avg_pct": win2_avg,
        "window_2d_win_rate": win2_win,
        "worst_window_2d_pct": worst_win2,
        "suggested_approach": approach,
        "quarters": quarters,
    }


def _rsi_bucket(rsi: float) -> tuple[str, float, float]:
    if rsi < 35.0:
        return ("Oversold Pullback (RSI < 35)", 0.0, 35.0)
    if rsi < 50.0:
        return ("Cooling / Dip Zone (RSI 35–50)", 35.0, 50.0)
    if rsi < 65.0:
        return ("Healthy Uptrend (RSI 50–65)", 50.0, 65.0)
    return ("Hot / Extended (RSI >= 65)", 65.0, 101.0)


def compute_next_day_model(
    bars: list[dict[str, Any]],
    current_rsi: float | None = None,
) -> dict[str, Any]:
    """Compute typical 1-day expected swing band and 5-year historical RSI setup backtest."""
    if len(bars) < 25:
        return {
            "typical_daily_move_pct": None,
            "expected_low": None,
            "expected_high": None,
            "setup_label": "Insufficient price history",
            "sample_count": 0,
            "next_1d_avg_pct": None,
            "next_1d_win_rate": None,
            "next_5d_avg_pct": None,
            "next_5d_win_rate": None,
        }

    ordered = sorted(bars, key=lambda b: str(b["date"]))
    closes = [float(b["close"]) for b in ordered]
    last_close = closes[-1]

    # Mean absolute daily move over last 14 trading days
    recent_moves = [
        abs(_pct(closes[i - 1], closes[i]))
        for i in range(max(1, len(closes) - 14), len(closes))
    ]
    typical_move = round(sum(recent_moves) / len(recent_moves), 2) if recent_moves else 1.5
    expected_low = round(last_close * (1.0 - typical_move / 100.0), 2)
    expected_high = round(last_close * (1.0 + typical_move / 100.0), 2)

    rsi_now = current_rsi if current_rsi is not None else compute_rsi_14(closes)
    if rsi_now is None:
        rsi_now = 50.0
    label, low_b, high_b = _rsi_bucket(rsi_now)

    # Historical setup backtest across all bars (step by 5 days when matched to avoid overlapping windows)
    next_1d_returns: list[float] = []
    next_5d_returns: list[float] = []
    i = 20
    limit = len(closes) - 6
    while i <= limit:
        window_rsi = compute_rsi_14(closes[i - 20 : i + 1])
        if window_rsi is not None and low_b <= window_rsi < high_b:
            next_1d_returns.append(_pct(closes[i], closes[i + 1]))
            next_5d_returns.append(_pct(closes[i], closes[i + 5]))
            i += 5  # non-overlapping 5-day samples
        else:
            i += 1

    samples = len(next_5d_returns)
    if samples == 0:
        return {
            "typical_daily_move_pct": typical_move,
            "expected_low": expected_low,
            "expected_high": expected_high,
            "setup_label": label,
            "sample_count": 0,
            "next_1d_avg_pct": None,
            "next_1d_win_rate": None,
            "next_5d_avg_pct": None,
            "next_5d_win_rate": None,
        }

    return {
        "typical_daily_move_pct": typical_move,
        "expected_low": expected_low,
        "expected_high": expected_high,
        "setup_label": label,
        "sample_count": samples,
        "next_1d_avg_pct": round(sum(next_1d_returns) / samples, 2),
        "next_1d_win_rate": round((sum(1 for r in next_1d_returns if r > 0) / samples) * 100.0, 1),
        "next_5d_avg_pct": round(sum(next_5d_returns) / samples, 2),
        "next_5d_win_rate": round((sum(1 for r in next_5d_returns if r > 0) / samples) * 100.0, 1),
    }


def compute_monthly_seasonality(
    bars: list[dict[str, Any]],
    reference_month: int | None = None,
) -> dict[str, Any]:
    """Compute 12-month (Jan–Dec) average monthly return & win rate from 5-year daily closes."""
    ref_m = reference_month or date.today().month
    next_m = 1 if ref_m == 12 else ref_m + 1

    if len(bars) < 40:
        return {
            "months": [
                {"month": m, "label": MONTH_LABELS[m - 1], "avg_pct": 0.0, "win_rate": 0.0, "samples": 0}
                for m in range(1, 13)
            ],
            "positive_months_count": 0,
            "best_months": [],
            "weak_months": [],
            "current_month_label": MONTH_LABELS[ref_m - 1],
            "current_month_avg_pct": 0.0,
            "current_month_win_rate": 0.0,
            "next_month_label": MONTH_LABELS[next_m - 1],
            "next_month_avg_pct": 0.0,
            "next_month_win_rate": 0.0,
        }

    ordered = sorted(bars, key=lambda b: str(b["date"]))
    # Capture last close of each (year, month)
    month_end_closes: list[tuple[int, int, float]] = []
    cur_ym: tuple[int, int] | None = None
    cur_close = 0.0
    for b in ordered:
        d_str = str(b["date"])[:10]
        yr = int(d_str[0:4])
        mo = int(d_str[5:7])
        val = float(b["close"])
        if cur_ym is None:
            cur_ym = (yr, mo)
            cur_close = val
        elif (yr, mo) == cur_ym:
            cur_close = val
        else:
            month_end_closes.append((cur_ym[0], cur_ym[1], cur_close))
            cur_ym = (yr, mo)
            cur_close = val
    if cur_ym is not None:
        month_end_closes.append((cur_ym[0], cur_ym[1], cur_close))

    returns_by_month: dict[int, list[float]] = defaultdict(list)
    for idx in range(1, len(month_end_closes)):
        _prev_y, _prev_m, prev_c = month_end_closes[idx - 1]
        _y, m, close_val = month_end_closes[idx]
        if prev_c > 0:
            returns_by_month[m].append(_pct(prev_c, close_val))

    months_summary: list[dict[str, Any]] = []
    for m in range(1, 13):
        vals = returns_by_month.get(m, [])
        if vals:
            avg_pct = round(sum(vals) / len(vals), 2)
            win_rate = round((sum(1 for v in vals if v > 0) / len(vals)) * 100.0, 1)
        else:
            avg_pct = 0.0
            win_rate = 0.0
        months_summary.append(
            {
                "month": m,
                "label": MONTH_LABELS[m - 1],
                "avg_pct": avg_pct,
                "win_rate": win_rate,
                "samples": len(vals),
            }
        )

    positive_count = sum(1 for row in months_summary if row["avg_pct"] > 0)
    ranked_months = sorted(months_summary, key=lambda r: r["avg_pct"], reverse=True)
    best_months = [r["label"] for r in ranked_months[:3] if r["samples"] > 0]
    weak_months = [r["label"] for r in ranked_months[-2:] if r["samples"] > 0]

    cur_row = months_summary[ref_m - 1]
    nxt_row = months_summary[next_m - 1]

    return {
        "months": months_summary,
        "positive_months_count": positive_count,
        "best_months": best_months,
        "weak_months": weak_months,
        "current_month_label": cur_row["label"],
        "current_month_avg_pct": cur_row["avg_pct"],
        "current_month_win_rate": cur_row["win_rate"],
        "next_month_label": nxt_row["label"],
        "next_month_avg_pct": nxt_row["avg_pct"],
        "next_month_win_rate": nxt_row["win_rate"],
    }


def classify_season_bucket(
    sector: str,
    positive_months_count: int,
    best_months: list[str],
    return_5y_pct: float,
) -> str:
    """Deterministically assign an easy-to-browse seasonal bucket."""
    top_month = best_months[0] if best_months else ""
    sec_low = sector.lower()

    if any(k in sec_low for k in ("precious", "treasury", "defense", "geopolitical", "crisis", "bond", "gold", "silver")):
        return "crisis_hedge"
    if positive_months_count >= 9 and return_5y_pct >= 40:
        return "all_year_core"
    if "semi" in sec_low or "ai" in sec_low or "cloud" in sec_low:
        return "ai_momentum"
    if top_month in ("Jan", "Feb", "Mar"):
        return "q1_jan_winner"
    if top_month in ("Apr", "May"):
        return "spring_growth"
    if top_month in ("Jun", "Jul", "Aug") or "travel" in sec_low or "energy" in sec_low:
        return "summer_travel"
    if top_month in ("Oct", "Nov", "Dec") or "retail" in sec_low:
        return "q4_holiday"
    if "staples" in sec_low or "health" in sec_low or "utilit" in sec_low or "etf" in sec_low:
        return "defensive_hedge"
    return "all_year_core"


BROAD_CORE_ETFS = {"SPY", "VOO", "VTI", "QQQ", "QQQM", "VXUS", "SCHD"}


def classify_market_regime(
    *,
    spy_price: float | None,
    spy_ma_200: float | None = None,
    spy_high_52w: float | None = None,
) -> dict[str, Any]:
    """Deterministic Price-Action Systemic Crash Regime detector (2008 Housing / 2020 COVID / 2022).

    Price breaks the 200-day MA and drawdown thresholds BEFORE headlines admit a bear market
    (Meb Faber Tactical Asset Allocation framework).
    """
    price = float(spy_price or 0.0)
    ma200 = float(spy_ma_200) if spy_ma_200 and float(spy_ma_200) > 0 else None
    high52 = float(spy_high_52w) if spy_high_52w and float(spy_high_52w) > 0 else None

    dd_pct = round(((price - high52) / high52) * 100.0, 2) if (price > 0 and high52) else 0.0
    below_ma200 = bool(price > 0 and ma200 and price < ma200)

    if dd_pct <= -20.0:
        return {
            "regime": "systemic_crash",
            "label": "SYSTEMIC CRASH / BEAR MARKET (2008-COVID ZONE)",
            "drawdown_pct": dd_pct,
            "below_ma200": below_ma200,
            "action_summary": (
                "Contrarian Wealth Zone: SPY is down >= 20% from its 52W high. NEVER panic-sell Core ETFs — "
                "keep monthly Core buys running and deploy saved SGOV cash bunker back into VOO/quality stocks "
                "in 3 staged tranches (-20%, -30%, -40% or when SPY reclaims its 50-MA)."
            ),
        }

    if below_ma200 or dd_pct <= -10.0:
        return {
            "regime": "correction",
            "label": "CORRECTION / EARLY WARNING (PRICE ACTION ALERT)",
            "drawdown_pct": dd_pct,
            "below_ma200": below_ma200,
            "action_summary": (
                "Price Action Caught It First: SPY broke below its 200-day MA or -10% drawdown. "
                "Keep auto-buying Core ETFs cheap, PAUSE new Satellite stock buys, park 30% Satellite cash "
                "in SGOV T-Bills or top positive-momentum hedge, and honor -15% trailing stops."
            ),
        }

    return {
        "regime": "bull",
        "label": "BULL REGIME (NORMAL 70/30 PLAN)",
        "drawdown_pct": dd_pct,
        "below_ma200": below_ma200,
        "action_summary": (
            "Healthy Trend: SPY is above its 200-day MA and within 10% of 52W highs. "
            "Run your full 70% Diversified Core + 30% Top Filtered Satellites monthly plan."
        ),
    }


def compute_urgent_risk_action_signal(
    *,
    symbol: str,
    severity_score: int,
    headline: str,
    ticker_metrics: dict[str, Any] | None = None,
    hedge_rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Deterministic model action & hedge rotation signal for urgent risk alerts (Hard Constraint #4).

    Never uses LLM guesswork — ranks live crisis hedges (GLD, SLV, SGOV, TLT, ITA, LMT) strictly
    by 12–1 Month Momentum + healthy RSI (<= 70) and combines with Core-Satellite discipline.
    """
    clean = symbol.strip().upper()
    metrics = ticker_metrics or {}
    mom = metrics.get("momentum_12_1_pct")
    rsi = metrics.get("rsi_14")
    conviction = metrics.get("conviction_score")

    # Rank live hedge candidates deterministically (prefer positive 12–1 Mom & non-overheated RSI <= 70)
    ranked_hedges: list[tuple[float, dict[str, Any]]] = []
    for row in hedge_rows or []:
        h_sym = str(row.get("symbol") or "").upper()
        if not h_sym or h_sym == clean:
            continue
        h_mom = float(row.get("momentum_12_1_pct") or 0.0)
        h_rsi = float(row.get("rsi_14") or 50.0)
        # Penalize overheated chasing (RSI > 70); reward steady T-Bills (SGOV) as fallback bunker
        overheat_penalty = max(0.0, (h_rsi - 70.0) * 3.0)
        bunker_floor = 12.0 if h_sym == "SGOV" else 0.0
        score = max(bunker_floor, h_mom) - overheat_penalty
        ranked_hedges.append((score, row))

    ranked_hedges.sort(key=lambda pair: pair[0], reverse=True)
    top_hedge = ranked_hedges[0][1] if ranked_hedges else None
    second_hedge = ranked_hedges[1][1] if len(ranked_hedges) > 1 else None

    def _fmt_hedge(row: dict[str, Any] | None) -> str:
        if not row:
            return "SGOV (0–3M T-Bills)"
        hs = str(row.get("symbol")).upper()
        hm = row.get("momentum_12_1_pct")
        hr = row.get("rsi_14")
        parts: list[str] = []
        if hm is not None:
            parts.append(f"12–1 Mom {float(hm):+.1f}%")
        if hr is not None:
            parts.append(f"RSI {float(hr):.0f}")
        meta = f" ({', '.join(parts)})" if parts else ""
        return f"{hs}{meta}"

    hedge_desc = _fmt_hedge(top_hedge)
    alt_desc = _fmt_hedge(second_hedge) if second_hedge else "SGOV (0–3M T-Bills)"
    top_hedge_sym = str(top_hedge["symbol"]).upper() if top_hedge else "SGOV"

    hl_low = headline.lower()
    is_geopolitical = any(
        w in hl_low
        for w in ("war", "attack", "strike", "missile", "invasion", "tariff", "deficit", "sanction", "conflict", "oil", "iran", "cuba", "china", "russia")
    )

    if clean in BROAD_CORE_ETFS:
        if is_geopolitical or severity_score >= 8:
            action_label = f"HOLD CORE {clean} · HEDGE NEW CASH IN {top_hedge_sym}"
            action_note = (
                f"Model Signal ({action_label}): Contrarian Check — scary geopolitical headlines often "
                f"mark short-term retail panic bottoms (price action moves first; verify SPY vs 200-MA). "
                f"Do NOT panic-sell long-term Core {clean}. If hedging near-term volatility, route defensive "
                f"cash or trim overheated satellites into {hedge_desc} or {alt_desc}."
            )
        else:
            action_label = f"HOLD CORE {clean} · MONITOR HEDGE ({top_hedge_sym})"
            action_note = (
                f"Model Signal ({action_label}): Keep Core {clean} intact; monitor {hedge_desc} "
                f"if broad market breaks below its 50-day MA."
            )
    else:
        weak_trend = (mom is not None and float(mom) < 0) or (
            conviction is not None and float(conviction) < 45
        )
        if severity_score >= 8 and weak_trend:
            action_label = f"REVIEW TO SELL / TRIM {clean} → ROTATE TO {top_hedge_sym}"
            action_note = (
                f"Model Signal ({action_label}): High-severity risk ({severity_score}/10) with weakening trend "
                f"— review thesis immediately; consider trimming/exiting {clean} (respecting 366d tax/wash-sale rules) "
                f"and rotating proceeds into {hedge_desc} or Core ETFs."
            )
        elif severity_score >= 8:
            action_label = f"TRIM / TIGHTEN STOP (-15%) ON {clean} · HEDGE {top_hedge_sym}"
            action_note = (
                f"Model Signal ({action_label}): High-severity headline on {clean}. Tighten trailing stop "
                f"to -15% off peak and park new cash in {hedge_desc} until dust settles."
            )
        else:
            action_label = f"HOLD & WATCH {clean} · TIGHTEN STOP (-15%)"
            action_note = (
                f"Model Signal ({action_label}): Monitor {clean} closely; avoid adding new shares until "
                f"risk clears (defensive alternative: {hedge_desc})."
            )

    return {
        "action_label": action_label,
        "recommended_hedge": top_hedge_sym,
        "action_note": action_note,
        "educational_only": True,
    }


def compute_momentum_12_1(bars: list[dict[str, Any]]) -> float | None:
    """Academic 12–1 Month Momentum (Jegadeesh & Titman, 1993).

    Computes trailing 12-month return (~252 trading days) SKIPPING the most recent 1 month
    (~21 trading days) to avoid short-term overheated pullbacks.
    """
    if len(bars) < 60:
        return None
    ordered = sorted(bars, key=lambda b: str(b["date"]))
    closes = [float(b["close"]) for b in ordered]
    skip_1m_idx = max(0, len(closes) - 22)
    start_12m_idx = max(0, len(closes) - 252)
    if skip_1m_idx <= start_12m_idx:
        return None
    return round(_pct(closes[start_12m_idx], closes[skip_1m_idx]), 2)


def compute_90d_stress_test(
    bars: list[dict[str, Any]],
    typical_daily_move_pct: float | None = None,
) -> dict[str, Any]:
    """Deterministic rolling 63-trading-day (~90 calendar day) historical stress test.

    Computes median/expected 90d return, worst 5Y 90d drawdown, 90d win rate,
    and realistic spread/slippage friction cost on a $100 round-trip trade.
    """
    ordered = sorted(bars, key=lambda b: str(b["date"]))
    closes = [float(b["close"]) for b in ordered]
    window = 63  # ~90 calendar days = ~63 US trading days

    if len(closes) < window + 5:
        # M4: Never fabricate 90d return/drawdown/win-rate when insufficient history exists
        return {
            "expected_90d_return_pct": None,
            "stress_worst_90d_pct": None,
            "stress_win_rate_90d": None,
            "est_cost_100_usd": 0.15,
            "samples_90d": 0,
        }

    # Sample every 5 trading days across full 5Y history for clean, fast stress distribution
    returns_90d = [
        _pct(closes[i], closes[i + window])
        for i in range(0, len(closes) - window, 5)
    ]
    returns_sorted = sorted(returns_90d)
    mid = len(returns_sorted) // 2
    median_90d = (
        returns_sorted[mid]
        if len(returns_sorted) % 2 == 1
        else (returns_sorted[mid - 1] + returns_sorted[mid]) / 2.0
    )
    avg_90d = sum(returns_90d) / len(returns_90d)
    # Blend median & average so a single extreme year doesn't distort expectations
    expected_90d = round(0.6 * median_90d + 0.4 * avg_90d, 2)
    worst_90d = round(min(returns_90d), 2)
    win_rate_90d = round((sum(1 for r in returns_90d if r > 0) / len(returns_90d)) * 100.0, 1)

    # Realistic commission-free broker friction (bid-ask spread + SEC fee) on $100 round-trip
    vol = typical_daily_move_pct if typical_daily_move_pct is not None else 1.5
    est_cost_100 = round(min(0.45, max(0.06, 0.05 + vol * 0.04)), 2)

    return {
        "expected_90d_return_pct": expected_90d,
        "stress_worst_90d_pct": worst_90d,
        "stress_win_rate_90d": win_rate_90d,
        "est_cost_100_usd": est_cost_100,
        "samples_90d": len(returns_90d),
    }


def derive_hold_time_and_reason(
    *,
    bucket: str,
    positive_months_count: int,
    best_months: list[str],
    next_month_label: str,
    next_month_avg_pct: float,
    next_month_win_rate: float,
    above_ma50: bool,
    above_ma200: bool,
    rsi_14: float | None,
    stress_win_rate_90d: float | None,
    expected_90d_return_pct: float | None,
    playbook: dict[str, Any],
) -> tuple[int, str, str]:
    """Deterministically assign approximate hold window and data-backed buy rationale."""
    reasons: list[str] = []

    if positive_months_count >= 9:
        reasons.append(f"all-year compounder ({positive_months_count}/12 months positive)")
    elif best_months:
        reasons.append(f"strong seasonal windows ({', '.join(best_months[:2])})")

    if next_month_avg_pct >= 2.0 and next_month_win_rate >= 60.0:
        reasons.append(
            f"{next_month_label} seasonal tailwind ({next_month_avg_pct:+.1f}% avg, {next_month_win_rate:.0f}% win rate)"
        )

    if above_ma50 and above_ma200:
        reasons.append("uptrend confirmed above 50 & 200 MA")
    elif above_ma200:
        reasons.append("long-term trend intact above 200 MA")

    if rsi_14 is not None:
        if 35.0 <= rsi_14 <= 64.0:
            reasons.append(f"healthy entry RSI ({rsi_14:.0f}, not overheated)")
        elif rsi_14 < 35.0:
            reasons.append(f"oversold dip setup (RSI {rsi_14:.0f})")

    if stress_win_rate_90d is not None and stress_win_rate_90d >= 68.0:
        reasons.append(f"{stress_win_rate_90d:.0f}% historical 90d win rate")

    if playbook.get("quarters_analyzed", 0) >= 3 and (playbook.get("pre_5d_win_rate") or 0) >= 65.0:
        reasons.append(f"pre-earnings drift up {playbook['pre_5d_win_rate']:.0f}% of quarters")

    # Deterministic hold duration selection
    if next_month_avg_pct >= 3.0 and next_month_win_rate >= 65.0 and positive_months_count < 9:
        hold_days = 30
        hold_label = f"30d · {next_month_label} Seasonal Window"
    elif bucket == "all_year_core" or (
        positive_months_count >= 9 and stress_win_rate_90d is not None and stress_win_rate_90d >= 65.0
    ):
        hold_days = 90
        hold_label = "60–90d · All-Year Core Trend"
    elif bucket == "ai_momentum" or (rsi_14 is not None and rsi_14 < 40.0):
        hold_days = 60
        hold_label = "45–60d · Momentum / Dip Swing"
    elif expected_90d_return_pct is not None:
        hold_days = 60
        hold_label = f"60–90d · Seasonal & Trend ({expected_90d_return_pct:+.1f}% est)"
    else:
        hold_days = 60
        hold_label = "60–90d · Early History / Limited Data"

    if not reasons:
        if expected_90d_return_pct is not None:
            reasons.append(f"balanced risk/reward with {expected_90d_return_pct:+.1f}% historical 90d avg")
        else:
            reasons.append("limited trading history — monitor in paper sandbox before sizing")

    buy_reason = "; ".join(reasons[:4]).capitalize() + "."
    return hold_days, hold_label, buy_reason


def score_seasonal_candidate(
    symbol: str,
    company_name: str,
    sector: str,
    bars: list[dict[str, Any]],
    earnings_events: list[dict[str, Any]] | None = None,
    next_earnings_date: str | None = None,
    reference_month: int | None = None,
    superinvestor_names: list[str] | None = None,
) -> dict[str, Any]:
    """Deterministically score a stock for the Top 50 All-Year & Seasonal Discovery Screener."""
    ordered = sorted(bars, key=lambda b: str(b["date"]))
    closes = [float(b["close"]) for b in ordered]
    last_price = round(closes[-1], 4) if closes else 0.0
    change_1d_pct = round(_pct(closes[-2], closes[-1]), 2) if len(closes) >= 2 else 0.0
    # M4: Never fabricate 1Y or 5Y returns from short IPO histories
    return_1y_pct: float | None = (
        round(_pct(closes[-252], closes[-1]), 2)
        if len(closes) >= 252
        else (round(_pct(closes[0], closes[-1]), 2) if len(closes) >= 200 else None)
    )
    return_5y_pct: float | None = (
        round(_pct(closes[0], closes[-1]), 2) if len(closes) >= 500 else None
    )
    momentum_12_1 = compute_momentum_12_1(ordered)
    si_names = list(superinvestor_names or [])
    si_count = len(si_names)

    rsi_14 = compute_rsi_14(closes)
    mas = compute_moving_averages(closes)
    seasonality = compute_monthly_seasonality(ordered, reference_month=reference_month)
    next_day = compute_next_day_model(ordered, current_rsi=rsi_14)
    playbook = compute_earnings_playbook(ordered, earnings_events or [])
    stress = compute_90d_stress_test(ordered, typical_daily_move_pct=next_day["typical_daily_move_pct"])

    # 35% All-Year Consistency (positive months + 5Y durability when available)
    pos_months = seasonality["positive_months_count"]
    durability_bonus = _clamp(return_5y_pct / 5.0, -10.0, 30.0) if return_5y_pct is not None else 0.0
    consistency_sub = _clamp((pos_months / 12.0) * 70.0 + durability_bonus)

    # 25% Current + Next Month Seasonal Edge
    near_avg = (seasonality["current_month_avg_pct"] + seasonality["next_month_avg_pct"]) / 2.0
    near_win = (seasonality["current_month_win_rate"] + seasonality["next_month_win_rate"]) / 2.0
    seasonal_sub = _clamp(40.0 + near_avg * 6.0 + (near_win - 50.0) * 0.6)

    # 20% Trend Strength (50/200 MA + 1Y return when available)
    above_ma50 = bool(mas["ma_50"] and last_price > mas["ma_50"])
    above_ma200 = bool(mas["ma_200"] and last_price > mas["ma_200"])
    trend_sub = 50.0
    if above_ma50:
        trend_sub += 15.0
    if above_ma200:
        trend_sub += 15.0
    trend_ret_bonus = _clamp(return_1y_pct * 0.5, -20.0, 20.0) if return_1y_pct is not None else 0.0
    trend_sub = _clamp(trend_sub + trend_ret_bonus)

    # 20% Entry RSI Health (sweet spot 40–65)
    rsi_val = rsi_14 if rsi_14 is not None else 50.0
    if 38.0 <= rsi_val <= 64.0:
        entry_sub = 82.0
    elif 30.0 <= rsi_val < 38.0:
        entry_sub = 76.0
    elif 64.0 < rsi_val <= 74.0:
        entry_sub = 60.0
    elif rsi_val > 74.0:
        entry_sub = 38.0
    else:
        entry_sub = 55.0

    all_year_score = round(
        _clamp(
            0.35 * consistency_sub
            + 0.25 * seasonal_sub
            + 0.20 * trend_sub
            + 0.20 * entry_sub
        ),
        2,
    )

    bucket = classify_season_bucket(
        sector,
        pos_months,
        seasonality["best_months"],
        return_5y_pct if return_5y_pct is not None else 0.0,
    )
    best_str = ", ".join(seasonality["best_months"]) if seasonality["best_months"] else "Year-round"
    nxt_lbl = seasonality["next_month_label"]
    nxt_avg = seasonality["next_month_avg_pct"]
    nxt_win = seasonality["next_month_win_rate"]
    ret_5y_label = f"{return_5y_pct:+.0f}%" if return_5y_pct is not None else "N/A (<2yr history)"
    rationale = (
        f"Positive in {pos_months}/12 calendar months (strongest: {best_str}). "
        f"{nxt_lbl} historical avg: {nxt_avg:+.1f}% ({nxt_win:.0f}% win rate); 5Y return: {ret_5y_label}."
    )

    hold_days, hold_label, buy_reason = derive_hold_time_and_reason(
        bucket=bucket,
        positive_months_count=pos_months,
        best_months=seasonality["best_months"],
        next_month_label=nxt_lbl,
        next_month_avg_pct=nxt_avg,
        next_month_win_rate=nxt_win,
        above_ma50=above_ma50,
        above_ma200=above_ma200,
        rsi_14=rsi_14,
        stress_win_rate_90d=stress["stress_win_rate_90d"],
        expected_90d_return_pct=stress["expected_90d_return_pct"],
        playbook=playbook,
    )

    # Automated Price-Action-First + Drawdown Guard + Low-Turnover 13F Tie-Breaker (0-100)
    # ~85% Price Action & Durability (12-1 Mom, Trend/RSI, Consistency, Drawdown Guard) + ~15% 13F/Quality tie-breaker
    mom_val = momentum_12_1 if momentum_12_1 is not None else (return_1y_pct if return_1y_pct is not None else 0.0)
    mom_sub = _clamp(45.0 + mom_val * 1.1)
    # Drawdown Guard: rewards calm compounders (worst 90d >= -18%) and penalizes wild -40%/-50% crashers
    worst_90d = float(stress["stress_worst_90d_pct"]) if stress["stress_worst_90d_pct"] is not None else -20.0
    drawdown_guard = _clamp(100.0 + worst_90d * 1.6, 15.0, 100.0)
    si_bonus = min(100.0, 45.0 + si_count * 20.0)
    quality_momentum_score = round(
        _clamp(
            0.35 * mom_sub
            + 0.25 * consistency_sub
            + 0.20 * ((trend_sub + entry_sub) / 2.0)
            + 0.12 * drawdown_guard
            + 0.08 * si_bonus
        ),
        2,
    )

    factor_scores = {
        "consistency_score": round(consistency_sub, 1),
        "seasonal_score": round(seasonal_sub, 1),
        "trend_score": round(trend_sub, 1),
        "rsi_entry_score": round(entry_sub, 1),
        "above_ma50": above_ma50,
        "above_ma200": above_ma200,
        "est_cost_100_usd": stress["est_cost_100_usd"],
        "samples_90d": stress["samples_90d"],
        "rsi_14": rsi_14,
        "positive_months_count": pos_months,
        "next_month_win_rate": nxt_win,
        "stress_win_rate_90d": stress["stress_win_rate_90d"],
        "all_year_score": all_year_score,
        "season_bucket": bucket,
        "momentum_12_1_pct": momentum_12_1,
        "superinvestor_count": si_count,
        "quality_momentum_score": quality_momentum_score,
    }

    return {
        "symbol": symbol.upper(),
        "company_name": company_name,
        "sector": sector,
        "season_bucket": bucket,
        "last_price": last_price,
        "change_1d_pct": change_1d_pct,
        "return_1y_pct": return_1y_pct,
        "return_5y_pct": return_5y_pct,
        "rsi_14": rsi_14,
        "typical_daily_move_pct": next_day["typical_daily_move_pct"],
        "all_year_score": all_year_score,
        "positive_months_count": pos_months,
        "best_months": seasonality["best_months"],
        "weak_months": seasonality["weak_months"],
        "current_month_avg_pct": seasonality["current_month_avg_pct"],
        "current_month_win_rate": seasonality["current_month_win_rate"],
        "next_month_avg_pct": nxt_avg,
        "next_month_win_rate": nxt_win,
        "next_earnings_date": next_earnings_date,
        "monthly_seasonality": seasonality["months"],
        "earnings_playbook": playbook,
        "rationale": rationale,
        "suggested_hold_days": hold_days,
        "hold_window_label": hold_label,
        "buy_reason": buy_reason,
        "expected_90d_return_pct": stress["expected_90d_return_pct"],
        "stress_worst_90d_pct": stress["stress_worst_90d_pct"],
        "stress_win_rate_90d": stress["stress_win_rate_90d"],
        "momentum_12_1_pct": momentum_12_1,
        "superinvestor_count": si_count,
        "superinvestor_names": si_names,
        "quality_momentum_score": quality_momentum_score,
        "factor_scores": factor_scores,
    }
