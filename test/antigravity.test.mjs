import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAntigravityParser, discoverAntigravity, conversationIdFromPath } from '../collector/parsers/antigravity.mjs';
import { allSources } from '../collector/sources.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { hashId } from '../collector/parsers/common.mjs';
import { tempDir, tempDb } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const conversation = '0f0e0d0c-0b0a-4908-8706-050403020100';
const logs = home => path.join(home, '.gemini', 'antigravity-cli', 'brain', conversation, '.system_generated', 'logs');
const write = (file, rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n'); };
// The shape agy 1.5.9 writes; text fields shortened.
const steps = [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-14T09:00:00Z', content: 'fix the input_tokens bug' },
  { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-14T09:00:05Z',
    model: 'gemini-4-hydrogen-high', input_tokens: 10289, cache_read_tokens: 0, output_tokens: 337, thinking: '...', tool_calls: [{ name: 'read_file', args: {} }] },
  { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-14T09:00:06Z', content: 'file text' },
  { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-14T09:00:09Z',
    model: 'claude-opus-5-5-high', input_tokens: 2747, cache_read_tokens: 8235, output_tokens: 82 }
];

test('Antigravity model steps become one record each with native counters', t => {
  const home = tempDir(t), { db } = tempDb(t), file = path.join(logs(home), 'transcript.jsonl');
  write(file, steps);
  const sources = discoverAntigravity({ home, env: {}, table });
  assert.equal(sources.length, 1);
  assert.deepEqual(scanSources(db, sources).errors, []);
  const rows = db.prepare('SELECT * FROM records ORDER BY ts_ms').all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => [row.tool, row.model, row.input, row.cache_read, row.output, row.session_id]), [
    ['antigravity', 'gemini-4-hydrogen-high', 10289, 0, 337, conversation],
    ['antigravity', 'claude-opus-5-5-high', 2747, 8235, 82, conversation]]);
  assert.equal(rows[0].ts_ms, Date.parse('2026-11-14T09:00:05Z'));
  assert.equal(rows[0].id, hashId(`antigravity\0${conversation}\0step1`));
  // No list price for Gemini 4 yet; the Claude model resolves through the longest price prefix.
  assert.equal(rows[0].cost_source, 'unknown');
  assert.equal(rows[1].cost_source, 'pricing');
  assert.ok(rows[1].cost_usd > 0);
});

test('Antigravity reads only transcript.jsonl, never its full and chunk copies', t => {
  const home = tempDir(t), dir = logs(home);
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl', path.join('chunks', 'transcript', '00000000.jsonl'),
    path.join('chunks', 'transcript_full', '00000000.jsonl')]) write(path.join(dir, name), steps);
  write(path.join(home, '.gemini', 'antigravity-cli', 'brain', 'stray.jsonl'), steps);
  const [source] = discoverAntigravity({ home, env: {}, table });
  assert.deepEqual(source.files, [path.join(dir, 'transcript.jsonl')]);
  assert.equal(conversationIdFromPath(path.join(dir, 'transcript.jsonl')), conversation);
  assert.equal(conversationIdFromPath(path.join(home, 'transcript.jsonl')), null);
});

test('A rewritten Antigravity log updates the same records instead of adding new ones', t => {
  const home = tempDir(t), { db } = tempDb(t), file = path.join(logs(home), 'transcript.jsonl');
  write(file, steps.slice(0, 2));
  scanSources(db, discoverAntigravity({ home, env: {}, table }));
  // agy may rewrite the whole file (other formatting, one step more); step_index keeps the ids stable.
  fs.writeFileSync(file, steps.map(row => JSON.stringify(row, null, 0)).join('\r\n') + '\r\n');
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(scanSources(db, discoverAntigravity({ home, env: {}, table })).errors, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 2);
  assert.equal(db.prepare('SELECT SUM(input) AS n FROM records').get().n, 10289 + 2747);
});

test('Antigravity ignores malformed, user and zero-token lines and honours a custom home', t => {
  const parser = createAntigravityParser({ table }), ctx = { file: path.join('x', 'brain', 'c', '.system_generated', 'logs', 'transcript.jsonl'), lineNo: 3, now: 5 };
  assert.deepEqual(parser.parseLine('{not json "input_tokens"', {}, ctx), []);
  assert.deepEqual(parser.parseLine(JSON.stringify({ source: 'USER_EXPLICIT', input_tokens: 5 }), {}, ctx), []);
  assert.deepEqual(parser.parseLine(JSON.stringify({ source: 'MODEL', input_tokens: 0, output_tokens: 0 }), {}, ctx), []);
  const [row] = parser.parseLine(JSON.stringify({ source: 'MODEL', input_tokens: 4, output_tokens: 1 }), {}, ctx);
  assert.equal(row.model, 'antigravity-unknown');
  assert.equal(row.session_id, 'c');
  assert.equal(row.ts_ms, 5);
  assert.equal(row.id, hashId('antigravity\0c\0line3'));

  const home = tempDir(t), custom = path.join(home, 'agy-data');
  write(path.join(custom, 'brain', conversation, '.system_generated', 'logs', 'transcript.jsonl'), steps);
  assert.deepEqual(discoverAntigravity({ home, env: {}, table }), []);
  assert.equal(discoverAntigravity({ home, env: { AIUM_ANTIGRAVITY_HOME: custom }, table }).length, 1);
  assert.deepEqual(allSources({ home, env: { AIUM_ANTIGRAVITY_HOME: custom }, config: {}, prices: table }).map(s => s.tool), ['antigravity']);
});

test('Antigravity desktop app and CLI folders are both read, from files only', t => {
  const home = tempDir(t), { db } = tempDb(t);
  const desktop = path.join(home, '.gemini', 'antigravity', 'brain', 'aaaaaaaa-0000-4000-8000-000000000001', '.system_generated', 'logs', 'transcript.jsonl');
  write(desktop, [{ ...steps[1], model: 'gemini-4-neon-high' }]);
  write(path.join(logs(home), 'transcript.jsonl'), steps);
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-acp', 'brain'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  const [source] = discoverAntigravity({ home, env: {}, table });
  assert.equal(source.files.length, 2);
  assert.deepEqual(scanSources(db, [source]).errors, []);
  assert.deepEqual(db.prepare('SELECT model, COUNT(*) AS n FROM records GROUP BY model ORDER BY model').all().map(r => [r.model, r.n]),
    [['claude-opus-5-5-high', 1], ['gemini-4-hydrogen-high', 1], ['gemini-4-neon-high', 1]]);
  // The reader only lists and reads files: it never imports a process or network module.
  const code = fs.readFileSync(new URL('../collector/parsers/antigravity.mjs', import.meta.url), 'utf8');
  assert.ok(!/child_process|node:http|node:net|spawn|exec/.test(code));
});
