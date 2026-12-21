import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { canonicalRange, rollingWindow } from '../collector/lib/ranges.mjs';
import { queryApi } from '../dashboard/api.mjs';
import { chartStep, chartLabel, chartTitle, deltaChip, heroFacts } from '../dashboard/public/format.js';
import { fixture, now } from './dashboard-helpers.mjs';

test('rolling summaries retain aliases, ignore weekStart and compare adjacent windows', async t => {
  const f = fixture(t), { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    const context = { now, config: { weekStart: 0 } };
    const get = range => queryApi(db, '/api/summary', new URLSearchParams({ range }), context);
    for (const [canonical, aliases] of [['7d', ['week']], ['30d', ['month', 'last30']]]) {
      const summary = get(canonical);
      for (const alias of aliases) assert.deepEqual(get(alias), summary);
      const days = canonical === '7d' ? 7 : 30;
      assert.equal((Date.parse(summary.to) - Date.parse(summary.from)) / 86400000, days);
      assert.equal(summary.previous.to, summary.from);
      assert.equal((Date.parse(summary.previous.to) - Date.parse(summary.previous.from)) / 86400000, days);
      assert.equal(summary.label, days + ' days');
    }
    assert.equal(get('today').elapsedHours, 12);
    assert.equal(get('7d').from, '2026-10-30');
    assert.throws(() => get('constructor'), /Unknown range/);
    assert.equal(canonicalRange('toString'), undefined);
  } finally { db.close(); }
});

test('rolling windows use local dates on Mondays, month starts and daylight saving changes', () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = 'Etc/GMT-5';
    assert.deepEqual(rollingWindow('7d', Date.parse('2026-11-02T07:00:00Z')),
      { from: '2026-10-27', to: '2026-11-03', length: 7, label: '7 days' });
    assert.equal(rollingWindow('30d', Date.parse('2026-10-31T19:00:00Z')).from, '2026-10-03');
    process.env.TZ = 'America/New_York';
    const window = rollingWindow('7d', new Date(2026, 2, 9, 12));
    assert.deepEqual(window, { from: '2026-03-03', to: '2026-03-10', length: 7, label: '7 days' });
  } finally { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; }
});

test('hero facts derive exact cache shares, elapsed-hour averages and stable busiest rows', () => {
  const summary = { tokens: 391354986, cacheRead: 388000000, cacheWrite: 634986, elapsedHours: 11 };
  const hours = [
    { day: '2026-11-01', hour: 9, tokens: 126377493 },
    { day: '2026-11-01', hour: 10, tokens: 138600000 },
    { day: '2026-11-01', hour: 11, tokens: 126377493 }
  ];
  assert.deepEqual(heroFacts(summary, hours, 'today'), [
    { label: 'Cache hit rate', value: '99.8%', note: 'of input read from cache', title: '388,000,000 of 388,634,986 input tokens read from cache' },
    { label: 'Per hour', value: '35.6M', note: 'average, 11 h' },
    { label: 'Busiest hour', value: '10:00', note: '139M tokens' }
  ]);
  const days = [{ day: '2026-10-29', tokens: 2390000000 }, { day: '2026-10-30', tokens: 2390000000 }];
  assert.equal(heroFacts({ ...summary, tokens: 10164230759 }, days, '7d')[1].value, '1.45B');
  assert.equal(heroFacts(summary, days, '7d')[2].value, 'Thu');
  assert.equal(heroFacts(summary, days, '30d')[2].value, 'Oct 29');
  const empty = heroFacts({ tokens: 0, cacheRead: 0, cacheWrite: 0, elapsedHours: 0 }, [], 'today');
  assert.equal(empty[1].value, '0'); assert.equal(empty[2].value, '\u2014');
});

test('polished chart scales, date labels, titles and delta chips follow the approved ranges', () => {
  assert.equal(chartStep(3576000000), 1200000000);
  assert.equal(chartStep(180700000), 100000000);
  assert.equal(chartStep(2390000000), 1000000000);
  assert.ok(chartStep(1000000000000) * 3 >= 1000000000000);
  assert.equal(chartLabel({ day: '2026-10-26' }, '7d'), 'Mon 26');
  assert.equal(chartLabel({ day: '2026-10-26', hour: 3 }, 'today'), '03:00');
  assert.equal(chartLabel({ day: '2026-10-26' }, '30d'), 'Oct 26');
  assert.deepEqual(['today', '7d', '30d'].map(chartTitle),
    ['Tokens per hour, today', 'Tokens per day, last 7 days', 'Tokens per day, last 30 days']);
  assert.equal(deltaChip(122, 100, '30d'), '\u2191 22% vs previous 30 days');
  assert.equal(deltaChip(47, 100, 'today'), '\u2193 53% vs yesterday so far');
  assert.equal(deltaChip(100, 0, '7d'), '\u2014');
});

test('both polished palettes keep normal text, muted labels and links above 4.5 to 1', () => {
  const css = fs.readFileSync(new URL('../dashboard/public/app.css', import.meta.url), 'utf8');
  const light = css.split('* {')[0], dark = css.split('@media(prefers-color-scheme:dark)')[1];
  const value = (block, key) => new RegExp('--' + key + ':(#[0-9A-F]{6})').exec(block)[1];
  const luminance = hex => {
    const channels = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
      .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
  };
  for (const palette of [light, dark]) for (const foreground of ['text', 'secondary', 'link'])
    for (const background of ['page', 'card', 'chip', 'control', 'pill']) {
      const a = luminance(value(palette, foreground)), b = luminance(value(palette, background));
      assert.ok((Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5, foreground + ' on ' + background);
    }
});
