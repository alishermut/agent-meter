import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { startHub } from '../collector/lib/hub.mjs';
import { runSync, readJson, localChanges } from '../collector/lib/sync.mjs';
import { runCommand } from '../collector/lib/cli.mjs';
import { upsertRecord, totals } from '../collector/lib/db.mjs';
import { runLimits } from '../collector/lib/limits.mjs';
import { workspace, machine, record, withDb, now, fakeRegistry } from './sync-helpers.mjs';

const quiet = { write() {} };
function request(id = 'd-spoke') {
  return { protocol: 1, device: { id, name: 'Spoke' }, nowMs: now, push: { after: 0, upTo: 0, changes: [] },
    pull: { cursors: {}, limit: 5000 }, limits: { version: 1, checkedAtMs: now, accounts: [] }, accounts: {} };
}
test('hub enforces auth, foreign-device ownership, JSON, protocol and the 16 MB body limit before writes', async t => {
  const root = workspace(t), token = randomBytes(32).toString('base64url'), f = machine(root, 'Hub', 'd-hub', token);
  const hub = await startHub({ env: f.env, listen: '127.0.0.1', port: 0, now, execFile: fakeRegistry });
  try {
    const url = `http://127.0.0.1:${hub.port}/v1/sync`;
    const post = (body, auth = token, contentType = 'application/json') => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const state = () => withDb(f, db => ({ records: db.prepare('SELECT * FROM records').all(), devices: db.prepare('SELECT * FROM devices').all(), cursors: db.prepare('SELECT * FROM sync_cursors').all() }));
    const before = state();
    assert.equal((await post(request(), randomBytes(32).toString('base64url'))).status, 401);
    const foreign = request(); foreign.push.changes = [{ op: 'delete', id: 'foreign', device: 'd-other', rev: 1 }]; foreign.push.upTo = 1;
    assert.equal((await post(foreign)).status, 403);
    assert.equal((await post({ ...request(), protocol: 2 })).status, 400);
    assert.equal((await post('{')).status, 400);
    assert.equal((await post(request(), token, 'text/plain')).status, 415);
    assert.equal((await post(' '.repeat(16 * 1024 * 1024 + 1))).status, 413);
    const invalid = request(); invalid.push = { after: 0, upTo: 10, changes: [] };
    assert.equal((await post(invalid)).status, 400);
    assert.deepEqual(state(), before);
    assert.equal((await post(request())).status, 200);
  } finally { await hub.close(); }
});
test('hub rejects LAN/wildcard listeners and implicit loopback configuration', async t => {
  const root = workspace(t), f = machine(root, 'Hub', 'd-hub');
  for (const listen of ['0.0.0.0', '::', '192.168.1.1', '8.8.8.8'])
    await assert.rejects(startHub({ env: f.env, listen, port: 0, execFile: fakeRegistry }), /Tailscale/);
  fs.writeFileSync(path.join(f.data, 'config.json'), JSON.stringify({ sync: { role: 'hub', listen: '127.0.0.1' } }));
  await assert.rejects(startHub({ env: f.env, port: 0, execFile: fakeRegistry }), /Tailscale/);
});
test('resendFrom applies nothing until the spoke rewinds, and stale batches never lower an acknowledgement', async t => {
  const root = workspace(t), token = randomBytes(32).toString('base64url');
  const hubMachine = machine(root, 'Hub', 'd-hub', token), spoke = machine(root, 'Spoke', 'd-spoke', token, 'spoke');
  withDb(spoke, db => { upsertRecord(db, record('first')); upsertRecord(db, record('second')); });
  const batch = withDb(spoke, db => localChanges(db));
  const hub = await startHub({ env: hubMachine.env, listen: '127.0.0.1', port: 0, now, execFile: fakeRegistry });
  try {
    const url = `http://127.0.0.1:${hub.port}/v1/sync`;
    const post = async body => (await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const gap = request(); gap.push = { after: 1, upTo: 2, changes: [batch[1]] };
    const rewind = await post(gap); assert.equal(rewind.resendFrom, 0);
    withDb(hubMachine, db => assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 0));
    const all = request(); all.push = { after: 0, upTo: 2, changes: batch };
    assert.equal((await post(all)).pushAck, 2); assert.equal((await post(all)).pushAck, 2);
    const older = request(); older.push = { after: 0, upTo: 1, changes: [batch[0]] };
    assert.equal((await post(older)).pushAck, 2);
    withDb(hubMachine, db => assert.equal(totals(db, '2026-01-01', '2027-01-01').tokens, 20));
  } finally { await hub.close(); }
});
test('spoke follows multiple push/pull pages and preserves account mappings on both peers', async t => {
  const root = workspace(t), token = randomBytes(32).toString('base64url');
  const h = machine(root, 'Hub', 'd-hub', token), s = machine(root, 'Spoke', 'd-spoke', token, 'spoke');
  withDb(h, db => upsertRecord(db, { ...record('hub'), account: 'claude-org-12345678' }));
  withDb(s, db => { for (let i = 0; i < 5002; i++) upsertRecord(db, record(`spoke-${i}`, 1)); });
  const hub = await startHub({ env: h.env, listen: '127.0.0.1', port: 0, now, execFile: fakeRegistry });
  try {
    const config = readJson(path.join(s.data, 'config.json'));
    config.sync.hub = `http://127.0.0.1:${hub.port}`; config.claudeAccounts = { '12345678-org': 'known' };
    fs.writeFileSync(path.join(s.data, 'config.json'), JSON.stringify(config));
    const result = await runSync({ env: s.env, home: s.home, now, execFile: fakeRegistry });
    assert.equal(result.ok, true); assert.equal(result.pushed, 5002); assert.equal(result.pulled, 1); assert.equal(result.pendingPush, 0);
    for (const m of [h, s]) withDb(m, db => {
      assert.equal(totals(db, '2026-01-01', '2027-01-01').tokens, 5012);
      assert.equal(db.prepare("SELECT account FROM records WHERE id='hub'").get().account, 'known');
    });
  } finally { await hub.close(); }
});
test('device setup handles paths with spaces and hub command owns and releases its lock on stdin close', async t => {
  const root = workspace(t), f = machine(root, 'Hub', 'd-hub'), output = new PassThrough();
  const args = { env: f.env, home: f.home, now, execFile: fakeRegistry, stdout: quiet, stderr: quiet };
  assert.equal(runCommand(['device', 'setup', '--name', 'Desktop Work', '--role', 'hub', '--port', '47822'], args), 0);
  const tokenFile = path.join(root, 'test token'); fs.writeFileSync(tokenFile, randomBytes(32).toString('base64url'));
  const spoke = machine(root, 'Spoke', 'd-spoke', undefined, 'spoke');
  assert.equal(runCommand(['device', 'setup', '--name', 'Laptop Work', '--role', 'spoke', '--hub', 'http://100.64.0.1:47822', '--token-file', tokenFile], { ...args, env: spoke.env, home: spoke.home }), 0);
  assert.equal(readJson(path.join(spoke.data, 'config.json')).deviceName, 'Laptop Work');
  const stdin = new PassThrough(), running = runCommand(['hub'], { ...args, stdout: output, stdin, listen: '127.0.0.1', port: 0 });
  await once(output, 'data');
  assert.ok(fs.existsSync(path.join(f.data, 'hub.lock')));
  stdin.end(); assert.equal(await running, 0);
  assert.equal(fs.existsSync(path.join(f.data, 'hub.lock')), false);
});
test('limits fallback migrates once to local results and a remote ok value beats local signed-out', async t => {
  const root = workspace(t), f = machine(root, 'Laptop', 'd-local');
  fs.mkdirSync(path.join(f.home, '.claude', 'projects'), { recursive: true });
  const previous = { version: 1, accounts: [{ id: 'claude-code', source: 'claude', lastGoodAtMs: 15, plan: 'Pro', windows: [{ usedPercent: 17 }] }] };
  fs.writeFileSync(path.join(f.data, 'limits.json'), JSON.stringify(previous));
  withDb(f, db => {
    db.prepare('INSERT INTO devices(id,name,local,skew_ms) VALUES(?,?,0,0)').run('d-remote', 'Desktop');
    db.prepare('INSERT INTO device_limits(device,json,received_ms,skew_ms) VALUES(?,?,?,0)').run('d-remote', JSON.stringify({ version: 1, accounts: [{ ...previous.accounts[0], status: 'ok', lastGoodAtMs: 25 }] }), now);
  });
  const run = () => runLimits({ env: f.env, home: f.home, now, quiet: true, appendLog() {}, stdout: quiet, stderr: quiet,
    check: async () => ({ status: 'signed-out', message: 'Signed out' }) });
  assert.equal(await run(), 0);
  const local = readJson(path.join(f.data, 'limits.local.json')), combined = readJson(path.join(f.data, 'limits.json'));
  assert.equal(local.accounts[0].status, 'signed-out'); assert.equal(local.accounts[0].lastGoodAtMs, 15);
  assert.equal(combined.accounts[0].status, 'ok'); assert.equal(combined.accounts[0].device, 'Desktop');
  assert.equal(await run(), 0); assert.equal(readJson(path.join(f.data, 'limits.local.json')).accounts[0].lastGoodAtMs, 15);
});
