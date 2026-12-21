// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import path from 'node:path';
import { listFiles } from '../lib/reader.mjs';
import { loadPrices } from '../lib/prices.mjs';
import { hashId, num, timestamp, priceUsage, requireHome } from './common.mjs';

export function sanitizeModel(value, fallback = 'pi-unknown') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const trimmed = value.trim();
  return trimmed.includes('/') ? trimmed.split('/').pop() || trimmed : trimmed;
}
export function usageFromAny(parsed) {
  const usage = parsed?.message?.usage ?? parsed?.usage ?? parsed?.event?.usage ?? parsed?.payload?.token_usage
    ?? parsed?.message?.payload?.token_usage ?? parsed?.providerData?.rawUsage ?? parsed?.data?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const details = usage.prompt_tokens_details ?? usage.input_tokens_details ?? {};
  const cachedFromDetails = num(details.cached_tokens);
  return {
    input: Math.max(0, num(usage.input_tokens ?? usage.input ?? usage.prompt_tokens ?? usage.input_other ?? usage.tokensIn ?? 0) - cachedFromDetails),
    output: num(usage.output_tokens ?? usage.output ?? usage.completion_tokens ?? usage.tokensOut),
    cacheRead: num(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.input_cache_read ?? usage.cacheReads ?? usage.cacheRead ?? cachedFromDetails),
    cacheWrite5m: num(usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens ?? usage.cache_write_tokens
      ?? usage.input_cache_creation ?? usage.cacheWrites ?? usage.cacheWrite),
    thinking: num(usage.thinking_tokens ?? usage.reasoning_tokens ?? usage.reasoning_output_tokens ?? details.reasoning_tokens)
  };
}
export function createPiParser({ table = loadPrices() } = {}) {
  return {
    usesDb: false,
    mutatesStateOnError: false,
    initState: () => ({}),
    parseLine(line, state, ctx) {
      // Every record path (including the context.append_loop_event wrapper) requires the string value
      // "assistant" as a role, so a line without that text, or a backslash-u escape that could hide it,
      // can never produce a record. Skipping JSON.parse keeps giant irrelevant lines out of memory.
      if (!line.includes('assistant') && !line.includes('\\u')) return [];
      let parsed;
      try { parsed = JSON.parse(line); } catch { return []; }
      const normalized = parsed?.type === 'context.append_loop_event' && parsed.event ? { ...parsed.event, time: parsed.time } : parsed;
      if (normalized?.message?.role !== 'assistant' && normalized?.role !== 'assistant') return [];
      const tokens = usageFromAny(normalized);
      if (!tokens || Object.values(tokens).reduce((sum, value) => sum + value, 0) === 0) return [];
      const model = sanitizeModel(normalized?.model ?? normalized?.modelAlias ?? normalized?.message?.model
        ?? normalized?.providerData?.model ?? normalized?.providerData?.modelId ?? normalized?.payload?.model ?? normalized?.data?.model);
      return [{ id: hashId('pi\0' + ctx.identity + '\0' + ctx.lineNo),
        ts_ms: timestamp(normalized?.timestamp ?? normalized?.ts ?? normalized?.time ?? normalized?.message?.timestamp ?? normalized?.payload?.timestamp, ctx.now),
        tool: 'pi', account: '', model,
        // The requested file-stem rule intentionally omits the installed
        // bundle's extractSessionId2 underscore-suffix special case.
        session_id: path.basename(ctx.file, path.extname(ctx.file)), ...priceUsage(table, model, tokens, true) }];
    }
  };
}
export function discoverPi({ home, env = process.env, table }) {
  requireHome(home);
  const root = env.PI_CODING_AGENT_DIR ? path.join(env.PI_CODING_AGENT_DIR, 'sessions') : path.join(home, '.pi', 'agent', 'sessions');
  const files = listFiles(root, { match: name => name.endsWith('.jsonl') });
  return files.length ? [{ tool: 'pi', files, identityOf: file => path.resolve(file), parser: createPiParser({ table }) }] : [];
}
