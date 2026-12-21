// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import path from 'node:path';
import { listFiles } from '../lib/reader.mjs';
import { loadPrices } from '../lib/prices.mjs';
import { hashId, timestamp, priceUsage, requireHome } from './common.mjs';

const unknownModel = 'grok-unknown';
const stringValue = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const turnNum = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
function nonNegativeInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
}
export function sessionIdFromPath(file) {
  const parts = file.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts.at(-2) : null;
}
export function cwdFromPath(file) {
  const parts = file.split(/[\\/]/).filter(Boolean);
  if (parts.length < 3 || parts.at(-1) !== 'updates.jsonl') return undefined;
  try { return decodeURIComponent(parts.at(-3)) || undefined; } catch { return undefined; }
}
export function createGrokParser({ table = loadPrices() } = {}) {
  function buildResult(turn, ctx) {
    if (!turn || turn.maxTotal - turn.baselineTotal <= 0) return [];
    const tokens = { input: turn.maxTotal - turn.baselineTotal };
    return [{ id: hashId('grok-legacy\0' + ctx.identity + '\0' + turn.lineNo, 16), ts_ms: turn.timestamp,
      tool: 'grok', account: '', model: turn.model, session_id: turn.sessionId,
      ...priceUsage(table, turn.model, tokens, false) }];
  }
  function turnRecord(parsed, update, ctx) {
    const usage = update.usage, params = parsed.params ?? {};
    const models = usage.modelUsage && typeof usage.modelUsage === 'object' ? Object.keys(usage.modelUsage).filter(Boolean) : [];
    const model = models[0] ?? 'grok';
    const cacheRead = turnNum(usage.cachedReadTokens), cacheWrite5m = turnNum(usage.cacheCreationTokens);
    const tokens = { input: Math.max(0, turnNum(usage.inputTokens) - cacheRead - cacheWrite5m),
      output: turnNum(usage.outputTokens), cacheRead, cacheWrite5m };
    if (Object.values(tokens).reduce((sum, value) => sum + value, 0) === 0) return [];
    const reported = typeof usage.costUsdTicks === 'number' && Number.isFinite(usage.costUsdTicks) && usage.costUsdTicks >= 0
      ? usage.costUsdTicks / 1e10 : null;
    const sessionId = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : sessionIdFromPath(ctx.file) ?? path.basename(ctx.file, '.jsonl');
    const promptId = typeof update.prompt_id === 'string' ? update.prompt_id : String(ctx.lineNo);
    const rawTs = params._meta?.agentTimestampMs ?? parsed.timestamp;
    // The turn patch accepts numeric timestamps only; legacy uses timestamp().
    const tsMs = typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs < 1e12 ? rawTs * 1000 : rawTs : ctx.now;
    return [{ id: hashId('grok-turn\0' + sessionId + '\0' + promptId), ts_ms: tsMs,
      tool: 'grok', account: '', model, session_id: sessionId, ...priceUsage(table, model, tokens, false),
      ...(reported === null ? {} : { cost_usd: reported, cost_source: 'reported' }) }];
  }
  return {
    usesDb: false,
    initState: () => ({ mode: null, currentModel: unknownModel, lastTotal: null, activeTurn: null, fallback: null }),
    beginRead(file, state, ctx) {
      if (state.mode === 'turn') return;
      let hasTurns = false, dropsFallback = false;
      for (const line of ctx.peek()) {
        if (line.includes('"turn_completed"')) { hasTurns = true; break; }
        if (!ctx.fromStart && state.fallback && !state.activeTurn) {
          try {
            const parsed = JSON.parse(line);
            dropsFallback ||= parsed?.method === 'session/update' && parsed?.params?.update?.sessionUpdate === 'user_message_chunk';
          } catch { /* Malformed lines are ignored by the parser too. */ }
        }
      }
      if (ctx.fromStart) state.mode = hasTurns ? 'turn' : 'legacy';
      // The bundle discards pre-user fallback estimates on the first explicit
      // user turn. Re-read to retract a fallback already emitted at an earlier EOF.
      else if (hasTurns || dropsFallback) return { reset: true };
    },
    parseLine(line, state, ctx) {
      let parsed;
      try { parsed = JSON.parse(line); } catch { return []; }
      if (state.mode === 'turn') {
        const update = parsed?.params?.update;
        return update?.sessionUpdate === 'turn_completed' && update.usage && typeof update.usage === 'object'
          ? turnRecord(parsed, update, ctx) : [];
      }
      if (parsed?.method !== 'session/update' || !parsed.params) return [];
      const params = parsed.params, update = params.update;
      const model = stringValue(update?._meta?.modelId) ?? stringValue(params._meta?.modelId);
      if (model) state.currentModel = model;
      const recordTimestamp = timestamp(params._meta?.agentTimestampMs ?? update?._meta?.agentTimestampMs
        ?? params.timestamp ?? parsed.timestamp ?? parsed.ts, ctx.now);
      const sessionId = stringValue(params.sessionId) ?? sessionIdFromPath(ctx.file) ?? path.basename(ctx.file, '.jsonl');
      let completed = [];
      if (update?.sessionUpdate === 'user_message_chunk') {
        if (state.activeTurn) completed = buildResult(state.activeTurn, ctx);
        state.fallback = null;
        state.activeTurn = { baselineTotal: state.lastTotal ?? 0, maxTotal: state.lastTotal ?? 0,
          lineNo: ctx.lineNo, timestamp: recordTimestamp, model: state.currentModel, sessionId };
      }
      const total = nonNegativeInteger(params._meta?.totalTokens ?? update?._meta?.totalTokens ?? update?.totalTokens ?? params.totalTokens);
      if (total === null || (state.lastTotal !== null && total < state.lastTotal)) return completed;
      if (state.activeTurn) {
        if (total > state.activeTurn.maxTotal) {
          state.activeTurn.maxTotal = total;
          state.activeTurn.timestamp = recordTimestamp;
          state.activeTurn.sessionId = sessionId;
        }
        if (state.activeTurn.model === unknownModel && state.currentModel !== unknownModel) state.activeTurn.model = state.currentModel;
      } else {
        if (!state.fallback) state.fallback = { baselineTotal: 0, maxTotal: total, lineNo: ctx.lineNo,
          timestamp: recordTimestamp, model: state.currentModel, sessionId };
        else if (total > state.fallback.maxTotal) {
          state.fallback.maxTotal = total;
          state.fallback.timestamp = recordTimestamp;
          state.fallback.sessionId = sessionId;
        }
        if (state.fallback.model === unknownModel && state.currentModel !== unknownModel) state.fallback.model = state.currentModel;
      }
      if (state.lastTotal === null || total > state.lastTotal) state.lastTotal = total;
      return completed;
    },
    finishFile(state, ctx) {
      // EOF emits the same provisional turn ID without clearing its state.
      // Appended totals then update it, matching a full-file AIUsage parse.
      return state.mode === 'turn' ? [] : buildResult(state.activeTurn ?? state.fallback, ctx);
    }
  };
}
export function discoverGrok({ home, env = process.env, table }) {
  requireHome(home);
  const files = listFiles(path.join(env.GROK_HOME || path.join(home, '.grok'), 'sessions'), { match: name => name.endsWith('.jsonl') });
  // Follow this task's all-jsonl discovery rule. The installed bundle's source
  // list filters Grok to updates.jsonl; cwdFromPath retains that file convention.
  return files.length ? [{ tool: 'grok', files, identityOf: file => path.resolve(file), parser: createGrokParser({ table }) }] : [];
}
