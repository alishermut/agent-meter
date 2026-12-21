import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { totals, byTool, openDb, upsertRecord } from '../collector/lib/db.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { queryApi } from '../dashboard/api.mjs';
import { fixture, now, from, to, authenticate, waitFor, serverChild } from './dashboard-helpers.mjs';

const metrics = ['costUsd', 'tokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'thinking', 'records', 'sessions'];
async function json(app, cookie, route) {
  const response = await fetch(app.baseUrl + route, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200, 'API response succeeds');
  return response.json();
}
function raw(app, cookie, target, host) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port: app.port, path: target,
      headers: { Cookie: cookie, Host: host ?? `127.0.0.1:${app.port}` } }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, text }));
    }); request.on('error', reject);
  });
}

test('dashboard binds loopback, publishes state, authenticates cookies, guards Host and serves safe static files', async t => {
  const f = fixture(t), app = await f.start();
  assert.equal(app.server.address().address, '127.0.0.1');
  const stored = JSON.parse(fs.readFileSync(path.join(f.data, 'dashboard.json'), 'utf8'));
  assert.equal(stored.pid, process.pid); assert.equal(stored.port, app.port);
  assert.ok(/^[a-f0-9]{64}$/.test(stored.token));
  const health = await fetch(app.baseUrl + '/health'); assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(app.baseUrl + '/')).status, 403);
  assert.equal((await fetch(app.baseUrl + '/?t=wrong', { redirect: 'manual' })).status, 403);
  const login = await fetch(app.url, { redirect: 'manual' });
  assert.equal(login.status, 302); assert.equal(login.headers.get('location'), '/');
  const setCookie = login.headers.get('set-cookie');
  assert.ok(setCookie.includes('HttpOnly')); assert.ok(setCookie.includes('SameSite=Strict'));
  const cookie = setCookie.split(';')[0];
  for (const [file, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/app.css', 'text/css']]) {
    const response = await fetch(app.baseUrl + file, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200); assert.ok(response.headers.get('content-type').startsWith(type));
    assert.equal(response.headers.get('cache-control'), 'no-store'); await response.text();
  }
  assert.equal((await raw(app, cookie, '/health', `evil.example:${app.port}`)).status, 403);
  assert.equal((await raw(app, cookie, '/api/filters', `localhost:${app.port}`)).status, 200);
  for (const target of ['/../README.md', '/%2e%2e/README.md', '/%2e%2e%5cREADME.md', '/%00', '/\\README.md'])
    assert.equal((await raw(app, cookie, target)).status, 403);
  assert.equal((await raw(app, cookie, '/%zz')).status, 400);
  assert.equal((await raw(app, '', '/%zz')).status, 403);
  assert.equal((await raw(app, cookie, '/%zz', `evil.example:${app.port}`)).status, 403);
  assert.equal((await fetch(app.baseUrl + '/missing', { headers: { Cookie: cookie } })).status, 404);
});

test('summary, status and filters equal fixture aggregates; custom previous and rolling windows are exact', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  await waitFor(() => !app.state.collecting);
  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    const status = await json(app, cookie, '/api/status');
    assert.equal(status.records, 6); assert.equal(status.collecting, false); assert.equal(status.dataDir, f.data);
    assert.equal(status.dbBytes, fs.statSync(f.file).size); assert.ok(status.generatedAt);
    assert.deepEqual(status.unknownModels, buildSummary(db, { now, config: f.config }).unknownModels);
    const summary = await json(app, cookie, `/api/summary?range=custom&from=${from}&to=${to}`);
    for (const key of ['costUsd', 'tokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'sessions']) {
      assert.equal(summary[key], totals(db, from, to)[key]);
      assert.equal(summary.previous[key], totals(db, '2026-10-27', from)[key]);
    }
    assert.equal(summary.tools.find(row => row.account === 'claude-code').name, 'Main fixture');
    assert.equal(summary.sessions, 4, 'sessions shared across dates are counted once, and tools/accounts are distinct');
    for (const [range, start, end] of [['today', '2026-11-05', '2026-11-06'], ['week', '2026-10-30', '2026-11-06'],
      ['month', '2026-10-07', '2026-11-06'], ['last30', '2026-10-07', '2026-11-06']]) {
      const value = await json(app, cookie, '/api/summary?range=' + range);
      assert.equal(value.from, start); assert.equal(value.to, end); assert.equal(value.tokens, totals(db, start, end).tokens);
    }
    fs.writeFileSync(path.join(f.data, 'config.json'), JSON.stringify({ ...f.config, weekStart: 0 }));
    assert.equal((await json(app, cookie, '/api/summary?range=week')).from, '2026-10-30');
    const filters = await json(app, cookie, '/api/filters');
    assert.deepEqual(filters.tools, ['claude', 'codex', 'pi']); assert.deepEqual(filters.models, ['auto', 'm1', 'm2']);
    assert.equal(filters.accounts.find(row => row.account === 'claude-code').name, 'Main fixture');
    const accounts = await json(app, cookie, `/api/breakdown?from=${from}&to=${to}&by=account`);
    const expected = byTool(db, from, to);
    assert.equal(accounts.length, expected.length);
    for (let i = 0; i < accounts.length; i++) for (const key of metrics) assert.equal(accounts[i][key], expected[i][key]);
  } finally { db.close(); }
});

test('daily API zero-fills local days and counts model-specific sessions without borrowing other models', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  const days = await json(app, cookie, `/api/daily?from=${from}&to=${to}`);
  assert.equal(days.length, 5); assert.equal(days[0].records, 1); assert.equal(days[1].records, 2);
  assert.equal(days[4].records, 0); assert.equal(days[4].tokens, 0); assert.equal(days[4].sessions, 0);
  const selected = await json(app, cookie, `/api/daily?from=${from}&to=${to}&tool=claude&account=claude-code&model=m1`);
  assert.equal(selected[0].sessions, 1); assert.equal(selected[0].tokens, 24);
  assert.equal(selected[1].sessions, 0); assert.equal(selected[1].tokens, 0);
  const models = await json(app, cookie, `/api/breakdown?from=${from}&to=${to}&by=model`);
  assert.equal(models.find(row => row.model === 'm1').sessions, 3);
  const tools = await json(app, cookie, `/api/breakdown?from=${from}&to=${to}&by=tool`);
  assert.equal(tools.find(row => row.tool === 'claude').costUsd, 7);
  assert.equal(tools.find(row => row.tool === 'claude').sessions, 2);
});

test('session details group identities across models and days, paginate and observe WAL writes', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  await waitFor(() => !app.state.collecting);
  const route = `/api/sessions?from=${from}&to=${to}`;
  const result = await json(app, cookie, route);
  assert.equal(result.total, 4);
  const main = result.sessions.find(row => row.account === 'claude-code');
  assert.deepEqual(main.models, ['m1', 'm2']); assert.equal(main.records, 2); assert.equal(main.tokens, 56);
  assert.equal(main.costUsd, 3); assert.equal(main.firstTsMs, f.records[0].ts_ms); assert.equal(main.lastTsMs, f.records[1].ts_ms);
  const page = await json(app, cookie, route + '&limit=1&offset=1');
  assert.equal(page.sessions.length, 1); assert.equal(page.sessions[0].sessionId, result.sessions[1].sessionId);
  const only = await json(app, cookie, route + '&tool=claude&account=claude-code'); assert.equal(only.total, 1);
  const db = openDb(f.file);
  try { upsertRecord(db, { id: 'wal', ts_ms: now, tool: 'codex', model: 'm1', session_id: 'wal', input: 99 }); }
  finally { db.close(); }
  const updated = await json(app, cookie, route);
  assert.equal(updated.total, 5); assert.equal(updated.sessions[0].sessionId, 'wal');
});

test('invalid API parameters and unsafe refresh origins are rejected; refresh runs against AIUM_HOME', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  for (const route of ['/api/summary?range=bad', '/api/summary?range=custom&from=2026-02-30&to=2026-03-01',
    '/api/daily', '/api/daily?from=2026-11-02&to=2026-11-01', '/api/summary?range=today&from=2026-11-01',
    `/api/breakdown?from=${from}&to=${to}&by=invalid`, `/api/sessions?from=${from}&to=${to}&limit=0`,
    `/api/sessions?from=${from}&to=${to}&offset=-1`, `/api/daily?from=${from}&to=${to}&tool=`, '/api/filters?unknown=x']) {
    const response = await fetch(app.baseUrl + route, { headers: { Cookie: cookie } });
    assert.equal(response.status, 400); assert.equal(typeof (await response.json()).error, 'string');
  }
  for (const origin of [null, 'http://evil.example', 'null']) {
    const response = await fetch(app.baseUrl + '/api/refresh', { method: 'POST', headers: { Cookie: cookie, ...(origin ? { Origin: origin } : {}) } });
    assert.equal(response.status, 403);
  }
  await waitFor(() => !app.state.collecting);
  const folder = path.join(f.home, '.codex', 'sessions'); fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'refresh.jsonl'), [
    { type: 'turn_context', payload: { model: 'fixture-model' } },
    { type: 'event_msg', timestamp: now, payload: { type: 'token_count', last_token_usage: { input_tokens: 7, output_tokens: 2 } } }
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const refreshed = await fetch(app.baseUrl + '/api/refresh', { method: 'POST', headers: { Cookie: cookie, Origin: app.baseUrl } });
  assert.equal(refreshed.status, 202); assert.equal((await refreshed.json()).collecting, true);
  assert.ok(app.state.childPid > 0);
  await waitFor(async () => !(await json(app, cookie, '/api/status')).collecting);
  const db = new DatabaseSync(f.file, { readOnly: true });
  try { assert.equal(db.prepare("SELECT input FROM records WHERE model='fixture-model'").get().input, 7); }
  finally { db.close(); }
});

test('a second dashboard process reuses a live server and exits without replacing its state', async t => {
  const f = fixture(t), app = await f.start();
  const before = fs.readFileSync(path.join(f.data, 'dashboard.json'));
  const next = serverChild(t, f);
  assert.equal(await next.closed, 0);
  assert.deepEqual(fs.readFileSync(path.join(f.data, 'dashboard.json')), before);
  assert.ok(fs.readFileSync(next.outFile, 'utf8').startsWith(app.baseUrl + '/?t='), 'second start prints the existing launch URL');
});

test('idle shutdown ignores repeated health checks and removes only its own dashboard state', async t => {
  const f = fixture(t); f.env.AIUM_IDLE_MS = '1500';
  const running = serverChild(t, f), file = path.join(f.data, 'dashboard.json');
  const state = await waitFor(() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } });
  let finished = false;
  const health = (async () => { while (!finished) { try { await fetch(`http://127.0.0.1:${state.port}/health`); } catch { } await pause(100); } })();
  try { assert.equal(await Promise.race([running.closed, pause(5000).then(() => { throw new Error('Idle shutdown did not exit'); })]), 0); }
  finally { finished = true; await health; }
  assert.equal(fs.existsSync(file), false);
});

test('non-session endpoints use aggregates even for large ranges, and shutdown preserves foreign state', async t => {
  const f = fixture(t), db = new DatabaseSync(f.file, { readOnly: true });
  try {
    const prepare = db.prepare.bind(db);
    t.mock.method(db, 'prepare', sql => {
      assert.equal(/\b(?:FROM|JOIN)\s+records\b/i.test(sql), false, 'aggregate endpoint must not query record rows');
      return prepare(sql);
    });
    const context = { now, config: f.config, collecting: false, dataDir: f.data, dbBytes: 0 };
    for (const [route, query] of [['status', ''], ['summary', 'range=month'], ['filters', ''],
      ['daily', 'from=2020-01-01&to=2030-01-01&model=m1'],
      ...['tool', 'account', 'model'].map(by => ['breakdown', `from=${from}&to=${to}&by=${by}`])])
      assert.ok(queryApi(db, '/api/' + route, new URLSearchParams(query), context));
  } finally { db.close(); }
  const app = await f.start(), file = path.join(f.data, 'dashboard.json');
  const foreign = { port: app.port, pid: 2147483000, token: 'f'.repeat(64), startedAt: new Date(now).toISOString() };
  fs.writeFileSync(file, JSON.stringify(foreign));
  await app.close();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, foreign.pid);
});
