import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { buildSummary, writeSummary } from '../collector/lib/summary.mjs';
import { upsertRecord, totals, byTool } from '../collector/lib/db.mjs';
import { tempDb, tempDir, root } from './helpers.mjs';
import { child, m7Fixture } from './m7-helpers.mjs';

test('summary boundaries use local days and rolling 7/30 days in a UTC+5 child', t => {
  const f = m7Fixture(t);
  const dbUrl = pathToFileURL(path.join(root, 'collector', 'lib', 'db.mjs')).href;
  const summaryUrl = pathToFileURL(path.join(root, 'collector', 'lib', 'summary.mjs')).href;
  const result = child(t, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { openDb,upsertRecord,totals } from ${JSON.stringify(dbUrl)};
    import { buildSummary } from ${JSON.stringify(summaryUrl)};
    const db=openDb(${JSON.stringify(path.join(f.dir, 'boundaries.db'))});
    try {
      const times=['2026-10-03T18:59:59.999Z','2026-10-03T19:00:00Z','2026-10-26T18:59:59.999Z',
        '2026-10-26T19:00:00Z','2026-11-01T18:59:59.999Z','2026-11-01T19:00:00Z',
        '2026-11-02T18:59:59.999Z','2026-11-02T19:00:00Z'];
      times.forEach((ts,i)=>upsertRecord(db,{id:String(i),ts_ms:Date.parse(ts),tool:'pi',model:'auto',session_id:'s',
        input:2**i,cost_source:'unknown'}));
      const s=buildSummary(db,{now:Date.parse('2026-11-02T07:00:00Z')});
      assert.equal(s.generatedAt,'2026-11-02T12:00:00.000+05:00');
      assert.deepEqual([s.ranges.today.from,s.ranges.today.to,s.ranges.today.input],['2026-11-02','2026-11-03',96]);
      assert.deepEqual([s.ranges.week.from,s.ranges.week.to,s.ranges.week.input],['2026-10-27','2026-11-03',120]);
      assert.deepEqual([s.ranges.month.from,s.ranges.month.to,s.ranges.month.input],['2026-10-04','2026-11-03',126]);
      assert.deepEqual(Object.values(s.ranges).map(r=>r.label),['Today','7 days','30 days']);
      assert.equal(s.unknownModels[0].records,6);
      for(const r of Object.values(s.ranges)) assert.equal(r.tokens,totals(db,r.from,r.to).tokens);
      const sunday=buildSummary(db,{now:Date.parse('2026-11-02T07:00:00Z'),config:{weekStart:0}});
      assert.equal(sunday.ranges.week.from,'2026-10-27');
      assert.equal(sunday.ranges.week.to,'2026-11-03');
      const monthStart=buildSummary(db,{now:Date.parse('2026-10-31T19:00:00Z')});
      assert.equal(monthStart.ranges.month.from,'2026-10-03');
      assert.equal(monthStart.ranges.week.from,'2026-10-26');
    } finally {db.close();}
  `], { ...f.env, TZ: 'Etc/GMT-5' });
  assert.equal(result.status, 0, result.stderr);
});

test('summary totals, sorted tool names, defaults, warnings and last-run metadata match the database', t => {
  const { db } = tempDb(t), now = new Date(2026, 9, 15, 12).getTime();
  const accounts = ['claude-code', 'claude-globex', 'claude-acme', 'claude-other'];
  const tools = [...accounts.map(account => ['claude', account]), ['codex', ''], ['grok', ''], ['pi', '']];
  tools.forEach(([tool, account], i) => upsertRecord(db, { id: String(i), ts_ms: now, tool, account,
    model: 'm', session_id: 'same', input: i + 1, output: 2, cache_read: 3, cache_write_5m: 4,
    cache_write_1h: 5, thinking: 99, cost_usd: i + 0.5 }));
  db.prepare("INSERT INTO meta(key,value) VALUES('last_run',?)").run(JSON.stringify({ ms: 123, maxRssMb: 42,
    filesRead: 7, recordsUpserted: 7, errors: [{ file: 'bad.jsonl', message: 'line 2: error' }] }));
  const summary = buildSummary(db, { now });
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.lastRun, { ms: 123, maxRssMb: 42, filesRead: 7, recordsUpserted: 7, errors: 1 });
  assert.deepEqual(summary.warnings, ['bad.jsonl: line 2: error']);
  const today = summary.ranges.today, expected = totals(db, today.from, today.to);
  for (const key of ['costUsd', 'tokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'sessions']) assert.equal(today[key], expected[key]);
  assert.deepEqual(today.tools.map(row => row.name), ['Pi', 'Grok', 'Codex', 'claude-other', 'Claude (Acme)', 'Claude (Globex)', 'Claude']);
  assert.deepEqual(today.tools.map(row => row.costUsd), byTool(db, today.from, today.to).map(row => row.costUsd));
  const custom = buildSummary(db, { now, config: { accountNames: { 'claude-code': 'Main' }, toolNames: { pi: 'Pi custom' } } });
  assert.equal(custom.ranges.today.tools.find(row => row.id === 'claude-code').name, 'Main');
  assert.equal(custom.ranges.today.tools.find(row => row.id === 'pi').name, 'Pi custom');
});

test('atomic summary rename retries transient Windows errors and preserves the old file on permanent failure', t => {
  const dir = tempDir(t), file = path.join(dir, 'summary.json');
  writeSummary(file, { version: 1 });
  const rename = fs.renameSync;
  let attempts = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (++attempts <= 2) throw Object.assign(new Error('busy'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
    return rename(from, to);
  });
  writeSummary(file, { version: 2 });
  assert.equal(attempts, 3);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
  mock.mock.restore();
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  assert.throws(() => writeSummary(file, { version: 3 }), /denied/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
  assert.deepEqual(fs.readdirSync(dir), ['summary.json']);
});

test('a concurrent reader sees complete JSON while summary is atomically replaced 200 times', async t => {
  const dir = tempDir(t), file = path.join(dir, 'summary.json'), ready = path.join(dir, 'ready');
  const stop = path.join(dir, 'stop'), result = path.join(dir, 'result.json');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  writeSummary(file, { version: 1, index: -1, payload: 'x'.repeat(8192) });
  // A separate process matches the widget's file sharing behavior on Windows.
  const code = `const fs=require('node:fs'),a=new Int32Array(new SharedArrayBuffer(4));let reads=0,error=null;
    fs.writeFileSync(${JSON.stringify(ready)},'ready');
    try{while(!fs.existsSync(${JSON.stringify(stop)})){
      const s=JSON.parse(fs.readFileSync(${JSON.stringify(file)},'utf8'));
      if(s.version!==1||s.payload.length!==8192)throw Error('partial JSON');reads++;Atomics.wait(a,0,0,1);
    }}catch(e){error=e.message;}finally{fs.writeFileSync(${JSON.stringify(result)},JSON.stringify({reads,error}));}`;
  const reader = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], { stdio: 'inherit' });
  const finished = once(reader, 'exit');
  const timeout = setTimeout(() => reader.kill(), 60000);
  try {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(ready) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
    assert.ok(fs.existsSync(ready));
    for (let i = 0; i < 200; i++) writeSummary(file, { version: 1, index: i, payload: 'x'.repeat(8192) });
  } finally { fs.writeFileSync(stop, 'stop'); await finished; clearTimeout(timeout); }
  const observation = JSON.parse(fs.readFileSync(result, 'utf8'));
  assert.equal(observation.error, null);
  assert.ok(observation.reads > 0);
});
