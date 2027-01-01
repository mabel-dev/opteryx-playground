"""The catalog's settings: BigLake by default, or a catalog with a login of its own."""

import json

import pytest

from app.config import Settings

LOGIN = "an-id:a-secret"


@pytest.fixture(autouse=True)
def no_catalog_settings(monkeypatch):
    monkeypatch.delenv("CATALOG_PROPERTIES", raising=False)
    monkeypatch.delenv("CATALOG_CREDENTIAL", raising=False)


def test_the_default_is_the_runtimes_google_identity():
    assert Settings().catalog_properties == {
        "auth": {"type": "google"},
        "header.X-Iceberg-Access-Delegation": "",
    }


def test_a_login_replaces_the_google_identity(monkeypatch):
    monkeypatch.setenv("CATALOG_CREDENTIAL", LOGIN + "\n")
    assert Settings().catalog_properties == {
        "credential": LOGIN,
        "scope": "PRINCIPAL_ROLE:ALL",
        "header.X-Iceberg-Access-Delegation": "",
    }


def test_a_login_joins_the_given_properties(monkeypatch):
    monkeypatch.setenv("CATALOG_CREDENTIAL", LOGIN)
    monkeypatch.setenv("CATALOG_PROPERTIES", json.dumps({"scope": "another"}))
    assert Settings().catalog_properties == {"credential": LOGIN, "scope": "another"}


def test_two_ways_of_signing_in_are_refused(monkeypatch):
    monkeypatch.setenv("CATALOG_CREDENTIAL", LOGIN)
    monkeypatch.setenv("CATALOG_PROPERTIES", json.dumps({"auth": {"type": "google"}}))
    with pytest.raises(RuntimeError) as refused:
        Settings()
    assert "a-secret" not in str(refused.value)


def test_the_login_is_not_in_the_repr(monkeypatch):
    monkeypatch.setenv("CATALOG_CREDENTIAL", LOGIN)
    assert "a-secret" not in repr(Settings())
