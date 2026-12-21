import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { upsertRecord, withTransaction } from '../collector/lib/db.mjs';
import { startHub } from '../collector/lib/hub.mjs';
import { runSync } from '../collector/lib/sync.mjs';
import { machine, withDb, now, fakeRegistry, record } from './sync-helpers.mjs';


// On the laptop's first cloud upload (~400k records) every run ended with "Hub offline" although the hub answered
// every request: the last request's timeout was cut to the remaining budget and the client aborted it itself.
async function setup(t, records) {
  // Own cleanup: stop the hub (it holds its database open) before removing the folder, or Windows refuses the delete.
  const root = fs.mkdtempSync(path.join(process.cwd(), '.sync test ')), token = randomBytes(32).toString('base64url');
  let hub;
  t.after(async () => { try { await hub?.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  const hubMachine = machine(root, 'Hub', 'd-z-hub', token, 'hub');
  const spoke = machine(root, 'Laptop', 'd-a-laptop', token, 'spoke');
  withDb(spoke, db => withTransaction(db, () => { for (let i = 0; i < records; i++) upsertRecord(db, record('r' + i, 10)); }));
  hub = await startHub({ env: hubMachine.env, listen: '127.0.0.1', port: 0, now, execFile: fakeRegistry });
  fs.writeFileSync(path.join(spoke.data, 'config.json'),
    JSON.stringify({ deviceName: 'Laptop', sync: { role: 'spoke', hub: `http://127.0.0.1:${hub.port}` } }));
  return spoke;
}

test('a dropped request after progress in the same run reads as catching up, not hub offline', async t => {
  const spoke = await setup(t, 12000);
  let calls = 0;
  const flaky = async (...args) => { if (++calls === 2) throw new TypeError('socket hang up'); return fetch(...args); };
  const first = await runSync({ env: spoke.env, home: spoke.home, now, execFile: fakeRegistry, fetch: flaky });
  assert.equal(first.message, 'Catching up');
  assert.equal(first.ok, false);
  assert.ok(first.pendingPush > 0 && first.pendingPush < 12000);
  // The same error with no earlier success in the run is still a real outage.
  const down = await runSync({ env: spoke.env, home: spoke.home, now, execFile: fakeRegistry,
    fetch: async () => { throw new TypeError('connect ECONNREFUSED'); } });
  assert.equal(down.message, 'Hub offline');
  const done = await runSync({ env: spoke.env, home: spoke.home, now, execFile: fakeRegistry });
  assert.equal(done.message, 'Synced'); assert.equal(done.pendingPush, 0);
});

test('running out of the time budget with work left reads as catching up and the next run finishes', async t => {
  const spoke = await setup(t, 12000);
  const partial = await runSync({ env: spoke.env, home: spoke.home, now, execFile: fakeRegistry, budgetMs: 1 });
  assert.equal(partial.message, 'Catching up');
  assert.ok(partial.pendingPush > 0, 'work is left after the budget ran out');
  const done = await runSync({ env: spoke.env, home: spoke.home, now, execFile: fakeRegistry });
  assert.equal(done.message, 'Synced'); assert.equal(done.pendingPush, 0);
});
