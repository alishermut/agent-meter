import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, authenticate, waitFor } from './dashboard-helpers.mjs';

const status = async (app, cookie) => (await fetch(app.baseUrl + '/api/status', { headers: { Cookie: cookie } })).json();
const writeLock = (file, ageMs = 0, extra = {}) => {
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: Date.now() - ageMs, ...extra }));
  const at = new Date(Date.now() - ageMs); fs.utimesSync(file, at, at);
};

test('status reports collecting while a foreign collector.lock is fresh and live, not once stale or removed', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app), lock = path.join(f.data, 'collector.lock');
  await waitFor(() => !app.state.collecting);
  await waitFor(async () => !fs.existsSync(lock));
  assert.equal((await status(app, cookie)).collecting, false);
  writeLock(lock);
  assert.equal((await status(app, cookie)).collecting, true, 'fresh foreign lock');
  assert.equal(app.state.collecting, false, 'the dashboard owns no child');
  writeLock(lock, 11 * 60 * 1000);
  assert.equal((await status(app, cookie)).collecting, false, 'a lock without a heartbeat is stale');
  writeLock(lock, 0, { pid: 2 ** 31 - 2 });
  assert.equal((await status(app, cookie)).collecting, false, 'a lock whose owner is gone is not active');
  fs.writeFileSync(lock, '{"pid":'); // partial write by a live creator stays locked, like acquireLock
  assert.equal((await status(app, cookie)).collecting, true);
  fs.unlinkSync(lock);
  assert.equal((await status(app, cookie)).collecting, false, 'released lock');
});

test('refresh while a foreign collector holds the lock answers sanely, spawns nothing and clears when the lock does', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app), lock = path.join(f.data, 'collector.lock');
  await waitFor(() => !app.state.collecting);
  await waitFor(async () => !fs.existsSync(lock));
  writeLock(lock);
  const response = await fetch(app.baseUrl + '/api/refresh', { method: 'POST', headers: { Cookie: cookie, Origin: app.baseUrl } });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { collecting: true, started: false });
  assert.equal(app.state.childPid, null);
  assert.equal((await status(app, cookie)).collecting, true);
  fs.unlinkSync(lock);
  assert.equal((await status(app, cookie)).collecting, false);
  // With the lock gone a refresh starts the dashboard's own collector again.
  const next = await fetch(app.baseUrl + '/api/refresh', { method: 'POST', headers: { Cookie: cookie, Origin: app.baseUrl } });
  assert.equal(next.status, 202); assert.equal((await next.json()).started, true);
  await waitFor(async () => !(await status(app, cookie)).collecting);
});

test('the page polls status while collecting and reloads once a foreign lock clears', async () => {
  const source = fs.readFileSync(new URL('../dashboard/public/app.js', import.meta.url), 'utf8');
  assert.match(source, /busy\(status\.collecting\);\s*if \(collecting\) schedule\(1000, pollRefresh\); else load\(\);/);
  assert.match(source, /schedule\(collecting \? 1000 : 60000, collecting \? pollRefresh : load\)/);
});
