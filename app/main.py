"""The HTTP surface: one query endpoint, two catalog endpoints, the UI."""

from __future__ import annotations

import asyncio
import logging
import math
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi import Request
from fastapi.responses import JSONResponse
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from app import statement
from app import usage
from app.config import settings
from app.ratelimit import client_ip
from app.ratelimit import limiter
from app.workers import Busy
from app.workers import Pool
from app.workers import TimedOut

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
logger = logging.getLogger("opteryx.playground")

STATIC = Path(__file__).resolve().parent.parent / "static"

pool = Pool(settings.workers)
# Kept for the life of the container.
_cache: dict[str, object] = {}
_cache_lock = asyncio.Lock()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await pool.start()

    async def warm():
        for command in ("functions", "datasets"):
            try:
                await _cached(command)
            except Exception:  # noqa: BLE001 - served on demand instead
                logger.warning("could not warm %s", command)

    warming = asyncio.create_task(warm())
    yield
    warming.cancel()
    pool.stop()


service = FastAPI(title="Opteryx Playground", lifespan=lifespan, docs_url=None, redoc_url=None)


@service.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self'; "
        # CodeMirror injects its theme as <style> elements.
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    )
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    # The page's files keep their names across releases: revalidate them (cheap,
    # by ETag) so a new release is picked up at once. Fonts never change.
    path = request.url.path
    if response.status_code >= 400:
        response.headers["Cache-Control"] = "no-store"
    elif not path.startswith("/api/") and not path.startswith("/fonts/"):
        response.headers.setdefault("Cache-Control", "no-cache")
    elif path.startswith("/fonts/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return response


# The playground was sandbox.opteryx.app. That host is mapped to this service too and
# answers every request with a redirect here, keeping the path and query string.
CANONICAL_HOST = "playground.opteryx.app"
RETIRED_HOSTS = frozenset({"sandbox.opteryx.app"})


@service.middleware("http")
async def retired_hosts(request: Request, call_next):
    host = request.headers.get("host", "").split(":", 1)[0].lower()
    if host in RETIRED_HOSTS:
        target = f"https://{CANONICAL_HOST}{request.url.path}"
        if request.url.query:
            target += f"?{request.url.query}"
        # 308 keeps a POST a POST; a page load gets the plain permanent redirect.
        status = 301 if request.method in ("GET", "HEAD") else 308
        return RedirectResponse(target, status_code=status)
    return await call_next(request)


class Query(BaseModel):
    sql: str


def _error(status: int, message: str, kind: str, **extra) -> JSONResponse:
    return JSONResponse({"error": message, "kind": kind}, status_code=status, **extra)


@service.post("/api/query")
async def query(body: Query, request: Request):
    try:
        sql = statement.check(body.sql)
    except statement.StatementRejected as exc:
        usage.record("rejected", 400, body.sql)
        return _error(400, str(exc), "rejected")

    ip = client_ip(request)
    wait = limiter.acquire(ip)
    if wait is not None:
        usage.record("rate_limited", 429, sql)
        return _error(
            429,
            f"Slow down a little: the playground allows {settings.rate_per_minute:g} queries "
            "a minute and one at a time.",
            "rate_limited",
            headers={"Retry-After": str(max(1, math.ceil(wait)))},
        )

    started = time.monotonic()
    try:
        result = await pool.call("run", sql)
    except Busy:
        usage.record("busy", 503, sql, started)
        return _error(503, "The playground is busy. Try again in a moment.", "busy",
                      headers={"Retry-After": "5"})
    except TimedOut:
        usage.record("timeout", 408, sql, started)
        return _error(
            408,
            f"The query ran for more than {settings.timeout_s:g} seconds, the playground's limit, "
            "and was stopped.",
            "timeout",
        )
    finally:
        limiter.release(ip)

    body_out = result["body"]
    if result["status"] == 200:
        outcome = "ok"
    else:
        outcome = body_out.get("kind", "error") if isinstance(body_out, dict) else "error"
    usage.record(str(outcome), result["status"], sql, started, body_out)
    return JSONResponse(result["body"], status_code=result["status"])


def _complete(command: str, body) -> bool:
    """Whether an answer can be kept: a table that could not be read has no columns."""
    return command != "datasets" or (bool(body) and all(table["columns"] for table in body))


async def _cached(command: str):
    """The function or dataset list, read once per container.

    Only a whole answer is kept: after a failure, or with a table missing its columns,
    the next request reads it again.
    """
    async with _cache_lock:
        if command in _cache:
            return _cache[command]
        result = await pool.call(command, timeout=60)
        if result["status"] != 200:
            raise RuntimeError(result["body"])
        if _complete(command, result["body"]):
            _cache[command] = result["body"]
        return result["body"]


@service.get("/api/datasets")
async def datasets():
    try:
        body = await _cached("datasets")
        caching = "public, max-age=300" if _complete("datasets", body) else "no-store"
        return JSONResponse(body, headers={"Cache-Control": caching})
    except Exception:  # noqa: BLE001
        logger.exception("could not list datasets")
        return _error(503, "The catalog could not be listed just now.", "catalog_unavailable")


@service.get("/api/functions")
async def functions():
    try:
        return JSONResponse(await _cached("functions"), headers={"Cache-Control": "public, max-age=3600"})
    except Exception:  # noqa: BLE001
        logger.exception("could not list functions")
        return _error(503, "The function list is unavailable just now.", "unavailable")


@service.get("/api/limits")
async def limits():
    return {
        "timeout_s": settings.timeout_s,
        "max_bytes": settings.max_bytes,
        "max_rows": settings.max_rows,
        "response_rows": settings.response_rows,
        "rate_per_minute": settings.rate_per_minute,
    }


@service.get("/healthz")
async def healthz():
    return {"ok": True}


if STATIC.is_dir():
    service.mount("/", StaticFiles(directory=STATIC, html=True), name="ui")
