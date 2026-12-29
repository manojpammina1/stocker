"""Position monitor checking open virtual_trades and portfolio_lots against live prices.

Fires profit-target and stop-loss alerts via AlertDispatcher and logs to validation_log.
"""

from __future__ import annotations

from datetime import datetime, timezone
import logging
import math
from typing import Any

from alert_dispatcher import ET_TZ, AlertDispatcher, classify_market_session
from db import SupabaseWorkerDB
from playbooks_engine import classify_market_regime
from redaction import redact_exc
from scoring_engine import compute_risk_reward

logger = logging.getLogger(__name__)
RESERVE_SYMBOLS = {"SGOV", "SHV", "BIL", "USFR", "TFLO"}
MAX_EXTENDED_QUOTE_AGE_SECONDS = 2 * 3600
MAX_REGULAR_QUOTE_AGE_SECONDS = 24 * 3600


def _valid_positive_price(val: Any) -> float | None:
    """E13: Reject null, boolean, zero, negative, NaN, and Inf prices."""
    if val is None or isinstance(val, bool):
        return None
    try:
        px = float(val)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(px) or px <= 0:
        return None
    return px


def _is_quote_fresh(updated_at: Any, session: str, now_utc: datetime) -> bool:
    """E15: Reject malformed, stale (>2h extended / >24h regular), or missing extended-hours timestamps."""
    if not updated_at:
        # Extended hours MUST have a fresh timestamp; regular allows omitted timestamp in unit fixtures
        return session == "regular"
    try:
        dt = datetime.fromisoformat(str(updated_at).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
    except (ValueError, TypeError):
        return False  # E15: Malformed timestamps are NEVER treated as fresh!
    age_sec = (now_utc - dt).total_seconds()
    if age_sec < -300:  # Reject absurd future-dated timestamps (>5 min ahead)
        return False
    max_age = (
        MAX_EXTENDED_QUOTE_AGE_SECONDS
        if session in ("pre_market", "after_hours")
        else MAX_REGULAR_QUOTE_AGE_SECONDS
    )
    return age_sec <= max_age


class PositionMonitor:
    """Monitors open virtual sandbox trades and owner portfolio lots against live prices."""

    def __init__(
        self,
        db: SupabaseWorkerDB,
        alert_dispatcher: AlertDispatcher,
        market_data: Any | None = None,
    ) -> None:
        self.db = db
        self.alert_dispatcher = alert_dispatcher
        self.market_data = market_data

    async def check_positions(
        self,
        price_overrides: dict[str, float] | None = None,
        *,
        market_session: str | None = None,
    ) -> dict[str, Any]:
        """Evaluate open virtual_trades and portfolio_lots against latest active prices."""
        session = market_session or classify_market_session()
        if session == "closed" and not price_overrides:
            # Never auto-close positions during weekend/overnight market closure
            return {"sandbox_alerts": [], "portfolio_lot_alerts": []}

        all_tickers = await self.db.select(
            "shared_tickers",
            params={
                "select": "symbol,status,last_price,extended_price,regular_price_updated_at,extended_price_updated_at,updated_at,rsi_14,ma_50,ma_200,high_52w"
            },
        )
        # C2: Identify archived symbols FIRST so Top 50 cache can NEVER reintroduce them!
        archived_symbols = {
            str(r["symbol"]).upper()
            for r in all_tickers
            if r.get("symbol") and str(r.get("status") or "active").lower() == "archived"
        }
        tickers = [r for r in all_tickers if str(r.get("status") or "active").lower() == "active"]

        now_utc = datetime.now(timezone.utc)
        prices: dict[str, float] = {}
        try:
            top50 = await self.db.select(
                "seasonal_top50_picks",
                params={"select": "symbol,last_price,updated_at"},
            )
            for row in top50:
                sym = str(row.get("symbol") or "").upper()
                px = _valid_positive_price(row.get("last_price"))
                if (
                    sym
                    and sym not in archived_symbols
                    and px is not None
                    and _is_quote_fresh(row.get("updated_at"), session, now_utc)
                ):
                    prices[sym] = px
        except Exception:
            pass

        spy_row: dict[str, Any] | None = None
        for row in tickers:
            sym = str(row["symbol"]).upper()
            if sym == "SPY":
                spy_row = row

            # R5: Check regular and extended-hours freshness using INDEPENDENT observation timestamps!
            # A regular quote refresh or hydration MUST NEVER make an old extended_price look fresh!
            reg_ts = row.get("regular_price_updated_at")
            if reg_ts is None:
                reg_ts = row.get("updated_at")
            reg_fresh = _is_quote_fresh(reg_ts, "regular", now_utc)
            reg_px = _valid_positive_price(row.get("last_price")) if reg_fresh else None

            if session in ("pre_market", "after_hours"):
                ext_ts = row.get("extended_price_updated_at")
                # Backward-compat only when neither new timestamp column exists on legacy fixture rows
                if ext_ts is None and "extended_price_updated_at" not in row and "regular_price_updated_at" not in row:
                    ext_ts = row.get("updated_at")
                ext_fresh = _is_quote_fresh(ext_ts, session, now_utc)
                ext_px = _valid_positive_price(row.get("extended_price")) if ext_fresh else None
                if ext_px is not None:
                    prices[sym] = ext_px
                elif reg_px is not None and _is_quote_fresh(reg_ts, session, now_utc):
                    prices[sym] = reg_px
                else:
                    prices.pop(sym, None)
            else:
                if reg_px is not None:
                    prices[sym] = reg_px
                else:
                    prices.pop(sym, None)
        # C2: Guarantee no archived symbol price survives from any shared source
        for arch_sym in archived_symbols:
            prices.pop(arch_sym, None)
        if price_overrides:
            for sym, p in price_overrides.items():
                valid_p = _valid_positive_price(p)
                if valid_p is not None:
                    prices[sym.upper()] = valid_p
                else:
                    # E13: Explicit zero/invalid override removes any stale fallback price rather than triggering $0 stop!
                    prices.pop(sym.upper(), None)

        regime_alert = await self._check_systemic_regime(spy_row, prices.get("SPY"), session)
        dip_alerts = (
            await self._check_dip_sniper_opportunities(tickers, prices, session)
            if (session == "regular" or price_overrides)
            else []
        )
        sandbox_alerts = await self._check_virtual_trades(prices, session)
        lot_alerts = await self._check_portfolio_lots(prices, session, archived_symbols)
        return {
            "regime_alert": regime_alert,
            "dip_alerts": dip_alerts,
            "sandbox_alerts": sandbox_alerts,
            "portfolio_lot_alerts": lot_alerts,
        }

    async def _check_dip_sniper_opportunities(
        self,
        tickers: list[dict[str, Any]],
        prices: dict[str, float],
        session: str,
    ) -> list[dict[str, Any]]:
        """Fire a deduplicated weekly Discord Dip Sniper ping when a healthy uptrend pulls back.

        Triggers on Core ETFs (VOO/VXUS/SCHD/SPY) or active stocks when:
        - Price is STILL above its 200-day MA (healthy uptrend — never catches crashing falling knives!), AND
        - 14-day RSI <= 38 OR price is >= 5% below its 50-day MA.
        """
        results: list[dict[str, Any]] = []
        week_key = datetime.now(timezone.utc).strftime("%Y-W%W")
        for row in tickers:
            sym = str(row.get("symbol") or "").upper()
            if not sym or sym == "SGOV":
                continue
            live = prices.get(sym)
            ma50 = float(row["ma_50"]) if row.get("ma_50") else None
            ma200 = float(row["ma_200"]) if row.get("ma_200") else None
            rsi = float(row["rsi_14"]) if row.get("rsi_14") is not None else None
            if not live or not ma200 or live <= ma200:
                continue  # Never trigger dip-buy alerts below 200-MA (Paul Tudor Jones rule)

            pct_vs_ma50 = round(((live - ma50) / ma50) * 100.0, 2) if ma50 and ma50 > 0 else 0.0
            rsi_hit = rsi is not None and rsi <= 38.0
            ma50_hit = ma50 is not None and pct_vs_ma50 <= -5.0
            if not (rsi_hit or ma50_hit):
                continue

            plain_reasons: list[str] = []
            if ma50_hit:
                plain_reasons.append(f"down {abs(pct_vs_ma50):.1f}% below its 2-month average")
            if rsi_hit and rsi is not None:
                plain_reasons.append(f"oversold momentum (score {rsi:.0f}/100)")
            reason_str = " and ".join(plain_reasons)

            res = await self.alert_dispatcher.dispatch_alert(
                dedupe_key=f"dip:{sym}:{week_key}",
                symbol=sym,
                event_type="dip_sniper_opportunity",
                trigger_source="position_monitor_dip_sniper",
                market_session=session,
                title=f"🟢 ON SALE / DIP ALERT: {sym} at ${live:.2f}",
                body=(
                    f"What happened: {sym} is temporarily on sale ({reason_str}), while its 1-year trend is still healthy and moving UP (above ${ma200:.2f}).\n"
                    f"What to do: Glance at the News tab for 10 seconds to verify there's no bad company scandal. "
                    f"If news is clean, this is a good discount window to buy a small piece between 3:30–3:50 PM ET using spare SGOV cash. "
                    f"(Info alert only — not financial advice.)"
                ),
                details={
                    "live_price": live,
                    "rsi_14": rsi,
                    "ma_50": ma50,
                    "ma_200": ma200,
                    "pct_vs_ma50": pct_vs_ma50,
                },
            )
            results.append(res)
        return results

    async def _check_systemic_regime(
        self,
        spy_row: dict[str, Any] | None,
        spy_live: float | None,
        session: str,
    ) -> dict[str, Any] | None:
        """Fire a deduplicated weekly Discord alert if SPY enters Correction or 2008/COVID Crash zone."""
        if not spy_row or not spy_live:
            return None
        regime = classify_market_regime(
            spy_price=spy_live,
            spy_ma_200=spy_row.get("ma_200"),
            spy_high_52w=spy_row.get("high_52w"),
        )
        if regime["regime"] == "bull":
            return None

        week_key = datetime.now(timezone.utc).strftime("%Y-W%W")
        emoji = "🔴" if regime["regime"] == "systemic_crash" else "🟡"
        plain_action = (
            "What to do: The overall U.S. market (S&P 500) is in a big crash sale. NEVER panic-sell your Core ETFs — "
            "keep buying Core ETFs cheap and slowly move parked SGOV cash into VOO/QQQM."
            if regime["regime"] == "systemic_crash"
            else "What to do: The overall U.S. market is in a rough patch. Keep buying your Core ETFs (VOO/QQQM/VXUS) cheap, "
            "but PAUSE buying new individual stocks and park that 30% cash in SGOV T-Bills until the market turns back up."
        )
        return await self.alert_dispatcher.dispatch_alert(
            dedupe_key=f"regime:{regime['regime']}:{week_key}",
            symbol="SPY",
            event_type=f"market_regime_{regime['regime']}",
            trigger_source="position_monitor_price_action",
            market_session=session,
            title=f"{emoji} MARKET WEATHER ALERT: {regime['label']}",
            body=(
                f"What happened: The S&P 500 (SPY) is at ${spy_live:.2f} ({regime['drawdown_pct']:+.1f}% below its 1-year high).\n"
                f"{plain_action}"
            ),
            details=regime,
        )

    async def _check_virtual_trades(
        self,
        prices: dict[str, float],
        session: str,
    ) -> list[dict[str, Any]]:
        open_trades = await self.db.select(
            "virtual_trades",
            params={"select": "*", "status": "eq.open"},
        )
        results: list[dict[str, Any]] = []
        for trade in open_trades:
            sym = str(trade["symbol"]).upper()
            live = prices.get(sym)
            if live is None:
                continue

            entry = float(trade["entry_price"])
            tp_pct = float(trade.get("profit_target_pct") or 15.0)
            sl_pct = float(trade.get("stop_loss_pct") or 8.0)
            levels = compute_risk_reward(entry, tp_pct, sl_pct)

            hit_status: str | None = None
            trigger_kind: str | None = None
            if live >= levels["target_price"]:
                hit_status = "closed_target"
                trigger_kind = "sandbox_profit_target"
            elif live <= levels["stop_price"]:
                hit_status = "closed_stop"
                trigger_kind = "sandbox_stop_loss"

            if not hit_status or not trigger_kind:
                continue

            trade_id = str(trade["id"])
            pct = round(((live - entry) / entry) * 100.0, 2)
            res = await self.alert_dispatcher.dispatch_alert(
                dedupe_key=f"vt:{trade_id}:{hit_status}",
                symbol=sym,
                event_type=trigger_kind,
                trigger_source="position_monitor",
                market_session=session,
                title=f"SANDBOX {hit_status.upper()} [{sym}] {pct:+.2f}%",
                body=(
                    f"Virtual trade on {sym} hit {hit_status} at ${live:.2f} "
                    f"(entry ${entry:.2f}, target ${levels['target_price']:.2f}, stop ${levels['stop_price']:.2f})."
                ),
                details={
                    "virtual_trade_id": trade_id,
                    "entry_price": entry,
                    "live_price": live,
                    "pnl_pct": pct,
                    **levels,
                },
            )
            updated_snapshot = dict(trade.get("factor_snapshot") or {})
            if prices.get("SPY"):
                updated_snapshot["spy_exit_price"] = round(float(prices["SPY"]), 4)
            await self.db.update(
                "virtual_trades",
                {"id": f"eq.{trade_id}"},
                {
                    "status": hit_status,
                    "exit_price": round(live, 4),
                    "closed_at": datetime.now(timezone.utc).isoformat(),
                    "factor_snapshot": updated_snapshot,
                },
            )
            results.append(res)
        return results

    async def _check_portfolio_lots(
        self,
        prices: dict[str, float],
        session: str,
        archived_symbols: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        # H11: Monitor BOTH open AND partial lots (partially sold lots still hold real shares!)
        all_lots = await self.db.select("portfolio_lots", params={"select": "*"})
        open_lots = [
            l for l in all_lots if str(l.get("status") or "").lower() in ("open", "partial")
        ]
        archived = archived_symbols or set()
        private_quotes: dict[str, float] = {}
        # E16: Consolidate triggered lots by (symbol, event_type) so 24 monthly lots = 1 clean alert!
        grouped_triggers: dict[tuple[str, str], list[dict[str, Any]]] = {}

        for lot in open_lots:
            sym = str(lot["symbol"]).upper()
            if str(lot.get("sleeve") or "").lower() == "reserve" or sym in RESERVE_SYMBOLS:
                continue  # H6: Reserve T-Bills (SGOV/SHV/BIL) never trigger equity stop/target alerts
            if sym in archived:
                continue  # C2: Never trigger alerts from archived watchlist symbols
            live = _valid_positive_price(prices.get(sym))
            if live is None and self.market_data is not None:
                # Private quote lookup for owner-only holdings without publishing to shared_tickers (H1)
                if sym not in private_quotes:
                    try:
                        q = await self.market_data.fetch_quote(sym)
                        px = _valid_positive_price(q.get("last_price") if isinstance(q, dict) else None)
                        if px is not None:
                            private_quotes[sym] = px
                    except Exception as exc:
                        logger.warning("Private quote lookup failed for %s: %s", sym, redact_exc(exc))
                live = private_quotes.get(sym)
            if live is None:
                continue

            entry = _valid_positive_price(lot.get("entry_price"))
            if entry is None:
                continue
            tp_pct = lot.get("profit_target_pct")
            sl_pct = lot.get("stop_loss_pct")
            if tp_pct is None and sl_pct is None:
                continue

            levels = compute_risk_reward(
                entry,
                float(tp_pct) if tp_pct is not None else 1000.0,
                float(sl_pct) if sl_pct is not None else 99.0,
            )

            event_type: str | None = None
            if tp_pct is not None and live >= levels["target_price"]:
                event_type = "portfolio_profit_target"
            elif sl_pct is not None and live <= levels["stop_price"]:
                event_type = "portfolio_stop_loss"

            if not event_type:
                continue

            shares = float(lot.get("shares") or 0.0)
            pct = round(((live - entry) / entry) * 100.0, 2)
            grouped_triggers.setdefault((sym, event_type), []).append(
                {
                    "lot_id": str(lot["id"]),
                    "sleeve": lot.get("sleeve"),
                    "shares": shares,
                    "entry_price": entry,
                    "live_price": live,
                    "pnl_pct": pct,
                }
            )

        day_et = datetime.now(ET_TZ).date().isoformat()
        results: list[dict[str, Any]] = []
        for (sym, event_type), items in grouped_triggers.items():
            live = items[0]["live_price"]
            lot_count = len(items)
            total_shares = sum(i["shares"] for i in items)
            weighted_entry = (
                sum(i["entry_price"] * max(i["shares"], 1e-8) for i in items)
                / sum(max(i["shares"], 1e-8) for i in items)
            )
            agg_pct = round(((live - weighted_entry) / weighted_entry) * 100.0, 2)
            lot_ids = [i["lot_id"] for i in items]

            lot_summary = (
                f"Your {sym} shares"
                if lot_count == 1
                else f"{lot_count} of your {sym} lots ({total_shares:.4g} shares, avg entry ${weighted_entry:.2f})"
            )

            if event_type == "portfolio_profit_target":
                title = f"📈 PROFIT MILESTONE: Your {sym} is UP {agg_pct:+.1f}% (${live:.2f})"
                body = (
                    f"What happened: {lot_summary} rose from ${weighted_entry:.2f} to ${live:.2f} ({agg_pct:+.1f}%).\n"
                    "What to do: Great job! Don't rush to sell winners early — hold at least 366 days for lower taxes, "
                    "and only trim if this one stock grows past 15% of your total Robinhood account."
                )
            else:
                title = f"⚠️ BIG DIP CHECK: Your {sym} is DOWN {agg_pct:+.1f}% (${live:.2f})"
                body = (
                    f"What happened: {lot_summary} dropped from ${weighted_entry:.2f} to ${live:.2f} ({agg_pct:+.1f}%).\n"
                    "What to do: Check the News tab for 10 seconds. If it's just a normal market dip with no company scandal, "
                    "stay calm and HOLD (don't panic-sell!). If there's real bad business news (fraud/broken company), review selling."
                )

            res = await self.alert_dispatcher.dispatch_alert(
                dedupe_key=f"lot_group:{sym}:{event_type}:{session}:{day_et}",
                symbol=sym,
                event_type=event_type,
                trigger_source="position_monitor",
                market_session=session,
                title=title,
                body=body,
                owner_only=True,
                trading_date_et=day_et,
                details={
                    "portfolio_lot_id": lot_ids[0],
                    "affected_lot_ids": lot_ids,
                    "affected_lot_count": lot_count,
                    "sleeve": items[0]["sleeve"],
                    "entry_price": round(weighted_entry, 4),
                    "live_price": live,
                    "pnl_pct": agg_pct,
                },
            )
            results.append(res)
        return results
