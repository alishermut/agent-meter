import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, getMeta, upsertFile, upsertRecord, deleteRecord, deleteRecordsForFile, totals } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';
import { localChanges, applyRemoteChanges, getCursor, setCursor, pendingPush } from '../collector/lib/sync.mjs';
import { workspace, record, now, v2Fixture } from './sync-helpers.mjs';

test('changing local file provenance preserves the revision and updates ownership for later tombstones', () => {
  const local = openDb(':memory:'), peer = openDb(':memory:');
  try {
    ensureLocalDevice(local, { id: 'd-local', name: 'Local', now });
    ensureLocalDevice(peer, { id: 'd-peer', name: 'Peer', now });
    const first = upsertFile(local, { tool: 'claude', path: 'first log.jsonl', identity: 'log' });
    const copy = upsertFile(local, { tool: 'claude', path: 'copied log.jsonl', identity: 'log' });
    const rec = { ...record(), file_id: first.id, line_no: 1 };
    upsertRecord(local, rec);
    const before = localChanges(local), next = getMeta(local, 'next_rev');
    applyRemoteChanges(peer, 'd-local', before);
    setCursor(local, 'hub', 'd-local', before[0].rev);

    assert.equal(upsertRecord(local, { ...rec, file_id: copy.id, line_no: 19 }), false);
    assert.deepEqual(localChanges(local), before);
    assert.equal(getMeta(local, 'next_rev'), next);
    assert.equal(pendingPush(local), 0);
    const stored = local.prepare('SELECT file_id,line_no FROM records').get();
    assert.deepEqual({ ...stored }, { file_id: copy.id, line_no: 19 });
    assert.equal(deleteRecordsForFile(local, first.id), 0);
    assert.equal(deleteRecordsForFile(local, copy.id), 1);
    const deleted = localChanges(local, before[0].rev);
    assert.equal(deleted.length, 1);
    assert.equal(deleted[0].op, 'delete');
    assert.equal(deleted[0].rev, before[0].rev + 1);
    applyRemoteChanges(peer, 'd-local', deleted);
    assert.equal(totals(peer, '2026-01-01', '2027-01-01').records, 0);
  } finally { local.close(); peer.close(); }
});

test('provenance updates retain foreign-key validation and real usage changes still allocate revisions', () => {
  const db = openDb(':memory:');
  try {
    ensureLocalDevice(db, { id: 'd-local', name: 'Local', now });
    const file = upsertFile(db, { tool: 'claude', path: 'log.jsonl', identity: 'log' });
    const rec = { ...record(), file_id: file.id };
    upsertRecord(db, rec);
    const before = localChanges(db), next = getMeta(db, 'next_rev');
    assert.throws(() => upsertRecord(db, { ...rec, file_id: file.id + 1 }), /FOREIGN KEY/);
    assert.deepEqual(localChanges(db), before);
    assert.equal(getMeta(db, 'next_rev'), next);
    assert.equal(db.prepare('SELECT file_id FROM records').get().file_id, file.id);
    upsertRecord(db, { ...rec, input: rec.input + 1 });
    assert.equal(localChanges(db)[0].rev, before[0].rev + 1);
  } finally { db.close(); }
});

test('migration replay preserves revisions, tombstones, devices, cursors and limits while rebuilding device aggregates', t => {
  const root = workspace(t), file = path.join(root, 'replay.db');
  let db = openDb(file);
  try {
    ensureLocalDevice(db, { id: 'd-local', name: 'Local', now });
    upsertRecord(db, record('local', 5));
    upsertRecord(db, record('deleted', 8));
    deleteRecord(db, 'deleted');
    const origin = openDb(':memory:');
    try {
      ensureLocalDevice(origin, { id: 'd-origin', name: 'Origin', now });
      upsertRecord(origin, { ...record('remote', 7), cost_source: 'unknown' });
      applyRemoteChanges(db, 'd-origin', localChanges(origin));
    } finally { origin.close(); }
    db.prepare('INSERT INTO devices(id,name,local,skew_ms) VALUES(?,?,0,?)').run('d-origin', 'Origin', 300);
    db.prepare('INSERT INTO device_limits(device,json,received_ms,skew_ms) VALUES(?,?,?,?)')
      .run('d-origin', JSON.stringify({ version: 1, accounts: [] }), now, 300);
    setCursor(db, 'hub', 'd-local', 1);
    const tables = ['records', 'tombstones', 'devices', 'sync_cursors', 'device_limits'];
    const snapshot = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot(), next = getMeta(db, 'next_rev');
    for (const version of [2, 1]) {
      if (version === 1) db.exec('DROP TABLE day_model_sessions; DROP INDEX idx_records_session_range');
      db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(String(version));
      db.close(); db = openDb(file);
      assert.equal(getMeta(db, 'schema_version'), '3');
      assert.equal(getMeta(db, 'next_rev'), next);
      assert.deepEqual(snapshot(), before);
      assert.equal(getCursor(db, 'hub', 'd-local'), 1);
      assert.equal(totals(db, '2026-01-01', '2027-01-01').tokens, 12);
      assert.equal(totals(db, '2026-01-01', '2027-01-01', { device: 'd-origin' }).tokens, 7);
      assert.equal(db.prepare("SELECT unknown_records FROM day_model_sessions WHERE device='d-origin'").get().unknown_records, 1);
    }
  } finally { db.close(); }
});

test('migration finishes an existing device column without a revision column', t => {
  const root = workspace(t), file = path.join(root, 'partial.db');
  v2Fixture(file);
  const old = new DatabaseSync(file);
  try { old.exec("ALTER TABLE records ADD COLUMN device TEXT NOT NULL DEFAULT ''; UPDATE records SET device='d-imported'"); }
  finally { old.close(); }
  const db = openDb(file);
  try {
    assert.equal(getMeta(db, 'schema_version'), '3');
    assert.equal(db.prepare('SELECT device,rev FROM records').get().device, 'd-imported');
    assert.equal(totals(db, '2026-01-01', '2027-01-01', { device: 'd-imported' }).tokens, 17);
  } finally { db.close(); }
});
