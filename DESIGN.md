# opteryx-sandbox: design

A public, anonymous SQL playground for Opteryx at `sandbox.opteryx.app`. Type SQL,
press Run, see rows. Nothing to sign up for, nothing stored.

It is **not** opteryx-box. The box is "run Opteryx in your own data centre"; this
is "try Opteryx in ten seconds". They share the engine and the catalog connector,
nothing else.

## Shape

```
browser ──POST /api/query {sql}──▶ Cloud Run (FastAPI, 1 process)
                                     ├─ rate limit (per IP)
                                     ├─ statement checks
                                     └─ worker process pool ──▶ opteryx-core
                                                                  └─ opteryx-iceberg ──▶ BigLake REST catalog
                                                                                       └─ gs://opteryx-sandbox-data
```

- **Stateless and synchronous.** One request runs one statement and returns a
  capped result in the response. No job store, no history, no polling, no
  stored results. Any instance can serve any request, so Cloud Run scales it
  freely (no `--max-instances 1`; a cost cap of a few instances instead).
- **No login.** Anonymous, rate limited per client IP.
- **Shareable queries without storage.** The editor's SQL lives in the URL
  fragment (`#q=…`), so a link *is* the query.

## API

| | |
|---|---|
| `POST /api/query` `{"sql": "..."}` | `200 {columns, rows, row_count, truncated, elapsed_ms, bytes_processed}`; `400` SQL error (with position when the engine has one); `408` time limit; `413` over a size limit; `429` rate limited (`Retry-After`) |
| `GET /api/functions` | the engine's function list (name, kind, summary) for help and autocomplete |
| `GET /api/datasets` | every table with its columns and types (cached ~5 min) |
| `GET /healthz` | liveness |
| `GET /` | the UI (static files) |

## Limits

| Limit | Value (proposed) | Enforced by |
|---|---|---|
| Execution time | 30 s | **the server**: each statement runs in a worker process, killed and replaced at the deadline. opteryx-core declares `max_execution_time` but does not enforce it. |
| Data processed | 1 GiB per statement | **the engine's own figure**: `billing_bytes` is measured at plan time; a plan over budget is refused before any data is read. (The bucket holds 16 MiB today, so this guards future datasets.) |
| Result rows | engine refuses > 100,000 rows; the response carries the first 1,000 with `truncated: true` and the true `row_count` | **the engine**: `sql_select_limit` (server-owned, so `SET sql_select_limit` is refused) |
| Statement | one statement, ≤ 20 KB, starting `SELECT`/`WITH`/`EXPLAIN`/`SHOW`/`DESCRIBE` | the server (defence in depth; nothing could write anyway) |
| Rate | 20 queries/min per IP, burst 5; 1 running query per IP | the server, in memory, **per instance** (so the global ceiling is that × instances). Cloud Armor is the upgrade if that is ever not enough; it needs a load balancer in front, so not now. |
| Concurrency | 2 worker processes per instance, small wait queue, then `503` | the server |

## Isolation: "no access outside the bucket"

Every visitor runs arbitrary SQL as `opteryx-sandbox@mabeldev`, so four layers:

1. **IAM (exists).** The service account has no project roles: only
   `roles/biglake.viewer` on the catalog and `roles/storage.objectViewer` on the
   bucket. The bucket only ever holds playground data. Never grant it more.
2. **Engine config.** `ALLOW_LOCAL_READS=0`. Without it `SELECT * FROM
   read_csv('/etc/hosts')` reads the container's files, and `READ_*` can reach
   private addresses. (Verified locally: on by default.)
3. **Plan-time allowlist.** After planning, before execution, every scanned
   relation must be in the `public` workspace or a built-in `$` sample
   dataset. Anything else is refused.
4. **Network egress.** `READ_*` with a public `https://` URL is fetched while
   *binding*, before any plan-time check, so the hard boundary is the network:
   Cloud Run Direct VPC egress, `all-traffic`, into a **new dedicated VPC**
   (`sandbox-vpc`, one us-east1 subnet, Private Google Access on, **no Cloud
   NAT**, no firewall allow rules). Google APIs (BigLake, GCS, token minting) are
   reachable; the internet and every other VM in the project are not. A
   dedicated network rather than `default` because `default` is shared with the
   fleet's VMs.

## UI

Purpose-built (not Studio), no third-party CDN at runtime: one HTML page, the
app's JS and CSS, and a vendored CodeMirror 6 bundle. The bundle is built once by
`ui/build.sh` (esbuild) and committed, so the image builds without node.

- **Editor**: CodeMirror 6 with SQL highlighting, bracket matching, history, and
  **autocomplete** for table names, column names (scoped to the tables in the
  statement), Opteryx functions and keywords. Ctrl/⌘+Enter runs it (the
  selection, if there is one). The SQL is kept in the URL.
- **Catalog panel**: workspace → namespace → table tree with expandable column
  lists and types. Click to insert a name; a "preview" action fills in a
  `SELECT * … LIMIT 100`.
- **Help panel**: the function reference, searchable (name, kind and summary
  from the engine's own `SHOW FUNCTIONS`, so it matches the deployed engine),
  keyboard shortcuts, the limits, and a short "how Opteryx SQL differs" note.
  Served as `GET /api/functions`. The same list feeds autocomplete.
- **Result grid**: sticky header, column types, row count, elapsed time, bytes
  processed, a "showing 1,000 of N" note, copy-as-CSV/TSV.
- **Dataset list**: `public.astronomy.*` with expandable schemas; click a name
  to insert it.
- **Examples**: a handful of queries over the astronomy data that show off
  joins, aggregates and the dialect.
- Errors point at the line/column when the engine gives a position.

## Stack and deploy

- Python 3.14, FastAPI + uvicorn, `opteryx-core>=0.9.99,<0.10` (0.9.77 is a hard
  floor: earlier versions return zero rows for float predicates on Iceberg),
  `opteryx-iceberg>=0.1.5,<0.2`, `pyiceberg==0.12.0rc1`, same pins and reasons as
  opteryx-box. mimalloc via `LD_PRELOAD`, as in the box image.
- Catalog config is the BigLake block from the box README: REST, `auth: google`,
  no secret; both credential paths (pyiceberg FileIO and opteryx-core's GCS
  reader) use the runtime service account.
- Cloud Run service **`opteryx-sandbox`** (new), us-east1, 2 vCPU / 4 GiB,
  min 0, max 5 instances, request timeout 60 s, runs as `opteryx-sandbox@`.
  `sandbox-opteryx-app` and the domain mapping are left alone until this one is
  verified.

## Not in scope

Saved queries, history, accounts, uploads, writes, async jobs, an OData
endpoint, charts.
