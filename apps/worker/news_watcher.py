"""15-minute Finnhub company news watcher + Gemini Flash-Lite triage + 48h earnings monitor.

Hard Constraint #3: Gemini Flash-Lite runs strictly in this background job, never on page load.
"""

from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any

from ai_cache import GeminiFlashLiteClient
from alert_dispatcher import AlertDispatcher
from db import SupabaseWorkerDB
from market_data import MarketDataClient
from playbooks_engine import compute_urgent_risk_action_signal
from redaction import redact_exc
from scoring_engine import calculate_conviction_score

logger = logging.getLogger(__name__)


class NewsWatcher:
    """Polls Finnhub company news, deduplicates by external_id, triages via Gemini, and alerts."""

    def __init__(
        self,
        db: SupabaseWorkerDB,
        market_data: MarketDataClient,
        ai_cache: GeminiFlashLiteClient,
        alert_dispatcher: AlertDispatcher,
    ) -> None:
        self.db = db
        self.market_data = market_data
        self.ai_cache = ai_cache
        self.alert_dispatcher = alert_dispatcher

    async def process_news_item(
        self,
        symbol: str,
        item: dict[str, Any],
        *,
        existing_external_ids: set[str] | None = None,
        market_session: str | None = None,
    ) -> dict[str, Any]:
        """Deduplicate a single Finnhub news item, triage with Gemini Flash-Lite, persist, and alert."""
        clean = symbol.strip().upper()
        external_id = str(item.get("id") or item.get("external_id") or "").strip()
        if not external_id:
            return {"processed": False, "reason": "missing_external_id"}

        if existing_external_ids is not None and external_id in existing_external_ids:
            return {"processed": False, "deduplicated": True, "external_id": external_id}

        existing_row: dict[str, Any] | None = None
        existing = await self.db.select(
            "news_events",
            params={
                "select": "external_id,category,severity_score,alert_sent,headline,ai_summary",
                "external_id": f"eq.{external_id}",
            },
        )
        if existing:
            existing_row = existing[0]
            needs_alert_retry = (
                str(existing_row.get("category") or "") == "urgent_risk"
                and int(existing_row.get("severity_score") or 0) >= 7
                and existing_row.get("alert_sent") is False
            )
            if not needs_alert_retry:
                if existing_external_ids is not None:
                    existing_external_ids.add(external_id)
                return {"processed": False, "deduplicated": True, "external_id": external_id}

            # N6: Retry failed urgent_risk alert without re-calling Gemini!
            retry_res = await self.alert_dispatcher.evaluate_urgent_risk_news(
                symbol=clean,
                external_id=external_id,
                headline=str(existing_row.get("headline") or item.get("headline") or ""),
                category="urgent_risk",
                severity_score=int(existing_row.get("severity_score") or 7),
                ai_summary=str(existing_row.get("ai_summary") or ""),
                market_session=market_session,
            )
            if retry_res.get("dispatched"):
                await self.db.update(
                    "news_events",
                    {"external_id": f"eq.{external_id}"},
                    {"alert_sent": True},
                )
                if existing_external_ids is not None:
                    existing_external_ids.add(external_id)
            return {
                "processed": True,
                "deduplicated": False,
                "retried_alert": True,
                "external_id": external_id,
                "alert": retry_res,
            }

        headline = str(item.get("headline") or "").strip()
        summary = str(item.get("summary") or "").strip()
        triage = await self.ai_cache.triage_news_headline(clean, headline, summary)

        raw_ts = item.get("datetime")
        if isinstance(raw_ts, (int, float)):
            published_at = datetime.fromtimestamp(raw_ts, tz=timezone.utc).isoformat()
        elif isinstance(raw_ts, str) and raw_ts:
            published_at = raw_ts
        else:
            published_at = datetime.now(timezone.utc).isoformat()

        category = triage["category"]
        severity_score = int(triage["severity_score"])
        ai_summary = str(triage["ai_summary"])

        action_signal: dict[str, Any] | None = None
        if category == "urgent_risk" and severity_score >= 7:
            hedge_rows = await self.db.select(
                "seasonal_top50_picks",
                params={
                    "select": "symbol,momentum_12_1_pct,rsi_14,last_price,season_bucket",
                    "season_bucket": "eq.crisis_hedge",
                },
            )
            ticker_rows = await self.db.select(
                "seasonal_top50_picks",
                params={
                    "select": "symbol,momentum_12_1_pct,rsi_14,all_year_score",
                    "symbol": f"eq.{clean}",
                },
            )
            ticker_metrics = ticker_rows[0] if ticker_rows else {}
            action_signal = compute_urgent_risk_action_signal(
                symbol=clean,
                severity_score=severity_score,
                headline=headline,
                ticker_metrics=ticker_metrics,
                hedge_rows=hedge_rows,
            )
            ai_summary = f"{ai_summary} {action_signal['action_note']}".strip()

        alert_result = await self.alert_dispatcher.evaluate_urgent_risk_news(
            symbol=clean,
            external_id=external_id,
            headline=headline,
            category=category,
            severity_score=severity_score,
            ai_summary=ai_summary,
            action_signal=action_signal,
            market_session=market_session,
        )

        news_row = {
            "symbol": clean,
            "external_id": external_id,
            "headline": headline,
            "source": item.get("source"),
            "url": item.get("url"),
            "published_at": published_at,
            "category": category,
            "severity_score": severity_score,
            "ai_summary": ai_summary,
            "alert_sent": bool(alert_result.get("dispatched")),
        }
        await self.db.insert("news_events", news_row, upsert=True, on_conflict="external_id")
        # N6: Only cache external_id as permanently seen if no urgent_risk alert failed delivery
        alert_failed_urgent = (
            category == "urgent_risk" and severity_score >= 7 and not bool(alert_result.get("dispatched"))
        )
        if existing_external_ids is not None and not alert_failed_urgent:
            existing_external_ids.add(external_id)

        if category == "urgent_risk":
            await self.recompute_ticker_score_after_risk(clean)

        return {
            "processed": True,
            "deduplicated": False,
            "external_id": external_id,
            "triage": triage,
            "alert": alert_result,
        }

    async def recompute_ticker_score_after_risk(self, symbol: str) -> None:
        """Deterministically update conviction_score after a new urgent_risk news event."""
        clean = symbol.strip().upper()
        tickers = await self.db.select(
            "shared_tickers",
            params={"select": "symbol,score_breakdown", "symbol": f"eq.{clean}"},
        )
        if not tickers:
            return
        breakdown = tickers[0].get("score_breakdown") or {}
        sub = breakdown.get("sub_scores") or {}

        cutoff = (datetime.now(timezone.utc) - timedelta(days=14)).isoformat()
        recent_risks = await self.db.select(
            "news_events",
            params={
                "select": "id",
                "symbol": f"eq.{clean}",
                "category": "eq.urgent_risk",
                "published_at": f"gte.{cutoff}",
            },
        )

        updated = calculate_conviction_score(
            fundamentals_score=float(sub.get("fundamentals", 60.0)),
            technicals_score=float(sub.get("technicals", 60.0)),
            valuation_score=float(sub.get("valuation", 60.0)),
            news_score=70.0,
            urgent_risks_14d=len(recent_risks),
        )
        await self.db.update(
            "shared_tickers",
            {"symbol": f"eq.{clean}"},
            {
                "conviction_score": updated["total_score"],
                "score_breakdown": updated,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            },
        )

    async def poll_breaking_market_wire(
        self,
        *,
        existing_external_ids: set[str] | None = None,
        max_age_hours: int = 3,
        max_items: int = 6,
    ) -> dict[str, int]:
        """Fast 5-min breaking market-wide wire (Finnhub /news?category=general).

        Reuters/CNBC/MarketWatch wire updates far faster than Yahoo ETF syndication.
        Only triages fresh headlines published within `max_age_hours` to protect free Gemini quota.
        """
        seen_ids = existing_external_ids
        if seen_ids is None:
            existing_rows = await self.db.select(
                "news_events",
                params={"select": "external_id,category,severity_score,alert_sent"},
            )
            seen_ids = {
                str(r["external_id"])
                for r in existing_rows
                if r.get("external_id")
                and not (
                    str(r.get("category") or "") == "urgent_risk"
                    and int(r.get("severity_score") or 0) >= 7
                    and r.get("alert_sent") is False
                )
            }

        processed = 0
        alerts_fired = 0
        cutoff_ts = (datetime.now(timezone.utc) - timedelta(hours=max_age_hours)).timestamp()

        try:
            wire_items = await self.market_data.fetch_general_market_news("general")
        except Exception as exc:
            logger.warning("Breaking market wire poll failed: %s", redact_exc(exc))
            return {"processed": 0, "alerts_fired": 0}

        fresh_candidates = [
            item
            for item in wire_items
            if isinstance(item.get("datetime"), (int, float))
            and float(item["datetime"]) >= cutoff_ts
            and item.get("headline")
        ][:max_items]

        for item in fresh_candidates:
            raw_id = str(item.get("id") or item.get("external_id") or "").strip()
            if not raw_id:
                continue
            wire_item = dict(item)
            wire_item["id"] = f"wire-{raw_id}"
            try:
                res = await self.process_news_item("SPY", wire_item, existing_external_ids=seen_ids)
                if res.get("processed"):
                    processed += 1
                if (res.get("alert") or {}).get("dispatched"):
                    alerts_fired += 1
            except Exception as exc:
                logger.warning("Breaking wire item processing failed: %s", redact_exc(exc))

        return {"processed": processed, "alerts_fired": alerts_fired}

    async def poll_all_tickers(self) -> dict[str, int]:
        """5-minute scheduled job: poll Finnhub breaking wire + company news for active tickers."""
        tickers = await self.db.select(
            "shared_tickers",
            params={"select": "symbol", "status": "eq.active"},
        )
        existing_rows = await self.db.select(
            "news_events",
            params={"select": "external_id,category,severity_score,alert_sent"},
        )
        seen_ids = {
            str(r["external_id"])
            for r in existing_rows
            if r.get("external_id")
            and not (
                str(r.get("category") or "") == "urgent_risk"
                and int(r.get("severity_score") or 0) >= 7
                and r.get("alert_sent") is False
            )
        }

        wire_res = await self.poll_breaking_market_wire(existing_external_ids=seen_ids)
        processed = wire_res["processed"]
        alerts_fired = wire_res["alerts_fired"]

        for row in tickers:
            sym = str(row["symbol"]).upper()
            try:
                items = await self.market_data.fetch_company_news(sym, days_back=7)
                for item in items[:6]:
                    res = await self.process_news_item(sym, item, existing_external_ids=seen_ids)
                    if res.get("processed"):
                        processed += 1
                    if (res.get("alert") or {}).get("dispatched"):
                        alerts_fired += 1
            except Exception as exc:
                logger.warning("News poll failed for %s: %s", sym, redact_exc(exc))

        return {"tickers_polled": len(tickers), "processed": processed, "alerts_fired": alerts_fired}

    async def check_upcoming_earnings_48h(self, today: date | None = None) -> list[dict[str, Any]]:
        """Trigger #3: Alert when earnings fall within 48h on held portfolio_lots or open virtual_trades."""
        ref_date = today or date.today()
        horizon = ref_date + timedelta(days=2)

        all_lots = await self.db.select("portfolio_lots", params={"select": "symbol,status"})
        lots = [r for r in all_lots if str(r.get("status") or "").lower() in ("open", "partial")]
        sandbox = await self.db.select(
            "virtual_trades",
            params={"select": "symbol", "status": "eq.open"},
        )
        held_symbols = {str(r["symbol"]).upper() for r in lots}
        sandbox_symbols = {str(r["symbol"]).upper() for r in sandbox}
        watched = held_symbols | sandbox_symbols
        if not watched:
            return []

        tickers = await self.db.select(
            "shared_tickers",
            params={"select": "symbol,status,next_earnings_date"},
        )
        results: list[dict[str, Any]] = []
        for row in tickers:
            if str(row.get("status") or "active").lower() != "active":
                continue
            sym = str(row["symbol"]).upper()
            earn_str = row.get("next_earnings_date")
            if sym not in watched or not earn_str:
                continue
            try:
                earn_date = date.fromisoformat(str(earn_str)[:10])
            except ValueError:
                continue
            if ref_date <= earn_date <= horizon:
                # H1: Strictly separate private portfolio vs public sandbox earnings alerts so
                # friends NEVER receive wording revealing private 2027 Portfolio holdings!
                if sym in held_symbols:
                    priv_res = await self.alert_dispatcher.dispatch_earnings_48h_alert(
                        symbol=sym,
                        earnings_date=earn_date.isoformat(),
                        source_scope="2027 Portfolio",
                        owner_only=True,
                        dedupe_key=f"earnings_private:{sym}:{earn_date.isoformat()}",
                    )
                    results.append(priv_res)
                if sym in sandbox_symbols:
                    pub_res = await self.alert_dispatcher.dispatch_earnings_48h_alert(
                        symbol=sym,
                        earnings_date=earn_date.isoformat(),
                        source_scope="Swing Sandbox",
                        owner_only=False,
                        dedupe_key=f"earnings_public:{sym}:{earn_date.isoformat()}",
                    )
                    results.append(pub_res)
        return results

    async def check_upcoming_earnings_7d(self, today: date | None = None) -> list[dict[str, Any]]:
        """7-day pre-earnings heads-up for active watchlist tickers with Earnings Playbook summary."""
        ref_date = today or date.today()
        window_start = ref_date + timedelta(days=3)
        window_end = ref_date + timedelta(days=7)

        tickers = await self.db.select(
            "shared_tickers",
            params={"select": "symbol,next_earnings_date,fundamentals", "status": "eq.active"},
        )
        results: list[dict[str, Any]] = []
        for row in tickers:
            sym = str(row["symbol"]).upper()
            earn_str = row.get("next_earnings_date")
            if not earn_str:
                continue
            try:
                earn_date = date.fromisoformat(str(earn_str)[:10])
            except ValueError:
                continue
            if window_start <= earn_date <= window_end:
                playbook = (row.get("fundamentals") or {}).get("earnings_playbook") or {}
                note = str(
                    playbook.get("suggested_approach")
                    or "Check historical pre-earnings drift and gap risk before deciding"
                )
                res = await self.alert_dispatcher.dispatch_earnings_7d_playbook_alert(
                    symbol=sym,
                    earnings_date=earn_date.isoformat(),
                    playbook_note=note,
                )
                results.append(res)
        return results
