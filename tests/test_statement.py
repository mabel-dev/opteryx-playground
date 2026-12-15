import pytest

from app.statement import StatementRejected
from app.statement import check


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1",
        "  select * from $planets;  ",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "EXPLAIN SELECT 1",
        "SHOW COLUMNS FROM public.astronomy.planets",
        "SELECT 'a;b' AS s",  # a semicolon inside a string is not a second statement
        "SELECT 'read_csv(' AS s",  # nor is the word inside a string a call
        "-- read_csv('/etc/hosts')\nSELECT 1",
        "(SELECT 1)",
    ],
)
def test_allowed(sql):
    assert check(sql)


@pytest.mark.parametrize(
    "sql",
    [
        "",
        "   ",
        "DROP TABLE public.astronomy.stars",
        "SET sql_select_limit = 1000000000",
        "SELECT 1; SELECT 2",
        "SELECT * FROM read_csv('/etc/hosts')",
        "SELECT * FROM READ_PARQUET ('https://example.com/x.parquet')",
        'SELECT * FROM "read_csv"(\'/etc/hosts\')',
        "SELECT * FROM read_jsonl/**/('x')",
        "x" * 30_000,
    ],
)
def test_rejected(sql):
    with pytest.raises(StatementRejected):
        check(sql)
