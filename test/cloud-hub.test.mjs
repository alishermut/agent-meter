import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { startHub, parseHubUrl, createFailureLimiter } from '../collector/lib/hub.mjs';
import { runSync, readJson } from '../collector/lib/sync.mjs';
import { runCommand } from '../collector/lib/cli.mjs';
import { upsertRecord, totals } from '../collector/lib/db.mjs';
import { workspace, machine, record, withDb, now, fakeRegistry } from './sync-helpers.mjs';

const quiet = { write() {} };
const strong = () => randomBytes(32).toString('base64url');
const cloudEnv = (m, token, extra = {}) => ({ ...m.env, AIUM_HUB_MODE: 'cloud', AIUM_SYNC_TOKEN: token, AIUM_HUB_LISTEN: '127.0.0.1', PORT: '0', ...extra });
function request(id = 'd-spoke') {
  return { protocol: 1, device: { id, name: 'Spoke' }, nowMs: now, push: { after: 0, upTo: 0, changes: [] },
    pull: { cursors: {}, limit: 5000 }, limits: { version: 1, checkedAtMs: now, accounts: [] }, accounts: {} };
}

test('hub URLs: https to any host; plain http only to Tailscale or loopback IPs; nothing else', () => {
  assert.equal(parseHubUrl('https://aium-hub.up.railway.app').origin, 'https://aium-hub.up.railway.app');
  assert.equal(parseHubUrl('https://aium-hub.up.railway.app/').origin, 'https://aium-hub.up.railway.app');
  assert.equal(parseHubUrl('http://100.64.10.20:47821').origin, 'http://100.64.10.20:47821');
  assert.equal(parseHubUrl('http://127.0.0.1:1').hostname, '127.0.0.1');
  for (const bad of ['http://aium-hub.up.railway.app', 'http://192.168.1.5:47821', 'ftp://100.64.10.20',
    'https://user:pw@hub.example', 'https://hub.example/v1', 'https://hub.example/?x=1', 'https://hub.example/#a', 'not a url'])
    assert.throws(() => parseHubUrl(bad), /hub/i, bad);
});

test('cloud hub needs a full-strength token from the environment and an IP listen address', async t => {
  const root = workspace(t), m = machine(root, 'Cloud', 'd-cloud');
  fs.rmSync(path.join(m.data, 'sync-token'));
  for (const token of ['', 'short', 'x'.repeat(42), 'x'.repeat(44), '!'.repeat(43)])
    await assert.rejects(startHub({ env: cloudEnv(m, token), execFile: fakeRegistry }), /AIUM_SYNC_TOKEN/);
  await assert.rejects(startHub({ env: cloudEnv(m, strong(), { AIUM_HUB_LISTEN: 'localhost' }), execFile: fakeRegistry }), /IP address/);
  await assert.rejects(startHub({ env: cloudEnv(m, strong(), { PORT: 'abc' }), execFile: fakeRegistry }), /port/);
});

test('cloud hub: health probe without auth, token-only auth, per-client throttle, named Cloud hub', async t => {
  const root = workspace(t), token = strong(), m = machine(root, 'Cloud', 'd-cloud');
  // The synced config must not carry a desktop name onto the cloud device.
  fs.writeFileSync(path.join(m.data, 'config.json'), JSON.stringify({}));
  const hub = await startHub({ env: cloudEnv(m, token), now, execFile: fakeRegistry });
  try {
    assert.equal(hub.cloud, true);
    const base = `http://127.0.0.1:${hub.port}`;
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200); assert.deepEqual(await health.json(), { ok: true });
    const post = (auth, ip) => fetch(`${base}/v1/sync`, { method: 'POST', body: JSON.stringify(request()),
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json', ...(ip ? { 'x-real-ip': ip } : {}) } });
    assert.equal((await post(token)).status, 200);
    for (let i = 0; i < 20; i++) assert.equal((await post(strong(), '203.0.113.9')).status, 401);
    assert.equal((await post(token, '203.0.113.9')).status, 429, 'a client over the failure budget is refused');
    assert.equal((await post(token, '198.51.100.7')).status, 200, 'other clients are unaffected');
    assert.equal((await fetch(`${base}/v1/sync`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
    withDb(m, db => assert.equal(db.prepare('SELECT name FROM devices WHERE local=1').get().name, 'Cloud hub'));
  } finally { await hub.close(); }
});

test('desktop hub mode is unchanged: AIUM_SYNC_TOKEN alone does not open a wildcard listener', async t => {
  const root = workspace(t), m = machine(root, 'Hub', 'd-hub');
  await assert.rejects(startHub({ env: { ...m.env, AIUM_SYNC_TOKEN: strong() }, listen: '0.0.0.0', port: 0, execFile: fakeRegistry }), /Tailscale/);
  await assert.rejects(startHub({ env: { ...m.env, AIUM_HUB_MODE: 'Cloud' }, listen: '0.0.0.0', port: 0, execFile: fakeRegistry }), /Tailscale/);
});

test('failure limiter forgets a client after the window and stays bounded', () => {
  const limiter = createFailureLimiter({ max: 2, windowMs: 1000, maxKeys: 3 });
  limiter.fail('a', 0); limiter.fail('a', 10);
  assert.equal(limiter.blocked('a', 20), true);
  assert.equal(limiter.blocked('a', 1001), false);
  for (const key of ['b', 'c', 'd', 'e']) limiter.fail(key, 2000);
  assert.equal(limiter.blocked('e', 2001), false);
});

test('three spokes share totals and the freshest good limits through an https cloud hub', async t => {
  const root = workspace(t), token = strong(), hubMachine = machine(root, 'Cloud', 'd-cloud');
  const hub = await startHub({ env: cloudEnv(hubMachine, token), now, execFile: fakeRegistry });
  try {
    // Route the https URL to the local listener, standing in for the platform's TLS proxy.
    const tls = (url, init) => fetch(String(url).replace('https://aium-hub.example', `http://127.0.0.1:${hub.port}`), init);
    const spokes = ['Desktop', 'Laptop', 'Mini'].map((name, i) => {
      const s = machine(root, name, `d-spoke${i}`, token, 'spoke');
      const config = readJson(path.join(s.data, 'config.json'));
      config.sync.hub = 'https://aium-hub.example';
      fs.writeFileSync(path.join(s.data, 'config.json'), JSON.stringify(config));
      withDb(s, db => upsertRecord(db, record(`${name}-1`, 100 * (i + 1))));
      return s;
    });
    const limits = (status, lastGoodAtMs, used) => ({ version: 1, checkedAtMs: now, accounts: [{ id: 'claude-code', name: 'Claude',
      source: 'claude', plan: 'Max', status, checkedAtMs: now, lastGoodAtMs, message: '', windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: used }] }] });
    fs.writeFileSync(path.join(spokes[0].data, 'limits.local.json'), JSON.stringify(limits('ok', now - 60000, 30)));
    fs.writeFileSync(path.join(spokes[1].data, 'limits.local.json'), JSON.stringify(limits('ok', now - 1000, 31)));
    fs.writeFileSync(path.join(spokes[2].data, 'limits.local.json'), JSON.stringify(limits('signed-out', 0, null)));
    for (let round = 0; round < 2; round++) for (const s of spokes) {
      const result = await runSync({ env: s.env, home: s.home, now, fetch: tls, execFile: fakeRegistry });
      assert.equal(result.ok, true, result.message);
    }
    for (const m of [hubMachine, ...spokes]) withDb(m, db => assert.equal(totals(db, '2026-01-01', '2027-01-01').tokens, 600));
    for (const s of spokes) {
      const account = readJson(path.join(s.data, 'limits.json')).accounts.find(a => a.id === 'claude-code');
      assert.equal(account.status, 'ok'); assert.equal(account.windows[0].usedPercent, 31); assert.equal(account.device, 'Laptop');
    }
  } finally { await hub.close(); }
});

test('cloud hub command ignores a closed stdin, stops on SIGTERM, and starts despite a stale PID-1 lock', async t => {
  const root = workspace(t), token = strong(), m = machine(root, 'Cloud', 'd-cloud');
  // What a hard-killed container leaves behind: a fresh lock naming a PID that is alive again (ours here).
  fs.writeFileSync(path.join(m.data, 'hub.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  const output = new PassThrough(), stdin = new PassThrough(), signals = new EventEmitter();
  stdin.end();
  const running = runCommand(['hub'], { env: cloudEnv(m, token), now, execFile: fakeRegistry, stdout: output, stderr: quiet, stdin, signals });
  const [line] = await once(output, 'data');
  assert.match(String(line), /^Cloud hub listening on 127\.0\.0\.1:\d+/);
  const port = Number(/:(\d+)/.exec(String(line))[1]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200, 'still serving after stdin closed');
  signals.emit('SIGTERM');
  assert.equal(await running, 0);
});

test('spoke setup accepts an https cloud hub and rejects plain http to a public host', async t => {
  const root = workspace(t), s = machine(root, 'Laptop', 'd-spoke', undefined, 'spoke');
  const tokenFile = path.join(root, 'token'); fs.writeFileSync(tokenFile, strong());
  const args = { env: s.env, home: s.home, now, execFile: fakeRegistry, stdout: quiet, stderr: quiet };
  assert.equal(runCommand(['device', 'setup', '--name', 'Laptop', '--role', 'spoke', '--hub', 'https://aium-hub.up.railway.app', '--token-file', tokenFile], args), 0);
  assert.equal(readJson(path.join(s.data, 'config.json')).sync.hub, 'https://aium-hub.up.railway.app');
  assert.equal(runCommand(['device', 'setup', '--name', 'Laptop', '--role', 'spoke', '--hub', 'http://aium-hub.up.railway.app', '--token-file', tokenFile], args), 1);
});
