import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand, appendLog, lastLogLine } from '../collector/lib/cli.mjs';
import { openDb, upsertRecord, totals } from '../collector/lib/db.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { acquireLock } from '../collector/lib/reader.mjs';
import { m7Fixture, child } from './m7-helpers.mjs';

function write(file, rows) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n'); }
function setup(t) {
  const f = m7Fixture(t), now = Date.now();
  write(path.join(f.home, '.claude', 'projects', 'a.jsonl'), [{ timestamp: now, sessionId: 'claude', message: {
    id: 'claude-message', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 } } }]);
  write(path.join(f.home, '.codex', 'sessions', 'codex.jsonl'), [
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }, { type: 'event_msg', timestamp: now,
      payload: { type: 'token_count', last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } } }
  ]);
  write(path.join(f.home, '.grok', 'sessions', 'grok', 'updates.jsonl'), [{ timestamp: now, params: { sessionId: 'grok',
    update: { sessionUpdate: 'turn_completed', prompt_id: 'p', usage: { inputTokens: 100, outputTokens: 20, costUsdTicks: 1e8 } } } }]);
  write(path.join(f.home, '.pi', 'agent', 'sessions', 'pi.jsonl'), [{ timestamp: now, role: 'assistant', model: 'auto', usage: { input: 10, output: 2 } }]);
  return { ...f, now };
}
const invoke = (t, f, args) => child(t, [path.join('collector', 'collector.mjs'), ...args, '--home', f.home], f.env);
const summary = f => JSON.parse(fs.readFileSync(path.join(f.data, 'summary.json'), 'utf8'));
function capture(f, args) {
  let stdout = '', stderr = '';
  const status = runCommand(args, { env: f.env, home: f.home, now: f.now ?? Date.now(),
    stdout: { write(text) { stdout += text; } }, stderr: { write(text) { stderr += text; } } });
  return { status, stdout, stderr };
}

test('collect CLI defaults to collecting all four tools; unchanged second run skips everything and preserves ranges', t => {
  const f = setup(t);
  let result = invoke(t, f, []);
  assert.equal(result.status, 0, result.stderr);
  const first = summary(f), firstRun = JSON.parse(result.stdout);
  assert.equal(firstRun.filesSeen, 4);
  assert.equal(firstRun.recordsUpserted, 4);
  assert.equal(first.ok, true);
  assert.equal(first.unknownModels.find(row => row.model === 'auto').records, 1);
  const db = openDb(path.join(f.data, 'usage.db'));
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 4);
    for (const range of Object.values(first.ranges)) {
      const expected = totals(db, range.from, range.to);
      for (const key of ['costUsd', 'tokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'sessions']) assert.equal(range[key], expected[key]);
    }
  } finally { db.close(); }
  result = invoke(t, f, ['collect']);
  assert.equal(result.status, 0, result.stderr);
  const second = JSON.parse(result.stdout);
  assert.equal(second.filesRead, 0);
  assert.equal(second.filesSkipped, second.filesSeen);
  assert.equal(second.recordsUpserted, 0);
  assert.deepEqual(summary(f).ranges, first.ranges);
  assert.equal(fs.existsSync(path.join(f.data, 'collector.lock')), false);
  assert.equal(fs.readFileSync(path.join(f.data, 'collector.log'), 'utf8').trimEnd().split('\n').length, 2);
});

test('held live lock exits successfully without touching files or importing accounts', t => {
  const f = setup(t);
  fs.mkdirSync(f.data);
  const lock = acquireLock(path.join(f.data, 'collector.lock'));
  try {
    const before = fs.readFileSync(lock.path), listing = fs.readdirSync(f.data);
    const result = invoke(t, f, ['collect']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /another run is active/);
    assert.deepEqual(fs.readdirSync(f.data), listing);
    assert.deepEqual(fs.readFileSync(lock.path), before);
  } finally { lock.releaseLock(); }
});

test('--full rebuild equals incremental results and preserves config, prices, source files and unrelated data', t => {
  const f = setup(t);
  assert.equal(capture(f, ['collect']).status, 0);
  const before = summary(f), config = path.join(f.data, 'config.json'), sentinel = path.join(f.data, 'keep.txt');
  fs.writeFileSync(config, JSON.stringify({ claudeAccounts: {}, accountNames: {}, prices: {}, custom: 'keep' }));
  fs.writeFileSync(sentinel, 'keep');
  const configBefore = fs.readFileSync(config);
  const db = openDb(path.join(f.data, 'usage.db'));
  try { upsertRecord(db, { id: 'stale', ts_ms: f.now, tool: 'pi', model: 'auto', session_id: 'stale', input: 999 }); }
  finally { db.close(); }
  const result = capture(f, ['collect', '--full', '--quiet']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(summary(f).ranges, before.ranges);
  assert.deepEqual(fs.readFileSync(config), configBefore);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.ok(fs.existsSync(path.join(f.home, '.claude', 'projects', 'a.jsonl')));
});

test('collect imports only account mappings from temporary legacy config without changing that file', t => {
  const f = m7Fixture(t), org = 'aaaaaaaa-1111-2222-3333-444444444444';
  write(path.join(f.home, '.claude', 'projects', 'a.jsonl'), [
    { type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org } },
    { timestamp: Date.now(), message: { id: 'mapped', model: 'claude-opus-5-5', usage: { input_tokens: 1 } } }
  ]);
  const legacy = path.join(f.home, '.aiusage', 'config.json');
  fs.mkdirSync(path.dirname(legacy));
  fs.writeFileSync(legacy, JSON.stringify({ claudeAccounts: { [org]: 'claude-acme' }, other: 'not copied' }));
  const bytes = fs.readFileSync(legacy), mtime = fs.statSync(legacy).mtimeMs;
  const result = capture(f, ['collect']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(summary(f).ranges.today.tools[0].id, 'claude-acme');
  const ours = JSON.parse(fs.readFileSync(path.join(f.data, 'config.json'), 'utf8'));
  assert.equal(ours.other, undefined);
  assert.deepEqual(fs.readFileSync(legacy), bytes);
  assert.equal(fs.statSync(legacy).mtimeMs, mtime);
});

test('file errors are nonfatal and appear in summary warnings and the single log line', t => {
  const f = setup(t), bad = path.join(f.home, '.codex', 'sessions', 'bad.jsonl.zst');
  fs.writeFileSync(bad, 'not zstd');
  const result = capture(f, ['collect']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(summary(f).ok, true);
  assert.equal(summary(f).lastRun.errors, 1);
  assert.ok(summary(f).warnings[0].includes(bad));
  const lines = fs.readFileSync(path.join(f.data, 'collector.log'), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).errors[0].file, bad);
});

test('summary reads only our DB; status contains database path, count, last run and lock information', t => {
  const f = setup(t);
  assert.equal(capture(f, ['collect']).status, 0);
  const before = summary(f);
  fs.rmSync(path.join(f.home, '.claude'), { recursive: true });
  assert.equal(capture(f, ['summary']).status, 0);
  assert.deepEqual(summary(f).ranges, before.ranges);
  const result = invoke(t, f, ['status']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(path.join(f.data, 'usage.db')));
  assert.match(result.stdout, /Records: 4/);
  assert.match(result.stdout, /Last run: \{/);
  assert.match(result.stdout, /Lock: none/);
});

test('fatal errors exit 1, log the failure and release the lock; invalid options do not create a DB', t => {
  const f = m7Fixture(t);
  fs.mkdirSync(f.data); fs.writeFileSync(path.join(f.data, 'config.json'), '{invalid');
  const result = capture(f, ['collect']);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.length > 0);
  assert.equal(fs.existsSync(path.join(f.data, 'collector.lock')), false);
  assert.ok(JSON.parse(lastLogLine(path.join(f.data, 'collector.log'))).fatal);
  assert.equal(fs.existsSync(path.join(f.data, 'usage.db')), false);
  assert.equal(capture(f, ['collect', '--home']).status, 1);
  assert.equal(capture(f, ['status', '--full']).status, 1);
});

test('log rotation keeps a bounded previous log and status does not create a missing data dir', t => {
  const f = m7Fixture(t);
  assert.equal(capture(f, ['status']).status, 0);
  assert.equal(fs.existsSync(f.data), false);
  fs.mkdirSync(f.data);
  const file = path.join(f.data, 'collector.log');
  appendLog(file, { run: 1 }, { maxBytes: 15 });
  appendLog(file, { run: 2 }, { maxBytes: 15 });
  assert.equal(JSON.parse(lastLogLine(file)).run, 2);
  assert.equal(JSON.parse(lastLogLine(file + '.1')).run, 1);
  const longEntry = { message: 'x'.repeat(100000) };
  appendLog(file, longEntry);
  assert.deepEqual(JSON.parse(lastLogLine(file)), longEntry);
});
