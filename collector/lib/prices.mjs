// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import fs from 'node:fs';
import { configPath } from './paths.mjs';
import { withTransaction } from './db.mjs';

// The first eight entries are AIUsage's PROVIDER_PREFIXES, in its original order.
// Also accept anthropic/, explicitly required by the collector contract.
export const PROVIDER_PREFIXES = Object.freeze([
  'accounts/fireworks/models/', 'moonshotai/', 'z-ai/', 'zai-org/',
  'frank/', 'nvidia/', 'glink/', 'antchat/', 'anthropic/'
]);
// AIUsage's non-self curated aliases. Exported reference aliases are self aliases,
// which are already covered by the exact-key lookup.
export const ALIASES = Object.freeze({
  'gemini-3.1-pro': 'gemini-3.1-pro-preview',
  'gemini-3.1-pro-high': 'gemini-3.1-pro-preview',
  'gemini-3.1-pro-low': 'gemini-3.1-pro-preview',
  'gemini-3-pro': 'gemini-3-pro-preview',
  'gemini-3-pro-high': 'gemini-3-pro-preview',
  'gemini-3-pro-low': 'gemini-3-pro-preview',
  'gemini-3-flash': 'gemini-3-flash-preview'
});
const resolutions = new WeakMap();

// Tables are snapshots: replace the table to invalidate cached resolutions.
// loadPrices freezes its snapshot, including each model's prices.
export function loadPrices({ overrides } = {}) {
  if (overrides === undefined) {
    try {
      overrides = JSON.parse(fs.readFileSync(configPath(), 'utf8')).prices ?? {};
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      overrides = {};
    }
  }
  const { models } = JSON.parse(fs.readFileSync(new URL('../prices.json', import.meta.url), 'utf8'));
  for (const [key, value] of Object.entries(overrides)) models[key] = { ...models[key], ...value };
  for (const value of Object.values(models)) Object.freeze(value);
  return Object.freeze(models);
}

export function resolvePrice(table, model) {
  if (!resolutions.has(table)) resolutions.set(table, new Map());
  const cache = resolutions.get(table);
  if (cache.has(model)) return cache.get(model);
  const result = resolveUncached(table, model);
  cache.set(model, result);
  return result;
}

function resolveUncached(table, model) {
  if (Object.hasOwn(table, model)) return table[model];
  // Materialize aliases as AIUsage does in its effective price table, including
  // them in the subsequent provider and longest-prefix resolution.
  const effective = { ...table };
  for (const [alias, key] of Object.entries(ALIASES)) {
    if (!Object.hasOwn(effective, alias) && Object.hasOwn(table, key)) effective[alias] = table[key];
  }
  if (Object.hasOwn(effective, model)) return effective[model];
  let stripped = model;
  for (const prefix of PROVIDER_PREFIXES) {
    if (stripped.startsWith(prefix)) {
      stripped = stripped.slice(prefix.length);
      break;
    }
  }
  if (stripped !== model) {
    const lower = stripped.toLowerCase();
    if (Object.hasOwn(effective, lower)) return effective[lower];
    if (Object.hasOwn(effective, stripped)) return effective[stripped];
  }
  let bestPrefix = '';
  let bestEntry = null;
  for (const candidate of [model, stripped, stripped.toLowerCase()]) {
    for (const [prefix, entry] of Object.entries(effective)) {
      if (candidate.startsWith(prefix) && prefix.length > bestPrefix.length) {
        bestPrefix = prefix;
        bestEntry = entry;
      }
    }
  }
  return bestEntry;
}

export function seedPrices(db, table) {
  withTransaction(db, () => {
    const insert = db.prepare(`INSERT INTO prices
      (model_key,input,output,cache_read,cache_write_5m,cache_write_1h,source,updated_at)
      VALUES(?,?,?,?,?,?,?,?)`);
    const updatedAt = Date.now();
    db.exec('DELETE FROM prices');
    for (const [key, price] of Object.entries(table)) {
      insert.run(key, price.input, price.output, price.cacheRead ?? null,
        price.cacheWrite5m ?? null, price.cacheWrite1h ?? null, price.source ?? 'config', updatedAt);
    }
  });
}
