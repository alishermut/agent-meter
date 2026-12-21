import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPiParser, discoverPi, usageFromAny, sanitizeModel } from '../collector/parsers/pi.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { totals } from '../collector/lib/db.mjs';
import { hashId } from '../collector/parsers/common.mjs';
import { tempDir, tempDb, root } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const source = file => ({ tool: 'pi', files: [file], identityOf: file => file, parser: createPiParser({ table }) });

test('Pi fixtures accept assistant usage variants, subtract detailed cache once and bill thinking', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'date_session.jsonl');
  fs.copyFileSync(path.join(root, 'test', 'fixtures', 'pi', 'variants.jsonl'), file);
  const stats = scanSources(db, [source(file)]);
  assert.deepEqual(stats.errors, []);
  const rows = db.prepare('SELECT * FROM records ORDER BY line_no').all();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].model, 'deepseek-v4.1-flash');
  assert.equal(rows[0].input, 100);
  assert.equal(rows[0].cache_read, 30);
  assert.equal(rows[0].cache_write_5m, 40);
  assert.equal(rows[0].thinking, 5);
  assert.equal(rows[0].bill_thinking, 1);
  assert.equal(rows[0].cost_usd, (100 * 0.375 + 25 * 1.5 + 30 * 0.008) / 1e6);
  assert.equal(rows[0].id, hashId(`pi\0${file}\0${0}`));
  assert.equal(rows[0].session_id, 'date_session');
  assert.equal(rows[1].input, 40);
  assert.equal(rows[1].cache_read, 60);
  assert.equal(rows[1].thinking, 3);
  assert.equal(rows[1].cost_usd, (40 * 2 + 23 * 10 + 60 * 0.1) / 1e6);
  assert.equal(rows[1].ts_ms, 1791633600000);
  assert.equal(rows[2].model, 'pi-unknown');
  assert.equal(rows[2].cost_source, 'unknown');
});

test('Pi generic field locations, model sources, normalization and timestamp fallbacks match the bundle', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'fields.jsonl');
  const usage = { tokensIn: '10.9', tokensOut: '2', input_cache_read: 3, input_cache_creation: 4, reasoning_output_tokens: 5 };
  const entries = [
    { role: 'assistant', event: { usage }, providerData: { modelId: 'provider/gpt-6-luna' }, ts: '1791633600' },
    { role: 'assistant', payload: { token_usage: usage, model: 'gpt-6-luna', timestamp: '2026-10-10T12:00:00Z' } },
    { message: { role: 'assistant', payload: { token_usage: usage } }, modelAlias: 'gpt-6-luna', time: 1791633600000 },
    { role: 'assistant', providerData: { rawUsage: usage, model: 'gpt-6-luna' } },
    { type: 'context.append_loop_event', time: '2026-10-10T12:00:00Z', event: { role: 'assistant', data: { usage, model: 'gpt-6-luna' } } }
  ];
  fs.writeFileSync(file, entries.map(row => JSON.stringify(row)).join('\n') + '\n');
  scanSources(db, [source(file)], { now: 1791633600000 });
  const rows = db.prepare('SELECT * FROM records').all();
  assert.equal(rows.length, entries.length);
  assert.ok(rows.every(row => row.input === 10 && row.output === 2 && row.cache_read === 3 && row.cache_write_5m === 4 && row.thinking === 5));
  assert.ok(rows.every(row => row.ts_ms === 1791633600000 && row.model === 'gpt-6-luna'));
  assert.equal(sanitizeModel('  provider/model  '), 'model');
  assert.equal(sanitizeModel('provider/'), 'provider/');
  assert.equal(sanitizeModel(1), 'pi-unknown');
  assert.equal(usageFromAny({ usage: { input: -1, output: Infinity } }).output, 0);
});

test('Pi incremental append and partial last line are idempotent', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t), file = path.join(tempDir(t), 'incremental.jsonl');
  const line = JSON.stringify({ role: 'assistant', model: 'gpt-6-luna', timestamp: 1791633600000, usage: { input: 10 } }) + '\n';
  fs.writeFileSync(file, line + line.slice(0, -4));
  scanSources(db, [source(file)]);
  fs.appendFileSync(file, line.slice(-4));
  scanSources(db, [source(file)]);
  scanSources(clean, [source(file)]);
  assert.deepEqual(totals(db, '2026-01-01', '2027-01-01'), totals(clean, '2026-01-01', '2027-01-01'));
  assert.equal(scanSources(db, [source(file)]).filesSkipped, 1);
});

test('Pi discovery honors PI_CODING_AGENT_DIR and recurses session directories', t => {
  const home = tempDir(t), custom = path.join(home, 'custom');
  const file = path.join(custom, 'sessions', 'project', 'session.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '');
  assert.equal(discoverPi({ home, env: {}, table }).length, 0);
  assert.deepEqual(discoverPi({ home, env: { PI_CODING_AGENT_DIR: custom }, table })[0].files, [file]);
  assert.throws(() => discoverPi({ table }), /explicit home/);
});
