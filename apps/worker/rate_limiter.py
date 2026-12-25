"""Sliding-window rate limiter enforcing <= 60 Finnhub REST calls per minute."""

from __future__ import annotations

import asyncio
import time
from collections import deque


class SlidingWindowRateLimiter:
    """Thread/async-safe sliding-window limiter for Finnhub REST calls."""

    def __init__(self, max_calls: int = 60, period_seconds: float = 60.0) -> None:
        self.max_calls = max_calls
        self.period_seconds = period_seconds
        self._timestamps: deque[float] = deque()
        self._lock = asyncio.Lock()

    async def acquire(self) -> None:
        """Wait until a call slot is available within the sliding window."""
        async with self._lock:
            now = time.monotonic()
            cutoff = now - self.period_seconds
            while self._timestamps and self._timestamps[0] <= cutoff:
                self._timestamps.popleft()

            if len(self._timestamps) >= self.max_calls:
                sleep_for = (self._timestamps[0] + self.period_seconds) - now + 0.05
                if sleep_for > 0:
                    await asyncio.sleep(sleep_for)
                now = time.monotonic()
                cutoff = now - self.period_seconds
                while self._timestamps and self._timestamps[0] <= cutoff:
                    self._timestamps.popleft()

            self._timestamps.append(now)

    @property
    def recent_call_count(self) -> int:
        now = time.monotonic()
        cutoff = now - self.period_seconds
        while self._timestamps and self._timestamps[0] <= cutoff:
            self._timestamps.popleft()
        return len(self._timestamps)
