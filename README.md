# opteryx-playground

The public Opteryx SQL playground: type SQL, press Run, see rows. No sign-up, no
stored anything. Meant for `playground.opteryx.app`.

This is **not** [opteryx-box](https://github.com/mabel-dev/opteryx-box). The box is
"run Opteryx in your own data centre"; this is "try Opteryx in ten seconds". They
share the engine and the Iceberg connector, nothing else. See [DESIGN.md](DESIGN.md)
for the why.

## What it is

- `POST /api/query {"sql": "..."}` runs one read-only statement and returns the
  result in the response: no job store, no polling, no history. Any instance can
  answer any request, so Cloud Run scales it freely.
- `GET /api/datasets`, `GET /api/functions`, `GET /api/limits` feed the UI.
- A purpose-built UI in `static/`: a CodeMirror 6 editor with autocomplete for
  tables, columns (alias-aware), functions and keywords; a catalog panel; examples;
  a help panel with the engine's own function reference. The query lives in the
  URL fragment, so a link is a shareable query.

## Limits

| | default | env | enforced by |
|---|---|---|---|
| time per query | 30 s | `PLAYGROUND_TIMEOUT_S` | the server kills the worker process (the engine does not enforce `max_execution_time`) |
| data per query | 1 GiB | `PLAYGROUND_MAX_BYTES` | plan-time refusal on the engine's `billing_bytes` |
| result rows | 100,000 | `PLAYGROUND_MAX_ROWS` | the engine's `sql_select_limit`; a visitor cannot `SET` it |
| rows in the response | 1,000 | `PLAYGROUND_RESPONSE_ROWS` | the server; `truncated` and the true `row_count` say so |
| rate | 20/min, burst 5, 1 running, per IP | `PLAYGROUND_RATE_*`, `PLAYGROUND_MAX_RUNNING_PER_IP` | the server, in memory, **per instance** |
| workers per instance | 2 | `PLAYGROUND_WORKERS` | the server; `503` after `PLAYGROUND_QUEUE_WAIT_S` |

## Isolation

Every visitor runs arbitrary SQL as `opteryx-playground@mabeldev.iam.gserviceaccount.com`.

1. **IAM.** No project roles. `roles/biglake.viewer` on the catalog
   `opteryx-playground-data` and `roles/storage.objectViewer` on
   `gs://opteryx-playground-data`, nothing else. **The bucket must only ever hold
   playground data. Never grant the account more.**
2. **Engine.** `ALLOW_LOCAL_READS=0` (set by `app/engine.py` before opteryx is
   imported, and asserted). Without it, `read_csv('/etc/hosts')` reads the
   container's files.
3. **Server.** One statement; must start with SELECT/WITH/EXPLAIN/SHOW (DESCRIBE,
   which the engine lacks, is refused with a pointer to SHOW COLUMNS FROM);
   `READ_*` table functions refused; and at plan time every scanned relation must
   be `public.*` or a built-in `$` dataset.
4. **Network.** Egress is Direct VPC, `all-traffic`, into `playground-vpc`
   (subnet `playground-us-east1`, 10.210.0.0/24, Private Google Access, **no Cloud NAT,
   no firewall allow rules**). Google APIs are reachable; the internet and the
   fleet's VMs are not. This is what stops `READ_PARQUET('https://…')`, which the
   engine fetches while binding, before any plan-time check.

## Data

The `public` workspace is the BigLake Iceberg REST catalog
`projects/mabeldev/catalogs/opteryx-playground-data` over `gs://opteryx-playground-data`
(us-east1). Today: `public.astronomy.{planets, moons, stars, exoplanets, moon_orbits}`.
No catalog secret: pyiceberg's `google` auth and opteryx-core's GCS reader both use
the runtime service account. To add a dataset, follow "Adding a dataset" in the
opteryx-box README (load as a person, never as the playground's account). New
tables appear within the catalog cache's 5 minutes.

## Running locally

```bash
uv venv -p 3.14 .venv
uv pip install --prerelease=allow --python .venv/bin/python -r pyproject.toml pytest httpx
```

Off Cloud Run with a service-account key file, the google auth needs a scope:

```bash
export CATALOG_PROPERTIES='{"auth":{"type":"google","google":{"scopes":["https://www.googleapis.com/auth/cloud-platform"]}},"header.X-Iceberg-Access-Delegation":""}'
.venv/bin/python -m uvicorn app.main:service --port 8080
```

Without `gcloud auth application-default login` or a key file, catalog reads
**hang** waiting for a metadata server rather than failing.

## Tests

```bash
.venv/bin/python -m pytest                        # unit tests
PLAYGROUND_LIVE_TESTS=1 .venv/bin/python -m pytest   # + the real catalog, every example query
```

## The editor bundle

`static/vendor/editor.js` is CodeMirror 6 plus `ui/editor.js`, built by
`ui/build.sh` (esbuild) and committed, so the image needs no node. Rebuild after
changing `ui/editor.js`.

## Deploy

```bash
gcloud run deploy opteryx-playground --project mabeldev --region us-east1 --source . \
  --service-account opteryx-playground@mabeldev.iam.gserviceaccount.com \
  --allow-unauthenticated --cpu 2 --memory 4Gi --concurrency 16 \
  --min-instances 0 --max-instances 5 --timeout 60 --cpu-boost --no-cpu-throttling \
  --network playground-vpc --subnet playground-us-east1 --vpc-egress all-traffic \
  --set-env-vars PLAYGROUND_WORKERS=2 --labels purpose=playground
```

`--max-instances` is a cost cap, not a correctness requirement: nothing is shared
between instances except that the rate limit is per instance.
