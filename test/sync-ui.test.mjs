import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { segmentKey } from '../dashboard/public/segmented.js';
import { runSync, syncFailureMessage, readJson } from '../collector/lib/sync.mjs';
import { runCommand } from '../collector/lib/cli.mjs';
import { workspace, machine, withDb, now, fakeRegistry } from './sync-helpers.mjs';
import { COLLECTOR_NODE_FLAGS } from '../collector/lib/launch.mjs';
import { rebuildAggregates } from '../collector/lib/db.mjs';

test('shared segmented keyboard navigation wraps and supports both axes and endpoints', () => {
  assert.equal(segmentKey(0, 3, 'ArrowLeft'), 2); assert.equal(segmentKey(2, 3, 'ArrowRight'), 0);
  assert.equal(segmentKey(0, 4, 'ArrowUp'), 3); assert.equal(segmentKey(0, 4, 'ArrowDown'), 1);
  assert.equal(segmentKey(1, 4, 'Home'), 0); assert.equal(segmentKey(0, 4, 'End'), 3);
});
test('hub and collector mirror the same heap flags and keep WebAssembly available for fetch', () => {
  const source = fs.readFileSync(new URL('../widget/HubRetry.cs', import.meta.url), 'utf8');
  const declaration = /NodeFlags = ([\s\S]*?);/.exec(source)[1];
  assert.deepEqual([...declaration.matchAll(/"([^"]*)"/g)].map(m => m[1]).join('').trim().split(/\s+/), COLLECTOR_NODE_FLAGS);
  assert.ok(!COLLECTOR_NODE_FLAGS.includes('--lite-mode'));
});
test('spoke failures expose only safe, distinct UI messages', async t => {
  const root = workspace(t), f = machine(root, 'Laptop', 'd-local', undefined, 'spoke');
  const file = path.join(f.data, 'config.json');
  const setUp = () => fs.writeFileSync(file, JSON.stringify({ deviceName: 'Laptop', sync: { role: 'spoke', hub: 'http://127.0.0.1:1' } }));
  const run = fetch => runSync({ env: f.env, home: f.home, now, execFile: fakeRegistry, fetch });
  setUp();
  for (const [status, expected] of [[401, 'Wrong token'], [403, 'Hub refused'], [500, 'Hub error'], [404, 'Hub error']]) {
    const result = await run(async () => ({ ok: false, status })); assert.equal(result.message, expected);
    assert.equal(readJson(path.join(f.data, 'summary.json')).sync.message, expected);
  }
  assert.equal((await run(async () => { throw new TypeError('untrusted details'); })).message, 'Hub offline');
  assert.equal((await run(async () => ({ ok: true, json: async () => { throw new SyntaxError('untrusted body'); } }))).message, 'Sync failed');
  assert.equal((await run(async () => ({ ok: true, json: async () => { throw new TypeError('interrupted stream'); } }))).message, 'Hub offline');
  fs.writeFileSync(file, '{}'); assert.equal((await run()).message, 'Not set up');
  fs.writeFileSync(file, JSON.stringify({ sync: { role: 'spoke' } })); assert.equal((await run()).message, 'Not set up');
  setUp(); fs.rmSync(path.join(f.data, 'sync-token')); assert.equal((await run()).message, 'Not set up');
  assert.equal(syncFailureMessage(new Error('untrusted body')), 'Sync failed');
});
test('first collect push sends 50,000 revisions in ten bounded pages and records its final peak RSS', async t => {
  const root = workspace(t), f = machine(root, 'Laptop', 'd-local', undefined, 'spoke');
  fs.writeFileSync(path.join(f.data, 'config.json'), JSON.stringify({ deviceName: 'Laptop', sync: { role: 'spoke', hub: 'http://127.0.0.1:1' } }));
  withDb(f, db => {
    db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<50000)
      INSERT INTO records(id,ts_ms,day,tool,model,session_id,input,device,rev)
      SELECT 'row-'||x,${now},'2026-11-09','pi','auto','s-'||x,1,'d-local',x FROM n;
      INSERT OR REPLACE INTO meta VALUES('next_rev','50001')`);
    rebuildAggregates(db);
  });
  let pages = 0, transferred = 0, ack = 0;
  const fetch = async (_url, options) => {
    const request = JSON.parse(options.body); assert.equal(request.push.after, ack);
    assert.ok(request.push.changes.length <= 5000); assert.equal(request.push.changes.length, 5000);
    transferred += request.push.changes.length; pages++; ack = request.push.upTo;
    return { ok: true, json: async () => ({ protocol: 1, hub: { id: 'd-hub', name: 'Desktop' }, nowMs: now,
      pushAck: ack, resendFrom: null, pull: { changes: [], cursors: {}, more: false }, devices: [], limits: {}, accounts: {} }) };
  };
  const output = [];
  assert.equal(await runCommand(['collect', '--home', f.home], { env: f.env, home: f.home, now,
    fetch, execFile: fakeRegistry, stdout: { write(line) { output.push(line); } }, stderr: { write() {} } }), 0);
  assert.equal(pages, 10); assert.equal(transferred, 50000);
  const summary = readJson(path.join(f.data, 'summary.json'));
  assert.equal(summary.sync.pendingPush, 0); assert.equal(summary.sync.ok, true);
  assert.equal(summary.sync.pushBatches, 10); assert.equal(summary.sync.maxPushPage, 5000);
  assert.ok(summary.lastRun.maxRssMb > 0);
  assert.equal(summary.ranges.today.tokens, 50000);
  assert.equal(output.length, 1); assert.equal(JSON.parse(output[0]).maxRssMb, summary.lastRun.maxRssMb);
});
