# Sync Desktop and Laptop (1.3.0)

## Desktop (hub)

1. Install Node 24 and Tailscale. Sign in to Tailscale using the same tailnet as the laptop.
2. Run `AIUsageMetrics-Setup-1.3.0.exe` and open the widget.
3. Open **Agent Meter - Set up sync** from the Start Menu. Enter **Desktop** and role **hub**.
4. Run the printed firewall command once in an administrator PowerShell. Setup prints it without running it or elevating.
5. Keep the printed hub URL. The shared token is in `%LOCALAPPDATA%\AIUsageMetrics\sync-token`. Transfer that file privately to the laptop, for example with Taildrop. Never paste it into chat or email.

The widget runs the hub while it is open and restarts it if it exits. Keep Tailscale connected and the desktop awake for laptop syncs.

## Laptop (spoke)

1. Install 1.3.0 over 1.2.0. History is kept and becomes this machine's **Laptop** history after naming it.
2. Open **Agent Meter - Set up sync**. Enter **Laptop**, role **spoke**, the desktop's hub URL, and the path to the privately copied token file.
3. Refresh the widget or run collection. The first sync can take several runs for a large history. Offline changes wait in the database.
4. In PowerShell in the install folder, check:

```powershell
node .\collector\collector.mjs status
```

Choose **All** or a machine in Usage and the dashboard. Limits use the freshest account result; they are never summed.

## By hand (we cannot do these)

- Install Node 24 and Tailscale on both machines, then sign in to Tailscale.
- Run the Windows firewall rule as administrator on the desktop.
- Sign in to agents on the desktop: Claude Code in `~/.claude`, and with `CLAUDE_CONFIG_DIR` pointing to `~/.claude-company` or `~/.claude-work` if those accounts are used there. Also run `codex login` and sign in to Grok and Pi as needed. Use each agent's own sign-in flow.

## Space in the user name

Collector, setup, widget and shortcut paths support spaces, including `C:\Users\User Home`. Paths are passed as individual arguments or quoted with the Windows quoting helper. You do not need to rename your Windows user. For manual commands, quote paths containing spaces:

```powershell
& "C:\Program Files\nodejs\node.exe" "C:\path with spaces\collector\collector.mjs" status
```

## Troubleshooting

- **Hub offline:** keep the desktop widget open, check Tailscale on both PCs, the hub URL and the printed firewall rule. No usage is lost while offline.
- **Wrong token:** privately copy the desktop's current `sync-token` again and rerun spoke setup with that file.
- **Hub refused:** check that each machine has its own data folder and device identity. Do not copy `usage.db` or `config.json` between machines to pair them.
- **Clock warning:** enable automatic Windows time on the affected PC. Revisions protect record sync even when the clock is wrong.
- **Re-pair:** rerun Set up sync with the current URL and token file. Keep the existing data folder to preserve its device identity and history.
- **Check state:** `collector status` shows device name, role and last sync result. For a manual sync, run `node .\collector\collector.mjs sync`. Check `widget.log` for hub start/exit/PID information. No token is printed there.
