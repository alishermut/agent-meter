import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, upsertRecord } from '../collector/lib/db.mjs';
import { compareDatabases, parseArgs, formatText, main } from '../scripts/parity.mjs';
import { tempDir, node } from './helpers.mjs';

const ts = Date.parse('2026-10-10T12:00:00Z');
const oursBase = { ts_ms: ts, tool: 'pi', account: '', model: 'test', session_id: 's1',
  input: 1000, output: 200, cache_read: 300, cache_write_5m: 400, cache_write_1h: 100,
  thinking: 50, cost_usd: 10 };
const refBase = { ts, tool: 'pi', session_id: 's1', input_tokens: 1000, output_tokens: 200,
  cache_read_tokens: 300, cache_write_tokens: 500, thinking_tokens: 50, cost: 10 };
const zonedTests = new WeakSet();

function fixture(t, oursRows = [{}], referenceRows = [{}]) {
  if (!zonedTests.has(t)) {
    const previous = process.env.TZ;
    t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
    zonedTests.add(t);
  }
  process.env.TZ = 'Etc/GMT-5';
  const dir = tempDir(t), ours = path.join(dir, 'usage.db'), ref = path.join(dir, 'reference.db');
  const db = openDb(ours);
  try { oursRows.forEach((row, i) => upsertRecord(db, { ...oursBase, id: `r${i}`, ...row })); }
  finally { db.close(); }
  const reference = new DatabaseSync(ref);
  try {
    reference.exec(`CREATE TABLE records (
      ts INTEGER, tool TEXT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
      cache_read_tokens INTEGER, cache_write_tokens INTEGER, thinking_tokens INTEGER, cost REAL)`);
    const columns = Object.keys(refBase);
    const insert = reference.prepare(`INSERT INTO records(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
    for (const record of referenceRows) {
      const row = { ...refBase, ...record };
      insert.run(...columns.map(key => row[key]));
    }
  } finally { reference.close(); }
  return { dir, ours, ref };
}

const args = f => ['--ours', f.ours, '--ref', f.ref];
function capture(argv) {
  let stdout = '', stderr = '';
  const code = main(argv, { stdout: { write(value) { stdout += value; } }, stderr: { write(value) { stderr += value; } } });
  return { code, stdout, stderr };
}

test('matching fixture records compare OK, token total excludes thinking and reference bytes/mtime stay unchanged', t => {
  const f = fixture(t);
  const bytes = fs.readFileSync(f.ref), mtime = fs.statSync(f.ref).mtimeMs, files = fs.readdirSync(f.dir).sort();
  const report = compareDatabases(f);
  assert.equal(report.ok, true);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].verdict, 'OK');
  assert.equal(report.rows[0].ours.tokens, 2000);
  assert.equal(report.rows[0].ours.thinking, 50);
  assert.equal(report.rows[0].ours.sessions, 1);
  assert.deepEqual(report.internalErrors, []);
  assert.deepEqual(fs.readFileSync(f.ref), bytes);
  assert.equal(fs.statSync(f.ref).mtimeMs, mtime);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), files, 'neither side may create WAL sidecars');
});

test('tokens, token-type redistribution, records, thinking and sessions are compared exactly', t => {
  for (const change of [
    { input: 1001 }, { input: 999, output: 201 }, { thinking: 51 }, { session_id: 'other' }
  ]) {
    const f = fixture(t, [change, {}], [{}, {}]);
    const report = compareDatabases(f);
    assert.equal(report.ok, false, JSON.stringify(change));
    assert.equal(report.rows[0].verdict, 'DIFF');
  }
  const f = fixture(t, [{ input: 2000, output: 400, cache_read: 600, cache_write_5m: 800,
    cache_write_1h: 200, thinking: 100, cost_usd: 20 }], [{}, {}]);
  const report = compareDatabases(f);
  assert.equal(report.rows[0].delta.tokens.value, 0);
  assert.equal(report.rows[0].delta.records.value, -1);
  assert.equal(report.ok, false);
});

test('cost tolerance accepts at most 0.1 percent and handles zero costs', t => {
  for (const [oursCost, referenceCost, expected] of [
    [10.009, 10, true], [10.01, 10, true], [10.011, 10, false],
    [0, 0, true], [0.000001, 0, false], [0, 10, false]
  ]) {
    const f = fixture(t, [{ cost_usd: oursCost }], [{ cost: referenceCost }]);
    assert.equal(compareDatabases(f).ok, expected, `${oursCost}/${referenceCost}`);
  }
});

test('one-sided groups, including an empty ours database, are reported and fail', t => {
  const f = fixture(t, [{ tool: 'grok' }], [{ tool: 'pi' }, { tool: 'codex' }]);
  const report = compareDatabases(f);
  assert.equal(report.ok, false);
  assert.deepEqual(report.rows.map(row => [row.tool, row.presence, row.verdict]),
    [['codex', 'reference-only', 'DIFF'], ['grok', 'ours-only', 'DIFF'], ['pi', 'reference-only', 'DIFF']]);
  assert.equal(report.rows[0].ours, null);
  assert.equal(report.rows[1].reference, null);
  assert.equal(report.rows[1].delta.tokens.percent, null);
  const empty = fixture(t, [], [{}]);
  assert.equal(compareDatabases(empty).rows[0].presence, 'reference-only');
  assert.equal(capture([...args(empty), '--json']).code, 1);
});

test('all Claude accounts map to claude with their reference tool as account; tool filters exclude legacy tools', t => {
  const accounts = ['claude-code', 'claude-globex', 'claude-acme', 'claude-new-account'];
  const f = fixture(t, accounts.map(account => ({ tool: 'claude', account })),
    [...accounts.map(tool => ({ tool })), { tool: 'cursor' }]);
  const report = compareDatabases(f);
  assert.equal(report.ok, true);
  assert.deepEqual(report.rows.map(row => row.account).sort(), [...accounts].sort());
  assert.ok(report.rows.every(row => row.tool === 'claude'));
  assert.equal(compareDatabases({ ...f, tool: 'claude' }).rows.length, 4);
  assert.equal(compareDatabases({ ...f, tool: 'codex' }).rows.length, 0);
});

test('local UTC+5 window boundaries are inclusive at from and exclusive at to', t => {
  const times = ['2026-10-01T18:59:59Z', '2026-10-01T19:00:00Z',
    '2026-10-30T18:59:59Z', '2026-10-30T19:00:00Z'];
  const f = fixture(t, times.map(time => ({ ts_ms: Date.parse(time) })), times.map(time => ({ ts: Date.parse(time) })));
  const report = compareDatabases(f);
  assert.equal(report.ok, true);
  assert.equal(report.rows[0].ours.records, 2);
  const days = compareDatabases({ ...f, by: 'day' });
  assert.deepEqual(days.rows.map(row => row.day), ['2026-10-02', '2026-10-30']);
});

test('sessions are distinct over a whole range and per day with day grouping', t => {
  const next = ts + 86400000;
  const f = fixture(t, [{}, { ts_ms: next }, { ts_ms: next, session_id: 's2' }],
    [{}, { ts: next }, { ts: next, session_id: 's2' }]);
  assert.equal(compareDatabases(f).rows[0].ours.sessions, 2);
  const days = compareDatabases({ ...f, by: 'day' });
  assert.deepEqual(days.rows.map(row => row.ours.sessions), [1, 2]);
  assert.equal(days.ok, true);
});

test('daily corruption is an internal error independent of reference parity, including swapped model contributions', t => {
  const f = fixture(t);
  const db = openDb(f.ours);
  try { db.exec('UPDATE daily SET input=input+1'); } finally { db.close(); }
  const report = compareDatabases(f);
  assert.equal(report.rows[0].verdict, 'OK', 'reference comparison uses raw records');
  assert.equal(report.ok, false);
  assert.ok(report.internalErrors.some(error => error.includes('input')));
  const cli = capture(args(f));
  assert.equal(cli.code, 1);
  assert.match(cli.stderr, /INTERNAL ERROR: daily/);
  const shifted = fixture(t);
  const shiftedDb = openDb(shifted.ours);
  try { shiftedDb.exec("UPDATE daily SET model='wrong-model'"); } finally { shiftedDb.close(); }
  assert.equal(compareDatabases(shifted).ok, false);
});

test('incorrect stored record days are reported instead of influencing independent grouping', t => {
  const f = fixture(t);
  const db = openDb(f.ours);
  try { db.exec("UPDATE records SET day='2026-10-09'"); } finally { db.close(); }
  const report = compareDatabases(f);
  assert.equal(report.rows[0].verdict, 'OK');
  assert.equal(report.ok, false);
  assert.match(report.internalErrors[0], /stored day/);
});

test('JSON and text CLI output, signed deltas, day filtering, --all and exit codes', t => {
  const f = fixture(t, [{}, { ts_ms: ts + 86400000, input: 1100 }], [{}, { ts: ts + 86400000 }]);
  let result = capture([...args(f), '--by', 'day', '--json']);
  assert.equal(result.code, 1);
  let report = JSON.parse(result.stdout);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].day, '2026-10-11');
  assert.equal(report.rows[0].delta.input.value, 100);
  assert.equal(report.rows[0].delta.input.percent, 10);
  result = capture([...args(f), '--by', 'day', '--json', '--all']);
  report = JSON.parse(result.stdout);
  assert.equal(report.rows.length, 2);
  result = capture(args(f));
  assert.equal(result.code, 1);
  assert.match(result.stdout, /4,100 \/ 4,000 \(\+100, \+2\.500%\)/);
  assert.match(result.stdout, /DIFF/);
  assert.match(result.stdout, /records.*sessions.*input.*output.*cacheRead.*cacheWrite.*thinking.*tokens.*cost/);
  const ok = fixture(t);
  result = capture([...args(ok), '--json']);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).ok, true);
  result = capture([...args(ok), '--by', 'day']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /no rows to display/);
  assert.match(formatText(compareDatabases(f)), /Values: ours \/ reference/);
});

test('arguments reject bad dates, empty windows, invalid tools and missing values without opening defaults', () => {
  for (const args of [['--from', '2026-02-30'], ['--from', '2026-10-31'], ['--to', 'bad'],
    ['--tool', 'cursor'], ['--by', 'model'], ['--ours'], ['--unknown'], ['--ref', '--json']]) {
    assert.throws(() => parseArgs(args));
    assert.equal(capture(args).code, 1);
  }
  const options = parseArgs([]);
  assert.equal(options.from, '2026-10-02');
  assert.equal(options.to, '2026-10-31');
  assert.equal(options.by, 'total');
  assert.equal(options.tool, 'all');
});

test('a missing explicit input is never created and produces a structured JSON failure', t => {
  const f = fixture(t);
  const missing = path.join(f.dir, 'missing.db');
  const result = capture(['--ours', f.ours, '--ref', missing, '--json']);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).ok, false);
  assert.equal(fs.existsSync(missing), false);
});

test('a checkpointed WAL reference creates no adjacent files and remains byte-for-byte unchanged', t => {
  const f = fixture(t);
  const db = new DatabaseSync(f.ref);
  try { db.exec('PRAGMA journal_mode=WAL'); } finally { db.close(); }
  const bytes = fs.readFileSync(f.ref), mtime = fs.statSync(f.ref).mtimeMs, files = fs.readdirSync(f.dir).sort();
  assert.equal(compareDatabases(f).ok, true);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), files);
  assert.deepEqual(fs.readFileSync(f.ref), bytes);
  assert.equal(fs.statSync(f.ref).mtimeMs, mtime);
});

test('live reference WAL data is included without creating files or modifying reference bytes/mtime', t => {
  const f = fixture(t, [{}, {}], [{}]);
  const writer = new DatabaseSync(f.ref);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const columns = Object.keys(refBase);
    writer.prepare(`INSERT INTO records(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
      .run(...columns.map(key => refBase[key]));
    const bytes = fs.readFileSync(f.ref), mtime = fs.statSync(f.ref).mtimeMs, files = fs.readdirSync(f.dir).sort();
    assert.equal(compareDatabases(f).ok, true, 'must include committed but not checkpointed WAL records');
    assert.deepEqual(fs.readdirSync(f.dir).sort(), files);
    assert.deepEqual(fs.readFileSync(f.ref), bytes);
    assert.equal(fs.statSync(f.ref).mtimeMs, mtime);
  } finally { writer.close(); }
});

test('actual parity CLI runs against explicit fixture paths only', t => {
  const f = fixture(t);
  const result = node(['scripts/parity.mjs', ...args(f), '--json'], { TZ: 'Etc/GMT-5' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
});

test('an incomplete WAL/shared-memory pair is refused without creating reference sidecars', t => {
  const f = fixture(t);
  fs.writeFileSync(`${f.ref}-wal`, 'unavailable shared memory');
  const bytes = fs.readFileSync(f.ref), files = fs.readdirSync(f.dir).sort();
  assert.throws(() => compareDatabases(f), /without creating shared memory/);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), files);
  assert.deepEqual(fs.readFileSync(f.ref), bytes);
});
