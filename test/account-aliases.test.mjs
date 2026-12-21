import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalAccount } from '../collector/lib/config.mjs';
import { upsertRecord, withTransaction, byTool } from '../collector/lib/db.mjs';
import { startHub } from '../collector/lib/hub.mjs';
import { runSync, remapAliases, combineLimits, localChanges } from '../collector/lib/sync.mjs';
import { machine, withDb, now, fakeRegistry, record } from './sync-helpers.mjs';

// The laptop tags Globex and Acme by organization (claude-globex, claude-acme); the desktop has no
// organization lines and tags them by folder (claude-global, claude-work). Aliases make them one account.
const aliases = { 'claude-globex': 'claude-global', 'claude-acme': 'claude-work' };
const names = { 'claude-code': 'Claude Personal', 'claude-global': 'Claude Global', 'claude-work': 'Claude Work' };

test('canonicalAccount follows alias chains, leaves unknown ids alone and stops on cycles', () => {
  const config = { accountAliases: { a: 'b', b: 'c', x: 'y', y: 'x' } };
  assert.equal(canonicalAccount(config, 'a'), 'c');
  assert.equal(canonicalAccount(config, 'claude-code'), 'claude-code');
  assert.ok(['x', 'y'].includes(canonicalAccount(config, 'x')));
  assert.equal(canonicalAccount({}, 'claude-acme'), 'claude-acme');
});

test('combineLimits merges an aliased id from another machine and names it from the shared names', () => {
  const config = { accountAliases: aliases, accountNames: names };
  const local = { version: 1, checkedAtMs: 0, accounts: [{ id: 'claude-work', name: 'Claude Work', source: 'claude', status: 'ok',
    lastGoodAtMs: 1000, windows: [{ id: 'weekly', usedPercent: 9 }] }] };
  const remote = { 'd-desk': { version: 1, accounts: [{ id: 'claude-acme', name: 'Claude (Acme)', source: 'claude', status: 'ok',
    lastGoodAtMs: 5000, windows: [{ id: 'weekly', usedPercent: 12 }] }] } };
  const devices = [{ id: 'd-lap', name: 'Laptop', local: true }, { id: 'd-desk', name: 'Desktop', skewMs: 0 }];
  const combined = combineLimits(local, remote, devices, config);
  assert.equal(combined.accounts.length, 1);
  assert.equal(combined.accounts[0].id, 'claude-work');
  assert.equal(combined.accounts[0].name, 'Claude Work');
  assert.equal(combined.accounts[0].windows[0].usedPercent, 12, 'the fresher value wins');
});

test('two machines with different ids for the same accounts end up with one account each, counted once', async t => {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.sync test ')), token = randomBytes(32).toString('base64url');
  let hub;
  t.after(async () => { try { await hub?.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  const hubMachine = machine(root, 'Hub', 'd-z-hub', token, 'hub');
  const laptop = machine(root, 'Laptop', 'd-a-laptop', token, 'spoke');
  const desktop = machine(root, 'Desktop', 'd-b-desktop', token, 'spoke');
  const add = (m, prefix, account, count) => withDb(m, db => withTransaction(db, () => {
    for (let i = 0; i < count; i++) upsertRecord(db, { ...record(`${prefix}${i}`, 100), account, session_id: `${prefix}s${i % 3}` });
  }));
  add(laptop, 'lap-acme-', 'claude-acme', 30); add(laptop, 'lap-globex-', 'claude-globex', 20);
  add(desktop, 'desk-work-', 'claude-work', 10); add(desktop, 'desk-global-', 'claude-global', 5);
  hub = await startHub({ env: hubMachine.env, listen: '127.0.0.1', port: 0, now, execFile: fakeRegistry });
  const configure = (m, extra = {}) => fs.writeFileSync(path.join(m.data, 'config.json'), JSON.stringify({ deviceName: path.basename(m.data),
    sync: { role: 'spoke', hub: `http://127.0.0.1:${hub.port}` }, ...extra }));
  configure(laptop, { accountAliases: aliases, accountNames: names });
  configure(desktop);
  const sync = m => runSync({ env: m.env, home: m.home, now, execFile: fakeRegistry });

  // The laptop re-tags its own records (as collect does) and every rewrite becomes a change to push.
  const before = withDb(laptop, db => localChanges(db, 0, 5000).length);
  assert.equal(withDb(laptop, db => remapAliases(db, { accountAliases: aliases })), 50);
  assert.equal(withDb(laptop, db => localChanges(db, 0, 5000).length), before, 'rewrites replace, they do not add records');
  for (const m of [laptop, desktop, laptop, desktop]) assert.equal((await sync(m)).message, 'Synced');

  for (const m of [laptop, desktop]) {
    const rows = withDb(m, db => byTool(db, '2000-01-01', '2100-01-01'));
    const accounts = Object.fromEntries(rows.map(r => [r.account, r]));
    assert.deepEqual(Object.keys(accounts).sort(), ['claude-global', 'claude-work'], `only canonical ids on ${path.basename(m.data)}`);
    assert.equal(accounts['claude-work'].records, 40); assert.equal(accounts['claude-work'].tokens, 40 * 100);
    assert.equal(accounts['claude-global'].records, 25); assert.equal(accounts['claude-global'].tokens, 25 * 100);
  }
  // The aliases and names reached the other machine through the hub.
  const desktopConfig = JSON.parse(fs.readFileSync(path.join(desktop.data, 'config.json'), 'utf8'));
  assert.deepEqual(desktopConfig.accountAliases, aliases);
  assert.equal(desktopConfig.accountNames['claude-work'], 'Claude Work');
  // Running the remap again changes nothing.
  assert.equal(withDb(laptop, db => remapAliases(db, { accountAliases: aliases })), 0);
});
