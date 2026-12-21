// Manual only. --synthetic isolates usage data and collector logs in a temporary
// workspace directory; without it this uses the chosen data directory.
// node --disable-warning=ExperimentalWarning scripts/bench-dashboard.mjs --synthetic --seconds 60
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { dataDir } from '../collector/lib/paths.mjs';
import { localDay } from '../collector/lib/db.mjs';
import { createDashboardFixture } from './dashboard-fixture.mjs';
import { DASHBOARD_NODE_FLAGS } from '../dashboard/launch.mjs';
import { summaryWindow } from '../dashboard/api.mjs';

if (process.env.NODE_TEST_CONTEXT) throw new Error('The dashboard benchmark is manual-only; it is never run by tests');
const synthetic = process.argv.includes('--synthetic');
const legacy = process.argv.includes('--legacy');
const args = process.argv.slice(2).filter(arg => !['--synthetic', '--legacy'].includes(arg));
if (args.length && (args.length !== 2 || args[0] !== '--seconds' || !/^\d+$/.test(args[1]))) throw new Error('Usage: bench-dashboard.mjs [--synthetic] [--legacy] [--seconds 60]');
const seconds = args.length ? Number(args[1]) : 60;
if (seconds < 1 || seconds > 3600) throw new Error('Invalid duration');
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = synthetic ? fs.mkdtempSync(path.join(root, '.dashboard-bench-')) : null;
const fixture = temporary ? createDashboardFixture(temporary) : null;
const directory = fixture?.data ?? path.resolve(dataDir());
const metricsFile = path.join(temporary ?? directory, 'dashboard-bench-metrics.json');
if (!fs.existsSync(path.join(directory, 'usage.db'))) throw new Error('Initialize or collect the chosen data directory first');
const child = spawn(process.execPath, [...DASHBOARD_NODE_FLAGS, path.join(root, 'dashboard', 'server.mjs')], {
  cwd: root, env: { ...process.env, ...(fixture ? {
    AIUM_DATA_DIR: fixture.data, AIUM_HOME: fixture.home, HOME: fixture.home, USERPROFILE: fixture.home,
    CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: ''
  } : {}), AIUM_IDLE_MS: '2500', AIUM_METRICS_FILE: metricsFile },
  stdio: 'ignore', windowsHide: true
});
let peakRssMb = 0, peakMemory, initialMemory, requests = 0, done = false, failure;
const closed = new Promise(resolve => {
  child.once('error', error => { failure = error; done = true; resolve(null); });
  child.once('close', code => { done = true; resolve(code); });
});
let app, measuredSeconds = 0;
try {
  const start = performance.now();
  while (performance.now() - start < 10000) {
    if (failure) throw failure;
    if (done) throw new Error('Dashboard exited or reused an existing server; benchmark needs its own server');
    try {
      const state = JSON.parse(fs.readFileSync(path.join(directory, 'dashboard.json'), 'utf8'));
      if (state.pid === child.pid) { app = state; break; }
    } catch { /* Short atomic-publication window. */ }
    await pause(25);
  }
  if (!app) throw new Error('Dashboard did not publish its state');
  const base = `http://127.0.0.1:${app.port}`;
  const login = await fetch(`${base}/?t=${app.token}`, { redirect: 'manual' });
  if (login.status !== 302) throw new Error('Dashboard authentication failed');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const query = new URLSearchParams({ from: '2000-01-01', to: localDay(tomorrow.getTime()) });
  const routes = ['/health', '/api/status', '/api/summary?range=today', '/api/summary?range=week',
    '/api/summary?range=month', '/api/summary?range=last30', '/api/summary?range=7d', '/api/summary?range=30d', '/api/summary?range=custom&' + query,
    '/api/daily?' + query, ...['tool', 'account', 'model'].map(by => '/api/breakdown?' + query + '&by=' + by),
    '/api/sessions?' + query, '/api/filters'];
  for (const range of ['today', '7d', '30d']) {
    const { from, to } = summaryWindow(new URLSearchParams({ range }), Date.now(), {});
    const window = new URLSearchParams({ from, to });
    routes.push('/api/daily?' + window, '/api/breakdown?' + window + '&by=account',
      '/api/breakdown?' + window + '&by=model', '/api/sessions?' + window + '&sort=tokens&limit=5');
    if (!legacy) routes.push('/api/daily?' + window + '&series=1');
  }
  if (!legacy) routes.push('/api/hourly?day=' + localDay(Date.now()));
  routes.push('/api/months');
  const monthList = await fetch(base + '/api/months', { headers: { Cookie: cookie } });
  if (!monthList.ok) throw new Error('Benchmark month list failed');
  for (const { month } of await monthList.json()) {
    const window = new URLSearchParams({ month });
    routes.push('/api/summary?' + window, '/api/daily?' + window + '&series=1',
      '/api/breakdown?' + window + '&by=account', '/api/breakdown?' + window + '&by=model',
      '/api/sessions?' + window + '&sort=tokens&limit=5');
  }
  const at = performance.now();
  let refreshed = false;
  while (performance.now() - at < seconds * 1000) {
    for (const route of routes) {
      const response = await fetch(base + route, { headers: { Cookie: cookie } });
      if (!response.ok) throw new Error(`Benchmark endpoint failed (${response.status})`);
      await response.json(); requests++;
      if (performance.now() - at >= seconds * 1000) break;
    }
    if (!refreshed && performance.now() - at > seconds * 500) {
      const response = await fetch(base + '/api/refresh', { method: 'POST', headers: { Cookie: cookie, Origin: base } });
      if (response.status !== 202) throw new Error('Benchmark refresh failed');
      await response.json(); refreshed = true; requests++;
    }
    await pause(25);
  }
  measuredSeconds = +((performance.now() - at) / 1000).toFixed(3);
} finally {
  // Let our server perform its normal idle shutdown, including its collector.
  const watchdog = setTimeout(() => { if (!done) child.kill('SIGTERM'); }, 10000);
  watchdog.unref(); await closed; clearTimeout(watchdog);
  try {
    const metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
    peakRssMb = Math.max(peakRssMb, metrics.maxRssMb); peakMemory = metrics.peakMemory; initialMemory = metrics.initialMemory;
  }
  finally { fs.rmSync(metricsFile, { force: true }); }
  const stateFile = path.join(directory, 'dashboard.json');
  try { const current = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (current.pid === child.pid && current.token === app?.token) fs.unlinkSync(stateFile); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (temporary) {
    if (path.dirname(temporary) !== path.resolve(root)) throw new Error('Unsafe benchmark cleanup');
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
if (!peakRssMb) throw new Error('No dashboard RSS samples were received');
console.log(JSON.stringify({ synthetic, legacy, records: synthetic ? 600000 : undefined, days: synthetic ? 200 : undefined,
  sessions: synthetic ? 1000 : undefined, seconds: measuredSeconds, requests,
  peakMemory, initialMemory,
  peakRssMb: +peakRssMb.toFixed(1), targetRssMb: 60, withinBudget: peakRssMb < 60 }));
