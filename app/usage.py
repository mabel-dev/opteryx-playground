"""One structured log line per query, so we can see whether the playground is used.

Cloud Run turns a JSON line on stdout into a structured log entry (`severity`
and `message` are its own fields; the rest is `jsonPayload`), so this needs no
network: the playground has no route out, and keeps none.

What is kept, and what is not:
- Not the SQL: anyone can type anything, including things they did not mean to
  publish. A 16-hex-digit hash of the whitespace-normalised statement counts
  repeats and tells the examples apart (`example` says which one).
- Not the visitor's IP. Cloud Run's own request log already holds that, under
  its own retention; this line adds nothing that would identify a person.

Find them in Logs Explorer with `jsonPayload.event="playground.query"`, or chart
the log-based metric `playground/queries` (labels `outcome` and `example`).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

EVENT = "playground.query"
EXAMPLES_JS = Path(__file__).resolve().parent.parent / "static" / "examples.js"


def _normalise(sql: str) -> str:
    return " ".join(sql.split()).rstrip("; ")


def sql_hash(sql: str) -> str:
    return hashlib.sha256(_normalise(sql).encode()).hexdigest()[:16]


def _load_examples(path: Path = EXAMPLES_JS) -> dict[str, str]:
    """Hash -> title of each example query in the UI's examples.js."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    found = {}
    for match in re.finditer(r'title:\s*"((?:[^"\\]|\\.)*)".*?sql:\s*`([^`]*)`', text, re.S):
        found[sql_hash(match.group(2))] = match.group(1)
    return found


_EXAMPLES = _load_examples()
# Leading whitespace, comments and parentheses, so `statement` is the first keyword.
_LEADING = re.compile(r"^(?:\s+|--[^\n]*(?:\n|$)|/\*.*?\*/|\()*", re.S)


def record(outcome: str, status: int, sql: str | None, started: float | None = None,
           body: object = None, stream=None) -> dict:
    """Write one usage line and return it (for tests)."""
    entry: dict[str, object] = {
        "severity": "INFO" if status < 500 else "WARNING",
        "message": f"playground query {outcome}",
        "event": EVENT,
        "outcome": outcome,
        "status": status,
    }
    if started is not None:
        entry["ms"] = round((time.monotonic() - started) * 1000)
    if sql is not None:
        digest = sql_hash(sql)
        entry["sql_hash"] = digest
        entry["sql_chars"] = len(sql)
        words = _LEADING.sub("", sql).lstrip("( \t\r\n").split(None, 1)
        entry["statement"] = words[0].upper()[:10] if words else ""
        title = _EXAMPLES.get(digest)
        entry["example"] = title is not None
        if title is not None:
            entry["example_title"] = title
    if isinstance(body, dict):
        for key in ("row_count", "truncated", "bytes_processed", "elapsed_ms"):
            if key in body:
                entry[key] = body[key]
    revision = os.environ.get("K_REVISION")
    if revision:
        entry["revision"] = revision
    out = stream or sys.stdout
    out.write(json.dumps(entry, separators=(",", ":")) + "\n")
    out.flush()
    return entry
