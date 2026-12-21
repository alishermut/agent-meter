import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { checkClaude, runLimits } from '../collector/lib/limits.mjs';
import { appendLog } from '../collector/lib/cli.mjs';
import { combineLimits } from '../collector/lib/sync.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.lu-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), folder = path.join(home, '.claude');
  fs.mkdirSync(path.join(folder, 'projects'), { recursive: true });
  fs.mkdirSync(data);
  return { root, home, data, folder, env: { AIUM_DATA_DIR: data, AIUM_HOME: home, USERPROFILE: home, PATH: '' } };
}
const command = mode => ({ file: process.execPath, args: [path.resolve('test/fixtures/claude-unavailable-fake.mjs'), mode] });

function protocolSpawn(usage) {
  return (file, args) => {
    assert.equal(file, process.execPath);
    assert.equal(args[0], path.resolve('test/fixtures/claude-unavailable-fake.mjs'));
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough();
    child.kill = () => true;
    child.stdin.on('data', bytes => {
      const request = JSON.parse(bytes.toString());
      assert.ok(['initialize', 'get_usage'].includes(request.request.subtype));
      queueMicrotask(() => child.stdout.write(JSON.stringify({ type: 'control_response', response: {
        request_id: request.request_id, subtype: 'success', response: request.request_id === 'init' ? {} : usage
      } }) + '\n'));
    });
    return child;
  };
}

test('Claude classifies absent limits and malformed successful payloads using the control protocol', async () => {
  for (const usage of [{ rate_limits: null, rate_limits_available: false }, { rate_limits: null }, {},
    { rate_limits: {}, rate_limits_available: false }]) {
    assert.deepEqual(await checkClaude('fixture', { command: command('unused'), spawnCommand: protocolSpawn(usage), env: {} }),
      { status: 'unavailable', message: "Claude didn't report limits" });
  }
  for (const usage of [null, [], 'invalid', { rate_limits: 'invalid' }, { rate_limits: [] }]) {
    assert.deepEqual(await checkClaude('fixture', { command: command('unused'), spawnCommand: protocolSpawn(usage), env: {} }),
      { status: 'error', message: "Couldn't check" });
  }
});

test('limits runner retains values through repeated unavailable checks using isolated protocol streams', async t => {
  const { home, data, env } = fixture(t);
  const run = (usage, now) => runLimits({ home, env, now, quiet: true, appendLog, command: command('unused'),
    check: (folder, settings) => checkClaude(folder, { ...settings, spawnCommand: protocolSpawn(usage) }) });
  assert.equal(await run({ subscription_type: 'max', rate_limits: { seven_day: { utilization: 2 } } }, 1000), 0);
  const good = JSON.parse(fs.readFileSync(path.join(data, 'limits.local.json'), 'utf8')).accounts[0];
  for (const at of [2000, 3000]) {
    assert.equal(await run({ subscription_type: null, rate_limits: null, rate_limits_available: false, ignored: 'discard-body' }, at), 0);
    for (const name of ['limits.json', 'limits.local.json']) {
      const account = JSON.parse(fs.readFileSync(path.join(data, name), 'utf8')).accounts[0];
      assert.equal(account.status, 'unavailable');
      assert.equal(account.lastGoodAtMs, 1000);
      assert.equal(account.checkedAtMs, at);
      assert.equal(account.plan, good.plan);
      assert.deepEqual(account.windows, good.windows);
      assert.doesNotMatch(JSON.stringify(account), /discard-body|rate_limits|subscription_type/);
    }
  }
  const logs = fs.readFileSync(path.join(data, 'limits.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(logs.map(log => log.accounts), ['ok', 'unavailable', 'unavailable'].map(status => [{ id: good.id, status }]));
  for (const log of logs) assert.deepEqual(Object.keys(log).sort(), ['accounts', 'ms']);
});

test('Claude success without limits is unavailable; malformed payloads remain errors', async t => {
  const { folder, env } = fixture(t);
  for (const mode of ['unavailable', 'null', 'absent', 'false-with-limits']) {
    assert.deepEqual(await checkClaude(folder, { env, command: command(mode) }),
      { status: 'unavailable', message: "Claude didn't report limits" }, mode);
  }
  for (const mode of ['malformed-limits', 'array-limits', 'malformed', 'array', 'missing']) {
    assert.deepEqual(await checkClaude(folder, { env, command: command(mode) }),
      { status: 'error', message: "Couldn't check" }, mode);
  }
});

test('unavailable Claude keeps last good values and logs only account status', async t => {
  const { home, data, env } = fixture(t);
  const run = (mode, now) => runLimits({ home, env, now, quiet: true, appendLog, command: command(mode) });
  const read = file => JSON.parse(fs.readFileSync(path.join(data, file), 'utf8'));
  assert.equal(await run('good', 1000), 0);
  const good = read('limits.local.json').accounts[0];
  assert.equal(good.status, 'ok');
  assert.equal(good.windows[1].usedPercent, 2);
  for (const now of [2000, 3000]) {
    assert.equal(await run('unavailable', now), 0);
    for (const file of ['limits.local.json', 'limits.json']) {
      const account = read(file).accounts[0];
      assert.equal(account.status, 'unavailable');
      assert.equal(account.message, "Claude didn't report limits");
      assert.equal(account.plan, good.plan);
      assert.equal(account.lastGoodAtMs, good.lastGoodAtMs);
      assert.equal(account.checkedAtMs, now);
      assert.deepEqual(account.windows, good.windows);
      assert.doesNotMatch(JSON.stringify(account), /fixture-body|rate_limits|subscription_type/);
    }
  }
  const logs = fs.readFileSync(path.join(data, 'limits.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(logs.map(log => log.accounts), ['ok', 'unavailable', 'unavailable'].map(status => [{ id: good.id, status }]));
  for (const log of logs) assert.deepEqual(Object.keys(log).sort(), ['accounts', 'ms']);
});

test('sync ranks unavailable with other non-ok limits, below any ok candidate', () => {
  const devices = [{ id: 'local', name: 'Laptop', local: true }, { id: 'remote', name: 'Desktop' }];
  const account = (status, lastGoodAtMs) => ({ source: 'claude', id: 'claude', status, lastGoodAtMs, windows: [] });
  const combine = (local, remote) => combineLimits({ accounts: [local] }, { remote: { accounts: [remote] } }, devices).accounts[0];
  assert.equal(combine(account('unavailable', 500), account('ok', 100)).device, 'Desktop');
  assert.equal(combine(account('ok', 100), account('unavailable', 500)).device, 'Laptop');
  assert.equal(combine(account('unavailable', 500), account('error', 100)).status, 'unavailable');
  assert.equal(combine(account('unavailable', 100), account('error', 500)).status, 'error');
});

test('C# unavailable status ages, width fallback and warning rendering', { skip: process.platform !== 'win32' }, t => {
  const { root } = fixture(t);
  const outFile = path.join(root, 'out.txt'), errFile = path.join(root, 'err.txt');
  const out = fs.openSync(outFile, 'w'), err = fs.openSync(errFile, 'w');
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('test/limits-unavailable.ps1')], {
      env: { ...process.env, TEMP: root, TMP: root }, windowsHide: true, stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(outFile, 'utf8') + fs.readFileSync(errFile, 'utf8'));
});
