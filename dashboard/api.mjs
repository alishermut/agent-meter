import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { totals, byTool, localDay, accountExpr, aliasParams } from '../collector/lib/db.mjs';
import { resolvedAliases } from '../collector/lib/config.mjs';
import { displayName, localIso, sortToolsByTokens } from '../collector/lib/summary.mjs';
import { canonicalRange, rollingWindow } from '../collector/lib/ranges.mjs';

export class BadRequest extends Error {}
const statements = new WeakMap();
function statement(db, sql) {
  if (!statements.has(db)) statements.set(db, new Map());
  const cache = statements.get(db);
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}
export const emptyTotals = () => ({ costUsd: 0, tokens: 0, input: 0, output: 0, cacheRead: 0,
  cacheWrite: 0, thinking: 0, records: 0, sessions: 0 });
const sums = `COALESCE(SUM(cost_usd),0) AS costUsd,
  COALESCE(SUM(input+output+cache_read+cache_write),0) AS tokens,
  COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output,
  COALESCE(SUM(cache_read),0) AS cacheRead, COALESCE(SUM(cache_write),0) AS cacheWrite,
  COALESCE(SUM(thinking),0) AS thinking, COALESCE(SUM(records),0) AS records`;

export function parameters(params, allowed) {
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new BadRequest(`Unexpected or repeated parameter: ${key}`);
  }
}
function dayNumber(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '') || day.startsWith('0000')) throw new BadRequest('Dates must be YYYY-MM-DD');
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new BadRequest('Invalid calendar date');
  return date.getTime() / 86400000;
}
export function shiftDay(day, offset) {
  const date = new Date((dayNumber(day) + offset) * 86400000);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) throw new BadRequest('Date is out of range');
  return date.toISOString().slice(0, 10);
}
const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function shiftMonth(month, offset) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '') || month.startsWith('0000')) throw new BadRequest('Month must be YYYY-MM');
  const value = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + offset;
  const year = Math.floor(value / 12), number = value % 12 + 1;
  if (year < 1 || year > 9999) throw new BadRequest('Month is out of range');
  return String(year).padStart(4, '0') + '-' + String(number).padStart(2, '0');
}
export function monthWindow(month, now) {
  shiftMonth(month, 0);
  const from = month + '-01', calendarTo = shiftMonth(month, 1) + '-01';
  const today = localDay(now), partial = month === today.slice(0, 7);
  const to = partial ? shiftDay(today, 1) : calendarTo;
  return { month, from, to, length: dayNumber(to) - dayNumber(from), days: dayNumber(to) - dayNumber(from),
    calendarTo, calendarDays: dayNumber(calendarTo) - dayNumber(from), partial,
    label: monthNames[Number(month.slice(5)) - 1] + ' ' + month.slice(0, 4) };
}
function monthParameters(params) {
  if (params.has('from') || params.has('to') || params.has('range')) throw new BadRequest('month cannot be combined with range/from/to');
}
export function windowRange(params, now = Date.now()) {
  if (params.has('month')) { monthParameters(params); return monthWindow(params.get('month'), now); }
  const from = params.get('from'), to = params.get('to');
  const length = dayNumber(to) - dayNumber(from);
  if (length <= 0 || length > 36600) throw new BadRequest('Range must contain 1 to 36,600 calendar days; to is exclusive');
  return { from, to, length };
}
export function summaryWindow(params, now) {
  if (params.has('month')) { monthParameters(params); return monthWindow(params.get('month'), now); }
  const range = params.get('range') ?? 'today';
  if (range === 'custom') return windowRange(params);
  if (params.has('from') || params.has('to')) throw new BadRequest('from/to require range=custom');
  if (!canonicalRange(range)) throw new BadRequest('Unknown range');
  return rollingWindow(range, now);
}
function filters(params, dimensions = ['tool', 'account', 'model', 'device'], aliases = {}) {
  const clauses = [], values = [];
  for (const key of dimensions) if (params.has(key)) {
    const value = params.get(key);
    if (value.length > 256 || value.includes('\0') || (!value && key !== 'account')) throw new BadRequest(`Invalid ${key}`);
    if (key === 'device' && !/^d-[a-zA-Z0-9-]{1,128}$/.test(value)) throw new BadRequest('Invalid device');
    if (key === 'account') {
      const ids = [value, ...Object.keys(aliases).filter(alias => aliases[alias] === value)];
      clauses.push(`account IN (${ids.map(() => '?').join(',')})`); values.push(...ids);
    } else { clauses.push(`${key}=?`); values.push(value); }
  }
  return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', values };
}
function integer(params, key, fallback, max) {
  const value = params.get(key);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max || (key === 'limit' && Number(value) < 1))
    throw new BadRequest(`Invalid ${key}`);
  return Number(value);
}

// Keep a single small read-only connection and its statements. End every read
// snapshot promptly so the collector can checkpoint WAL pages between requests.
export function createReader(file) {
  let db, identity;
  const close = () => { if (db) db.close(); db = undefined; identity = undefined; };
  return {
    close,
    read(fn) {
      let stat;
      try { stat = fs.statSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; close(); return fn(null); }
      const next = stat.ino + ':' + stat.birthtimeMs;
      if (identity !== next) close();
      if (!db) {
        db = new DatabaseSync(file, { readOnly: true }); identity = next;
        db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-512; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; PRAGMA temp.cache_size=-128;');
      }
      db.exec('BEGIN');
      try {
        if (!statement(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='day_model_sessions'").get()) return fn(null);
        return fn(db);
      } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
    }
  };
}
export function readBatch(file, fn) {
  const reader = createReader(file);
  try { return reader.read(fn); } finally { reader.close(); }
}

function rangeSummary(db, from, to, config, device) {
  const aliases = resolvedAliases(config);
  const value = db ? totals(db, from, to, { device, aliases }) : emptyTotals();
  return { from, to, costUsd: value.costUsd, tokens: value.tokens, input: value.input, output: value.output,
    cacheRead: value.cacheRead, cacheWrite: value.cacheWrite, sessions: value.sessions, records: value.records,
    tools: sortToolsByTokens((db ? byTool(db, from, to, { device, aliases }) : []).map(row => ({ id: row.account || row.tool,
      tool: row.tool, account: row.account, name: displayName(row.tool, row.account, config),
      costUsd: row.costUsd, tokens: row.tokens, sessions: row.sessions }))) };
}
const seriesSums = token => [
  ['claude', "tool='claude' AND account='claude-code'"],
  ['claudeOther', "tool='claude' AND account<>'claude-code'"],
  ['codex', "tool='codex'"], ['other', "tool NOT IN ('claude','codex')"]
].map(([name, condition]) => `COALESCE(SUM(CASE WHEN ${condition} THEN ${token} ELSE 0 END),0) AS ${name}`).join(',');
const emptySeries = () => ({ claude: 0, claudeOther: 0, codex: 0, other: 0 });
export function queryApi(db, route, params, { now, config, collecting, dataDir, dbBytes, stream = false }) {
  // Validate device even on empty databases and empty ranges.
  if (params.has('device')) filters(params, ['device']);
  const device = params.has('device') ? params.get('device') : undefined;
  // One line per account even when machines name it differently (config accountAliases).
  const aliases = resolvedAliases(config), account = accountExpr(aliases), named = aliasParams(aliases);
  const deviceFilter = filters(params, ['device']);
  if (route === '/api/devices') {
    parameters(params, []);
    if (!db || !statement(db, "SELECT 1 FROM sqlite_master WHERE name='devices'").get()) return [];
    return statement(db, `SELECT id,name,local,first_seen_ms AS firstSeenMs,last_seen_ms AS lastSeenMs,last_sync_ms AS lastSyncMs,skew_ms AS skewMs FROM devices ORDER BY local DESC,first_seen_ms,id`)
      .all().map(d => ({ ...d, local: Boolean(d.local) }));
  }
  if (route === '/api/accounts') {
    parameters(params, ['from', 'to', 'month', 'device']);
    const { from, to } = windowRange(params, now);
    if (!db) return [];
    const splits = new Map();
    const ids = device === undefined ? statement(db, 'SELECT DISTINCT device FROM daily ORDER BY device').all().map(d => d.device) : [device];
    for (const id of ids) for (const row of byTool(db, from, to, { device: id, aliases })) {
      const key = JSON.stringify([row.tool, row.account]);
      if (!splits.has(key)) splits.set(key, {});
      splits.get(key)[id] = row;
    }
    return byTool(db, from, to, { device, aliases }).map(row => ({ ...row, id: row.account || row.tool,
      name: displayName(row.tool, row.account, config), byDevice: splits.get(JSON.stringify([row.tool, row.account])) ?? {} }));
  }
  if (route === '/api/status') {
    parameters(params, []);
    const stored = db ? statement(db, "SELECT value FROM meta WHERE key='last_run'").get() : null;
    const run = stored ? JSON.parse(stored.value) : {};
    const hasDevices = Boolean(db && statement(db, "SELECT 1 FROM sqlite_master WHERE name='devices' AND type='table'").get());
    const { from: month, to: monthTo } = rollingWindow('30d', now);
    return { generatedAt: run.generatedAtMs ? localIso(run.generatedAtMs) : null,
      capabilities: { devices: hasDevices, accounts: hasDevices },
      deviceCount: hasDevices ? statement(db, 'SELECT COUNT(*) AS n FROM devices').get().n : 0,
      lastRun: { ms: run.ms ?? 0, maxRssMb: run.maxRssMb ?? 0, filesRead: run.filesRead ?? 0,
        recordsUpserted: run.recordsUpserted ?? 0, errors: Array.isArray(run.errors) ? run.errors.length : 0 },
      collecting, dbBytes, records: db ? statement(db, 'SELECT COALESCE(SUM(records),0) AS n FROM daily').get().n : 0,
      dataDir, unknownModels: db ? statement(db, `SELECT tool,model,SUM(unknown_records) AS records FROM day_model_sessions
        WHERE day>=? AND day<? GROUP BY tool,model HAVING SUM(unknown_records)>0 ORDER BY tool,model`).all(month, monthTo) : [] };
  }
  if (route === '/api/summary') {
    parameters(params, ['range', 'from', 'to', 'month', 'device']);
    const window = summaryWindow(params, now), { from, to, length, label } = window;
    const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
    if (window.month) {
      const previousMonth = shiftMonth(window.month, -1);
      const firstMonth = !db || !statement(db, `SELECT 1 FROM daily WHERE day<? AND records>0${deviceFilter.sql} LIMIT 1`).get(from, ...deviceFilter.values);
      return { ...rangeSummary(db, from, to, config, device), ...window, firstMonth,
        previous: { ...rangeSummary(db, previousMonth + '-01', from, config, device), month: previousMonth,
          label: monthNames[Number(previousMonth.slice(5)) - 1] + ' ' + previousMonth.slice(0, 4) } };
    }
    return { ...rangeSummary(db, from, to, config, device), label,
      elapsedHours: (Number(now) - midnight.getTime()) / 3600000,
      previous: rangeSummary(db, shiftDay(from, -length), from, config, device) };
  }
  if (route === '/api/months') {
    parameters(params, ['device']);
    if (!db) return [];
    const to = shiftDay(localDay(now), 1);
    const rows = statement(db, `SELECT substr(day,1,7) AS month,SUM(input+output+cache_read+cache_write) AS tokens,
      SUM(records) AS records FROM daily WHERE day<?${deviceFilter.sql} GROUP BY month HAVING SUM(records)>0 ORDER BY month DESC`).all(to, ...deviceFilter.values);
    const sessions = new Map(statement(db, `SELECT month,COUNT(*) AS sessions FROM
      (SELECT DISTINCT substr(day,1,7) AS month,tool,${account},session_id FROM day_sessions WHERE day<?${deviceFilter.sql})
      GROUP BY month`).all(...named, to, ...deviceFilter.values).map(row => [row.month, row.sessions]));
    return rows.map(row => {
      const { label, days, partial } = monthWindow(row.month, now);
      return { ...row, label, sessions: sessions.get(row.month) ?? 0, days, partial };
    });
  }
  if (route === '/api/filters') {
    parameters(params, []);
    return { tools: db ? statement(db, 'SELECT DISTINCT tool FROM daily ORDER BY tool').all().map(row => row.tool) : [],
      accounts: (db ? statement(db, `SELECT DISTINCT tool,${account} AS account FROM daily ORDER BY 1,2`).all(...named) : []).map(row => ({
        ...row, id: row.account || row.tool, name: displayName(row.tool, row.account, config) })),
      models: db ? statement(db, 'SELECT DISTINCT model FROM daily ORDER BY model').all().map(row => row.model) : [] };
  }
  if (route === '/api/daily') {
    parameters(params, ['from', 'to', 'tool', 'account', 'model', 'series', 'month', 'device']);
    if (params.has('series') && params.get('series') !== '1') throw new BadRequest('series must be 1');
    const { from, to, length } = windowRange(params, now), filter = filters(params, undefined, aliases);
    const rows = db ? statement(db, `SELECT day,${sums} FROM daily WHERE day>=? AND day<?${filter.sql} GROUP BY day ORDER BY day`)
      .all(from, to, ...filter.values) : [];
    const sessions = new Map((db ? statement(db, `SELECT day,COUNT(*) AS sessions FROM
      (SELECT DISTINCT day,tool,${account},session_id FROM day_model_sessions WHERE day>=? AND day<?${filter.sql}) GROUP BY day`)
      .all(...named, from, to, ...filter.values) : []).map(row => [row.day, row.sessions]));
    const byDay = new Map(rows.map(row => [row.day, row]));
    const series = new Map((db && params.has('series') ? statement(db, `SELECT day,${seriesSums('input+output+cache_read+cache_write')}
      FROM daily WHERE day>=? AND day<?${filter.sql} GROUP BY day`).all(from, to, ...filter.values) : [])
      .map(({ day, ...values }) => [day, values]));
    // Query maps above are bounded by populated days. Generate zero-filled
    // calendar rows lazily for HTTP so decades of empty days never form a large
    // object array plus a second, equally large JSON string in the server heap.
    function* days() {
      for (let index = 0; index < length; index++) {
        const day = shiftDay(from, index), row = byDay.get(day) ?? emptyTotals();
        const result = { day, costUsd: row.costUsd, tokens: row.tokens, input: row.input, output: row.output,
          cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, thinking: row.thinking, records: row.records,
          sessions: sessions.get(day) ?? 0 };
        if (params.has('series')) result.series = series.get(day) ?? emptySeries();
        yield result;
      }
    }
    return stream ? days() : Array.from(days());
  }
  if (route === '/api/hourly') {
    parameters(params, ['day', 'device']);
    const day = params.get('day'); dayNumber(day);
    const [year, month, date] = day.split('-').map(Number);
    const boundary = hour => { const d = new Date(0); d.setFullYear(year, month - 1, date); d.setHours(hour, 0, 0, 0); return d.getTime(); };
    return Array.from({ length: 24 }, (_, hour) => {
      const row = db ? statement(db, `SELECT COALESCE(SUM(input+output+cache_read+cache_write_5m+cache_write_1h),0) AS tokens,
        COUNT(*) AS records,${seriesSums('input+output+cache_read+cache_write_5m+cache_write_1h')}
        FROM records WHERE ts_ms>=? AND ts_ms<?${deviceFilter.sql}`).get(boundary(hour), boundary(hour + 1), ...deviceFilter.values) : { tokens: 0, records: 0, ...emptySeries() };
      const { tokens, records, ...series } = row;
      return { day, hour, tokens, records, series };
    });
  }
  if (route === '/api/breakdown') {
    parameters(params, ['from', 'to', 'by', 'month', 'device']);
    const { from, to } = windowRange(params, now), by = params.get('by') ?? 'tool';
    if (!['tool', 'account', 'model', 'device'].includes(by)) throw new BadRequest('by must be tool, account, model or device');
    if (!db) return [];
    if (by === 'account') return byTool(db, from, to, { device, aliases }).map(row => ({ ...row,
      id: row.account || row.tool, name: displayName(row.tool, row.account, config) }));
    const rows = statement(db, `SELECT ${by},${sums} FROM daily WHERE day>=? AND day<?${deviceFilter.sql} GROUP BY ${by} ORDER BY costUsd DESC,${by}`).all(from, to, ...deviceFilter.values);
    const sessionRows = statement(db, `SELECT ${by},COUNT(*) AS sessions FROM
      (SELECT DISTINCT ${['model', 'device'].includes(by) ? by + ',' : ''}tool,${account},session_id FROM day_model_sessions WHERE day>=? AND day<?${deviceFilter.sql})
      GROUP BY ${by}`).all(...named, from, to, ...deviceFilter.values);
    const counts = new Map(sessionRows.map(row => [row[by], row.sessions]));
    return rows.map(row => ({ ...row, id: row[by], name: by === 'device' ? statement(db, 'SELECT name FROM devices WHERE id=?').get(row.device)?.name ?? row.device : by === 'tool' ? displayName(row.tool, '', config) : row.model,
      sessions: counts.get(row[by]) ?? 0 }));
  }
  if (route === '/api/sessions') {
    parameters(params, ['from', 'to', 'tool', 'account', 'limit', 'offset', 'sort', 'month', 'device']);
    const { from, to } = windowRange(params, now), filter = filters(params, ['tool', 'account', 'device'], aliases);
    const limit = integer(params, 'limit', 50, 500), offset = integer(params, 'offset', 0, 2147483647);
    const sort = params.get('sort') ?? 'recent';
    if (!['recent', 'tokens'].includes(sort)) throw new BadRequest('sort must be recent or tokens');
    const where = `day>=? AND day<?${filter.sql}`, args = [from, to, ...filter.values];
    const total = db ? statement(db, `SELECT COUNT(*) AS n FROM (SELECT tool,${account},session_id FROM day_sessions WHERE ${where} GROUP BY 1,2,3)`).get(...named, ...args).n : 0;
    const rows = db ? statement(db, `SELECT tool,${account} AS account,session_id AS sessionId,MIN(ts_ms) AS firstTsMs,MAX(ts_ms) AS lastTsMs,
      json_group_array(DISTINCT model) AS models,SUM(cost_usd) AS costUsd,
      SUM(input+output+cache_read+cache_write_5m+cache_write_1h) AS tokens,
      SUM(input) AS input,SUM(output) AS output,SUM(cache_read) AS cacheRead,
      SUM(cache_write_5m+cache_write_1h) AS cacheWrite,SUM(thinking) AS thinking,COUNT(*) AS records
      FROM records WHERE ${where} GROUP BY 1,2,3 ORDER BY ${sort === 'tokens' ? 'tokens DESC,' : ''}lastTsMs DESC,tool,account,sessionId LIMIT ? OFFSET ?`)
      .all(...named, ...args, limit, offset).map(row => ({ ...row, name: displayName(row.tool, row.account, config), models: JSON.parse(row.models).sort() })) : [];
    return { from, to, limit, offset, total, sessions: rows };
  }
  return undefined;
}
