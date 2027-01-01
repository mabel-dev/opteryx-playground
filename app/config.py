"""Configuration, from the environment, read once at import.

The defaults ARE the playground: the BigLake catalog over gs://opteryx-playground-data,
mounted as `public`. BigLake takes the runtime's own Google identity (on Cloud Run,
the attached service account), so by default nothing here is a secret. A catalog with
logins of its own, Polaris, is given one in `CATALOG_CREDENTIAL`, which is.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from dataclasses import field


def _int(name: str, default: int) -> int:
    return int(os.environ.get(name, default))


def _float(name: str, default: float) -> float:
    return float(os.environ.get(name, default))


def _catalog_properties() -> dict:
    raw = os.environ.get("CATALOG_PROPERTIES", "").strip()
    # "<client id>:<client secret>", by itself so that it can come straight from Secret
    # Manager while everything else stays readable in the deploy.
    credential = os.environ.get("CATALOG_CREDENTIAL", "").strip()
    if raw:
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise RuntimeError("CATALOG_PROPERTIES must be a JSON object")
    elif credential:
        value = {"scope": "PRINCIPAL_ROLE:ALL", "header.X-Iceberg-Access-Delegation": ""}
    else:
        value = {"auth": {"type": "google"}, "header.X-Iceberg-Access-Delegation": ""}
    if credential:
        if "auth" in value:
            raise RuntimeError("CATALOG_CREDENTIAL and an `auth` in CATALOG_PROPERTIES: use one")
        value["credential"] = credential
    return value


@dataclass(frozen=True)
class Settings:
    # --- catalog -------------------------------------------------------------
    workspace: str = os.environ.get("CATALOG_WORKSPACE", "public")
    catalog_type: str = os.environ.get("CATALOG_TYPE", "rest")
    catalog_uri: str = os.environ.get(
        "CATALOG_URI", "https://biglake.googleapis.com/iceberg/v1/restcatalog"
    )
    warehouse: str = os.environ.get("CATALOG_WAREHOUSE", "gs://opteryx-playground-data")
    # Off Cloud Run, a service-account key file needs an explicit scope:
    # {"auth":{"type":"google","google":{"scopes":["https://www.googleapis.com/auth/cloud-platform"]}},
    #  "header.X-Iceberg-Access-Delegation":""}
    # Not in the repr: it can hold the login.
    catalog_properties: dict = field(default_factory=_catalog_properties, repr=False)

    # --- limits --------------------------------------------------------------
    # Wall-clock budget per statement. Enforced by killing the worker process:
    # opteryx-core declares `max_execution_time` but does not act on it.
    timeout_s: float = _float("PLAYGROUND_TIMEOUT_S", 30)
    # Plan-time data budget, in the engine's own `read_bytes` figure (not the billed one).
    max_bytes: int = _int("PLAYGROUND_MAX_BYTES", 1 << 30)
    # The engine refuses a result above this many rows (`sql_select_limit`).
    max_rows: int = _int("PLAYGROUND_MAX_ROWS", 100_000)
    # Of a result the engine allowed, this many rows go back in the response.
    response_rows: int = _int("PLAYGROUND_RESPONSE_ROWS", 1_000)
    # Long text cells are cut to this many characters in the response.
    max_cell_chars: int = _int("PLAYGROUND_MAX_CELL_CHARS", 2_000)
    max_sql_bytes: int = _int("PLAYGROUND_MAX_SQL_BYTES", 20_000)

    # --- capacity ------------------------------------------------------------
    workers: int = _int("PLAYGROUND_WORKERS", 2)
    # How long a request waits for a free worker before a 503.
    queue_wait_s: float = _float("PLAYGROUND_QUEUE_WAIT_S", 10)

    # --- rate limit (per client IP, per instance) ----------------------------
    rate_per_minute: float = _float("PLAYGROUND_RATE_PER_MINUTE", 20)
    rate_burst: int = _int("PLAYGROUND_RATE_BURST", 5)
    max_running_per_ip: int = _int("PLAYGROUND_MAX_RUNNING_PER_IP", 1)

    def catalog_kwargs(self) -> dict:
        return {"uri": self.catalog_uri, "warehouse": self.warehouse, **self.catalog_properties}


settings = Settings()
