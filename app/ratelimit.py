"""Per-client-IP rate limiting, in memory.

Per INSTANCE: with N instances the global ceiling is N times this. That is the
trade for staying stateless; Cloud Armor (behind a load balancer) is the upgrade
if it ever stops being enough.
"""

from __future__ import annotations

import time
from dataclasses import dataclass

from starlette.requests import Request

from app.config import settings

_MAX_TRACKED = 50_000


@dataclass
class _Bucket:
    tokens: float
    updated: float
    running: int = 0


class RateLimiter:
    def __init__(self, per_minute: float, burst: int, max_running: int) -> None:
        self.rate = per_minute / 60.0
        self.burst = burst
        self.max_running = max_running
        self._buckets: dict[str, _Bucket] = {}

    def _bucket(self, key: str, now: float) -> _Bucket:
        bucket = self._buckets.get(key)
        if bucket is None:
            if len(self._buckets) >= _MAX_TRACKED:
                self._prune(now)
            bucket = self._buckets[key] = _Bucket(tokens=self.burst, updated=now)
        else:
            bucket.tokens = min(self.burst, bucket.tokens + (now - bucket.updated) * self.rate)
            bucket.updated = now
        return bucket

    def _prune(self, now: float) -> None:
        full_after = self.burst / self.rate if self.rate else 0
        for key in [
            k for k, b in self._buckets.items() if not b.running and now - b.updated > full_after
        ]:
            del self._buckets[key]

    def acquire(self, key: str) -> float | None:
        """None if the request may run now; otherwise seconds to wait before retrying."""
        now = time.monotonic()
        bucket = self._bucket(key, now)
        if bucket.running >= self.max_running:
            return 1.0
        if bucket.tokens < 1:
            return (1 - bucket.tokens) / self.rate if self.rate else 60.0
        bucket.tokens -= 1
        bucket.running += 1
        return None

    def release(self, key: str) -> None:
        bucket = self._buckets.get(key)
        if bucket is not None and bucket.running:
            bucket.running -= 1


def client_ip(request: Request) -> str:
    """The caller's address.

    Behind Cloud Run the socket peer is Google's front end, which APPENDS the real
    client address to X-Forwarded-For. Anything earlier in the header was supplied
    by the client and is not trusted, so the LAST entry is the one used.
    """
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[-1].strip()
    return request.client.host if request.client else "unknown"


limiter = RateLimiter(settings.rate_per_minute, settings.rate_burst, settings.max_running_per_ip)
