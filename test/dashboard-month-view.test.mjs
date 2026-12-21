import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture, now } from './dashboard-helpers.mjs';
import { queryApi } from '../dashboard/api.mjs';
import { selectedView } from '../dashboard/public/format.js';
import { pageHarness } from './dashboard-dom-helpers.mjs';

test('month hashes restore all page data, clear segmented selection, persist the view and switch back to rolling', async t => {
  const f = fixture(t), db = new DatabaseSync(f.file, { readOnly: true });
  try {
  const page = pageHarness({ hash: '#month=2026-10', fetch(url) {
    const parsed = new URL(url, 'http://127.0.0.1');
    return queryApi(db, parsed.pathname, parsed.searchParams, { now, config: f.config, collecting: false });
  } });
  await page.settle();
  assert.equal(page.get('banner').hidden, true); assert.equal(page.get('view-title').textContent, 'October 2026');
  assert.equal(page.location.hash, '#month=2026-10'); assert.equal(page.storage.get('aium.view'), 'month=2026-10');
  assert.equal(page.get('month-picker').textContent, 'October 2026');
  assert.ok(page.get('month-picker').classList.contains('is-selected'));
  assert.ok(page.get('ranges').classList.contains('month-view'));
  assert.equal(page.get('ranges').querySelectorAll('button').filter(button => button.getAttribute('aria-checked') === 'true').length, 0);
  assert.equal(page.get('chart').querySelector('.bars').children.length, 31);
  assert.equal(page.get('chart-title').textContent, 'Tokens per day, October 2026');
  assert.equal(page.get('delta').textContent, 'first month with data');
  assert.ok(page.requests.filter(request => !request.url.startsWith('/api/status')).every(request => request.url.includes('month=2026-10')));
  await page.get('ranges').fire('keydown', { key: 'ArrowLeft' }); await page.settle();
  assert.equal(page.location.hash, '#range=7d'); assert.equal(page.get('chart').querySelector('.bars').children.length, 7);
  assert.equal(page.get('month-picker').classList.contains('is-selected'), false);
  assert.equal(page.get('ranges').classList.contains('month-view'), false);
  assert.equal(page.get('view-title').hidden, true);
  } finally { db.close(); }
});

test('month storage restoration respects explicit rolling hashes and legacy persistence', () => {
  assert.deepEqual(selectedView('', 'month=2026-10', 'today'), { month: '2026-10' });
  assert.deepEqual(selectedView('#range=7d', 'month=2026-10', 'today'), { range: '7d' });
  assert.deepEqual(selectedView('#month=2026-11', 'range=7d', 'today'), { month: '2026-11' });
  assert.deepEqual(selectedView('#month=2026-13', 'range=week', 'today'), { range: '7d' });
  assert.deepEqual(selectedView('', '', 'last30'), { range: '30d' });
});
