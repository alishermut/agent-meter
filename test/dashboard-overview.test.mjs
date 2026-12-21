import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, upsertRecord } from '../collector/lib/db.mjs';
import { createReader, queryApi } from '../dashboard/api.mjs';
import { DASHBOARD_NODE_FLAGS } from '../dashboard/launch.mjs';
import { fixture, authenticate, waitFor, now, from, to } from './dashboard-helpers.mjs';

async function json(app, cookie, route) {
  const response = await fetch(app.baseUrl + route, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200); return response.json();
}

test('Overview assets serve as modules without money or native dropdowns', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  for (const [asset, mime] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/format.js', 'text/javascript'], ['/app.css', 'text/css']]) {
    const response = await fetch(app.baseUrl + asset, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200); assert.ok(response.headers.get('content-type').startsWith(mime));
    const body = await response.text();
    assert.equal(body.includes('$'), false);
    assert.doesNotMatch(body, /<(?:select|datalist)\b|createElement\(['"](?:select|datalist)['"]\)/i);
    if (asset === '/') {
      for (const text of ['AI usage', 'Tokens per day', 'Tools', 'Models', 'Biggest sessions', 'Cache hit rate', 'Model calls']) assert.ok(body.includes(text));
      assert.equal((body.match(/data-range=/g) ?? []).length, 3);
    }
    if (asset === '/app.js') assert.match(body, /from '\.\/format\.js'/);
  }
});

test('widget and benchmark launch the dashboard with the same memory budget', () => {
  const widget = fs.readFileSync(new URL('../widget/Runner.cs', import.meta.url), 'utf8');
  const declaration = /string dashboardFlags = ([\s\S]*?);/.exec(widget)[1];
  const flags = [...declaration.matchAll(/"([^"]*)"/g)].map(match => match[1]).join('').trim().split(/\s+/);
  assert.deepEqual(flags, DASHBOARD_NODE_FLAGS);
  assert.equal(Object.isFrozen(DASHBOARD_NODE_FLAGS), true);
  const benchmark = fs.readFileSync(new URL('../scripts/bench-dashboard.mjs', import.meta.url), 'utf8');
  assert.match(benchmark, /\.\.\.DASHBOARD_NODE_FLAGS/);
});

test('hourly API returns exactly 24 local hours, token components and stable series', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  const hours = await json(app, cookie, '/api/hourly?day=2026-11-01');
  assert.equal(hours.length, 24); assert.deepEqual(hours.map(row => row.hour), Array.from({ length: 24 }, (_, i) => i));
  assert.equal(hours[23].tokens, 24); assert.equal(hours[23].records, 1);
  assert.deepEqual(hours[23].series, { claude: 24, claudeOther: 0, codex: 0, other: 0 });
  assert.equal(hours.slice(0, 23).reduce((sum, row) => sum + row.tokens, 0), 0);
  const next = await json(app, cookie, '/api/hourly?day=2026-11-02');
  assert.equal(next[0].tokens, 32); assert.equal(next[12].series.other, 6);
  assert.equal(next.reduce((sum, row) => sum + row.tokens, 0), 38);
  for (const query of ['', '?day=2026-02-30', '?day=2026-11-01&day=2026-11-02', '?day=2026-11-01&tool=pi'])
    assert.equal((await fetch(app.baseUrl + '/api/hourly' + query, { headers: { Cookie: cookie } })).status, 400);
});

test('daily series use aggregate rows, include legacy tools and zero-fill absent series', async t => {
  const f = fixture(t), db = openDb(f.file);
  try {
    upsertRecord(db, { id: 'legacy', tool: 'cursor', model: 'legacy', session_id: 'legacy', ts_ms: now, input: 11 });
    const prepare = db.prepare.bind(db);
    t.mock.method(db, 'prepare', sql => { assert.doesNotMatch(sql, /\b(?:FROM|JOIN)\s+records\b/i); return prepare(sql); });
    const days = queryApi(db, '/api/daily', new URLSearchParams({ from, to, series: '1' }), { now, config: {} });
    assert.deepEqual(days[0].series, { claude: 24, claudeOther: 0, codex: 0, other: 0 });
    assert.equal(days[3].series.claudeOther, 64); assert.equal(days[4].series.other, 11);
    for (const day of days) assert.equal(Object.values(day.series).reduce((a, b) => a + b, 0), day.tokens);
  } finally { db.close(); }
});

test('summary includes calls and compares exact preceding rolling windows', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  for (const [range, previousFrom, previousTo] of [['today', '2026-11-04', '2026-11-05'],
    ['week', '2026-10-23', '2026-10-30'], ['month', '2026-09-07', '2026-10-07'], ['last30', '2026-09-07', '2026-10-07']]) {
    const summary = await json(app, cookie, '/api/summary?range=' + range);
    assert.equal(summary.previous.from, previousFrom); assert.equal(summary.previous.to, previousTo);
    assert.equal(typeof summary.records, 'number'); assert.equal(typeof summary.previous.records, 'number');
  }
  const month = await json(app, cookie, '/api/summary?range=month');
  assert.equal(month.records, 6); assert.equal(month.previous.records, 0);
  const empty = await json(app, cookie, '/api/summary?range=custom&from=2025-01-01&to=2025-02-01');
  assert.equal(empty.records, 0); assert.equal(empty.previous.tokens, 0);
});

test('token-sorted sessions are bounded, named, deterministic and reflect collector writes', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  await waitFor(() => !app.state.collecting);
  const route = '/api/sessions?from=' + from + '&to=' + to + '&sort=tokens&limit=2';
  const first = await json(app, cookie, route);
  assert.deepEqual(first.sessions.map(row => row.tokens), [64, 56]);
  assert.equal(first.sessions[1].name, 'Main fixture'); assert.equal(first.total, 4);
  const db = openDb(f.file);
  try { upsertRecord(db, { id: 'large', tool: 'pi', model: 'm1', session_id: 'large', ts_ms: now, input: 12345 }); }
  finally { db.close(); }
  const next = await json(app, cookie, route);
  assert.equal(next.sessions[0].tokens, 12345); assert.equal(next.sessions.length, 2); assert.equal(next.total, 5);
  assert.equal((await fetch(app.baseUrl + route + '&limit=501', { headers: { Cookie: cookie } })).status, 400);
});

test('reader reuses connection and statements while releasing snapshots and supporting a first-run database', t => {
  const f = fixture(t), file = path.join(f.dir, 'first-run.db'), reader = createReader(file);
  try {
    assert.equal(reader.read(db => db), null);
    const writer = openDb(file); writer.close();
    let connection, prepares = 0;
    reader.read(db => {
      connection = db;
      const prepare = db.prepare.bind(db);
      t.mock.method(db, 'prepare', sql => { prepares++; return prepare(sql); });
    });
    const query = db => queryApi(db, '/api/status', new URLSearchParams(), { now, config: {} });
    reader.read(query); const before = prepares;
    reader.read(db => { assert.equal(db, connection); query(db); });
    assert.equal(prepares, before); assert.equal(connection.isTransaction, false);
  } finally { reader.close(); }
  fs.unlinkSync(file);
});

test('streamed daily JSON matches the API and remains usable after its read snapshot closes', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app), reader = createReader(f.file);
  const params = new URLSearchParams({ from, to, series: '1' });
  let rows, connection;
  try {
    rows = reader.read(db => {
      connection = db;
      return queryApi(db, '/api/daily', params, { now, config: {}, stream: true });
    });
    assert.equal(connection.isTransaction, false);
  } finally { reader.close(); }
  const expected = Array.from(rows);
  assert.equal(expected.length, 5);
  assert.deepEqual(await json(app, cookie, '/api/daily?' + params), expected);
  const large = await json(app, cookie, '/api/daily?from=2020-01-01&to=2030-01-01&series=1');
  assert.equal(large.length, 3653);
  assert.equal(large.reduce((sum, row) => sum + row.records, 0), 6);
});
