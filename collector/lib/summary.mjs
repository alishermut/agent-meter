import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { localDay, totals, byTool, getMeta } from './db.mjs';
import { rollingWindow } from './ranges.mjs';
import { resolvedAliases } from './config.mjs';

const defaultNames = { 'claude-code': 'Claude', 'claude-globex': 'Claude (Globex)',
  'claude-acme': 'Claude (Acme)', codex: 'Codex',
  'codex-work': 'Codex Work', 'codex-work-2': 'Codex Work 2', grok: 'Grok', pi: 'Pi', antigravity: 'Antigravity' };
const pause = new Int32Array(new SharedArrayBuffer(4));
const require = createRequire(import.meta.url);
export function displayName(tool, account = '', config = {}) {
  const id = account || tool;
  return config.accountNames?.[id] ?? config.toolNames?.[tool] ?? defaultNames[id] ?? id;
}
export function sortToolsByTokens(rows) {
  return rows.sort((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function localIso(ms) {
  const date = new Date(ms), offset = -date.getTimezoneOffset();
  const pad = (value, length = 2) => String(value).padStart(length, '0');
  return `${localDay(ms)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    + `${offset >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}
export function buildSummary(db, { now = Date.now(), config = {} } = {}) {
  const ms = now instanceof Date ? now.getTime() : typeof now === 'function' ? now() : now;
  const today = new Date(ms);
  if (!Number.isFinite(today.getTime())) throw new RangeError('Invalid summary time');
  const month = rollingWindow('30d', ms);
  const stored = db.prepare("SELECT value FROM meta WHERE key='last_run'").get();
  const run = stored ? JSON.parse(stored.value) : {};
  const warnings = (Array.isArray(run.errors) ? run.errors : []).map(error => `${error.file}: ${error.message}`);
  const devices = db.prepare(`SELECT id,name,local,first_seen_ms AS firstSeenMs,last_seen_ms AS lastSeenMs,last_sync_ms AS lastSyncMs,skew_ms AS skewMs FROM devices ORDER BY local DESC,first_seen_ms,id`)
    .all().map(d => ({ ...d, local: Boolean(d.local) }));
  for (const device of devices) if (Math.abs(device.skewMs ?? 0) > 120000) warnings.push(`Clock skew on ${device.name}: ${Math.round(device.skewMs / 1000)} seconds`);
  const sync = { ok: true, lastAttemptMs: null, lastOkMs: null, message: '', pendingPush: 0,
    ...JSON.parse(getMeta(db, 'sync_status') ?? '{}'), role: config.sync?.role ?? 'standalone' };
  if (sync.role === 'spoke') {
    const id = getMeta(db, 'device_id') ?? '';
    const ack = db.prepare("SELECT rev FROM sync_cursors WHERE peer='hub' AND origin=?").get(id)?.rev ?? 0;
    sync.pendingPush = db.prepare('SELECT COUNT(*) AS n FROM (SELECT id FROM records WHERE device=? AND rev>? UNION ALL SELECT id FROM tombstones WHERE device=? AND rev>?)').get(id, ack, id, ack).n;
  }
  const aliases = resolvedAliases(config); // one line per account across machines
  const makeRanges = device => {
    const ranges = {};
    for (const name of ['today', 'week', 'month']) {
      const { from, to, label } = rollingWindow(name, ms);
      const values = totals(db, from, to, { device, aliases });
      ranges[name] = { from, to, label, costUsd: values.costUsd, tokens: values.tokens, input: values.input, output: values.output,
        cacheRead: values.cacheRead, cacheWrite: values.cacheWrite, sessions: values.sessions, records: values.records,
        tools: sortToolsByTokens(byTool(db, from, to, { device, aliases }).map(row => {
          const id = row.account || row.tool;
          const name = displayName(row.tool, row.account, config);
          return { id, tool: row.tool, account: row.account, name, costUsd: row.costUsd, tokens: row.tokens, sessions: row.sessions };
        })) };
    }
    return ranges;
  };
  const ranges = makeRanges();
  const byDevice = Object.fromEntries(devices.map(d => [d.id, makeRanges(d.id)]));
  return { version: 1, generatedAt: localIso(ms), generatedAtMs: ms,
    lastRun: { ms: run.ms ?? 0, maxRssMb: run.maxRssMb ?? 0, filesRead: run.filesRead ?? 0,
      recordsUpserted: run.recordsUpserted ?? 0, errors: Array.isArray(run.errors) ? run.errors.length : 0 },
    ok: !run.fatal, warnings: [...warnings, ...(run.fatal ? [run.fatal] : [])],
    unknownModels: db.prepare(`SELECT tool,model,SUM(unknown_records) AS records FROM day_model_sessions
      WHERE day>=? AND day<? GROUP BY tool,model HAVING SUM(unknown_records)>0 ORDER BY tool,model`)
      .all(month.from, month.to).map(row => ({ ...row })), ranges, devices, byDevice, sync };
}

export function writeJsonAtomic(file, summary) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${require('node:crypto').randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temp, 'wx');
    try {
      fs.writeFileSync(fd, Buffer.from(JSON.stringify(summary) + '\n'));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const deadline = performance.now() + 5000;
    let backoff = 2;
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temp, file); break; }
      catch (error) {
        const remaining = deadline - performance.now();
        if (!['EPERM', 'EBUSY'].includes(error.code) || remaining <= 0) throw error;
        // A busy reader can outlast a fixed number of attempts. Bound retries by
        // elapsed time and vary their spacing to avoid repeatedly colliding with
        // a polling reader on Windows' coarse timer ticks. Keep the old file intact.
        // Brief bursts also catch gaps between readers without a timer wakeup.
        if (attempt % 5 === 4) {
          Atomics.wait(pause, 0, 0, Math.min(remaining, 1 + Math.random() * backoff));
          backoff = Math.min(100, backoff * 2);
        }
      }
    }
  } finally { fs.rmSync(temp, { force: true }); }
}
export const writeSummary = writeJsonAtomic;
