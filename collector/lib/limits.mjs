import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { discoverClaudeFolders, folderAccount } from '../parsers/claude.mjs';
import { displayName, writeJsonAtomic } from './summary.mjs';
import { loadConfig, canonicalAccount } from './config.mjs';
import { dataDir, ensureDataDir, dbPath } from './paths.mjs';
import { acquireLock, releaseLock } from './reader.mjs';
import { claudeWindows, planLabel, grokWindows, grokPlanLabel } from './limit-values.mjs';
import { combineLimits, deviceRows } from './sync.mjs';
import { codexLimitsKey } from '../parsers/codex.mjs';

export const CLAUDE_ARGS = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
  '--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'default', '--no-session-persistence'];

export function findClaude({ config = {}, env = process.env, home }) {
  const absolute = file => path.isAbsolute(file) && (process.platform !== 'win32' || path.parse(file).root.length >= 3);
  const expand = value => typeof value === 'string' ? value.replace(/%([^%]+)%|\$\{([^}]+)\}|\$([A-Za-z_][\w]*)/g,
    (match, a, b, c) => env[a ?? b ?? c] ?? match) : '';
  const candidates = [expand(config.claudePath), expand(env.AIUM_CLAUDE_PATH)];
  for (const part of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = part.trim().replace(/^"|"$/g, '');
    if (absolute(dir)) candidates.push(path.join(dir, 'claude.exe'));
  }
  candidates.push(path.join(env.USERPROFILE || home, '.local', 'bin', 'claude.exe'));
  const found = candidates.find(file => {
    if (!absolute(file) || path.extname(file).toLowerCase() !== '.exe') return false;
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }) ?? null;
  return found ? path.normalize(found) : null;
}

function failure(value) {
  // Inspect only for classification. Never retain or log a response/error body.
  const signedOut = /not logged in|not signed in|signed out|unauthenticated|authentication required|login required|please (?:log|sign) in/i.test(String(value));
  return { status: signedOut ? 'signed-out' : 'error', message: signedOut ? 'Signed out' : "Couldn't check" };
}

const grokHome = ({ home, env }) => env.GROK_HOME || path.join(home ?? env.AIUM_HOME ?? os.homedir(), '.grok');
export function findGrok({ config = {}, env = process.env, home } = {}) {
  const absolute = file => path.isAbsolute(file) && (process.platform !== 'win32' || path.parse(file).root.length >= 3);
  const expand = value => typeof value === 'string' ? value.replace(/%([^%]+)%|\$\{([^}]+)\}|\$([A-Za-z_][\w]*)/g,
    (match, a, b, c) => env[a ?? b ?? c] ?? match) : '';
  const candidates = [expand(config.grokPath), expand(env.AIUM_GROK_PATH)];
  for (const part of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = part.trim().replace(/^"|"$/g, '');
    if (absolute(dir)) candidates.push(path.join(dir, 'grok.exe'));
  }
  candidates.push(path.join(grokHome({ home, env }), 'bin', 'grok.exe'));
  const found = candidates.find(file => {
    if (!absolute(file) || path.extname(file).toLowerCase() !== '.exe') return false;
    try { return fs.statSync(file).isFile(); } catch { return false; }
  });
  return found ? path.normalize(found) : null;
}

function grokFailure(error) {
  // Classify only the RPC code/message, without retaining or logging its body.
  const signedOut = /unauthorized|401|not logged in|login|authenticate|authentication|signed out|not signed in/i
    .test(`${error?.code ?? ''} ${error?.message ?? ''}`);
  return { status: signedOut ? 'signed-out' : 'error', message: signedOut ? 'Signed out' : "Couldn't check" };
}

// command injection runs the fake agent through Node, never an installed executable.
export function checkGrok(folder, { executable, command, env = process.env, spawnCommand = spawn, timeoutMs = 30000 } = {}) {
  if (!command && !executable) return Promise.resolve({ status: 'not-found', message: 'Grok not found' });
  return new Promise(resolve => {
    let child, timer, settled = false, exited = false, buffer = '', initialized = false;
    const done = result => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (!child) { resolve(result); return; }
      const stopped = () => {
        child.removeListener('exit', stopped);
        child.removeListener('close', stopped);
        resolve(result);
      };
      // kill() requests termination. Wait for it before callers reuse or remove
      // the working directory, which a live process keeps open on Windows.
      child.once('exit', stopped);
      child.once('close', stopped); // A failed spawn can close without an exit.
      try { child.kill(); } catch { stopped(); }
      if (exited) stopped();
    };
    const send = message => {
      if (settled) return;
      try { child.stdin.write(JSON.stringify(message) + '\n'); }
      catch { done(grokFailure()); }
    };
    try {
      child = spawnCommand(command?.file ?? executable, [...(command?.args ?? []), 'agent', 'stdio'], {
        cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      });
      timer = setTimeout(() => done(grokFailure()), timeoutMs);
      child.on('error', () => done(grokFailure()));
      child.on('exit', () => { exited = true; done(grokFailure()); });
      child.stdin.on('error', () => done(grokFailure()));
      child.stdout.on('error', () => done(grokFailure()));
      child.stderr.on('error', () => done(grokFailure()));
      child.stderr.resume(); // Drain without reading, retaining or logging agent diagnostics.
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (settled) return;
        buffer += chunk;
        if (buffer.length > 1024 * 1024) { done(grokFailure()); return; }
        let end;
        while (!settled && (end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          let message; try { message = JSON.parse(line); } catch { continue; }
          if (!message || message.jsonrpc !== '2.0') continue;
          if (Object.hasOwn(message, 'method')) {
            if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id,
              error: { code: -32601, message: 'Method not found' } });
            continue;
          }
          if (message.id !== (initialized ? 2 : 1)) continue;
          if (message.error) { done(grokFailure(message.error)); return; }
          if (!Object.hasOwn(message, 'result')) continue;
          if (!initialized) {
            initialized = true;
            send({ jsonrpc: '2.0', id: 2, method: '_x.ai/billing', params: {} });
          } else {
            const value = message.result;
            if (!value || typeof value !== 'object' || Array.isArray(value)) { done(grokFailure()); return; }
            done({ status: 'ok', message: '', plan: grokPlanLabel(value.subscription_tier), windows: grokWindows(value.config) });
          }
        }
      });
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } });
    } catch { done(grokFailure()); }
  });
}

// command injection is for tests: { file: process.execPath, args: [fakeScript] }.
export function checkClaude(folder, { executable, command, env = process.env, spawnCommand = spawn, timeoutMs = 30000 } = {}) {
  if (!command && !executable) return Promise.resolve({ status: 'not-found', message: 'Claude Code not found' });
  return new Promise(resolve => {
    let child, timer, settled = false, buffer = '', initialized = false;
    const done = result => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      try { child?.kill(); } catch { /* Only our own child handle. */ }
      resolve(result);
    };
    const send = (id, request) => {
      try { child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n'); }
      catch { done(failure('write failed')); }
    };
    try {
      child = spawnCommand(command?.file ?? executable, [...(command?.args ?? []), ...CLAUDE_ARGS], {
        env: { ...env, CLAUDE_CONFIG_DIR: folder, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', DISABLE_AUTOUPDATER: '1' },
        // Not CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: it also turns off the usage fetch (rate_limits comes back null).
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
      });
      timer = setTimeout(() => done({ status: 'error', message: 'Check timed out' }), timeoutMs);
      child.on('error', () => done(failure('process error')));
      child.on('exit', () => done(failure('process exited')));
      child.stdin.on('error', () => done(failure('write failed')));
      child.stdout.on('error', () => done(failure('read failed')));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (settled) return;
        buffer += chunk.toString('utf8');
        if (buffer.length > 1024 * 1024) { done(failure('response too large')); return; }
        let end;
        while (!settled && (end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          let message; try { message = JSON.parse(line); } catch { continue; }
          if (message?.type !== 'control_response') continue;
          const r = message.response;
          if (r?.request_id === 'init' && !initialized) {
            if (r.subtype !== 'success') { done(failure(r.error)); return; }
            initialized = true; send('usage', { subtype: 'get_usage', skip_behaviors: true });
          } else if (r?.request_id === 'usage' && initialized) {
            if (r.subtype !== 'success') { done(failure(r.error)); return; }
            const usage = r.response;
            if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
              done(failure('invalid response')); return;
            }
            if (usage.rate_limits == null || usage.rate_limits_available === false) {
              done({ status: 'unavailable', message: "Claude didn't report limits" }); return;
            }
            if (typeof usage.rate_limits !== 'object' || Array.isArray(usage.rate_limits)) {
              done(failure('invalid response')); return;
            }
            done({ status: 'ok', message: '', plan: planLabel(usage.subscription_type), windows: claudeWindows(usage.rate_limits) });
          }
        }
      });
      send('init', { subtype: 'initialize', hooks: null });
    } catch { done(failure('start failed')); }
  });
}

export async function runLimits({ home, env = process.env, now = Date.now, quiet = false, stdout = process.stdout,
  stderr = process.stderr, appendLog, check = checkClaude, command, checkGrok: grokCheck = checkGrok, grokCommand } = {}) {
  const clock = () => typeof now === 'function' ? now() : now;
  const started = performance.now();
  const accounts = [];
  let lock, db;
  try {
    ensureDataDir(env);
    lock = acquireLock(path.join(dataDir(env), 'limits.lock'));
    if (!lock) {
      appendLog(path.join(dataDir(env), 'limits.log'), { ms: performance.now() - started, accounts: [] });
      if (!quiet) stdout.write('another limits check is active\n'); return 0;
    }
    const config = loadConfig({ env });
    const meta = new Map();
    if (fs.existsSync(dbPath(env))) {
      db = new DatabaseSync(dbPath(env), { readOnly: true });
      for (const row of db.prepare("SELECT key,value FROM meta WHERE key='codex_rate_limits' OR key LIKE 'codex_rate_limits:%' OR key LIKE 'claude_folder_org:%'").all()) meta.set(row.key, row.value);
      db.close(); db = null;
    }
    const file = path.join(dataDir(env), 'limits.json');
    const localFile = path.join(dataDir(env), 'limits.local.json');
    let previous;
    try { previous = JSON.parse(fs.readFileSync(fs.existsSync(localFile) ? localFile : file, 'utf8')); } catch { previous = null; }
    if (previous?.version !== 1 || !Array.isArray(previous.accounts)) previous = null;
    const executable = findClaude({ config, env, home });
    for (const folder of discoverClaudeFolders({ home, env })) {
      lock.heartbeat?.();
      const folderName = path.basename(folder), org = meta.get(`claude_folder_org:${folderName}`);
      const id = canonicalAccount(config, config.claudeAccounts?.[org] || folderAccount(path.join(folder, 'projects', '_')));
      if (config.hiddenLimits?.includes(id)) continue; // hidden card: don't start Claude to check it
      let result;
      try { result = await check(folder, { executable, command, env }); } catch { result = failure('check failed'); }
      const at = clock(), old = previous?.accounts?.find(a => a.id === id && a.source === 'claude');
      accounts.push({ id, name: displayName('claude', id, config), source: 'claude', plan: result.status === 'ok' ? result.plan : old?.plan ?? '',
        status: result.status, checkedAtMs: at, lastGoodAtMs: result.status === 'ok' ? at : old?.lastGoodAtMs ?? 0,
        asOfMs: null, message: result.message, windows: result.status === 'ok' ? result.windows : old?.windows ?? claudeWindows() });
    }
    // One card per Codex login: the personal one ('codex') and each ~/.codex-<name> login seen in the logs
    // ('codex-<name>', e.g. Codex Work), from the newest rate limits that login's sessions recorded.
    const codexAccounts = ['', ...[...meta.keys()].filter(key => key.startsWith('codex_rate_limits:')).map(key => key.slice(18)).sort()];
    for (const account of codexAccounts) {
      const id = account || 'codex';
      let codex;
      try { codex = JSON.parse(meta.get(codexLimitsKey(account)) ?? 'null'); } catch { /* No recorded limits yet. */ }
      if (codex && Number.isFinite(codex.eventMs) && Array.isArray(codex.windows)) {
        const at = clock();
        accounts.push({ id, name: displayName('codex', account, config), source: 'codex', plan: planLabel(codex.planType),
          status: 'ok', checkedAtMs: at, lastGoodAtMs: at, asOfMs: codex.eventMs, message: '', windows: codex.windows });
      } else {
        const old = previous?.accounts.find(a => a.id === id && a.source === 'codex');
        if (old) accounts.push({ id, name: displayName('codex', account, config), source: 'codex', plan: old.plan,
          status: 'error', checkedAtMs: clock(), lastGoodAtMs: old.lastGoodAtMs, asOfMs: old.asOfMs,
          message: "Couldn't check", windows: old.windows });
      }
    }
    let hasGrokHome = false;
    try { hasGrokHome = fs.statSync(grokHome({ home, env })).isDirectory(); } catch { /* Not installed. */ }
    if (hasGrokHome) {
      lock.heartbeat?.();
      let result;
      try { result = await grokCheck(dataDir(env), { executable: findGrok({ config, env, home }), command: grokCommand, env }); }
      catch { result = grokFailure(); }
      const at = clock(), old = previous?.accounts.find(a => a.id === 'grok' && a.source === 'grok');
      accounts.push({ id: 'grok', name: displayName('grok', '', config), source: 'grok',
        plan: result.status === 'ok' ? result.plan : old?.plan ?? '', status: result.status, checkedAtMs: at,
        lastGoodAtMs: result.status === 'ok' ? at : old?.lastGoodAtMs ?? 0, asOfMs: null,
        message: result.message, windows: result.status === 'ok' ? result.windows : old?.windows ?? grokWindows() });
    }
    const result = { version: 1, checkedAtMs: clock(), accounts };
    writeJsonAtomic(localFile, result);
    let devices = [{ id: '', name: config.deviceName ?? os.hostname(), local: true }], remote = {};
    if (fs.existsSync(dbPath(env))) {
      db = new DatabaseSync(dbPath(env), { readOnly: true });
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='device_limits'").get()) {
        const stored = deviceRows(db);
        if (stored.some(d => d.local)) devices = stored;
        remote = Object.fromEntries(db.prepare('SELECT device,json,skew_ms FROM device_limits').all().map(r => [r.device, r]));
      }
    }
    writeJsonAtomic(file, combineLimits(result, remote, devices, config));
    appendLog(path.join(dataDir(env), 'limits.log'), { ms: performance.now() - started,
      accounts: accounts.map(({ id, status }) => ({ id, status })) });
    if (!quiet) stdout.write(file + '\n');
    return 0;
  } catch {
    stderr.write('Limits check failed\n');
    if (lock) try { appendLog(path.join(dataDir(env), 'limits.log'), { ms: performance.now() - started,
      accounts: accounts.map(({ id, status }) => ({ id, status })) }); } catch { /* Preserve failure. */ }
    return 1;
  } finally { try { db?.close(); } finally { if (lock) releaseLock(lock); } }
}
