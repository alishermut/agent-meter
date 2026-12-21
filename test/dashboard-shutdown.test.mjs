import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fixture, authenticate, serverChild, waitFor } from './dashboard-helpers.mjs';

function raw(app, { token = app.token, origin = app.baseUrl, host = `127.0.0.1:${app.port}` } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: app.port, path: `/api/shutdown?t=${token}`,
      method: 'POST', headers: { Host: host, ...(origin === null ? {} : { Origin: origin }) } }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject); request.end();
  });
}

test('shutdown requires token, POST and matching loopback Origin/Host, then closes and removes state', async t => {
  const f = fixture(t), app = await f.start();
  const cookie = await authenticate(app);
  assert.equal(await raw(app, { token: 'wrong' }), 403);
  assert.equal(await raw(app, { origin: 'https://evil.example' }), 403);
  assert.equal(await raw(app, { origin: null }), 403);
  assert.equal(await raw(app, { host: 'evil.example', origin: 'http://evil.example' }), 403);
  assert.equal((await fetch(app.baseUrl + '/api/shutdown', { headers: { Cookie: cookie } })).status, 405);
  assert.equal((await fetch(app.baseUrl + '/api/shutdown?unexpected=1', {
    method: 'POST', headers: { Cookie: cookie, Origin: app.baseUrl }
  })).status, 400);
  assert.equal(app.server.listening, true);
  const response = await fetch(app.baseUrl + '/api/shutdown', { method: 'POST', headers: { Cookie: cookie, Origin: app.baseUrl } });
  assert.equal(response.status, 202); assert.deepEqual(await response.json(), { stopping: true });
  await app.closed;
  assert.equal(app.server.listening, false);
  assert.equal(fs.existsSync(path.join(f.data, 'dashboard.json')), false);
  await assert.rejects(fetch(app.baseUrl + '/health'));
});

test('uninstaller-style token POST shuts down a fixture dashboard process with exit code zero', async t => {
  const f = fixture(t), child = serverChild(t, f);
  const file = path.join(f.data, 'dashboard.json');
  const state = await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  });
  const app = { ...state, baseUrl: `http://127.0.0.1:${state.port}` };
  assert.equal(state.pid, child.child.pid);
  assert.equal(await raw(app), 202);
  assert.equal(await child.closed, 0);
  assert.equal(fs.existsSync(file), false);
});
