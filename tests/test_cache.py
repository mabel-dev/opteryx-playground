"""The dataset list is read once per container; errors and incomplete lists are never kept."""

import pytest
from fastapi.testclient import TestClient

from app import main

WHOLE = [{"name": "public.a.b", "columns": [{"name": "c", "type": "INT64"}]}]
PARTIAL = [*WHOLE, {"name": "public.a.d", "columns": []}]
FAILED = {"status": 500, "body": {"error": "no"}}


def _ok(body):
    return {"status": 200, "body": body}


@pytest.fixture
def reads(monkeypatch):
    class Pool:
        answers: list = []
        count = 0

        async def call(self, _command, timeout):
            self.count += 1
            answer = self.answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

    pool = Pool()
    monkeypatch.setattr(main, "pool", pool)
    monkeypatch.setattr(main, "_cache", {})
    return pool


@pytest.fixture
def client(reads):
    return TestClient(main.service)  # not entered, so no workers are started


def _list(client):
    response = client.get("/api/datasets")
    return response.status_code, response.headers["cache-control"], response.json()


def test_a_complete_list_is_read_once(client, reads):
    reads.answers = [_ok(WHOLE)]
    for _ in range(3):
        assert _list(client) == (200, "public, max-age=300", WHOLE)
    assert reads.count == 1


@pytest.mark.parametrize("incomplete", [PARTIAL, []])
def test_an_incomplete_list_is_given_but_not_kept(client, reads, incomplete):
    reads.answers = [_ok(incomplete), _ok(WHOLE)]
    assert _list(client) == (200, "no-store", incomplete)
    assert _list(client) == (200, "public, max-age=300", WHOLE)


@pytest.mark.parametrize("failure", [FAILED, main.Busy(), main.TimedOut()])
def test_an_error_is_not_kept(client, reads, failure):
    reads.answers = [failure, _ok(WHOLE)]
    status, caching, _ = _list(client)
    assert (status, caching) == (503, "no-store")
    assert _list(client) == (200, "public, max-age=300", WHOLE)


@pytest.mark.parametrize("path", ["/api/nothing", "/nothing.js", "/fonts/nothing.woff2"])
def test_a_missing_page_is_not_kept(client, path):
    response = client.get(path)
    assert (response.status_code, response.headers["cache-control"]) == (404, "no-store")
