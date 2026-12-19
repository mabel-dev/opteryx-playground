"""A small pool of engine processes, each of which can be killed at a deadline.

Why processes: opteryx-core does not enforce `max_execution_time`, and a Python
thread cannot be stopped from outside. A statement that runs past its budget
(a cross join, say) is ended the only reliable way: its process is killed and a
fresh one takes its place. The server process itself never imports the engine.
"""

from __future__ import annotations

import asyncio
import logging
import multiprocessing as mp
import os
import signal

from app.config import settings

logger = logging.getLogger("opteryx.playground")

_ctx = mp.get_context("spawn")


def _worker_main(conn) -> None:
    """Runs in the child: warm the engine, then serve one command at a time."""
    logging.basicConfig(level=logging.INFO)
    from app import engine

    try:
        engine.register()
    except Exception as exc:  # noqa: BLE001 - report it per command rather than die
        logger.warning("worker could not register the catalog: %s", exc)
    conn.send(("ready", None))

    while True:
        try:
            command, argument = conn.recv()
        except EOFError:
            return
        try:
            if command == "run":
                result = engine.run(argument)
            elif command == "datasets":
                result = {"status": 200, "body": engine.datasets()}
            elif command == "functions":
                result = {"status": 200, "body": engine.functions()}
            else:
                result = {"status": 500, "body": {"error": f"unknown command {command!r}"}}
        except Exception as exc:  # noqa: BLE001 - the worker must survive a bad command
            logger.exception("worker command %s failed", command)
            result = {"status": 500, "body": {"error": str(exc), "kind": type(exc).__name__}}
        conn.send(("result", result))


class _Worker:
    def __init__(self) -> None:
        parent, child = _ctx.Pipe(duplex=True)
        self.conn = parent
        self.process = _ctx.Process(target=_worker_main, args=(child,), daemon=True)
        self.process.start()
        child.close()

    def wait_ready(self, timeout: float) -> bool:
        if not self.conn.poll(timeout):
            return False
        kind, _ = self.conn.recv()
        return kind == "ready"

    def kill(self) -> None:
        """SIGKILL, and close our end. Reaping is `reap`'s job, not a timed join."""
        try:
            os.kill(self.process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        finally:
            self.conn.close()

    def alive(self) -> bool:
        # waitpid(WNOHANG) underneath: no timeout, so no clock involved.
        return self.process.is_alive()


async def _readable(conn, timeout: float) -> bool:
    """Wait on the EVENT LOOP for `conn` to have data, at most `timeout` seconds.

    Not `conn.poll(timeout)` in a thread. On Cloud Run's first-generation sandbox,
    after an idle (CPU-throttled) spell, that returned "timed out" within a second
    of a 30-second budget: the clock read in the waiting thread ran ahead of the
    event loop's. The deadline is the event loop's, which is also the clock the
    request's own timing is reported on.
    """
    loop = asyncio.get_running_loop()
    ready = loop.create_future()
    fd = conn.fileno()
    loop.add_reader(fd, lambda: ready.done() or ready.set_result(True))
    try:
        await asyncio.wait_for(ready, timeout)
        return True
    except TimeoutError:
        return False
    finally:
        loop.remove_reader(fd)


async def _reap(worker: _Worker, within: float = 10.0) -> None:
    """Confirm a killed worker is gone, polling with the event loop's clock."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + within
    while worker.alive():
        if loop.time() > deadline:
            logger.error("worker %s survived SIGKILL for %.0fs", worker.process.pid, within)
            return
        await asyncio.sleep(0.1)


class Busy(Exception):
    """No worker came free in time."""


class TimedOut(Exception):
    pass


class Pool:
    def __init__(self, size: int) -> None:
        self.size = size
        self._idle: asyncio.Queue[_Worker] | None = None

    async def start(self) -> None:
        self._idle = asyncio.Queue()
        workers = await asyncio.gather(*(self._spawn() for _ in range(self.size)))
        for worker in workers:
            self._idle.put_nowait(worker)

    async def _spawn(self) -> _Worker:
        def make() -> _Worker:
            worker = _Worker()
            if not worker.wait_ready(120):
                logger.warning("worker %s slow to start", worker.process.pid)
            return worker

        return await asyncio.to_thread(make)

    async def _replace(self) -> None:
        self._idle.put_nowait(await self._spawn())

    async def call(self, command: str, argument=None, timeout: float | None = None) -> dict:
        assert self._idle is not None, "pool not started"
        try:
            worker = await asyncio.wait_for(self._idle.get(), settings.queue_wait_s)
        except TimeoutError:
            raise Busy() from None

        budget = settings.timeout_s if timeout is None else timeout
        loop = asyncio.get_running_loop()
        started = loop.time()
        try:
            # A statement is at most a few tens of KB: well inside a pipe's buffer.
            worker.conn.send((command, argument))
            result = None
            deadline = started + budget
            while (remaining := deadline - loop.time()) > 0 and await _readable(
                worker.conn, remaining
            ):
                # The child is mid-write: a large result may take a moment to drain.
                kind, payload = await asyncio.to_thread(worker.conn.recv)
                if kind == "result":
                    result = payload
                    break
                # A "ready" that arrived after wait_ready stopped waiting is not
                # this statement's answer. Reading it as one turned a cold
                # worker's first query into an instant, false time-out.
        except (EOFError, OSError) as exc:
            # The worker died under the statement (most likely out of memory).
            logger.warning("worker %s died: %s", worker.process.pid, exc)
            worker.kill()
            asyncio.create_task(_reap(worker))
            asyncio.create_task(self._replace())
            return {
                "status": 500,
                "body": {
                    "error": "The query crashed its worker, most likely by running out of memory.",
                    "kind": "crashed",
                },
            }

        if result is None:
            worker.kill()
            logger.info("killed worker %s after %.1fs", worker.process.pid, loop.time() - started)
            asyncio.create_task(_reap(worker))
            asyncio.create_task(self._replace())
            raise TimedOut()

        if worker.alive():
            self._idle.put_nowait(worker)
        else:
            asyncio.create_task(self._replace())
        return result

    def stop(self) -> None:
        if self._idle is None:
            return
        while not self._idle.empty():
            self._idle.get_nowait().kill()
