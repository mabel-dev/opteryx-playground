"""Cheap checks on the SQL text, before it reaches a worker.

Defence in depth, not the boundary. The catalog is read-only, the service account
can read one bucket, the engine refuses local reads, and egress is Google-APIs-only.
These checks exist so the common refusals are fast and clearly worded.
"""

from __future__ import annotations

import re

from app.config import settings

ALLOWED_LEADING = ("SELECT", "WITH", "EXPLAIN", "SHOW", "VALUES", "(")

# Opteryx has no DESCRIBE: the engine parses it as EXPLAIN TABLE and refuses it with
# an error that does not say what to write instead. SHOW COLUMNS FROM does the job.
_DESCRIBE = re.compile(r"^(?:DESCRIBE|DESC)\s+(?:TABLE\s+)?(\S+)?", re.IGNORECASE)

# READ_CSV, READ_PARQUET, READ_JSONL ... take a path or URL straight from the SQL
# and fetch it while BINDING, before any plan-time check can see it.
_READ_FUNCTION = re.compile(r"\bREAD_[A-Z0-9_]*\s*\(", re.IGNORECASE)


class StatementRejected(ValueError):
    pass


def _blank_strings_and_comments(sql: str) -> str:
    """The SQL with string literals and comments replaced by spaces.

    Quoted identifiers keep their text and lose their quotes, so `"read_csv"(` is
    still seen as a call. Lengths are preserved so positions still line up.
    """
    out = []
    i, n = 0, len(sql)
    while i < n:
        c = sql[i]
        if c == "'":
            j = i + 1
            while j < n:
                if sql[j] == "'" and j + 1 < n and sql[j + 1] == "'":
                    j += 2
                    continue
                if sql[j] == "'":
                    break
                j += 1
            out.append(" " * (min(j, n - 1) - i + 1))
            i = j + 1
        elif c == "-" and sql.startswith("--", i):
            j = sql.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i))
            i = j
        elif c == "/" and sql.startswith("/*", i):
            j = sql.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(" " * (j - i))
            i = j
        elif c in '"`':
            out.append(" ")
            i += 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def check(sql: str) -> str:
    """The statement to run, or StatementRejected saying why not."""
    if not sql or not sql.strip():
        raise StatementRejected("Type a query first.")
    if len(sql.encode("utf-8")) > settings.max_sql_bytes:
        raise StatementRejected(
            f"Statements are limited to {settings.max_sql_bytes:,} bytes in the playground."
        )

    bare = _blank_strings_and_comments(sql)
    body = bare.strip().rstrip(";").strip()
    if not body:
        raise StatementRejected("Type a query first.")
    if ";" in body:
        raise StatementRejected("The playground runs one statement at a time.")

    leading = body.split(None, 1)[0].upper()
    if leading in ("DESCRIBE", "DESC"):
        match = _DESCRIBE.match(body)
        table = match.group(1) if match and match.group(1) else "<table>"
        raise StatementRejected(
            f"Opteryx has no DESCRIBE. To list a table's columns, run "
            f"SHOW COLUMNS FROM {table}"
        )
    if not leading.startswith(ALLOWED_LEADING):
        raise StatementRejected(
            "The playground is read-only: statements must start with "
            "SELECT, WITH, EXPLAIN or SHOW."
        )
    if _READ_FUNCTION.search(bare):
        raise StatementRejected(
            "READ_* functions (reading files and URLs) are disabled in the playground. "
            "Query the datasets in the catalog instead."
        )
    return sql.strip().rstrip(";")
