import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeParser } from '../collector/parsers/claude.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { totals } from '../collector/lib/db.mjs';
import { tempDir, tempDb } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const earlier = Date.parse('2026-10-09T12:00:00Z'), later = Date.parse('2026-10-10T12:00:00Z');
const orgA = 'aaaaaaaa-1111-2222-3333-444444444444', orgB = 'bbbbbbbb-1111-2222-3333-444444444444';
const accounts = { [orgA]: 'claude-code', [orgB]: 'claude-acme' };
const credential = org => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org } }) + '\n';
const line = (output, ts, input = 1000) => JSON.stringify({ timestamp: ts, sessionId: 'parent', message: {
  id: 'shared-streamed-message', model: 'claude-opus-5-5', usage: { input_tokens: input, output_tokens: output } } }) + '\n';
const source = files => ({ tool: 'claude', files, identityOf: file => file,
  parser: createClaudeParser({ table, claudeAccounts: accounts }) });
const snapshot = db => ({
  records: db.prepare('SELECT id,ts_ms,day,tool,account,model,session_id,input,output,cost_usd,cost_source,line_no FROM records ORDER BY id').all(),
  daily: db.prepare('SELECT * FROM daily ORDER BY day,tool,account,model').all(),
  sessions: db.prepare('SELECT * FROM day_sessions ORDER BY day,tool,account,session_id').all(),
  totals: totals(db, '2026-01-01', '2027-01-01')
});
function files(t) {
  const dir = path.join(tempDir(t), '.claude', 'projects', 'project');
  fs.mkdirSync(path.join(dir, 'subagents'), { recursive: true });
  return { main: path.join(dir, 'main.jsonl'), subagent: path.join(dir, 'subagents', 'early.jsonl') };
}

test('final Claude usage wins across main/subagent files in either read order', t => {
  const { main, subagent } = files(t);
  fs.writeFileSync(main, credential(orgA) + line(5975, later));
  fs.writeFileSync(subagent, credential(orgB) + line(5, earlier, 9999));
  const outcomes = [];
  for (const order of [[main, subagent], [subagent, main]]) {
    const { db } = tempDb(t);
    const stats = scanSources(db, [source(order)]);
    assert.deepEqual(stats.errors, []);
    const result = snapshot(db);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].output, 5975);
    assert.equal(result.records[0].input, 1000);
    assert.equal(result.records[0].ts_ms, later);
    assert.equal(result.records[0].account, 'claude-code');
    assert.equal(result.totals.sessions, 1);
    assert.equal(result.daily.length, 1);
    assert.equal(db.prepare('SELECT path FROM files JOIN records ON files.id=records.file_id').get().path, main);
    outcomes.push(result);
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
});

test('a smaller streamed line cannot overwrite a larger line in the same file, even with a later timestamp', t => {
  const { db } = tempDb(t), { main } = files(t);
  fs.writeFileSync(main, line(5975, earlier) + line(5, later));
  const stats = scanSources(db, [source([main])], { batchSize: 1 });
  assert.equal(stats.recordsUpserted, 1);
  assert.equal(stats.linesParsed, 2);
  const record = snapshot(db).records[0];
  assert.equal(record.output, 5975);
  assert.equal(record.ts_ms, earlier);
  assert.equal(record.line_no, 0);
});

test('equal output prefers the later timestamp; an exact completeness tie still replaces other fields', t => {
  const { db } = tempDb(t), { main } = files(t);
  fs.writeFileSync(main, line(10, earlier, 1) + line(10, later, 2) + line(10, earlier, 3));
  scanSources(db, [source([main])]);
  let result = snapshot(db);
  assert.equal(result.records[0].input, 2);
  assert.equal(result.records[0].ts_ms, later);
  assert.equal(result.daily.length, 1);
  fs.appendFileSync(main, line(10, later, 4));
  scanSources(db, [source([main])]);
  result = snapshot(db);
  assert.equal(result.records[0].input, 4);
  assert.equal(result.records[0].line_no, 3);
  assert.equal(result.totals.records, 1);
  assert.equal(result.totals.input, 4);
});

test('an unchanged scan and a forced full reread preserve the winning record and aggregates', t => {
  const { db } = tempDb(t), { main, subagent } = files(t);
  fs.writeFileSync(main, line(5975, later) + line(5, earlier));
  fs.writeFileSync(subagent, line(5, earlier));
  scanSources(db, [source([main, subagent])]);
  const before = snapshot(db);
  const skipped = scanSources(db, [source([main, subagent])]);
  assert.equal(skipped.filesSkipped, 2);
  assert.equal(skipped.recordsUpserted, 0);
  assert.deepEqual(snapshot(db), before);
  for (const file of [main, subagent]) {
    const changed = new Date(fs.statSync(file).mtimeMs + 2000);
    fs.utimesSync(file, changed, changed);
  }
  scanSources(db, [source([subagent, main])]);
  assert.deepEqual(snapshot(db), before);
});

test('late account re-tags bypass the completeness guard and retain final usage and aggregate accuracy', t => {
  const { db } = tempDb(t), { main } = files(t);
  fs.writeFileSync(main, line(5975, later) + line(5, earlier));
  scanSources(db, [source([main])]);
  const before = snapshot(db);
  fs.appendFileSync(main, credential(orgB));
  scanSources(db, [source([main])]);
  const after = snapshot(db);
  assert.equal(after.records[0].output, 5975);
  assert.equal(after.records[0].ts_ms, later);
  assert.equal(after.records[0].account, 'claude-acme');
  assert.equal(after.totals.costUsd, before.totals.costUsd);
  assert.equal(after.totals.tokens, before.totals.tokens);
  assert.equal(after.totals.records, 1);
  assert.equal(after.totals.sessions, 1);
  assert.ok(after.daily.every(row => row.account === 'claude-acme'));
  assert.ok(after.sessions.every(row => row.account === 'claude-acme'));
});
