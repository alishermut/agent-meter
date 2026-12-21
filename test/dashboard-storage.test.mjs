import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLECTOR_NODE_FLAGS } from '../collector/lib/launch.mjs';
import { openDb, upsertFile, upsertRecord, deleteRecordsForFile, rebuildAggregates } from '../collector/lib/db.mjs';
import { repriceAll } from '../collector/lib/cost.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function database(t) {
  const dir = fs.mkdtempSync(path.join(root, '.dashboard-storage-')), file = path.join(dir, 'usage.db');
  t.after(() => { assert.equal(path.dirname(dir), path.resolve(root)); fs.rmSync(dir, { recursive: true, force: true }); });
  return file;
}
test('collector launch flags match the widget mirror without compiling or launching an exe', () => {
  const code = fs.readFileSync(path.join(root, 'widget', 'Runner.cs'), 'utf8');
  const declaration = /string flags = ([\s\S]*?);/.exec(code)[1];
  const flags = [...declaration.matchAll(/"([^"]*)"/g)].map(match => match[1]).join('').trim().split(/\s+/);
  assert.deepEqual(flags, COLLECTOR_NODE_FLAGS);
  assert.equal(Object.isFrozen(COLLECTOR_NODE_FLAGS), true);
});
test('migration 2 backfills model sessions and unknown counts once; updates and deletes keep them exact', t => {
  const file = database(t);
  let db = openDb(file);
  const source = upsertFile(db, { path: path.join(path.dirname(file), 'source.jsonl'), tool: 'pi', identity: 'source' });
  const record = { id: 'r', ts_ms: Date.parse('2026-11-01T12:00:00Z'), tool: 'pi', account: '', model: 'auto',
    session_id: 's', file_id: source.id, input: 10, cost_source: 'unknown' };
  upsertRecord(db, record);
  // Emulate a pre-M10 database, keeping its original records and aggregates.
  db.exec("DROP TABLE day_model_sessions; DROP INDEX idx_records_session_range; UPDATE meta SET value='1' WHERE key='schema_version';");
  db.close(); db = openDb(file);
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '3');
    assert.equal(db.prepare('SELECT unknown_records FROM day_model_sessions').get().unknown_records, 1);
    upsertRecord(db, { ...record, model: 'priced', session_id: 'new', cost_source: 'pricing', ts_ms: record.ts_ms + 86400000 });
    const before = db.prepare('SELECT * FROM day_model_sessions').all();
    assert.equal(before.length, 1); assert.equal(before[0].unknown_records, 0); assert.equal(before[0].session_id, 'new');
    rebuildAggregates(db); assert.deepEqual(db.prepare('SELECT * FROM day_model_sessions').all(), before);
    assert.equal(deleteRecordsForFile(db, source.id), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_model_sessions').get().n, 0);
  } finally { db.close(); }
  db = openDb(file);
  try { assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '3'); }
  finally { db.close(); }
});

test('repricing updates unknown-model aggregate counts while preserving reported records', t => {
  const db = openDb(database(t));
  try {
    const base = { ts_ms: Date.parse('2026-11-01T12:00:00Z'), tool: 'pi', model: 'auto', session_id: 'same', input: 1000000 };
    upsertRecord(db, { ...base, id: 'unknown', cost_source: 'unknown' });
    upsertRecord(db, { ...base, id: 'reported', cost_source: 'reported', cost_usd: 7 });
    assert.equal(db.prepare('SELECT SUM(unknown_records) AS n FROM day_model_sessions').get().n, 1);
    repriceAll(db, { auto: { input: 1, output: 0 } });
    assert.equal(db.prepare('SELECT SUM(unknown_records) AS n FROM day_model_sessions').get().n, 0);
    repriceAll(db, {});
    assert.equal(db.prepare('SELECT SUM(unknown_records) AS n FROM day_model_sessions').get().n, 1);
    assert.equal(db.prepare("SELECT cost_usd FROM records WHERE id='reported'").get().cost_usd, 7);
  } finally { db.close(); }
});
