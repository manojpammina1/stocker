"""Sliding-window rate limiter enforcing <= 60 Finnhub REST calls per minute.

Fixes Audit Findings H10 & R10:
- Persists call timestamps atomically to disk (flock + fsync + os.replace) so the
  60-second Finnhub REST rate-limit window survives worker deployments and restarts.
- Fails CLOSED on persistence failures, corruption, permission errors, or disk-full
  conditions by imposing a conservative full-window cooldown and reporting unhealthy
  status to GET /ready so a restarted container can NEVER reset to 0/60.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections import deque
from pathlib import Path

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)


class RateLimitPersistenceError(RuntimeError):
    """Raised when required persistent Finnhub rate-limit state cannot be safely read or written."""


class SlidingWindowRateLimiter:
    """Async-safe sliding-window limiter with fail-closed restart-persistent state file."""

    def __init__(
        self,
        max_calls: int = 60,
        period_seconds: float = 60.0,
        *,
        state_file: str | Path | None = None,
        require_persistence: bool = False,
    ) -> None:
        self.max_calls = max_calls
        self.period_seconds = period_seconds
        self._state_path = Path(state_file) if state_file else None
        self._require_persistence = require_persistence or (self._state_path is not None)
        self._timestamps: deque[float] = deque()
        self._lock = asyncio.Lock()
        self._persistence_healthy: bool = True
        self._last_persistence_error: str | None = None
        self._cooldown_until: float = 0.0
        if self._state_path is not None:
            self._load_state_sync()

    def _now(self) -> float:
        return time.time() if self._state_path is not None else time.monotonic()

    def _enter_conservative_cooldown(self, now: float, reason: str) -> None:
        """R10: When durable state is uncertain, assume full 60/60 consumption for 1 full window."""
        self._persistence_healthy = False
        self._last_persistence_error = reason
        self._cooldown_until = max(self._cooldown_until, now + self.period_seconds)
        self._timestamps = deque([now] * self.max_calls)
        logger.warning("Finnhub rate limiter entered fail-closed cooldown (%.0fs): %s", self.period_seconds, reason)

    def _load_state_sync(self) -> None:
        if self._state_path is None:
            return
        now = time.time()
        if not self._state_path.exists():
            # Verify parent directory is writable on startup so permission errors fail fast!
            ok, err = self.check_health()
            if not ok:
                self._enter_conservative_cooldown(now, err)
            return
        try:
            raw_text = self._state_path.read_text(encoding="utf-8")
            raw = json.loads(raw_text)
            if not isinstance(raw, list):
                raise ValueError("Rate-limit state file must contain a JSON array.")
            cutoff = now - self.period_seconds
            valid = sorted(
                float(ts)
                for ts in raw
                if isinstance(ts, (int, float))
                and not isinstance(ts, bool)
                and cutoff < float(ts) <= now + 5.0
            )
            self._timestamps = deque(valid)
            self._persistence_healthy = True
            self._last_persistence_error = None
        except Exception as exc:
            # R10: Corrupted or unreadable state file -> fail CLOSED with full conservative window!
            self._enter_conservative_cooldown(now, f"corrupt/unreadable state file: {type(exc).__name__}: {exc}")

    def _save_state_sync(self) -> None:
        if self._state_path is None:
            return
        now = time.time()
        tmp = self._state_path.with_suffix(".tmp")
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            data = json.dumps(list(self._timestamps))
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, self._state_path)
            self._persistence_healthy = True
            self._last_persistence_error = None
        except Exception as exc:
            try:
                if tmp.exists():
                    tmp.unlink()
            except Exception:
                pass
            # R10: NEVER silently swallow persistence errors! Enter fail-closed cooldown & raise!
            self._enter_conservative_cooldown(now, f"atomic write failed: {type(exc).__name__}: {exc}")
            raise RateLimitPersistenceError(self._last_persistence_error or "Rate limit persistence failed") from exc

    def _sync_with_disk_locked(self, now: float) -> None:
        if self._state_path is None:
            return
        if self._state_path.exists():
            self._load_state_sync()
        cutoff = now - self.period_seconds
        while self._timestamps and self._timestamps[0] <= cutoff:
            self._timestamps.popleft()

    def check_health(self) -> tuple[bool, str]:
        """R10 & R11: Verify rate-limit persistence directory is writable by the current process user."""
        if self._state_path is None:
            if self._require_persistence:
                return (False, "FINNHUB_RATE_LIMIT_STATE_FILE is required but not configured")
            return (True, "in_memory_mode")
        probe = self._state_path.with_suffix(".healthprobe")
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            with open(probe, "w", encoding="utf-8") as fh:
                fh.write("ok")
                fh.flush()
                os.fsync(fh.fileno())
            probe.unlink(missing_ok=True)
            if not self._persistence_healthy and time.time() < self._cooldown_until:
                return (False, self._last_persistence_error or "cooldown_active")
            self._persistence_healthy = True
            self._last_persistence_error = None
            return (True, "ok")
        except Exception as exc:
            msg = f"state path not writable ({self._state_path.parent}): {type(exc).__name__}: {exc}"
            self._persistence_healthy = False
            self._last_persistence_error = msg
            return (False, msg)

    async def acquire(self) -> None:
        """Wait until a call slot is available within the sliding window (fail-closed & restart-safe)."""
        async with self._lock:
            while True:
                now = self._now()
                if now < self._cooldown_until:
                    # R10: Remain blocked until conservative cooldown elapses AND persistence is healthy!
                    ok, err = self.check_health()
                    if not ok:
                        raise RateLimitPersistenceError(
                            f"Finnhub REST calls blocked (fail-closed): {err}"
                        )
                    await asyncio.sleep(min(1.0, self._cooldown_until - now + 0.05))
                    continue

                if self._state_path is not None:
                    lock_path = self._state_path.with_suffix(".lock")
                    try:
                        lock_path.parent.mkdir(parents=True, exist_ok=True)
                        lf = open(lock_path, "a+", encoding="utf-8")
                    except Exception as exc:
                        self._enter_conservative_cooldown(now, f"lock file error: {type(exc).__name__}: {exc}")
                        raise RateLimitPersistenceError(self._last_persistence_error or "Lock file error") from exc

                    with lf:
                        if fcntl is not None:
                            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
                        try:
                            self._sync_with_disk_locked(now)
                            if not self._persistence_healthy:
                                raise RateLimitPersistenceError(
                                    self._last_persistence_error or "Rate limit state corrupted"
                                )
                            if len(self._timestamps) < self.max_calls:
                                self._timestamps.append(now)
                                self._save_state_sync()
                                return
                            sleep_for = (self._timestamps[0] + self.period_seconds) - now + 0.05
                        finally:
                            if fcntl is not None:
                                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
                    if sleep_for > 0:
                        await asyncio.sleep(sleep_for)
                else:
                    cutoff = now - self.period_seconds
                    while self._timestamps and self._timestamps[0] <= cutoff:
                        self._timestamps.popleft()

                    if len(self._timestamps) < self.max_calls:
                        self._timestamps.append(now)
                        return

                    sleep_for = (self._timestamps[0] + self.period_seconds) - now + 0.05
                    if sleep_for > 0:
                        await asyncio.sleep(sleep_for)

    @property
    def recent_call_count(self) -> int:
        now = self._now()
        if self._state_path is not None:
            self._sync_with_disk_locked(now)
        else:
            cutoff = now - self.period_seconds
            while self._timestamps and self._timestamps[0] <= cutoff:
                self._timestamps.popleft()
        return len(self._timestamps)
