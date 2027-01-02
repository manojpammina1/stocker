"""Reevaluate cached satellite opportunities and hand events to the durable outbox."""

from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit
from uuid import UUID

from alert_dispatcher import ET_TZ, classify_market_session

if TYPE_CHECKING:
    from alert_dispatcher import AlertDispatcher
    from db import SupabaseWorkerDB

logger = logging.getLogger(__name__)
SATELLITE_OPPORTUNITY = "satellite_opportunity"
SATELLITE_WINDOW = "satellite_window"
SATELLITE_EVENT_TYPES = frozenset({SATELLITE_OPPORTUNITY, SATELLITE_WINDOW})


@dataclass(frozen=True)
class ReviewWindow:
    close_at: datetime
    prepare_at: datetime
    review_at: datetime
    review_until: datetime


def satellite_review_window(now: datetime) -> ReviewWindow | None:
    local = now.astimezone(ET_TZ)
    # The shared exchange holiday and early-close calendar currently covers these years.
    if not 2026 <= local.year <= 2028:
        return None
    noon = local.replace(hour=12, minute=0, second=0, microsecond=0)
    if classify_market_session(noon) != "regular":
        return None
    close_hour = 16 if classify_market_session(noon.replace(hour=15, minute=15)) == "regular" else 13
    close_at = noon.replace(hour=close_hour)
    return ReviewWindow(
        close_at=close_at,
        prepare_at=close_at - timedelta(minutes=45),
        review_at=close_at - timedelta(minutes=30),
        review_until=close_at - timedelta(minutes=10),
    )


def satellite_notification_copy(event_type: str) -> tuple[str, str] | None:
    link = os.getenv("STOCKER_QUICK_VIEW_URL", "").strip()
    try:
        address = urlsplit(link)
        port = address.port
        valid = (
            address.scheme == "https"
            and bool(address.hostname)
            and address.username is None
            and address.password is None
            and address.path == "/playbook"
            and (port is None or port > 0)
            and not address.netloc.endswith(":")
            and not any(character in link for character in "\\?#")
            and not address.query
            and not address.fragment
            and not any(character.isspace() for character in link)
        )
    except ValueError:
        valid = False
    if not valid or event_type not in SATELLITE_EVENT_TYPES:
        return None
    if event_type == SATELLITE_WINDOW:
        return (
            "Stocker investment review",
            f"Your investment review window is open. Sign in to Quick View for current status.\n{link}",
        )
    return (
        "Stocker opportunity review",
        f"Sign in to Quick View to review current eligibility and funding.\n{link}",
    )


def _event_uuid(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        return str(UUID(value))
    except ValueError:
        return None


async def satellite_delivery_allowed(
    database: SupabaseWorkerDB,
    dedupe_key: str,
    event_type: str,
    trading_date_et: str | None,
    *,
    now: datetime | None = None,
) -> bool:
    checked_at = now or datetime.now(timezone.utc)
    local = checked_at.astimezone(ET_TZ)
    window = satellite_review_window(checked_at)
    event_id = _event_uuid(dedupe_key.removeprefix("satellite:")) if dedupe_key.startswith("satellite:") else None
    if (
        not event_id
        or event_type not in SATELLITE_EVENT_TYPES
        or trading_date_et != local.date().isoformat()
        or window is None
        or classify_market_session(checked_at) != "regular"
        or (event_type == SATELLITE_WINDOW and not window.review_at <= local < window.review_until)
    ):
        return False
    try:
        result = await database.rpc(
            "satellite_event_is_actionable",
            {"p_event_id": event_id, "p_event_type": event_type, "p_market_date": trading_date_et},
        )
    except Exception:
        logger.warning("Satellite notification could not be revalidated")
        return False
    return result is True


class SatelliteOpportunityMonitor:
    def __init__(self, database: SupabaseWorkerDB, dispatcher: AlertDispatcher) -> None:
        self.database = database
        self.dispatcher = dispatcher
        self._scan_lock = asyncio.Lock()

    async def record_screen_result(self, *, succeeded: bool) -> None:
        if not self.database.configured:
            return
        try:
            await self.database.rpc("note_satellite_screen_result", {"p_succeeded": succeeded})
        except Exception:
            logger.warning("Satellite screening status could not be stored")

    async def scan(self, now: datetime | None = None, *, after_daily_refresh: bool = False) -> None:
        if self._scan_lock.locked() or not self.database.configured:
            return
        async with self._scan_lock:
            await self._scan_locked(now or datetime.now(timezone.utc), after_daily_refresh=after_daily_refresh)

    async def _scan_locked(self, now: datetime, *, after_daily_refresh: bool) -> None:
        local = now.astimezone(ET_TZ)
        window = satellite_review_window(now)
        market_open = window is not None and classify_market_session(now) == "regular"
        if not market_open and not after_daily_refresh:
            return
        review_window = market_open and window is not None and window.review_at <= local < window.review_until
        try:
            events = await self.database.rpc(
                "scan_satellite_opportunities",
                {
                    "p_market_open": market_open,
                    "p_review_window": review_window,
                    "p_session_closes_at": window.close_at.isoformat() if window else None,
                },
            )
        except Exception:
            logger.warning("Satellite scan failed. Previous results will expire.")
            return
        if market_open and isinstance(events, list):
            for event in events:
                if isinstance(event, dict):
                    await self._dispatch_event(event, local.date().isoformat())

    async def _dispatch_event(self, event: dict[str, Any], trading_date: str) -> None:
        event_id = _event_uuid(event.get("id"))
        event_type = event.get("event_type")
        if not event_id or not isinstance(event_type, str) or event.get("market_date") != trading_date:
            return
        copy = satellite_notification_copy(event_type)
        if copy is None:
            return
        title, body = copy
        try:
            await self.dispatcher.dispatch_alert(
                dedupe_key=f"satellite:{event_id}",
                symbol=None,
                event_type=event_type,
                trigger_source="satellite_opportunity_monitor",
                market_session="regular",
                title=title,
                body=body,
                details={},
                owner_only=True,
                trading_date_et=trading_date,
            )
            await self.database.rpc("acknowledge_satellite_event", {"p_event_id": event_id})
        except Exception:
            logger.warning("Satellite notification handoff will retry")
