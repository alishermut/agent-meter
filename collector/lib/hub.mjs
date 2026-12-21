import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { openDb, getMeta, setMeta, withTransaction } from './db.mjs';
import { ensureLocalDevice, resolveDeviceId } from './device.mjs';
import { loadConfig } from './config.mjs';
import { dataDir, dbPath, configPath, ensureDataDir, summaryPath } from './paths.mjs';
import { writeJsonAtomic, buildSummary } from './summary.mjs';
import { MAX_CHANGES, validDevice, validateChanges, applyRemoteChanges, changesForPeer, mergeAccounts,
  remapUnknownOrgs, deviceRows, getCursor, setCursor, storeDevice, rewriteLimits, readLocalLimits } from './sync.mjs';

export function tailscaleAddress(address) {
  if (net.isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
  }
  return net.isIP(address) === 6 && /^fd7a:115c:a1e0:/i.test(address);
}
export function loopbackAddress(address) {
  return address === '::1' || (net.isIP(address) === 4 && address.split('.')[0] === '127');
}
export function allowedAddress(address) {
  const plain = address?.startsWith('::ffff:') ? address.slice(7) : address;
  return typeof plain === 'string' && (tailscaleAddress(plain) || loopbackAddress(plain));
}
// Cloud mode (for example on Railway): the platform terminates TLS and routes from the public internet, so the
// listener cannot rely on the Tailscale address boundary. Auth is the bearer token alone, which must be a full
// 32-byte base64url secret. Selected only by the environment, never by a synced config file.
export const cloudMode = (env = process.env) => env.AIUM_HUB_MODE === 'cloud';
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// A spoke may use https to any host, or plain http only to a Tailscale or loopback IP (Tailscale encrypts the link).
export function parseHubUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid hub URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || url.pathname !== '/') throw new Error('Invalid hub URL');
  if (url.protocol === 'http:' && !allowedAddress(url.hostname.replace(/^\[|\]$/g, '')))
    throw new Error('Hub must use https, or http with a Tailscale or loopback IP');
  return url;
}
// Defense in depth for the public listener: after too many failed tokens from one client, refuse that client for
// the rest of the window. The 256-bit token is the real protection; this only keeps noise out of the database path.
export function createFailureLimiter({ max = 20, windowMs = 10 * 60 * 1000, maxKeys = 10000 } = {}) {
  const entries = new Map();
  const current = (key, at) => {
    const entry = entries.get(key);
    if (entry && entry.resetAt <= at) { entries.delete(key); return undefined; }
    return entry;
  };
  return {
    blocked(key, at) { return (current(key, at)?.count ?? 0) >= max; },
    fail(key, at) {
      if (entries.size >= maxKeys) for (const [k, e] of entries) if (e.resetAt <= at) entries.delete(k);
      if (entries.size >= maxKeys) entries.clear();
      const entry = current(key, at) ?? { count: 0, resetAt: at + windowMs };
      entry.count++; entries.set(key, entry);
    }
  };
}
function clientKey(req, cloud) {
  // Railway's proxy sets X-Real-IP / X-Forwarded-For. Only trusted in cloud mode, where a proxy is always in front.
  const forwarded = cloud ? String(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
  return forwarded || req.socket.remoteAddress || 'unknown';
}
export function detectTailscaleAddress(interfaces) {
  const addresses = Object.values(interfaces).flat().filter(Boolean).map(a => a.address).filter(tailscaleAddress);
  return addresses.find(a => net.isIP(a) === 4) ?? addresses[0] ?? null;
}
const digest = token => createHash('sha256').update(token).digest();
const revision = n => Number.isSafeInteger(n) && n >= 0;
function validateRequest(body, localId) {
  if (body?.protocol !== 1) throw new TypeError('Unsupported protocol');
  if (!validDevice(body.device?.id) || typeof body.device.name !== 'string' || body.device.name.length > 256
    || !Number.isFinite(body.nowMs)) throw new TypeError('Invalid device');
  if (body.device.id === localId) throw Object.assign(new Error('Foreign-device change'), { statusCode: 403 });
  const push = body.push;
  if (!push || !revision(push.after) || !revision(push.upTo) || push.upTo < push.after) throw new TypeError('Invalid push');
  validateChanges(body.device.id, push.changes);
  let previous = push.after;
  for (const c of push.changes) {
    if (c.rev <= previous || c.rev > push.upTo) throw new TypeError('Invalid push order');
    previous = c.rev;
  }
  if (push.upTo !== previous) throw new TypeError('Invalid push boundary');
  if (!body.pull || !body.pull.cursors || typeof body.pull.cursors !== 'object' || Array.isArray(body.pull.cursors)
    || !Number.isInteger(body.pull.limit) || body.pull.limit < 1 || body.pull.limit > MAX_CHANGES) throw new TypeError('Invalid pull');
  for (const [id, rev] of Object.entries(body.pull.cursors)) if (!validDevice(id) || !revision(rev)) throw new TypeError('Invalid cursor');
  if (body.limits && (body.limits.version !== 1 || !Array.isArray(body.limits.accounts))) throw new TypeError('Invalid limits');
  for (const key of ['claudeAccounts', 'accountNames', 'accountAliases']) if (body.accounts?.[key] !== undefined) {
    const map = body.accounts[key];
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.values(map).some(v => typeof v !== 'string')) throw new TypeError('Invalid accounts');
  }
}

export async function startHub({ env = process.env, listen, port, now = Date.now, execFile, cloud = cloudMode(env) } = {}) {
  const config = loadConfig({ env });
  let address, token;
  if (cloud) {
    address = listen ?? env.AIUM_HUB_LISTEN ?? '0.0.0.0';
    if (net.isIP(address) === 0) throw new Error('Cloud hub listen must be an IP address');
    port ??= env.PORT !== undefined && env.PORT !== '' ? Number(env.PORT) : config.sync?.port ?? 47821;
    token = (env.AIUM_SYNC_TOKEN ?? '').trim();
    if (!token) { try { token = fs.readFileSync(path.join(dataDir(env), 'sync-token'), 'utf8').trim(); } catch { token = ''; } }
    if (!TOKEN_PATTERN.test(token)) throw new Error('Cloud hub requires a 32-byte base64url token in AIUM_SYNC_TOKEN');
  } else {
    address = listen ?? config.sync?.listen ?? detectTailscaleAddress(os.networkInterfaces());
    if (!address || !(tailscaleAddress(address) || (listen !== undefined && loopbackAddress(address)))) throw new Error('Hub requires a Tailscale address or explicit loopback listen');
    port ??= config.sync?.port ?? 47821;
    token = fs.readFileSync(path.join(dataDir(env), 'sync-token'), 'utf8').trim();
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('Invalid hub port');
  if (!token) throw new Error('Missing sync token');
  const expected = digest(token), clock = () => typeof now === 'function' ? now() : now;
  const accepted = remote => cloud || allowedAddress(remote);
  const failures = createFailureLimiter();
  ensureDataDir(env);
  const db = openDb(dbPath(env));
  let own;
  const name = config.deviceName ?? (cloud ? env.AIUM_DEVICE_NAME || 'Cloud hub' : os.hostname());
  try { own = ensureLocalDevice(db, { id: getMeta(db, 'device_id') ?? resolveDeviceId({ env, execFile }), name, now: clock() }); }
  catch (error) { db.close(); throw error; }
  let timer, closed = false;
  const rewrite = () => {
    clearTimeout(timer); timer = undefined;
    const settings = loadConfig({ env });
    rewriteLimits(db, env);
    writeJsonAtomic(summaryPath(env), buildSummary(db, { now: clock(), config: settings }));
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { try { rewrite(); } catch { /* Retry on next sync or shutdown. */ } }, 2000);
  };
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
    };
    const timeout = setTimeout(() => { reply(408, { error: 'Request timeout' }); req.destroy(); }, 30000);
    try {
      if (!accepted(req.socket.remoteAddress)) { req.socket.destroy(); return; }
      // Unauthenticated liveness probe for the platform. It reveals nothing but "up".
      if (req.method === 'GET' && req.url === '/healthz') { reply(200, { ok: true }); req.resume(); return; }
      const client = clientKey(req, cloud);
      if (failures.blocked(client, clock())) { reply(429, { error: 'Too many failed attempts' }); req.resume(); return; }
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !timingSafeEqual(expected, digest(auth.slice(7)))) {
        failures.fail(client, clock()); reply(401, { error: 'Unauthorized' }); req.resume(); return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/sync') { reply(404, { error: 'Not found' }); req.resume(); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) { reply(415, { error: 'JSON required' }); req.resume(); return; }
      const max = 16 * 1024 * 1024;
      if (Number(req.headers['content-length']) > max) { reply(413, { error: 'Body too large' }); req.resume(); return; }
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > max) { reply(413, { error: 'Body too large' }); req.resume(); return; }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      validateRequest(body, own.id);
      // Validate the complete pull before applying any part of a request.
      const at = clock(), id = body.device.id, ack = getCursor(db, id, id);
      if (ack < body.push.after) {
        reply(200, { protocol: 1, hub: own, nowMs: at, pushAck: ack, resendFrom: ack,
          pull: { changes: [], cursors: body.pull.cursors, more: false }, devices: deviceRows(db), limits: {}, accounts: mergeAccounts(loadConfig({ env }), {}) });
        return;
      }
      const settings = loadConfig({ env }), maps = mergeAccounts(settings, body.accounts);
      let result;
      withTransaction(db, () => {
        storeDevice(db, body.device, at, at - body.nowMs);
        applyRemoteChanges(db, id, body.push.changes);
        setCursor(db, id, id, Math.max(ack, body.push.upTo));
        if (body.limits) db.prepare('INSERT OR REPLACE INTO device_limits(device,json,received_ms,skew_ms) VALUES(?,?,?,?)')
          .run(id, JSON.stringify(body.limits), at, at - body.nowMs);
        remapUnknownOrgs(db, maps.claudeAccounts, maps);
        result = changesForPeer(db, id, body.pull.cursors, body.pull.limit);
        setMeta(db, 'sync_status', JSON.stringify({ role: 'hub', ok: true, lastAttemptMs: at, lastOkMs: at, message: 'Synced', pendingPush: 0 }));
        db.prepare('UPDATE devices SET last_sync_ms=? WHERE id=?').run(at, own.id);
      });
      writeJsonAtomic(configPath(env), { ...settings, ...maps });
      const local = readLocalLimits(env);
      const limits = Object.fromEntries(db.prepare('SELECT device,json FROM device_limits').all().map(r => [r.device, JSON.parse(r.json)]));
      limits[own.id] = local;
      schedule();
      reply(200, { protocol: 1, hub: own, nowMs: at, pushAck: Math.max(ack, body.push.upTo), resendFrom: null,
        pull: result, devices: deviceRows(db), limits, accounts: maps });
    } catch (error) { reply(error.statusCode ?? (error instanceof TypeError || error instanceof SyntaxError ? 400 : 500), { error: 'Sync request rejected' }); }
    finally { clearTimeout(timeout); }
  });
  server.requestTimeout = 30000; server.headersTimeout = 30000; server.timeout = 30000;
  server.on('connection', socket => { if (!accepted(socket.remoteAddress)) socket.destroy(); });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, address, resolve); });
  } catch (error) { clearTimeout(timer); db.close(); throw error; }
  return { address, port: server.address().port, cloud, async close() {
    if (closed) return; closed = true;
    clearTimeout(timer);
    await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections(); });
    try { rewrite(); } finally { db.close(); }
  } };
}
