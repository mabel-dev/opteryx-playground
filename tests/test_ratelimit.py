from app.ratelimit import RateLimiter


def test_burst_then_refused():
    limiter = RateLimiter(per_minute=60, burst=3, max_running=10)
    for _ in range(3):
        assert limiter.acquire("a") is None
        limiter.release("a")
    assert limiter.acquire("a") is not None
    # another client is unaffected
    assert limiter.acquire("b") is None


def test_one_running_at_a_time():
    limiter = RateLimiter(per_minute=60, burst=5, max_running=1)
    assert limiter.acquire("a") is None
    assert limiter.acquire("a") is not None
    limiter.release("a")
    assert limiter.acquire("a") is None
