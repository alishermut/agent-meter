import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, upsertRecord } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';
import { queryApi, monthWindow, BadRequest } from '../dashboard/api.mjs';
import { pageHarness } from './dashboard-dom-helpers.mjs';

function fixture(t, remote = false) {
  const db = openDb(':memory:'); t.after(() => db.close());
  const now = Date.now();
  ensureLocalDevice(db, { id: 'd-local', name: 'Laptop', now });
  if (remote) db.prepare('INSERT INTO devices(id,name,local,first_seen_ms) VALUES(?,?,0,?)').run('d-remote', 'Desktop', now - 1000);
  upsertRecord(db, { id: 'usage', ts_ms: now, tool: 'pi', model: 'auto', session_id: 'session', input: 20, output: 7 });
  const context = { now, config: {}, collecting: false, dbBytes: 0, dataDir: 'fixture' };
  const query = (route, params = '') => queryApi(db, route, new URLSearchParams(params), context);
  return { db, now, context, query };
}

test('status advertises sync views and their device count only when the storage supports them', t => {
  const f = fixture(t, true);
  const status = f.query('/api/status');
  assert.deepEqual(status.capabilities, { devices: true, accounts: true });
  assert.equal(status.deviceCount, 2);
  const empty = queryApi(null, '/api/status', new URLSearchParams(), f.context);
  assert.deepEqual(empty.capabilities, { devices: false, accounts: false });
  assert.equal(empty.deviceCount, 0);
});

test('a server without optional view capabilities still renders range controls and account totals', async t => {
  const f = fixture(t);
  const page = pageHarness({ fetch(url) {
    const route = new URL(url, 'http://127.0.0.1');
    assert.ok(!['/api/devices', '/api/accounts'].includes(route.pathname));
    const value = f.query(route.pathname, route.searchParams);
    if (route.pathname !== '/api/status') return value;
    const { capabilities, deviceCount, ...legacy } = value;
    return legacy;
  } });
  await page.settle();
  assert.equal(page.get('banner').hidden, true);
  assert.equal(page.get('tokens').textContent, '27');
  assert.equal(page.get('account-rows').children.length, 1);
  assert.equal(page.get('account-head').children[0].children.length, 3);
  assert.equal(page.get('machine-filter').hidden, true);
  await page.get('ranges').fire('keydown', { key: 'Home' }); await page.settle();
  assert.equal(page.get('ranges').querySelector('[aria-checked="true"]').dataset.range, 'today');
});

test('independent capabilities keep machine selection usable without inventing account splits', async t => {
  const f = fixture(t, true);
  const page = pageHarness({ fetch(url) {
    const route = new URL(url, 'http://127.0.0.1');
    assert.notEqual(route.pathname, '/api/accounts');
    const value = f.query(route.pathname, route.searchParams);
    if (route.pathname === '/api/status') value.capabilities.accounts = false;
    return value;
  } });
  await page.settle();
  assert.equal(page.get('banner').hidden, true);
  assert.equal(page.get('machine-filter').hidden, false);
  assert.equal(page.get('account-head').children[0].children.length, 3);
  await page.get('machines').fire('keydown', { key: 'ArrowRight' }); await page.settle();
  assert.equal(page.storage.get('aium.device'), 'd-local');
  assert.equal(page.get('banner').hidden, true);
  assert.equal(page.get('tokens').textContent, '27');
});

test('failures of advertised account views remain visible instead of silently falling back', async t => {
  const f = fixture(t);
  for (const fault of ['unavailable', 'invalid']) {
    const page = pageHarness({ fetch(url) {
      const route = new URL(url, 'http://127.0.0.1');
      if (route.pathname === '/api/accounts') {
        if (fault === 'unavailable') throw new Error('Account endpoint unavailable');
        return null;
      }
      return f.query(route.pathname, route.searchParams);
    } });
    await page.settle();
    assert.equal(page.get('banner').hidden, false);
  }
});

test('account month queries match explicit calendar ranges and reject mixed or invalid windows', t => {
  const f = fixture(t);
  const month = new Date(f.now).getFullYear() + '-' + String(new Date(f.now).getMonth() + 1).padStart(2, '0');
  const { from, to } = monthWindow(month, f.now);
  assert.deepEqual(f.query('/api/accounts', 'month=' + month), f.query('/api/accounts', `from=${from}&to=${to}`));
  assert.throws(() => f.query('/api/accounts', `month=${month}&from=${from}&to=${to}`), BadRequest);
  assert.throws(() => f.query('/api/accounts', 'month=2026-13'), BadRequest);
});
