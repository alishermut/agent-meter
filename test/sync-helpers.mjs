import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';

export const now = Date.parse('2026-11-09T10:00:00Z');
export const fakeRegistry = () => 'MachineGuid    REG_SZ    01234567-89ab-cdef-0123-456789abcdef';
export function workspace(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.sync test '));
  t?.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
export function machine(root, name, id, token = randomBytes(32).toString('base64url'), role = 'hub') {
  const data = path.join(root, name + ' Data'), home = path.join(root, name + ' User Home');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  const env = { AIUM_DATA_DIR: data, AIUM_HOME: home, USERPROFILE: home, HOME: home,
    USERNAME: 'fixture', PATH: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: '' };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ deviceName: name, sync: { role } }));
  fs.writeFileSync(path.join(data, 'sync-token'), token);
  const db = openDb(path.join(data, 'usage.db'));
  ensureLocalDevice(db, { id, name, now }); db.close();
  return { data, home, env, id };
}
export function v2Fixture(file) {
  const db = new DatabaseSync(file);
  db.exec(fs.readFileSync(new URL('./fixtures/sync/v2.sql', import.meta.url), 'utf8'));
  db.close();
}
export const record = (id = 'r1', input = 10) => ({ id, ts_ms: now, tool: 'claude', account: 'claude-code', model: 'model', session_id: id, input });
export function withDb(machine, fn) {
  const db = openDb(path.join(machine.data, 'usage.db'));
  try { return fn(db); } finally { db.close(); }
}
