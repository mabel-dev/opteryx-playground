"""The worker pool: deadlines, kills and replacements, with real engine processes.

Only built-in `$planets` data, so no catalog credentials are needed.
"""

import asyncio

import pytest

from app import workers

# 9^11 ≈ 31 billion rows to count: minutes of work, so it can only end by being killed.
SLOW = "SELECT COUNT(*) FROM " + " CROSS JOIN ".join(f"$planets p{i}" for i in range(11))


def _run(coro):
    return asyncio.run(coro)


def test_answers_a_query():
    async def go():
        pool = workers.Pool(1)
        await pool.start()
        try:
            result = await pool.call("run", "SELECT COUNT(*) FROM $planets")
        finally:
            pool.stop()
        return result

    result = _run(go())
    assert result["status"] == 200
    assert result["body"]["rows"] == [[9]]


def test_deadline_kills_and_replaces_the_worker():
    async def go():
        pool = workers.Pool(1)
        await pool.start()
        try:
            first = await pool._idle.get()
            pool._idle.put_nowait(first)
            loop = asyncio.get_running_loop()
            started = loop.time()
            with pytest.raises(workers.TimedOut):
                await pool.call("run", SLOW, timeout=2)
            elapsed = loop.time() - started
            await workers._reap(first)
            assert not first.alive(), "the timed-out worker is still running"
            # the replacement answers
            after = await pool.call("run", "SELECT 1")
        finally:
            pool.stop()
        return elapsed, after

    elapsed, after = _run(go())
    assert 1.9 <= elapsed < 6, elapsed
    assert after["status"] == 200


def test_a_late_ready_message_is_not_an_answer(monkeypatch):
    """A worker whose 'ready' was never read must still answer its first query.

    This is what happened on Cloud Run: wait_ready gave up early, the 'ready'
    stayed in the pipe, and the first query read it as its answer -- an instant,
    false time-out while the worker went on running the statement.
    """
    monkeypatch.setattr(workers._Worker, "wait_ready", lambda self, timeout: True)

    async def go():
        pool = workers.Pool(1)
        await pool.start()
        try:
            return await pool.call("run", "SELECT COUNT(*) FROM $planets", timeout=60)
        finally:
            pool.stop()

    result = _run(go())
    assert result["status"] == 200
    assert result["body"]["rows"] == [[9]]
