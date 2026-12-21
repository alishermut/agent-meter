// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import { createRequire } from 'node:module';
import { resolvePrice } from '../lib/prices.mjs';
import { costUsd } from '../lib/cost.mjs';
const require = createRequire(import.meta.url);
let createHash;

export function hashId(value, length) {
  createHash ??= require('node:crypto').createHash;
  const hex = createHash('sha256').update(value).digest('hex');
  return length === undefined ? hex : hex.slice(0, length);
}
export function requireHome(home) {
  if (typeof home !== 'string' || !home) throw new TypeError('An explicit home directory is required');
}
export function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
export function timestamp(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const number = Number(value);
    if (Number.isFinite(number)) return number < 1e12 ? number * 1000 : number;
    const parsed = new Date(value).getTime();
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}
export function priceUsage(table, model, tokens, billThinking, price = resolvePrice(table, model)) {
  return { input: tokens.input ?? 0, output: tokens.output ?? 0, cache_read: tokens.cacheRead ?? 0,
    cache_write_5m: tokens.cacheWrite5m ?? 0, cache_write_1h: tokens.cacheWrite1h ?? 0,
    thinking: tokens.thinking ?? 0, bill_thinking: billThinking ? 1 : 0,
    cost_usd: costUsd(price, tokens, { billThinking }), cost_source: price ? 'pricing' : 'unknown' };
}
