"""Market data clients for apps/worker ONLY.

Hard Constraint #2: Only apps/worker accesses FINNHUB_API_KEY and enforces <= 60 REST calls/min.
Combines Finnhub (quotes, validation, news, earnings), Twelve Data / Tiingo (OHLCV + SPY),
and FMP + SEC EDGAR (5-yr fundamentals).
"""

from __future__ import annotations

import logging
import math
import os
import re
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

import httpx

from config import FINNHUB_MAX_REST_CALLS_PER_MIN, WorkerSettings
from rate_limiter import SlidingWindowRateLimiter
from redaction import redact_exc

logger = logging.getLogger(__name__)


def _redact_exc(exc: Exception) -> str:
    return redact_exc(exc)


def quote_price(value: Any) -> float | None:
    """Only accept numeric JSON values representable as positive database prices."""
    if type(value) not in (int, float) or not 0 < value < 10**10:
        return None
    price = float(value)
    return price if math.isfinite(price) and 0 < round(price, 4) < 10**10 else None


def regular_observation(value: Any) -> str | None:
    from alert_dispatcher import classify_market_session

    if not isinstance(value, str):
        return None
    try:
        observed = datetime.fromisoformat(value)
        if observed.tzinfo is None:
            return None
        observed = observed.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None
    if not 0 <= time.time() - observed.timestamp() <= 5 * 86400:
        return None
    return observed.isoformat() if classify_market_session(observed) == "regular" else None


class MarketDataClient:
    """Unified rate-limited market data provider for background hydration and polling."""

    def __init__(
        self,
        settings: WorkerSettings,
        rate_limiter: SlidingWindowRateLimiter | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.settings = settings
        # H10: Persist Finnhub 60s sliding-window timestamps across container restarts
        # when FINNHUB_RATE_LIMIT_STATE_FILE is configured on a mounted host volume.
        state_file = os.getenv("FINNHUB_RATE_LIMIT_STATE_FILE", "").strip() or None
        self.finnhub_limiter = rate_limiter or SlidingWindowRateLimiter(
            max_calls=FINNHUB_MAX_REST_CALLS_PER_MIN,
            period_seconds=60.0,
            state_file=state_file,
            require_persistence=bool(settings.finnhub_api_key),
        )
        self.twelve_data_limiter = SlidingWindowRateLimiter(max_calls=7, period_seconds=62.0)
        self._spy_bars_cache: tuple[float, list[dict[str, Any]]] | None = None
        self._http = http_client

    async def _get_json(
        self,
        url: str,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        if self._http is not None:
            resp = await self._http.get(url, params=params, headers=headers, timeout=20.0)
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.get(url, params=params, headers=headers)
            resp.raise_for_status()
            return resp.json()

    async def _finnhub_get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        if not self.settings.finnhub_api_key:
            return None
        await self.finnhub_limiter.acquire()
        query = dict(params or {})
        query["token"] = self.settings.finnhub_api_key
        return await self._get_json(f"https://finnhub.io/api/v1{path}", params=query)

    async def validate_symbol(self, symbol: str) -> dict[str, Any]:
        """Validate ticker symbol via Finnhub profile/quote (rate-limited)."""
        clean = symbol.strip().upper()
        if not clean.replace(".", "").replace("-", "").isalnum() or len(clean) > 12:
            raise ValueError(f"Invalid ticker format: {symbol!r}")

        if not self.settings.finnhub_api_key:
            return {"symbol": clean, "company_name": clean, "valid": True}

        profile = await self._finnhub_get("/stock/profile2", {"symbol": clean})
        quote = await self._finnhub_get("/quote", {"symbol": clean})
        if not profile and (not quote or not quote.get("c")):
            raise ValueError(f"Ticker '{clean}' was not found on Finnhub.")

        return {
            "symbol": clean,
            "company_name": (profile or {}).get("name") or clean,
            "quote": quote or {},
            "profile": profile or {},
            "valid": True,
        }

    async def fetch_quote(self, symbol: str) -> dict[str, Any]:
        data = await self._finnhub_get("/quote", {"symbol": symbol.upper()})
        if not isinstance(data, dict):
            return {}
        stamp = data.get("t")
        if type(stamp) is not int or not 0 <= time.time() - stamp <= 5 * 86400:
            return {}
        observation = regular_observation(datetime.fromtimestamp(stamp, timezone.utc).isoformat())
        last_price = quote_price(data.get("c"))
        if observation is None or last_price is None:
            return {}
        return {
            "regular_price_updated_at": observation,
            "last_price": last_price,
            "prev_close": quote_price(data.get("pc")),
            "high": quote_price(data.get("h")),
            "low": quote_price(data.get("l")),
        }

    async def fetch_company_news(self, symbol: str, days_back: int = 3) -> list[dict[str, Any]]:
        today = date.today()
        start = today - timedelta(days=days_back)
        data = await self._finnhub_get(
            "/company-news",
            {"symbol": symbol.upper(), "from": start.isoformat(), "to": today.isoformat()},
        )
        if not isinstance(data, list):
            return []
        return sorted(
            (item for item in data if isinstance(item, dict)),
            key=lambda x: float(x.get("datetime") or 0),
            reverse=True,
        )

    async def fetch_general_market_news(
        self,
        category: str = "general",
        limit: int = 40,
    ) -> list[dict[str, Any]]:
        """Fetch fast breaking market-wide wire (Reuters, CNBC, MarketWatch) via Finnhub /news."""
        data = await self._finnhub_get("/news", {"category": category})
        if not isinstance(data, list):
            return []
        ordered = sorted(
            (item for item in data if isinstance(item, dict)),
            key=lambda x: float(x.get("datetime") or 0),
            reverse=True,
        )
        return ordered[:limit]

    async def fetch_next_earnings_date(self, symbol: str) -> str | None:
        today = date.today()
        end = today + timedelta(days=90)
        data = await self._finnhub_get(
            "/calendar/earnings",
            {"symbol": symbol.upper(), "from": today.isoformat(), "to": end.isoformat()},
        )
        if not isinstance(data, dict):
            return None
        entries = data.get("earningsCalendar") or []
        dates = sorted(e["date"] for e in entries if e.get("date"))
        return dates[0] if dates else None

    async def fetch_historical_earnings(self, symbol: str, limit: int = 8) -> list[dict[str, Any]]:
        """Fetch past earnings dates + EPS surprises via FMP /stable/earnings with Finnhub fallback."""
        clean = symbol.upper()
        events: list[dict[str, Any]] = []

        if self.settings.fmp_api_key:
            try:
                raw = await self._get_json(
                    "https://financialmodelingprep.com/stable/earnings",
                    params={"symbol": clean, "apikey": self.settings.fmp_api_key},
                )
                if isinstance(raw, list):
                    for item in raw:
                        if not isinstance(item, dict) or not item.get("date"):
                            continue
                        eps_act = item.get("epsActual")
                        eps_est = item.get("epsEstimated")
                        if eps_act is None:
                            continue  # future upcoming date, not a completed quarter
                        events.append(
                            {
                                "date": str(item["date"])[:10],
                                "eps_actual": float(eps_act),
                                "eps_estimated": float(eps_est) if eps_est is not None else None,
                            }
                        )
            except Exception as exc:
                logger.warning("FMP earnings fetch failed for %s: %s", clean, _redact_exc(exc))

        if not events and self.settings.finnhub_api_key:
            try:
                raw = await self._finnhub_get("/stock/earnings", {"symbol": clean, "limit": limit})
                if isinstance(raw, list):
                    for item in raw:
                        if not isinstance(item, dict) or not item.get("period"):
                            continue
                        events.append(
                            {
                                "date": str(item["period"])[:10],
                                "eps_actual": item.get("actual"),
                                "eps_estimated": item.get("estimate"),
                                "surprise_pct": item.get("surprisePercent"),
                            }
                        )
            except Exception as exc:
                logger.warning("Finnhub earnings fallback failed for %s: %s", clean, _redact_exc(exc))

        return events[:limit]

    async def fetch_fast_eod_closes(self, symbol: str) -> list[dict[str, Any]]:
        """Fetch ~5Y daily closes fast via FMP EOD light first, falling back to Twelve Data/Tiingo."""
        clean = symbol.upper()
        if self.settings.fmp_api_key:
            try:
                raw = await self._get_json(
                    "https://financialmodelingprep.com/stable/historical-price-eod/light",
                    params={"symbol": clean, "apikey": self.settings.fmp_api_key},
                )
                if isinstance(raw, list) and len(raw) >= 40:
                    bars = [
                        {"date": str(row["date"])[:10], "close": float(row["price"])}
                        for row in reversed(raw)
                        if isinstance(row, dict) and row.get("date") and row.get("price") is not None
                    ]
                    if bars:
                        return bars
            except Exception as exc:
                logger.debug("FMP EOD light fallback for %s: %s", clean, _redact_exc(exc))

        return await self.fetch_historical_closes(clean)

    async def fetch_ipo_calendar(self, days_back: int = 14, days_ahead: int = 60) -> list[dict[str, Any]]:
        """Fetch upcoming & recent IPOs from Finnhub (1 REST call)."""
        today = date.today()
        start = (today - timedelta(days=days_back)).isoformat()
        end = (today + timedelta(days=days_ahead)).isoformat()
        data = await self._finnhub_get("/calendar/ipo", {"from": start, "to": end})
        if isinstance(data, dict) and isinstance(data.get("ipoCalendar"), list):
            return data["ipoCalendar"]
        return []

    async def fetch_market_movers(self) -> dict[str, list[dict[str, Any]]]:
        """Fetch market-wide biggest gainers, losers, and most actives via FMP /stable/."""
        result: dict[str, list[dict[str, Any]]] = {"gainers": [], "losers": [], "actives": []}
        if not self.settings.fmp_api_key:
            return result
        key = self.settings.fmp_api_key
        for bucket, endpoint in (
            ("gainers", "biggest-gainers"),
            ("losers", "biggest-losers"),
            ("actives", "most-actives"),
        ):
            try:
                raw = await self._get_json(
                    f"https://financialmodelingprep.com/stable/{endpoint}",
                    params={"apikey": key},
                )
                if isinstance(raw, list):
                    result[bucket] = raw
            except Exception as exc:
                logger.warning("FMP %s fetch failed: %s", endpoint, _redact_exc(exc))
        return result

    async def fetch_historical_closes(self, symbol: str, outputsize: int = 1260) -> list[dict[str, Any]]:
        """Fetch daily closes (~5 years) from Twelve Data (rate-limited + SPY cached) with Tiingo fallback."""
        clean = symbol.upper()
        if clean == "SPY" and self._spy_bars_cache is not None:
            cached_at, cached_bars = self._spy_bars_cache
            if (time.monotonic() - cached_at) < 21600 and cached_bars:
                return cached_bars

        if self.settings.twelve_data_api_key:
            try:
                await self.twelve_data_limiter.acquire()
                data = await self._get_json(
                    "https://api.twelvedata.com/time_series",
                    params={
                        "symbol": clean,
                        "interval": "1day",
                        "outputsize": outputsize,
                        "apikey": self.settings.twelve_data_api_key,
                    },
                )
                values = data.get("values") if isinstance(data, dict) else None
                if values:
                    bars = [
                        {"date": row["datetime"][:10], "close": float(row["close"])}
                        for row in reversed(values)
                        if row.get("close")
                    ]
                    if clean == "SPY" and bars:
                        self._spy_bars_cache = (time.monotonic(), bars)
                    return bars
            except Exception as exc:
                logger.warning("Twelve Data fetch failed for %s: %s", clean, _redact_exc(exc))

        if self.settings.tiingo_api_key:
            try:
                start = (date.today() - timedelta(days=365 * 5 + 10)).isoformat()
                rows = await self._get_json(
                    f"https://api.tiingo.com/tiingo/daily/{clean}/prices",
                    params={"startDate": start, "token": self.settings.tiingo_api_key},
                )
                if isinstance(rows, list):
                    bars = [
                        {"date": row["date"][:10], "close": float(row["adjClose"])}
                        for row in rows
                        if row.get("adjClose")
                    ]
                    if clean == "SPY" and bars:
                        self._spy_bars_cache = (time.monotonic(), bars)
                    return bars
            except Exception as exc:
                logger.warning("Tiingo fetch failed for %s: %s", clean, _redact_exc(exc))

        return []

    async def fetch_peer_symbols(self, symbol: str, limit: int = 3) -> list[str]:
        """Fetch top peer tickers using Finnhub (rate-limited) with FMP fallback."""
        clean = symbol.upper()
        peers: list[str] = []

        if self.settings.finnhub_api_key:
            try:
                raw = await self._finnhub_get("/stock/peers", {"symbol": clean})
                if isinstance(raw, list):
                    peers = [
                        str(p).upper()
                        for p in raw
                        if isinstance(p, str)
                        and p.upper() != clean
                        and "." not in p
                        and len(p) <= 6
                    ]
            except Exception as exc:
                logger.warning("Finnhub peers fetch failed for %s: %s", clean, _redact_exc(exc))

        if not peers and self.settings.fmp_api_key:
            try:
                raw = await self._get_json(
                    "https://financialmodelingprep.com/stable/stock-peers",
                    params={"symbol": clean, "apikey": self.settings.fmp_api_key},
                )
                if isinstance(raw, list):
                    peers = [
                        str(item.get("symbol") or "").upper()
                        for item in raw
                        if isinstance(item, dict) and item.get("symbol") and str(item["symbol"]).upper() != clean
                    ]
            except Exception as exc:
                logger.warning("FMP peers fetch failed for %s: %s", clean, _redact_exc(exc))

        return peers[:limit]

    async def _fetch_single_fmp_snapshot(self, symbol: str) -> dict[str, Any]:
        """Fetch key FMP fundamentals + FCF for a single ticker via FMP /stable/ API."""
        clean = symbol.upper()
        snap: dict[str, Any] = {
            "symbol": clean,
            "name": clean,
            "sector": "Unknown",
            "pe_ratio": None,
            "revenue_growth_pct": None,
            "operating_margin_pct": None,
            "debt_to_equity": None,
            "free_cash_flow": None,
        }
        if self.settings.fmp_api_key:
            key = self.settings.fmp_api_key
            try:
                profile = await self._get_json(
                    "https://financialmodelingprep.com/stable/profile",
                    params={"symbol": clean, "apikey": key},
                )
                if isinstance(profile, list) and profile:
                    p0 = profile[0]
                    snap["name"] = p0.get("companyName") or clean
                    snap["sector"] = p0.get("sector") or "Unknown"
            except Exception as exc:
                logger.warning("FMP profile fetch failed for %s: %s", clean, _redact_exc(exc))

            try:
                ratios = await self._get_json(
                    "https://financialmodelingprep.com/stable/ratios-ttm",
                    params={"symbol": clean, "apikey": key},
                )
                if isinstance(ratios, list) and ratios:
                    r0 = ratios[0]
                    pe = r0.get("priceToEarningsRatioTTM")
                    if pe is None:
                        pe = r0.get("peRatioTTM")
                    if pe is not None:
                        snap["pe_ratio"] = round(float(pe), 2)
                    if r0.get("operatingProfitMarginTTM") is not None:
                        snap["operating_margin_pct"] = round(float(r0["operatingProfitMarginTTM"]) * 100.0, 2)
                    de = r0.get("debtToEquityRatioTTM")
                    if de is None:
                        de = r0.get("debtEquityRatioTTM")
                    if de is not None:
                        snap["debt_to_equity"] = round(float(de), 2)
            except Exception as exc:
                logger.warning("FMP ratios fetch failed for %s: %s", clean, _redact_exc(exc))

            try:
                growth = await self._get_json(
                    "https://financialmodelingprep.com/stable/income-statement-growth",
                    params={"symbol": clean, "limit": 5, "apikey": key},
                )
                if isinstance(growth, list) and growth:
                    g0 = growth[0]
                    rev_g = g0.get("growthRevenue")
                    if rev_g is None:
                        rev_g = g0.get("revenueGrowth")
                    if rev_g is not None:
                        snap["revenue_growth_pct"] = round(float(rev_g) * 100.0, 2)
            except Exception as exc:
                logger.warning("FMP growth fetch failed for %s: %s", clean, _redact_exc(exc))

            try:
                cashflow = await self._get_json(
                    "https://financialmodelingprep.com/stable/cash-flow-statement",
                    params={"symbol": clean, "limit": 1, "apikey": key},
                )
                if isinstance(cashflow, list) and cashflow:
                    c0 = cashflow[0]
                    if c0.get("freeCashFlow") is not None:
                        snap["free_cash_flow"] = float(c0["freeCashFlow"])
                    elif (
                        c0.get("netCashProvidedByOperatingActivities") is not None
                        and c0.get("investmentsInPropertyPlantAndEquipment") is not None
                    ):
                        snap["free_cash_flow"] = float(c0["netCashProvidedByOperatingActivities"]) + float(
                            c0["investmentsInPropertyPlantAndEquipment"]
                        )
            except Exception as exc:
                logger.warning("FMP cashflow fetch failed for %s: %s", clean, _redact_exc(exc))

        # Finnhub /stock/metric fallback fills fundamentals for mid/small-cap tickers outside FMP free tier.
        needs_fallback = any(
            snap[k] is None for k in ("pe_ratio", "revenue_growth_pct", "operating_margin_pct", "debt_to_equity")
        )
        if needs_fallback and self.settings.finnhub_api_key:
            try:
                fh_profile = await self._finnhub_get("/stock/profile2", {"symbol": clean})
                if isinstance(fh_profile, dict) and fh_profile:
                    if snap["name"] == clean and fh_profile.get("name"):
                        snap["name"] = fh_profile["name"]
                    if snap["sector"] == "Unknown" and fh_profile.get("finnhubIndustry"):
                        snap["sector"] = fh_profile["finnhubIndustry"]

                fh_metric_resp = await self._finnhub_get("/stock/metric", {"symbol": clean, "metric": "all"})
                m = (fh_metric_resp or {}).get("metric") if isinstance(fh_metric_resp, dict) else None
                if isinstance(m, dict):
                    if snap["pe_ratio"] is None:
                        pe = m.get("peTTM") or m.get("peBasicExclExtraTTM") or m.get("peAnnual")
                        if pe is not None:
                            snap["pe_ratio"] = round(float(pe), 2)
                    if snap["revenue_growth_pct"] is None:
                        rg = m.get("revenueGrowthTTMYoy") or m.get("revenueGrowthQuarterlyYoy")
                        if rg is not None:
                            snap["revenue_growth_pct"] = round(float(rg), 2)
                    if snap["operating_margin_pct"] is None:
                        om = m.get("operatingMarginTTM") or m.get("operatingMarginAnnual")
                        if om is not None:
                            snap["operating_margin_pct"] = round(float(om), 2)
                    if snap["debt_to_equity"] is None:
                        de = m.get("totalDebt/totalEquityQuarterly") or m.get("totalDebt/totalEquityAnnual")
                        if de is not None:
                            # Finnhub reports D/E as percentage (e.g. 95.0 = 0.95x)
                            de_val = float(de)
                            snap["debt_to_equity"] = round(de_val / 100.0 if de_val > 10.0 else de_val, 2)
            except Exception as exc:
                logger.warning("Finnhub metric fallback failed for %s: %s", clean, _redact_exc(exc))

        return snap

    async def fetch_fundamentals_and_peers(self, symbol: str) -> dict[str, Any]:
        """Fetch 5-year fundamentals, FCF, SEC EDGAR link, and top peer comparison rows."""
        clean = symbol.upper()
        primary = await self._fetch_single_fmp_snapshot(clean)
        peer_symbols = await self.fetch_peer_symbols(clean, limit=3)

        peers_table: list[dict[str, Any]] = [
            {
                "symbol": primary["symbol"],
                "name": primary["name"],
                "pe_ratio": primary["pe_ratio"],
                "revenue_growth_pct": primary["revenue_growth_pct"],
                "operating_margin_pct": primary["operating_margin_pct"],
                "debt_to_equity": primary["debt_to_equity"],
            }
        ]
        peer_pes: list[float] = []
        for peer_sym in peer_symbols:
            snap = await self._fetch_single_fmp_snapshot(peer_sym)
            peers_table.append(
                {
                    "symbol": snap["symbol"],
                    "name": snap["name"],
                    "pe_ratio": snap["pe_ratio"],
                    "revenue_growth_pct": snap["revenue_growth_pct"],
                    "operating_margin_pct": snap["operating_margin_pct"],
                    "debt_to_equity": snap["debt_to_equity"],
                }
            )
            if snap["pe_ratio"] is not None and snap["pe_ratio"] > 0:
                peer_pes.append(float(snap["pe_ratio"]))

        if peer_pes:
            peer_pes.sort()
            mid = len(peer_pes) // 2
            sector_pe = round(
                peer_pes[mid] if len(peer_pes) % 2 == 1 else (peer_pes[mid - 1] + peer_pes[mid]) / 2.0,
                2,
            )
        else:
            sector_pe = 25.0

        return {
            "company_name": primary["name"],
            "sector": primary["sector"],
            "pe_ratio": primary["pe_ratio"],
            "sector_pe": sector_pe,
            "revenue_growth_pct": primary["revenue_growth_pct"],
            "operating_margin_pct": primary["operating_margin_pct"],
            "debt_to_equity": primary["debt_to_equity"],
            "free_cash_flow": primary["free_cash_flow"],
            "sec_edgar_url": f"https://www.sec.gov/edgar/browse/?CIK={clean}",
            "peers": peers_table,
        }

    @staticmethod
    def build_time_machine_series(
        ticker_bars: list[dict[str, Any]],
        spy_bars: list[dict[str, Any]],
    ) -> dict[str, list[dict[str, Any]]]:
        """Build $100 Time Machine series (1Y, 3Y, 5Y) vs SPY deterministically."""
        if not ticker_bars or not spy_bars:
            return {"1Y": [], "3Y": [], "5Y": []}

        spy_by_date = {b["date"]: b["close"] for b in spy_bars}
        aligned = [
            {"date": b["date"], "ticker": b["close"], "spy": spy_by_date[b["date"]]}
            for b in ticker_bars
            if b["date"] in spy_by_date
        ]
        if not aligned:
            return {"1Y": [], "3Y": [], "5Y": []}

        def _window(trading_days: int) -> list[dict[str, Any]]:
            sliced = aligned[-trading_days:] if len(aligned) > trading_days else aligned
            if not sliced:
                return []
            base_t = sliced[0]["ticker"]
            base_s = sliced[0]["spy"]
            step = max(1, len(sliced) // 60)
            sampled = sliced[::step]
            if sampled[-1] != sliced[-1]:
                sampled.append(sliced[-1])
            return [
                {
                    "date": pt["date"],
                    "stock_value": round(100.0 * (pt["ticker"] / base_t), 2),
                    "spy_value": round(100.0 * (pt["spy"] / base_s), 2),
                }
                for pt in sampled
            ]

        return {
            "1Y": _window(252),
            "3Y": _window(252 * 3),
            "5Y": _window(252 * 5),
        }
