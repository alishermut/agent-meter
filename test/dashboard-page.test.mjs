import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pageHarness } from './dashboard-dom-helpers.mjs';

const publicFile = name => fs.readFileSync(new URL('../dashboard/public/' + name, import.meta.url), 'utf8');

// A small API double. `options` stays mutable so a test can hold a request open or change what the server returns.
function makePage(options = {}) {
  const state = { collecting: false, model: 'claude-opus-5-5', cacheWrite: 0.003, sessions: undefined, gate: null, ...options };
  const page = pageHarness({ hash: state.hash, fetch: async url => {
    const query = new URL(url, 'http://127.0.0.1');
    const tool = { tool: 'claude', name: state.toolName ?? 'Claude', tokens: 1000000, records: 10 };
    if (query.pathname === '/api/summary') {
      if (state.gate) await state.gate;
      state.range = query.searchParams.get('range');
      const tokens = 1000000;
      return { from: '2026-10-03', to: '2026-11-02', tokens, sessions: 4, records: 10, input: tokens * .003, output: tokens * .004,
        cacheRead: tokens * .99, cacheWrite: tokens * state.cacheWrite, elapsedHours: 11, previous: { tokens: tokens / 1.2 }, tools: [tool] };
    }
    if (query.pathname === '/api/status') return { collecting: state.collecting, generatedAt: '2026-11-01T11:20:00+05:00', configError: state.configError };
    if (query.pathname === '/api/refresh') { state.collecting = true; return { collecting: true }; }
    if (query.pathname === '/api/hourly' || query.pathname === '/api/daily') {
      const length = state.range === 'today' ? 24 : state.range === '7d' ? 7 : 30;
      return Array.from({ length }, (_, i) => {
        const day = new Date('2026-10-03T12:00:00'); day.setDate(day.getDate() + (state.range === 'today' ? 0 : i));
        const tokens = 1000 * (i + 1);
        return { day: day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0'),
          ...(state.range === 'today' ? { hour: i } : {}), tokens, records: 1, series: { claude: tokens, claudeOther: 0, codex: 0, other: 0 } };
      });
    }
    if (query.pathname === '/api/breakdown') return [{ ...tool, model: state.model }];
    if (query.pathname === '/api/sessions') {
      return { sessions: 'sessions' in options ? options.sessions : [{ name: state.toolName ?? 'Claude', firstTsMs: Date.parse('2026-11-01T00:02:00+05:00'),
        models: [state.model], records: 3, tokens: 99 }] };
    }
    throw new Error('Unexpected route ' + url);
  } });
  return { page, state };
}
const walk = (node, visit) => { visit(node); for (const child of node.children) walk(child, visit); };
const bars = page => page.get('chart').querySelector('.bars');
const tooltip = page => page.get('chart').querySelector('.tooltip');
const buttons = page => page.get('ranges').querySelectorAll('button');

test('the range control is a radiogroup of radios with a single roving tab stop and arrow/Home/End selection', async () => {
  const html = publicFile('index.html'), css = publicFile('app.css');
  assert.match(html, /<div id="ranges" role="radiogroup" aria-label="Date range">/);
  assert.equal([...html.matchAll(/<button[^>]*data-range[^>]*>/g)].filter(match => /role="radio"/.test(match[0]) && /aria-checked=/.test(match[0])).length, 3);
  assert.doesNotMatch(html + css + publicFile('app.js'), /aria-pressed/);
  assert.match(css, /#ranges:not\(\.month-view\) button\[aria-checked="true"\]/);
  const { page } = makePage(); await page.settle();
  const check = (checked, stops = [checked]) => {
    assert.deepEqual(buttons(page).map(button => button.getAttribute('aria-checked')), ['today', '7d', '30d'].map(range => String(range === checked)));
    assert.deepEqual(buttons(page).map(button => button.tabIndex).map(index => index === 0), ['today', '7d', '30d'].map(range => stops.includes(range)));
    assert.ok(buttons(page).every(button => button.tabIndex === 0 || button.tabIndex === -1));
  };
  check('30d');
  for (const [key, checked] of [['Home', 'today'], ['ArrowRight', '7d'], ['ArrowDown', '30d'], ['ArrowRight', 'today'], ['ArrowLeft', '30d'],
    ['ArrowUp', '7d'], ['End', '30d']]) {
    await page.get('ranges').fire('keydown', { key }); await page.settle();
    check(checked);
    assert.equal(page.document.activeElement.dataset.range, checked, 'focus follows selection');
  }
  await page.get('ranges').fire('keydown', { key: 'a' }); check('30d');
  // A month view leaves no radio checked, but the control stays reachable through exactly one tab stop.
  page.location.hash = '#month=2026-10'; await page.window.fire('hashchange'); await page.settle();
  check(null, ['30d']);
});

test('chart bars use a roving tabindex that follows focus and arrow navigation', async () => {
  const { page } = makePage(); await page.settle();
  const stops = () => bars(page).children.map(bar => bar.tabIndex).map((index, i) => index === 0 ? i : null).filter(i => i !== null);
  assert.deepEqual(stops(), [0]); assert.ok(bars(page).children.every(bar => bar.tabIndex === 0 || bar.tabIndex === -1));
  bars(page).children[4].focus(); assert.deepEqual(stops(), [4]);
  await bars(page).children[4].fire('keydown', { key: 'ArrowRight' }); assert.deepEqual(stops(), [5]);
  await bars(page).children[5].fire('keydown', { key: 'End' }); assert.deepEqual(stops(), [29]);
  await bars(page).children[29].fire('keydown', { key: 'ArrowRight' }); assert.deepEqual(stops(), [0], 'wraps');
  await bars(page).children[0].fire('keydown', { key: 'Home' }); assert.deepEqual(stops(), [0]);
  bars(page).children[7].focus();
  // Leaving the chart keeps the last bar as the tab stop.
  page.get('refresh').focus(); assert.deepEqual(stops(), [7]);
});

test('a periodic re-render restores keyboard focus, the roving stop and the tooltip on the same bar', async () => {
  const { page } = makePage(); await page.settle();
  const before = bars(page); before.children[3].focus();
  const text = tooltip(page).textContent; assert.equal(tooltip(page).hidden, false);
  await page.tick(); await page.settle();
  const after = bars(page);
  assert.notEqual(after, before, 'the chart really was rebuilt');
  assert.equal(page.document.activeElement, after.children[3]);
  assert.equal(after.children[3].tabIndex, 0); assert.equal(after.children[2].tabIndex, -1);
  assert.equal(tooltip(page).hidden, false); assert.equal(tooltip(page).textContent, text);
  assert.ok(after.children[3].classList.contains('active')); assert.equal(after.children[3].getAttribute('aria-describedby'), 'chart-tooltip');
  // Keyboard navigation keeps working on the new bars, and a dismissed tooltip stays dismissed across refreshes.
  await after.children[3].fire('keydown', { key: 'Escape' }); assert.equal(tooltip(page).hidden, true);
  await page.tick(); await page.settle();
  assert.equal(page.document.activeElement, bars(page).children[3]); assert.equal(tooltip(page).hidden, true);
  await bars(page).children[3].fire('keydown', { key: 'ArrowRight' });
  assert.equal(page.document.activeElement, bars(page).children[4]); assert.equal(tooltip(page).hidden, false);
});

test('a hovered bar keeps its tooltip across a re-render and a left bar does not', async () => {
  const { page } = makePage(); await page.settle();
  await bars(page).children[9].fire('mouseenter'); assert.equal(tooltip(page).hidden, false);
  const text = tooltip(page).textContent;
  await page.tick(); await page.settle();
  assert.equal(tooltip(page).hidden, false); assert.equal(tooltip(page).textContent, text);
  assert.ok(bars(page).children[9].classList.contains('active'));
  assert.equal(page.document.activeElement, undefined, 'hover alone does not move focus');
  await bars(page).children[9].fire('mouseleave'); assert.equal(tooltip(page).hidden, true);
  await page.tick(); await page.settle(); assert.equal(tooltip(page).hidden, true);
});

test('changing the range does not restore stale chart focus onto the new chart', async () => {
  const { page } = makePage(); await page.settle();
  bars(page).children[3].focus();
  await page.get('ranges').fire('keydown', { key: 'Home' }); await page.settle();
  assert.equal(bars(page).children.length, 24);
  assert.equal(page.document.activeElement.dataset.range, 'today');
  assert.equal(bars(page).children[0].tabIndex, 0); assert.equal(tooltip(page).hidden, true);
});

test('refresh aborts a load that is still in flight so it cannot cancel the status poll', async () => {
  const { page, state } = makePage(); await page.settle();
  let release; state.gate = new Promise(resolve => { release = resolve; });
  const [id, timer] = [...page.timers.entries()].find(([, entry]) => entry.delay === 60000);
  page.timers.delete(id);
  const loading = timer.callback();
  await page.settle();
  await page.get('refresh').fire('click');
  assert.equal(page.get('refresh').textContent, 'Refreshing…');
  state.gate = null; release(); await loading; await page.settle();
  assert.equal(page.get('refresh').textContent, 'Refreshing…', 'the stale load must not clear the busy state');
  assert.deepEqual([...page.timers.values()].map(entry => entry.delay), [250], 'only the status poll is scheduled');
  const before = page.requests.length; await page.tick(); await page.settle();
  assert.equal(page.requests[before].url, '/api/status');
  state.collecting = false; await page.tick(); await page.settle();
  assert.equal(page.get('refresh').textContent, 'Refresh');
});

test('rendering errors are reported as such and polling continues; a config problem is surfaced', async () => {
  const { page } = makePage({ sessions: null }); await page.settle();
  assert.equal(page.get('banner').hidden, false);
  assert.equal(page.get('banner').textContent, 'Something went wrong displaying the data');
  assert.ok([...page.timers.values()].some(entry => entry.delay === 60000), 'keeps polling');
  const healthy = makePage(); await healthy.page.settle(); assert.equal(healthy.page.get('banner').hidden, true);
  const broken = makePage({ configError: 'bad' }); await broken.page.settle();
  assert.equal(broken.page.get('banner').hidden, false);
  assert.equal(broken.page.get('banner').textContent, 'config.json is invalid, so defaults are being used.');
});

test('a zero-share split segment is hidden and has no minimum width; non-zero segments keep it', async () => {
  const { page } = makePage({ cacheWrite: 0 }); await page.settle();
  const segments = page.get('split').children;
  assert.equal(segments.length, 3);
  assert.deepEqual(segments.map(segment => segment.hidden), [false, true, false]);
  assert.deepEqual(segments.map(segment => segment.style.minWidth), ['0px', '0px', '0px'].map((value, i) => i === 2 ? '4px' : value));
  assert.equal(page.get('split-legend').children.length, 3, 'the legend still lists every part');
});

test('model, tool and session names are rendered as text, never as markup', async () => {
  const payload = '<img src=x onerror=alert(1)>';
  const { page } = makePage({ model: payload, toolName: '<script>alert(2)</script>' }); await page.settle();
  const tags = new Set(); for (const id of ['models', 'tools', 'session-rows', 'chart', 'legend', 'chart-table', 'facts']) walk(page.get(id), node => tags.add(node.tag));
  assert.equal(tags.has('img'), false); assert.equal(tags.has('script'), false);
  assert.ok(page.get('models').textContent.includes(payload), 'the literal text is shown');
  assert.ok(page.get('session-rows').textContent.includes(payload));
  assert.ok(page.get('tools').textContent.includes('<script>alert(2)</script>'));
  assert.equal(page.get('banner').hidden, true);
});
