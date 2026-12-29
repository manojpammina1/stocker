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
from datetime import datetime, timezone
from typing import Any

from ai_cache import GeminiFlashLiteClient
from db import SupabaseWorkerDB
from market_data import MarketDataClient
from playbooks_engine import score_seasonal_candidate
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


class DiscoveryEngine:
    """Runs background Top 50 seasonal screener, Market Radar movers/news, and IPO Calendar sync."""

    def __init__(
        self,
        db: SupabaseWorkerDB,
        market_data: MarketDataClient,
        ai_cache: GeminiFlashLiteClient,
        sec_13f: SEC13FTracker | None = None,
    ) -> None:
        self.db = db
        self.market_data = market_data
        self.ai_cache = ai_cache
        self.sec_13f = sec_13f or SEC13FTracker(db)

    async def refresh_top50_screener(self, max_symbols: int = 70) -> dict[str, Any]:
        """Scan broad cross-sector universe (stocks + Gold/Silver/Bonds/Defense) and upsert Top 50."""
        overlap_map: dict[str, list[str]] = {}
        try:
            overlap_map = await self.sec_13f.get_symbol_overlap_map()
        except Exception as exc:
            logger.warning("Could not load 13F overlap map: %s", exc)

        candidates: list[dict[str, Any]] = []
        scanned = 0
        for sym, name, sector in SEASONAL_UNIVERSE[:max_symbols]:
            try:
                bars = await self.market_data.fetch_fast_eod_closes(sym)
                if len(bars) < 40:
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
            except Exception as exc:
                logger.warning("Seasonal scan skipped %s: %s", sym, exc)

        # Rank deterministically by all_year_score desc, then positive_months_count desc
        candidates.sort(
            key=lambda c: (c["all_year_score"], c["positive_months_count"], c["return_5y_pct"]),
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
                key=lambda c: (c["all_year_score"], c["positive_months_count"], c["return_5y_pct"]),
                reverse=True,
            )

        now_iso = datetime.now(timezone.utc).isoformat()
        rows_to_upsert = [
            {**item, "rank": idx + 1, "updated_at": now_iso}
            for idx, item in enumerate(top50)
        ]

        if rows_to_upsert:
            await self.db.insert(
                "seasonal_top50_picks",
                rows_to_upsert,
                upsert=True,
                on_conflict="symbol",
            )

        return {"scanned": scanned, "saved_top50": len(rows_to_upsert)}

    async def refresh_market_radar(self) -> dict[str, int]:
        """Refresh market-wide unusual movers, breaking CEO/IPO/squeeze headlines, and IPO Calendar."""
        movers_saved = 0
        news_saved = 0
        ipos_saved = 0
        now_iso = datetime.now(timezone.utc).isoformat()
        day_stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        # 1. Market-Wide Movers (unusual jumps like GameStop, sudden drops, volume surges)
        movers = await self.market_data.fetch_market_movers()
        radar_rows: list[dict[str, Any]] = []

        def _add_mover_bucket(items: list[dict[str, Any]], kind: str, category: str, limit: int) -> None:
            added = 0
            for item in items:
                if added >= limit:
                    break
                sym = str(item.get("symbol") or "").strip().upper()
                if not sym or "." in sym or len(sym) > 6:
                    continue
                price = float(item.get("price") or 0)
                chg = float(item.get("changesPercentage") or 0)
                if price < 5.0:
                    continue  # filter out illiquid penny-stock noise
                if kind in ("mover_jump", "mover_drop") and abs(chg) < 5.0:
                    continue
                name = str(item.get("name") or sym)
                direction = "surged" if chg >= 0 else "dropped"
                severity = 8 if abs(chg) >= 15.0 else (7 if abs(chg) >= 10.0 else 5)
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

        # 2. Market-Wide Breaking News (catches CEO cases, meme jumps, Anthropic/AI IPO buzz)
        existing_radar = await self.db.select("market_radar_events", params={"select": "external_id"})
        seen_ids = {str(r["external_id"]) for r in existing_radar if r.get("external_id")}

        general_news = await self.market_data.fetch_general_market_news(limit=40)
        high_signal = [
            item
            for item in general_news
            if any(
                kw in f"{item.get('headline', '')} {item.get('summary', '')}".lower()
                for kw in RADAR_SIGNAL_KEYWORDS
            )
        ]
        # Fall back to top headlines if keyword filter matched very few
        pool = high_signal[:10] if len(high_signal) >= 4 else (high_signal + general_news)[:10]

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
                if isinstance(raw_ts, (int, float))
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

        # 3. Upcoming & Recent IPO Calendar
        ipo_items = await self.market_data.fetch_ipo_calendar(days_back=14, days_ahead=60)
        ipo_rows: list[dict[str, Any]] = []
        seen_ipo_ids: set[str] = set()
        for ipo in ipo_items[:40]:
            name = str(ipo.get("name") or "").strip()
            if not name:
                continue
            sym = str(ipo.get("symbol") or "").strip().upper() or None
            ipo_date = str(ipo.get("date") or "")[:10] or None
            row_id = f"{ipo_date or 'tbd'}:{sym or name[:24]}".lower().replace(" ", "_")
            if row_id in seen_ipo_ids:
                continue
            seen_ipo_ids.add(row_id)
            raw_shares = ipo.get("numberOfShares")
            shares = int(raw_shares) if isinstance(raw_shares, (int, float)) else None
            ipo_rows.append(
                {
                    "id": row_id,
                    "symbol": sym,
                    "company_name": name,
                    "ipo_date": ipo_date,
                    "exchange": ipo.get("exchange"),
                    "price_range": str(ipo.get("price")) if ipo.get("price") is not None else None,
                    "shares": shares,
                    "status": ipo.get("status") or "expected",
                    "updated_at": now_iso,
                }
            )
        if ipo_rows:
            await self.db.insert("ipo_calendar_cache", ipo_rows, upsert=True, on_conflict="id")
            ipos_saved = len(ipo_rows)

        return {"movers_saved": movers_saved, "news_saved": news_saved, "ipos_saved": ipos_saved}
