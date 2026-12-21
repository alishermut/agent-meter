// Own child processes, fixture homes, loopback only. Never inspects real usage data.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, upsertRecord, withTransaction, rebuildAggregates } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';
import { runCommand } from '../collector/collector.mjs';
import { localChanges, readJson } from '../collector/lib/sync.mjs';
import { COLLECTOR_NODE_FLAGS } from '../collector/lib/launch.mjs';

const mode = process.argv[2], suppliedRoot = process.argv[3];
if (mode === 'hub-child') {
  const input = new PassThrough();
  const metrics = () => fs.writeFileSync(path.join(suppliedRoot, 'hub-memory.json'), JSON.stringify({ pid: process.pid, rssMb: process.memoryUsage().rss / 1048576 }));
  const tick = setInterval(() => { metrics(); if (fs.existsSync(path.join(suppliedRoot, 'stop-hub'))) input.end(); }, 250);
  try {
    await runCommand(['hub', '--quiet'], { env: process.env, listen: '127.0.0.1', port: 0, stdin: input,
      stdout: { write(text) { const match = /127\.0\.0\.1:(\d+)/.exec(text); if (match) fs.writeFileSync(path.join(suppliedRoot, 'hub-ready.json'), JSON.stringify({ port: Number(match[1]) })); } } });
  } finally { clearInterval(tick); }
} else if (mode === 'collect-child') {
  process.exitCode = await runCommand(['collect', '--quiet', '--home', process.env.AIUM_HOME]);
} else {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.sync memory '));
  const children = [], token = randomBytes(32).toString('base64url');
  const create = (name, id, role) => {
    const data = path.join(root, name + ' Data'), home = path.join(root, name + ' User Home');
    fs.mkdirSync(data); fs.mkdirSync(home);
    const env = { AIUM_DATA_DIR: data, AIUM_HOME: home, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: '' };
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ deviceName: name, sync: { role } }));
    fs.writeFileSync(path.join(data, 'sync-token'), token);
    const db = openDb(path.join(data, 'usage.db')); ensureLocalDevice(db, { id, name }); db.close();
    return { data, home, env };
  };
  const launch = (childMode, env) => {
    // File handles avoid IPC/overlapped pipes; never read an account CLI or user process.
    const fd = fs.openSync(path.join(root, childMode + '.log'), 'w');
    let child;
    try { child = spawn(process.execPath, [...COLLECTOR_NODE_FLAGS, fileURLToPath(import.meta.url), childMode, root],
      { cwd: process.cwd(), env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', fd, fd] }); }
    finally { fs.closeSync(fd); }
    const ended = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); });
    ended.catch(() => {}); children.push({ child, ended }); return { child, ended };
  };
  const waitFor = async fn => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) { const result = fn(); if (result) return result; await delay(50); }
    throw new Error('Fixture process did not become ready');
  };
  try {
    const hub = create('Desktop', 'd-hub', 'hub'), spoke = create('Laptop', 'd-spoke', 'spoke');
    const h = launch('hub-child', hub.env);
    const ready = await Promise.race([waitFor(() => readJson(path.join(root, 'hub-ready.json'))), h.ended.then(() => { throw new Error('Hub child exited before readiness'); })]);
    await delay(1500);
    const idleRssMb = readJson(path.join(root, 'hub-memory.json')).rssMb;
    const source = openDb(':memory:'); let changes;
    try {
      ensureLocalDevice(source, { id: 'd-batch', name: 'Batch' });
      withTransaction(source, () => { for (let i = 0; i < 5000; i++) upsertRecord(source, { id: `batch-${i}`, ts_ms: Date.now(), tool: 'pi', model: 'auto', session_id: `s-${i}`, input: 1 }); });
      changes = localChanges(source);
    } finally { source.close(); }
    const response = await fetch(`http://127.0.0.1:${ready.port}/v1/sync`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 1, device: { id: 'd-batch', name: 'Batch' }, nowMs: Date.now(), push: { after: 0, upTo: 5000, changes }, pull: { cursors: {}, limit: 5000 } }) });
    if (!response.ok) throw new Error('Fixture hub rejected the batch'); await response.json(); changes = null;
    await delay(2500);
    const afterBatchRssMb = readJson(path.join(root, 'hub-memory.json')).rssMb;
    const configFile = path.join(spoke.data, 'config.json'), config = readJson(configFile); config.sync.hub = `http://127.0.0.1:${ready.port}`;
    fs.writeFileSync(configFile, JSON.stringify(config));
    const db = openDb(path.join(spoke.data, 'usage.db'));
    try {
      db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<50000)
        INSERT INTO records(id,ts_ms,day,tool,model,session_id,input,device,rev)
        SELECT 'history-'||x,${Date.now()},'2026-11-09','pi','auto','s-'||x,1,'d-spoke',x FROM n;
        INSERT OR REPLACE INTO meta VALUES('next_rev','50001')`);
      rebuildAggregates(db);
    } finally { db.close(); }
    const collecting = launch('collect-child', spoke.env);
    if (await collecting.ended !== 0) throw new Error('Fixture collect child failed');
    const summary = readJson(path.join(spoke.data, 'summary.json'));
    if (!summary.sync.ok || summary.sync.pendingPush !== 0 || summary.sync.pushed !== 50000)
      throw new Error('First history push did not complete exactly: ' + JSON.stringify({ ok: summary.sync.ok, message: summary.sync.message, pendingPush: summary.sync.pendingPush, pushed: summary.sync.pushed, pulled: summary.sync.pulled }));
    if (summary.ranges.today.tokens !== 55000 || summary.ranges.today.records !== 55000) throw new Error('Fixture combined totals mismatch');
    const result = { idleRssMb, afterBatchRssMb, collect50000MaxRssMb: summary.lastRun.maxRssMb, pages: summary.sync.pushBatches, maxPushPage: summary.sync.maxPushPage };
    console.log(JSON.stringify(result));
    fs.mkdirSync('generated/screens/sync', { recursive: true });
    fs.writeFileSync('generated/screens/sync/memory-report.json', JSON.stringify(result));
    fs.writeFileSync(path.join(root, 'stop-hub'), 'stop'); await h.ended;
  } finally {
    for (const { child, ended } of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      try { await ended; } catch { /* Preserve the original launch failure. */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
