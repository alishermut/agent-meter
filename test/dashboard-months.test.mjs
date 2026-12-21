import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, upsertRecord } from '../collector/lib/db.mjs';
import { queryApi, monthWindow } from '../dashboard/api.mjs';
import { monthDelta, monthChartRows, heroFacts, chartStep } from '../dashboard/public/format.js';
import { fixture, now, authenticate } from './dashboard-helpers.mjs';

function monthFixture(t) {
  const f = fixture(t), db = openDb(f.file);
  try {
    for (const row of [
      { id: 'october', ts_ms: Date.parse('2026-10-15T12:00:00+05:00'), session_id: 'prior', model: 'm2', input: 100, output: 2, cache_read: 1 },
      { id: 'september', ts_ms: Date.parse('2026-09-30T23:59:59.999+05:00'), session_id: 'september', input: 200 },
      { id: 'future', ts_ms: Date.parse('2026-11-06T00:00:00+05:00'), session_id: 'future', input: 999 }
    ]) upsertRecord(db, { tool: 'codex', model: 'm1', ...row });
  } finally { db.close(); }
  return f;
}
async function get(app, cookie, route) {
  const response = await fetch(app.baseUrl + route, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200); return response.json();
}

test('months are newest first with exact aggregate tokens, calls, distinct sessions and partial days', async t => {
  const f = monthFixture(t), app = await f.start(), cookie = await authenticate(app);
  const months = await get(app, cookie, '/api/months');
  assert.deepEqual(months, [
    { month: '2026-11', label: 'November 2026', tokens: 174, records: 5, sessions: 4, days: 5, partial: true },
    { month: '2026-10', label: 'October 2026', tokens: 104, records: 2, sessions: 1, days: 31, partial: false },
    { month: '2026-09', label: 'September 2026', tokens: 200, records: 1, sessions: 1, days: 30, partial: false }
  ]);
});

test('all page endpoints accept month, with exact calendar boundaries, capped current month and whole previous month', async t => {
  const f = monthFixture(t), app = await f.start(), cookie = await authenticate(app);
  const summary = await get(app, cookie, '/api/summary?month=2026-10');
  assert.equal(summary.from, '2026-10-01'); assert.equal(summary.to, '2026-11-01');
  assert.equal(summary.tokens, 104); assert.equal(summary.records, 2); assert.equal(summary.sessions, 1);
  assert.equal(summary.previous.from, '2026-09-01'); assert.equal(summary.previous.to, '2026-10-01');
  assert.equal(summary.previous.tokens, 200); assert.equal(summary.firstMonth, false);
  const current = await get(app, cookie, '/api/summary?month=2026-11');
  assert.equal(current.to, '2026-11-06'); assert.equal(current.calendarTo, '2026-12-01');
  assert.equal(current.tokens, 174); assert.equal(current.days, 5); assert.equal(current.calendarDays, 30);
  assert.equal(current.previous.tokens, 104); assert.equal(current.previous.from, '2026-10-01');
  const first = await get(app, cookie, '/api/summary?month=2026-09');
  assert.equal(first.firstMonth, true); assert.equal(first.previous.tokens, 0);
  const daily = await get(app, cookie, '/api/daily?month=2026-10&series=1');
  assert.equal(daily.length, 31); assert.equal(daily[0].day, '2026-10-01'); assert.equal(daily.at(-1).day, '2026-10-31');
  assert.equal(daily.reduce((total, row) => total + row.tokens, 0), 104);
  for (const by of ['account', 'model']) {
    const rows = await get(app, cookie, '/api/breakdown?month=2026-10&by=' + by);
    assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), 104);
  }
  const sessions = await get(app, cookie, '/api/sessions?month=2026-10&sort=tokens&limit=5');
  assert.equal(sessions.total, 1); assert.equal(sessions.sessions[0].tokens, 104);
  assert.equal(sessions.sessions[0].records, 2);
  const partial = await get(app, cookie, '/api/daily?month=2026-11&series=1');
  assert.equal(partial.length, 5); assert.equal(monthChartRows(current, partial).length, 30);
  assert.equal(monthChartRows(current, partial)[5].records, 0);
});

test('invalid, repeated or conflicting month parameters are rejected by every range endpoint', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  for (const route of ['summary', 'daily', 'breakdown', 'sessions']) {
    for (const query of ['month=2026-13', 'month=2026-00', 'month=0000-01', 'month=2026-1', 'month=2026-10-01',
      'month=', 'month=2026-10&month=2026-11', 'month=2026-10&from=2026-10-01', 'month=2026-10&range=30d']) {
      const response = await fetch(app.baseUrl + '/api/' + route + '?' + query, { headers: { Cookie: cookie } });
      assert.equal(response.status, 400, route + '?' + query);
    }
  }
});

test('month list, summary, chart and breakdown queries never scan records, and an empty database has no months', t => {
  const f = monthFixture(t), db = new DatabaseSync(f.file, { readOnly: true });
  try {
    const prepare = db.prepare.bind(db);
    t.mock.method(db, 'prepare', sql => { assert.doesNotMatch(sql, /\b(?:FROM|JOIN)\s+records\b/i); return prepare(sql); });
    for (const [route, query] of [['months', ''], ['summary', 'month=2026-10'], ['daily', 'month=2026-10&series=1'], ['breakdown', 'month=2026-10&by=model']])
      assert.ok(queryApi(db, '/api/' + route, new URLSearchParams(query), { now, config: {} }));
    assert.deepEqual(queryApi(null, '/api/months', new URLSearchParams(), { now, config: {} }), []);
    assert.equal(monthWindow('2024-02', now).days, 29);
    assert.equal(monthWindow('2025-02', now).days, 28);
    assert.equal(monthWindow('2026-12', now).to, '2027-01-01');
  } finally { db.close(); }
});

test('month hero wording, day average, full-month chart padding and scale match the design', () => {
  const summary = { month: '2026-10', label: 'October 2026', tokens: 1320000000, cacheRead: 1000000000, cacheWrite: 0,
    days: 31, calendarDays: 31, previous: { tokens: 1000000000, label: 'September 2026' } };
  assert.equal(monthDelta(summary), '\u2191 32% vs September');
  assert.equal(monthDelta({ ...summary, partial: true }), 'month so far');
  assert.equal(monthDelta({ ...summary, firstMonth: true }), 'first month with data');
  assert.equal(monthDelta({ ...summary, previous: { tokens: 0, label: 'September 2026' } }), '\u2014 vs September');
  const rows = [{ day: '2026-10-18', tokens: 500000000, records: 1, series: { claude: 500000000, claudeOther: 0, codex: 0, other: 0 } }];
  const padded = monthChartRows(summary, rows);
  assert.equal(padded.length, 31); assert.equal(padded[0].day, '2026-10-01'); assert.equal(padded[17], rows[0]);
  const facts = heroFacts(summary, padded, 'month');
  assert.equal(facts[1].value, '42.6M'); assert.equal(facts[1].note, 'average over 31 days');
  assert.equal(facts[2].value, 'Oct 18'); assert.equal(chartStep(459200000, true), 500000000);
});

test('dropdown and page assets are served without currency symbols or native dropdown controls', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  for (const route of ['/', '/dropdown.js', '/app.js', '/format.js', '/app.css']) {
    const response = await fetch(app.baseUrl + route, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const source = await response.text();
    assert.equal(source.includes('$'), false); assert.doesNotMatch(source, /<(?:select|datalist)\b/i);
    if (route === '/') assert.match(source, /id="month-picker"/);
  }
});
