M10 provides a loopback-only `node:http` server and a plain placeholder page.
The visual design, richer filtering controls and final charts belong to M12.

Run with Node 24:

```powershell
node --disable-warning=ExperimentalWarning dashboard/server.mjs
```

The server chooses port 0 on 127.0.0.1, atomically publishes `dashboard.json`,
and starts one collector child using `collector/lib/launch.mjs`. Existing healthy
instances are reused. `AIUM_DATA_DIR` selects data, `AIUM_HOME` selects the log home,
and `AIUM_IDLE_MS` changes the 30-minute idle timeout. Tests must provide both paths.
Non-health requests keep it alive; health checks do not.

Every request has a Host guard. The launch URL exchanges its token for an HttpOnly,
SameSite=Strict cookie and redirects to a clean URL. The cookie name includes the
port, avoiding collisions between separate local dashboards. Refresh additionally
requires an exact same-origin Origin header. Static files are confined to `public`
after decoding and resolving symlinks, and are served with no-store and a self-only
content policy. No browser is launched by the server or its tests.

Endpoints:

| Route | Result |
|---|---|
| `GET /health` | Unauthenticated liveness |
| `GET /api/status` | Last run, collection state, DB bytes/count, data path, unknown models |
| `GET /api/summary?range=today\|week\|month\|last30\|custom` | Summary range plus the preceding equal-length range |
| `GET /api/daily?from=&to=&tool=&account=&model=` | Zero-filled day rows, including exact filtered sessions |
| `GET /api/breakdown?from=&to=&by=tool\|account\|model` | Cost-sorted rows; tool combines accounts, account groups tool/account |
| `GET /api/sessions?from=&to=&tool=&account=&limit=50&offset=0&sort=recent` | `{from,to,limit,offset,total,sessions}`; `sort=tokens` ranks before pagination; default `recent` preserves last-activity order |
| `GET /api/filters` | Tools, named tool/account pairs and models |
| `POST /api/refresh` | 202; starts one collector if none is active |

Summary defaults to today; custom summary and the other range endpoints require
both `from` and `to`. Dates are local calendar days, with `to` exclusive. Last30
includes today; weeks use config `weekStart`. Ranges are bounded at 36,600 days to
bound zero-filled responses. Sessions allow 1-500 rows per page. Unexpected,
repeated or invalid parameters return 400 JSON. Thinking is reported separately
and is excluded from token totals.

Migration 2 adds `day_model_sessions`, with record and unknown-price counts, and
an index for session-range queries. The original session aggregate lacks a model
dimension, so it cannot answer a model filter exactly. The new aggregate also lets
unknown-model status avoid scanning records. It is backfilled once and maintained
on upsert, delete, reprice/rebuild and full collection. No existing columns change.
All query connections are read-only snapshots; only session-detail requests read
records. Before the collector initializes/upgrades a DB, APIs return empty data.

The page fetches only while visible, polls faster while collecting, uses DOM text
nodes for data, and reports when its server stops. It includes range buttons,
token totals/previous token delta, inline SVG daily token bars, and token-sorted
breakdown and session tables. Cost fields remain available in the API and storage.
Unknown-price metadata is retained in the API, without a page warning.

Manual memory measurement (never part of the tests):

```powershell
node --disable-warning=ExperimentalWarning scripts/bench-dashboard.mjs
```

This uses the selected real data directory, runs startup collection and one refresh,
hits every endpoint for 60 seconds, and prints the server's peak RSS (target <60
MiB). It needs its own server and closes only its own process tree through IPC.
It never opens a browser or prints the launch capability. Real-data memory has
not been measured during this delegated job.
