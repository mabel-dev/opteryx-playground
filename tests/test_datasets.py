"""The dataset list: which tables are in it, and that one bad table does not spoil it."""

import pytest

from app import engine

TABLES = {("sky",): ["stars", "_staging", "moons"], ("earth",): ["rivers"]}


class _Catalog:
    def list_namespaces(self):
        return list(TABLES)

    def list_tables(self, namespace):
        return [(*namespace, table) for table in TABLES[namespace]]


@pytest.fixture(autouse=True)
def catalog(monkeypatch):
    import pyiceberg.catalog

    monkeypatch.setattr(engine, "register", lambda: None)
    monkeypatch.setattr(pyiceberg.catalog, "load_catalog", lambda *_a, **_k: _Catalog())


def test_tables_are_in_order_without_the_internal_ones(monkeypatch):
    monkeypatch.setattr(engine, "_describe", lambda name: {"name": name, "columns": []})
    assert [d["name"] for d in engine.datasets()] == [
        "public.earth.rivers",
        "public.sky.moons",
        "public.sky.stars",
    ]


def test_a_table_that_cannot_be_read_is_listed_without_columns(monkeypatch):
    class Session:
        def execute_to_morsels(self, sql):
            if "moons" in sql:
                raise RuntimeError("unreadable")
            return iter(())

    monkeypatch.setattr(engine.opteryx, "session", lambda **_k: Session())
    assert {"name": "public.sky.moons", "columns": []} in engine.datasets()
