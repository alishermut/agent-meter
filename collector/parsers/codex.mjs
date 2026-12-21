// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles } from '../lib/reader.mjs';
import { loadPrices, resolvePrice } from '../lib/prices.mjs';
import { hashId, priceUsage, requireHome } from './common.mjs';
import { codexLimits } from '../lib/limit-values.mjs';
import { withTransaction } from '../lib/db.mjs';

export function codexIdentity(file) {
  const name = path.basename(file).replace(/\.zst$/, '').replace(/\.jsonl$/, '');
  return /^rollout-.+T.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(name)?.[1] ?? name;
}
function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}
// Rate limits are kept per account: the personal login under 'codex_rate_limits', another login (a ~/.codex-<name>
// folder, e.g. the company Codex Work) under 'codex_rate_limits:<account>'.
export const codexLimitsKey = account => account ? 'codex_rate_limits:' + account : 'codex_rate_limits';
// One Codex login can be switched between ChatGPT accounts. Every token_count event records the plan of the account
// in use (rate_limits.plan_type), so config.codexPlanAccounts can map a plan to an account, e.g.
// {"self_serve_business_prolite": "codex-work"}: that event's usage and limits then count for that account.
// A company workspace reports credits (rate_limits.credits.has_credits true) and a personal account does not, so
// config.codexCreditsAccount (e.g. "codex-work") takes the events of an unmapped plan that come with credits: a new
// company account can first report a personal-looking plan ("pro"). Other unmapped events keep the folder's account.
// Both rules apply only to the personal login (account ''). A ~/.codex-<name> folder is one account's own login, and
// two company accounts report the same plan, so its events always count for the folder (~/.codex-work-2 stays
// "codex-work-2" even when its plan is mapped to "codex-work").
export function createCodexParser({ table = loadPrices(), account = '', planAccounts = {}, creditsAccount = '' } = {}) {
  const accountFor = (plan, hasCredits) => account ? account
    : (typeof plan === 'string' && Object.hasOwn(planAccounts, plan) && typeof planAccounts[plan] === 'string')
      ? planAccounts[plan] : hasCredits === true && creditsAccount ? creditsAccount : account;
  return {
    usesDb: true,
    writesDbOnLine: line => line.includes('"rate_limits"') || line.includes('\\u'),
    initState: () => ({ currentModel: null, lastTotal: null, plan: null, hasCredits: null }),
    parseLine(line, state, ctx) {
      // Only turn_context (model) and token_count (usage) values matter, and each is read as the exact string
      // value of a `type` field. Those literals cannot appear on a line that lacks them unless a backslash-u
      // escape hides one, so everything else (tool output, images, giant messages) skips JSON.parse.
      if (!line.includes('"turn_context"') && !line.includes('"token_count"') && !line.includes('\\u')) return [];
      let parsed;
      try { parsed = JSON.parse(line); } catch { return []; }
      if (!parsed || typeof parsed !== 'object') return [];
      const payload = parsed.event_msg?.payload ?? (parsed.type === 'event_msg' || parsed.type === 'response_item' ? parsed.payload : undefined);
      const turn = parsed.type === 'turn_context' ? parsed.payload : undefined;
      if (turn?.model) state.currentModel = turn.model;
      if (parsed.payload?.type === 'turn_context' && parsed.payload.model) state.currentModel = parsed.payload.model;
      if (payload?.type === 'turn_context' && payload.model) state.currentModel = payload.model;
      if (payload?.type !== 'token_count') return [];
      const rawTs = parsed.event_msg?.timestamp ?? parsed.timestamp ?? ctx.now;
      const tsMs = typeof rawTs === 'number' ? rawTs : new Date(rawTs).getTime();
      // The plan travels with the rate limits; a token_count without them keeps the last plan seen in the file.
      if (typeof payload.rate_limits?.plan_type === 'string' && payload.rate_limits.plan_type) state.plan = payload.rate_limits.plan_type;
      if (payload.rate_limits) state.hasCredits = payload.rate_limits.credits?.has_credits === true;
      const eventAccount = accountFor(state.plan, state.hasCredits);
      if (Number.isFinite(tsMs) && payload.rate_limits && ctx.db) {
        const limits = codexLimits(payload.rate_limits, tsMs), limitsKey = codexLimitsKey(eventAccount);
        const previous = ctx.db.prepare('SELECT value FROM meta WHERE key=?').get(limitsKey);
        let eventMs = -Infinity;
        try { eventMs = JSON.parse(previous?.value ?? 'null')?.eventMs ?? -Infinity; } catch { /* Replace malformed metadata. */ }
        if (limits && tsMs > eventMs) ctx.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(limitsKey, JSON.stringify(limits));
      }
      const usage = payload.last_token_usage ?? payload.info?.last_token_usage;
      if (!usage) return [];
      const model = payload.model ?? parsed.model ?? state.currentModel ?? 'unknown';
      if (!Number.isFinite(tsMs)) return [];
      // Codex can re-emit a token_count (e.g. on rate-limit updates) with the
      // same cumulative total; that is not new usage.
      const total = payload.info?.total_token_usage ?? payload.total_token_usage;
      const hasTotal = total && typeof total === 'object';
      if (hasTotal && sameValue(state.lastTotal ?? null, total)) return [];
      if (hasTotal) state.lastTotal = total;
      const cacheRead = usage.cached_input_tokens ?? 0, cacheWrite5m = usage.cache_write_input_tokens ?? 0;
      const tokens = { input: Math.max(0, (usage.input_tokens ?? 0) - cacheRead - cacheWrite5m),
        output: usage.output_tokens ?? 0, cacheRead, cacheWrite5m, thinking: usage.reasoning_output_tokens ?? 0 };
      return [{ id: hashId('codex\0' + ctx.identity + '\0' + ctx.lineNo, 16), ts_ms: tsMs, tool: 'codex', account: eventAccount,
        model, session_id: ctx.identity,
        ...priceUsage(table, model, tokens, false, model === 'unknown' ? null : resolvePrice(table, model)) }];
    }
  };
}
// Codex logins: CODEX_HOME (or ~/.codex) is the personal one, account ''; each ~/.codex-<name> folder with sessions is
// another login, account 'codex-<name>' (~/.codex-work is the company "Codex Work"). Only folder names and session
// files are read, never auth.json.
export function discoverCodexHomes({ home, env = process.env }) {
  requireHome(home);
  const homes = [{ root: path.resolve(env.CODEX_HOME || path.join(home, '.codex')), account: '' }];
  try {
    for (const name of fs.readdirSync(home).sort()) {
      const match = /^\.codex-([a-z0-9][a-z0-9_-]*)$/i.exec(name);
      if (match) homes.push({ root: path.resolve(home, name), account: 'codex-' + match[1].toLowerCase() });
    }
  } catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
  const seen = new Set();
  return homes.filter(h => !seen.has(h.root.toLowerCase()) && seen.add(h.root.toLowerCase()));
}
export function discoverCodex({ home, env = process.env, table, config = {} }) {
  const sources = [], planAccounts = config.codexPlanAccounts ?? {}, creditsAccount = config.codexCreditsAccount ?? '';
  for (const { root, account } of discoverCodexHomes({ home, env })) {
    const files = [...listFiles(path.join(root, 'sessions'), { match: name => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst') }),
      ...listFiles(path.join(root, 'archived_sessions'), { match: name => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'), maxDepth: 0 })].sort();
    if (files.length) sources.push({ tool: 'codex', files, identityOf: codexIdentity, parser: createCodexParser({ table, account, planAccounts, creditsAccount }) });
  }
  return sources;
}
// When codexPlanAccounts or codexCreditsAccount changes, Codex records already read carry the old accounts. Once per change, every Codex
// file is read again from its start: the reader keeps no position, the records keep their ids (file + line) and get
// the new account, and the per-account limits are rebuilt from the events. Nothing is deleted.
export function rereadCodexForPlanAccounts(db, config = {}) {
  // Stored as before when codexCreditsAccount is not set, so adding this setting is what triggers the re-read.
  // '|folder-first' (1.10.2): with a mapping set, events of a ~/.codex-<name> folder no longer follow it, so an
  // install that read them with a mapping re-reads once. Without a mapping nothing changed and nothing is re-read.
  const mapped = Object.keys(config.codexPlanAccounts ?? {}).length > 0 || !!config.codexCreditsAccount;
  const wanted = JSON.stringify(config.codexPlanAccounts ?? {}) + (config.codexCreditsAccount ? '|credits:' + config.codexCreditsAccount : '')
    + (mapped ? '|folder-first' : '');
  const done = db.prepare("SELECT value FROM meta WHERE key='codex_plan_accounts'").get()?.value ?? '{}';
  if (done === wanted) return false;
  withTransaction(db, () => {
    db.prepare("UPDATE files SET offset=0, line_no=0, size=0, state_json=NULL WHERE tool='codex'").run();
    db.prepare("DELETE FROM meta WHERE key='codex_rate_limits' OR key LIKE 'codex_rate_limits:%'").run();
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('codex_plan_accounts',?)").run(wanted);
  });
  return true;
}
