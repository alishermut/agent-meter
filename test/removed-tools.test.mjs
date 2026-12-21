import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getMeta, upsertRecord, upsertFile, purgeRemovedTools, localDay, REMOVED_TOOLS, REMOVED_LIMITS } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';
import { localChanges } from '../collector/lib/sync.mjs';
import { record, now } from './sync-helpers.mjs';

function memory(t, id) {
  const db = openDb(':memory:'); t.after(() => db.close()); ensureLocalDevice(db, { id, name: id, now }); return db;
}

test('Removed tools: own records go once, as synced deletions; other tools and other machines stay', t => {
  const db = memory(t, 'd-local');
  const file = upsertFile(db, { tool: 'antigravity', path: 'transcript.jsonl', identity: 'agy' });
  for (let i = 0; i < 3; i++) upsertRecord(db, { ...record(`agy-${i}`, 100), tool: 'antigravity', account: '', file_id: file.id });
  upsertRecord(db, record('claude-1', 7));
  upsertRecord(db, { ...record('agy-remote', 50), tool: 'antigravity', device: 'd-other', rev: 1 }, { remote: true });
  const day = localDay(now);
  const daily = () => db.prepare("SELECT tool, device, SUM(input) AS input FROM daily WHERE day=? GROUP BY tool, device ORDER BY tool, device").all(day).map(r => ({ ...r }));

  assert.equal(purgeRemovedTools(db, ['antigravity']), 3);
  assert.deepEqual(db.prepare('SELECT id FROM records ORDER BY id').all().map(r => r.id), ['agy-remote', 'claude-1']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files WHERE tool='antigravity'").get().n, 0);
  // The deletions travel to the hub like any other: one tombstone each, with new revisions.
  assert.deepEqual(localChanges(db).filter(c => c.op === 'delete').map(c => c.id).sort(), ['agy-0', 'agy-1', 'agy-2']);
  // Aggregates follow: only the other machine's (not yet purged) record is left for the tool.
  assert.deepEqual(daily().filter(r => r.tool === 'antigravity'), [{ tool: 'antigravity', device: 'd-other', input: 50 }]);
  assert.deepEqual(JSON.parse(getMeta(db, 'purged_tools')), ['antigravity']);

  // Once only: later records are not touched again by the same purge.
  upsertRecord(db, { ...record('agy-late', 5), tool: 'antigravity', account: '' });
  assert.equal(purgeRemovedTools(db, ['antigravity']), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records WHERE id='agy-late'").get().n, 1);
  // A tool added to the list later is purged on its own run.
  upsertRecord(db, { ...record('old-1', 5), tool: 'oldtool', account: '' });
  assert.equal(purgeRemovedTools(db, ['antigravity', 'oldtool']), 1);
  assert.deepEqual(JSON.parse(getMeta(db, 'purged_tools')), ['antigravity', 'oldtool']);
});

test('Limit cards of removed tools from older machines are dropped', async () => {
  const { combineLimits } = await import('../collector/lib/sync.mjs');
  const card = (id, source) => ({ id, source, status: 'ok', asOfMs: 1, lastGoodAtMs: 1, windows: [] });
  const merged = combineLimits({ version: 1, accounts: [card('codex', 'codex')] }, { b: { accounts: [card('antigravity', 'antigravity'), card('grok', 'grok')] } },
    [{ id: 'a', name: 'Desktop', local: true }, { id: 'b', name: 'Laptop' }]);
  assert.deepEqual(merged.accounts.map(a => a.id), ['codex', 'grok']);
});

test('Antigravity is counted again: nothing is purged by default, its limits stay off', t => {
  assert.deepEqual(REMOVED_TOOLS, []);
  assert.deepEqual(REMOVED_LIMITS, ['antigravity']);
  const db = memory(t, 'd-local');
  upsertRecord(db, { ...record('agy-new', 9), tool: 'antigravity', account: '' });
  assert.equal(purgeRemovedTools(db), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records WHERE tool='antigravity'").get().n, 1);
});
