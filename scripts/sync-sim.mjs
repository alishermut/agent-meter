import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { openDb, totals, getMeta, upsertRecord, withTransaction } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';
import { startHub } from '../collector/lib/hub.mjs';
import { runSync, readJson, localChanges, applyRemoteChanges } from '../collector/lib/sync.mjs';
import { runCommand } from '../collector/lib/cli.mjs';

const NOW = Date.parse('2026-11-09T10:00:00Z');
const fakeRegistry = () => 'MachineGuid REG_SZ 01234567-89ab-cdef-0123-456789abcdef';
const quiet = { write() {} };
function withDb(machine, fn) {
  const db = openDb(path.join(machine.data, 'usage.db'));
  try { return fn(db); } finally { db.close(); }
}
function machine(root, name, id, token, role) {
  const data = path.join(root, name + ' Data'), home = path.join(root, name + ' User Home');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  const env = { AIUM_DATA_DIR: data, AIUM_HOME: home, USERPROFILE: home, HOME: home, USERNAME: name,
    CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: '', PATH: '' };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ deviceName: name, sync: { role } }));
  fs.writeFileSync(path.join(data, 'sync-token'), token);
  const result = { id, data, home, env };
  withDb(result, db => ensureLocalDevice(db, { id, name, now: NOW }));
  return result;
}
function addLog(machine, id) {
  const line = JSON.parse(fs.readFileSync(new URL('../test/fixtures/claude/basic.jsonl', import.meta.url), 'utf8').split('\n')[0]);
  line.message.id = id; line.sessionId = id; line.timestamp = new Date(NOW).toISOString();
  const folder = path.join(machine.home, '.claude', 'projects', 'fixture project');
  fs.mkdirSync(folder, { recursive: true });
  fs.appendFileSync(path.join(folder, 'session.jsonl'), JSON.stringify(line) + '\n');
}
async function collect(machine, now = NOW) {
  const code = await runCommand(['collect', '--quiet', '--home', machine.home], {
    env: machine.env, home: machine.home, now, execFile: fakeRegistry, stdout: quiet, stderr: quiet, budgetMs: 5000 });
  assert.equal(code, 0, 'collect must succeed, including when sync is offline');
}
function hubUrl(hub) { return `http://127.0.0.1:${hub.port}`; }
function configureSpoke(machine, hub) {
  const file = path.join(machine.data, 'config.json'), config = readJson(file);
  config.sync.hub = hubUrl(hub); fs.writeFileSync(file, JSON.stringify(config));
}
const snapshot = machine => withDb(machine, db => totals(db, '2026-01-01', '2027-01-01'));
function check(machine, records) {
  const values = snapshot(machine);
  assert.equal(values.tokens, records * 153000); assert.equal(values.sessions, records); assert.equal(values.records, records);
}

export async function runSimulation({ print = true, root: suppliedRoot } = {}) {
  const root = suppliedRoot ?? fs.mkdtempSync(path.join(process.cwd(), '.sync simulation '));
  const results = [], token = randomBytes(32).toString('base64url');
  const desktop = machine(root, 'Desktop', 'd-z-desktop', token, 'hub');
  const laptop = machine(root, 'Laptop', 'd-a-laptop', token, 'spoke');
  let hub;
  const step = (name, records, detail = '') => { results.push({ step: name, records, tokens: records * 153000, result: 'ok', detail }); };
  const sync = (now = NOW, fetch) => runSync({ env: laptop.env, home: laptop.home, now, fetch, budgetMs: 10000, execFile: fakeRegistry });
  try {
    hub = await startHub({ env: desktop.env, listen: '127.0.0.1', port: 0, now: NOW, execFile: fakeRegistry });
    configureSpoke(laptop, hub);
    addLog(desktop, 'desktop-first'); addLog(laptop, 'laptop-first');
    await collect(desktop); await collect(laptop); check(desktop, 2); check(laptop, 2);
    for (const m of [desktop, laptop]) withDb(m, db => {
      for (const id of [desktop.id, laptop.id]) {
        const own = totals(db, '2026-01-01', '2027-01-01', { device: id });
        assert.equal(own.tokens, 153000); assert.equal(own.sessions, 1);
      }
    });
    step('a. collect and sync', 2);
    const unchanged = await sync(); assert.equal(unchanged.ok, true);
    assert.equal(unchanged.pushed, 0); assert.equal(unchanged.pulled, 0); check(desktop, 2); check(laptop, 2);
    step('b. no changes', 2, '0 transferred');
    await hub.close(); hub = undefined;
    addLog(desktop, 'desktop-offline'); addLog(laptop, 'laptop-offline');
    await collect(desktop); await collect(laptop);
    const offline = readJson(path.join(laptop.data, 'summary.json'));
    assert.equal(offline.sync.ok, false); assert.ok(offline.sync.pendingPush > 0);
    check(desktop, 3); check(laptop, 3);
    // This checkpoint contains all desktop-owned rows, but an older spoke ack.
    const oldCopy = path.join(root, 'older hub.db');
    withDb(desktop, db => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'));
    fs.copyFileSync(path.join(desktop.data, 'usage.db'), oldCopy);
    step('c. offline collect', 3, `pending ${offline.sync.pendingPush}`);
    hub = await startHub({ env: desktop.env, listen: '127.0.0.1', port: 0, now: NOW, execFile: fakeRegistry });
    configureSpoke(laptop, hub);
    const start = performance.now(), caught = await sync(), elapsed = performance.now() - start;
    assert.equal(caught.ok, true); assert.equal(caught.pendingPush, 0); check(desktop, 4); check(laptop, 4);
    step('d. catch up', 4);
    addLog(desktop, 'copied-message'); addLog(laptop, 'copied-message');
    await collect(desktop); await collect(laptop); check(desktop, 5); check(laptop, 5);
    withDb(desktop, db => assert.equal(totals(db, '2026-01-01', '2027-01-01', { device: laptop.id }).records, 3));
    step('e. copied log', 5);
    const skewed = await sync(NOW + 600000); assert.equal(skewed.ok, true); check(desktop, 5); check(laptop, 5);
    withDb(desktop, db => assert.equal(db.prepare('SELECT skew_ms FROM devices WHERE id=?').get(laptop.id).skew_ms, -600000));
    const summary = readJson(path.join(laptop.data, 'summary.json'));
    assert.ok(summary.warnings.some(w => /Clock skew/.test(w)));
    step('f. clock +10 min', 5);
    const before = snapshot(desktop), wrong = randomBytes(32).toString('base64url');
    fs.writeFileSync(path.join(laptop.data, 'sync-token'), wrong);
    const denied = await sync(); assert.equal(denied.ok, false); assert.equal(denied.message, 'Wrong token');
    assert.deepEqual(snapshot(desktop), before); check(laptop, 5);
    fs.writeFileSync(path.join(laptop.data, 'sync-token'), token); step('g. wrong token', 5, '401, DB unchanged');
    await hub.close(); hub = undefined;
    const target = path.join(desktop.data, 'usage.db');
    for (const suffix of ['-wal', '-shm']) fs.rmSync(target + suffix, { force: true });
    fs.copyFileSync(oldCopy, target);
    hub = await startHub({ env: desktop.env, listen: '127.0.0.1', port: 0, now: NOW, execFile: fakeRegistry });
    configureSpoke(laptop, hub);
    let rewound = false;
    const inspectFetch = async (...args) => {
      const response = await fetch(...args); const body = await response.clone().json();
      if (body.resendFrom !== null && body.resendFrom !== undefined) rewound = true;
      return response;
    };
    const restored = await sync(NOW, inspectFetch);
    assert.equal(restored.ok, true); assert.equal(rewound, true); assert.equal(restored.pendingPush, 0);
    check(desktop, 5); check(laptop, 5); step('h. restore older hub', 5, 'resendFrom observed');
    // A larger in-process protocol batch provides a useful throughput sample.
    const a = openDb(':memory:'), b = openDb(':memory:');
    let recordsPerSecond;
    try {
      ensureLocalDevice(a, { id: 'd-speed-a', name: 'A' }); ensureLocalDevice(b, { id: 'd-speed-b', name: 'B' });
      withTransaction(a, () => { for (let i = 0; i < 5000; i++) upsertRecord(a, { id: `speed-${i}`, ts_ms: NOW, tool: 'pi', model: 'm', session_id: `s${i}`, input: 1 }); });
      const payload = JSON.parse(JSON.stringify(localChanges(a))), startBatch = performance.now();
      applyRemoteChanges(b, 'd-speed-a', payload);
      recordsPerSecond = Math.round(5000 / ((performance.now() - startBatch) / 1000));
      assert.equal(totals(b, '2026-01-01', '2027-01-01').tokens, 5000);
    } finally { a.close(); b.close(); }
    const throughput = { httpRecordsPerSecond: Math.round((caught.pushed + caught.pulled) / (elapsed / 1000)), batchRecordsPerSecond: recordsPerSecond };
    if (print) { console.table(results); console.log('Sync throughput:', JSON.stringify(throughput)); }
    return { results, throughput };
  } finally {
    await hub?.close();
    if (!suppliedRoot) fs.rmSync(root, { recursive: true, force: true });
  }
}

export function measureMigration({ count = 200000, print = true } = {}) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.sync migration '));
  const fixture = path.join(root, 'large v2 fixture.db'), copy = path.join(root, 'migration copy.db');
  let db;
  try {
    db = new DatabaseSync(fixture);
    db.exec(fs.readFileSync(new URL('../test/fixtures/sync/v2.sql', import.meta.url), 'utf8'));
    db.exec('DELETE FROM records; DELETE FROM daily; DELETE FROM day_sessions; DELETE FROM day_model_sessions; BEGIN');
    const insert = db.prepare(`INSERT INTO records(id,ts_ms,day,tool,account,model,session_id,input,output)
      VALUES(?,?,'2026-11-09','claude','claude-code','fixture-model',?,1000,2000)`);
    for (let i = 0; i < count; i++) insert.run(`r${i}`, NOW, `s${Math.floor(i / 10)}`);
    db.exec(`INSERT INTO daily SELECT day,tool,account,model,SUM(input),SUM(output),0,0,0,0,COUNT(*) FROM records GROUP BY day,tool,account,model;
      INSERT INTO day_sessions SELECT day,tool,account,session_id,COUNT(*) FROM records GROUP BY day,tool,account,session_id;
      INSERT INTO day_model_sessions SELECT day,tool,account,model,session_id,COUNT(*),0 FROM records GROUP BY day,tool,account,model,session_id; COMMIT;`);
    db.close(); db = null;
    fs.copyFileSync(fixture, copy); const bytesBefore = fs.statSync(copy).size, started = performance.now();
    db = openDb(copy); ensureLocalDevice(db, { id: 'd-benchmark', name: 'Benchmark', now: NOW });
    const migrationMs = Math.round(performance.now() - started);
    assert.equal(Number(getMeta(db, 'schema_version')), 3); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, count);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); db = null;
    const bytesAfter = fs.statSync(copy).size;
    const result = { records: count, migrationMs, bytesBefore, bytesAfter, bytesChange: bytesAfter - bytesBefore };
    if (print) console.log('Migration:', JSON.stringify(result)); return result;
  } finally { db?.close(); fs.rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await runSimulation(); measureMigration(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
