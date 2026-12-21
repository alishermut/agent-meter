import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { dataDir, ensureDataDir, dbPath, summaryPath, lockPath, logPath, configPath } from './paths.mjs';
import { openDb, withTransaction, getMeta, deleteRecord, rebuildAggregates, purgeRemovedTools } from './db.mjs';
import { loadConfig, importAiusageAccounts } from './config.mjs';
import { loadPrices, seedPrices } from './prices.mjs';
import { repriceAll } from './cost.mjs';
import { acquireLock, releaseLock, scanSources } from './reader.mjs';
import { buildSummary, writeSummary, writeJsonAtomic } from './summary.mjs';
import { allSources } from '../sources.mjs';
import { rereadCodexForPlanAccounts } from '../parsers/codex.mjs';
import { runLimits } from './limits.mjs';
import { ensureLocalDevice, resolveDeviceId } from './device.mjs';
import { runSync, remapAliases } from './sync.mjs';
import { startHub, cloudMode, parseHubUrl } from './hub.mjs';

export function parseOptions(args, home = os.homedir()) {
  const options = { command: args[0] && !args[0].startsWith('--') ? args[0] : 'collect', home, quiet: false, full: false };
  for (let i = options.command === args[0] ? 1 : 0; i < args.length; i++) {
    if (args[i] === '--quiet') options.quiet = true;
    else if (args[i] === '--full') options.full = true;
    else if (args[i] === '--home' && args[i + 1] && !args[i + 1].startsWith('--')) options.home = path.resolve(args[++i]);
    else if (options.command === 'device' && args[i] === 'setup' && !options.setup) options.setup = true;
    else if (options.command === 'device' && ['--name', '--role', '--hub', '--token-file', '--port'].includes(args[i])
      && args[i + 1] && !args[i + 1].startsWith('--')) options[args[i].slice(2)] = args[++i];
    else throw new Error(`Unknown or incomplete option: ${args[i]}`);
  }
  if (options.full && options.command !== 'collect') throw new Error('--full is only valid for collect');
  return options;
}
export function appendLog(file, entry, { maxBytes = 1024 * 1024 } = {}) {
  const line = JSON.stringify(entry) + '\n';
  if (fs.existsSync(file) && fs.statSync(file).size + Buffer.byteLength(line) > maxBytes) {
    fs.rmSync(file + '.1', { force: true }); fs.renameSync(file, file + '.1');
  }
  fs.appendFileSync(file, line);
}
export function lastLogLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let end = fs.fstatSync(fd).size;
    const last = Buffer.allocUnsafe(1), pieces = [];
    while (end) {
      fs.readSync(fd, last, 0, 1, end - 1);
      if (last[0] !== 10 && last[0] !== 13) break;
      end--;
    }
    while (end) {
      const count = Math.min(end, 65536), buffer = Buffer.allocUnsafe(count);
      fs.readSync(fd, buffer, 0, count, end - count);
      const newline = buffer.lastIndexOf(10);
      pieces.push(buffer.subarray(newline + 1));
      if (newline >= 0) break;
      end -= count;
    }
    return Buffer.concat(pieces.reverse()).toString('utf8');
  } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function runCommand(args, dependencies = {}) {
  const { env = process.env, home = env.AIUM_HOME || os.homedir(), now = Date.now,
    stdout = process.stdout, stderr = process.stderr } = dependencies;
  let options, db, lock;
  const started = performance.now(), clock = () => typeof now === 'function' ? now() : now;
  const print = value => { if (!options.quiet) stdout.write(`${value}\n`); };
  try {
    options = parseOptions(args, home);
    // Refuse implicit discovery under node:test before creating data or a lock.
    // Library callers may also inject an explicit home, as --home does for CLI.
    if (['collect', 'limits'].includes(options.command) && (env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT)
      && !args.includes('--home') && !env.AIUM_HOME && !(typeof dependencies.home === 'string' && dependencies.home.length)) {
      stderr.write(`${options.command} under node:test requires --home <dir> or AIUM_HOME; refusing to scan the real home\n`);
      return 3;
    }
    if (options.command === 'limits') return runLimits({ ...dependencies, home: options.home, env, now, quiet: options.quiet, stdout, stderr, appendLog });
    if (options.command === 'sync') return runSync({ ...dependencies, env, home: options.home, now }).then(result => { print(result.message); return result.ok ? 0 : 1; });
    if (options.command === 'hub') return runHubCommand({ ...dependencies, env, now, stdout, stderr });
    if (!['collect', 'init', 'summary', 'reprice', 'status', 'device'].includes(options.command)) {
      stderr.write('not implemented yet (M7)\n'); return 2;
    }
    if (options.command === 'status') {
      const file = dbPath(env);
      let records = 0;
      if (fs.existsSync(file)) {
        db = new DatabaseSync(file, { readOnly: true });
        records = db.prepare('SELECT COUNT(*) AS n FROM records').get().n;
      }
      let holder = 'none';
      try { holder = fs.readFileSync(lockPath(env), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      print(`Data dir: ${dataDir(env)}\nDB: ${file}\nDB size: ${fs.existsSync(file) ? fs.statSync(file).size : 0} bytes\nRecords: ${records}\nLast run: ${lastLogLine(logPath(env)) || 'none'}\nLock: ${holder}`);
      const settings = loadConfig({ env });
      const id = db ? getMeta(db, 'device_id') : null;
      print(`Device: ${id ?? 'not initialized'}\nName: ${settings.deviceName ?? os.hostname()}\nRole: ${settings.sync?.role ?? 'standalone'}\nLast sync: ${db ? getMeta(db, 'sync_status') ?? 'none' : 'none'}`);
      return 0;
    }
    if (options.command === 'collect') {
      ensureDataDir(env); lock = acquireLock(lockPath(env));
      if (!lock) { print('another run is active'); return 0; }
      try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* Best effort on restricted hosts. */ }
    }
    const config = options.command === 'collect' ? importAiusageAccounts({ home: options.home, env }) : loadConfig({ env });
    if (options.command === 'summary') {
      if (!fs.existsSync(dbPath(env))) throw new Error(`Database does not exist: ${dbPath(env)}`);
      db = openDb(dbPath(env));
      ensureLocalDevice(db, { id: getMeta(db, 'device_id') ?? resolveDeviceId({ env, execFile: dependencies.execFile }), name: config.deviceName ?? os.hostname(), now: clock() });
      writeSummary(summaryPath(env), buildSummary(db, { now: clock(), config }));
      print(summaryPath(env)); return 0;
    }
    const table = loadPrices({ overrides: config.prices });
    ensureDataDir(env); db = openDb(dbPath(env)); seedPrices(db, table);
    const device = ensureLocalDevice(db, { id: getMeta(db, 'device_id') ?? resolveDeviceId({ env, execFile: dependencies.execFile }), name: config.deviceName ?? os.hostname(), now: clock() });
    if (options.command === 'device') {
      if (options.name !== undefined && (!options.name.trim() || options.name.length > 256)) throw new Error('Invalid device name');
      if (!options.setup && ['role', 'hub', 'token-file', 'port'].some(k => options[k] !== undefined)) throw new Error('Use device setup to change sync settings');
      if (options.setup) {
        if (!options.name || !['hub', 'spoke'].includes(options.role)) throw new Error('device setup requires --name and --role hub|spoke');
        const port = options.port === undefined ? 47821 : Number(options.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
        let hub;
        if (options.role === 'spoke') {
          hub = parseHubUrl(options.hub ?? config.sync?.hub);
        }
        config.sync = { role: options.role, ...(hub ? { hub: hub.origin } : { port }) };
        const tokenFile = path.join(dataDir(env), 'sync-token');
        if (options['token-file']) {
          const token = fs.readFileSync(path.resolve(options['token-file']), 'utf8').trim();
          if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Token file must contain a 32-byte base64url token');
          fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
        } else if (options.role === 'hub' && !fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
        else if (options.role === 'spoke' && !fs.existsSync(tokenFile)) throw new Error('Spoke setup requires --token-file');
      }
      if (options.name) {
        config.deviceName = options.name;
        ensureLocalDevice(db, { id: device.id, name: options.name, now: clock() });
      }
      if (options.name || options.setup) writeJsonAtomic(configPath(env), config);
      print(`Device: ${device.id}\nName: ${config.deviceName ?? device.name}\nRole: ${config.sync?.role ?? 'standalone'}`);
      if (options.setup && options.role === 'hub') print('On the laptop: collector device setup --name "Laptop" --role spoke --hub "http://<hub-tailscale-ip>:' + config.sync.port + '" --token-file "<securely-copied-token-file>"');
      return 0;
    }
    if (options.command === 'init') { print(dbPath(env)); return 0; }
    if (options.command === 'reprice') { print(`Repriced ${repriceAll(db, table)} records`); return 0; }
    if (options.full) withTransaction(db, () => {
      for (const row of db.prepare('SELECT id FROM records WHERE device=?').all(device.id)) deleteRecord(db, row.id);
      db.exec('DELETE FROM files'); rebuildAggregates(db);
    });
    globalThis.gc?.();
    rereadCodexForPlanAccounts(db, config); // once per codexPlanAccounts/codexCreditsAccount change: re-read Codex with the new accounts
    const sources = allSources({ home: options.home, env, config, prices: table });
    globalThis.gc?.();
    const stats = scanSources(db, sources, { now: clock, maxLineBytes: 32 * 1024 * 1024, heartbeat: () => lock?.heartbeat?.() });
    remapAliases(db, config); // merge ids that name the same account on another machine (own records only)
    purgeRemovedTools(db); // once: drop records of tools no longer tracked (synced as deletions)
    const run = { ...stats, ms: performance.now() - started, maxRssMb: process.resourceUsage().maxRSS / 1024,
      generatedAtMs: clock(), full: options.full };
    const storeRun = db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('last_run',?)");
    storeRun.run(JSON.stringify(run));
    const summary = buildSummary(db, { now: run.generatedAtMs, config });
    // Include summary queries in the reported peak and duration as well as the
    // scan. In particular, counting unknown models must not hide a memory peak.
    run.ms = performance.now() - started;
    run.maxRssMb = process.resourceUsage().maxRSS / 1024;
    summary.lastRun.ms = run.ms;
    summary.lastRun.maxRssMb = run.maxRssMb;
    storeRun.run(JSON.stringify(run));
    writeSummary(summaryPath(env), summary);
    run.ms = performance.now() - started;
    run.maxRssMb = process.resourceUsage().maxRSS / 1024;
    summary.lastRun.ms = run.ms;
    summary.lastRun.maxRssMb = run.maxRssMb;
    storeRun.run(JSON.stringify(run));
    writeSummary(summaryPath(env), summary);
    if (config.sync?.role === 'spoke') {
      const finishSpoke = () => {
        // Include the first history push in collect's persisted resource figures.
        const finalDb = openDb(dbPath(env));
        try {
          run.ms = performance.now() - started;
          run.maxRssMb = process.resourceUsage().maxRSS / 1024;
          finalDb.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('last_run',?)").run(JSON.stringify(run));
          writeSummary(summaryPath(env), buildSummary(finalDb, { now: clock(), config: loadConfig({ env }) }));
        } finally { finalDb.close(); }
        appendLog(logPath(env), run); print(JSON.stringify(run));
        return 0;
      };
      return runSync({ ...dependencies, env, home: options.home, now }).then(finishSpoke, finishSpoke).catch(() => 0);
    }
    appendLog(logPath(env), run); print(JSON.stringify(run));
    return 0;
  } catch (error) {
    stderr.write(`${error.message}\n`);
    if (lock && options?.command === 'collect') {
      const run = { ms: performance.now() - started, maxRssMb: process.resourceUsage().maxRSS / 1024,
        generatedAtMs: clock(), fatal: error.message, errors: [] };
      try {
        if (db) {
          db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('last_run',?)").run(JSON.stringify(run));
          writeSummary(summaryPath(env), buildSummary(db, { now: run.generatedAtMs, config: loadConfig({ env }) }));
        }
        appendLog(logPath(env), run);
      } catch { /* Preserve the original fatal error if reporting also fails. */ }
    }
    return 1;
  } finally { try { db?.close(); } finally { if (lock) releaseLock(lock); } }
}

async function runHubCommand({ env, now, stdout, stderr, stdin = process.stdin, execFile, listen, port, signals = process } = {}) {
  let lock, hub, heartbeat;
  const cloud = cloudMode(env);
  try {
    ensureDataDir(env);
    // No lock in cloud mode: the hub is PID 1 in its container, so after a hard kill a leftover lock (on the volume,
    // or in /tmp when the same container is started again) names a "live" PID and would keep the hub down. The
    // platform runs exactly one replica per volume, which is the guarantee the lock gives on a desktop.
    if (!cloud) {
      lock = acquireLock(path.join(dataDir(env), 'hub.lock'));
      if (!lock) { stdout.write('another hub is active\n'); return 0; }
      heartbeat = setInterval(() => { try { lock.heartbeat?.(); } catch { /* Keep shutdown handlers available. */ } }, 30000);
      heartbeat.unref();
    }
    hub = await startHub({ env, now, execFile, listen, port, cloud });
    stdout.write(`${cloud ? 'Cloud hub' : 'Hub'} listening on ${hub.address}:${hub.port}\n`);
    await new Promise(resolve => {
      // The widget stops a desktop hub by closing its stdin. A cloud container has no stdin (it reads as closed at
      // once), so there only SIGTERM/SIGINT from the platform stop it.
      const stop = () => {
        signals.off('SIGINT', stop); signals.off('SIGTERM', stop);
        if (!cloud) { stdin.off('end', stop); stdin.off('close', stop); stdin.pause(); }
        resolve();
      };
      signals.once('SIGINT', stop); signals.once('SIGTERM', stop);
      if (!cloud) {
        stdin.once('end', stop); stdin.once('close', stop); stdin.resume();
        if (stdin.readableEnded || stdin.destroyed) stop();
      }
    });
    return 0;
  } catch (error) { stderr.write(cloud ? `Hub failed: ${error.message}\n` : 'Hub failed\n'); return 1; }
  finally { clearInterval(heartbeat); try { await hub?.close(); } finally { if (lock) releaseLock(lock); } }
}
