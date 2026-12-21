# Cloud hub (Railway)

The two-machine design in [SYNC.md](SYNC.md) uses a desktop as the hub over Tailscale. A cloud hub replaces that
desktop: it is always on, so any number of machines (spokes) can sync whether or not a given PC is awake. The
protocol, record ids, revisions and the "freshest good limits per account" rule are unchanged.

## What runs in the cloud

`collector hub` in cloud mode, from the `Dockerfile` at the repository root. It holds the combined SQLite database
and the last limits result of every device. It never scans logs and never checks limits itself; its own device shows
as **Cloud hub** with no records.

Stored there: per-request token counts, cost, model names, tool and account ids, session ids, device names and ids,
plan-limit percentages. No prompts, file contents or credentials.

## Cloud mode

Selected only by the environment (`AIUM_HUB_MODE=cloud`, set in the `Dockerfile`), never by a synced `config.json`.

| Setting | Source | Default |
|---|---|---|
| Listen address | `AIUM_HUB_LISTEN` | `0.0.0.0` |
| Port | `PORT` (Railway sets it) | `sync.port`, then 47821 |
| Token | `AIUM_SYNC_TOKEN`, else `sync-token` in the data folder | required |
| Data folder | `AIUM_DATA_DIR` | `/data` in the image |
| Device name | `deviceName` in `config.json`, else `AIUM_DEVICE_NAME` | `Cloud hub` |

Differences from the desktop hub:
- No address boundary: requests come through the platform proxy from the internet, so the bearer token is the only
  gate. It must be a 32-byte base64url secret (43 characters, the same format `device setup` generates); a weaker
  value refuses to start.
- TLS is the platform's (Railway serves `https://<name>.up.railway.app`). Spokes refuse plain `http` to anything but a
  Tailscale or loopback IP, so a cloud hub URL must be `https://`. Redirects are never followed.
- `GET /healthz` answers `{"ok":true}` without auth, for the platform health check. Everything else needs the token.
- A client (by `X-Real-IP` / `X-Forwarded-For`, trusted only in cloud mode) that sends 20 wrong tokens within 10
  minutes gets `429` until the window ends. This is noise control; the 256-bit token is the protection.
- The hub stops on SIGTERM/SIGINT only (a container has no stdin), and takes no single-instance lock: it is PID 1
  in its container, so a lock left by a hard kill would always look alive. One replica per volume (Railway's rule
  for services with a volume) gives the same guarantee.

## Deploy on Railway

1. Create a project and a service from this repository (the `Dockerfile` and `railway.json` are picked up).
2. Add a volume mounted at `/data`. Keep one replica: SQLite has one writer.
3. Generate a token on a trusted machine without printing it, for example
   `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" > sync-token`,
   and set its contents as the service variable `AIUM_SYNC_TOKEN` (for example by piping the file into
   `railway variables set AIUM_SYNC_TOKEN --stdin`). Never paste it into chat, tickets or logs.
4. Generate a public domain for the service. The hub URL is `https://<name>.up.railway.app`.
5. On every machine (copy the token file privately first):
   `setup-device.ps1 -Name <Name> -Role spoke -Hub https://<name>.up.railway.app -TokenFile <path to sync-token>`
   A machine that was a desktop hub becomes a spoke the same way; its records are pushed on the next collect.
6. Check: `collector status` shows `Role: spoke` and a recent `Last sync`; the widget shows every device.

## Moving from a desktop hub

Switch the desktop to a spoke with the cloud URL and the cloud token. Its database already holds every spoke's
records; it pushes only its own (each machine is the only writer of its own records), and the other spokes push
theirs to the cloud hub on their next run. Remove the old firewall rule afterwards if one was added.
