"""Single-stream Finnhub WebSocket client with exponential backoff and Supabase Realtime fan-out.

Hard Constraint #2:
- Exactly ONE WebSocket connection from apps/worker.
- Hard cap of 50 unique subscribed symbols.
- Price ticks persist to `shared_tickers` and fan out to browsers via Supabase Realtime.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import random
import time
from datetime import datetime, timezone
from typing import Any

import websockets

from alert_dispatcher import AlertDispatcher, classify_market_session
from config import MAX_ACTIVE_TICKERS, WorkerSettings
from db import SupabaseWorkerDB
from redaction import redact_exc

logger = logging.getLogger(__name__)


class FinnhubWebSocketClient:
    """Single Finnhub WebSocket stream with exponential backoff reconnect."""

    WS_BASE_URL = "wss://ws.finnhub.io"

    def __init__(
        self,
        settings: WorkerSettings,
        db: SupabaseWorkerDB,
        alert_dispatcher: AlertDispatcher,
        *,
        write_throttle_seconds: float = 2.0,
        base_backoff_seconds: float = 1.0,
        max_backoff_seconds: float = 60.0,
    ) -> None:
        self.settings = settings
        self.db = db
        self.alert_dispatcher = alert_dispatcher
        self.write_throttle_seconds = write_throttle_seconds
        self.base_backoff_seconds = base_backoff_seconds
        self.max_backoff_seconds = max_backoff_seconds

        self.connected = False
        self._stop_event = asyncio.Event()
        self._subscribed: set[str] = set()
        self._prev_close_cache: dict[str, float] = {}
        self._last_write_ts: dict[str, float] = {}
        self._last_trade_ts_ms: dict[str, int] = {}
        self._ws: Any = None

    def stop(self) -> None:
        self._stop_event.set()

    async def refresh_symbols_from_db(self) -> list[str]:
        rows = await self.db.select(
            "shared_tickers",
            params={"select": "symbol,prev_close", "status": "in.(active,hydrating)"},
        )
        symbols: list[str] = []
        for row in rows[:MAX_ACTIVE_TICKERS]:
            sym = str(row["symbol"]).strip().upper()
            symbols.append(sym)
            if row.get("prev_close") is not None:
                self._prev_close_cache[sym] = float(row["prev_close"])
        return symbols

    async def sync_subscriptions(self, ws: Any, target_symbols: list[str]) -> None:
        capped = set(target_symbols[:MAX_ACTIVE_TICKERS])
        to_add = capped - self._subscribed
        to_remove = self._subscribed - capped

        for sym in sorted(to_remove):
            await ws.send(json.dumps({"type": "unsubscribe", "symbol": sym}))
            self._subscribed.discard(sym)

        for sym in sorted(to_add):
            await ws.send(json.dumps({"type": "subscribe", "symbol": sym}))
            self._subscribed.add(sym)

    async def handle_trade_tick(
        self,
        symbol: str,
        price: float,
        *,
        market_session: str | None = None,
        force_write: bool = False,
        observation: datetime | None = None,
    ) -> dict[str, Any]:
        """Process a single Finnhub trade tick: update Supabase Realtime & check drop alerts."""
        clean = symbol.strip().upper()
        if isinstance(price, bool) or not math.isfinite(float(price)) or float(price) <= 0:
            return {"symbol": clean, "price": price, "wrote": False, "rejected": True}
        session = market_session or classify_market_session()
        now_mono = time.monotonic()

        wrote = False
        if force_write or (now_mono - self._last_write_ts.get(clean, 0.0)) >= self.write_throttle_seconds:
            self._last_write_ts[clean] = now_mono
            now_iso = (observation or datetime.now(timezone.utc)).isoformat()
            payload: dict[str, Any] = {
                "updated_at": now_iso,
            }
            # R5: Maintain independent regular vs extended-hours observation timestamps!
            if session == "regular":
                payload["last_price"] = round(price, 4)
                payload["regular_price_updated_at"] = now_iso
            else:
                payload["extended_price"] = round(price, 4)
                payload["extended_price_updated_at"] = now_iso
            match = {"symbol": f"eq.{clean}"}
            if getattr(self.db, "configured", False):
                column = "regular_price_updated_at" if session == "regular" else "extended_price_updated_at"
                match.update(status="eq.active", **{"or": f"({column}.is.null,{column}.lt.{now_iso})"})
            updated = await self.db.update("shared_tickers", match, payload)
            if observation and not updated:
                return {"symbol": clean, "wrote": False, "rejected": True}
            wrote = True

        alert_result: dict[str, Any] = {"dispatched": False}
        prev_close = self._prev_close_cache.get(clean)
        if prev_close and prev_close > 0:
            alert_result = await self.alert_dispatcher.evaluate_price_drop(
                symbol=clean,
                current_price=price,
                prev_close=prev_close,
                market_session=session,
            )

        return {"symbol": clean, "price": price, "session": session, "wrote": wrote, "alert": alert_result}

    async def _consume_message(self, raw_message: str | bytes) -> None:
        if isinstance(raw_message, (bytes, bytearray)):
            try:
                raw_message = raw_message.decode("utf-8")
            except UnicodeDecodeError:
                return
        if not isinstance(raw_message, str):
            return
        try:
            payload = json.loads(raw_message)
        except json.JSONDecodeError:
            return
        if not isinstance(payload, dict) or payload.get("type") != "trade":
            return

        data = payload.get("data")
        if not isinstance(data, list):
            return

        # Keep latest valid trade per symbol within each WS batch frame (M11 & E14: reject malformed & out-of-order frames).
        latest_by_symbol: dict[str, tuple[int, float]] = {}
        for item in data:
            if not isinstance(item, dict):
                continue
            sym = item.get("s")
            raw_price = item.get("p")
            if not isinstance(sym, str) or not sym.strip() or raw_price is None or isinstance(raw_price, bool):
                continue
            try:
                price = float(raw_price)
            except (TypeError, ValueError, OverflowError):
                continue
            if not math.isfinite(price) or price <= 0:
                continue
            clean_sym = sym.strip().upper()

            raw_t = item.get("t")
            now_ms = int(time.time() * 1000)
            if type(raw_t) is not int or not 0 <= now_ms - raw_t <= 60_000:
                continue
            observation = datetime.fromtimestamp(raw_t / 1000, timezone.utc)
            session = classify_market_session(observation)
            if session == "closed" or session != classify_market_session():
                continue
            if raw_t <= self._last_trade_ts_ms.get(clean_sym, 0):
                continue
            existing = latest_by_symbol.get(clean_sym)
            if existing is None or raw_t > existing[0]:
                latest_by_symbol[clean_sym] = (raw_t, price)

        for sym, (ts_ms, price) in latest_by_symbol.items():
            self._last_trade_ts_ms[sym] = ts_ms
            observation = datetime.fromtimestamp(ts_ms / 1000, timezone.utc)
            await self.handle_trade_tick(sym, price, market_session=classify_market_session(observation),
                                         observation=observation)

    async def run_forever(self) -> None:
        """Connect to Finnhub WS with exponential-backoff reconnect until stopped."""
        if not self.settings.finnhub_api_key:
            logger.info("FINNHUB_API_KEY not configured; Finnhub WebSocket disabled.")
            return

        attempt = 0
        ws_url = f"{self.WS_BASE_URL}?token={self.settings.finnhub_api_key}"

        while not self._stop_event.is_set():
            try:
                async with websockets.connect(ws_url, ping_interval=20, ping_timeout=20) as ws:
                    self._ws = ws
                    self.connected = True
                    attempt = 0
                    self._subscribed.clear()

                    symbols = await self.refresh_symbols_from_db()
                    await self.sync_subscriptions(ws, symbols)
                    logger.info("Finnhub WS connected; subscribed to %d symbols.", len(self._subscribed))

                    last_sync = time.monotonic()
                    while not self._stop_event.is_set():
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=15.0)
                            if isinstance(raw, (str, bytes, bytearray)):
                                await self._consume_message(raw)
                        except asyncio.TimeoutError:
                            pass

                        if time.monotonic() - last_sync >= 60.0:
                            symbols = await self.refresh_symbols_from_db()
                            await self.sync_subscriptions(ws, symbols)
                            last_sync = time.monotonic()
            except Exception as exc:
                self.connected = False
                self._ws = None
                attempt += 1
                # M11: Bound exponent so long outages never overflow float power
                exponent = min(attempt - 1, 10)
                backoff = min(self.max_backoff_seconds, self.base_backoff_seconds * (2 ** exponent))
                jitter = random.uniform(0.0, min(1.5, backoff * 0.25))
                delay = backoff + jitter
                logger.warning("Finnhub WS disconnected (%s); reconnecting in %.2fs", redact_exc(exc), delay)
                try:
                    await asyncio.wait_for(self._stop_event.wait(), timeout=delay)
                except asyncio.TimeoutError:
                    continue
