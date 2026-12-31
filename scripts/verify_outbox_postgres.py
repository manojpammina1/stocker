"""Run only from the disposable cluster harness, using the actual dispatcher and fake HTTP."""

import asyncio
import json
import os
from pathlib import Path
import sys
import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/worker"))
from alert_dispatcher import AlertDispatcher
from config import WorkerSettings


class TestDatabase:
    configured = True

    async def query(self, sql, **variables):
        args = [os.environ["TEST_PSQL"], "-XAtq", "-h", os.environ["TEST_SOCKET"],
                "-p", os.environ["TEST_PORT"], "-d", "stocker_fresh", "-U", "postgres",
                "-v", "ON_ERROR_STOP=1"]
        for key, value in variables.items():
            args.extend(["-v", f"{key}={value}"])
        process = await asyncio.create_subprocess_exec(*args, stdin=-1, stdout=-1)
        stdout, _ = await process.communicate((("" if sql == "SHOW data_directory;" else "SET ROLE service_role;\n") + sql).encode())
        if process.returncode:
            raise RuntimeError("Isolated PostgreSQL command failed.")
        return stdout.decode().strip()

    async def rpc(self, name, p):
        if name == "claim_alert_outbox":
            raw = await self.query("""
                SELECT public.claim_alert_outbox(:'key', :'event', :'symbol', :'day'::date,
                  NULLIF(:'quota','')::integer, :'payload'::jsonb);
            """, key=p["p_dedupe_key"], event=p["p_event_type"], symbol=p["p_symbol"],
                day=p["p_trading_date_et"], quota=p["p_daily_limit"] or "", payload=json.dumps(p["p_payload"]))
            return json.loads(raw)
        assert name == "get_retryable_alert_outbox"
        return json.loads(await self.query("""
            SELECT coalesce(json_agg(o),'[]') FROM public.get_retryable_alert_outbox(:'n'::integer) o;
        """, n=p["p_limit"]))

    async def update(self, table, match, changes):
        assert table == "alert_outbox"
        allowed = {"status", "pending_channel", "channels_delivered", "last_error", "updated_at"}
        assert changes.keys() <= allowed
        fields = []
        for key in changes:
            expr = f"(:'changes'::jsonb ->> '{key}')"
            if key == "channels_delivered":
                expr += "::jsonb"
            elif key == "updated_at":
                expr += "::timestamptz"
            fields.append(f"{key}={expr}")
        result = await self.query(f"""
            UPDATE public.alert_outbox SET {', '.join(fields)}
            WHERE dedupe_key=:'key' AND attempts=:'attempt'::integer AND status='claimed' RETURNING 1;
        """, key=match["dedupe_key"][3:], attempt=match["attempts"][3:], changes=json.dumps(changes))
        return [1] if result else []

    async def insert(self, table, row):
        assert table == "validation_log"


class Provider:
    def __init__(self):
        self.calls = []
        self.reject = True
        self.timeout_discord = False
        self.disconnect = False

    async def post(self, url, **kwargs):
        self.calls.append(url)
        if self.disconnect and "discord" in url:
            raise httpx.RemoteProtocolError("Accepted, then connection closed")
        if self.timeout_discord and "discord" in url:
            raise httpx.ReadTimeout("uncertain upstream ack")
        if self.reject and "discord" in url:
            raise RuntimeError("HTTP 429")
        return self

    def raise_for_status(self):
        pass


async def main():
    db = TestDatabase()
    # Confirm private data directory again before the first write.
    assert await db.query("SHOW data_directory;") == os.environ["TEST_DATA"]
    provider = Provider()
    settings = WorkerSettings(discord_webhook_url="https://discord.invalid/test",
                              resend_api_key="test", alert_email_to="owner@example.invalid")
    def dispatcher():
        return AlertDispatcher(settings, db, http_client=provider)

    event = dict(dedupe_key="rpc:retry", event_type="rpc_test", symbol="TEST", trading_date_et="2026-12-29",
                 trigger_source="fixture", market_session="regular", title="test", body="test", details={}, daily_limit=1)
    await asyncio.gather(*(dispatcher().dispatch_alert(**event) for _ in range(2)))
    assert len(provider.calls) == 2
    row = await db.query("SELECT attempts||':'||status FROM alert_outbox WHERE dedupe_key='rpc:retry';")
    assert row == "1:failed", row
    assert (await dispatcher().dispatch_alert(**event))["reason"] == "backoff"
    assert (await dispatcher().dispatch_alert(**{**event, "dedupe_key":"rpc:quota"}))["quota_exceeded"]
    await db.query("UPDATE alert_outbox SET attempts=9,next_retry_at=now() WHERE dedupe_key='rpc:retry';")
    await dispatcher().dispatch_alert(**event)
    assert len(provider.calls) == 3 and sum("resend" in u for u in provider.calls) == 1
    await db.query("UPDATE alert_outbox SET next_retry_at=now() WHERE dedupe_key='rpc:retry';")
    assert (await dispatcher().dispatch_alert(**event))["reason"] == "exhausted"
    assert len(provider.calls) == 3

    # Test uncertain acknowledgment (ReadTimeout) surfaces exception, records pending_channel, and blocks blind duplicate resends!
    provider.reject = False
    provider.timeout_discord = True
    uncertain_ev = {**event, "dedupe_key": "rpc:uncertain", "event_type": "rpc_uncertain", "daily_limit": None}
    raised_uncertain = False
    try:
        await dispatcher().dispatch_alert(**uncertain_ev)
    except RuntimeError as exc:
        raised_uncertain = "Uncertain provider acknowledgment" in str(exc)
    assert raised_uncertain, "Expected RuntimeError surfacing uncertain provider acknowledgment"
    pchan = await db.query("SELECT coalesce(pending_channel,'') FROM alert_outbox WHERE dedupe_key='rpc:uncertain';")
    assert pchan == "discord", pchan
    assert (await dispatcher().dispatch_alert(**uncertain_ev))["reason"] == "in_flight"
    await db.query("UPDATE alert_outbox SET updated_at=now()-interval '5 minutes', next_retry_at=now() WHERE dedupe_key='rpc:uncertain';")
    assert (await dispatcher().dispatch_alert(**uncertain_ev))["reason"] == "uncertain_acknowledgment"

    # Test stale-claim recovery after simulated crash >2 minutes ago via process_retry_queue!
    provider.timeout_discord = False
    await db.query("""
        INSERT INTO alert_outbox (dedupe_key, event_type, symbol, trading_date_et, status, attempts, payload, channels_delivered, updated_at, next_retry_at)
        VALUES ('rpc:stale_crash', 'rpc_stale', 'TEST', '2026-12-29', 'claimed', 1,
                '{"title":"Stale Crash","body":"Recover me","trigger_source":"fixture","market_session":"regular","details":{}}'::jsonb,
                '{"resend":true}'::jsonb, now() - interval '5 minutes', now() - interval '1 minute');
    """)
    calls_before = len(provider.calls)
    retry_stats = await dispatcher().retry_failed_outbox(limit=20)
    assert retry_stats["retried"] == 2 and retry_stats["succeeded"] == 2, retry_stats
    # r6b:ok:21 (behind 20 exhausted + 20 empty rows) sends Discord+Resend; rpc:stale_crash (resend=true) sends ONLY Discord!
    new_calls = provider.calls[calls_before:]
    assert new_calls.count("https://discord.invalid/test") == 2 and new_calls.count("https://api.resend.com/emails") == 1, new_calls
    stale_row = await db.query("SELECT attempts||':'||status FROM alert_outbox WHERE dedupe_key='rpc:stale_crash';")
    assert stale_row == "2:sent", stale_row
    r6b_row = await db.query("SELECT attempts||':'||status FROM alert_outbox WHERE dedupe_key='r6b:ok:21';")
    assert r6b_row == "2:sent", r6b_row

    # A provider can accept a POST and disconnect before the HTTP response.
    provider.disconnect = True
    before = len(provider.calls)
    ev = {**uncertain_ev, "dedupe_key": "rpc:disconnect"}
    try:
        await dispatcher().dispatch_alert(**ev)
    except RuntimeError as exc:
        assert "Uncertain provider acknowledgment" in str(exc)
    else:
        raise AssertionError("Remote disconnect did not quarantine the delivery")
    review = "SELECT public.reconcile_alert_delivery('rpc:disconnect', 1, 'discord', true);"
    assert await db.query(review) == "f"  # live claim
    await db.query("""UPDATE alert_outbox SET updated_at=now()-interval '5 minutes', next_retry_at=now()
                      WHERE dedupe_key='rpc:disconnect';""")
    assert (await dispatcher().dispatch_alert(**ev))["reason"] == "uncertain_acknowledgment"
    await dispatcher().retry_failed_outbox(limit=20)
    assert len(provider.calls) == before + 1
    assert await db.query(review.replace("1,", "2,")) == "f"
    assert await db.query(review.replace("discord", "resend")) == "f"
    assert sorted(await asyncio.gather(db.query(review), db.query(review))) == ["f", "t"]
    provider.disconnect = False
    await dispatcher().retry_failed_outbox(limit=20)
    assert provider.calls[before:] == ["https://discord.invalid/test", "https://api.resend.com/emails"]
    assert await db.query("SELECT status FROM alert_outbox WHERE dedupe_key='rpc:disconnect';") == "sent"

    print("Real PostgreSQL claims, concurrent dispatchers, partial quota, backoff, exhaustion, uncertain ack and stale-claim recovery passed.")


if __name__ == "__main__":
    asyncio.run(main())
