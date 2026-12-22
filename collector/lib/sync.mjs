import fs from 'node:fs';
import path from 'node:path';
import { getMeta, withTransaction, upsertRecord, deleteRecord, REMOVED_LIMITS } from './db.mjs';
import { dataDir } from './paths.mjs';
import { loadConfig, canonicalAccount } from './config.mjs';
import { writeJsonAtomic, displayName } from './summary.mjs';

export const MAX_CHANGES = 5000;
export function validDevice(id) { return typeof id === 'string' && /^d-[a-zA-Z0-9-]{1,128}$/.test(id); }
const revision = n => Number.isSafeInteger(n) && n >= 0;
export function validateChanges(device, changes) {
  if (!validDevice(device) || !Array.isArray(changes) || changes.length > MAX_CHANGES) throw new TypeError('Invalid changes');
  for (const c of changes) {
    if (c?.device !== device) throw Object.assign(new Error('Foreign-device change'), { statusCode: 403 });
    if (!['upsert', 'delete'].includes(c.op) || typeof c.id !== 'string' || !c.id || c.id.length > 4096 || !revision(c.rev) || !c.rev)
      throw new TypeError('Invalid change');
    if (c.op === 'upsert') {
      if (!Number.isSafeInteger(c.ts_ms) || !Number.isFinite(new Date(c.ts_ms).getTime())) throw new TypeError('Invalid timestamp');
      for (const key of ['tool', 'account', 'model', 'session_id', 'cost_source'])
        if (typeof c[key] !== 'string' || c[key].length > 4096) throw new TypeError(`Invalid ${key}`);
      for (const key of ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'thinking', 'bill_thinking'])
        if (!revision(c[key])) throw new TypeError(`Invalid ${key}`);
      if (!Number.isFinite(c.cost_usd) || c.cost_usd < 0) throw new TypeError('Invalid cost');
    }
  }
}
function changes(db, device, after, limit) {
  const rows = db.prepare(`SELECT id,rev,'upsert' AS op FROM records WHERE device=? AND rev>?
    UNION ALL SELECT id,rev,'delete' AS op FROM tombstones WHERE device=? AND rev>? ORDER BY rev,id LIMIT ?`)
    .all(device, after, device, after, limit);
  const record = db.prepare('SELECT * FROM records WHERE id=?');
  return rows.map(c => {
    if (c.op === 'delete') return { ...c, device };
    const { day, file_id, line_no, ...row } = record.get(c.id);
    return { op: 'upsert', ...row };
  });
}
export function localChanges(db, afterRev = 0, limit = MAX_CHANGES) {
  if (!revision(afterRev) || !Number.isInteger(limit) || limit < 1 || limit > MAX_CHANGES) throw new TypeError('Invalid change cursor/limit');
  return withTransaction(db, () => changes(db, getMeta(db, 'device_id') ?? '', afterRev, limit));
}
export function applyRemoteChanges(db, deviceId, batch) {
  validateChanges(deviceId, batch);
  if (deviceId === getMeta(db, 'device_id')) throw Object.assign(new Error('Cannot overwrite local partition'), { statusCode: 403 });
  return withTransaction(db, () => {
    let applied = 0;
    for (const c of batch) {
      if (c.op === 'delete') applied += Number(deleteRecord(db, c.id, { device: deviceId, rev: c.rev, remote: true }));
      else applied += Number(upsertRecord(db, { ...c, file_id: null, line_no: 0 }, { remote: true }));
    }
    return applied;
  });
}
export function changesForPeer(db, requesterId, cursors = {}, limit = MAX_CHANGES) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHANGES || !cursors || typeof cursors !== 'object' || Array.isArray(cursors))
    throw new TypeError('Invalid pull');
  for (const [origin, rev] of Object.entries(cursors)) if (!validDevice(origin) || !revision(rev)) throw new TypeError('Invalid pull cursor');
  const origins = db.prepare(`SELECT device FROM records UNION SELECT device FROM tombstones ORDER BY device`).all()
    .map(r => r.device).filter(id => id && id !== requesterId);
  const result = [], next = { ...cursors };
  for (const origin of origins) {
    const page = changes(db, origin, cursors[origin] ?? 0, limit + 1 - result.length);
    for (const c of page) {
      if (result.length === limit) return { changes: result, cursors: next, more: true };
      result.push(c); next[origin] = c.rev;
    }
  }
  return { changes: result, cursors: next, more: false };
}
export function mergeAccounts(hubMaps = {}, spokeMaps = {}) {
  // accountAliases is optional: present only once a machine has set it, so older configs keep their exact shape.
  return Object.fromEntries(['claudeAccounts', 'accountNames', 'accountAliases']
    .filter(k => k !== 'accountAliases' || hubMaps[k] || spokeMaps[k]).map(k => [k, { ...spokeMaps[k], ...hubMaps[k] }]));
}
// Re-tag this machine's own records whose account is an alias, in bounded pages (the collector heap is 96 MB).
// Each rewrite bumps the record's revision, so the hub and every other machine receive the merged account.
export function remapAliases(db, config = {}) {
  const own = getMeta(db, 'device_id') ?? '';
  let count = 0;
  for (const alias of Object.keys(config.accountAliases ?? {})) {
    const target = canonicalAccount(config, alias);
    if (!target || target === alias) continue;
    const page = db.prepare('SELECT * FROM records WHERE device=? AND account=? LIMIT 2000');
    for (let rows; (rows = page.all(own, alias)).length;) {
      withTransaction(db, () => { for (const row of rows) if (upsertRecord(db, { ...row, account: target })) count++; });
    }
  }
  return count;
}
export function remapUnknownOrgs(db, claudeAccounts = {}, config = {}) {
  return withTransaction(db, () => {
    let count = 0;
    const prefixes = new Map();
    for (const [org, mapped] of Object.entries(claudeAccounts)) {
      const account = canonicalAccount(config, mapped);
      const prefix = 'claude-org-' + org.slice(0, 8).toLowerCase();
      if (!prefixes.has(prefix)) prefixes.set(prefix, account);
      else if (prefixes.get(prefix) !== account) prefixes.set(prefix, null);
    }
    for (const [unknown, account] of prefixes) if (account) {
      for (const row of db.prepare("SELECT * FROM records WHERE device=? AND tool='claude' AND account=?")
        .all(getMeta(db, 'device_id') ?? '', unknown)) if (upsertRecord(db, { ...row, account })) count++;
    }
    return count;
  });
}
export function combineLimits(local, remoteByDevice = {}, devices = [], config = {}) {
  const all = new Map(), own = devices.find(d => d.local);
  const candidates = [[own?.id ?? '', local, 0], ...Object.entries(remoteByDevice)
    .filter(([id]) => id !== own?.id).map(([id, result]) => [id, result?.json ? JSON.parse(result.json) : result,
      devices.find(d => d.id === id)?.skewMs ?? devices.find(d => d.id === id)?.skew_ms ?? result?.skew_ms ?? 0])];
  for (const [id, result, skew] of candidates) for (const original of result?.accounts ?? []) {
    if (REMOVED_LIMITS.includes(original.source)) continue; // a machine on an older version may still report one
    // Older machines may still report an aliased id: merge it, and name it from the current shared names.
    const canonical = canonicalAccount(config, original.id);
    if (config.hiddenLimits?.includes(canonical)) continue; // hidden on this machine, also when another machine reports it
    const account = canonical === original.id && !config.accountNames?.[canonical] ? original
      : { ...original, id: canonical, name: displayName(original.source, canonical === original.source ? '' : canonical, config) };
    const key = JSON.stringify([account.source, account.id]), previous = all.get(key);
    const time = Number((account.source === 'codex' ? account.asOfMs : account.lastGoodAtMs) ?? 0) + Number(skew ?? 0);
    const good = account.status === 'ok';
    if (!previous || (good && !previous.good) || (good === previous.good && time > previous.time))
      all.set(key, { account: { ...account, device: devices.find(d => d.id === id)?.name ?? id }, time, good });
  }
  return { ...(local ?? { version: 1, checkedAtMs: 0 }), version: 1, accounts: [...all.values()].map(v => v.account) };
}
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
export function deviceRows(db) {
  return db.prepare(`SELECT id,name,local,last_seen_ms AS lastSeenMs,last_sync_ms AS lastSyncMs,skew_ms AS skewMs FROM devices ORDER BY id`)
    .all().map(d => ({ ...d, local: Boolean(d.local) }));
}
export function readLocalLimits(env) {
  const dir = dataDir(env), file = path.join(dir, 'limits.local.json');
  let local = readJson(file);
  if (!local) {
    local = readJson(path.join(dir, 'limits.json'), { version: 1, checkedAtMs: 0, accounts: [] });
    writeJsonAtomic(file, local);
  }
  return local;
}
export function rewriteLimits(db, env) {
  const local = readLocalLimits(env);
  const remote = Object.fromEntries(db.prepare('SELECT device,json,skew_ms FROM device_limits').all().map(r => [r.device, r]));
  const combined = combineLimits(local, remote, deviceRows(db), loadConfig({ env }));
  writeJsonAtomic(path.join(dataDir(env), 'limits.json'), combined);
  return local;
}
export function getCursor(db, peer, origin) {
  return db.prepare('SELECT rev FROM sync_cursors WHERE peer=? AND origin=?').get(peer, origin)?.rev ?? 0;
}
export function setCursor(db, peer, origin, rev) {
  if (!revision(rev)) throw new TypeError('Invalid cursor');
  db.prepare('INSERT OR REPLACE INTO sync_cursors(peer,origin,rev) VALUES(?,?,?)').run(peer, origin, rev);
}
export function storeDevice(db, device, at, skew, synced = true) {
  if (!validDevice(device?.id) || typeof device.name !== 'string' || device.name.length > 256) throw new TypeError('Invalid device');
  db.prepare(`INSERT INTO devices(id,name,local,first_seen_ms,last_seen_ms,last_sync_ms,skew_ms) VALUES(?,?,0,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,last_seen_ms=excluded.last_seen_ms,
    last_sync_ms=excluded.last_sync_ms,skew_ms=excluded.skew_ms WHERE devices.local=0`)
    .run(device.id, device.name, at, at, synced ? at : null, skew);
}
export function pendingPush(db, peer = 'hub') {
  const id = getMeta(db, 'device_id') ?? '', after = getCursor(db, peer, id);
  return db.prepare(`SELECT COUNT(*) AS n FROM (SELECT id FROM records WHERE device=? AND rev>?
    UNION ALL SELECT id FROM tombstones WHERE device=? AND rev>?)`).get(id, after, id, after).n;
}
