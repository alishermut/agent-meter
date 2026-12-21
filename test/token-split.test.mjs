import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTenths, splitPercentages, freshTokens } from '../dashboard/public/format.js';
import { pageHarness } from './dashboard-dom-helpers.mjs';

test('split percentages use tenths, correct the largest remainder and handle empty totals', () => {
  assert.deepEqual(splitTenths(6, 0, 979, 15), [979, 15, 6]);
  assert.deepEqual(splitPercentages(6, 0, 979, 15), ['97.9%', '1.5%', '0.6%']);
  assert.deepEqual(splitTenths(1, 0, 1, 1), [334, 333, 333]);
  assert.deepEqual(splitTenths(1, 0, 1, 4), [167, 666, 167]);
  assert.deepEqual(splitPercentages(0, 0, 0, 0), ['0.0%', '0.0%', '0.0%']);
  assert.deepEqual(splitTenths(NaN, Infinity, -1, 0), [0, 0, 0]);
  assert.deepEqual(splitTenths(1e300, 0, 1e300, 1e300), [334, 333, 333]);
  let seed = 73;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
  for (let i = 0; i < 1000; i++) {
    const counts = Array.from({ length: 4 }, () => random()), result = splitTenths(...counts);
    assert.equal(result.reduce((sum, value) => sum + value, 0), 1000);
    assert.ok(result.every(value => Number.isInteger(value) && value >= 0 && value <= 1000));
    assert.equal(splitPercentages(...counts).map(value => Math.round(parseFloat(value) * 10)).reduce((a, b) => a + b, 0), 1000);
  }
});

test('fresh token counts preserve two decimals below ten units and one optional decimal above', () => {
  for (const [value, expected] of [[1570000, '1.57M'], [1900000, '1.90M'], [138400000, '138.4M'],
    [703000, '703K'], [0, '0'], [999999, '1.00M'], [1005000, '1.01M']]) assert.equal(freshTokens(value), expected);
});

function pageForSplit(input, output, cacheRead, cacheWrite) {
  const total = input + output + cacheRead + cacheWrite;
  return pageHarness({ fetch(url) {
    const path = new URL(url, 'http://127.0.0.1').pathname;
    if (path === '/api/summary') return { from: '2026-10-03', to: '2026-11-02', tokens: total, records: 1,
      sessions: 1, input, output, cacheRead, cacheWrite, tools: [], previous: { tokens: total } };
    if (path === '/api/status') return { collecting: false, generatedAt: '2026-11-01T12:00:00+05:00' };
    if (path === '/api/sessions') return { sessions: [] };
    return [];
  } });
}

test('dashboard split renders cache read/write/fresh in order with exact hover values and fresh counts', async () => {
  const page = pageForSplit(1570000, 1900000, 42342989886, 657068400); await page.settle();
  assert.equal(page.get('banner').hidden, true);
  assert.equal(page.get('fresh-input').textContent, '1.57M'); assert.equal(page.get('fresh-output').textContent, '1.90M');
  const segments = page.get('split').children;
  assert.equal(segments.length, 3);
  assert.ok(segments[0].classList.contains('split-cache')); assert.ok(segments[1].classList.contains('split-output'));
  assert.ok(segments[2].classList.contains('split-input'));
  assert.equal(segments[0].style.minWidth, '0px'); assert.equal(segments[1].style.minWidth, '4px'); assert.equal(segments[2].style.minWidth, '4px');
  assert.equal(segments[0].title, 'Cache read: 42,342,989,886 tokens');
  assert.equal(segments[1].title, 'Cache write: 657,068,400 tokens');
  assert.equal(segments[2].title, 'Input + output: 3,470,000 tokens');
  const labels = page.get('split-legend').children.map(label => label.textContent);
  assert.ok(labels[0].startsWith('Cache read ')); assert.ok(labels[1].startsWith('Cache write ')); assert.ok(labels[2].startsWith('Input + output '));
  assert.equal(labels.map(label => Math.round(parseFloat(label.split(' ').at(-1)) * 10)).reduce((a, b) => a + b, 0), 1000);
  assert.match(page.get('split').getAttribute('aria-label'), /Cache read: 42,342,989,886 tokens/);
});

test('zero-token dashboard data produces three zero percentages and an empty bar', async () => {
  const page = pageForSplit(0, 0, 0, 0); await page.settle();
  assert.equal(page.get('split').children.length, 0);
  assert.deepEqual(page.get('split-legend').children.map(label => label.textContent),
    ['Cache read 0.0%', 'Cache write 0.0%', 'Input + output 0.0%']);
});
