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
import math
from contextlib import contextmanager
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
        self._cold_start_wait = require_persistence
        self._require_persistence = require_persistence or (self._state_path is not None)
        self._timestamps: deque[float] = deque()
        self._lock = asyncio.Lock()
        self._persistence_healthy: bool = True
        self._last_persistence_error: str | None = None
        self._cooldown_until: float = 0.0
        if self._state_path is not None:
            self.check_health()

    def _now(self) -> float:
        return time.time() if self._state_path is not None else time.monotonic()

    def _enter_conservative_cooldown(self, now: float, reason: str) -> None:
        self._persistence_healthy = False
        self._last_persistence_error = reason
        self._cooldown_until = now + self.period_seconds
        self._timestamps = deque([now] * self.max_calls)

    @contextmanager
    def _disk_lock(self):
        path = self._state_path
        assert path is not None
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.with_suffix(".lock").open("a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield lock

    def _read_locked(self, lock, now: float) -> None:
        path = self._state_path
        assert path is not None
        if not self._persistence_healthy and now < self._cooldown_until:
            raise RateLimitPersistenceError(self._last_persistence_error)
        try:
            raw = json.loads(path.read_text())
            if not isinstance(raw, list) or any(
                type(t) not in (int, float) or not math.isfinite(t) or t < 0 or t > now
                for t in raw
            ):
                raise ValueError("Invalid persisted observation")
            self._timestamps = deque(sorted(t for t in raw if t > now - self.period_seconds))
        except (FileNotFoundError, ValueError, OverflowError):
            # The separate lock inode survives atomic replacements and deletion of the state file.
            first_boot = lock.tell() == 0 and not path.exists()
            if (not first_boot or self._cold_start_wait) and self._persistence_healthy:
                self._enter_conservative_cooldown(now, "Missing or invalid durable rate-limit state")
                raise RateLimitPersistenceError(self._last_persistence_error)
            self._timestamps.clear()
            self._save_state_sync()
        if lock.tell() == 0:
            lock.write("initialized\n")
            lock.flush()
            os.fsync(lock.fileno())
        self._last_persistence_error = None
        self._persistence_healthy = True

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
            directory_fd = os.open(self._state_path.parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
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

    def check_health(self) -> tuple[bool, str]:
        if self._state_path is None:
            return (not self._require_persistence, "in_memory_mode")
        try:
            with self._disk_lock() as lock:
                self._read_locked(lock, self._now())
                self._save_state_sync()
            return True, "ok"
        except RateLimitPersistenceError as exc:
            return False, str(exc)
        except OSError as exc:
            self._enter_conservative_cooldown(self._now(), str(exc))
            return False, str(exc)

    async def acquire(self) -> None:
        """Wait until a call slot is available within the sliding window (fail-closed & restart-safe)."""
        if self._require_persistence and self._state_path is None:
            raise RateLimitPersistenceError("Durable rate-limit state required")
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
                    try:
                        with self._disk_lock() as lock:
                            now = self._now()
                            self._read_locked(lock, now)
                            if len(self._timestamps) < self.max_calls:
                                self._timestamps.append(now)
                                self._save_state_sync()
                                return
                            sleep_for = self._timestamps[0] + self.period_seconds - now + 0.05
                    except OSError as exc:
                        self._enter_conservative_cooldown(now, str(exc))
                        raise RateLimitPersistenceError(str(exc)) from exc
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
            self.check_health()
        else:
            cutoff = now - self.period_seconds
            while self._timestamps and self._timestamps[0] <= cutoff:
                self._timestamps.popleft()
        return len(self._timestamps)
