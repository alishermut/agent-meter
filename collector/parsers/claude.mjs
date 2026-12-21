// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import fs from 'node:fs';
import path from 'node:path';
import { hashId } from './common.mjs';
import { listFiles } from '../lib/reader.mjs';
import { upsertRecord } from '../lib/db.mjs';
import { loadConfig, canonicalAccount } from '../lib/config.mjs';
import { loadPrices, resolvePrice } from '../lib/prices.mjs';
import { costUsd } from '../lib/cost.mjs';

function configDirOf(file) {
  const match = /[\\/](\.claude(?:-[^\\/]+)?)[\\/]projects[\\/]/.exec(file);
  return match ? match[1] : '.claude';
}
export function folderAccount(file) {
  const folder = configDirOf(file);
  return folder === '.claude' ? 'claude-code' : 'claude-' + folder.slice(8).toLowerCase().replace(/[^a-z0-9-]/g, '-');
}
export function createClaudeParser({ table, claudeAccounts, accountAliases = {} } = {}) {
  if (table === undefined || claudeAccounts === undefined) {
    const config = loadConfig();
    table ??= loadPrices({ overrides: config.prices });
    claudeAccounts ??= config.claudeAccounts;
  }
  const statements = new WeakMap();
  function statement(db, sql) {
    if (!statements.has(db)) statements.set(db, new Map());
    const cache = statements.get(db);
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  }
  function account(state) { return canonicalAccount({ accountAliases }, mappedAccount(state)); }
  function mappedAccount(state) {
    if (!Object.keys(claudeAccounts).length) return state.folderDefault;
    const org = state.org ?? state.folderOrg ?? null;
    if (org && Object.hasOwn(claudeAccounts, org) && claudeAccounts[org]) return claudeAccounts[org];
    return org ? 'claude-org-' + org.slice(0, 8).toLowerCase() : state.folderDefault;
  }
  function remember(file, org, db) {
    if (!db || !org) return;
    statement(db, 'INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)').run(`claude_folder_org:${configDirOf(file)}`, org);
  }
  function setOrg(file, org, state, ctx) {
    const hadOrg = state.org !== null;
    state.org = org;
    remember(file, org, ctx.db);
    if (!hadOrg && state.noOrgThrough !== undefined && ctx.db) {
      // Preserve provenance and use normal bookkeeping, including records from
      // earlier committed batches. Rows overwritten by another file stay there.
      const select = statement(ctx.db, `SELECT rowid AS cursor_id,* FROM records
        WHERE file_id=? AND line_no<=? AND rowid>? ORDER BY rowid LIMIT 1000`);
      let cursor = 0;
      while (true) {
        const rows = select.all(ctx.fileId, state.noOrgThrough, cursor);
        if (!rows.length) break;
        for (const row of rows) upsertRecord(ctx.db, { ...row, account: account(state) });
        cursor = rows.at(-1).cursor_id;
      }
      delete state.noOrgThrough;
    }
  }
  return {
    usesDb: true,
    writesDbOnLine(line) {
      // Usage messages only SELECT existing completeness; org attachments write
      // metadata/re-tags. Treat any JSON escape conservatively, including an
      // escaped credential_org value, before JSON.parse decodes it.
      return typeof line !== 'string' || line.includes('"credential_org"') || line.includes('\\');
    },
    mutatesStateOnError(line) {
      // Only usage messages and org attachments can change state. Escaped JSON
      // keys/values take the conservative path so Unicode escapes remain safe.
      return typeof line !== 'string' || line.includes('"message"') || line.includes('"credential_org"') || line.includes('\\');
    },
    initState(file) { return { org: null, folderDefault: folderAccount(file) }; },
    beginRead(file, state, ctx) {
      const key = `claude_folder_org:${configDirOf(file)}`;
      state.folderOrg = statement(ctx.db, 'SELECT value FROM meta WHERE key=?').get(key)?.value ?? null;
      // No whole-file pre-scan for the first org: that read every new file
      // twice. Records before the first credential_org attachment are tagged
      // with the folder default and setOrg() re-tags them (via noOrgThrough)
      // the moment the first org is parsed, in the same scan, so the final
      // accounts equal AIUsage's first-occurrence seeding. On resume the latest
      // org is retained instead of re-seeding the file's first org.
    },
    parseLine(line, state, ctx) {
      // Only usage messages and org attachments matter. Keys cannot hide the
      // literal text unless written with \\u escapes, so skip the JSON.parse
      // for everything else (the vast majority of lines).
      if (!line.includes('"usage"') && !line.includes('"credential_org"') && !line.includes('\\u')) return [];
      let parsed;
      try { parsed = JSON.parse(line); } catch { return []; }
      const attachment = parsed?.type === 'attachment' ? parsed.attachment : null;
      if (attachment?.type === 'credential_org' && typeof attachment.organizationUuid === 'string') {
        setOrg(ctx.file, attachment.organizationUuid, state, ctx);
      }
      if (!parsed?.message?.usage) return [];
      const message = parsed.message, usage = message.usage;
      const model = message.model ?? 'unknown';
      if (model === '<synthetic>') return [];
      const rawTs = message.timestamp ?? parsed.timestamp ?? ctx.now ?? Date.now();
      const tsMs = typeof rawTs === 'number' ? rawTs : new Date(rawTs).getTime();
      if (!Number.isFinite(tsMs)) return [];
      const key = message.id !== undefined && message.id !== null ? 'claude-msg\0' + message.id
        : 'claude-line\0' + ctx.identity + '\0' + ctx.lineNo;
      const id = hashId(key, 16);
      const output = usage.output_tokens ?? 0;
      const db = ctx.db;
      if (db) {
        const previous = statement(db, 'SELECT output,ts_ms FROM records WHERE id=?').get(id);
        // Streamed copies can appear later in another file or the same file.
        // Prefer final usage over file order; equal completeness still permits
        // an idempotent re-read. setOrg re-tags bypass this ingestion guard.
        if (previous && (output < previous.output || (output === previous.output && tsMs < previous.ts_ms))) return [];
      }
      const totalWrite = usage.cache_creation_input_tokens ?? 0;
      const h1 = Math.min(totalWrite, Math.max(0, usage.cache_creation?.ephemeral_1h_input_tokens ?? 0));
      const tokens = { input: usage.input_tokens ?? 0, output,
        cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite5m: totalWrite - h1,
        cacheWrite1h: h1, thinking: usage.thinking_tokens ?? 0 };
      const price = model === 'unknown' ? null : resolvePrice(table, model);
      if (state.org === null) state.noOrgThrough = ctx.lineNo;
      return [{ id, ts_ms: tsMs,
        tool: 'claude', account: account(state), model,
        session_id: typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : path.basename(ctx.file, path.extname(ctx.file)),
        input: tokens.input, output: tokens.output, cache_read: tokens.cacheRead,
        cache_write_5m: tokens.cacheWrite5m, cache_write_1h: tokens.cacheWrite1h,
        thinking: tokens.thinking, bill_thinking: 1,
        cost_usd: costUsd(price, tokens, { billThinking: true }), cost_source: price ? 'pricing' : 'unknown' }];
    }
  };
}

export function discoverClaude({ home, env = process.env, config, table }) {
  if (typeof home !== 'string' || !home) throw new TypeError('An explicit home directory is required');
  config ??= loadConfig();
  table ??= loadPrices({ overrides: config.prices ?? {} });
  return discoverClaudeFolders({ home, env }).map(folder => ({ tool: 'claude',
    files: listFiles(path.join(folder, 'projects'), { match: name => path.extname(name) === '.jsonl' }),
    identityOf: file => path.resolve(file), parser: createClaudeParser({ table, claudeAccounts: config.claudeAccounts ?? {}, accountAliases: config.accountAliases ?? {} }) }));
}

// Only list directories and inspect the projects directory. Never inspect account credentials.
export function discoverClaudeFolders({ home, env = process.env }) {
  if (typeof home !== 'string' || !home) throw new TypeError('An explicit home directory is required');
  const directories = [env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')];
  try {
    for (const name of fs.readdirSync(home).sort()) {
      if (/^\.claude-[^\\/]+$/.test(name)) directories.push(path.join(home, name));
    }
  } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error; }
  const folders = [];
  for (const directory of new Set(directories.map(dir => path.resolve(dir)))) {
    try { if (!fs.statSync(path.join(directory, 'projects')).isDirectory()) continue; }
    catch { continue; }
    folders.push(directory);
  }
  return folders;
}
