# Two-machine sync (1.3.0): decision note and spec

> The hub can also run in the cloud (Railway) with https and token-only auth: see
> [CLOUD-HUB.md](CLOUD-HUB.md). The desktop hub described below is unchanged.

## Decision

**The desktop is a passive hub; every other machine (the laptop) is a spoke that pushes its own records to the hub and
pulls everyone else's back.** Both databases end up holding all records, each tagged with the machine it came from.

Why this and not "both sides pull":
- The desktop is the one that is usually online. Only it needs a listening port; the laptop never accepts connections,
  so it needs no firewall rule and nothing listens on it.
- "The database is the queue": every record carries a per-machine revision number (`rev`). A spoke that was offline
  for a week simply pushes everything above the hub's last acknowledged revision. No separate queue file can get lost
  or out of step with the data.
- Each machine is the only writer of its own records ("one writer per partition"), so there are no edit conflicts.
  Re-sending is harmless: every write is an upsert by record id.
- Pulling back gives the laptop the combined view (widget and dashboard) offline, with the same code as the desktop.
- No cloud: plain HTTP over Tailscale (WireGuard-encrypted), bound only to the Tailscale address, with a shared token.

Rejected: both sides pull (needs a listener and a firewall rule on the laptop, and a laptop that is asleep blocks the
desktop's view); a shared folder over SMB (needs admin, locking over a network file system corrupts SQLite);
any third-party cloud (not wanted).

## Device identity

- `device_id` = `d-` + first 16 hex chars of sha256(`aium-device\0` + Windows MachineGuid + `\0` + lower-case user
  name). MachineGuid is read once with `reg.exe query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid`; if that
  fails, a random UUID is used. The id is stored in `meta.device_id` the first time and never recomputed, so it is
  stable across upgrades, and the same after a reinstall of the same Windows user on the same PC.
- `deviceName` in `config.json` is the friendly name (default: the computer name). `collector device --name <name>`
  sets it.
- Migration: existing records (`device = ''`) are assigned the local device id on the first run after upgrade, so the
  laptop's history is backfilled as the laptop.

## Never double-count

1. Record ids are deterministic from log content (Claude `message.id`, Codex rollout uuid + line, Grok session +
   prompt, Pi path + line). Upserts are by id, so re-sending, re-reading and catch-up after being offline never add a
   second copy.
2. If the same id arrives from two machines (for example, a log folder copied to the desktop), only one row exists.
   The row whose device id sorts **lower** (plain string compare) is kept, on every machine, so replicas agree.
3. Sessions are counted as distinct (tool, account, session id) across machines in the combined view.
4. Plan limits are not summed: they are account-wide numbers reported by Anthropic, OpenAI and xAI, which already
   include usage from every machine. The combined view shows the freshest value per account.

## Clock skew

- Sync cursors are revision numbers, never wall-clock times, so a wrong clock cannot lose or duplicate records.
- Each request carries the sender's `nowMs`; the receiver stores `skewMs = receiverNow − senderNow` per device. The
  summary warns when |skew| > 2 minutes.
- Record timestamps are kept as the origin machine wrote them; each database computes the local day from `ts_ms`.
- Limits freshness compares times after correcting the remote clock by `skewMs`.

## Security

- The hub listens only on its Tailscale address (IPv4 in 100.64.0.0/10, found in `os.networkInterfaces()`) or an
  explicit `sync.listen` that is a Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) or loopback address. 0.0.0.0, `::`
  and LAN addresses are refused. Requests from a remote address outside those ranges are dropped.
- Every request needs `Authorization: Bearer <token>`. The token is 32 random bytes (base64url), stored in
  `sync-token` in the data folder (never in `config.json`, never logged). Comparison uses `timingSafeEqual` on
  sha256 digests. Wrong token: 401 and nothing is written.
- One route (`POST /v1/sync`), JSON only, body ≤ 16 MB, 30-second request timeout.
- A spoke may only write records of its own device id; changes for other devices are rejected (403).
- No TLS of our own: Tailscale encrypts the link. Anyone with the token and a place on the tailnet can read the usage
  numbers (tokens, models, session ids; no prompts or file contents are stored).

## Storage (migration 3)

- `records`: add `device TEXT NOT NULL DEFAULT ''`, `rev INTEGER NOT NULL DEFAULT 0`, index `(device, rev)`.
- `tombstones(id TEXT PRIMARY KEY, device TEXT NOT NULL, rev INTEGER NOT NULL)`, index `(device, rev)`.
- `devices(id TEXT PRIMARY KEY, name TEXT, local INTEGER NOT NULL DEFAULT 0, first_seen_ms, last_seen_ms,
  last_sync_ms, skew_ms)`.
- `sync_cursors(peer TEXT, origin TEXT, rev INTEGER, PRIMARY KEY(peer, origin))`: on the hub, the last acknowledged
  push revision per spoke; on a spoke, the pull cursor per origin device and the hub's last acknowledged push.
- `device_limits(device TEXT PRIMARY KEY, json TEXT, received_ms INTEGER, skew_ms INTEGER)`.
- `daily`, `day_sessions`, `day_model_sessions` gain `device` in their primary keys (rebuilt from `records`).
- Local revisions come from `meta.next_rev` (monotonic). Backfilled rows get `rev = rowid`.
- Every local insert, change (including Claude account re-tagging) and delete bumps `rev`; deletes write a tombstone.
  Repricing does not bump `rev` (cost is derived; it is not displayed).
- `collect --full` deletes only the local device's records (with tombstones) and the files table, never other
  machines' records.

## Protocol v1

`POST http://<hub tailscale ip>:47821/v1/sync`, JSON.

Request:
```json
{ "protocol": 1, "device": { "id": "d-…", "name": "Laptop" }, "nowMs": 0,
  "push": { "after": 0, "upTo": 0, "changes": [ { "op": "upsert", "id": "…", "device": "d-…", "rev": 1,
      "ts_ms": 0, "tool": "claude", "account": "claude-code", "model": "…", "session_id": "…", "input": 0,
      "output": 0, "cache_read": 0, "cache_write_5m": 0, "cache_write_1h": 0, "thinking": 0, "bill_thinking": 0,
      "cost_usd": 0, "cost_source": "pricing" },
    { "op": "delete", "id": "…", "device": "d-…", "rev": 2 } ] },
  "pull": { "cursors": { "d-desktop": 0 }, "limit": 5000 },
  "limits": { "version": 1, "checkedAtMs": 0, "accounts": [] },
  "accounts": { "claudeAccounts": {}, "accountNames": {} } }
```
Response:
```json
{ "protocol": 1, "hub": { "id": "d-…", "name": "Desktop" }, "nowMs": 0,
  "pushAck": 0, "resendFrom": null,
  "pull": { "changes": [], "cursors": { "d-desktop": 0 }, "more": false },
  "devices": [ { "id": "d-…", "name": "Desktop", "lastSeenMs": 0, "skewMs": 0 } ],
  "limits": { "d-desktop": { "version": 1, "checkedAtMs": 0, "accounts": [] } },
  "accounts": { "claudeAccounts": {}, "accountNames": {} } }
```
- Push: the spoke sends its own changes with `after < rev ≤ upTo`, at most 5,000 per request, merged records and
  tombstones in rev order. The hub applies them in one transaction and stores `upTo` as that spoke's ack. If the
  hub's stored ack is lower than `after` (the hub lost data or was restored), it applies nothing and answers
  `resendFrom: <its ack>`; the spoke rewinds and sends again.
- Pull: the hub returns changes of every device except the requester with `rev > cursor` for that origin, ordered by
  (origin, rev), at most `limit`; `more` says there is another page.
- The spoke repeats until nothing is left to push and `more` is false, within a 90-second budget per run; the rest
  waits for the next run (every 10 minutes from the widget).
- Applying a remote upsert: insert, or replace the existing row if it belongs to the same device with a lower `rev`,
  or to a device that sorts higher (rule 2 above). Applying a remote delete: delete only if the row belongs to that
  device. `day` is recomputed with the receiver's `localDay(ts_ms)`. `file_id` stays NULL for remote rows.
- Accounts: the hub merges the spoke's `claudeAccounts` and `accountNames` into its own (keys the hub already has
  win) and returns the merged maps; the spoke stores them. Each side then re-tags its own records whose account is
  `claude-org-<8 chars>` when the map now knows that organization.
- Limits: each side sends its own last local limits result (`limits.local.json`); the hub stores one per device and
  returns all of them.

## Plan limits, combined

- `collector limits` writes its own result to `limits.local.json` and a combined `limits.json` (what the widget
  reads). After every sync both files are recombined from `limits.local.json` and `device_limits`.
- Per account (`source` + `id`): prefer `status: ok`; among ok values, the newest `lastGoodAtMs` (Codex: newest
  `asOfMs`) after skew correction. An account signed out on one machine but fine on another shows as fine.
  Each combined account has `device` (name of the machine the value came from).

## Running it

- Spoke (laptop): `config.json` `sync: { "role": "spoke", "hub": "http://100.x.y.z:47821" }` plus `sync-token`.
  `collector collect` syncs after collecting and then rewrites `summary.json`; `collector sync` syncs alone.
  Failures never fail `collect`: the state goes to `meta.sync_status` and `summary.json` `sync`.
- Hub (desktop): `sync: { "role": "hub", "port": 47821 }` plus `sync-token`. `collector hub` is a long-running
  server; the widget starts it hidden when the role is hub, restarts it with back-off if it exits, and stops only
  its own process. After applying changes the hub rewrites `summary.json` and `limits.json` (debounced 2 s).
- `collector device setup --name <name> --role hub|spoke [--hub <url>] [--token-file <file>]` writes the settings.
  On a hub it creates the token if missing and prints the line to run on the laptop.

## Task A implementation clarifications

The specification above is preserved verbatim. The following details clarify the core implemented in Task A:

- Loopback listening requires an explicit `startHub({ listen: '127.0.0.1' })` (or `::1`) argument. A loopback
  `sync.listen` alone is refused, following Task A's stricter listener requirement. CLI production listening uses
  Tailscale discovery or a configured Tailscale address.
- Widget lifecycle, dashboard UI, installer/setup scripts, and their documentation are reserved for Task B.
- `--port` is accepted by `device setup`. Hub setup prints a command with placeholders for the Tailscale IP and
  securely copied token file; it never prints the shared token itself.
- A byte-identical local upsert is a no-op. `meta.next_rev` is the next revision to allocate, starting at one above
  the highest backfilled rowid. Local collisions skipped by the device ordering rule increment `meta.collision_skipped`.
- The malformed illustrative request above has `upTo: 0` despite revisions 1 and 2. A real request for those
  changes must have `upTo: 2`. Device ids represented by ellipses are placeholders.
- A replay of an older push cannot decrease an existing hub acknowledgement. A tombstone suppresses stale
  upserts of its own origin, and local retagging increments revisions only when the account changes.
- Spoke cursors use peer `hub`, with its own origin storing the push acknowledgement. The hub uses the spoke
  id as both peer and origin for push acknowledgements. Limits on a spoke translate other devices' clock
  offsets from the hub clock to the spoke clock before comparing freshness.
- `scripts/sync-sim.mjs` uses only temporary fixture homes under the working directory and loopback listeners.
  It prints all eight simulation steps, HTTP catch-up throughput and a 5,000-record apply throughput sample,
  then measures migration and backfill on a copy of a synthetic 200,000-record v2 database. It never opens real
  data or log folders, reads credentials, or starts an executable. Registry runners in tests are fakes.
