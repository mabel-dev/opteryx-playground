"""The usage line: one per query, structured for Cloud Logging, no SQL text or IP."""

import io
import json
import time

from fastapi.testclient import TestClient

from app import usage


def _line(stream):
    return json.loads(stream.getvalue().strip().splitlines()[-1])


def test_examples_are_recognised():
    assert len(usage._EXAMPLES) >= 5
    first = next(iter(usage._EXAMPLES))
    assert len(first) == 16


def test_example_matches_despite_whitespace_and_semicolon():
    sql = "SELECT name, number_of_moons, mean_temperature, gravity\nFROM public.astronomy.planets\nORDER BY number_of_moons DESC"
    stream = io.StringIO()
    usage.record("ok", 200, "  " + sql.replace("\n", "   \n ") + ";\n", time.monotonic(), stream=stream)
    entry = _line(stream)
    assert entry["example"] is True
    assert entry["example_title"] == "Planets by number of moons"


def test_line_shape_and_no_sql_text():
    stream = io.StringIO()
    secret = "SELECT 'my private note' AS x"
    entry = usage.record("ok", 200, secret, time.monotonic(),
                         {"row_count": 1, "truncated": False, "bytes_processed": 0, "rows": [["x"]]},
                         stream=stream)
    raw = stream.getvalue()
    assert "private note" not in raw and '"rows"' not in raw
    assert _line(stream) == entry
    assert entry["event"] == "playground.query"
    assert entry["severity"] == "INFO" and entry["message"] == "playground query ok"
    assert entry["statement"] == "SELECT" and entry["example"] is False
    assert entry["row_count"] == 1 and "ms" in entry


def test_statement_skips_leading_comments():
    stream = io.StringIO()
    entry = usage.record("ok", 200, "-- note\n/* x */ (WITH a AS (SELECT 1) SELECT * FROM a)", stream=stream)
    assert entry["statement"] == "WITH"


def test_server_errors_are_warnings():
    entry = usage.record("busy", 503, "SELECT 1", stream=io.StringIO())
    assert entry["severity"] == "WARNING"


def test_every_query_outcome_logs_one_line(monkeypatch):
    from app import main

    async def no_catalog(command):  # no warm-up: off GCP, catalog reads hang
        raise RuntimeError("catalog not used in this test")

    monkeypatch.setattr(main, "_cached", no_catalog)
    lines = []
    monkeypatch.setattr(usage, "record", lambda outcome, status, *a, **k: lines.append((outcome, status)))
    with TestClient(main.service) as client:
        assert client.post("/api/query", json={"sql": "DROP TABLE x"}).status_code == 400
        assert client.post("/api/query", json={"sql": "SELECT COUNT(*) FROM $planets"}).status_code == 200
        assert client.post("/api/query", json={"sql": "SELECT nope FROM $planets"}).status_code == 400
    assert lines[0] == ("rejected", 400)
    assert lines[1] == ("ok", 200)
    assert lines[2][1] == 400 and lines[2][0] not in ("ok", "rejected")
    assert len(lines) == 3
