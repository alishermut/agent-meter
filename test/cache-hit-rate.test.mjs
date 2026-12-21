import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheHitRate, heroFacts } from '../dashboard/public/format.js';
import { pageHarness } from './dashboard-dom-helpers.mjs';

test('cache hit rate includes fresh input and cache writes, excludes output, and rounds to one decimal', () => {
  const summary = { input: 10, cacheRead: 80, cacheWrite: 10, output: 900, tokens: 1000 };
  assert.deepEqual(cacheHitRate(summary), {
    label: 'Cache hit rate', value: '80.0%', note: 'of input read from cache',
    title: '80 of 100 input tokens read from cache'
  });
  assert.equal(cacheHitRate({ ...summary, output: 0, tokens: 100 }).value, '80.0%');
  assert.equal(cacheHitRate({ input: 1, cacheRead: 2, cacheWrite: 0 }).value, '66.7%');
  assert.equal(cacheHitRate({ input: 2, cacheRead: 1, cacheWrite: 0 }).value, '33.3%');
  assert.equal(cacheHitRate({ input: 0, cacheRead: 42342989886, cacheWrite: 802739892 }).value, '98.1%');
  assert.equal(cacheHitRate({ input: 0, cacheRead: 42342989886, cacheWrite: 802739892 }).title,
    '42,342,989,886 of 43,145,729,778 input tokens read from cache');
});

test('cache hit rate uses a dash for zero input even with output, and zero percent for uncached input', () => {
  for (const output of [0, 1234]) {
    assert.deepEqual(cacheHitRate({ input: 0, cacheRead: 0, cacheWrite: 0, output }), {
      label: 'Cache hit rate', value: '\u2014', note: 'of input read from cache',
      title: '0 of 0 input tokens read from cache'
    });
  }
  assert.equal(cacheHitRate({ input: 20, cacheRead: 0, cacheWrite: 10 }).value, '0.0%');
});

test('all hero ranges and the rendered page show cache hit rate with the exact-count title on its value', async () => {
  const summary = { input: 10, cacheRead: 80, cacheWrite: 10, output: 900, tokens: 1000,
    elapsedHours: 12, tools: [], previous: { tokens: 1, label: 'September 2026' }, sessions: 1, records: 1 };
  for (const range of ['today', '7d', '30d', 'month']) {
    assert.deepEqual(heroFacts(summary, [], range)[0], cacheHitRate(summary));
  }
  for (const hash of ['#range=today', '#range=7d', '#range=30d', '#month=2026-10']) {
    let empty = false;
    const page = pageHarness({ hash, fetch: async url => {
      const route = new URL(url, 'http://127.0.0.1').pathname;
      if (route === '/api/summary') return { ...summary,
        ...(hash.includes('month=') ? { month: '2026-10', days: 31, calendarDays: 31, label: 'October 2026' } : {}),
        ...(empty ? { input: 0, cacheRead: 0, cacheWrite: 0 } : {}) };
      if (route === '/api/status') return { collecting: false };
      if (route === '/api/sessions') return { sessions: [] };
      return [];
    } });
    await page.settle();
    const fact = () => page.get('facts').children[0];
    assert.deepEqual(fact().children.map(child => child.textContent), ['Cache hit rate', '80.0%', 'of input read from cache']);
    assert.equal(fact().children[1].title, '80 of 100 input tokens read from cache');
    empty = true;
    await page.tick(); await page.settle();
    assert.equal(fact().children[1].textContent, '\u2014');
    assert.equal(fact().children[1].title, '0 of 0 input tokens read from cache');
    assert.equal(fact().children[2].textContent, 'of input read from cache');
  }
});
