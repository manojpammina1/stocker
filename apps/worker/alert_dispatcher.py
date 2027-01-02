"""Multi-channel emergency alert dispatcher + mandatory validation_log writer.

Dispatches alerts to Discord Webhook, Resend Email, and Web Push while deduplicating
and recording EVERY fired event in PostgreSQL `validation_log`.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from config import WorkerSettings
from db import SupabaseWorkerDB
from redaction import redact_exc, redact_text

logger = logging.getLogger(__name__)
ET_TZ = ZoneInfo("America/New_York")

REGULAR_DROP_THRESHOLD_PCT = -5.0
EXTENDED_DROP_THRESHOLD_PCT = -3.0

# NYSE/NASDAQ full-day market holidays (2026-2028) & 1:00 PM ET early-close dates (Fixes M7)
US_MARKET_HOLIDAYS: set[date] = {
    # 2026
    date(2026, 1, 1), date(2026, 1, 19), date(2026, 2, 16), date(2026, 4, 3),
    date(2026, 5, 25), date(2026, 6, 19), date(2026, 7, 3), date(2026, 9, 7),
    date(2026, 11, 26), date(2026, 12, 25),
    # 2027
    date(2027, 1, 1), date(2027, 1, 18), date(2027, 2, 15), date(2027, 3, 26),
    date(2027, 5, 31), date(2027, 6, 18), date(2027, 7, 5), date(2027, 9, 6),
    date(2027, 11, 25), date(2027, 12, 24),
    # 2028
    date(2028, 1, 17), date(2028, 2, 21), date(2028, 4, 14), date(2028, 5, 29),
    date(2028, 6, 19), date(2028, 7, 4), date(2028, 9, 4), date(2028, 11, 23),
    date(2028, 12, 25),
}

US_EARLY_CLOSE_DATES: set[date] = {
    date(2026, 11, 27), date(2026, 12, 24),
    date(2027, 11, 26),
    date(2028, 7, 3), date(2028, 11, 24),
}


def classify_market_session(now: datetime | None = None) -> str:
    """Classify US equity market session in America/New_York respecting NYSE holidays & early closes."""
    current = (now or datetime.now(timezone.utc)).astimezone(ET_TZ)
    d = current.date()
    if current.weekday() >= 5 or d in US_MARKET_HOLIDAYS:
        return "closed"

    minutes = current.hour * 60 + current.minute
    regular_close = 13 * 60 if d in US_EARLY_CLOSE_DATES else 16 * 60
    after_hours_close = 17 * 60 if d in US_EARLY_CLOSE_DATES else 20 * 60

    if 4 * 60 <= minutes < 9 * 60 + 30:
        return "pre_market"
    if 9 * 60 + 30 <= minutes < regular_close:
        return "regular"
    if regular_close <= minutes < after_hours_close:
        return "after_hours"
    return "closed"


class AlertDispatcher:
    """Deduplicating alert dispatcher across Discord, Resend, Web Push, and validation_log."""

    def __init__(
        self,
        settings: WorkerSettings,
        db: SupabaseWorkerDB,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.settings = settings
        self.db = db
        self._http = http_client
        self._sent_keys: set[str] = set()
        self._dedupe_hydrated: bool = False
        self._inflight_locks: dict[str, asyncio.Lock] = {}
        self._channel_delivery_cache: dict[str, dict[str, Any]] = {}
        # R6a: Fail-closed deferred claims during transient DB outages (replayed on next retry poll)
        self._deferred_claims: dict[str, dict[str, Any]] = {}

    @staticmethod
    def _iso_to_et_date(raw: Any) -> str:
        text = str(raw or "").strip()
        if not text:
            return ""
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(ET_TZ).date().isoformat()
        except ValueError:
            return text[:10]

    def has_sent(self, dedupe_key: str) -> bool:
        return dedupe_key in self._sent_keys

    def reset_dedupe_cache(self) -> None:
        self._sent_keys.clear()
        self._channel_delivery_cache.clear()
        self._dedupe_hydrated = True

    async def _get_outbox_row(self, dedupe_key: str) -> dict[str, Any] | None:
        try:
            outbox = await self.db.select(
                "alert_outbox",
                params={
                    "select": "dedupe_key,status,channels_delivered",
                    "dedupe_key": f"eq.{dedupe_key}",
                },
            )
            for r in outbox:
                if str(r.get("dedupe_key")) == dedupe_key:
                    return r
        except Exception:
            pass
        return None

    async def _is_already_sent_in_db(self, dedupe_key: str) -> bool:
        """Check durable alert_outbox first (unbounded history), falling back to validation_log."""
        outbox_row = await self._get_outbox_row(dedupe_key)
        if outbox_row is not None:
            if isinstance(outbox_row.get("channels_delivered"), dict):
                self._channel_delivery_cache[dedupe_key] = dict(outbox_row["channels_delivered"])
            if str(outbox_row.get("status")) == "sent":
                self._sent_keys.add(dedupe_key)
                return True

        # Hydrate recent validation_log entries once if not yet hydrated
        if not self._dedupe_hydrated:
            try:
                rows = await self.db.select(
                    "validation_log",
                    params={"select": "details", "order": "event_time.desc", "limit": "250"},
                )
                for row in rows:
                    details = row.get("details")
                    if isinstance(details, dict) and details.get("dedupe_key"):
                        self._sent_keys.add(str(details["dedupe_key"]))
                self._dedupe_hydrated = True
            except Exception as exc:
                logger.warning("Could not hydrate dedupe keys: %s", redact_exc(exc))
        return dedupe_key in self._sent_keys

    async def count_sent_today(self, event_type: str, trading_date_et: str | None = None) -> int:
        """Persistent Eastern-Time daily alert quota counter (Fixes H12 & N5 across 30m polls & restarts)."""
        day = trading_date_et or datetime.now(ET_TZ).date().isoformat()
        try:
            rows = await self.db.select(
                "alert_outbox",
                params={
                    "select": "dedupe_key,status,event_type,trading_date_et,channels_delivered",
                    "event_type": f"eq.{event_type}",
                    "trading_date_et": f"eq.{day}",
                },
            )
            def _consumed_quota(r: dict[str, Any]) -> bool:
                if str(r.get("status")) == "sent":
                    return True
                ch = r.get("channels_delivered")
                if isinstance(ch, dict):
                    return bool(ch.get("discord") or ch.get("resend") or int(ch.get("web_push_count") or 0) > 0)
                return False

            sent_rows = [
                r
                for r in rows
                if _consumed_quota(r)
                and (r.get("event_type") is None or str(r.get("event_type")) == event_type)
                and (r.get("trading_date_et") is None or str(r.get("trading_date_et"))[:10] == day)
            ]
            if sent_rows:
                return len(sent_rows)
        except Exception:
            pass
        # Fallback to validation_log converting timestamps to America/New_York date (never UTC slice!)
        try:
            vrows = await self.db.select(
                "validation_log",
                params={"select": "event_time,event_type", "event_type": f"eq.{event_type}"},
            )
            return sum(
                1
                for r in vrows
                if (r.get("event_type") is None or str(r.get("event_type")) == event_type)
                and self._iso_to_et_date(r.get("event_time")) == day
            )
        except Exception:
            return 0

    async def _post_json(
        self,
        url: str,
        payload: dict[str, Any],
        headers: dict[str, str] | None = None,
    ) -> bool:
        try:
            if self._http is not None:
                resp = await self._http.post(url, json=payload, headers=headers, timeout=15.0)
                resp.raise_for_status()
                return True
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                return True
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as exc:
            # No request reached the provider. SQL can retry after backoff.
            logger.warning("Alert connection failed: %s", redact_exc(exc))
            return False
        except (httpx.TransportError, httpx.DecodingError) as exc:
            # The remote end may have accepted the request. Leave the durable
            # channel checkpoint intact until an operator verifies delivery.
            raise RuntimeError("Uncertain provider acknowledgment. Review pending channel before retry.") from exc
        except Exception as exc:
            logger.warning("Alert HTTP delivery failed (%s): %s", redact_text(url), redact_exc(exc))
            return False

    async def _send_discord(self, title: str, body: str) -> bool:
        if not self.settings.discord_webhook_url:
            return False
        payload = {
            "content": f"**{title}**\n{body}",
        }
        return await self._post_json(self.settings.discord_webhook_url, payload)

    async def _send_resend_email(self, subject: str, body: str) -> bool:
        if not (self.settings.resend_api_key and self.settings.alert_email_to):
            return False
        payload = {
            "from": self.settings.alert_email_from,
            "to": [self.settings.alert_email_to],
            "subject": subject,
            "text": body,
        }
        headers = {
            "Authorization": f"Bearer {self.settings.resend_api_key}",
            "Content-Type": "application/json",
        }
        return await self._post_json("https://api.resend.com/emails", payload, headers=headers)

    async def _send_web_push(self, title: str, body: str, *, owner_only: bool = False) -> int:
        if not self.settings.vapid_private_key:
            return 0
        try:
            from pywebpush import webpush  # type: ignore
        except Exception:
            return 0

        owner_ids: set[str] | None = None
        if owner_only:
            try:
                owner_rows = await self.db.select(
                    "profiles",
                    params={"select": "id,role", "role": "eq.owner"},
                )
                owner_ids = {str(r["id"]) for r in owner_rows if r.get("id")}
            except Exception as exc:
                logger.warning("Owner lookup failed for private Web Push; suppressing delivery: %s", redact_exc(exc))
                return 0
            if not owner_ids:
                return 0

        subs = await self.db.select("web_push_subscriptions", params={"select": "*"})
        delivered = 0
        for sub in subs:
            if owner_only and str(sub.get("user_id") or "") not in (owner_ids or set()):
                continue  # H1: Never send private portfolio alerts to friend subscriptions!
            try:
                webpush(
                    subscription_info={
                        "endpoint": sub["endpoint"],
                        "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]},
                    },
                    data=json.dumps({"title": title, "body": body}),
                    vapid_private_key=self.settings.vapid_private_key,
                    vapid_claims={"sub": self.settings.vapid_claims_sub},
                )
                delivered += 1
            except Exception as exc:
                logger.warning("Web Push delivery failed: %s", redact_exc(exc))
        return delivered

    async def dispatch_alert(
        self,
        *,
        dedupe_key: str,
        symbol: str | None,
        event_type: str,
        trigger_source: str,
        market_session: str,
        title: str,
        body: str,
        details: dict[str, Any],
        owner_only: bool = False,
        trading_date_et: str | None = None,
        daily_limit: int | None = None,
    ) -> dict[str, Any]:
        """Deliver alert via atomic claim-before-send outbox with per-channel partial retry safety."""
        is_satellite = event_type in {"satellite_opportunity", "satellite_window"}
        if is_satellite:
            from satellite_opportunity_monitor import satellite_delivery_allowed, satellite_notification_copy

            copy = satellite_notification_copy(event_type)
            if copy is None or not await satellite_delivery_allowed(self.db, dedupe_key, event_type, trading_date_et):
                return {"dispatched": False, "reason": "satellite_not_actionable", "dedupe_key": dedupe_key}
            title, body = copy
            symbol = None
            owner_only = True
            details = {}
        lock = self._inflight_locks.setdefault(dedupe_key, asyncio.Lock())
        async with lock:
            if dedupe_key in self._sent_keys:
                return {"dispatched": False, "deduplicated": True, "dedupe_key": dedupe_key}

            et_day = trading_date_et or datetime.now(ET_TZ).date().isoformat()
            discord_cfg = bool(self.settings.discord_webhook_url)
            resend_cfg = bool(self.settings.resend_api_key and self.settings.alert_email_to)
            push_cfg = bool(self.settings.vapid_private_key)
            channels_configured = discord_cfg or resend_cfg or push_cfg
            db_configured = bool(getattr(self.db, "configured", False))

            prior_channels: dict[str, Any] = dict(self._channel_delivery_cache.get(dedupe_key) or {})
            prior_attempts = 0
            claimed_via_rpc = False

            retry_payload = {
                "title": title, "body": body, "trigger_source": trigger_source,
                "market_session": market_session, "owner_only": owner_only,
                "details": details, "daily_limit": daily_limit,
            }

            if db_configured and hasattr(self.db, "rpc"):
                try:
                    claim = await self.db.rpc(
                        "claim_alert_outbox",
                        {
                            "p_dedupe_key": dedupe_key,
                            "p_event_type": event_type,
                            "p_symbol": symbol,
                            "p_trading_date_et": et_day,
                            "p_daily_limit": daily_limit,
                            "p_payload": retry_payload,
                        },
                    )
                    if not isinstance(claim, dict):
                        raise RuntimeError(f"Unexpected claim_alert_outbox response: {type(claim).__name__}")
                    claimed_via_rpc = True
                    if isinstance(claim.get("channels_delivered"), dict):
                        prior_channels = dict(claim["channels_delivered"])
                    prior_attempts = int(claim.get("attempts") or 0)
                    if not claim.get("claimed"):
                        reason = str(claim.get("reason") or "already_sent")
                        if reason == "already_sent":
                            self._sent_keys.add(dedupe_key)
                            self._deferred_claims.pop(dedupe_key, None)
                            return {"dispatched": False, "deduplicated": True, "dedupe_key": dedupe_key}
                        if reason == "daily_quota_reached":
                            self._deferred_claims.pop(dedupe_key, None)
                            return {
                                "dispatched": False,
                                "deduplicated": False,
                                "quota_exceeded": True,
                                "dedupe_key": dedupe_key,
                            }
                        return {
                            "dispatched": False,
                            "deduplicated": True,
                            "in_flight": reason == "in_flight",
                            "reason": reason,
                            "dedupe_key": dedupe_key,
                        }
                except Exception as exc:
                    # R6a: FAIL CLOSED! Never deliver to external Discord/Email/Push without a durable DB claim!
                    logger.warning(
                        "claim_alert_outbox unavailable for %s; failing closed and deferring delivery: %s",
                        dedupe_key,
                        redact_exc(exc),
                    )
                    self._deferred_claims[dedupe_key] = {
                        "dedupe_key": dedupe_key,
                        "symbol": symbol,
                        "event_type": event_type,
                        "trigger_source": trigger_source,
                        "market_session": market_session,
                        "title": title,
                        "body": body,
                        "details": details,
                        "owner_only": owner_only,
                        "trading_date_et": et_day,
                        "daily_limit": daily_limit,
                    }
                    return {
                        "dispatched": False,
                        "deduplicated": False,
                        "delivery_failed": True,
                        "deferred": True,
                        "reason": "outbox_claim_unavailable",
                        "dedupe_key": dedupe_key,
                    }

            if not claimed_via_rpc:
                if await self._is_already_sent_in_db(dedupe_key):
                    return {"dispatched": False, "deduplicated": True, "dedupe_key": dedupe_key}
                prior_channels = dict(self._channel_delivery_cache.get(dedupe_key) or prior_channels)
                try:
                    existing_outbox = await self.db.select(
                        "alert_outbox",
                        params={"select": "attempts,channels_delivered", "dedupe_key": f"eq.{dedupe_key}"},
                    )
                    if existing_outbox:
                        prior_attempts = int(existing_outbox[0].get("attempts") or 0)
                        if isinstance(existing_outbox[0].get("channels_delivered"), dict):
                            for k, v in existing_outbox[0]["channels_delivered"].items():
                                if v and not prior_channels.get(k):
                                    prior_channels[k] = v
                except Exception:
                    pass
                if daily_limit is not None:
                    if await self.count_sent_today(event_type, et_day) >= daily_limit:
                        return {
                            "dispatched": False,
                            "deduplicated": False,
                            "quota_exceeded": True,
                            "dedupe_key": dedupe_key,
                        }

            async def checkpoint(**changes: Any) -> None:
                if not claimed_via_rpc:
                    return
                result = await self.db.update("alert_outbox", {
                    "dedupe_key": f"eq.{dedupe_key}", "attempts": f"eq.{prior_attempts}",
                    "status": "eq.claimed",
                }, {**changes, "updated_at": datetime.now(timezone.utc).isoformat()})
                if not result:
                    raise RuntimeError("Lost alert outbox claim")

            if is_satellite and not await satellite_delivery_allowed(self.db, dedupe_key, event_type, trading_date_et):
                return {"dispatched": False, "reason": "satellite_not_actionable", "dedupe_key": dedupe_key}

            # Only invoke channels that have not yet succeeded for this dedupe_key (prevents duplicate email on Discord retry!)
            discord_ok = bool(prior_channels.get("discord"))
            if discord_cfg and not discord_ok:
                await checkpoint(pending_channel="discord")
                discord_ok = await self._send_discord(title, body)
                prior_channels["discord"] = discord_ok
                await checkpoint(pending_channel=None, channels_delivered=prior_channels)

            resend_ok = bool(prior_channels.get("resend"))
            if resend_cfg and not resend_ok:
                await checkpoint(pending_channel="resend")
                resend_ok = await self._send_resend_email(title, body)
                prior_channels["resend"] = resend_ok
                await checkpoint(pending_channel=None, channels_delivered=prior_channels)

            push_count = int(prior_channels.get("web_push_count") or 0)
            if push_cfg and push_count == 0:
                await checkpoint(pending_channel="web_push")
                push_count = await self._send_web_push(title, body, owner_only=owner_only)
                prior_channels["web_push_count"] = push_count
                await checkpoint(pending_channel=None, channels_delivered=prior_channels)

            merged_channels = {
                "discord": discord_ok,
                "resend": resend_ok,
                "web_push_count": push_count,
            }
            self._channel_delivery_cache[dedupe_key] = merged_channels

            failed_channels: list[str] = []
            if discord_cfg and not discord_ok:
                failed_channels.append("discord")
            if resend_cfg and not resend_ok:
                failed_channels.append("resend")
            if push_cfg and not (discord_cfg or resend_cfg) and push_count == 0:
                failed_channels.append("web_push")

            if db_configured and not channels_configured:
                failed_channels.append("no_channels_configured")
            delivery_failed = (db_configured or channels_configured) and len(failed_channels) > 0

            # Record durable state + retry payload + exponential backoff in alert_outbox (R6a & R6b)
            next_attempts = prior_attempts + 1
            now_utc = datetime.now(timezone.utc)
            backoff_seconds = min(3600, 30 * (2 ** min(max(0, next_attempts - 1), 7)))
            next_retry_iso = (
                (now_utc + timedelta(seconds=backoff_seconds)).isoformat()
                if delivery_failed
                else None
            )
            outbox_persisted = False
            try:
                if claimed_via_rpc:
                    await checkpoint(status="failed" if delivery_failed else "sent",
                                     channels_delivered=merged_channels,
                                     last_error=", ".join(failed_channels) or None)
                else:
                    await self.db.insert(
                        "alert_outbox",
                        {
                            "dedupe_key": dedupe_key,
                            "event_type": event_type,
                            "symbol": symbol,
                            "trading_date_et": et_day,
                            "status": "failed" if delivery_failed else "sent",
                            "attempts": next_attempts,
                            "channels_delivered": merged_channels,
                            "payload": retry_payload,
                            "next_retry_at": next_retry_iso,
                            "last_error": (
                                f"Failed channels: {', '.join(failed_channels)}" if delivery_failed else None
                            ),
                            "updated_at": now_utc.isoformat(),
                        },
                        upsert=True,
                        on_conflict="dedupe_key",
                    )
                outbox_persisted = True
            except Exception as exc:
                logger.warning("Could not write alert_outbox for %s: %s", dedupe_key, redact_exc(exc))
                if not delivery_failed:
                    self._sent_keys.add(dedupe_key)

            self._deferred_claims.pop(dedupe_key, None)

            if delivery_failed:
                return {
                    "dispatched": False,
                    "deduplicated": False,
                    "delivery_failed": True,
                    "failed_channels": failed_channels,
                    "outbox_persisted": outbox_persisted,
                    "dedupe_key": dedupe_key,
                    "channels": merged_channels,
                }

            self._sent_keys.add(dedupe_key)

            log_row = {
                "event_time": now_utc.isoformat(),
                "market_session": market_session,
                "symbol": symbol,
                "event_type": event_type,
                "trigger_source": trigger_source,
                "details": {
                    **details,
                    "dedupe_key": dedupe_key,
                    "owner_only": owner_only,
                    "channels": merged_channels,
                },
                "expected_vs_actual": None,
                "accuracy_verified": False,
            }
            try:
                await self.db.insert("validation_log", log_row)
            except Exception as exc:
                logger.warning("Could not insert validation_log for %s: %s", dedupe_key, redact_exc(exc))

            return {
                "dispatched": True,
                "deduplicated": False,
                "outbox_persisted": outbox_persisted,
                "uncertain_acknowledgment": not outbox_persisted,
                "dedupe_key": dedupe_key,
                "channels": merged_channels,
                "validation_log": log_row,
            }

    async def evaluate_urgent_risk_news(
        self,
        *,
        symbol: str,
        external_id: str,
        headline: str,
        category: str,
        severity_score: int,
        ai_summary: str,
        action_signal: dict[str, Any] | None = None,
        market_session: str | None = None,
    ) -> dict[str, Any]:
        """Trigger #1: category == 'urgent_risk' and severity_score >= 7."""
        if category != "urgent_risk" or severity_score < 7:
            return {"dispatched": False, "reason": "below_urgent_risk_threshold"}

        session = market_session or classify_market_session()
        action_line = ""
        if action_signal and action_signal.get("action_label"):
            action_line = f"\nWhat to consider: {action_signal['action_label']}"
        else:
            action_line = (
                "\nWhat to do: Read the headline on the News tab. Normal market fear = stay calm & hold; "
                "real company fraud/scandal = review exiting."
            )
        return await self.dispatch_alert(
            dedupe_key=f"news:{symbol.upper()}:{external_id}",
            symbol=symbol.upper(),
            event_type="urgent_risk_news",
            trigger_source="news_watcher_gemini",
            market_session=session,
            title=f"🚨 URGENT NEWS ALERT: {symbol.upper()} (Risk {severity_score}/10)",
            body=(
                f"Headline: {headline}\n"
                f"In plain English: {ai_summary}{action_line}\n"
                "(Info alert only — not financial advice.)"
            ),
            details={
                "external_id": external_id,
                "headline": headline,
                "category": category,
                "severity_score": severity_score,
                "ai_summary": ai_summary,
                "action_signal": action_signal,
            },
        )

    async def evaluate_price_drop(
        self,
        *,
        symbol: str,
        current_price: float,
        prev_close: float,
        market_session: str | None = None,
        event_date: str | None = None,
    ) -> dict[str, Any]:
        """Trigger #2: Regular-hours drop <= -5% OR pre/after-hours drop <= -3%."""
        if prev_close <= 0 or current_price <= 0:
            return {"dispatched": False, "reason": "invalid_price_or_prev_close"}

        session = market_session or classify_market_session()
        # E19: Compare raw unrounded percentage so -4.996% NEVER rounds to -5.0% and fires early!
        raw_pct_change = ((current_price - prev_close) / prev_close) * 100.0
        pct_change = round(raw_pct_change, 2)

        if session == "regular":
            threshold = REGULAR_DROP_THRESHOLD_PCT
            session_label = "regular market hours"
        elif session in ("pre_market", "after_hours"):
            threshold = EXTENDED_DROP_THRESHOLD_PCT
            session_label = "before/after market hours"
        else:
            return {"dispatched": False, "reason": "market_closed", "pct_change": pct_change}

        if raw_pct_change > threshold:
            return {
                "dispatched": False,
                "reason": "above_threshold",
                "pct_change": pct_change,
                "threshold": threshold,
            }

        day_key = event_date or datetime.now(ET_TZ).date().isoformat()
        return await self.dispatch_alert(
            dedupe_key=f"drop:{symbol.upper()}:{session}:{day_key}",
            symbol=symbol.upper(),
            event_type="price_drop",
            trigger_source="finnhub_ws",
            market_session=session,
            title=f"📉 SUDDEN DROP ALERT: {symbol.upper()} fell {pct_change:.1f}% to ${current_price:.2f}",
            body=(
                f"What happened: {symbol.upper()} dropped {pct_change:.1f}% from yesterday's close (${prev_close:.2f}) during {session_label}.\n"
                "What to do: Open the News tab to see WHY it dropped. If it's just normal market fear, don't panic-sell; "
                "if there's a real company scandal, review selling. (Info alert only.)"
            ),
            details={
                "current_price": current_price,
                "prev_close": prev_close,
                "pct_change": pct_change,
                "threshold": threshold,
            },
        )

    async def retry_failed_outbox(self, limit: int = 20, *, ignore_backoff: bool = False) -> dict[str, int]:
        """R6a & R6b: Starvation-free background retry worker (filters exhausted/payload-less jobs BEFORE LIMIT!)."""
        retried = 0
        succeeded = 0
        now_utc = datetime.now(timezone.utc)

        # 1. First retry any fail-closed deferred alerts from transient DB claim outages
        for deferred_key in list(self._deferred_claims.keys())[:limit]:
            item = self._deferred_claims.get(deferred_key)
            if not item:
                continue
            retried += 1
            res = await self.dispatch_alert(**item)
            if res.get("dispatched"):
                succeeded += 1

        remaining_limit = max(0, limit - retried)
        if remaining_limit == 0:
            return {"retried": retried, "succeeded": succeeded}

        rows: list[dict[str, Any]] = []
        db_configured = bool(getattr(self.db, "configured", False))
        try:
            if db_configured and hasattr(self.db, "rpc") and not ignore_backoff:
                rpc_rows = await self.db.rpc("get_retryable_alert_outbox", {"p_limit": remaining_limit})
                if isinstance(rpc_rows, list):
                    rows = rpc_rows
            else:
                all_failed = await self.db.select(
                    "alert_outbox",
                    params={
                        "select": "dedupe_key,event_type,symbol,trading_date_et,attempts,payload,next_retry_at,updated_at",
                        "status": "eq.failed",
                        "order": "updated_at.asc",
                    },
                )
                eligible: list[dict[str, Any]] = []
                for r in all_failed:
                    attempts = int(r.get("attempts") or 0)
                    payload = r.get("payload")
                    if attempts >= 10 or not isinstance(payload, dict) or not payload.get("title"):
                        continue
                    if not ignore_backoff and r.get("next_retry_at"):
                        try:
                            nr = datetime.fromisoformat(str(r["next_retry_at"]).replace("Z", "+00:00"))
                            if nr.tzinfo is None:
                                nr = nr.replace(tzinfo=timezone.utc)
                            if nr > now_utc:
                                continue
                        except (ValueError, TypeError):
                            pass
                    eligible.append(r)
                rows = eligible[:remaining_limit]
        except Exception as exc:
            logger.warning("Could not query retryable alert_outbox rows: %s", redact_exc(exc))
            return {"retried": retried, "succeeded": succeeded}

        for row in rows:
            attempts = int(row.get("attempts") or 0)
            payload = row.get("payload")
            if attempts >= 10 or not isinstance(payload, dict) or not payload.get("title"):
                continue
            retried += 1
            res = await self.dispatch_alert(
                dedupe_key=str(row["dedupe_key"]),
                symbol=row.get("symbol"),
                event_type=str(row.get("event_type") or "retry"),
                trigger_source=str(payload.get("trigger_source") or "outbox_retry"),
                market_session=str(payload.get("market_session") or "system"),
                title=str(payload["title"]),
                body=str(payload.get("body") or ""),
                details=dict(payload.get("details") or {}),
                owner_only=bool(payload.get("owner_only")),
                trading_date_et=str(row.get("trading_date_et") or "")[:10] or None,
                daily_limit=payload.get("daily_limit"),
            )
            if res.get("dispatched"):
                succeeded += 1
        return {"retried": retried, "succeeded": succeeded}

    async def dispatch_earnings_48h_alert(
        self,
        *,
        symbol: str,
        earnings_date: str,
        source_scope: str,
        owner_only: bool = False,
        dedupe_key: str | None = None,
    ) -> dict[str, Any]:
        """Trigger #3: Earnings within 48 hours on held or sandbox tickers."""
        key = dedupe_key or (
            f"earnings_private:{symbol.upper()}:{earnings_date}"
            if owner_only
            else f"earnings_public:{symbol.upper()}:{earnings_date}"
        )
        return await self.dispatch_alert(
            dedupe_key=key,
            symbol=symbol.upper(),
            event_type="earnings_48h",
            trigger_source="earnings_calendar_check",
            market_session=classify_market_session(),
            title=f"📅 EARNINGS IN 2 DAYS: {symbol.upper()} ({earnings_date})",
            body=(
                f"What's coming: {symbol.upper()} announces its quarterly profits on {earnings_date} (watched in {source_scope}).\n"
                "What to know: Stock prices often swing big overnight after earnings. Avoid buying brand-new shares right before the report."
            ),
            owner_only=owner_only,
            details={"earnings_date": earnings_date, "source_scope": source_scope},
        )

    async def dispatch_earnings_7d_playbook_alert(
        self,
        *,
        symbol: str,
        earnings_date: str,
        playbook_note: str,
    ) -> dict[str, Any]:
        """7-day pre-earnings playbook heads-up so investors can review historical drift before deciding."""
        return await self.dispatch_alert(
            dedupe_key=f"earnings_7d:{symbol.upper()}:{earnings_date}",
            symbol=symbol.upper(),
            event_type="earnings_7d_playbook",
            trigger_source="earnings_playbook_monitor",
            market_session=classify_market_session(),
            title=f"📅 EARNINGS NEXT WEEK: {symbol.upper()} ({earnings_date})",
            body=(
                f"What's coming: {symbol.upper()} reports quarterly earnings in ~1 week ({earnings_date}).\n"
                f"Past pattern: {playbook_note}.\n"
                f"What to do: Check /ticker/{symbol.upper()} before deciding whether to wait until after earnings."
            ),
            details={"earnings_date": earnings_date, "playbook_note": playbook_note},
        )

    async def dispatch_daily_health_check(
        self,
        *,
        active_ticker_count: int,
        ws_connected: bool,
        day_key: str | None = None,
    ) -> dict[str, Any]:
        """Trigger #4: Daily 9:00 AM ET worker health-check ping."""
        today = day_key or datetime.now(ET_TZ).date().isoformat()
        status_word = "Connected & live" if ws_connected else "Reconnecting"
        return await self.dispatch_alert(
            dedupe_key=f"health:{today}",
            symbol=None,
            event_type="daily_health_check",
            trigger_source="apscheduler_0900_et",
            market_session="system",
            title="✅ Stocker Daily Check-In (9:00 AM ET)",
            body=(
                f"Everything is running smoothly! Watching {active_ticker_count}/50 active stocks & ETFs live "
                f"(Live price feed: {status_word})."
            ),
            details={
                "active_ticker_count": active_ticker_count,
                "ws_connected": ws_connected,
            },
        )
