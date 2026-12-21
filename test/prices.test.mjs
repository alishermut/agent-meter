import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadPrices, resolvePrice, seedPrices, PROVIDER_PREFIXES } from '../collector/lib/prices.mjs';
import { costUsd, repriceAll } from '../collector/lib/cost.mjs';
import { upsertRecord, totals } from '../collector/lib/db.mjs';
import { tempDb, tempDir, root } from './helpers.mjs';

const reference = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'reference', 'aiusage-prices-2026-10-31.json'), 'utf8'));
const table = loadPrices({ overrides: {} });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

test('exact, aliases, provider stripping, lower casing, longest prefix, unknown, and cached resolution', () => {
  const prices = { 'claude-opus-5': { input: 5 }, 'claude-opus-5-5': { input: 4 },
    'gemini-3.1-pro-preview': { input: 2 } };
  const exact = prices['claude-opus-5-5'];
  assert.equal(resolvePrice(prices, 'claude-opus-5'), prices['claude-opus-5']);
  assert.equal(resolvePrice(prices, 'claude-opus-5-5'), exact);
  assert.equal(resolvePrice(prices, 'claude-opus-5-5-20261001'), exact);
  assert.equal(resolvePrice(prices, 'CLAUDE-OPUS-5-5-20261001'), exact);
  for (const prefix of PROVIDER_PREFIXES) {
    assert.equal(resolvePrice(prices, `${prefix}CLAUDE-OPUS-5-5`), exact, prefix);
  }
  assert.equal(resolvePrice(prices, 'gemini-3.1-pro-high'), prices['gemini-3.1-pro-preview']);
  assert.equal(resolvePrice(prices, 'frank/gemini-3.1-pro-high-20260101'), prices['gemini-3.1-pro-preview']);
  assert.equal(resolvePrice(prices, 'no-such-model'), null);
  assert.equal(resolvePrice(prices, 'no-such-model'), null);
  assert.equal(resolvePrice(prices, 'toString'), null);
  assert.equal(resolvePrice(prices, 'claude-opus-5-5'), exact);
  const newer = { ...prices, 'claude-opus-5-5': { input: 7 } };
  assert.equal(resolvePrice(newer, 'claude-opus-5-5').input, 7);
  assert.equal(resolvePrice({ ...prices, 'gemini-3.1-pro-high': exact }, 'gemini-3.1-pro-high'), exact);
});

test('every exported used model resolves or is explicitly expected to have no price', () => {
  const noPriceExpected = new Set(['auto', 'codex-auto-review']);
  for (const { model } of reference.used) {
    const price = resolvePrice(table, model);
    if (noPriceExpected.has(model)) assert.equal(price, null, model);
    else assert.ok(price, `Missing price for ${model}`);
  }
  // Verify the exact set of resolved keys and the complete values from the export.
  const exported = Object.fromEntries(reference.model_prices.map(row => [row.model_key, row]));
  for (const alias of reference.aliases) {
    if (alias.enabled && !Object.hasOwn(exported, alias.alias)) exported[alias.alias] = exported[alias.model_key];
  }
  const resolvedKeys = new Set(reference.used.map(({ model }) => resolvePrice(exported, model)?.model_key).filter(Boolean));
  assert.deepEqual(Object.keys(table).sort(), [...resolvedKeys].sort());
  for (const [key, price] of Object.entries(table)) {
    const row = exported[key];
    assert.equal(price.input, row.input, key);
    assert.equal(price.output, row.output, key);
    assert.equal(price.cacheWrite1h, key.startsWith('claude-') ? 2 * price.input : null, key);
    if (price.source === 'aiusage-2026-10-31') {
      assert.equal(price.cacheRead, row.cache_read, key);
      assert.equal(price.cacheWrite5m, row.cache_write, key);
    }
  }
  // AIUsage resolves the dotted Pi spelling by longest prefix, not normalization.
  assert.equal(resolvePrice(table, 'claude-sonnet-5.5'), table['claude-sonnet-5']);
  assert.equal(resolvePrice(table, 'grok-4.7-build-fast'), table['grok-4.7']);
  assert.equal(resolvePrice(table, 'minimax-m3.1-flash:free'), table['minimax-m3']);
});

test('official overrides match all five prices from REFERENCE.md', () => {
  for (const [key, expected] of Object.entries({
    'claude-opus-5-5': [4, 20, 0.2, 5, 8], 'claude-sonnet-5-5': [2, 10, 0.1, 2.5, 4],
    'gpt-6.1-sol': [2, 10, 0.1, 0, null], 'gpt-6-astra': [10, 50, 1, 0, null],
    'gpt-5.6-sol': [4, 20, 0.4, 0, null]
  })) {
    const price = table[key];
    assert.deepEqual([price.input, price.output, price.cacheRead, price.cacheWrite5m, price.cacheWrite1h], expected);
    assert.equal(price.source, 'official-2026-10-31');
    // One million input, one million output, and one million cache reads.
    close(costUsd(price, { input: 1e6, output: 1e6, cacheRead: 1e6 }), expected[0] + expected[1] + expected[2]);
  }
});

test('loadPrices merges config and explicit overrides without creating files', t => {
  const dir = tempDir(t);
  const previous = process.env.AIUM_DATA_DIR;
  process.env.AIUM_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.AIUM_DATA_DIR;
    else process.env.AIUM_DATA_DIR = previous;
  });
  assert.equal(loadPrices()['claude-opus-5-5'].input, 4);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ prices: {
    'claude-opus-5-5': { input: 9 }, custom: { input: 1, output: 2, source: 'custom' }
  } }));
  const merged = loadPrices();
  assert.equal(merged['claude-opus-5-5'].input, 9);
  assert.equal(merged['claude-opus-5-5'].output, 20);
  assert.equal(merged.custom.output, 2);
  assert.equal(loadPrices({ overrides: { 'claude-opus-5-5': { input: 8 } } })['claude-opus-5-5'].input, 8);
  assert.equal(loadPrices({ overrides: {} })['claude-opus-5-5'].input, 4);
  fs.writeFileSync(path.join(dir, 'config.json'), '{invalid');
  assert.throws(() => loadPrices(), SyntaxError);
});

test('cost handles one-hour writes, Claude/Pi thinking, Codex reasoning, missing cache prices and null prices', () => {
  const tokens = { input: 1000, output: 2000, cacheRead: 100000, cacheWrite5m: 10000, cacheWrite1h: 40000 };
  close(costUsd(table['claude-opus-5-5'], tokens), 0.434);
  close(costUsd(table['claude-opus-5-5'], { ...tokens, thinking: 1000 }, { billThinking: true }), 0.454);
  const codex = { input: 1000, output: 2000, thinking: 500 };
  close(costUsd(table['gpt-6.1-sol'], codex, { billThinking: false }), 0.022);
  close(costUsd(table['gpt-6.1-sol'], codex, { billThinking: true }), 0.027);
  close(costUsd({ input: 4, output: 20 }, tokens), 0.364);
  close(costUsd({ input: 4, output: 20, cacheWrite1h: 0 }, tokens), 0.044);
  assert.equal(costUsd(null, tokens, { billThinking: true }), 0);
  assert.equal(costUsd(table['claude-opus-5-5'], {}), 0);
});

test('seedPrices synchronizes merged snapshot and repricing preserves reported costs', t => {
  const { db } = tempDb(t);
  seedPrices(db, table);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prices').get().n, Object.keys(table).length);
  const custom = { known: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, source: 'test' } };
  seedPrices(db, custom);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prices').get().n, 1);
  const seeded = db.prepare('SELECT * FROM prices').get();
  assert.equal(seeded.input, 2);
  assert.equal(seeded.cache_write_1h, 4);
  assert.equal(seeded.source, 'test');
  assert.ok(seeded.updated_at > 0);
  const rec = { ts_ms: Date.now(), tool: 'pi', model: 'known', session_id: 's', input: 1000,
    output: 2000, thinking: 500, bill_thinking: 1, cache_write_1h: 1000, cost_usd: 999 };
  upsertRecord(db, { ...rec, id: 'priced' });
  upsertRecord(db, { ...rec, id: 'was-unknown', cost_source: 'unknown' });
  upsertRecord(db, { ...rec, id: 'reported', cost_source: 'reported' });
  upsertRecord(db, { ...rec, id: 'missing', model: 'unpriced' });
  assert.equal(repriceAll(db, custom), 3);
  close(db.prepare("SELECT cost_usd FROM records WHERE id='priced'").get().cost_usd, 0.031);
  assert.equal(db.prepare("SELECT cost_source FROM records WHERE id='missing'").get().cost_source, 'unknown');
  assert.equal(db.prepare("SELECT cost_source FROM records WHERE id='was-unknown'").get().cost_source, 'pricing');
  assert.equal(db.prepare("SELECT cost_usd FROM records WHERE id='reported'").get().cost_usd, 999);
  close(totals(db, '1900-01-01', '9999-01-01').costUsd, 999.062);
  const changed = { known: { ...custom.known, input: 4 }, unpriced: custom.known };
  repriceAll(db, changed);
  close(db.prepare("SELECT cost_usd FROM records WHERE id='priced'").get().cost_usd, 0.033);
  assert.equal(db.prepare("SELECT cost_source FROM records WHERE id='missing'").get().cost_source, 'pricing');
  close(totals(db, '1900-01-01', '9999-01-01').costUsd, 999.097);
  repriceAll(db, {});
  assert.equal(totals(db, '1900-01-01', '9999-01-01').costUsd, 999);
});
