import { DatabaseSync } from 'node:sqlite';

// openDb returns the native DatabaseSync. Pass it to these synchronous helpers,
// and call db.close() when finished. Transaction callbacks must be synchronous.
const migrations = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
   CREATE TABLE files (
     id INTEGER PRIMARY KEY, tool TEXT NOT NULL, path TEXT NOT NULL UNIQUE, identity TEXT NOT NULL,
     size INTEGER NOT NULL DEFAULT 0, mtime_ms INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0,
     line_no INTEGER NOT NULL DEFAULT 0, state_json TEXT, missing INTEGER NOT NULL DEFAULT 0, updated_at INTEGER);
   CREATE INDEX idx_files_identity ON files(tool, identity);
   CREATE TABLE records (
     id TEXT PRIMARY KEY, ts_ms INTEGER NOT NULL, day TEXT NOT NULL, tool TEXT NOT NULL,
     account TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, session_id TEXT NOT NULL,
     input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write_5m INTEGER NOT NULL DEFAULT 0, cache_write_1h INTEGER NOT NULL DEFAULT 0,
     thinking INTEGER NOT NULL DEFAULT 0, bill_thinking INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0, cost_source TEXT NOT NULL DEFAULT 'pricing',
     file_id INTEGER REFERENCES files(id), line_no INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX idx_records_ts ON records(ts_ms);
   CREATE INDEX idx_records_file ON records(file_id);
   CREATE TABLE daily (
     day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL,
     input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0, thinking INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0, records INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, tool, account, model));
   CREATE TABLE day_sessions (
     day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, session_id TEXT NOT NULL,
     records INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, tool, account, session_id));
   CREATE TABLE prices (
     model_key TEXT PRIMARY KEY, input REAL NOT NULL, output REAL NOT NULL, cache_read REAL,
     cache_write_5m REAL, cache_write_1h REAL, source TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
  // day_sessions cannot answer model-filtered distinct sessions. Keep that
  // dimension here, plus unknown-price counts, so dashboard requests other
  // than session details never need to scan individual records.
  `CREATE TABLE day_model_sessions (
     day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT NOT NULL,
     records INTEGER NOT NULL DEFAULT 0, unknown_records INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY(day,tool,account,model,session_id));
   INSERT INTO day_model_sessions SELECT day,tool,account,model,session_id,COUNT(*),
     SUM(CASE WHEN cost_source='unknown' THEN 1 ELSE 0 END) FROM records
     GROUP BY day,tool,account,model,session_id;
   CREATE INDEX idx_records_session_range ON records(day,tool,account,session_id,ts_ms);`,
  db => {
    // Preserve any sync state already present when repairing an older version
    // marker or replaying migrations against a partially upgraded schema.
    const columns = new Set(db.prepare('PRAGMA table_info(records)').all().map(row => row.name));
    if (!columns.has('device')) db.exec("ALTER TABLE records ADD COLUMN device TEXT NOT NULL DEFAULT ''");
    if (!columns.has('rev')) db.exec('ALTER TABLE records ADD COLUMN rev INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_records_device_rev ON records(device,rev);
   CREATE TABLE IF NOT EXISTS tombstones(id TEXT PRIMARY KEY, device TEXT NOT NULL, rev INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS idx_tombstones_device_rev ON tombstones(device,rev);
   CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, local INTEGER NOT NULL DEFAULT 0,
     first_seen_ms INTEGER, last_seen_ms INTEGER, last_sync_ms INTEGER, skew_ms INTEGER);
   CREATE TABLE IF NOT EXISTS sync_cursors(peer TEXT, origin TEXT, rev INTEGER, PRIMARY KEY(peer,origin));
   CREATE TABLE IF NOT EXISTS device_limits(device TEXT PRIMARY KEY, json TEXT, received_ms INTEGER, skew_ms INTEGER);
   DROP TABLE IF EXISTS daily; DROP TABLE IF EXISTS day_sessions; DROP TABLE IF EXISTS day_model_sessions;
   CREATE TABLE daily(day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL,
     input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0, thinking INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
     records INTEGER NOT NULL DEFAULT 0, device TEXT NOT NULL DEFAULT '', PRIMARY KEY(day,tool,account,model,device));
   CREATE TABLE day_sessions(day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, session_id TEXT NOT NULL,
     records INTEGER NOT NULL DEFAULT 0, device TEXT NOT NULL DEFAULT '', PRIMARY KEY(day,tool,account,session_id,device));
   CREATE TABLE day_model_sessions(day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL,
     session_id TEXT NOT NULL, records INTEGER NOT NULL DEFAULT 0, unknown_records INTEGER NOT NULL DEFAULT 0,
     device TEXT NOT NULL DEFAULT '', PRIMARY KEY(day,tool,account,model,session_id,device));
   INSERT INTO daily SELECT day,tool,account,model,SUM(input),SUM(output),SUM(cache_read),
     SUM(cache_write_5m+cache_write_1h),SUM(thinking),SUM(cost_usd),COUNT(*),device FROM records GROUP BY day,tool,account,model,device;
   INSERT INTO day_sessions SELECT day,tool,account,session_id,COUNT(*),device FROM records GROUP BY day,tool,account,session_id,device;
   INSERT INTO day_model_sessions SELECT day,tool,account,model,session_id,COUNT(*),
     SUM(CASE WHEN cost_source='unknown' THEN 1 ELSE 0 END),device FROM records GROUP BY day,tool,account,model,session_id,device;`);
  }
];

export function openDb(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-512; PRAGMA temp_store=FILE; PRAGMA temp.cache_size=-128;');
    // Read the version under the write lock, so concurrent initializers serialize.
    withTransaction(db, () => {
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
      const version = hasMeta ? Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? 0) : 0;
      if (!Number.isInteger(version) || version < 0 || version > migrations.length) {
        throw new Error(`Unsupported schema version: ${version}`);
      }
      for (let i = version; i < migrations.length; i++) {
        withTransaction(db, () => {
          if (typeof migrations[i] === 'function') migrations[i](db);
          else db.exec(migrations[i]);
          db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version',?)").run(String(i + 1));
        });
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

let savepointId = 0;
export function withTransaction(db, fn) {
  const savepoint = db.isTransaction ? `aium_${++savepointId}` : null;
  db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result && typeof result.then === 'function') throw new TypeError('Transaction callback must be synchronous');
    db.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}

export function localDay(tsMs) {
  const date = new Date(tsMs);
  if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid timestamp');
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const statements = new WeakMap();
function statement(db, sql) {
  if (!statements.has(db)) statements.set(db, new Map());
  const cache = statements.get(db);
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}

const measures = ['input', 'output', 'cache_read', 'cache_write', 'thinking', 'cost_usd', 'records'];
function contribute(db, rec, sign) {
  const key = [rec.day, rec.tool, rec.account, rec.model, rec.device];
  const values = [rec.input, rec.output, rec.cache_read, rec.cache_write_5m + rec.cache_write_1h,
    rec.thinking, rec.cost_usd, 1].map(value => value * sign);
  statement(db, `INSERT INTO daily(day,tool,account,model,device,${measures.join(',')})
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(day,tool,account,model,device) DO UPDATE SET
    ${measures.map(name => `${name}=${name}+excluded.${name}`).join(',')}`).run(...key, ...values);
  statement(db, `INSERT INTO day_sessions(day,tool,account,session_id,device,records) VALUES(?,?,?,?,?,?)
    ON CONFLICT(day,tool,account,session_id,device) DO UPDATE SET records=records+excluded.records`)
    .run(rec.day, rec.tool, rec.account, rec.session_id, rec.device, sign);
  statement(db, `INSERT INTO day_model_sessions(day,tool,account,model,session_id,device,records,unknown_records)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(day,tool,account,model,session_id,device) DO UPDATE SET
    records=records+excluded.records, unknown_records=unknown_records+excluded.unknown_records`)
    .run(rec.day, rec.tool, rec.account, rec.model, rec.session_id, rec.device, sign, rec.cost_source === 'unknown' ? sign : 0);
  if (sign < 0) {
    statement(db, 'DELETE FROM daily WHERE day=? AND tool=? AND account=? AND model=? AND device=? AND records=0').run(...key);
    statement(db, 'DELETE FROM day_sessions WHERE day=? AND tool=? AND account=? AND session_id=? AND device=? AND records=0')
      .run(rec.day, rec.tool, rec.account, rec.session_id, rec.device);
    statement(db, 'DELETE FROM day_model_sessions WHERE day=? AND tool=? AND account=? AND model=? AND session_id=? AND device=? AND records=0')
      .run(rec.day, rec.tool, rec.account, rec.model, rec.session_id, rec.device);
  }
}

const recordDefaults = { account: '', input: 0, output: 0, cache_read: 0, cache_write_5m: 0,
  cache_write_1h: 0, thinking: 0, bill_thinking: 0, cost_usd: 0, cost_source: 'pricing', file_id: null, line_no: 0 };
const recordColumns = ['id', 'ts_ms', 'day', 'tool', 'model', 'session_id', ...Object.keys(recordDefaults), 'device', 'rev'];
const syncedRecordColumns = recordColumns.filter(name => !['rev', 'day', 'file_id', 'line_no'].includes(name));
export const getMeta = (db, key) => statement(db, 'SELECT value FROM meta WHERE key=?').get(key)?.value;
export const setMeta = (db, key, value) => statement(db, 'INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key, String(value));
export function nextRev(db) {
  const rev = Number(getMeta(db, 'next_rev') ?? 1);
  if (!Number.isSafeInteger(rev) || rev < 1) throw new Error('Invalid next_rev');
  setMeta(db, 'next_rev', rev + 1);
  return rev;
}
export function upsertRecord(db, rec, { remote = false } = {}) {
  const row = { ...recordDefaults, ...rec, day: localDay(rec.ts_ms), bill_thinking: Number(rec.bill_thinking ?? 0),
    device: remote ? rec.device : getMeta(db, 'device_id') ?? '' };
  return withTransaction(db, () => {
    const old = statement(db, 'SELECT * FROM records WHERE id=?').get(row.id);
    const tomb = statement(db, 'SELECT * FROM tombstones WHERE id=?').get(row.id);
    if (remote && tomb?.device === row.device && tomb.rev >= row.rev) return false;
    if (old && (old.device < row.device || (remote && old.device === row.device && old.rev >= row.rev))) {
      if (!remote) setMeta(db, 'collision_skipped', Number(getMeta(db, 'collision_skipped') ?? 0) + 1);
      return false;
    }
    if (!remote && old && syncedRecordColumns.every(name => old[name] === row[name])) {
      // File ownership and line positions belong to the local reader, not the
      // replicated record. Moving between identical log copies must not enqueue
      // another usage change, but later file resets still need current ownership.
      if (old.file_id !== row.file_id || old.line_no !== row.line_no)
        statement(db, 'UPDATE records SET file_id=?,line_no=? WHERE id=?').run(row.file_id, row.line_no, row.id);
      return false;
    }
    if (!remote) row.rev = nextRev(db);
    if (old) contribute(db, old, -1);
    statement(db, `INSERT INTO records(${recordColumns.join(',')}) VALUES(${recordColumns.map(() => '?').join(',')})
      ON CONFLICT(id) DO UPDATE SET ${recordColumns.slice(1).map(name => `${name}=excluded.${name}`).join(',')}`)
      .run(...recordColumns.map(name => row[name]));
    contribute(db, row, 1);
    statement(db, 'DELETE FROM tombstones WHERE id=? AND device=?').run(row.id, row.device);
    return true;
  });
}

export function deleteRecord(db, id, { device = getMeta(db, 'device_id') ?? '', rev, remote = false } = {}) {
  return withTransaction(db, () => {
    const old = statement(db, 'SELECT * FROM records WHERE id=?').get(id);
    const tomb = statement(db, 'SELECT * FROM tombstones WHERE id=?').get(id);
    if (remote && ((old?.device === device && old.rev >= rev) || (tomb?.device === device && tomb.rev >= rev))) return false;
    if (!remote && (!old || old.device !== device)) return false;
    if (!remote) rev = nextRev(db);
    if (old?.device === device) {
      contribute(db, old, -1);
      statement(db, 'DELETE FROM records WHERE id=?').run(id);
    }
    // A tombstone for a losing partition must never hide the winning partition.
    if (!tomb || tomb.device === device || device < tomb.device)
      statement(db, 'INSERT OR REPLACE INTO tombstones(id,device,rev) VALUES(?,?,?)').run(id, device, rev);
    return true;
  });
}

export function deleteRecordsForFile(db, fileId) {
  return withTransaction(db, () => {
    let count = 0;
    for (const row of statement(db, 'SELECT id FROM records WHERE file_id=? AND device=?').all(fileId, getMeta(db, 'device_id') ?? ''))
      if (deleteRecord(db, row.id)) count++;
    return count;
  });
}

// Tools that are no longer tracked (Antigravity, removed in 1.7.0). Once per tool, this machine deletes its own
// records of them with tombstones, so the hub and every synced machine drop them too, and forgets their files.
// Another machine's records go when that machine runs a version with the same purge.
// Antigravity was purged in 1.7.0 and is read again from 1.9.0 (usage from files only), so it is no longer listed:
// a machine that has not run the purge yet must not delete the new records. Its limits stay off (REMOVED_LIMITS).
export const REMOVED_TOOLS = [];
// Sources whose limit cards are never shown, even when an older machine still reports one.
export const REMOVED_LIMITS = ['antigravity'];
export function purgeRemovedTools(db, tools = REMOVED_TOOLS) {
  let done;
  try { done = JSON.parse(getMeta(db, 'purged_tools') ?? '[]'); } catch { done = []; }
  const pending = tools.filter(tool => !done.includes(tool));
  if (!pending.length) return 0;
  return withTransaction(db, () => {
    const device = getMeta(db, 'device_id') ?? '';
    let count = 0;
    for (const tool of pending) {
      // Page through ids so a large history never loads at once.
      for (;;) {
        const rows = statement(db, 'SELECT id FROM records WHERE tool=? AND device=? LIMIT 2000').all(tool, device);
        let deleted = 0;
        for (const row of rows) if (deleteRecord(db, row.id)) deleted++;
        count += deleted;
        if (!deleted) break; // also guards against a row that cannot be deleted
      }
      statement(db, 'DELETE FROM files WHERE tool=?').run(tool);
    }
    setMeta(db, 'purged_tools', JSON.stringify([...done, ...pending]));
    return count;
  });
}

// The collector runs with a 96 MB heap, so never load every record at once:
// recompute days in bounded rowid pages and rebuild the aggregate tables in SQL.
export function rebuildAggregates(db, { recomputeDays = true, pageSize = 2000 } = {}) {
  withTransaction(db, () => {
    if (recomputeDays) {
      const update = statement(db, 'UPDATE records SET day=? WHERE rowid=?');
      const page = statement(db, 'SELECT rowid AS r,ts_ms,day FROM records WHERE rowid>? ORDER BY rowid LIMIT ?');
      for (let after = 0; ;) {
        const rows = page.all(after, pageSize);
        if (!rows.length) break;
        for (const row of rows) {
          const day = localDay(row.ts_ms);
          if (day !== row.day) update.run(day, row.r);
        }
        after = rows.at(-1).r;
      }
    }
    db.exec(`DELETE FROM daily; DELETE FROM day_sessions; DELETE FROM day_model_sessions;
      INSERT INTO daily SELECT day,tool,account,model,SUM(input),SUM(output),SUM(cache_read),
        SUM(cache_write_5m+cache_write_1h),SUM(thinking),SUM(cost_usd),COUNT(*),device
        FROM records GROUP BY day,tool,account,model,device;
      INSERT INTO day_sessions SELECT day,tool,account,session_id,COUNT(*),device
        FROM records GROUP BY day,tool,account,session_id,device;
      INSERT INTO day_model_sessions SELECT day,tool,account,model,session_id,COUNT(*),
        SUM(CASE WHEN cost_source='unknown' THEN 1 ELSE 0 END),device FROM records
        GROUP BY day,tool,account,model,session_id,device;`);
  });
}

export function getFile(db, path) {
  return statement(db, 'SELECT * FROM files WHERE path=?').get(path);
}
const fileDefaults = { size: 0, mtime_ms: 0, offset: 0, line_no: 0, state_json: null, missing: 0, updated_at: null };
export function upsertFile(db, file) {
  return withTransaction(db, () => {
    const old = getFile(db, file.path);
    const row = { ...fileDefaults, ...old, ...file };
    const columns = ['tool', 'path', 'identity', ...Object.keys(fileDefaults)];
    statement(db, `INSERT INTO files(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})
      ON CONFLICT(path) DO UPDATE SET ${columns.filter(name => name !== 'path').map(name => `${name}=excluded.${name}`).join(',')}`)
      .run(...columns.map(name => row[name]));
    return getFile(db, file.path);
  });
}
export function markMissing(db, ids) {
  withTransaction(db, () => {
    const update = statement(db, 'UPDATE files SET missing=1 WHERE id=?');
    for (const id of ids) update.run(id);
  });
}

const sums = `COALESCE(SUM(cost_usd),0) AS costUsd,
  COALESCE(SUM(input+output+cache_read+cache_write),0) AS tokens,
  COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output,
  COALESCE(SUM(cache_read),0) AS cacheRead, COALESCE(SUM(cache_write),0) AS cacheWrite,
  COALESCE(SUM(thinking),0) AS thinking, COALESCE(SUM(records),0) AS records`;
// Accounts named differently on different machines (accountAliases, resolved to { alias: canonical }) are grouped
// in SQL through one named JSON parameter, so sums and distinct sessions merge without counting anything twice.
export function accountExpr(aliases, column = 'account') {
  return aliases && Object.keys(aliases).length ? `COALESCE(json_extract($aliases,'$."'||${column}||'"'),${column})` : column;
}
export function aliasParams(aliases) {
  return aliases && Object.keys(aliases).length ? [{ $aliases: JSON.stringify(aliases) }] : [];
}
export function totals(db, fromDay, toDayExclusive, { device, aliases } = {}) {
  const filter = device === undefined ? '' : ' AND device=?', args = [fromDay, toDayExclusive, ...(device === undefined ? [] : [device])];
  const row = statement(db, `SELECT ${sums} FROM daily WHERE day>=? AND day<?${filter}`).get(...args);
  const { sessions } = statement(db, `SELECT COUNT(*) AS sessions FROM (
    SELECT DISTINCT tool,${accountExpr(aliases)},session_id FROM day_sessions WHERE day>=? AND day<?${filter})`)
    .get(...aliasParams(aliases), ...args);
  return { ...row, sessions };
}
export function byTool(db, fromDay, toDayExclusive, { device, aliases } = {}) {
  const filter = device === undefined ? '' : ' AND device=?';
  const args = [fromDay, toDayExclusive, ...(device === undefined ? [] : [device])];
  if (!aliasParams(aliases).length) {
    return statement(db, `SELECT tool,account,${sums},
      (SELECT COUNT(DISTINCT session_id) FROM day_sessions s WHERE s.day>=? AND s.day<?
        AND s.tool=d.tool AND s.account=d.account${filter}) AS sessions
      FROM daily d WHERE day>=? AND day<?${filter} GROUP BY tool,account ORDER BY costUsd DESC,tool,account`)
      .all(...args, ...args).map(row => ({ ...row }));
  }
  const account = accountExpr(aliases), named = aliasParams(aliases);
  const sessions = new Map(statement(db, `SELECT tool,${account} AS account,COUNT(DISTINCT session_id) AS sessions
    FROM day_sessions WHERE day>=? AND day<?${filter} GROUP BY 1,2`).all(...named, ...args)
    .map(row => [row.tool + ' ' + row.account, row.sessions]));
  return statement(db, `SELECT tool,${account} AS account,${sums} FROM daily WHERE day>=? AND day<?${filter}
    GROUP BY 1,2 ORDER BY costUsd DESC,tool,account`).all(...named, ...args)
    .map(row => ({ ...row, sessions: sessions.get(row.tool + ' ' + row.account) ?? 0 }));
}
