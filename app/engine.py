"""Running one statement with opteryx-core. Imported only inside worker processes.

Workspace registration follows opteryx-box's `app/engine.py`: one Iceberg catalog,
registered once per process, through OpteryxConnector + UnrestrictedIcebergMetastore.
"""

from __future__ import annotations

import base64
import datetime
import decimal
import logging
import math
import os
import time
import types
import uuid
from concurrent.futures import ThreadPoolExecutor

# Must be set before opteryx.config is imported: without it READ_* reads the
# container's own files and can reach private addresses.
os.environ["ALLOW_LOCAL_READS"] = "0"

import opteryx  # noqa: E402
from opteryx.connectors import register_workspace  # noqa: E402
from opteryx.connectors.opteryx_connector import OpteryxConnector  # noqa: E402
# Unrestricted: the catalog's configuration is the operator's (app/config.py and the
# deploy), never a visitor's, which is what this class is for. The tenant class,
# IcebergMetastore, will not read at all without OPTERYX_ICEBERG_RESERVED_BUCKETS
# naming at least one bucket the identity can read besides the lake, and the
# playground's identity has none. What a visitor's SQL can reach is still bounded
# by the plan checks below, the runtime identity's IAM and the network.
from opteryx_iceberg import UnrestrictedIcebergMetastore  # noqa: E402

from app.config import settings  # noqa: E402

# opteryx.config reads the environment once, at its first import. If anything had
# imported opteryx before this module, the setting above came too late: refuse to
# run rather than serve a playground that can read the container's own files.
if opteryx.config.ALLOW_LOCAL_READS:
    raise RuntimeError("ALLOW_LOCAL_READS is on: app.engine must be the first import of opteryx")

logger = logging.getLogger("opteryx.playground")

_registered = False


class LimitExceeded(Exception):
    """A playground limit, refused before execution. Maps to HTTP 413."""


class NotAllowed(Exception):
    """A relation outside the playground's data. Maps to HTTP 400."""


def register() -> None:
    global _registered
    if _registered:
        return
    # `workspace` is not passed: OpteryxConnector injects the registered prefix,
    # and passing it too is a duplicate-keyword error.
    register_workspace(
        settings.workspace,
        OpteryxConnector,
        catalog=UnrestrictedIcebergMetastore,
        catalog_type=settings.catalog_type,
        **settings.catalog_kwargs(),
    )
    _registered = True


def _lower_row_limit(query_session) -> None:
    """Set `sql_select_limit` for this session.

    It is SERVER-owned and the write gate is the variables container's owner rank,
    so the rank is raised for the assignment and put back at once. Put back so a
    visitor's own `SET sql_select_limit = ...` is still refused.
    """
    from opteryx.variables import SYSTEM_VARIABLES_DEFAULTS
    from opteryx.variables import VariableOwner

    variables = query_session.context.variables
    original_owner = variables._owner
    variables._owner = VariableOwner.SERVER
    try:
        variables["sql_select_limit"] = types.SimpleNamespace(
            type=SYSTEM_VARIABLES_DEFAULTS["sql_select_limit"][0], value=settings.max_rows
        )
    finally:
        variables._owner = original_owner


def _relation_allowed(name: str) -> bool:
    return name.startswith("$") or name.startswith(f"{settings.workspace}.")


def _install_plan_checks(query_session) -> None:
    """Refuse a plan over budget or reading outside the playground's data.

    `_emit_processed_bytes_billing` is the one call made after planning and
    before execution, with `read_bytes` (the engine's plan-time measure of the
    data the plan reads) and the bound plan's scanned relations both known. It is
    private API, which is one reason opteryx-core is pinned exactly.

    `read_bytes`, not `billing_bytes`: since 0.10 the billed figure has a 10 MB
    floor per scan, so it would count `SELECT 1` as 10 MB. The playground bills
    no one; its budget and its "processed" figure are what the plan reads.
    """
    original = query_session._emit_processed_bytes_billing

    def checked(self, operation):
        reads = self.reads or {}
        for relation in reads.get("scanned_relations") or []:
            if not _relation_allowed(str(relation)):
                raise NotAllowed(
                    f"`{relation}` is outside the playground. Only `{settings.workspace}.*` "
                    "datasets and the built-in `$` sample datasets can be queried."
                )
        processed = self._telemetry.read_bytes or 0
        if processed > settings.max_bytes:
            raise LimitExceeded(
                f"This query would process {_human_bytes(processed)}; the playground "
                f"allows {_human_bytes(settings.max_bytes)} per query."
            )
        return original(operation)

    query_session._emit_processed_bytes_billing = types.MethodType(checked, query_session)


def _human_bytes(n: float) -> str:
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if n < 1024 or unit == "TiB":
            return f"{n:,.0f} {unit}" if unit == "B" else f"{n:,.1f} {unit}"
        n /= 1024
    return str(n)


def _type_name(morsel, name: str) -> str:
    try:
        return str(morsel.column(name).type_name)
    except Exception:  # noqa: BLE001 - a nameless type must not fail a good query
        dtype = morsel.schema.get(name)
        return getattr(dtype, "name", str(dtype))


def _column_values(morsel) -> list[list]:
    """Each column of `morsel` as Python values.

    Through Arrow, so a result looks as it always has; straight off the engine's
    vectors when Arrow cannot take a column. opteryx-core 0.10's `Morsel.to_arrow()`
    fails on IPV4 and UUID columns, which the engine itself returns fine.
    """
    try:
        return [col.to_pylist() for col in morsel.to_arrow().columns]
    except Exception:  # noqa: BLE001 - any conversion failure: fall back, don't fail the query
        return [morsel.column(name).to_pylist() for name in morsel.column_names]


def _jsonable(value):
    """A cell as something JSON can carry without losing what it is."""
    if value is None or isinstance(value, (bool, int, str)):
        if isinstance(value, str) and len(value) > settings.max_cell_chars:
            return value[: settings.max_cell_chars] + "…"
        if isinstance(value, int) and abs(value) > 2**53:
            return str(value)  # JavaScript numbers would round it
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, datetime.timedelta):
        return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        try:
            return _jsonable(raw.decode("utf-8"))
        except UnicodeDecodeError:
            return "0x" + raw[: settings.max_cell_chars // 2].hex()
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    return _jsonable(str(value))


def _error_position(exc: BaseException) -> dict | None:
    position = getattr(exc, "position", None)
    if position is None:
        return None
    try:
        return {
            "start_line": position.start_line,
            "start_column": position.start_column,
            "end_line": position.end_line,
            "end_column": position.end_column,
        }
    except AttributeError:
        return None


def run(sql: str) -> dict:
    """Execute one statement. Returns a response body plus an HTTP status."""
    register()
    started = time.perf_counter()
    query_session = opteryx.session(user="playground", query_id=str(uuid.uuid4()))
    _lower_row_limit(query_session)
    _install_plan_checks(query_session)

    try:
        columns: list[dict] | None = None
        rows: list[list] = []
        row_count = 0
        for morsel in query_session.execute_to_morsels(sql, max_size=10_000):
            if columns is None:
                names = [
                    n.decode("utf-8") if isinstance(n, bytes) else str(n)
                    for n in morsel.column_names
                ]
                columns = [{"name": n, "type": _type_name(morsel, n)} for n in names]
            row_count += morsel.num_rows
            room = settings.response_rows - len(rows)
            if room > 0 and morsel.num_rows:
                piece = morsel if morsel.num_rows <= room else morsel.slice(0, room)
                rows.extend(
                    [_jsonable(v) for v in record] for record in zip(*_column_values(piece))
                )
    except LimitExceeded as exc:
        return {"status": 413, "body": {"error": str(exc), "kind": "limit"}}
    except NotAllowed as exc:
        return {"status": 400, "body": {"error": str(exc), "kind": "not_allowed"}}
    except Exception as exc:  # noqa: BLE001 - any engine failure is this query's failure
        kind = type(exc).__name__
        status = 413 if kind == "ResultTooLargeError" else 400
        return {
            "status": status,
            "body": {
                "error": str(exc),
                "kind": "limit" if status == 413 else kind,
                "position": _error_position(exc),
            },
        }

    bytes_processed = 0
    try:
        bytes_processed = int(query_session._telemetry.read_bytes or 0)
    except Exception:  # noqa: BLE001 - telemetry must not fail a good query
        pass

    return {
        "status": 200,
        "body": {
            "columns": columns or [],
            "rows": rows,
            "row_count": row_count,
            "truncated": row_count > len(rows),
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
            "bytes_processed": bytes_processed,
        },
    }


def functions() -> list[dict]:
    """The engine's function list: name, kind, summary."""
    register()
    out: list[dict] = []
    session = opteryx.session(user="playground", query_id=str(uuid.uuid4()))
    for morsel in session.execute_to_morsels("SHOW FUNCTIONS"):
        out.extend(_jsonable(morsel.to_arrow().to_pylist()))
    return out


# Tables read at once for the dataset list, each mostly waiting on the catalog and the
# bucket. Four took half the time of one for 28 tables; eight was no better.
_LISTING_THREADS = 4


def _describe(name: str) -> dict:
    """A table's column names and types, as a query returns them: a LIMIT 0 scan."""
    entry: dict = {"name": name, "columns": []}
    try:
        session = opteryx.session(user="playground", query_id=str(uuid.uuid4()))
        for morsel in session.execute_to_morsels(f"SELECT * FROM {name} LIMIT 0"):
            names = [
                n.decode("utf-8") if isinstance(n, bytes) else str(n) for n in morsel.column_names
            ]
            entry["columns"] = [{"name": n, "type": _type_name(morsel, n)} for n in names]
            break
    except Exception as exc:  # noqa: BLE001 - one bad table must not blank the list
        logger.warning("could not describe %s: %s", name, exc)
    return entry


def datasets() -> list[dict]:
    """The catalog's tables with the column names and types the engine sees.

    Listed with pyiceberg (the metastore lists tables, not namespaces). Tables whose name
    starts with `_` are the datasets' own workings (staging, roll-ups): left out of the
    list, though a query can still name one.
    """
    from pyiceberg.catalog import load_catalog

    register()
    catalog = load_catalog(settings.workspace, type=settings.catalog_type, **settings.catalog_kwargs())
    names = sorted(
        f"{settings.workspace}.{'.'.join(identifier)}"
        for namespace in catalog.list_namespaces()
        for identifier in catalog.list_tables(namespace)
        if not identifier[-1].startswith("_")
    )
    with ThreadPoolExecutor(max_workers=_LISTING_THREADS) as pool:
        return list(pool.map(_describe, names))
