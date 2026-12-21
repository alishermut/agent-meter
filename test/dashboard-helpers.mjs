import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { openDb, upsertRecord } from '../collector/lib/db.mjs';
import { startDashboard } from '../dashboard/server.mjs';
import { root } from './helpers.mjs';

export const now = Date.parse('2026-11-05T12:00:00+05:00');
export const from = '2026-11-01', to = '2026-11-06';
export function fixture(t) {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'Etc/GMT-5';
  const dir = fs.mkdtempSync(path.join(root, '.dashboard-test-')), home = path.join(dir, 'home'), data = path.join(dir, 'data');
  fs.mkdirSync(home); fs.mkdirSync(data);
  const env = { ...process.env, AIUM_DATA_DIR: data, AIUM_HOME: home, HOME: home, USERPROFILE: home,
    TEMP: dir, TMP: dir, TZ: 'Etc/GMT-5', AIUM_IDLE_MS: '60000',
    CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: '' };
  const config = { accountNames: { 'claude-code': 'Main fixture' }, weekStart: 1 };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(config));
  const records = [
    { id: 'a', ts_ms: Date.parse('2026-11-01T18:59:59Z'), tool: 'claude', account: 'claude-code', model: 'm1', session_id: 'shared',
      input: 10, output: 2, cache_read: 3, cache_write_5m: 4, cache_write_1h: 5, thinking: 9, cost_usd: 1 },
    { id: 'b', ts_ms: Date.parse('2026-11-01T19:00:00Z'), tool: 'claude', account: 'claude-code', model: 'm2', session_id: 'shared',
      input: 20, output: 4, cache_read: 6, cache_write_5m: 2, thinking: 5, cost_usd: 2 },
    { id: 'c', ts_ms: Date.parse('2026-11-02T20:00:00Z'), tool: 'codex', model: 'm1', session_id: 'shared',
      input: 30, output: 6, cache_read: 9, cache_write_5m: 3, thinking: 7, cost_usd: 3 },
    { id: 'd', ts_ms: Date.parse('2026-11-04T08:00:00Z'), tool: 'claude', account: 'claude-alt', model: 'm1', session_id: 'other',
      input: 40, output: 8, cache_read: 12, cache_write_5m: 4, cost_usd: 4 },
    { id: 'e', ts_ms: Date.parse('2026-11-02T07:00:00Z'), tool: 'pi', model: 'auto', session_id: 'pi', input: 5, output: 1, cost_source: 'unknown' },
    { id: 'prior', ts_ms: Date.parse('2026-10-31T07:00:00Z'), tool: 'codex', model: 'm1', session_id: 'prior', input: 1, cost_usd: 0.5 }
  ];
  const file = path.join(data, 'usage.db'), db = openDb(file);
  try { for (const record of records) upsertRecord(db, record); } finally { db.close(); }
  let app;
  const children = [];
  t.after(async () => {
    if (app && !app.reused) await app.close();
    for (const item of children) {
      if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGTERM');
      await item.closed;
    }
    if (previousTZ === undefined) delete process.env.TZ; else process.env.TZ = previousTZ;
    if (path.dirname(dir) !== path.resolve(root)) throw new Error('Unsafe test cleanup');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, home, data, env, config, file, records, children, async start() { app = await startDashboard({ env, now }); return app; } };
}
const configuredWaitMs = Number(process.env.AIUM_TEST_WAIT_MS);
const defaultWaitMs = Number.isFinite(configuredWaitMs) && configuredWaitMs > 0 ? configuredWaitMs : 30000;
export async function waitFor(check, timeout = defaultWaitMs) {
  const start = Date.now();
  while (Date.now() - start < timeout) { const value = await check(); if (value) return value; await pause(25); }
  throw new Error('Timed out waiting for fixture process');
}
export function serverChild(t, f) {
  const outFile = path.join(f.dir, `stdout-${Math.random()}.txt`), errFile = outFile + '.err';
  const out = fs.openSync(outFile, 'w'), err = fs.openSync(errFile, 'w');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'dashboard', 'server.mjs')],
    { cwd: root, env: f.env, stdio: ['ignore', out, err], windowsHide: true });
  fs.closeSync(out); fs.closeSync(err);
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code)); });
  f.children.push({ child, closed });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await closed; });
  return { child, closed, outFile, errFile };
}
export async function authenticate(app) {
  const response = await fetch(app.url, { redirect: 'manual' });
  if (response.status !== 302) throw new Error('Fixture authentication did not redirect');
  return response.headers.get('set-cookie').split(';')[0];
}
