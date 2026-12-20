# opteryx-playground: design

A public, anonymous SQL playground for Opteryx at `playground.opteryx.app`. Type SQL,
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
                                                                                       └─ gs://opteryx-playground-data
```

- **Stateless and synchronous.** One request runs one statement and returns a
  capped result in the response. No job store, no history, no polling, no
  stored results. Any instance can serve any request, so Cloud Run scales it
  freely (no `--max-instances 1`; a cost cap of a few instances instead).
- **No login.** Anonymous, rate limited per client IP.
- **Shareable queries without storage.** The editor's SQL lives in the URL
  fragment (`#q=…`), so a link *is* the query. `#q=` is base64url (what Share
  writes); `#sql=` takes plain percent-encoded SQL, for hand-written "Try it"
  links from the docs, e.g. `https://playground.opteryx.app/#sql=SELECT%20*%20FROM%20%24planets`.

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
| Data processed | 1 GiB per statement | **the engine's own figure**: `read_bytes` is measured at plan time (not `billing_bytes`, which has a 10 MB floor per scan); a plan over budget is refused before any data is read. (The bucket holds 16 MiB today, so this guards future datasets.) |
| Result rows | engine refuses > 100,000 rows; the response carries the first 1,000 with `truncated: true` and the true `row_count` | **the engine**: `sql_select_limit` (server-owned, so `SET sql_select_limit` is refused) |
| Statement | one statement, ≤ 20 KB, starting `SELECT`/`WITH`/`EXPLAIN`/`SHOW`/`DESCRIBE` | the server (defence in depth; nothing could write anyway) |
| Rate | 20 queries/min per IP, burst 5; 1 running query per IP | the server, in memory, **per instance** (so the global ceiling is that × instances). Cloud Armor is the upgrade if that is ever not enough; it needs a load balancer in front, so not now. |
| Concurrency | 2 worker processes per instance, small wait queue, then `503` | the server |

## Isolation: "no access outside the bucket"

Every visitor runs arbitrary SQL as `opteryx-playground@mabeldev`, so four layers:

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
   (`playground-vpc`, one us-east1 subnet, Private Google Access on, **no Cloud
   NAT**, no firewall allow rules). Google APIs (BigLake, GCS, token minting) are
   reachable; the internet and every other VM in the project are not. A
   dedicated network rather than `default` because `default` is shared with the
   fleet's VMs.

## UI

Purpose-built (not Studio), no third-party CDN at runtime: one HTML page, the
app's JS and CSS, the design system's fonts and mark, and a vendored CodeMirror 6
bundle. The bundle is built once by `ui/build.sh` (esbuild) and committed, so the
image builds without node.

The look follows the "Opteryx Playground — design release spec" (15 Dec 2026):
the marketing side of Opteryx, not Studio. Three white cards (sidebar, editor,
results) on `#F6F8FB`, navy primary buttons, orange only as the active-tab
underline, Space Grotesk / IBM Plex Sans / JetBrains Mono.

- **Header**: site navigation only (Docs, SQL reference, GitHub) and one call to
  action, "Use your own data →". Below 900px the links fold into a menu.
- **Editor card**: toolbar with Format (sql-formatter, MySQL grammar because it
  accepts `$planets` and backticks), Share and Run (⌘/Ctrl+Enter; Esc or the
  button stops a running query, which aborts the request; the worker still stops
  at its own deadline). CodeMirror 6 with autocomplete for tables, columns
  (alias-aware), functions and keywords. The card sizes to its content between
  150px and 40% of the height until the splitter is dragged. The SQL is kept in
  the URL.
- **Sidebar**: Datasets (filter with highlighted matches; an open table lists
  eight columns then "Show all", and a Query link writes and runs
  `SELECT * … LIMIT 100`), Examples (title and one-line description; asks before
  replacing edited text), Help (how to run, the data, sharing, limits, keys, the
  engine's own `SHOW FUNCTIONS` list). A promo panel at the foot links to
  opteryx.app. From 1100px down the sidebar is an overlay behind a Datasets
  button.
- **Results card**: Done/Error state, then stats as mono values with muted
  labels (rows, ms in the engine, ms round trip, bytes processed). Copy as CSV,
  TSV, Markdown or JSON; Download as CSV (the rows shown, at most 1,000). Sticky
  header, types in SQL case, numbers right-aligned, `null` in italic. Errors are
  one panel with the engine's message and a "Show in editor" link; the position
  is underlined in the editor.
- Static files are served `Cache-Control: no-cache` (revalidated by ETag) so a
  release shows at once; fonts are immutable.

## Stack and deploy

- Python 3.14, FastAPI + uvicorn, `opteryx-core>=0.9.99,<0.10` (0.9.77 is a hard
  floor: earlier versions return zero rows for float predicates on Iceberg),
  `opteryx-iceberg>=0.1.5,<0.2`, `pyiceberg==0.12.0rc1`, same pins and reasons as
  opteryx-box. mimalloc via `LD_PRELOAD`, as in the box image.
- Catalog config is the BigLake block from the box README: REST, `auth: google`,
  no secret; both credential paths (pyiceberg FileIO and opteryx-core's GCS
  reader) use the runtime service account.
- Cloud Run service **`opteryx-playground`**, us-east1, 2 vCPU / 4 GiB,
  min 0, max 5 instances, request timeout 60 s, runs as `opteryx-playground@`.
  Deployed by `.github/workflows/deploy.yaml` on every push to `main`.
  Serves `playground.opteryx.app`; `sandbox.opteryx.app`, the old host, maps to
  the same service and redirects there. The sandbox-era service, account, bucket,
  catalog and network were deleted on 19 Dec 2026.

## Not in scope

Saved queries, history, accounts, uploads, writes, async jobs, an OData
endpoint, charts.
