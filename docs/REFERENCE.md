# Reference: AIUsage (@juliantanx/aiusage 1.5.19, MIT)

Source: https://github.com/juliantanx/aiusage.

## What it does
- `parse`: reads tool logs incrementally (offset per file in `~/.aiusage/watermark.json`) into SQLite
  (`~/.aiusage/cache.db`, table `records`, one row per model call, `INSERT OR REPLACE` by id).
- `serve`: SvelteKit dashboard + JSON API (`/api/summary?range=day|week|month`), re-parses every 5 min.
- Prices: `model_prices` table seeded from curated prices, plus a litellm sync.

## Log sources and the accounting rules we had to fix
| Tool | Where | Rule |
|---|---|---|
| Claude Code | `~/.claude/projects`, `~/.claude-*/projects` | Account = `credential_org` attachment `organizationUuid`; map in config `claudeAccounts`. Sub-agent lines carry the parent `sessionId`. ~100% of cache writes are 1-hour (`cache_creation.ephemeral_1h_input_tokens`), billed at 2x input. |
| Codex | `~/.codex/sessions` `token_count` events | `input_tokens` includes cached input; `output_tokens` includes reasoning: subtract / don't bill twice. |
| Grok Build | session `updates.jsonl`, `turn_completed` | Use reported usage and `costUsdTicks / 1e10`. |
| Pi | Pi session logs | As parsed by AIUsage. |

## Official prices used (USD per 1M tokens, 2026-10-31)
| Model | Input | Cache write 5m / 1h | Cache read | Output |
|---|---|---|---|---|
| Opus 5.5 | 4 | 5 / 8 | 0.20 | 20 |
| Sonnet 5.5 | 2 | 2.5 / 4 | 0.10 | 10 |
| gpt-6.1-sol | 2 | – | 0.10 | 10 |
| gpt-6-astra | 10 | – | 1 | 50 |
| gpt-5.6-sol | 4 | – | 0.40 | 20 |

## Checked numbers (Oct 2–31, patched AIUsage vs T3 Code)
Claude 241 sessions / 36.85 B tokens; Grok 741 M; Pi 271 M; Codex 1.77 B (T3 double-counts cached input).

## Resource baseline to beat
Electron app ~600 MB working set (server alone ~130 MB), DB 472 MB.
