"""Market-Wide Discovery Engine: Top 50 All-Year Seasonal Screener + Market Radar + IPO Watch.

Hard Constraints obeyed:
- #2: Runs ONLY inside apps/worker; Finnhub REST calls stay well under <= 60/min and
  NEVER touch the 50-symbol live WebSocket cap (shared_tickers remains capped at 50).
- #3: Gemini Flash-Lite runs strictly in this background job to triage market-wide events;
  results are cached in Postgres (market_radar_events, ipo_calendar_cache, seasonal_top50_picks).
- #4: Top 50 rankings, 12-month seasonality, and earnings playbooks are 100% deterministic Python.
"""

from __future__ import annotations

import logging
import math
import re
from datetime import date, datetime, timezone
from typing import Any

from ai_cache import GeminiFlashLiteClient
from alert_dispatcher import ET_TZ, AlertDispatcher, classify_market_session
from db import SupabaseWorkerDB
from market_data import MarketDataClient
from playbooks_engine import score_seasonal_candidate
from redaction import redact_exc
from sec_13f import SEC13FTracker

logger = logging.getLogger(__name__)

# 60-stock cross-sector liquid US universe spanning all 11 GICS sectors + all 12 seasonal windows
# (Q1 Tech/Biotech, Spring Industrials/Home, Summer Travel/Energy, Q4 Holiday/Retail, All-Year Core).
SEASONAL_UNIVERSE: list[tuple[str, str, str]] = [
    # All-Year Core Tech & AI Cloud
    ("MSFT", "Microsoft Corporation", "AI Cloud"),
    ("AAPL", "Apple Inc.", "Consumer Tech"),
    ("NVDA", "NVIDIA Corporation", "AI Semiconductors"),
    ("GOOGL", "Alphabet Inc.", "AI Cloud"),
    ("AMZN", "Amazon.com Inc.", "Holiday & Cloud"),
    ("META", "Meta Platforms Inc.", "Digital Ads & AI"),
    ("AVGO", "Broadcom Inc.", "AI Semiconductors"),
    ("ORCL", "Oracle Corporation", "Enterprise Cloud"),
    ("CRM", "Salesforce Inc.", "Enterprise Software"),
    ("ADBE", "Adobe Inc.", "Enterprise Software"),
    ("AMD", "Advanced Micro Devices", "AI Semiconductors"),
    ("QCOM", "Qualcomm Inc.", "Semiconductors"),
    ("INTC", "Intel Corporation", "Semiconductors"),
    ("TXN", "Texas Instruments", "Semiconductors"),
    ("IBM", "IBM Corporation", "Enterprise AI"),
    ("CSCO", "Cisco Systems Inc.", "Networking"),
    ("NFLX", "Netflix Inc.", "Streaming Media"),
    ("TSLA", "Tesla Inc.", "EV & Robotics"),
    ("PLTR", "Palantir Technologies", "AI Software"),
    ("UBER", "Uber Technologies", "Mobility & Travel"),
    # Benchmarks & Core ETFs
    ("SPY", "SPDR S&P 500 ETF", "Benchmark ETF"),
    ("QQQ", "Invesco Nasdaq-100 ETF", "Tech ETF"),
    ("VOO", "Vanguard S&P 500 ETF", "Core Index ETF"),
    # Q4 Holiday, Retail & Consumer Discretionary
    ("COST", "Costco Wholesale", "Retail & Holiday"),
    ("WMT", "Walmart Inc.", "Consumer Staples"),
    ("HD", "Home Depot Inc.", "Spring Home & Retail"),
    ("LOW", "Lowe's Companies", "Spring Home & Retail"),
    ("TGT", "Target Corporation", "Retail & Holiday"),
    ("NKE", "Nike Inc.", "Consumer Apparel"),
    ("SBUX", "Starbucks Corporation", "Consumer Dining"),
    ("MCD", "McDonald's Corporation", "Consumer Dining"),
    ("DIS", "Walt Disney Company", "Media & Travel"),
    ("BKNG", "Booking Holdings", "Summer Travel"),
    ("ABNB", "Airbnb Inc.", "Summer Travel"),
    ("DAL", "Delta Air Lines", "Summer Travel"),
    ("MAR", "Marriott International", "Summer Travel"),
    # Consumer Staples & Defensive All-Year
    ("PG", "Procter & Gamble", "Consumer Staples"),
    ("KO", "Coca-Cola Company", "Consumer Staples"),
    ("PEP", "PepsiCo Inc.", "Consumer Staples"),
    # Healthcare & Biotech (Q1/Year-round)
    ("LLY", "Eli Lilly and Company", "Healthcare & Biotech"),
    ("UNH", "UnitedHealth Group", "Healthcare"),
    ("JNJ", "Johnson & Johnson", "Healthcare"),
    ("ABBV", "AbbVie Inc.", "Healthcare & Biotech"),
    ("MRK", "Merck & Co.", "Healthcare"),
    ("PFE", "Pfizer Inc.", "Healthcare"),
    ("TMO", "Thermo Fisher Scientific", "Healthcare"),
    # Financials & Payments
    ("JPM", "JPMorgan Chase & Co.", "Financials"),
    ("BAC", "Bank of America", "Financials"),
    ("GS", "Goldman Sachs Group", "Financials"),
    ("V", "Visa Inc.", "Payments"),
    ("MA", "Mastercard Inc.", "Payments"),
    ("PYPL", "PayPal Holdings", "Fintech"),
    ("BRK-B", "Berkshire Hathaway", "Financials Core"),
    # Energy, Industrials & Utilities (Summer/Cyclical)
    ("XOM", "Exxon Mobil Corp.", "Energy"),
    ("CVX", "Chevron Corporation", "Energy"),
    ("CAT", "Caterpillar Inc.", "Industrials"),
    ("DE", "Deere & Company", "Spring Industrials"),
    ("GE", "GE Aerospace", "Industrials"),
    ("HON", "Honeywell International", "Industrials"),
    ("NEE", "NextEra Energy", "Utilities & Clean Power"),
    # Macro, Crisis Hedges, Precious Metals, U.S. Treasury Bonds & Defense
    ("GLD", "SPDR Gold Shares ETF", "Precious Metals & Crisis Hedge"),
    ("SLV", "iShares Silver Trust ETF", "Precious Metals & Crisis Hedge"),
    ("TLT", "iShares 20+ Year Treasury Bond ETF", "U.S. Treasury Bonds"),
    ("IEF", "iShares 7-10 Year Treasury Bond ETF", "U.S. Treasury Bonds"),
    ("SGOV", "iShares 0-3 Month Treasury Bond ETF", "U.S. Treasury Cash Bunker"),
    ("ITA", "iShares U.S. Aerospace & Defense ETF", "Defense & Geopolitical Hedge"),
    ("LMT", "Lockheed Martin Corp.", "Defense & Geopolitical Hedge"),
]

ESSENTIAL_HEDGE_SYMBOLS = {"GLD", "SLV", "TLT", "IEF", "SGOV", "ITA", "LMT"}

# Keywords to spotlight market-wide shocks, CEO scandals, squeezes, and notable private/public IPOs
RADAR_SIGNAL_KEYWORDS = (
    "ipo",
    "anthropic",
    "openai",
    "spacex",
    "stripe",
    "databricks",
    "gamestop",
    "gme",
    "short squeeze",
    "meme",
    "ceo",
    "resign",
    "fired",
    "lawsuit",
    "sec ",
    "doj",
    "antitrust",
    "indict",
    "investigation",
    "subpoena",
    "fraud",
    "tariff",
    "fed ",
    "rate cut",
    "rate hike",
    "acquisition",
    "merger",
    "buyout",
    "surges",
    "plunges",
    "soars",
    "tumbles",
    "nvidia",
    "apple",
    "tesla",
    "microsoft",
    "amazon",
    "meta",
)


MEGA_IPO_KEYWORDS = (
    "anthropic",
    "openai",
    "spacex",
    "stripe",
    "databricks",
    "anduril",
    "canva",
    "discord",
    "klarna",
    "chime",
    "cerebras",
    "coreweave",
    "plaid",
)

MIN_WILDCARD_PRICE_USD = 10.0
MIN_WILDCARD_MOVE_PCT = 20.0
MIN_MAJOR_IPO_PRICE_USD = 15.0
MAX_DAILY_WILDCARD_ALERTS = 3
MAX_DAILY_IPO_ALERTS = 3
SKIPPED_IPO_STATUSES = {"withdrawn", "cancelled", "canceled", "postponed"}


def _safe_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return num


def _parse_ipo_price_floor(price_range: str | None) -> float:
    """Extract lowest numeric share price from strings like '45-52' or '$22.00'."""
    if not price_range:
        return 0.0
    nums = re.findall(r"\d+(?:\.\d+)?", str(price_range))
    if not nums:
        return 0.0
    try:
        return float(nums[0])
    except ValueError:
        return 0.0


def _is_clean_us_ticker(sym: str | None) -> bool:
    if not sym:
        return False
    s = sym.strip().upper()
    return 1 <= len(s) <= 5 and s.isalpha()


class DiscoveryEngine:
    """Runs background Top 50 seasonal screener, Market Radar movers/news, and IPO Calendar sync."""

    def __init__(
        self,
        db: SupabaseWorkerDB,
        market_data: MarketDataClient,
        ai_cache: GeminiFlashLiteClient,
        sec_13f: SEC13FTracker | None = None,
        alerts: AlertDispatcher | None = None,
    ) -> None:
        self.db = db
        self.market_data = market_data
        self.ai_cache = ai_cache
        self.sec_13f = sec_13f or SEC13FTracker(db)
        self.alerts = alerts

    async def refresh_top50_screener(self, max_symbols: int = 70) -> dict[str, Any]:
        """Scan broad cross-sector universe + auto-graduated IPOs/breakouts (non-penny >=$10) and upsert Top 50."""
        overlap_map: dict[str, list[str]] = {}
        try:
            overlap_map = await self.sec_13f.get_symbol_overlap_map()
        except Exception as exc:
            logger.warning("Could not load 13F overlap map: %s", redact_exc(exc))

        scan_pool: list[tuple[str, str, str, bool, date | None]] = [
            (sym, name, sector, False, None) for sym, name, sector in SEASONAL_UNIVERSE[:max_symbols]
        ]
        known_syms = {sym.upper() for sym, _, _, _, _ in scan_pool}

        # Auto-graduate completed IPOs from ipo_calendar_cache (H12 & M3: must be completed listing,
        # valid past ipo_date <= today, >=40 distinct trading dates ON OR AFTER ipo_date, and sorted latest close >= $10)
        graduated_added = 0
        today_et = datetime.now(ET_TZ).date()
        try:
            ipo_cache = await self.db.select(
                "ipo_calendar_cache",
                params={"select": "symbol,company_name,ipo_date,status", "order": "ipo_date.desc", "limit": "30"},
            )
            for row in ipo_cache:
                if not isinstance(row, dict):
                    continue
                status_low = str(row.get("status") or "").strip().lower()
                if status_low in SKIPPED_IPO_STATUSES:
                    continue
                ipo_date_str = str(row.get("ipo_date") or "")[:10]
                if not ipo_date_str:
                    continue
                try:
                    ipo_date_obj = date.fromisoformat(ipo_date_str)
                    if ipo_date_obj > today_et:
                        continue  # M3: Never graduate future-dated / not-yet-listed IPOs
                except ValueError:
                    continue
                sym = str(row.get("symbol") or "").strip().upper()
                if not _is_clean_us_ticker(sym) or sym in known_syms:
                    continue
                scan_pool.append((sym, str(row.get("company_name") or sym), "Recent IPO", True, ipo_date_obj))
                known_syms.add(sym)
                graduated_added += 1
                if graduated_added >= 10:
                    break
        except Exception as exc:
            logger.warning("Auto-IPO graduation query skipped: %s", redact_exc(exc))

        # Auto-include recent non-penny (>= $10) >= +20% market breakouts for history/quality screening
        breakout_added = 0
        try:
            radar_jumps = await self.db.select(
                "market_radar_events",
                params={
                    "select": "symbol,company_name,price,change_pct",
                    "event_kind": "eq.mover_jump",
                    "order": "published_at.desc",
                    "limit": "20",
                },
            )
            for row in radar_jumps:
                if not isinstance(row, dict):
                    continue
                sym = str(row.get("symbol") or "").strip().upper()
                px = _safe_float(row.get("price"))
                chg = _safe_float(row.get("change_pct"))
                if not _is_clean_us_ticker(sym) or sym in known_syms or px is None or chg is None:
                    continue
                if px < MIN_WILDCARD_PRICE_USD or chg < MIN_WILDCARD_MOVE_PCT:
                    continue
                scan_pool.append((sym, str(row.get("company_name") or sym), "Market Breakout", True, None))
                known_syms.add(sym)
                breakout_added += 1
                if breakout_added >= 5:
                    break
        except Exception as exc:
            logger.warning("Auto-breakout graduation query skipped: %s", redact_exc(exc))

        candidates: list[dict[str, Any]] = []
        scanned = 0
        graduated_scored = 0
        for sym, name, sector, is_dynamic, min_listing_date in scan_pool:
            try:
                raw_bars = await self.market_data.fetch_fast_eod_closes(sym)
                # H12 & M3: Normalize, filter pre-listing & future bars, deduplicate, and SORT chronologically BEFORE validation!
                by_date: dict[str, dict[str, Any]] = {}
                for b in raw_bars:
                    if not isinstance(b, dict) or not b.get("date"):
                        continue
                    d_str = str(b.get("date"))[:10]
                    try:
                        b_date = date.fromisoformat(d_str)
                    except ValueError:
                        continue
                    if b_date > today_et:
                        continue
                    if min_listing_date is not None and b_date < min_listing_date:
                        continue  # Reject pre-listing bars for IPO graduation!
                    close_px = _safe_float(b.get("close"))
                    if close_px is None or close_px <= 0:
                        continue
                    by_date[d_str] = {**b, "date": d_str, "close": close_px}

                bars = [by_date[d] for d in sorted(by_date.keys())]
                if len(bars) < 40:
                    continue  # Require >= 40 distinct chronological post-listing sessions!
                latest_close = float(bars[-1]["close"])
                # Strict anti-penny guardrail evaluated on CHRONOLOGICAL LATEST close (reversed arrays caught!)
                if is_dynamic and latest_close < MIN_WILDCARD_PRICE_USD:
                    continue
                is_etf_or_hedge = sym in ESSENTIAL_HEDGE_SYMBOLS or sym in ("SPY", "QQQ", "VOO")
                earnings = [] if is_etf_or_hedge else await self.market_data.fetch_historical_earnings(sym, limit=6)
                next_earn = None if is_etf_or_hedge else await self.market_data.fetch_next_earnings_date(sym)
                scored = score_seasonal_candidate(
                    symbol=sym,
                    company_name=name,
                    sector=sector,
                    bars=bars,
                    earnings_events=earnings,
                    next_earnings_date=next_earn,
                    superinvestor_names=overlap_map.get(sym.upper(), []),
                )
                candidates.append(scored)
                scanned += 1
                if is_dynamic:
                    graduated_scored += 1
            except Exception as exc:
                logger.warning("Seasonal scan skipped %s: %s", sym, redact_exc(exc))

        # Rank deterministically by all_year_score desc, then positive_months_count desc
        candidates.sort(
            key=lambda c: (
                c["all_year_score"],
                c["positive_months_count"],
                c["return_5y_pct"] if c.get("return_5y_pct") is not None else -999.0,
            ),
            reverse=True,
        )
        # Ensure essential crisis hedges (Gold, Silver, Treasuries, Defense) stay mixed into Top 50
        top50 = list(candidates[:50])
        top50_syms = {str(c["symbol"]).upper() for c in top50}
        missing_hedges = [
            c
            for c in candidates[50:]
            if str(c["symbol"]).upper() in ESSENTIAL_HEDGE_SYMBOLS
            and str(c["symbol"]).upper() not in top50_syms
        ]
        if missing_hedges:
            non_hedge_indices = [
                i for i, c in enumerate(top50) if str(c["symbol"]).upper() not in ESSENTIAL_HEDGE_SYMBOLS
            ]
            for hedge in missing_hedges:
                if not non_hedge_indices:
                    break
                replace_idx = non_hedge_indices.pop()
                top50[replace_idx] = hedge
            top50.sort(
                key=lambda c: (
                    c["all_year_score"],
                    c["positive_months_count"],
                    c["return_5y_pct"] if c.get("return_5y_pct") is not None else -999.0,
                ),
                reverse=True,
            )

        now_iso = datetime.now(timezone.utc).isoformat()
        rows_to_upsert = [
            {**item, "rank": idx + 1, "updated_at": now_iso}
            for idx, item in enumerate(top50)
        ]

        pruned_stale = 0
        if rows_to_upsert:
            await self.db.insert(
                "seasonal_top50_picks",
                rows_to_upsert,
                upsert=True,
                on_conflict="symbol",
            )
            # M5: Prune stale seasonal_top50_picks rows no longer in the active Top 50!
            new_symbols = {str(r["symbol"]).upper() for r in rows_to_upsert}
            try:
                existing_top50 = await self.db.select("seasonal_top50_picks", params={"select": "symbol"})
                for old_row in existing_top50:
                    old_sym = str(old_row.get("symbol") or "").upper()
                    if old_sym and old_sym not in new_symbols and hasattr(self.db, "delete"):
                        await self.db.delete("seasonal_top50_picks", {"symbol": f"eq.{old_sym}"})
                        pruned_stale += 1
            except Exception as exc:
                logger.warning("Could not prune stale Top 50 picks: %s", redact_exc(exc))

        return {
            "scanned": scanned,
            "graduated_scored": graduated_scored,
            "saved_top50": len(rows_to_upsert),
            "pruned_stale": pruned_stale,
        }

    async def refresh_market_radar(self, today: date | None = None) -> dict[str, int]:
        """Refresh market-wide unusual movers, breaking CEO/IPO/squeeze headlines, IPO Calendar, and Discord alerts."""
        movers_saved = 0
        news_saved = 0
        ipos_saved = 0
        wildcard_alerts = 0
        ipo_alerts = 0
        now_dt = datetime.now(timezone.utc)
        now_iso = now_dt.isoformat()
        ref_date = today or now_dt.astimezone(ET_TZ).date()
        day_stamp = ref_date.isoformat()
        session = classify_market_session(now_dt)

        active_watch_syms: set[str] = set()
        try:
            watch_rows = await self.db.select(
                "shared_tickers",
                params={"select": "symbol", "status": "eq.active"},
            )
            active_watch_syms = {str(r["symbol"]).upper() for r in watch_rows if isinstance(r, dict) and r.get("symbol")}
        except Exception:
            active_watch_syms = set()

        # 1. Market-Wide Movers (H12: isolated, malformed-safe, raw threshold checks, persistent daily ET quota)
        try:
            movers = await self.market_data.fetch_market_movers()
            if not isinstance(movers, dict):
                movers = {}
            radar_rows: list[dict[str, Any]] = []
            raw_mover_metrics: dict[str, tuple[float, float]] = {}

            def _add_mover_bucket(items: Any, kind: str, category: str, limit: int) -> None:
                if not isinstance(items, list):
                    return
                added = 0
                for item in items:
                    if added >= limit:
                        break
                    if not isinstance(item, dict):
                        continue
                    sym = str(item.get("symbol") or "").strip().upper()
                    if not sym or "." in sym or len(sym) > 6:
                        continue
                    price = _safe_float(item.get("price"))
                    chg = _safe_float(item.get("changesPercentage"))
                    if price is None or chg is None or price < 5.0:
                        continue  # filter out malformed or illiquid penny-stock noise
                    if kind in ("mover_jump", "mover_drop") and abs(chg) < 5.0:
                        continue
                    name = str(item.get("name") or sym)
                    direction = "surged" if chg >= 0 else "dropped"
                    severity = 8 if abs(chg) >= 15.0 else (7 if abs(chg) >= 10.0 else 5)
                    raw_mover_metrics[sym] = (price, chg)
                    radar_rows.append(
                        {
                            "external_id": f"{kind}:{sym}:{day_stamp}",
                            "event_kind": kind,
                            "symbol": sym,
                            "company_name": name,
                            "headline": f"{sym} ({name}) {direction} {chg:+.1f}% to ${price:.2f}",
                            "source": "Market Mover Radar",
                            "url": f"https://finance.yahoo.com/quote/{sym}",
                            "change_pct": round(chg, 2),
                            "price": round(price, 4),
                            "category": "urgent_risk" if kind == "mover_drop" and chg <= -10.0 else category,
                            "severity_score": severity,
                            "ai_summary": (
                                f"Unusual market-wide move outside your watchlist: {name} ({sym}) moved "
                                f"{chg:+.1f}% today at ${price:.2f}. Click + Watch or research before chasing."
                            ),
                            "published_at": now_iso,
                        }
                    )
                    added += 1

            _add_mover_bucket(movers.get("gainers", []), "mover_jump", "catalyst", limit=6)
            _add_mover_bucket(movers.get("losers", []), "mover_drop", "urgent_risk", limit=6)
            _add_mover_bucket(movers.get("actives", []), "volume_surge", "catalyst", limit=5)

            if radar_rows:
                await self.db.insert(
                    "market_radar_events",
                    radar_rows,
                    upsert=True,
                    on_conflict="external_id",
                )
                movers_saved = len(radar_rows)

                # Persistent daily ET quota across 30m polls & restarts (H12)
                if self.alerts is not None:
                    sent_today = await self.alerts.count_sent_today("wildcard_mover", day_stamp)
                    for mrow in radar_rows:
                        if sent_today + wildcard_alerts >= MAX_DAILY_WILDCARD_ALERTS:
                            break
                        sym = str(mrow.get("symbol") or "").upper()
                        raw_px, raw_chg = raw_mover_metrics.get(sym, (0.0, 0.0))
                        # Evaluate RAW unrounded thresholds so $9.99999 & 19.996% never sneak past!
                        if (
                            not sym
                            or sym in active_watch_syms
                            or raw_px < MIN_WILDCARD_PRICE_USD
                            or abs(raw_chg) < MIN_WILDCARD_MOVE_PCT
                        ):
                            continue
                        direction = "JUMPED" if raw_chg > 0 else "DROPPED"
                        emoji = "🚀" if raw_chg > 0 else "🔻"
                        res = await self.alerts.dispatch_alert(
                            dedupe_key=f"wildcard_mover:{sym}:{day_stamp}",
                            symbol=sym,
                            event_type="wildcard_mover",
                            trigger_source="market_radar_wildcard",
                            market_session=session,
                            title=f"{emoji} BIG MOVER OUTSIDE YOUR LIST: {sym} {direction} {raw_chg:+.1f}% (${raw_px:.2f})",
                            body=(
                                f"What happened: {mrow.get('company_name', sym)} ({sym}) made a huge move ({raw_chg:+.1f}%) to ${raw_px:.2f}.\n"
                                "Simple rules: NEVER short a meme rocket. Keep your $500/mo Core safe — if you ever test a big mover, "
                                "practice in the 90d Sandbox first or use at most $50-$100 spare cash and cash out fast "
                                "(sell half at +25%-50%, hard -10% stop). (Info alert only — not financial advice.)"
                            ),
                            trading_date_et=day_stamp,
                            daily_limit=MAX_DAILY_WILDCARD_ALERTS,
                            details={"price": raw_px, "change_pct": raw_chg, "event_kind": mrow.get("event_kind")},
                        )
                        if res.get("dispatched"):
                            wildcard_alerts += 1
        except Exception as exc:
            logger.warning("Market movers radar slice failed: %s", redact_exc(exc))

        # 2. Market-Wide Breaking News (isolated so news outage cannot block movers/IPOs)
        try:
            existing_radar = await self.db.select("market_radar_events", params={"select": "external_id"})
            seen_ids = {str(r["external_id"]) for r in existing_radar if isinstance(r, dict) and r.get("external_id")}

            general_news = await self.market_data.fetch_general_market_news(limit=40)
            if not isinstance(general_news, list):
                general_news = []
            valid_news = [item for item in general_news if isinstance(item, dict)]
            high_signal = [
                item
                for item in valid_news
                if any(
                    kw in f"{item.get('headline', '')} {item.get('summary', '')}".lower()
                    for kw in RADAR_SIGNAL_KEYWORDS
                )
            ]
            pool = high_signal[:10] if len(high_signal) >= 4 else (high_signal + valid_news)[:10]

            for item in pool:
                raw_id = str(item.get("id") or "").strip()
                if not raw_id:
                    continue
                ext_id = f"mktnews:{raw_id}"
                if ext_id in seen_ids:
                    continue
                headline = str(item.get("headline") or "").strip()
                summary = str(item.get("summary") or "").strip()
                if not headline:
                    continue

                triaged = await self.ai_cache.triage_market_radar_headline(headline, summary)
                if triaged["category"] == "noise" and triaged["severity_score"] < 4:
                    continue

                raw_ts = item.get("datetime")
                published_at = (
                    datetime.fromtimestamp(raw_ts, tz=timezone.utc).isoformat()
                    if isinstance(raw_ts, (int, float)) and math.isfinite(raw_ts)
                    else now_iso
                )

                row = {
                    "external_id": ext_id,
                    "event_kind": triaged["event_kind"],
                    "symbol": triaged["symbol"],
                    "company_name": triaged["company_name"],
                    "headline": headline,
                    "source": item.get("source") or "Finnhub Market Wire",
                    "url": item.get("url"),
                    "change_pct": None,
                    "price": None,
                    "category": triaged["category"],
                    "severity_score": int(triaged["severity_score"]),
                    "ai_summary": triaged["ai_summary"],
                    "published_at": published_at,
                }
                await self.db.insert("market_radar_events", row, upsert=True, on_conflict="external_id")
                seen_ids.add(ext_id)
                news_saved += 1
        except Exception as exc:
            logger.warning("Market news radar slice failed: %s", redact_exc(exc))

        # 3. Upcoming & Recent IPO Calendar (isolated, null-safe, skips withdrawn, persistent daily ET quota)
        try:
            ipo_items = await self.market_data.fetch_ipo_calendar(days_back=14, days_ahead=60)
            if not isinstance(ipo_items, list):
                ipo_items = []
            ipo_rows: list[dict[str, Any]] = []
            seen_ipo_ids: set[str] = set()
            for ipo in ipo_items[:40]:
                if not isinstance(ipo, dict):
                    continue  # H12: Guard against null/malformed IPO items
                name = str(ipo.get("name") or "").strip()
                if not name:
                    continue
                sym = str(ipo.get("symbol") or "").strip().upper() or None
                ipo_date = str(ipo.get("date") or "")[:10] or None
                row_id = f"{ipo_date or 'tbd'}:{sym or name[:24]}".lower().replace(" ", "_")
                if row_id in seen_ipo_ids:
                    continue
                seen_ipo_ids.add(row_id)
                raw_shares = _safe_float(ipo.get("numberOfShares"))
                shares = int(raw_shares) if raw_shares is not None and raw_shares >= 0 else None
                ipo_rows.append(
                    {
                        "id": row_id,
                        "symbol": sym,
                        "company_name": name,
                        "ipo_date": ipo_date,
                        "exchange": ipo.get("exchange"),
                        "price_range": str(ipo.get("price")) if ipo.get("price") is not None else None,
                        "shares": shares,
                        "status": str(ipo.get("status") or "expected").strip().lower(),
                        "updated_at": now_iso,
                    }
                )
            if ipo_rows:
                await self.db.insert("ipo_calendar_cache", ipo_rows, upsert=True, on_conflict="id")
                ipos_saved = len(ipo_rows)

                if self.alerts is not None:
                    ipo_sent_today = await self.alerts.count_sent_today("ipo_launch", day_stamp)
                    for ipo_row in ipo_rows:
                        if ipo_sent_today + ipo_alerts >= MAX_DAILY_IPO_ALERTS:
                            break
                        if str(ipo_row.get("status") or "").lower() in SKIPPED_IPO_STATUSES:
                            continue  # H12: Never alert on withdrawn/cancelled IPOs!
                        name_low = str(ipo_row.get("company_name") or "").lower()
                        sym = ipo_row.get("symbol")
                        ipo_date_str = ipo_row.get("ipo_date")
                        px_floor = _parse_ipo_price_floor(ipo_row.get("price_range"))
                        is_mega = any(kw in name_low for kw in MEGA_IPO_KEYWORDS)
                        days_away: int | None = None
                        if ipo_date_str:
                            try:
                                days_away = (date.fromisoformat(ipo_date_str) - ref_date).days
                            except ValueError:
                                days_away = None

                        qualifies_major = (
                            px_floor >= MIN_MAJOR_IPO_PRICE_USD
                            and days_away is not None
                            and -1 <= days_away <= 7
                        )
                        qualifies_mega = is_mega and (days_away is None or -1 <= days_away <= 60)
                        if not (qualifies_major or qualifies_mega):
                            continue

                        label = sym or ipo_row["company_name"]
                        res = await self.alerts.dispatch_alert(
                            dedupe_key=f"ipo_launch:{ipo_row['id']}",
                            symbol=sym,
                            event_type="ipo_launch",
                            trigger_source="ipo_calendar_auto",
                            market_session=session,
                            title=f"🆕 NEW IPO ALERT: {ipo_row['company_name']} ({label}) — {ipo_date_str or 'Upcoming'}",
                            body=(
                                f"What's happening: {ipo_row['company_name']} plans to go public on {ipo_row.get('exchange') or 'US market'} "
                                f"(estimated price: {ipo_row.get('price_range') or 'TBD'}).\n"
                                "What to know: Brand-new IPOs often jump on Day 1 and dip later. Stocker will automatically track and add "
                                "this stock to Top 50 screening once it has 40+ days of real trading above $10. (Info alert only.)"
                            ),
                            trading_date_et=day_stamp,
                            daily_limit=MAX_DAILY_IPO_ALERTS,
                            details={
                                "company_name": ipo_row["company_name"],
                                "ipo_date": ipo_date_str,
                                "price_range": ipo_row.get("price_range"),
                                "is_mega_ipo": is_mega,
                            },
                        )
                        if res.get("dispatched"):
                            ipo_alerts += 1
        except Exception as exc:
            logger.warning("IPO calendar radar slice failed: %s", redact_exc(exc))

        return {
            "movers_saved": movers_saved,
            "news_saved": news_saved,
            "ipos_saved": ipos_saved,
            "wildcard_alerts": wildcard_alerts,
            "ipo_alerts": ipo_alerts,
        }
