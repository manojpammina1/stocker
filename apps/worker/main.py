"""FastAPI entrypoint, APScheduler jobs, and Finnhub WS lifecycle for apps/worker."""

from __future__ import annotations

import asyncio
import hmac
import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from fastapi import BackgroundTasks, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from ai_cache import GeminiFlashLiteClient
from alert_dispatcher import AlertDispatcher
from config import MAX_ACTIVE_TICKERS, NEWS_POLL_INTERVAL_MINUTES, WorkerSettings
from db import SupabaseWorkerDB
from discovery_engine import DiscoveryEngine
from finnhub_ws import FinnhubWebSocketClient
from market_data import MarketDataClient, quote_price, regular_observation
from news_watcher import NewsWatcher
from playbooks_engine import (
    compute_earnings_playbook,
    compute_monthly_seasonality,
    compute_next_day_model,
)
from position_monitor import PositionMonitor
from redaction import install_global_log_redaction, redact_exc
from satellite_opportunity_monitor import SatelliteOpportunityMonitor
from sec_13f import SEC13FTracker
from scoring_engine import (
    calculate_conviction_score,
    compute_moving_averages,
    compute_rsi_14,
    compute_traffic_lights,
    derive_sub_scores_from_metrics,
    enforce_ticker_cap,
)

install_global_log_redaction()
logger = logging.getLogger(__name__)
settings = WorkerSettings.from_env()
db = SupabaseWorkerDB(settings)
market_data = MarketDataClient(settings)
ai_cache = GeminiFlashLiteClient(settings)
alert_dispatcher = AlertDispatcher(settings, db)
finnhub_ws = FinnhubWebSocketClient(settings, db, alert_dispatcher)
news_watcher = NewsWatcher(db, market_data, ai_cache, alert_dispatcher)
position_monitor = PositionMonitor(db, alert_dispatcher, market_data=market_data)
sec_13f_tracker = SEC13FTracker(db)
discovery_engine = DiscoveryEngine(db, market_data, ai_cache, sec_13f_tracker, alert_dispatcher)
satellite_monitor = SatelliteOpportunityMonitor(db, alert_dispatcher)
scheduler = AsyncIOScheduler(timezone="America/New_York")
_ticker_admission_lock = asyncio.Lock()


def _verify_worker_secret(provided: str | None) -> None:
    expected = settings.worker_internal_secret
    if not expected:
        raise HTTPException(status_code=503, detail="Worker internal secret not configured.")
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Unauthorized worker request.")


async def refresh_top50_and_scan_satellites() -> dict[str, Any]:
    try:
        result = await discovery_engine.refresh_top50_screener()
    except Exception:
        await satellite_monitor.record_screen_result(succeeded=False)
        raise
    await satellite_monitor.record_screen_result(succeeded=result.get("saved_top50", 0) > 0)
    await satellite_monitor.scan(after_daily_refresh=True)
    return result


async def run_daily_health_check_job() -> None:
    rows = await db.select("shared_tickers", params={"select": "symbol", "status": "eq.active"})
    await alert_dispatcher.dispatch_daily_health_check(
        active_ticker_count=len(rows),
        ws_connected=finnhub_ws.connected,
    )


async def refresh_active_quotes_job() -> dict[str, int]:
    """Rate-limited REST quote sync so prices stay fresh even when WS is quiet or market is closed."""
    if not settings.finnhub_api_key:
        return {"refreshed": 0}
    rows = await db.select(
        "shared_tickers",
        params={"select": "symbol,prev_close", "status": "eq.active"},
    )
    refreshed = 0
    for row in rows[:MAX_ACTIVE_TICKERS]:
        sym = str(row["symbol"]).upper()
        try:
            quote = await market_data.fetch_quote(sym)
            if not isinstance(quote, dict):
                continue
            last_price = quote_price(quote.get("last_price"))
            observed = regular_observation(quote.get("regular_price_updated_at"))
            if last_price is None or observed is None:
                continue
            values = {
                "last_price": round(last_price, 4),
                "regular_price_updated_at": observed,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            prev_close = quote_price(quote.get("prev_close"))
            if prev_close is not None:
                values["prev_close"] = round(prev_close, 4)
            updated = await db.update(
                "shared_tickers",
                {"symbol": f"eq.{sym}", "status": "eq.active",
                 "or": f"(regular_price_updated_at.is.null,regular_price_updated_at.lt.{observed})"},
                values,
            )
            refreshed += bool(updated)
        except Exception as exc:
            logger.warning("Quote refresh failed for %s: %s", sym, redact_exc(exc))
    return {"refreshed": refreshed}


async def refresh_all_fundamentals_job() -> dict[str, int]:
    """Daily post-close full re-hydration of indicators, Time Machine, earnings, and scores."""
    rows = await db.select(
        "shared_tickers",
        params={"select": "symbol", "status": "in.(active,hydrating)"},
    )
    count = 0
    for row in rows[:MAX_ACTIVE_TICKERS]:
        sym = str(row["symbol"]).upper()
        try:
            await hydrate_ticker_background(sym)
            count += 1
        except Exception as exc:
            logger.warning("Daily hydration failed for %s: %s", sym, redact_exc(exc))
    return {"hydrated": count}


async def startup_bootstrap_job() -> None:
    """Run an immediate quote + news + market radar poll on worker startup when API keys are present."""
    if not settings.finnhub_api_key:
        return
    try:
        await refresh_active_quotes_job()
        await news_watcher.poll_all_tickers()
        await news_watcher.check_upcoming_earnings_48h()
        await news_watcher.check_upcoming_earnings_7d()
        await discovery_engine.refresh_market_radar()
    except Exception as exc:
        logger.warning("Startup bootstrap encountered error: %s", redact_exc(exc))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ws_task: asyncio.Task[None] | None = None
    bootstrap_task: asyncio.Task[None] | None = None
    if settings.finnhub_api_key:
        ws_task = asyncio.create_task(finnhub_ws.run_forever())
        bootstrap_task = asyncio.create_task(startup_bootstrap_job())

    scheduler.add_job(
        refresh_active_quotes_job,
        "interval",
        minutes=5,
        id="finnhub_quote_sync_5m",
        replace_existing=True,
    )
    scheduler.add_job(
        news_watcher.poll_all_tickers,
        "interval",
        minutes=NEWS_POLL_INTERVAL_MINUTES,
        id="news_watcher_5m",
        replace_existing=True,
    )
    scheduler.add_job(
        news_watcher.check_upcoming_earnings_48h,
        "interval",
        hours=6,
        id="earnings_48h_check",
        replace_existing=True,
    )
    scheduler.add_job(
        news_watcher.check_upcoming_earnings_7d,
        "interval",
        hours=12,
        id="earnings_7d_playbook_check",
        replace_existing=True,
    )
    scheduler.add_job(
        discovery_engine.refresh_market_radar,
        "interval",
        minutes=30,
        id="market_radar_30m",
        replace_existing=True,
    )
    scheduler.add_job(
        refresh_top50_and_scan_satellites,
        CronTrigger(hour=17, minute=0, timezone="America/New_York"),
        id="seasonal_top50_daily_1700_et",
        replace_existing=True,
    )
    scheduler.add_job(
        sec_13f_tracker.sync_all_superinvestors,
        CronTrigger(day_of_week="sun", hour=10, minute=0, timezone="America/New_York"),
        id="sec_13f_weekly_sun_1000_et",
        replace_existing=True,
    )
    scheduler.add_job(
        run_daily_health_check_job,
        CronTrigger(hour=9, minute=0, timezone="America/New_York"),
        id="daily_health_0900_et",
        replace_existing=True,
    )
    scheduler.add_job(
        refresh_all_fundamentals_job,
        CronTrigger(hour=16, minute=30, timezone="America/New_York"),
        id="daily_hydration_1630_et",
        replace_existing=True,
    )
    scheduler.add_job(
        position_monitor.check_positions,
        "interval",
        minutes=5,
        id="position_monitor_5m",
        replace_existing=True,
    )
    scheduler.add_job(
        alert_dispatcher.retry_failed_outbox,
        "interval",
        minutes=5,
        id="alert_outbox_retry_5m",
        replace_existing=True,
    )
    scheduler.add_job(
        satellite_monitor.scan,
        CronTrigger(minute="*/15", timezone="America/New_York"),
        id="satellite_review_every_quarter_hour",
        replace_existing=True,
        coalesce=True,
        max_instances=1,
        misfire_grace_time=240,
    )
    scheduler.add_job(
        satellite_monitor.scan,
        "date",
        id="satellite_review_startup",
        replace_existing=True,
        misfire_grace_time=120,
    )
    scheduler.start()
    try:
        yield
    finally:
        scheduler.shutdown(wait=False)
        finnhub_ws.stop()
        if ws_task is not None:
            ws_task.cancel()
        if bootstrap_task is not None:
            bootstrap_task.cancel()


app = FastAPI(title="Stocker 24/7 Worker", version="0.3.0", lifespan=lifespan)


class AddTickerRequest(BaseModel):
    symbol: str = Field(min_length=1, max_length=12)
    added_by: str | None = None
    tag: str | None = None
    initial_thesis: str | None = None


async def hydrate_ticker_background(symbol: str, company_name: str | None = None) -> dict[str, Any]:
    """Hydrate fundamentals, historical indicators, conviction score, and cached AI card."""
    clean = symbol.strip().upper()
    quote = await market_data.fetch_quote(clean)
    fundamentals = await market_data.fetch_fundamentals_and_peers(clean)
    bars = await market_data.fetch_historical_closes(clean)
    spy_bars = await market_data.fetch_historical_closes("SPY")
    next_earnings = await market_data.fetch_next_earnings_date(clean)

    closes = [b["close"] for b in bars]
    rsi_14 = compute_rsi_14(closes)
    mas = compute_moving_averages(closes)
    last_price = quote.get("last_price") or (closes[-1] if closes else None)
    prev_close = quote.get("prev_close") or (closes[-2] if len(closes) >= 2 else last_price)
    high_52w = max(closes[-252:]) if closes else None
    low_52w = min(closes[-252:]) if closes else None

    sub_scores = derive_sub_scores_from_metrics(
        revenue_growth_pct=fundamentals.get("revenue_growth_pct"),
        operating_margin_pct=fundamentals.get("operating_margin_pct"),
        debt_to_equity=fundamentals.get("debt_to_equity"),
        rsi_14=rsi_14,
        last_price=last_price,
        ma_50=mas["ma_50"],
        ma_200=mas["ma_200"],
        pe_ratio=fundamentals.get("pe_ratio"),
        sector_pe=fundamentals.get("sector_pe"),
    )
    # M6: Preserve prior 14-day urgent_risk count if news query fails transiently
    prior_urgent_risks = 0
    try:
        prior_rows = await db.select(
            "shared_tickers",
            params={"select": "status,score_breakdown", "symbol": f"eq.{clean}"},
        )
        if prior_rows:
            if str(prior_rows[0].get("status") or "").lower() == "archived":
                return {"symbol": clean, "status": "archived", "skipped_archived": True}
            sb = prior_rows[0].get("score_breakdown") or {}
            if isinstance(sb, dict) and sb.get("urgent_risks_14d") is not None:
                prior_urgent_risks = int(sb["urgent_risks_14d"])
    except Exception as exc:
        logger.warning("Could not inspect prior ticker state for %s: %s", clean, redact_exc(exc))

    urgent_risks_14d = prior_urgent_risks
    try:
        since_14d = (datetime.now(timezone.utc) - timedelta(days=14)).isoformat()
        recent_risks = await db.select(
            "news_events",
            params={
                "select": "id,published_at",
                "symbol": f"eq.{clean}",
                "category": "eq.urgent_risk",
                "published_at": f"gte.{since_14d}",
            },
        )
        urgent_risks_14d = len(recent_risks)
    except Exception as exc:
        logger.warning("Could not refresh 14d urgent_risks for %s; preserving prior count (%d): %s", clean, prior_urgent_risks, redact_exc(exc))

    score_breakdown = calculate_conviction_score(**sub_scores, urgent_risks_14d=urgent_risks_14d)
    traffic_lights = compute_traffic_lights(
        revenue_growth_pct=fundamentals.get("revenue_growth_pct"),
        operating_margin_pct=fundamentals.get("operating_margin_pct"),
        debt_to_equity=fundamentals.get("debt_to_equity"),
        pe_ratio=fundamentals.get("pe_ratio"),
        sector_pe=fundamentals.get("sector_pe"),
    )

    resolved_name = company_name or fundamentals.get("company_name") or clean
    beginner_card = await ai_cache.generate_beginner_card(clean, resolved_name, fundamentals)
    historical_earnings = await market_data.fetch_historical_earnings(clean, limit=8)
    fundamentals["time_machine"] = market_data.build_time_machine_series(bars, spy_bars)
    fundamentals["earnings_playbook"] = compute_earnings_playbook(bars, historical_earnings)
    fundamentals["next_day_model"] = compute_next_day_model(bars, current_rsi=rsi_14)
    fundamentals["monthly_seasonality"] = compute_monthly_seasonality(bars)

    now_iso = datetime.now(timezone.utc).isoformat()
    row: dict[str, Any] = {
        "symbol": clean,
        "status": "active",
        "last_price": last_price,
        "prev_close": prev_close,
        "rsi_14": rsi_14,
        "ma_50": mas["ma_50"],
        "ma_200": mas["ma_200"],
        "high_52w": round(high_52w, 4) if high_52w is not None else None,
        "low_52w": round(low_52w, 4) if low_52w is not None else None,
        "next_earnings_date": next_earnings,
        "conviction_score": score_breakdown["total_score"],
        "score_breakdown": score_breakdown,
        "beginner_card": beginner_card,
        "traffic_lights": traffic_lights,
        "fundamentals": fundamentals,
        "regular_price_updated_at": quote.get("regular_price_updated_at"),
        "updated_at": now_iso,
    }

    # C2, H11, N7, R5, R9: Atomic Postgres row-locked upsert enforces 50-ticker cap,
    # requires prior reservation, skips archived rows, and preserves extended_price_updated_at!
    if getattr(db, "configured", False):
        rpc_out = await db.rpc("upsert_hydrated_ticker", {"p_row": row})
        if isinstance(rpc_out, dict) and rpc_out.get("skipped_archived"):
            return {"symbol": clean, "status": "archived", "skipped_archived": True}
        return row

    cur_rows = await db.select(
        "shared_tickers",
        params={"select": "symbol,status"},
    )
    existing_match = next((r for r in cur_rows if str(r.get("symbol") or "").upper() == clean), None)
    if existing_match and str(existing_match.get("status") or "").lower() == "archived":
        return {"symbol": clean, "status": "archived", "skipped_archived": True}
    if existing_match is None or existing_match.get("status") not in ("active", "hydrating"):
        active_syms = [
            str(r["symbol"]).upper()
            for r in cur_rows
            if r.get("symbol") and str(r.get("status") or "").lower() in ("active", "hydrating")
        ]
        enforce_ticker_cap(active_syms, clean, max_tickers=MAX_ACTIVE_TICKERS)
        raise ValueError(f"Ticker {clean} must be reserved before hydration.")

    await db.insert("shared_tickers", row, upsert=True, on_conflict="symbol")
    return row


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "git_sha": os.getenv("STOCKER_GIT_SHA", "unknown"),
        "max_active_tickers": MAX_ACTIVE_TICKERS,
        "ws_connected": finnhub_ws.connected,
        "finnhub_calls_last_min": market_data.finnhub_limiter.recent_call_count,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/ready")
async def ready(expected_sha: str | None = None) -> dict[str, Any]:
    """H13, N8 & R11: Strict fail-closed readiness probe verifying config, live DB, scheduler,
    rate-limiter persistence, session-aware market feed health, and expected Git SHA."""
    from alert_dispatcher import classify_market_session

    rl_ok, rl_reason = market_data.finnhub_limiter.check_health()
    session = classify_market_session()
    git_sha = os.getenv("STOCKER_GIT_SHA", "unknown")
    sha_ok = bool(git_sha and git_sha != "unknown" and (not expected_sha or git_sha == expected_sha))

    image_sha = os.getenv("STOCKER_IMAGE_SHA")
    if image_sha is not None:
        sha_ok = sha_ok and image_sha == git_sha

    # Market feed health appropriate to the trading session:
    # - Closed market (weekends/holidays/overnight): WS feed not required to be actively streaming.
    # - Open/extended session: require live WS connection (bounded startup grace handled by wait_ready).
    market_feed_ok = True if session == "closed" else bool(finnhub_ws.connected)

    checks = {
        "db_configured": db.configured,
        "worker_secret_configured": bool(settings.worker_internal_secret),
        "finnhub_configured": bool(settings.finnhub_api_key),
        "scheduler_running": bool(scheduler.running),
        "db_ok": False,
        "rate_limiter_ok": rl_ok and rl_reason != "in_memory_mode",
        "market_feed_ok": market_feed_ok,
        "git_sha_ok": sha_ok,
    }
    if getattr(db, "configured", False):
        try:
            await db.select("shared_tickers", params={"select": "symbol", "limit": "1"})
            checks["db_ok"] = True
        except Exception as exc:
            logger.warning("Readiness DB probe failed: %s", redact_exc(exc))

    all_ready = all(checks.values())
    payload = {
        "status": "ready" if all_ready else "not_ready",
        "git_sha": git_sha,
        "market_session": session,
        "ws_connected": finnhub_ws.connected,
        "rate_limiter_status": rl_reason,
        "checks": checks,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    if not all_ready:
        raise HTTPException(status_code=503, detail=payload)
    return payload


@app.post("/api/tickers/add")
async def add_ticker(
    body: AddTickerRequest,
    background_tasks: BackgroundTasks,
    x_worker_secret: str | None = Header(default=None),
) -> dict[str, Any]:
    _verify_worker_secret(x_worker_secret)

    clean = body.symbol.strip().upper()
    try:
        validated = await market_data.validate_symbol(clean)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # H10: Serialize admission & atomically enforce the 50-ticker cap via lock + PostgreSQL RPC (fail closed in prod!)
    async with _ticker_admission_lock:
        if getattr(db, "configured", False):
            try:
                rpc_res = await db.rpc(
                    "reserve_shared_ticker_slot",
                    {
                        "p_symbol": clean,
                        "p_added_by": body.added_by,
                        "p_tag": body.tag,
                        "p_initial_thesis": body.initial_thesis,
                    },
                )
            except Exception as exc:
                err_msg = str(exc)
                if "Hard cap of 50" in err_msg:
                    raise HTTPException(status_code=400, detail="Hard cap of 50 active shared tickers reached.") from exc
                logger.warning("Atomic ticker admission RPC failed for %s: %s", clean, redact_exc(exc))
                raise HTTPException(status_code=503, detail="Database admission service temporarily unavailable.") from exc

            if not (isinstance(rpc_res, dict) and rpc_res.get("admitted")):
                raise HTTPException(status_code=503, detail="Atomic ticker admission did not confirm slot reservation.")
        else:
            existing_rows = await db.select(
                "shared_tickers",
                params={"select": "symbol", "status": "in.(active,hydrating)"},
            )
            existing_symbols = [r["symbol"] for r in existing_rows]
            try:
                enforce_ticker_cap(existing_symbols, clean, max_tickers=MAX_ACTIVE_TICKERS)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc

            seed_row = {
                "symbol": clean,
                "added_by": body.added_by,
                "status": "hydrating",
                "tag": body.tag,
                "initial_thesis": body.initial_thesis,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            await db.insert("shared_tickers", seed_row, upsert=True, on_conflict="symbol")

    background_tasks.add_task(hydrate_ticker_background, clean, validated.get("company_name"))

    return {
        "symbol": clean,
        "status": "hydrating",
        "company_name": validated.get("company_name", clean),
    }


@app.post("/api/tickers/refresh")
async def trigger_live_refresh(
    background_tasks: BackgroundTasks,
    x_worker_secret: str | None = Header(default=None),
) -> dict[str, Any]:
    _verify_worker_secret(x_worker_secret)
    background_tasks.add_task(refresh_active_quotes_job)
    background_tasks.add_task(news_watcher.poll_all_tickers)
    background_tasks.add_task(refresh_all_fundamentals_job)
    return {"status": "refresh_queued", "timestamp": datetime.now(timezone.utc).isoformat()}


@app.post("/api/discovery/refresh")
async def trigger_discovery_refresh(
    background_tasks: BackgroundTasks,
    include_top50: bool = True,
    x_worker_secret: str | None = Header(default=None),
) -> dict[str, Any]:
    _verify_worker_secret(x_worker_secret)
    background_tasks.add_task(discovery_engine.refresh_market_radar)
    if include_top50:
        background_tasks.add_task(refresh_top50_and_scan_satellites)
    return {
        "status": "discovery_refresh_queued",
        "include_top50": include_top50,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
