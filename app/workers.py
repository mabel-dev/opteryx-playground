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
import time

from app.config import settings

logger = logging.getLogger("opteryx.sandbox")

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

    def call(self, command: str, argument, timeout: float):
        """The worker's result, or None when the deadline passed (worker killed)."""
        self.conn.send((command, argument))
        if self.conn.poll(timeout):
            _, result = self.conn.recv()
            return result
        self.kill()
        return None

    def alive(self) -> bool:
        return self.process.is_alive()

    def kill(self) -> None:
        try:
            self.process.kill()
            self.process.join(5)
        finally:
            self.conn.close()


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
        started = time.monotonic()
        try:
            result = await asyncio.to_thread(worker.call, command, argument, budget)
        except (EOFError, OSError, BrokenPipeError) as exc:
            # The worker died under the statement (most likely out of memory).
            logger.warning("worker %s died: %s", worker.process.pid, exc)
            worker.kill()
            asyncio.create_task(self._replace())
            return {
                "status": 500,
                "body": {"error": "The query crashed its worker, most likely by running out of memory.",
                         "kind": "crashed"},
            }

        if result is None:
            logger.info("killed worker after %.1fs", time.monotonic() - started)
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
