"""sandbox.opteryx.app, the playground's old host, redirects to playground.opteryx.app."""

import pytest
from fastapi.testclient import TestClient

from app import main


@pytest.fixture
def client(monkeypatch):
    async def no_catalog(command):  # no warm-up: off GCP, catalog reads hang
        raise RuntimeError("catalog not used in this test")

    monkeypatch.setattr(main, "_cached", no_catalog)
    with TestClient(main.service) as c:
        yield c


def test_old_host_page_is_301_keeping_path_and_query(client):
    r = client.get("/some/page?q=1&x=y", headers={"host": "sandbox.opteryx.app"}, follow_redirects=False)
    assert r.status_code == 301
    assert r.headers["location"] == "https://playground.opteryx.app/some/page?q=1&x=y"


def test_old_host_root_and_port_and_case(client):
    r = client.get("/", headers={"host": "Sandbox.Opteryx.App:443"}, follow_redirects=False)
    assert r.status_code == 301
    assert r.headers["location"] == "https://playground.opteryx.app/"


def test_old_host_post_is_308(client):
    r = client.post("/api/query", json={"sql": "SELECT 1"}, headers={"host": "sandbox.opteryx.app"},
                    follow_redirects=False)
    assert r.status_code == 308
    assert r.headers["location"] == "https://playground.opteryx.app/api/query"


def test_new_host_is_served(client):
    r = client.get("/api/limits", headers={"host": "playground.opteryx.app"})
    assert r.status_code == 200 and "timeout_s" in r.json()
