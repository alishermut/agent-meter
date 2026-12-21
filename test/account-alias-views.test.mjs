import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, rebuildAggregates } from '../collector/lib/db.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { queryApi } from '../dashboard/api.mjs';

// A machine still on an older version keeps tagging Acme as claude-acme while the laptop uses claude-work.
// The views must show one line per account regardless, and count a session once even if it has both ids.
const config = {
  accountAliases: { 'claude-acme': 'claude-work', 'claude-globex': 'claude-global' },
  accountNames: { 'claude-work': 'Claude Work', 'claude-global': 'Claude Global', 'claude-code': 'Claude Personal' }
};
const now = new Date(2026, 10, 11, 12).getTime();
const day = '2026-11-11';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aium alias views '));
  const db = openDb(path.join(dir, 'usage.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const insert = db.prepare(`INSERT INTO records(id,ts_ms,day,tool,account,model,session_id,input,device,rev)
    VALUES(?,?,?,'claude',?,'m',?,?,?,?)`);
  let rev = 0;
  const add = (device, account, session, input, count = 1) => {
    for (let i = 0; i < count; i++) insert.run(`${device}-${account}-${session}-${i}`, now, day, account, session, input, device, ++rev);
  };
  add('d-laptop', 'claude-work', 'lap-1', 100, 3);
  add('d-desk', 'claude-work', 'desk-1', 10, 2);
  add('d-desk', 'claude-acme', 'desk-1', 10, 1);   // same session, new id after the shared map arrived
  add('d-desk', 'claude-acme', 'desk-2', 10, 1);
  add('d-laptop', 'claude-global', 'lap-g', 5, 2);
  add('d-desk', 'claude-globex', 'desk-g', 5, 1);
  add('d-laptop', 'claude-code', 'lap-p', 1, 4);
  db.prepare("INSERT INTO devices(id,name,local,first_seen_ms,last_seen_ms) VALUES('d-laptop','Laptop',1,0,0),('d-desk','Desktop',0,0,0)").run();
  rebuildAggregates(db);
  return db;
}
const params = query => new URLSearchParams(query);

test('widget summary shows one line per account with merged tokens and distinct sessions', t => {
  const db = fixture(t);
  const today = buildSummary(db, { now, config }).ranges.today;
  const tools = Object.fromEntries(today.tools.map(row => [row.id, row]));
  assert.deepEqual(Object.keys(tools).sort(), ['claude-code', 'claude-global', 'claude-work']);
  assert.equal(tools['claude-work'].name, 'Claude Work');
  assert.equal(tools['claude-work'].tokens, 3 * 100 + 4 * 10);
  assert.equal(tools['claude-work'].sessions, 3, 'lap-1, desk-1 (both ids) and desk-2');
  assert.equal(tools['claude-global'].tokens, 2 * 5 + 5);
  assert.equal(today.sessions, 6, 'total distinct sessions, desk-1 once');
  const desktop = buildSummary(db, { now, config }).byDevice['d-desk'].today.tools;
  assert.deepEqual(desktop.map(row => row.id).sort(), ['claude-global', 'claude-work']);
});

test('dashboard endpoints group, filter and list sessions by the canonical account', t => {
  const db = fixture(t);
  const api = (route, query) => queryApi(db, route, params(query), { now, config });
  const window = `from=${day}&to=2026-11-12`;
  const accounts = api('/api/accounts', window);
  assert.deepEqual(accounts.map(row => row.id).sort(), ['claude-code', 'claude-global', 'claude-work']);
  const work = accounts.find(row => row.id === 'claude-work');
  assert.equal(work.tokens, 340); assert.equal(work.sessions, 3);
  assert.equal(work.byDevice['d-desk'].tokens, 40); assert.equal(work.byDevice['d-laptop'].tokens, 300);
  assert.deepEqual(api('/api/breakdown', `${window}&by=account`).map(row => row.id).sort(), ['claude-code', 'claude-global', 'claude-work']);
  assert.deepEqual(api('/api/filters', '').accounts.map(row => row.id).sort(), ['claude-code', 'claude-global', 'claude-work']);
  const daily = api('/api/daily', `${window}&account=claude-work`);
  assert.equal(daily[0].tokens, 340, 'filtering by the canonical id includes its aliases'); assert.equal(daily[0].sessions, 3);
  const sessions = api('/api/sessions', `${window}&account=claude-work`);
  assert.equal(sessions.total, 3);
  assert.deepEqual(sessions.sessions.map(row => [row.sessionId, row.account, row.tokens]).sort(),
    [['desk-1', 'claude-work', 30], ['desk-2', 'claude-work', 10], ['lap-1', 'claude-work', 300]]);
  const summary = api('/api/summary', 'range=today');
  assert.equal(summary.sessions, 6);
  assert.equal(api('/api/months', '')[0].sessions, 6);
});

test('without aliases the views keep every id apart, as before', t => {
  const db = fixture(t);
  const tools = buildSummary(db, { now, config: { accountNames: config.accountNames } }).ranges.today.tools.map(row => row.id).sort();
  assert.deepEqual(tools, ['claude-acme', 'claude-code', 'claude-global', 'claude-globex', 'claude-work']);
});
