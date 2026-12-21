import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, localDay, withTransaction, upsertRecord, deleteRecordsForFile,
  rebuildAggregates, getFile, upsertFile, markMissing, totals, byTool } from '../collector/lib/db.mjs';
import { tempDir, tempDb, node, root } from './helpers.mjs';

const start = '2026-01-01';
const end = '2027-01-01';
const base = { id: 'r1', ts_ms: new Date(2026, 9, 1, 12).getTime(), tool: 'claude', model: 'claude-opus-5-5',
  account: 'main', session_id: 's1', input: 10, output: 20, cache_read: 30,
  cache_write_5m: 40, cache_write_1h: 50, thinking: 60, cost_usd: 0.25 };
const snapshot = db => ({
  daily: db.prepare('SELECT * FROM daily ORDER BY day,tool,account,model').all(),
  sessions: db.prepare('SELECT * FROM day_sessions ORDER BY day,tool,account,session_id').all()
});

test('migration is idempotent, schema columns and connection pragmas match the contract', t => {
  const file = path.join(tempDir(t), 'usage.db');
  const expected = {
    meta: 'key value',
    files: 'id tool path identity size mtime_ms offset line_no state_json missing updated_at',
    records: 'id ts_ms day tool account model session_id input output cache_read cache_write_5m cache_write_1h thinking bill_thinking cost_usd cost_source file_id line_no device rev',
    daily: 'day tool account model input output cache_read cache_write thinking cost_usd records device',
    day_sessions: 'day tool account session_id records device',
    prices: 'model_key input output cache_read cache_write_5m cache_write_1h source updated_at'
  };
  for (let i = 0; i < 2; i++) {
    const db = openDb(file);
    try {
      assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '3');
      for (const [table, columns] of Object.entries(expected)) {
        assert.deepEqual(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name), columns.split(' '));
      }
      for (const [name, value] of Object.entries({ journal_mode: 'wal', busy_timeout: 5000, foreign_keys: 1, synchronous: 1 })) {
        assert.equal(Object.values(db.prepare(`PRAGMA ${name}`).get())[0], value);
      }
    } finally { db.close(); }
  }
});

test('localDay respects Etc/GMT-5 in a child process on Windows', () => {
  const moduleUrl = pathToFileURL(path.join(root, 'collector', 'lib', 'db.mjs')).href;
  const result = node(['--input-type=module', '-e',
    `import { localDay } from ${JSON.stringify(moduleUrl)}; console.log(localDay(Date.parse('2026-10-01T19:30:00Z')));`],
  { TZ: 'Etc/GMT-5' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '2026-10-02');
});

test('last write wins, moves all grouping keys, removes empty rows, and deletes by file', t => {
  const { db } = tempDb(t);
  const file = upsertFile(db, { tool: 'claude', path: 'C:\\logs\\a.jsonl', identity: 'a' });
  const rec = { ...base, file_id: file.id };
  upsertRecord(db, rec);
  const original = totals(db, start, end);
  assert.deepEqual(original, { costUsd: 0.25, tokens: 150, input: 10, output: 20, cacheRead: 30,
    cacheWrite: 90, thinking: 60, records: 1, sessions: 1 });
  upsertRecord(db, rec);
  assert.deepEqual(totals(db, start, end), original);
  const moved = { ...rec, ts_ms: rec.ts_ms + 86400000, tool: 'pi', account: 'other', model: 'other',
    session_id: 's2', input: 100, cost_usd: 0.5, day: 'ignored' };
  upsertRecord(db, moved);
  assert.equal(totals(db, localDay(rec.ts_ms), localDay(moved.ts_ms)).records, 0);
  const groups = snapshot(db);
  assert.equal(groups.daily.length, 1);
  assert.equal(groups.sessions.length, 1);
  assert.equal(groups.daily[0].day, localDay(moved.ts_ms));
  assert.equal(groups.daily[0].model, 'other');
  assert.equal(groups.sessions[0].session_id, 's2');
  assert.equal(totals(db, start, end).tokens, 240);
  assert.deepEqual(byTool(db, start, end)[0], { ...totals(db, start, end), tool: 'pi', account: 'other' });
  assert.equal(deleteRecordsForFile(db, file.id), 1);
  assert.deepEqual(snapshot(db), { daily: [], sessions: [] });
  assert.equal(totals(db, start, end).records, 0);
  assert.equal(totals(db, start, end).costUsd, 0);
});

test('range queries exclude thinking tokens and count distinct tool/account/session across days', t => {
  const { db } = tempDb(t);
  upsertRecord(db, base);
  upsertRecord(db, { ...base, id: 'r2', ts_ms: base.ts_ms + 86400000 });
  upsertRecord(db, { ...base, id: 'r3', tool: 'codex', cost_usd: 1 });
  upsertRecord(db, { ...base, id: 'r4', account: 'other', cost_usd: 2 });
  assert.equal(totals(db, start, end).sessions, 3);
  assert.equal(totals(db, start, end).tokens, 600);
  assert.equal(totals(db, start, end).thinking, 240);
  const rows = byTool(db, start, end);
  assert.deepEqual(rows.map(row => [row.tool, row.account, row.costUsd, row.sessions]),
    [['claude', 'other', 2, 1], ['codex', 'main', 1, 1], ['claude', 'main', 0.5, 1]]);
  assert.equal(totals(db, localDay(base.ts_ms), localDay(base.ts_ms + 86400000)).records, 3);
  assert.deepEqual(byTool(db, '2030-01-01', '2030-02-01'), []);
});

test('transaction rolls back records and aggregates, including nested helper calls and constraint failures', t => {
  const { db } = tempDb(t);
  upsertRecord(db, base);
  const before = snapshot(db);
  assert.throws(() => withTransaction(db, () => {
    upsertRecord(db, { ...base, input: 999 });
    throw new Error('abort');
  }), /abort/);
  assert.deepEqual(snapshot(db), before);
  assert.equal(db.prepare('SELECT input FROM records').get().input, 10);
  assert.throws(() => upsertRecord(db, { ...base, file_id: 999 }), /FOREIGN KEY/);
  assert.deepEqual(snapshot(db), before);
  withTransaction(db, () => {
    assert.throws(() => upsertRecord(db, { ...base, file_id: 999 }), /FOREIGN KEY/);
    upsertRecord(db, { ...base, id: 'valid' });
  });
  assert.equal(totals(db, start, end).records, 2);
});

test('file state preserves partial updates and markMissing retains records', t => {
  const { db } = tempDb(t);
  const file = upsertFile(db, { tool: 'pi', path: 'C:\\logs\\pi.jsonl', identity: 'pi', offset: 80,
    size: 90, state_json: '{"model":"x"}' });
  const updated = upsertFile(db, { path: file.path, line_no: 3 });
  assert.equal(updated.id, file.id);
  assert.equal(updated.offset, 80);
  assert.equal(updated.state_json, file.state_json);
  upsertRecord(db, { ...base, file_id: file.id });
  markMissing(db, [file.id, 123456]);
  assert.equal(getFile(db, file.path).missing, 1);
  assert.equal(totals(db, start, end).records, 1);
  markMissing(db, []);
});

test('fixed-seed 2000-operation randomized upkeep matches SQL aggregate rebuilds', t => {
  const { db } = tempDb(t);
  const files = Array.from({ length: 5 }, (_, i) => upsertFile(db,
    { path: `file${i}`, tool: 'pi', identity: `identity${i}` }).id);
  let seed = 0x12345678;
  const random = max => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) % max;
  };
  for (let i = 0; i < 2000; i++) {
    if (random(10) === 0) deleteRecordsForFile(db, files[random(files.length)]);
    else upsertRecord(db, { ...base, id: `r${random(200)}`, ts_ms: base.ts_ms + random(6) * 86400000,
      tool: ['claude', 'codex', 'grok', 'pi'][random(4)], account: `a${random(3)}`, model: `m${random(4)}`,
      session_id: `s${random(20)}`, input: random(1000), output: random(1000), cache_read: random(1000),
      cache_write_5m: random(1000), cache_write_1h: random(1000), thinking: random(1000),
      cost_usd: random(100) / 8, file_id: files[random(files.length)] });
    if (i % 100 === 99) {
      const incremental = snapshot(db);
      rebuildAggregates(db);
      assert.deepEqual(snapshot(db), incremental, `operation ${i + 1}`);
    }
  }
});

test('rebuild repairs stored days using the current local zone', t => {
  const { db } = tempDb(t);
  upsertRecord(db, base);
  db.exec("UPDATE records SET day='1900-01-01'; DELETE FROM daily; DELETE FROM day_sessions");
  rebuildAggregates(db);
  assert.equal(db.prepare('SELECT day FROM records').get().day, localDay(base.ts_ms));
  assert.equal(totals(db, start, end).records, 1);
});
