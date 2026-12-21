import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createCodexParser, codexIdentity, discoverCodex } from '../collector/parsers/codex.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile, totals } from '../collector/lib/db.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { hashId } from '../collector/parsers/common.mjs';
import { tempDir, tempDb, root } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const uuid = '12345678-1234-4321-abcd-123456789abc';
const filename = `rollout-2026-10-10T12-00-00-${uuid}.jsonl`;
const contextLine = model => JSON.stringify({ type: 'turn_context', payload: { model } }) + '\n';
const usageLine = (usage, extra = {}) => JSON.stringify({ type: 'event_msg', timestamp: '2026-10-10T12:00:00Z',
  payload: { type: 'token_count', last_token_usage: usage }, ...extra }) + '\n';
const source = files => ({ tool: 'codex', files, identityOf: codexIdentity, parser: createCodexParser({ table }) });
const summary = db => totals(db, '2026-01-01', '2027-01-01');

test('Codex fixture preserves cached/output/reasoning semantics, model switches and nested events', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), filename);
  fs.copyFileSync(path.join(root, 'test', 'fixtures', 'codex', 'session.jsonl'), file);
  const stats = scanSources(db, [source([file])], { chunkSize: 13 });
  assert.deepEqual(stats.errors, []);
  const rows = db.prepare('SELECT * FROM records ORDER BY line_no').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, hashId(`codex\0${uuid}\0${1}`, 16));
  assert.equal(rows[0].session_id, uuid);
  assert.equal(rows[0].input, 500);
  assert.equal(rows[0].cache_read, 400);
  assert.equal(rows[0].cache_write_5m, 100);
  assert.equal(rows[0].output, 200);
  assert.equal(rows[0].thinking, 150);
  assert.equal(rows[0].bill_thinking, 0);
  assert.equal(rows[0].model, 'gpt-6.1-sol');
  assert.equal(rows[0].cost_usd, 0.00304);
  assert.equal(rows[1].model, 'gpt-6-astra');
  assert.equal(rows[1].input, 0, 'cached and written tokens are clamped out of input');
  assert.equal(rows[1].cost_usd, 0.00057);
  assert.equal(summary(db).tokens, 1330);
});

test('Codex identity extracts UUID and falls back to the double-extension-free stem', () => {
  assert.equal(codexIdentity(path.join('logs', filename)), uuid);
  assert.equal(codexIdentity(path.join('logs', filename + '.zst')), uuid);
  assert.equal(codexIdentity(path.join('logs', 'plain.name.jsonl.zst')), 'plain.name');
});

test('plain and compressed copies share record ids; deleting the original reuses the moved file row', t => {
  for (const removePlain of [false, true]) {
    const { db } = tempDb(t), home = tempDir(t);
    const plain = path.join(home, '.codex', 'sessions', 'nested', filename);
    const archive = path.join(home, '.codex', 'archived_sessions', filename + '.zst');
    fs.mkdirSync(path.dirname(plain), { recursive: true });
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const content = contextLine('gpt-6.1-sol') + usageLine({ input_tokens: 100, output_tokens: 20 });
    fs.writeFileSync(plain, content);
    scanSources(db, discoverCodex({ home, env: {}, table }));
    const originalFileId = getFile(db, plain).id, originalTotals = summary(db);
    fs.writeFileSync(archive, zstdCompressSync(Buffer.from(content)));
    if (removePlain) fs.unlinkSync(plain);
    scanSources(db, discoverCodex({ home, env: {}, table }));
    assert.deepEqual(summary(db), originalTotals);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, removePlain ? 1 : 2);
    if (removePlain) assert.equal(getFile(db, archive).id, originalFileId);
  }
});

test('Codex state and partial trailing lines survive incremental appends and equal a full read', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t), file = path.join(tempDir(t), filename);
  const first = contextLine('gpt-6.1-sol') + usageLine({ input_tokens: 100, output_tokens: 20 });
  const second = contextLine('gpt-6-astra') + usageLine({ input_tokens: 200, output_tokens: 10 });
  fs.writeFileSync(file, first + second.slice(0, -6));
  scanSources(db, [source([file])], { batchSize: 1 });
  assert.equal(summary(db).records, 1);
  assert.equal(JSON.parse(getFile(db, file).state_json).currentModel, 'gpt-6-astra');
  fs.appendFileSync(file, second.slice(-6));
  scanSources(db, [source([file])]);
  scanSources(clean, [source([file])]);
  assert.deepEqual(summary(db), summary(clean));
});

test('Codex unknown models cost zero and payload models override remembered models', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'fallback.jsonl');
  fs.writeFileSync(file, usageLine({ output_tokens: 1 }) + usageLine({ output_tokens: 1 }, {
    payload: { type: 'token_count', model: 'gpt-6.1-sol', last_token_usage: { output_tokens: 1 } }
  }));
  scanSources(db, [source([file])]);
  const rows = db.prepare('SELECT * FROM records ORDER BY line_no').all();
  assert.equal(rows[0].cost_source, 'unknown');
  assert.equal(rows[0].cost_usd, 0);
  assert.equal(rows[1].cost_source, 'pricing');
});

test('Codex discovery honors CODEX_HOME, recurses sessions, and limits archive discovery to its root', t => {
  const home = tempDir(t), custom = path.join(home, 'custom');
  for (const name of [path.join('sessions', 'nested', 'one.jsonl'), path.join('sessions', 'ignored.jsonl.zst'),
    path.join('archived_sessions', 'two.jsonl'), path.join('archived_sessions', 'three.jsonl.zst'),
    path.join('archived_sessions', 'nested', 'ignored.jsonl')]) {
    const file = path.join(custom, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '');
  }
  assert.equal(discoverCodex({ home, env: {}, table }).length, 0);
  const sources = discoverCodex({ home, env: { CODEX_HOME: custom }, table });
  assert.equal(sources[0].files.length, 4);
  assert.throws(() => discoverCodex({ env: {}, table }), /explicit home/);
});

const totalLine = (usage, total, extra = {}) => JSON.stringify({ type: 'event_msg', timestamp: '2026-10-10T12:00:00Z',
  payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: total } }, ...extra }) + '\n';
const dup = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

test('Codex re-emitted token_count with an identical cumulative total is counted once; distinct totals both count', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), filename);
  fs.writeFileSync(file, contextLine('gpt-6.1-sol')
    + totalLine({ input_tokens: 10, output_tokens: 5 }, dup)
    + totalLine({ input_tokens: 10, output_tokens: 5 }, { total_tokens: 15, output_tokens: 5, input_tokens: 10 })
    + totalLine({ input_tokens: 10, output_tokens: 5 }, { input_tokens: 20, output_tokens: 10, total_tokens: 30 })
    + usageLine({ input_tokens: 1, output_tokens: 1 }));
  scanSources(db, [source([file])], { batchSize: 1 });
  const rows = db.prepare('SELECT input,output FROM records ORDER BY line_no').all();
  assert.deepEqual(rows.map(row => [row.input, row.output]), [[10, 5], [10, 5], [1, 1]],
    'the second line repeats the first total; events without totals keep the old behaviour');
});

test('Codex duplicate-total guard survives an incremental resume and keeps JSON state', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), filename);
  fs.writeFileSync(file, contextLine('gpt-6.1-sol') + totalLine({ output_tokens: 5 }, dup));
  scanSources(db, [source([file])]);
  assert.deepEqual(JSON.parse(getFile(db, file).state_json).lastTotal, dup);
  fs.appendFileSync(file, totalLine({ output_tokens: 5 }, dup) + totalLine({ output_tokens: 7 }, { ...dup, total_tokens: 22 }));
  scanSources(db, [source([file])]);
  assert.deepEqual(db.prepare('SELECT output FROM records ORDER BY line_no').all().map(row => row.output), [5, 7]);
  // A pre-existing checkpoint without lastTotal still resumes.
  const parser = createCodexParser({ table });
  assert.equal(parser.parseLine(totalLine({ output_tokens: 1 }, dup), {}, { identity: 'x', lineNo: 0, now: 1 }).length, 1);
});

test('Codex compressed rollout without a trailing newline keeps its last event', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), `${filename}.zst`);
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(contextLine('gpt-6.1-sol')
    + usageLine({ output_tokens: 1 }) + usageLine({ output_tokens: 2 }).trimEnd())));
  scanSources(db, [source([file])]);
  assert.equal(summary(db).records, 2);
});
