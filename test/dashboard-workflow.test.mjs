import test from 'node:test';
import assert from 'node:assert/strict';
import { pageHarness } from './dashboard-dom-helpers.mjs';

function fixture({ hash, saved, storageThrows } = {}) {
  let selected = '30d', empty = false, collecting = false, failure = false;
  const froms = { today: '2026-11-01', '7d': '2026-10-26', '30d': '2026-10-03' };
  const totals = { today: 391354986, '7d': 10164230759, '30d': 43175768960 };
  const page = pageHarness({ hash, saved, storageThrows, fetch(url, options) {
    if (failure) throw new TypeError('Network unavailable');
    const query = new URL(url, 'http://127.0.0.1');
    const tool = { tool: 'claude', name: 'Claude', tokens: empty ? 0 : totals[selected], records: empty ? 0 : 137376 };
    if (query.pathname === '/api/summary') {
      selected = query.searchParams.get('range');
      const tokens = empty ? 0 : totals[selected];
      return { from: froms[selected], to: '2026-11-02', tokens, sessions: 954, records: empty ? 0 : 137376,
        input: tokens * .003, output: tokens * .004, cacheRead: tokens * .99, cacheWrite: tokens * .003,
        elapsedHours: 11, previous: { tokens: tokens / 1.22 }, tools: empty ? [] : [tool] };
    }
    if (query.pathname === '/api/status') return { collecting, generatedAt: '2026-11-01T11:20:00+05:00' };
    if (query.pathname === '/api/refresh') { assert.equal(options.method, 'POST'); collecting = true; return { collecting }; }
    if (query.pathname === '/api/hourly' || query.pathname === '/api/daily') {
      const length = selected === 'today' ? 24 : selected === '7d' ? 7 : 30;
      return Array.from({ length }, (_, i) => {
        const day = new Date(froms[selected] + 'T12:00:00'); if (selected !== 'today') day.setDate(day.getDate() + i);
        const tokens = empty ? 0 : totals[selected] / length;
        return { day: day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0'),
          ...(selected === 'today' ? { hour: i } : {}), tokens, records: empty ? 0 : 1, series: { claude: tokens, claudeOther: 0, codex: 0, other: 0 } };
      });
    }
    if (query.pathname === '/api/breakdown') return empty ? [] : [{ ...tool, model: 'claude-opus-5-5' }];
    if (query.pathname === '/api/sessions') {
      assert.equal(query.searchParams.get('limit'), '5'); assert.equal(query.searchParams.get('sort'), 'tokens');
      return { sessions: empty ? [] : Array.from({ length: 5 }, () => ({ name: 'Claude', firstTsMs: Date.parse('2026-11-01T00:02:00+05:00'), models: ['claude-opus-5-5'], records: 191, tokens: 69276851 })) };
    }
    throw new Error('Unexpected route ' + url);
  } });
  return { page, setEmpty() { empty = true; }, finishCollecting() { collecting = false; }, fail() { failure = true; } };
}

test('real page renders the hero, chart table, split, five sessions and all three keyboard ranges without a browser', async () => {
  const { page } = fixture(); await page.settle();
  assert.equal(page.get('tokens').textContent, '43.2B');
  assert.equal(page.get('delta').textContent, '\u2191 22% vs previous 30 days');
  assert.match(page.get('activity').textContent, /954 sessions.*137,376 model calls/);
  assert.equal(page.get('split').children.length, 3); assert.deepEqual(page.get('split').children.map(segment => segment.style.minWidth), ['0px', '4px', '4px']);
  assert.equal(page.get('facts').children.length, 3);
  assert.equal(page.get('session-rows').children.length, 5);
  assert.equal(page.get('legend').children.length, 1);
  assert.equal(page.get('chart').querySelector('.bars').children.length, 30);
  assert.equal(page.get('chart-table').children[0].children[2].children.length, 30);
  for (const [key, range, length] of [['Home', 'today', 24], ['ArrowRight', '7d', 7], ['End', '30d', 30], ['ArrowRight', 'today', 24]]) {
    await page.get('ranges').fire('keydown', { key }); await page.settle();
    assert.equal(page.location.hash, '#range=' + range);
    assert.equal(page.storage.get('aium.range'), range);
    const selected = page.get('ranges').querySelector('[aria-checked="true"]');
    assert.equal(selected.dataset.range, range); assert.equal(selected.tabIndex, 0);
    assert.equal(page.get('chart').querySelector('.bars').children.length, length);
  }
  const bars = page.get('chart').querySelector('.bars'); bars.children[0].focus();
  assert.ok(bars.classList.contains('active')); assert.ok(bars.children[0].classList.contains('active'));
  await bars.children[0].fire('keydown', { key: 'ArrowRight' }); assert.equal(page.document.activeElement, bars.children[1]);
  await bars.children[1].fire('keydown', { key: 'Escape' }); assert.equal(bars.classList.contains('active'), false);
});

test('old persisted ranges migrate to canonical hashes and disabled storage remains optional', async () => {
  for (const [options, range] of [[{ saved: 'week' }, '7d'], [{ saved: 'month' }, '30d'], [{ hash: '#range=today', saved: 'week' }, 'today'], [{ hash: '#range=last30', storageThrows: true }, '30d']]) {
    const { page } = fixture(options); await page.settle();
    assert.equal(page.location.hash, '#range=' + range); assert.equal(page.get('banner').hidden, true);
  }
});

test('refresh polls status only until collection completes, and hidden tabs make no data requests', async () => {
  const f = fixture(), page = f.page; await page.settle();
  await page.get('refresh').fire('click'); assert.equal(page.get('refresh').textContent, 'Refreshing\u2026');
  let before = page.requests.length; await page.tick(); await page.settle();
  assert.deepEqual(page.requests.slice(before).map(request => request.url), ['/api/status']);
  f.finishCollecting(); await page.tick(); await page.settle();
  assert.equal(page.get('refresh').textContent, 'Refresh');
  assert.ok([...page.timers.values()].some(timer => timer.delay === 60000));
  page.document.visibilityState = 'hidden'; await page.document.fire('visibilitychange');
  assert.equal(page.timers.size, 0); before = page.requests.length;
  await page.get('refresh').fire('click'); assert.equal(page.requests.length, before);
  page.document.visibilityState = 'visible'; await page.document.fire('visibilitychange'); await page.settle();
  assert.ok(page.requests.length > before);
});

test('empty cards and stopped banner render without empty charts or duplicated errors', async () => {
  const f = fixture(), page = f.page; await page.settle(); f.setEmpty();
  await page.tick(); await page.settle();
  assert.equal(page.get('hero-empty').hidden, false); assert.equal(page.get('hero-main').hidden, true);
  for (const id of ['chart', 'tools', 'models', 'session-empty']) assert.equal(page.get(id).textContent, 'No usage in this range yet.');
  assert.equal(page.get('session-table').hidden, true);
  f.fail(); await page.tick(); await page.settle();
  assert.equal(page.get('banner').textContent, 'Dashboard stopped \u2014 open it again from the tray');
  assert.equal(page.get('banner').hidden, false);
});
