# Agent Meter

A small Windows tray app that shows token usage from Claude Code, Codex, Grok Build, Pi and Antigravity. A short-lived Node collector reads local tool logs into SQLite; the widget shows a summary, and an on-demand dashboard lets you explore it. There are no npm dependencies or background services. Syncing several PCs is optional: over Tailscale, or through a small hub you host yourself.

## Requirements

Windows 10 or 11 with .NET Framework 4.8 and [Node.js 24 or newer](https://nodejs.org/). Node must be on PATH or in `%ProgramFiles%\nodejs\node.exe`.

## Install

Build the installer from this checkout:

```powershell
npm run build:installer
```

Run the setup from `dist/`. It installs for the current user in `%LOCALAPPDATA%\Programs\Agent Meter`, without administrator rights. Start with Windows and Open after install are checked by default. The executable is unsigned, so SmartScreen may show a warning; use **More info > Run anyway** only for a build you trust.

Running the same or a newer setup upgrades the application while keeping usage data and settings. `/quiet` installs with the defaults. Exit codes: `0` success, `1` failure, `2` cancelled, `3` Node missing or too old.

## Choose your setup

Pick one. You can move from one to the next later without losing data.

| Setup | What you get | What you need |
|---|---|---|
| **1. This PC only** | Usage and limits of the agents on this PC | Nothing beyond the install |
| **2. Several PCs over Tailscale** | One combined view on every PC; one PC is the hub | [Tailscale](https://tailscale.com/) on every PC, and the hub PC switched on when others sync |
| **3. Cloud hub** | One combined view on every PC, whether or not any PC is on | A server that runs the `Dockerfile` with HTTPS and a persistent `/data` volume |

### 1. This PC only

Install and run. Nothing leaves the PC and no `config.json` is needed. To rename or hide accounts, copy [`config.example.json`](config.example.json) to `%LOCALAPPDATA%\AIUsageMetrics\config.json`, delete the `sync` line and edit the rest (see [Settings](#settings)).

### 2. Several PCs over Tailscale

1. Install the app and Tailscale on every PC.
2. On the hub PC run **Agent Meter - Set up sync** from the Start Menu (or `collector/setup-device.ps1 -Name Desktop -Role hub`). It creates a random `sync-token` in the data folder, prints the hub URL, and prints a firewall command to run once in an administrator PowerShell; that rule lets in port 47821 from Tailscale addresses only.
3. Copy that `sync-token` file to each other PC privately (never through chat or email).
4. On each other PC: `setup-device.ps1 -Name Laptop -Role spoke -Hub http://<hub Tailscale IP>:47821 -TokenFile <path to sync-token>`.

Details: [desktop and laptop setup](docs/SETUP-DESKTOP.md), [sync specification](docs/SYNC.md).

### 3. Cloud hub

1. Deploy the `Dockerfile` on any host that gives the service HTTPS and a persistent volume at `/data`, with one replica. Railway works out of the box with `railway.json`; step-by-step: [cloud hub](docs/CLOUD-HUB.md).
2. Generate a token without printing it: `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" > sync-token`. Set its contents as the hub's `AIUM_SYNC_TOKEN` variable; the hub refuses to start with a weaker token.
3. On every PC: `setup-device.ps1 -Name <name> -Role spoke -Hub https://<your hub> -TokenFile <path to sync-token>`.

Spokes accept only `https://` hubs, or plain `http://` to a Tailscale or loopback IP.

## Settings

Optional. `%LOCALAPPDATA%\AIUsageMetrics\config.json`; [`config.example.json`](config.example.json) shows the shape.

| Key | What it does |
|---|---|
| `deviceName` | Name of this PC in the All/machine switch |
| `sync` | `{"role": "spoke", "hub": "<url>"}` or `{"role": "hub"}`; leave out for setup 1. `setup-device.ps1` writes it |
| `claudeAccounts` | Claude organization id -> account id, to split usage of several Claude accounts |
| `accountNames` | Account id -> display name |
| `accountAliases` | Account id -> account id, when two PCs tag the same account differently |
| `hiddenLimits` | Account ids whose Limits card is hidden |
| `codexPlanAccounts`, `codexCreditsAccount` | Split one Codex login used with several ChatGPT accounts (see [How tokens are counted](#how-tokens-are-counted)) |

## Security

- **Secrets:** the only secret is `sync-token` (256 bits), kept in the data folder and, for a cloud hub, in the host's variables. It is never in `config.json` or in this repository. To change it, generate a new one, update the hub, and run `setup-device.ps1` again on every PC.
- **Hub:** every request needs the token (compared in constant time); `GET /healthz` is the only open endpoint. A client that sends 20 wrong tokens within 10 minutes is refused until the window ends. A Tailscale hub listens only on its Tailscale address.
- **What a hub stores:** token counts, cost, model, tool and account ids, session ids, device names, plan-limit percentages. No prompts, file contents or credentials.
- **Local:** the app reads agent logs without changing them and never reads credential files. The dashboard listens on `127.0.0.1` only and needs a local access token.

## What you see

The tray number is today's tokens. Click it for **Today / 7 days / 30 days**, token counts, cache shares, sessions, model calls and top tools. The rolling ranges include today and the previous 6 or 29 local days. Open dashboard for hourly/daily charts, tool/model totals, biggest sessions and a calendar month picker. Refresh collects again; the dashboard stops after 30 minutes idle.

## How tokens are counted

Tokens = input + output + cache read + cache write. Input and output counts in the popup are not from cache; the bar shows cache read, cache write and input plus output as percentages. No money is displayed.

Claude accounts are separated using organization/account mappings in `config.json`. Display names come from `accountNames`; when two machines use different ids for the same account (organization on one, folder name on the other), `accountAliases` maps one id to the other, for example `{"claude-acme": "claude-work"}`. Both maps are shared between machines through sync, and each machine re-tags its own records on the next collect. Codex supports plain and compressed archived sessions and avoids counting reasoning twice. `~/.codex` (or `CODEX_HOME`) is the personal login; every `~/.codex-<name>` folder is another login with its own usage line and limits card (`~/.codex-work` shows as "Codex Work"). When one Codex login is switched between ChatGPT accounts, `codexPlanAccounts` in `config.json` assigns each usage event by the plan it reports, for example `"codexPlanAccounts": {"self_serve_business_prolite": "codex-work"}`. A company account reports credits and a personal one does not, so `"codexCreditsAccount": "codex-work"` also counts events of an unmapped plan that come with credits for that account (a new company account can first report plan "pro"). Changing either setting re-reads the Codex history once. Both settings only apply to the personal login: events in a `~/.codex-<name>` folder always count for that folder, so a second company account in `~/.codex-work-2` gets its own "Codex Work 2" line and card even though it reports the same plan. To hide a Limits card, list its account id in `hiddenLimits` in `config.json`, for example `"hiddenLimits": ["claude-global"]`; a hidden Claude account is not checked at all, and its usage still counts. Grok Build and Pi sessions are read from their local logs. Antigravity usage (desktop app and `agy` CLI) is read from the conversation logs in `~/.gemini/antigravity*/brain/<id>/.system_generated/logs/transcript.jsonl`, files only: nothing runs or contacts Antigravity, and its limits are not tracked. Repeated collection resumes from saved positions and updates existing records rather than duplicating them.

## Privacy

Usage history stays on this PC unless you set up sync. With sync enabled, usage numbers go only to your own hub (a PC on Tailscale or a server you run) and return to your other machines. Prompts and file contents are not synced. The app reads tool logs without changing them. Claude plan limits come from one request per Claude account to Anthropic, made by your installed Claude Code with its own sign-in, every 15 minutes while the widget runs. No message is sent and no tokens are used. The app never reads credential files. Codex limits come from Codex's own logs, without a network request.

Grok plan limits come from one request to xAI per check, made by your installed Grok in its agent mode with its own sign-in. No prompt is sent, no tokens are used and no session is created.

The data folder, `%LOCALAPPDATA%\AIUsageMetrics`, stores `usage.db` (and SQLite sidecars), `summary.json`, `limits.json`, `limits.local.json`, `config.json`, `sync-token`, `collector.lock`, `limits.lock`, `sync.lock`, `hub.lock`, `collector.log`, `limits.log` and `widget.log`. Logs rotate with one `.1` backup. `limits.json` keeps the last good values when a check fails. The dashboard binds only to `127.0.0.1` and requires its local access token. For development, `AIUM_DATA_DIR` can override the data folder; `AIUM_HOME` selects the tool-log home.

## Resource use

Measured on the installed 1.0.0 build (Windows 11, real logs: ~7,300 files, ~17 GB), 2026-11-01. "Private" is the
"Memory" column in Task Manager; the working set also counts shared Windows/.NET/Node pages.

| Component | Private memory | Working set (peak) | Time / CPU | Runs |
|---|---|---|---|---|
| Tray widget (always on) | 10.6–10.8 MB | 60 MB | ~0 % CPU (50 min) | permanently |
| Collector, normal run | ~25 MB | 70–107 MB | ~2 s, then exits | every 10 min |
| Collector, first full import | — | 213 MB | ~4.5 min, once | first start only |
| Dashboard server | 16.5 MB idle, 18.6 MB browsing | 69 MB | 1.6 s CPU for a full browse | only while open; exits after 30 min idle |

With only the widget running (the normal state), the app uses about 11 MB.

## Uninstall

Use Windows **Settings > Apps > Installed apps > Agent Meter > Uninstall**, or run `Uninstall.exe` in the install folder. Usage data is kept unless you check **Also delete my usage data**. Setup also accepts `/uninstall`, `/uninstall /quiet`, and `/uninstall /quiet /deletedata`. Quiet removal preserves data by default. Removal finishes in a temporary copy after the original uninstaller exits.

## Troubleshooting

- Claude didn't report limits: open Claude Code for that account, run /login, then /usage
- **Node missing:** install Node 24 or newer, then run setup again. The widget also accepts an explicit `nodePath` in the data folder's `config.json`.
- **Widget not starting or collecting:** inspect `%LOCALAPPDATA%\AIUsageMetrics\widget.log` for widget startup, collector PIDs, exits, retries and errors, and `collector.log` for collection details. `widget.log` rotates at 1 MB and keeps one previous file, `widget.log.1`. Confirm another copy is not already in the tray overflow. `appRoot` in `config.json` can override app discovery; remove an obsolete override after moving a development checkout.
- **Numbers look wrong:** refresh, check account mappings and run the status command from the install folder or checkout:

```powershell
node --disable-warning=ExperimentalWarning collector/collector.mjs status
```

Status reports collection warnings and unknown models. Tool logs and local calendar boundaries determine the counts.

## Development

Node 24, Windows PowerShell and the Windows .NET Framework C# compiler are sufficient. Builds compile C# 5 with warnings as errors and never launch the output.

```powershell
npm test
npm run check
npm run build:widget
npm run build:installer
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/render-widget-preview.ps1
node --disable-warning=ExperimentalWarning scripts/parity.mjs --ours "path-to-usage.db" --ref "path-to-cache.db" --by day --all --json
```

Tests use fixture databases and pure C# logic via `Add-Type`; they never launch a built executable or browser. The parity script opens both explicit databases read-only. Collector commands include `collect`, `summary`, `status`, `init` and `reprice`. The installer stages only runtime collector/dashboard files, the widget executable, package metadata, this README and third-party notices.

## Credits

Parts of `collector/` are ported from [AIUsage](https://github.com/juliantanx/aiusage) 1.5.19 (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
