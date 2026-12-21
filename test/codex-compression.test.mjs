import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { discoverCodex } from '../collector/parsers/codex.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile, totals } from '../collector/lib/db.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { tempDir, tempDb, root } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const uuid = '12345678-1234-4321-abcd-123456789abc';
const name = `rollout-2026-10-23T12-00-00-${uuid}.jsonl`;
function setup(t) {
  const home = tempDir(t);
  const directory = path.join(home, '.codex', 'sessions', '2026', '10', '23');
  fs.mkdirSync(directory, { recursive: true });
  const content = fs.readFileSync(path.join(root, 'test', 'fixtures', 'codex', 'session.jsonl'));
  return { home, plain: path.join(directory, name), compressed: path.join(directory, name + '.zst'), content };
}
const sources = home => discoverCodex({ home, env: {}, table });
const summary = db => totals(db, '2026-01-01', '2027-01-01');
const records = db => db.prepare('SELECT * FROM records ORDER BY id').all();

test('Codex discovers and reads compressed rollouts nested under sessions/YYYY/MM/DD', t => {
  const { db } = tempDb(t), fixture = setup(t);
  fs.writeFileSync(fixture.compressed, zstdCompressSync(fixture.content));
  const found = sources(fixture.home);
  assert.deepEqual(found[0].files, [fixture.compressed]);
  assert.equal(found[0].identityOf(fixture.compressed), uuid);
  const stats = scanSources(db, found);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.filesRead, 1);
  assert.equal(summary(db).records, 2);
  assert.equal(summary(db).sessions, 1);
  assert.ok(records(db).every(record => record.session_id === uuid));
});

test('compressing a rollout in place after deleting the plain file preserves every record and the file row', t => {
  const { db } = tempDb(t), fixture = setup(t);
  fs.writeFileSync(fixture.plain, fixture.content);
  scanSources(db, sources(fixture.home));
  const beforeRecords = records(db), beforeTotals = summary(db), fileId = getFile(db, fixture.plain).id;
  fs.writeFileSync(fixture.compressed, zstdCompressSync(fixture.content));
  fs.unlinkSync(fixture.plain);
  const stats = scanSources(db, sources(fixture.home));
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.filesRead, 1);
  assert.deepEqual(records(db), beforeRecords);
  assert.deepEqual(summary(db), beforeTotals);
  assert.equal(getFile(db, fixture.compressed).id, fileId);
  assert.equal(getFile(db, fixture.plain), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 1);
  assert.equal(scanSources(db, sources(fixture.home)).filesSkipped, 1);
});

test('plain and compressed rollouts coexisting in one sessions folder retain one set of records', t => {
  const { db } = tempDb(t), fixture = setup(t);
  fs.writeFileSync(fixture.plain, fixture.content);
  scanSources(db, sources(fixture.home));
  const beforeRecords = records(db).map(({ file_id, ...record }) => record), beforeTotals = summary(db);
  fs.writeFileSync(fixture.compressed, zstdCompressSync(fixture.content));
  const found = sources(fixture.home);
  assert.deepEqual(found[0].files, [fixture.plain, fixture.compressed]);
  assert.equal(found[0].identityOf(fixture.plain), found[0].identityOf(fixture.compressed));
  const stats = scanSources(db, found);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.filesSkipped, 1);
  assert.equal(stats.filesRead, 1);
  assert.deepEqual(records(db).map(({ file_id, ...record }) => record), beforeRecords);
  assert.deepEqual(summary(db), beforeTotals);
  assert.equal(summary(db).records, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 2);
  assert.equal(scanSources(db, sources(fixture.home)).filesSkipped, 2);
  const { db: fresh } = tempDb(t);
  const freshStats = scanSources(fresh, sources(fixture.home));
  assert.deepEqual(freshStats.errors, []);
  assert.equal(freshStats.filesRead, 2);
  assert.deepEqual(records(fresh).map(({ file_id, ...record }) => record), beforeRecords);
  assert.deepEqual(summary(fresh), beforeTotals);
});
