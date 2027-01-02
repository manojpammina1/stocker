from datetime import datetime

import pytest

from satellite_opportunity_monitor import (
    SATELLITE_OPPORTUNITY,
    SATELLITE_WINDOW,
    SatelliteOpportunityMonitor,
    satellite_delivery_allowed,
    satellite_notification_copy,
    satellite_review_window,
)

EVENT_ID = "11111111-1234-4000-8000-111111111111"


class FakeDatabase:
    configured = True

    def __init__(self, responses=None):
        self.responses = responses or {}
        self.calls = []

    async def rpc(self, name, params):
        self.calls.append((name, params))
        result = self.responses.get(name)
        if isinstance(result, Exception):
            raise result
        return result


class FakeDispatcher:
    def __init__(self):
        self.calls = []

    async def dispatch_alert(self, **kwargs):
        self.calls.append(kwargs)


@pytest.mark.parametrize(
    "now,expected_review,expected_prepare",
    [
        ("2026-07-06T19:30:00+00:00", "15:30", "15:15"),
        ("2026-11-30T20:30:00+00:00", "15:30", "15:15"),
        ("2026-11-27T17:30:00+00:00", "12:30", "12:15"),
    ],
)
def test_exchange_review_window(now, expected_review, expected_prepare):
    window = satellite_review_window(datetime.fromisoformat(now))
    assert window is not None
    assert window.review_at.strftime("%H:%M") == expected_review
    assert window.prepare_at.strftime("%H:%M") == expected_prepare
    assert (window.review_until - window.review_at).total_seconds() == 20 * 60


@pytest.mark.parametrize("now", [
    "2026-06-19T18:00:00+00:00", "2026-11-28T18:00:00+00:00", "2030-07-01T18:00:00+00:00",
])
def test_holidays_weekends_and_uncovered_calendar_fail_closed(now):
    assert satellite_review_window(datetime.fromisoformat(now)) is None


@pytest.mark.asyncio
async def test_dispatcher_receives_generic_owner_handoff(monkeypatch):
    monkeypatch.setenv("STOCKER_QUICK_VIEW_URL", "https://stocker.example/playbook")
    db = FakeDatabase({"scan_satellite_opportunities": [{
        "id": EVENT_ID, "event_type": SATELLITE_OPPORTUNITY, "market_date": "2026-11-30",
        "symbol": "EXAMPLE", "maximum_amount": 50,
    }]})
    dispatcher = FakeDispatcher()
    await SatelliteOpportunityMonitor(db, dispatcher).scan(datetime.fromisoformat("2026-11-30T20:30:00+00:00"))
    assert db.calls[0][1]["p_market_open"] is True
    assert db.calls[0][1]["p_review_window"] is True
    assert db.calls[-1] == ("acknowledge_satellite_event", {"p_event_id": EVENT_ID})
    [alert] = dispatcher.calls
    assert alert["dedupe_key"] == f"satellite:{EVENT_ID}"
    assert alert["symbol"] is None
    assert alert["owner_only"] is True
    assert alert["details"] == {}
    assert "EXAMPLE" not in alert["title"] + alert["body"]
    assert "$50" not in alert["title"] + alert["body"]


@pytest.mark.asyncio
async def test_missed_scan_and_closed_refresh():
    db = FakeDatabase({"scan_satellite_opportunities": []})
    monitor = SatelliteOpportunityMonitor(db, FakeDispatcher())
    await monitor.scan(datetime.fromisoformat("2026-11-30T20:15:00+00:00"))
    await monitor.scan(datetime.fromisoformat("2026-11-30T20:37:00+00:00"))
    await monitor.scan(datetime.fromisoformat("2026-11-30T21:15:00+00:00"))
    await monitor.scan(datetime.fromisoformat("2026-11-30T21:30:00+00:00"), after_daily_refresh=True)
    assert [(params["p_market_open"], params["p_review_window"]) for _, params in db.calls] == [
        (True, False), (True, True), (False, False),
    ]


@pytest.mark.asyncio
async def test_delivery_revalidates_on_every_retry():
    db = FakeDatabase({"satellite_event_is_actionable": True})
    now = datetime.fromisoformat("2026-11-30T20:31:00+00:00")
    key = f"satellite:{EVENT_ID}"
    assert await satellite_delivery_allowed(db, key, SATELLITE_WINDOW, "2026-11-30", now=now)
    db.responses["satellite_event_is_actionable"] = False
    assert not await satellite_delivery_allowed(db, key, SATELLITE_WINDOW, "2026-11-30", now=now)
    db.responses["satellite_event_is_actionable"] = RuntimeError("database unavailable")
    assert not await satellite_delivery_allowed(db, key, SATELLITE_WINDOW, "2026-11-30", now=now)
    assert not await satellite_delivery_allowed(
        db, key, SATELLITE_WINDOW, "2026-11-30", now=datetime.fromisoformat("2026-11-30T20:51:00+00:00"),
    )
    assert len(db.calls) == 3


@pytest.mark.parametrize("url", [
    "", "http://localhost/playbook", "https://example.com/?next=/playbook", "https://u:p@stocker.example/playbook",
    "https://stocker.example:bogus/playbook", "https://stocker.example/playbook/",
])
def test_unverified_quick_view_url_disables_notifications(monkeypatch, url):
    monkeypatch.setenv("STOCKER_QUICK_VIEW_URL", url)
    assert satellite_notification_copy(SATELLITE_OPPORTUNITY) is None
