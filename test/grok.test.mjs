import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createGrokParser, discoverGrok, sessionIdFromPath, cwdFromPath } from '../collector/parsers/grok.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile, totals } from '../collector/lib/db.mjs';
import { hashId } from '../collector/parsers/common.mjs';
import { tempDir, tempDb, root } from './helpers.mjs';

const table = loadPrices({ overrides: {} }), now = 1791633600000;
const source = file => ({ tool: 'grok', files: [file], identityOf: file => file, parser: createGrokParser({ table }) });
const summary = db => totals(db, '2026-01-01', '2027-01-01');
function fileIn(t) {
  const file = path.join(tempDir(t), '.grok', 'sessions', 'folder-session', 'updates.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true }); return file;
}
function fixture(name) { return fs.readFileSync(path.join(root, 'test', 'fixtures', 'grok', name), 'utf8'); }
const completed = (usage, { prompt = 'new-prompt', session = 'reported-session', timestamp = now } = {}) => JSON.stringify({
  timestamp, params: { sessionId: session, update: { sessionUpdate: 'turn_completed', prompt_id: prompt, usage } }
}) + '\n';
const update = (kind, total, model) => JSON.stringify({ method: 'session/update', timestamp: now,
  params: { _meta: { totalTokens: total, modelId: model }, update: { sessionUpdate: kind } } }) + '\n';

test('Grok turn fixture ignores legacy updates, uses reported cost and falls back to table pricing', t => {
  const { db } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, fixture('turns.jsonl'));
  const stats = scanSources(db, [source(file)], { now, chunkSize: 11 });
  assert.deepEqual(stats.errors, []);
  assert.equal(JSON.parse(getFile(db, file).state_json).mode, 'turn');
  const rows = db.prepare('SELECT * FROM records ORDER BY line_no').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, hashId('grok-turn\0grok-session\0prompt-1'));
  assert.equal(rows[0].input, 500);
  assert.equal(rows[0].output, 200);
  assert.equal(rows[0].cache_read, 400);
  assert.equal(rows[0].cache_write_5m, 100);
  assert.equal(rows[0].cost_usd, 1.234);
  assert.equal(rows[0].cost_source, 'reported');
  assert.equal(rows[0].bill_thinking, 0);
  assert.equal(rows[1].input, 400);
  assert.equal(rows[1].cost_source, 'pricing');
  assert.equal(rows[1].cost_usd, 0.00115);
  assert.equal(summary(db).tokens, 1750);
});

test('Grok turn numeric rules, zero reported cost, unknown prices and folder/prompt fallbacks match the patch', t => {
  const { db } = tempDb(t), file = fileIn(t);
  const rows = [
    { timestamp: 1791633600, params: { update: { sessionUpdate: 'turn_completed', usage: {
      modelUsage: { unpriced: {} }, inputTokens: 1, outputTokens: 2, costUsdTicks: 0 } } } },
    { timestamp: '2026-10-11T00:00:00Z', params: { update: { sessionUpdate: 'turn_completed', usage: {
      modelUsage: { 'grok-4.7': {} }, inputTokens: 10, cachedReadTokens: 8, cacheCreationTokens: 5,
      outputTokens: '999', costUsdTicks: -1 } } } },
    { params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 1 } } } }
  ];
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  scanSources(db, [source(file)], { now });
  const stored = db.prepare('SELECT * FROM records ORDER BY line_no').all();
  assert.equal(stored.length, 3);
  assert.equal(stored[0].session_id, 'folder-session');
  assert.equal(stored[0].id, hashId('grok-turn\0folder-session\0' + 0));
  assert.equal(stored[0].ts_ms, now);
  assert.equal(stored[0].cost_source, 'reported');
  assert.equal(stored[0].cost_usd, 0);
  assert.equal(stored[1].input, 0);
  assert.equal(stored[1].output, 0, 'turn patch does not coerce numeric strings');
  assert.equal(stored[1].ts_ms, now, 'turn patch does not parse string timestamps');
  assert.equal(stored[1].cost_usd, 8 * 0.5 / 1e6);
  assert.equal(stored[2].model, 'grok');
  assert.equal(stored[2].cost_source, 'unknown');
});

test('legacy Grok estimates active turns from monotonically increasing totals and retains serializable state', t => {
  const { db } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, fixture('legacy.jsonl'));
  scanSources(db, [source(file)], { now, batchSize: 1 });
  const rows = db.prepare('SELECT * FROM records ORDER BY ts_ms').all();
  assert.deepEqual(rows.map(row => row.input), [150, 40]);
  assert.ok(rows.every(row => row.output === 0 && row.cost_source === 'pricing' && row.session_id === 'legacy-session'));
  assert.equal(rows[0].ts_ms, now + 2000);
  assert.equal(rows[1].ts_ms, now + 4000, 'decreasing total must not move the timestamp');
  assert.equal(rows[0].id, hashId('grok-legacy\0' + file + '\0' + 0, 16));
  assert.equal(summary(db).input, 190);
  assert.ok(Math.abs(summary(db).costUsd - 190 * 2 / 1e6) < 1e-15);
  const state = JSON.parse(getFile(db, file).state_json);
  assert.equal(state.lastTotal, 190);
  assert.equal(state.activeTurn.maxTotal, 190);
  assert.equal(state.activeTurn.context, undefined, 'native database context must not enter persisted state');
});

test('legacy Grok updates the same provisional EOF record across appends and matches a single read', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t), file = fileIn(t);
  const lines = fixture('legacy.jsonl').trimEnd().split('\n').map(line => line + '\n');
  fs.writeFileSync(file, lines.slice(0, 2).join(''));
  scanSources(db, [source(file)], { now });
  assert.equal(summary(db).input, 100);
  fs.appendFileSync(file, lines[2]);
  scanSources(db, [source(file)], { now });
  assert.equal(summary(db).input, 150);
  assert.equal(summary(db).records, 1);
  fs.appendFileSync(file, lines.slice(3).join(''));
  scanSources(db, [source(file)], { now });
  scanSources(clean, [source(file)], { now });
  assert.deepEqual(summary(db), summary(clean));
  assert.deepEqual(db.prepare('SELECT id,input,model,session_id,ts_ms FROM records ORDER BY id').all(),
    clean.prepare('SELECT id,input,model,session_id,ts_ms FROM records ORDER BY id').all());
  assert.equal(scanSources(db, [source(file)], { now }).filesSkipped, 1);
});

test('legacy fallback learns its model, and a later first user retracts its prior EOF estimate', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, update('agent_message_chunk', 50));
  scanSources(db, [source(file)], { now });
  assert.equal(summary(db).input, 50);
  assert.equal(db.prepare('SELECT cost_source FROM records').get().cost_source, 'unknown');
  fs.appendFileSync(file, update('agent_message_chunk', '70.9', ' grok-4.7 '));
  scanSources(db, [source(file)], { now });
  assert.equal(summary(db).input, 70);
  assert.equal(summary(db).records, 1);
  assert.equal(db.prepare('SELECT model FROM records').get().model, 'grok-4.7');
  fs.appendFileSync(file, update('user_message_chunk') + update('agent_message_chunk', 100));
  scanSources(db, [source(file)], { now });
  scanSources(clean, [source(file)], { now });
  assert.deepEqual(summary(db), summary(clean));
  assert.equal(summary(db).input, 30, 'full-file legacy parsing discards fallback before the first user turn');
  assert.equal(summary(db).records, 1);
});

test('a legacy file gaining turn_completed resets from zero, removes estimates and matches a fresh turn-mode read', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, fixture('legacy.jsonl'));
  scanSources(db, [source(file)], { now });
  const id = getFile(db, file).id;
  assert.equal(summary(db).records, 2);
  fs.appendFileSync(file, completed({ modelUsage: { 'grok-4.7': {} }, inputTokens: 100, outputTokens: 20, costUsdTicks: 1e11 }));
  const stats = scanSources(db, [source(file)], { now, batchSize: 1 });
  scanSources(clean, [source(file)], { now });
  assert.deepEqual(stats.errors, []);
  assert.deepEqual(summary(db), summary(clean));
  assert.equal(summary(db).records, 1);
  assert.equal(summary(db).costUsd, 10);
  assert.equal(summary(db).input, 100);
  assert.equal(getFile(db, file).id, id);
  assert.equal(getFile(db, file).line_no, 7);
  assert.equal(JSON.parse(getFile(db, file).state_json).mode, 'turn');
  assert.ok(db.prepare('SELECT cost_source FROM records').all().every(row => row.cost_source === 'reported'));
  fs.appendFileSync(file, completed({ inputTokens: 1, costUsdTicks: 0 }, { prompt: 'next' }));
  assert.equal(scanSources(db, [source(file)], { now }).linesParsed, 1);
  assert.equal(summary(db).records, 2);
});

test('an incomplete turn_completed line does not switch formats until its newline is appended', t => {
  const { db } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, fixture('legacy.jsonl'));
  scanSources(db, [source(file)], { now });
  const next = completed({ inputTokens: 20, costUsdTicks: 100 });
  fs.appendFileSync(file, next.slice(0, -3));
  scanSources(db, [source(file)], { now });
  assert.equal(JSON.parse(getFile(db, file).state_json).mode, 'legacy');
  assert.equal(summary(db).records, 2);
  fs.appendFileSync(file, next.slice(-3));
  scanSources(db, [source(file)], { now });
  assert.equal(JSON.parse(getFile(db, file).state_json).mode, 'turn');
  assert.equal(summary(db).records, 1);
});

test('a turn-mode reset resumes after an interruption following its first committed checkpoint', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, fixture('legacy.jsonl'));
  scanSources(db, [source(file)], { now });
  fs.appendFileSync(file, completed({ inputTokens: 100, outputTokens: 20, costUsdTicks: 1e10 }));
  assert.throws(() => scanSources(db, [source(file)], { now, batchSize: 1,
    onProgress() { throw new Error('stop after committed reset'); }
  }), /stop after committed reset/);
  assert.equal(JSON.parse(getFile(db, file).state_json).mode, 'turn');
  assert.equal(getFile(db, file).line_no, 1);
  assert.equal(summary(db).records, 0);
  scanSources(db, [source(file)], { now });
  scanSources(clean, [source(file)], { now });
  assert.deepEqual(summary(db), summary(clean));
  assert.equal(summary(db).records, 1);
});

test('Grok duplicate session/prompt turn ids overwrite reports and zero-usage lines stay skipped', t => {
  const { db } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, completed({ inputTokens: 1, costUsdTicks: 100 })
    + completed({ inputTokens: 2, costUsdTicks: 200 }) + completed({ outputTokens: 0 }, { prompt: 'zero' }));
  scanSources(db, [source(file)], { now });
  assert.equal(summary(db).records, 1);
  assert.equal(summary(db).input, 2);
  assert.equal(summary(db).costUsd, 200 / 1e10);
});

test('Grok discovery follows all-jsonl task scope and path helpers handle Windows separators', t => {
  const home = tempDir(t), custom = path.join(home, 'custom');
  const file = path.join(custom, 'sessions', 'nested', 'another.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '');
  assert.equal(discoverGrok({ home, env: {}, table }).length, 0);
  assert.deepEqual(discoverGrok({ home, env: { GROK_HOME: custom }, table })[0].files, [file]);
  assert.equal(sessionIdFromPath('C:\\sessions\\session-id\\updates.jsonl'), 'session-id');
  assert.equal(cwdFromPath('C:\\sessions\\C%3A%5Cproject\\session-id\\updates.jsonl'), 'C:\\project');
  assert.equal(cwdFromPath('C:\\sessions\\%invalid\\session-id\\updates.jsonl'), undefined);
  assert.equal(cwdFromPath('C:\\sessions\\session-id\\other.jsonl'), undefined);
  assert.throws(() => discoverGrok({ table }), /explicit home/);
});
