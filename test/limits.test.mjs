import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { openDb } from '../collector/lib/db.mjs';
import { runCommand, appendLog } from '../collector/lib/cli.mjs';
import { checkClaude, findClaude, runLimits, CLAUDE_ARGS } from '../collector/lib/limits.mjs';
import { claudeWindows, codexLimits, planLabel } from '../collector/lib/limit-values.mjs';
import { createCodexParser } from '../collector/parsers/codex.mjs';
import { discoverClaudeFolders } from '../collector/parsers/claude.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.limits-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  fs.mkdirSync(home); fs.mkdirSync(data);
  const env = { AIUM_DATA_DIR: data, AIUM_HOME: home, PATH: '', USERPROFILE: home };
  return { root, home, data, env };
}
const window = { used_percent: 27, window_minutes: 10080, resets_at: 1900000000 };

test('limit normalization retains only allowed fields, labels plans and handles null/invalid windows', () => {
  assert.deepEqual(['max', 'team', 'pro', 'enterprise', 'prolite', 'plus', 'new_plan'].map(planLabel),
    ['Max', 'Team', 'Pro', 'Enterprise', 'Pro Lite', 'Plus', 'New Plan']);
  assert.deepEqual(claudeWindows({ five_hour: null, seven_day: { utilization: 28, resets_at: '2030-01-01T00:00:00Z', extra: 'discard' } }), [
    { kind: 'session', label: 'Session', usedPercent: null, resetsAtMs: null },
    { kind: 'weekly', label: 'Weekly', usedPercent: 28, resetsAtMs: Date.parse('2030-01-01T00:00:00Z') }
  ]);
  assert.deepEqual(codexLimits({ plan_type: 'prolite', secondary: window, secret: 'discard' }, 100), {
    eventMs: 100, planType: 'prolite', windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: 27, resetsAtMs: 1900000000000 }]
  });
  for (const [minutes, kind, label] of [[300, 'session', 'Session'], [120, 'other', '2 hours'], [2880, 'other', '2 days'], [45, 'other', '45 min']]) {
    const value = codexLimits({ primary: { ...window, window_minutes: minutes, used_percent: 200 } }, 1).windows[0];
    assert.equal(value.kind, kind); assert.equal(value.label, label); assert.equal(value.usedPercent, 100);
  }
  assert.equal(claudeWindows({ five_hour: { utilization: '20', resets_at: 'invalid' } })[0].usedPercent, null);
});

test('Codex newest rate limits update even on repeat or usage-free events without changing record dedupe', t => {
  const { data } = fixture(t), db = openDb(path.join(data, 'usage.db'));
  try {
  const parser = createCodexParser({ table: {} }), state = parser.initState();
  const ctx = { db, now: 1, lineNo: 1, identity: 'id' };
  const line = (timestamp, used, usage = true) => JSON.stringify({ type: 'event_msg', timestamp,
    payload: { type: 'token_count', rate_limits: { plan_type: 'prolite', secondary: { ...window, used_percent: used } },
      ...(usage ? { info: { total_token_usage: { input_tokens: 10 }, last_token_usage: { input_tokens: 10 } } } : {}) } });
  assert.equal(parser.parseLine(line(100, 10), state, ctx).length, 1);
  assert.equal(parser.parseLine(line(200, 20), state, ctx).length, 0);
  assert.equal(parser.parseLine(line(150, 99), state, ctx).length, 0);
  assert.equal(parser.parseLine(line(300, 30, false), state, ctx).length, 0);
  const stored = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='codex_rate_limits'").get().value);
  assert.deepEqual(Object.keys(stored), ['eventMs', 'planType', 'windows']);
  assert.equal(stored.eventMs, 300); assert.equal(stored.windows[0].usedPercent, 30);
  } finally { db.close(); }
});

test('Claude discovery only includes projects folders; executable search is absolute, exe-only and ordered', t => {
  const { root, home, env } = fixture(t);
  for (const name of ['.claude', '.claude-z', '.claude-a']) fs.mkdirSync(path.join(home, name, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-empty'));
  assert.deepEqual(discoverClaudeFolders({ home, env }).map(f => path.basename(f)), ['.claude', '.claude-a', '.claude-z']);
  const configExe = path.join(root, 'config.exe'), envExe = path.join(root, 'env.exe');
  fs.writeFileSync(configExe, 'placeholder'); fs.writeFileSync(envExe, 'placeholder');
  const configured = { ...env, ROOT: root, AIUM_CLAUDE_PATH: envExe };
  assert.equal(findClaude({ home, env: configured, config: { claudePath: '%ROOT%/config.exe' } }), configExe);
  assert.equal(findClaude({ home, env: configured, config: { claudePath: 'relative.exe' } }), envExe);
  assert.equal(findClaude({ home, env, config: { claudePath: path.join(root, 'shell.cmd') } }), null);
  fs.writeFileSync(path.join(root, 'claude.exe'), 'placeholder');
  assert.equal(findClaude({ home, env: { ...env, PATH: root } }), path.join(root, 'claude.exe'));
  assert.equal(findClaude({ home, env: { ...env, PATH: '.' } }), null);
  const bin = path.join(home, '.local', 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude.exe'), 'placeholder');
  assert.equal(findClaude({ home, env }), path.join(bin, 'claude.exe'));
});

function fakeSpawn(respond, inspect = () => {}) {
  let killed = 0, sent = [];
  return { get killed() { return killed; }, sent,
    spawn(file, args, options) {
      inspect(file, args, options);
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stdin = new PassThrough();
      child.kill = () => { killed++; queueMicrotask(() => child.emit('exit', 0)); };
      child.stdin.on('data', bytes => {
        const value = JSON.parse(bytes.toString()); sent.push(value);
        queueMicrotask(() => respond(value, child));
      });
      return child;
    }
  };
}
const reply = (child, id, value) => child.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: id, ...value } }) + '\n');

test('Claude control protocol sends only initialize and get_usage, ignores unrelated frames and kills its owned child once', async () => {
  const fake = fakeSpawn((value, child) => {
    child.stdout.write('not json\n{"type":"system"}\n');
    if (value.request_id === 'init') reply(child, 'init', { subtype: 'success', response: {} });
    else reply(child, 'usage', { subtype: 'success', response: { subscription_type: 'max', rate_limits: { seven_day: { utilization: 28, resets_at: '2030-01-01Z' } }, ignored: 'discard' } });
  }, (file, args, options) => {
    assert.equal(file, 'fake'); assert.deepEqual(args, ['script', ...CLAUDE_ARGS]);
    assert.equal(options.windowsHide, true); assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.equal(options.env.CLAUDE_CONFIG_DIR, 'folder'); assert.equal(options.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC);
  });
  const result = await checkClaude('folder', { command: { file: 'fake', args: ['script'] }, env: {}, spawnCommand: fake.spawn });
  assert.equal(result.status, 'ok'); assert.equal(result.plan, 'Max'); assert.equal(fake.killed, 1);
  assert.deepEqual(fake.sent, [
    { type: 'control_request', request_id: 'init', request: { subtype: 'initialize', hooks: null } },
    { type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true } }
  ]);
});

test('Claude failures are bounded and sanitized, with signed-out classification and init errors', async () => {
  for (const [mode, status] of [['signed-out', 'signed-out'], ['init-error', 'error'], ['exit', 'error'], ['timeout', 'error'], ['error', 'error']]) {
    const fake = fakeSpawn((value, child) => {
      if (mode === 'timeout') return;
      if (mode === 'error') { child.emit('error', new Error('sensitive body')); return; }
      if (mode === 'exit') { child.emit('exit', 7); return; }
      if (mode === 'init-error') { reply(child, 'init', { subtype: 'error', error: 'sensitive body' }); return; }
      if (value.request_id === 'init') reply(child, 'init', { subtype: 'success' });
      else reply(child, 'usage', { subtype: 'error', error: 'Not logged in. sensitive body' });
    });
    const result = await checkClaude('folder', { executable: 'fake', spawnCommand: fake.spawn, timeoutMs: 10 });
    assert.equal(result.status, status, mode); assert.doesNotMatch(JSON.stringify(result), /sensitive/); assert.equal(fake.killed, 1);
  }
  assert.equal((await checkClaude('folder')).status, 'not-found');
});

test('Claude protocol works against an injected Node executable and fake script in a temporary home', async t => {
  const { home, env } = fixture(t);
  const folder = path.join(home, '.claude'); fs.mkdirSync(path.join(folder, 'projects'), { recursive: true });
  let launchError;
  const result = await checkClaude(folder, { env, command: { file: process.execPath,
    args: [path.resolve('test/fixtures/claude-limits-fake.mjs')] }, spawnCommand: (...args) => {
      try { const child = spawn(...args); child.on('error', error => { launchError = error; }); return child; }
      catch (error) { launchError = error; throw error; }
    } });
  assert.equal(result.status, 'ok', launchError?.message);
  assert.equal(result.plan, 'Team'); assert.equal(result.windows[0].usedPercent, null); assert.equal(result.windows[1].usedPercent, 17);
});

test('limits command uses independent lock, checks sequentially, maps accounts, preserves last good data and logs statuses only', async t => {
  const { home, data, env } = fixture(t);
  for (const folder of ['.claude', '.claude-company']) fs.mkdirSync(path.join(home, folder, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ claudeAccounts: { org: 'work' }, accountNames: { work: 'Work' } }));
  const db = openDb(path.join(data, 'usage.db'));
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('claude_folder_org:.claude-company', 'org');
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('codex_rate_limits', JSON.stringify(codexLimits({ plan_type: 'prolite', secondary: window }, 900)));
  db.close();
  fs.writeFileSync(path.join(data, 'collector.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  let active = 0, order = [], at = 1000;
  const check = async folder => {
    assert.equal(active++, 0); order.push(path.basename(folder)); await new Promise(resolve => setTimeout(resolve, 2)); active--;
    return { status: 'ok', message: '', plan: 'Max', windows: claudeWindows({ seven_day: { utilization: 28 } }) };
  };
  assert.equal(await runLimits({ home, env, now: () => at++, quiet: true, appendLog, check }), 0);
  const read = () => JSON.parse(fs.readFileSync(path.join(data, 'limits.json'), 'utf8'));
  const first = read();
  assert.deepEqual(order, ['.claude', '.claude-company']); assert.deepEqual(first.accounts.map(a => a.name), ['Claude', 'Work', 'Codex']);
  assert.equal(first.accounts[2].plan, 'Pro Lite'); assert.equal(first.accounts[2].asOfMs, 900);
  assert.equal(await runLimits({ home, env, now: () => at++, quiet: true, appendLog, check: async () => ({ status: 'signed-out', message: 'Signed out' }) }), 0);
  const second = read();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(second.accounts[i].windows, first.accounts[i].windows); assert.equal(second.accounts[i].lastGoodAtMs, first.accounts[i].lastGoodAtMs);
    assert.equal(second.accounts[i].plan, first.accounts[i].plan); assert.equal(second.accounts[i].status, 'signed-out');
  }
  assert.ok(fs.existsSync(path.join(data, 'collector.lock'))); assert.equal(fs.existsSync(path.join(data, 'limits.lock')), false);
  const lines = fs.readFileSync(path.join(data, 'limits.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 2); assert.deepEqual(Object.keys(lines[0]), ['ms', 'accounts']);
  assert.deepEqual(Object.keys(lines[0].accounts[0]), ['id', 'status']);
  for (const status of ['error', 'not-found']) {
    assert.equal(await runLimits({ home, env, now: () => at++, quiet: true, appendLog, check: async () => ({ status, message: "Couldn't check" }) }), 0);
    assert.deepEqual(read().accounts[0].windows, first.accounts[0].windows);
    assert.equal(read().accounts[0].lastGoodAtMs, first.accounts[0].lastGoodAtMs);
  }
  const changedDb = openDb(path.join(data, 'usage.db'));
  changedDb.prepare("UPDATE meta SET value='invalid' WHERE key='codex_rate_limits'").run(); changedDb.close();
  assert.equal(await runLimits({ home, env, now: () => at++, quiet: true, appendLog, check }), 0);
  const staleCodex = read().accounts.find(a => a.id === 'codex');
  assert.equal(staleCodex.status, 'error'); assert.equal(staleCodex.plan, first.accounts[2].plan);
  assert.deepEqual(staleCodex.windows, first.accounts[2].windows); assert.equal(staleCodex.asOfMs, first.accounts[2].asOfMs);
  fs.writeFileSync(path.join(data, 'limits.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  assert.equal(await runLimits({ home, env, quiet: true, appendLog, check: () => { throw new Error('must not overlap'); } }), 0);
});

test('CLI limits without executable writes not-found cards without creating or migrating a database', async t => {
  const { home, data, env } = fixture(t);
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  assert.equal(await runCommand(['limits', '--quiet'], { home, env }), 0);
  const snapshot = JSON.parse(fs.readFileSync(path.join(data, 'limits.json'), 'utf8'));
  assert.equal(snapshot.accounts[0].status, 'not-found'); assert.equal(snapshot.accounts[0].windows.length, 2);
  assert.equal(fs.existsSync(path.join(data, 'usage.db')), false);
});
