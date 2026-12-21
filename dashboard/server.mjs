import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { ensureDataDir, dbPath, dataDir, lockPath } from '../collector/lib/paths.mjs';
import { lockIsActive } from '../collector/lib/reader.mjs';
import { loadConfig } from '../collector/lib/config.mjs';
import { writeSummary } from '../collector/lib/summary.mjs';
import { COLLECTOR_NODE_FLAGS } from '../collector/lib/launch.mjs';
import { BadRequest, parameters, queryApi, createReader } from './api.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicRoot = path.join(root, 'dashboard', 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon' };

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function readState(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(value.port) && value.port > 0 && value.port < 65536
      && Number.isSafeInteger(value.pid) && /^[a-f0-9]{64}$/.test(value.token) ? value : null;
  } catch { return null; }
}
async function existingServer(file) {
  const state = readState(file);
  if (!state || !alive(state.pid)) return null;
  try {
    const ok = await new Promise(resolve => {
      let request;
      const deadline = setTimeout(() => { request?.destroy(); finish(false); }, 1000);
      const finish = value => { clearTimeout(deadline); resolve(value); };
      request = http.get({ hostname: '127.0.0.1', port: state.port, path: '/health', timeout: 1000 }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { if (body.length < 1024) body += chunk; else response.destroy(); });
        response.on('error', () => finish(false));
        response.on('end', () => {
          try { finish(response.statusCode === 200 && JSON.parse(body).ok === true); } catch { finish(false); }
        });
      });
      request.on('timeout', () => request.destroy()); request.on('error', () => finish(false));
    });
    return ok ? state : null;
  } catch { return null; }
}
async function startupLock(file) {
  const contents = JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: randomBytes(8).toString('hex') });
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
      return () => {
        try { if (fs.readFileSync(file, 'utf8') === contents) fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const old = fs.readFileSync(file, 'utf8'), stat = fs.statSync(file);
        let owner; try { owner = JSON.parse(old); } catch { /* Wait for an exclusive creator's short write. */ }
        if ((owner && !alive(owner.pid)) || Date.now() - stat.mtimeMs > 30000) {
          if (fs.readFileSync(file, 'utf8') === old) fs.unlinkSync(file);
        }
      } catch (readError) { if (readError.code !== 'ENOENT') throw readError; }
      await pause(50);
    }
  }
  throw new Error('Another dashboard is still starting');
}
function equalToken(value, expected) {
  if (typeof value !== 'string') return false;
  const left = Buffer.from(value), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
function rawPath(target) {
  if (!target.startsWith('/') || target.startsWith('//')) throw new BadRequest('Invalid request target');
  let decoded;
  try { decoded = decodeURIComponent(target.split('?')[0]); } catch { throw new BadRequest('Invalid path encoding'); }
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.split('/').some(part => part === '.' || part === '..')) return null;
  return decoded;
}

export async function startDashboard({ env = process.env, now = Date.now, port: listenPort = 0 } = {}) {
  // Tests have to opt into both our data location and the collector's log home.
  if ((env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT) && (!env.AIUM_DATA_DIR || !env.AIUM_HOME))
    throw new Error('Dashboard tests require AIUM_DATA_DIR and AIUM_HOME');
  const idleMs = env.AIUM_IDLE_MS === undefined ? 30 * 60 * 1000 : Number(env.AIUM_IDLE_MS);
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 2147483647) throw new Error('Invalid AIUM_IDLE_MS');
  const directory = path.resolve(dataDir(env));
  const effectiveEnv = { ...env, AIUM_DATA_DIR: directory };
  ensureDataDir(effectiveEnv);
  const stateFile = path.join(directory, 'dashboard.json');
  const unlock = await startupLock(path.join(directory, 'dashboard.start.lock'));
  let server, published = false;
  try {
    const previous = await existingServer(stateFile);
    if (previous) return { reused: true, ...previous, url: `http://127.0.0.1:${previous.port}/?t=${previous.token}` };
    const token = randomBytes(32).toString('hex');
    const reader = createReader(dbPath(effectiveEnv));
    let child = null, collecting = false, closing = false, idleTimer, closePromise, port;
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    const clock = () => typeof now === 'function' ? now() : now;
    // Another collector (the widget's own run) can hold collector.lock; our child would exit at once on it
    // ("another run is active"), so the lock itself is part of "collecting". Lock mtimes are real file times,
    // so staleness uses the wall clock rather than the injectable test clock.
    const foreignRun = () => lockIsActive(lockPath(effectiveEnv), { now: Date.now() });
    const state = { get collecting() { return collecting; }, get childPid() { return child?.pid ?? null; } };
    let lastMetric = 0, peakMemory, initialMemory;
    const metrics = route => {
      if (env.AIUM_METRICS_FILE) {
        const memory = process.memoryUsage();
        initialMemory ??= memory;
        if (!peakMemory || memory.rss > peakMemory.rss) peakMemory = { ...memory, route: typeof route === 'string' ? route : null };
      }
      if (env.AIUM_METRICS_FILE && Date.now() - lastMetric > 250) {
        fs.writeFileSync(env.AIUM_METRICS_FILE, JSON.stringify({ maxRssMb: process.resourceUsage().maxRSS / 1024, peakMemory, initialMemory }));
        lastMetric = Date.now();
      }
      if (process.connected && process.send) process.send({ type: 'dashboard-metrics', rssMb: process.memoryUsage().rss / 1048576,
        maxRssMb: process.resourceUsage().maxRSS / 1024 }, () => {});
    };
    function collect() {
      if (closing || collecting) return false;
      // A foreign run is already refreshing the data; /api/status reports it and the page polls until it clears.
      if (foreignRun()) return false;
      collecting = true;
      const args = [...COLLECTOR_NODE_FLAGS, path.join(root, 'collector', 'collector.mjs'), 'collect', '--quiet',
        ...(env.AIUM_HOME ? ['--home', path.resolve(env.AIUM_HOME)] : [])];
      try {
        const owned = spawn(process.execPath, args, { cwd: directory, env: effectiveEnv, stdio: 'ignore', windowsHide: true });
        child = owned;
        const completed = () => { if (child === owned) { collecting = false; child = null; } metrics(); };
        owned.once('error', completed); owned.once('close', completed);
      } catch { collecting = false; child = null; }
      return collecting;
    }
    async function close() {
      if (closePromise) return closePromise;
      closing = true; clearTimeout(idleTimer);
      process.removeListener('SIGINT', signal); process.removeListener('SIGTERM', signal);
      process.removeListener('message', message);
      process.removeListener('disconnect', signal);
      closePromise = (async () => {
        const owned = child;
        if (owned) {
          const stopped = new Promise(resolve => owned.once('close', resolve));
          owned.kill('SIGTERM');
          const watchdog = setTimeout(() => { if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGKILL'); }, 2000);
          watchdog.unref(); await stopped; clearTimeout(watchdog);
        }
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        reader.close();
        const release = await startupLock(path.join(directory, 'dashboard.start.lock'));
        try {
          const current = readState(stateFile);
          if (current?.pid === process.pid && current.token === token) fs.unlinkSync(stateFile);
        } finally { release(); }
        metrics(); resolveClosed();
        if (process.connected) process.disconnect();
      })();
      return closePromise;
    }
    function signal() { close().catch(() => { process.exitCode = 1; resolveClosed(); if (process.connected) process.disconnect(); }); }
    function message(value) { if (value?.type === 'dashboard-stop') signal(); }
    // Only authenticated requests count as activity. /health is unauthenticated, so it may merely grant a short
    // grace (never past one grace period after the last real activity) that covers the launcher's
    // "is it alive?" probe followed by opening the browser, without letting a probe loop keep the server up.
    const graceMs = Math.min(60000, Math.floor(idleMs / 2));
    let lastActive = performance.now(), idleDeadline = lastActive + idleMs;
    function arm() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(signal, Math.max(1, Math.ceil(idleDeadline - performance.now()))); idleTimer.unref();
    }
    function touch() { lastActive = performance.now(); idleDeadline = lastActive + idleMs; arm(); }
    function grace() {
      const current = performance.now(), target = Math.min(current + graceMs, lastActive + idleMs + graceMs);
      if (target > idleDeadline) { idleDeadline = target; arm(); }
    }
    function send(response, status, value, contentType = 'application/json; charset=utf-8') {
      response.writeHead(status, { 'Content-Type': contentType });
      if (value && typeof value.next === 'function') {
        function* chunks() {
          yield '[';
          let chunk = '', separator = '';
          for (const row of value) {
            chunk += separator + JSON.stringify(row); separator = ',';
            if (chunk.length >= 8192) { yield chunk; chunk = ''; }
          }
          yield chunk + ']';
        }
        const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: 8192 });
        stream.on('error', () => response.destroy());
        response.on('close', () => stream.destroy()); stream.pipe(response); return;
      }
      response.end(contentType.startsWith('application/json') ? JSON.stringify(value) : value);
    }
    // One fixed name: the token changes on every launch, so a stale cookie from an earlier launch is simply
    // rejected and the URL token flow replaces it. A per-port name would pile up cookies on 127.0.0.1.
    const cookieName = 'aium_dashboard';
    let configError = null;
    function currentConfig() {
      try { const value = loadConfig({ env: effectiveEnv }); configError = null; return value; }
      catch (error) {
        // A malformed config.json must not take every endpoint down: report it once and use empty defaults.
        if (configError !== error.message) process.stderr.write(`Ignoring invalid config.json: ${error.message}\n`);
        configError = error.message;
        return { claudeAccounts: {}, accountNames: {}, prices: {} };
      }
    }
    const security = {
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    };
    server = http.createServer({ maxHeaderSize: 16384 }, async (request, response) => {
      for (const [name, value] of Object.entries(security)) response.setHeader(name, value);
      response.once('finish', () => metrics(request.url.split('?')[0]));
      try {
        let pathname, pathError;
        try { pathname = rawPath(request.url); } catch (error) { pathError = error; pathname = null; }
        const host = request.headers.host?.toLowerCase();
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(response, 403, 'Forbidden', 'text/plain; charset=utf-8');
        if (pathname === '/health') {
          if (request.method !== 'GET') return send(response, 405, { error: 'Method not allowed' });
          grace(); return send(response, 200, { ok: true });
        }
        const url = new URL(request.url, `http://127.0.0.1:${port}`);
        const supplied = url.searchParams.getAll('t');
        // Duplicate cookies of the same name can exist (different paths); any one that matches is enough.
        const cookies = (request.headers.cookie ?? '').split(';').map(part => part.trim())
          .filter(part => part.startsWith(cookieName + '=')).map(part => part.slice(cookieName.length + 1));
        if (supplied.length ? supplied.length !== 1 || !equalToken(supplied[0], token) : !cookies.some(value => equalToken(value, token)))
          return send(response, 403, 'Forbidden', 'text/plain; charset=utf-8');
        if (pathError) throw pathError;
        if (pathname === null) return send(response, 403, 'Forbidden path', 'text/plain; charset=utf-8');
        if (request.method === 'POST' && request.headers.origin !== `http://${host}`)
          return send(response, 403, 'Forbidden origin', 'text/plain; charset=utf-8');
        touch();
        if (supplied.length && request.method === 'GET') {
          url.searchParams.delete('t');
          response.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`);
          response.writeHead(302, { Location: url.pathname + url.search }); response.end(); return;
        }
        // POST clients such as the uninstaller can authenticate without a browser cookie.
        url.searchParams.delete('t');
        if (pathname === '/api/shutdown') {
          if (request.method !== 'POST') return send(response, 405, { error: 'Method not allowed' });
          parameters(url.searchParams, []); request.resume();
          response.once('finish', signal);
          return send(response, 202, { stopping: true });
        }
        if (pathname === '/api/refresh') {
          if (request.method !== 'POST') return send(response, 405, { error: 'Method not allowed' });
          parameters(url.searchParams, []); request.resume();
          const started = collect(); return send(response, 202, { collecting: collecting || foreignRun(), started });
        }
        if (request.method !== 'GET') return send(response, 405, { error: 'Method not allowed' });
        if (pathname.startsWith('/api/')) {
          const file = dbPath(effectiveEnv);
          const value = reader.read(db => queryApi(db, pathname, url.searchParams, {
            now: clock(), config: currentConfig(),
            collecting: collecting || (pathname === '/api/status' && foreignRun()),
            dataDir: directory, dbBytes: fs.existsSync(file) ? fs.statSync(file).size : 0, stream: true
          }));
          if (value === undefined) return send(response, 404, { error: 'Not found' });
          if (pathname === '/api/status' && configError) value.configError = configError;
          return send(response, 200, value);
        }
        const candidate = path.join(publicRoot, pathname === '/' ? 'index.html' : pathname.slice(1));
        let actual, stat;
        try { actual = await fs.promises.realpath(candidate); }
        catch { return send(response, 404, 'Not found', 'text/plain; charset=utf-8'); }
        const relative = path.relative(publicRoot, actual);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return send(response, 403, 'Forbidden path', 'text/plain; charset=utf-8');
        stat = await fs.promises.stat(actual);
        if (!stat.isFile()) return send(response, 403, 'Forbidden path', 'text/plain; charset=utf-8');
        response.writeHead(200, { 'Content-Type': types[path.extname(actual).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': stat.size });
        const stream = fs.createReadStream(actual);
        stream.on('error', () => response.destroy()); response.on('close', () => stream.destroy()); stream.pipe(response);
      } catch (error) {
        if (!response.headersSent) send(response, error instanceof BadRequest ? 400 : 500,
          { error: error instanceof BadRequest ? error.message : 'Dashboard query failed' });
        else response.destroy();
      }
    });
    server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(listenPort, '127.0.0.1', resolve); });
    port = server.address().port;
    writeSummary(stateFile, { port, pid: process.pid, token, startedAt: new Date(clock()).toISOString() });
    published = true; touch();
    process.on('SIGINT', signal); process.on('SIGTERM', signal);
    if (process.connected) { process.on('message', message); process.once('disconnect', signal); }
    collect(); metrics();
    return { reused: false, server, port, token, baseUrl: `http://127.0.0.1:${port}`,
      url: `http://127.0.0.1:${port}/?t=${token}`, state, close, closed };
  } catch (error) {
    if (server?.listening) { server.close(); server.closeAllConnections(); }
    if (published) { const current = readState(stateFile); if (current?.pid === process.pid) fs.unlinkSync(stateFile); }
    throw error;
  } finally { unlock(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const app = await startDashboard();
    // The URL is the local launch capability, never written to access logs.
    process.stdout.write(app.url + '\n');
    if (!app.reused) await app.closed;
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
