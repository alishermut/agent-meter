import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { checkGrok, findGrok, runLimits } from '../collector/lib/limits.mjs';
import { grokWindows, grokPlanLabel } from '../collector/lib/limit-values.mjs';
import { appendLog } from '../collector/lib/cli.mjs';
import { openDb } from '../collector/lib/db.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.grok-limits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  fs.mkdirSync(home); fs.mkdirSync(data);
  return { root, home, data, env: { AIUM_HOME: home, AIUM_DATA_DIR: data, USERPROFILE: home, PATH: '' } };
}
const start = '2030-01-01T00:00:00Z', end = '2030-01-08T00:00:00Z';

test('Grok parsing selects period type or duration and retains only usage, reset and plan', () => {
  for (const [type, kind, label] of [['WEEKLY', 'weekly', 'Weekly'], ['billing_month', 'monthly', 'Monthly'],
    ['DAY', 'daily', 'Daily'], ['unknown', 'weekly', 'Weekly']]) {
    assert.deepEqual(grokWindows({ creditUsagePercent: 42, currentPeriod: { type, start, end },
      prepaidBalance: { val: 1000 }, isUnifiedBillingUser: true }), [
      { kind, label, usedPercent: 42, resetsAtMs: Date.parse(end) }
    ]);
  }
  const day = 86400000, at = Date.parse(start);
  for (const [duration, kind] of [[7 * day - 3600000, 'weekly'], [7 * day + 3600000, 'weekly'],
    [7 * day + 3600001, 'other'], [28 * day, 'monthly'], [31 * day, 'monthly'],
    [28 * day - 1, 'other'], [31 * day + 1, 'other'], [day, 'other']]) {
    assert.equal(grokWindows({ billingPeriodStart: start, billingPeriodEnd: new Date(at + duration).toISOString() })[0].kind, kind);
  }
  for (const [value, expected] of [[-2, 0], [142, 100], [0, 0], [42.5, 42.5], [null, null],
    [undefined, null], ['42', null], [NaN, null], [Infinity, null]]) {
    assert.equal(grokWindows({ creditUsagePercent: value })[0].usedPercent, expected);
  }
  assert.deepEqual(grokWindows(), [{ kind: 'other', label: 'Period', usedPercent: null, resetsAtMs: null }]);
  assert.deepEqual(grokWindows(null), grokWindows());
  assert.equal(grokWindows({ currentPeriod: { end: null }, billingPeriodEnd: end })[0].resetsAtMs, Date.parse(end));
  assert.equal(grokWindows({ currentPeriod: { end: 'invalid' }, billingPeriodEnd: end })[0].resetsAtMs, null);
  assert.deepEqual(['SuperGrok', 'supergrok', 'super grok', 'SuperGrok Heavy', '', null, 42].map(grokPlanLabel),
    ['SuperGrok', 'Supergrok', 'Super Grok', 'SuperGrok Heavy', '', '', '']);
});

test('Grok executable discovery is ordered, expanded, absolute and exe-only', t => {
  const { root, home, env } = fixture(t);
  const touch = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'placeholder, never executed'); return file; };
  const configured = touch(path.join(root, 'configured.exe')), override = touch(path.join(root, 'override.exe'));
  const inPath = touch(path.join(root, 'path', 'grok.exe')), fallback = touch(path.join(home, '.grok', 'bin', 'grok.exe'));
  const settings = { ...env, ROOT: root, AIUM_GROK_PATH: override, PATH: path.dirname(inPath) };
  for (const grokPath of ['%ROOT%/configured.exe', '${ROOT}/configured.exe', '$ROOT/configured.exe']) {
    assert.equal(findGrok({ home, env: settings, config: { grokPath } }), configured);
  }
  const cmd = touch(path.join(root, 'grok.cmd'));
  for (const grokPath of ['relative.exe', cmd, path.join(root, 'absent.exe'), path.dirname(inPath)]) {
    assert.equal(findGrok({ home, env: settings, config: { grokPath } }), override);
  }
  assert.equal(findGrok({ home, env: { ...settings, AIUM_GROK_PATH: '' } }), inPath);
  assert.equal(findGrok({ home, env: { ...env, PATH: '.' } }), fallback);
  const custom = path.join(root, 'custom-home');
  const customExe = touch(path.join(custom, 'bin', 'grok.exe'));
  assert.equal(findGrok({ home, env: { ...env, GROK_HOME: custom } }), customExe);
});

function fakeSpawn(respond, inspect = () => {}) {
  const sent = []; let killed = 0;
  return { sent, get killed() { return killed; }, spawn(file, args, options) {
    inspect(file, args, options);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { killed++; queueMicrotask(() => child.emit('exit', 0)); };
    child.stdin.on('data', data => { const value = JSON.parse(data.toString()); sent.push(value); queueMicrotask(() => respond(value, child)); });
    return child;
  } };
}
const reply = (child, value) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');

test('Grok RPC uses unchanged env, data cwd and restricted initialize, rejects agent requests and kills its child once', async t => {
  const { data, env } = fixture(t);
  const fake = fakeSpawn((message, child) => {
    if (message.id === 1) {
      child.stdout.write('not JSON\nnull\n');
      reply(child, { method: 'notice' });
      reply(child, { id: 1, result: {} });
    } else if (message.id === 2) {
      reply(child, { id: 'request', method: 'terminal/create', params: {} });
    } else {
      reply(child, { id: 2, result: { subscription_tier: 'SuperGrok', config: {
        creditUsagePercent: 42, currentPeriod: { type: 'WEEK', start, end }, prepaidBalance: { val: 1000 }
      } } });
    }
  }, (file, args, options) => {
    assert.equal(file, 'fake'); assert.deepEqual(args, ['agent', 'stdio']);
    assert.equal(options.env, env); assert.equal(options.cwd, data); assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
  });
  assert.deepEqual(await checkGrok(data, { executable: 'fake', env, spawnCommand: fake.spawn }), {
    status: 'ok', message: '', plan: 'SuperGrok', windows: grokWindows({ creditUsagePercent: 42, currentPeriod: { type: 'WEEK', start, end } })
  });
  assert.equal(fake.killed, 1);
  assert.deepEqual(fake.sent, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } },
    { jsonrpc: '2.0', id: 2, method: '_x.ai/billing', params: {} },
    { jsonrpc: '2.0', id: 'request', error: { code: -32601, message: 'Method not found' } }
  ]);
});

test('Grok RPC sanitizes auth, protocol, spawn, exit and timeout failures and always stops its child', async () => {
  const errors = [{ code: 401 }, ...['unauthorized', 'not logged in', 'login', 'authenticate', 'authentication required']
    .map(message => ({ code: -32000, message }))];
  for (const error of errors) for (const id of [1, 2]) {
    const fake = fakeSpawn((message, child) => reply(child, message.id === id ? { id, error } : { id: message.id, result: {} }));
    assert.deepEqual(await checkGrok('.', { executable: 'fake', spawnCommand: fake.spawn }), { status: 'signed-out', message: 'Signed out' });
    assert.equal(fake.killed, 1);
  }
  for (const mode of ['timeout', 'error', 'exit', 'stdin', 'stdout', 'stderr', 'rpc', 'invalid', 'oversized']) {
    const fake = fakeSpawn((message, child) => {
      if (mode === 'timeout') return;
      if (mode === 'exit') child.emit('exit', 1);
      else if (mode === 'error') child.emit('error', new Error('process failure'));
      else if (['stdin', 'stdout', 'stderr'].includes(mode)) child[mode].emit('error', new Error('stream failure'));
      else if (mode === 'oversized') child.stdout.write('x'.repeat(1024 * 1024 + 1));
      else reply(child, mode === 'rpc' ? { id: message.id, error: { code: -32601, message: 'Method not found' } }
        : { id: message.id, result: message.id === 1 ? {} : null });
    });
    assert.deepEqual(await checkGrok('.', { executable: 'fake', spawnCommand: fake.spawn, timeoutMs: 10 }), { status: 'error', message: "Couldn't check" });
    assert.equal(fake.killed, 1);
  }
  assert.deepEqual(await checkGrok('.', { executable: 'fake', spawnCommand: () => { throw new Error('spawn failed'); } }),
    { status: 'error', message: "Couldn't check" });
  assert.deepEqual(await checkGrok('.'), { status: 'not-found', message: 'Grok not found' });
});

test('fake Grok process exercises initialize, billing, agent requests, auth and timeout without installed Grok', async t => {
  const { data, env } = fixture(t);
  const command = { file: process.execPath, args: [path.resolve('test/fixtures/grok-limits-fake.mjs')] };
  for (const [mode, status] of [['ok', 'ok'], ['auth', 'signed-out'], ['init-auth', 'signed-out'], ['timeout', 'error']]) {
    let spawnError;
    const spawnCommand = (...args) => {
      try { const child = spawn(...args); child.on('error', error => { spawnError = error; }); return child; }
      catch (error) { spawnError = error; throw error; }
    };
    const result = await checkGrok(data, { command, spawnCommand, env: { ...env, GROK_FAKE_MODE: mode }, timeoutMs: mode === 'timeout' ? 500 : 5000 });
    assert.ifError(spawnError);
    assert.equal(result.status, status, mode);
    if (status === 'ok') { assert.equal(result.plan, 'SuperGrok'); assert.equal(result.windows[0].usedPercent, 42); }
  }
});

test('Grok card follows Codex, honors names, preserves last good data and logs statuses only', async t => {
  const { home, data, env } = fixture(t);
  fs.mkdirSync(path.join(home, '.grok'));
  const db = openDb(path.join(data, 'usage.db'));
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run('codex_rate_limits', JSON.stringify({ eventMs: 500, windows: [], planType: 'plus' }));
  db.close();
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ accountNames: { grok: 'My Grok' } }));
  const windows = grokWindows({ creditUsagePercent: 42, currentPeriod: { type: 'WEEK', start, end } });
  const options = { home, env, appendLog, quiet: true, now: 1000 };
  assert.equal(await runLimits({ ...options, checkGrok: async (folder, settings) => {
    assert.equal(folder, data); assert.equal(settings.env, env);
    return { status: 'ok', message: '', plan: 'SuperGrok', windows };
  } }), 0);
  const read = () => JSON.parse(fs.readFileSync(path.join(data, 'limits.json'), 'utf8'));
  assert.deepEqual(read().accounts.map(a => a.source), ['codex', 'grok']);
  const good = read().accounts[1];
  assert.equal(good.name, 'My Grok'); assert.equal(good.lastGoodAtMs, 1000); assert.equal(good.asOfMs, null);
  for (const status of ['signed-out', 'error', 'not-found']) {
    assert.equal(await runLimits({ ...options, now: 2000, checkGrok: async () => ({ status, message: status }) }), 0);
    const account = read().accounts[1];
    assert.equal(account.status, status); assert.equal(account.checkedAtMs, 2000);
    for (const key of ['windows', 'plan', 'lastGoodAtMs']) assert.deepEqual(account[key], good[key]);
  }
  assert.equal(await runLimits({ ...options, checkGrok: async () => { throw new Error('private response'); } }), 0);
  const lines = fs.readFileSync(path.join(data, 'limits.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(line => line.accounts[1]), ['ok', 'signed-out', 'error', 'not-found', 'error'].map(status => ({ id: 'grok', status })));
  assert.ok(lines.every(line => Object.keys(line).join(',') === 'ms,accounts'));
  assert.equal(fs.existsSync(path.join(data, 'limits.lock')), false);
});

test('missing Grok home omits the card, existing home without executable gives not-found', async t => {
  const { home, data, env } = fixture(t);
  const options = { home, env, appendLog, quiet: true };
  const read = () => JSON.parse(fs.readFileSync(path.join(data, 'limits.json'), 'utf8'));
  fs.writeFileSync(path.join(data, 'limits.json'), JSON.stringify({ version: 1, accounts: [{ id: 'grok', source: 'grok' }] }));
  assert.equal(await runLimits({ ...options, checkGrok: () => { throw new Error('must not check absent home'); } }), 0);
  assert.deepEqual(read().accounts, []);
  const customHome = path.join(home, 'custom'); fs.mkdirSync(customHome);
  assert.equal(await runLimits({ ...options, env: { ...env, GROK_HOME: customHome } }), 0);
  const account = read().accounts[0];
  assert.equal(account.id, 'grok'); assert.equal(account.status, 'not-found'); assert.equal(account.message, 'Grok not found');
  assert.deepEqual(account.windows, grokWindows());
  assert.equal(fs.existsSync(path.join(data, 'usage.db')), false);
});
