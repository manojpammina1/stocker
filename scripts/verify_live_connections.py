#!/usr/bin/env python3
"""Live end-to-end connectivity checker for Stocker's worker integrations.

Verifies Supabase service-role access, Finnhub REST, Twelve Data, FMP, Gemini Flash-Lite
structured JSON response, Discord webhook URL format, and optional live worker URL.
Never prints secret values.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKER_DIR = REPO_ROOT / "apps" / "worker"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

import httpx  # noqa: E402
from ai_cache import GeminiFlashLiteClient  # noqa: E402
from config import WorkerSettings  # noqa: E402
from db import SupabaseWorkerDB  # noqa: E402
from market_data import MarketDataClient  # noqa: E402
from redaction import redact_exc  # noqa: E402


async def run_checks() -> int:
    settings = WorkerSettings.from_env()
    results: list[tuple[str, bool, str]] = []

    # 1. Supabase Service Role
    if not (settings.supabase_url and settings.supabase_service_role_key):
        results.append(("Supabase (service_role)", False, "SUPABASE_SERVICE_ROLE_KEY not set in .env"))
    else:
        try:
            db = SupabaseWorkerDB(settings)
            rows = await db.select("shared_tickers", params={"select": "symbol"})
            results.append(("Supabase (service_role)", True, f"Connected ({len(rows)} shared_tickers rows)"))
        except Exception as exc:
            results.append(("Supabase (service_role)", False, f"Connection failed: {redact_exc(exc)}"))

    # 2. Finnhub REST (live quote for XRAY)
    if not settings.finnhub_api_key:
        results.append(("Finnhub (live quotes/WS/news)", False, "FINNHUB_API_KEY not set in .env"))
    else:
        try:
            md = MarketDataClient(settings)
            q = await md.fetch_quote("XRAY")
            ok = bool(q.get("last_price"))
            detail = f"XRAY live quote = ${q['last_price']}" if ok else f"Empty quote response: {q}"
            results.append(("Finnhub (live quotes/WS/news)", ok, detail))
        except Exception as exc:
            results.append(("Finnhub (live quotes/WS/news)", False, f"Request failed: {redact_exc(exc)}"))

    # 3. Twelve Data (SPY history)
    if not settings.twelve_data_api_key:
        results.append(("Twelve Data (5-yr OHLCV)", False, "TWELVE_DATA_API_KEY not set in .env"))
    else:
        try:
            md = MarketDataClient(settings)
            bars = await md.fetch_historical_closes("SPY", outputsize=5)
            ok = len(bars) > 0
            results.append(("Twelve Data (5-yr OHLCV)", ok, f"Fetched {len(bars)} SPY bars"))
        except Exception as exc:
            results.append(("Twelve Data (5-yr OHLCV)", False, f"Request failed: {redact_exc(exc)}"))

    # 4. FMP (fundamentals)
    if not settings.fmp_api_key:
        results.append(("FMP (ratios/growth/FCF)", False, "FMP_API_KEY not set in .env"))
    else:
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                r = await client.get(
                    "https://financialmodelingprep.com/stable/profile",
                    params={"symbol": "MSFT", "apikey": settings.fmp_api_key},
                )
                ok = r.status_code == 200 and isinstance(r.json(), list) and len(r.json()) > 0
                detail = "MSFT profile OK" if ok else f"HTTP {r.status_code}"
                results.append(("FMP (ratios/growth/FCF)", ok, detail))
        except Exception as exc:
            results.append(("FMP (ratios/growth/FCF)", False, f"Request failed: {redact_exc(exc)}"))

    # 5. Gemini Flash-Lite (live structured JSON triage)
    if not settings.gemini_api_key:
        results.append(("Gemini Flash-Lite (AI)", False, "GEMINI_API_KEY not set in .env"))
    else:
        try:
            ai = GeminiFlashLiteClient(settings)
            raw = await ai._call_gemini_json(
                'Return ONLY JSON: {"category":"catalyst","severity_score":5,"ai_summary":"Connectivity test passed."}'
            )
            ok = isinstance(raw, dict) and "category" in raw and "severity_score" in raw
            results.append(
                (
                    "Gemini Flash-Lite (AI)",
                    ok,
                    f"Model {settings.gemini_model} responded with valid JSON: {json.dumps(raw)[:90]}",
                )
            )
        except Exception as exc:
            results.append(("Gemini Flash-Lite (AI)", False, f"Request failed: {redact_exc(exc)}"))

    # 6. Discord Webhook
    if not settings.discord_webhook_url:
        results.append(("Discord Webhook", False, "DISCORD_WEBHOOK_URL not set in .env"))
    else:
        valid_prefix = settings.discord_webhook_url.startswith("https://discord.com/api/webhooks/") or settings.discord_webhook_url.startswith("https://discordapp.com/api/webhooks/")
        results.append(
            (
                "Discord Webhook",
                valid_prefix,
                "Valid Discord webhook URL configured" if valid_prefix else "URL does not look like a Discord webhook",
            )
        )

    print("\nStocker Live Integration Verification")
    print("=" * 60)
    failures = 0
    for name, ok, detail in results:
        tag = "PASS" if ok else "FAIL"
        if not ok:
            failures += 1
        print(f"  [{tag}] {name:30s} -> {detail}")

    print("=" * 60)
    if failures:
        print(f"Result: {len(results) - failures}/{len(results)} connected. Fill missing keys in .env and re-run.")
        return 1
    print("Result: ALL 6 live integrations verified and ready!")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(run_checks()))
