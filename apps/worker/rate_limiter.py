"""Sliding-window rate limiter enforcing <= 60 Finnhub REST calls per minute.

Fixes Audit Finding H10: optionally persists call timestamps to disk so the 60-second
Finnhub REST rate-limit window survives worker deployments and restarts.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections import deque
from pathlib import Path

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]


class SlidingWindowRateLimiter:
    """Async-safe sliding-window limiter with optional restart-persistent state file."""

    def __init__(
        self,
        max_calls: int = 60,
        period_seconds: float = 60.0,
        *,
        state_file: str | Path | None = None,
    ) -> None:
        self.max_calls = max_calls
        self.period_seconds = period_seconds
        self._state_path = Path(state_file) if state_file else None
        self._timestamps: deque[float] = deque()
        self._lock = asyncio.Lock()
        if self._state_path is not None:
            self._load_state_sync()

    def _now(self) -> float:
        return time.time() if self._state_path is not None else time.monotonic()

    def _load_state_sync(self) -> None:
        if self._state_path is None or not self._state_path.exists():
            return
        try:
            raw = json.loads(self._state_path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                now = time.time()
                cutoff = now - self.period_seconds
                valid = sorted(
                    float(ts)
                    for ts in raw
                    if isinstance(ts, (int, float)) and not isinstance(ts, bool) and cutoff < float(ts) <= now + 5.0
                )
                self._timestamps = deque(valid)
        except Exception:
            pass

    def _save_state_sync(self) -> None:
        if self._state_path is None:
            return
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._state_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(list(self._timestamps)), encoding="utf-8")
            os.replace(tmp, self._state_path)
        except Exception:
            pass

    def _sync_with_disk_locked(self, now: float) -> None:
        if self._state_path is None:
            return
        self._load_state_sync()
        cutoff = now - self.period_seconds
        while self._timestamps and self._timestamps[0] <= cutoff:
            self._timestamps.popleft()

    async def acquire(self) -> None:
        """Wait until a call slot is available within the sliding window (restart-safe)."""
        async with self._lock:
            while True:
                now = self._now()
                if self._state_path is not None:
                    lock_path = self._state_path.with_suffix(".lock")
                    lock_path.parent.mkdir(parents=True, exist_ok=True)
                    with open(lock_path, "a+", encoding="utf-8") as lf:
                        if fcntl is not None:
                            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
                        try:
                            self._sync_with_disk_locked(now)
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
