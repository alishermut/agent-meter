// Antigravity usage, read from files only. Antigravity (the desktop app in ~/.gemini/antigravity, the agy CLI in
// ~/.gemini/antigravity-cli) keeps a step log per conversation at
// <folder>/brain/<conversation id>/.system_generated/logs/transcript.jsonl.
// Every model call is one MODEL line carrying the model and native token counters:
//   {"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"...","model":"gemini-4-hydrogen-high",
//    "input_tokens":2747,"cache_read_tokens":8235,"output_tokens":82,...}
// input_tokens excludes the cached part (cache_read_tokens is reported separately).
// The same lines are also copied to transcript_full.jsonl and chunks/; only transcript.jsonl is read, because a
// record belongs to the one file that produced it and a second copy would move it between files.
// Nothing here runs or contacts Antigravity: no CLI, no app, no local server. Its limits are not tracked.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles } from '../lib/reader.mjs';
import { loadPrices } from '../lib/prices.mjs';
import { hashId, num, timestamp, priceUsage, requireHome } from './common.mjs';

// Every ~/.gemini/antigravity or ~/.gemini/antigravity-<name> folder (desktop app, CLI, ACP); AIUM_ANTIGRAVITY_HOME
// replaces them with one folder.
export function antigravityFolders({ home, env = process.env }) {
  if (env.AIUM_ANTIGRAVITY_HOME) return [path.resolve(env.AIUM_ANTIGRAVITY_HOME)];
  const gemini = path.join(home, '.gemini');
  try {
    return fs.readdirSync(gemini, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^antigravity(-[a-z0-9]+)?$/i.test(entry.name))
      .map(entry => path.join(gemini, entry.name)).sort();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
}

export function conversationIdFromPath(file) {
  const parts = file.split(/[\\/]/).filter(Boolean);
  // .../brain/<id>/.system_generated/logs/transcript.jsonl
  return parts.length >= 4 && parts.at(-2) === 'logs' && parts.at(-3) === '.system_generated' ? parts.at(-4) : null;
}

export function createAntigravityParser({ table = loadPrices() } = {}) {
  return {
    usesDb: false,
    mutatesStateOnError: false,
    initState: () => ({}),
    parseLine(line, state, ctx) {
      // Only model steps carry counters; skip parsing user input and tool output lines.
      if (!line.includes('_tokens')) return [];
      let parsed;
      try { parsed = JSON.parse(line); } catch { return []; }
      if (!parsed || typeof parsed !== 'object' || parsed.source !== 'MODEL') return [];
      const tokens = { input: num(parsed.input_tokens), output: num(parsed.output_tokens), cacheRead: num(parsed.cache_read_tokens) };
      if (tokens.input + tokens.output + tokens.cacheRead === 0) return [];
      const model = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : 'antigravity-unknown';
      const sessionId = conversationIdFromPath(ctx.file) ?? path.basename(path.dirname(ctx.file));
      // step_index is stable when Antigravity rewrites the log; the line number is only a fallback.
      const step = Number.isInteger(parsed.step_index) && parsed.step_index >= 0 ? 'step' + parsed.step_index : 'line' + ctx.lineNo;
      return [{ id: hashId('antigravity\0' + sessionId + '\0' + step), ts_ms: timestamp(parsed.created_at, ctx.now),
        tool: 'antigravity', account: '', model, session_id: sessionId, ...priceUsage(table, model, tokens, false) }];
    }
  };
}

export function discoverAntigravity({ home, env = process.env, table }) {
  requireHome(home);
  const files = antigravityFolders({ home, env })
    .flatMap(folder => listFiles(path.join(folder, 'brain'), { maxDepth: 3, match: name => name === 'transcript.jsonl' }))
    .filter(file => conversationIdFromPath(file) !== null).sort();
  return files.length ? [{ tool: 'antigravity', files, identityOf: file => path.resolve(file), parser: createAntigravityParser({ table }) }] : [];
}
