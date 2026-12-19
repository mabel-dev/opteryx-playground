"""Against the real playground catalog. Needs Google credentials that can read it.

Skipped unless PLAYGROUND_LIVE_TESTS=1. Off Cloud Run with a key file, also set
CATALOG_PROPERTIES with a cloud-platform scope (see app/config.py).
"""

import json
import os
import re
import subprocess
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(
    os.environ.get("PLAYGROUND_LIVE_TESTS") != "1", reason="set PLAYGROUND_LIVE_TESTS=1"
)

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def engine():
    from app import engine

    return engine


def _examples():
    script = (
        "global.window={};require(process.argv[1]);"
        "console.log(JSON.stringify(window.PLAYGROUND_EXAMPLES))"
    )
    out = subprocess.run(
        ["node", "-e", script, str(ROOT / "static" / "examples.js")],
        capture_output=True, text=True, check=True,
    )
    return json.loads(out.stdout)


def test_star_count(engine):
    result = engine.run("SELECT COUNT(*) FROM public.astronomy.stars")
    assert result["status"] == 200
    assert result["body"]["rows"] == [[118218]]


def test_float_predicate_returns_rows(engine):
    # opteryx-core <= 0.9.76 returned ZERO rows here (float bounds on Iceberg).
    result = engine.run("SELECT COUNT(*) FROM public.astronomy.planets WHERE gravity > 9.0")
    assert result["status"] == 200
    assert result["body"]["rows"][0][0] > 0


def test_row_limit_refused(engine):
    result = engine.run("SELECT * FROM public.astronomy.stars")
    assert result["status"] == 413


def test_cannot_raise_row_limit(engine):
    result = engine.run("SET sql_select_limit = 2000000000")
    assert result["status"] == 400


def test_local_reads_refused_by_engine(engine):
    # The statement check refuses READ_* first; this proves the engine would too.
    result = engine.run("SELECT * FROM read_csv('/etc/hosts')")
    assert result["status"] == 400


def test_response_is_capped(engine):
    result = engine.run("SELECT * FROM public.astronomy.exoplanets LIMIT 5000")
    body = result["body"]
    assert result["status"] == 200
    assert body["row_count"] == 5000 and len(body["rows"]) == 1000 and body["truncated"]


@pytest.mark.parametrize("example", _examples() if os.environ.get("PLAYGROUND_LIVE_TESTS") == "1" else [],
                         ids=lambda e: re.sub(r"\W+", "_", e["title"]))
def test_examples_run(engine, example):
    result = engine.run(example["sql"])
    assert result["status"] == 200, result["body"]
    assert result["body"]["row_count"] > 0
