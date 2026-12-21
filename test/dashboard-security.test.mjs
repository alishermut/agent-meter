import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { fixture, authenticate, serverChild, waitFor } from './dashboard-helpers.mjs';

function request(app, { method = 'GET', target = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ hostname: '127.0.0.1', port: app.port, path: target, method,
      headers: { Host: `127.0.0.1:${app.port}`, ...headers } }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    outgoing.on('error', reject); outgoing.end();
  });
}
const quiet = promise => promise.catch(() => {});
async function childState(f) {
  const file = path.join(f.data, 'dashboard.json');
  return waitFor(() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } });
}
const running = child => child.child.exitCode === null && child.child.signalCode === null;
const deadline = (child, message) => Promise.race([child.closed, pause(5000).then(() => { throw new Error(message); })]);

test('every response carries the security headers, including refusals', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  const responses = [
    await request(app, { headers: { Cookie: cookie } }), await request(app, { target: '/health' }),
    await request(app), await request(app, { target: '/api/status', headers: { Cookie: cookie } }),
    await request(app, { target: '/missing', headers: { Cookie: cookie } })
  ];
  assert.deepEqual(responses.map(response => response.status), [200, 200, 403, 200, 404]);
  for (const { headers } of responses) {
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['referrer-policy'], 'no-referrer');
    assert.equal(headers['cache-control'], 'no-store');
    const csp = headers['content-security-policy'];
    for (const directive of ["default-src 'self'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
      "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) assert.ok(csp.includes(directive), directive);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
  }
});

test('a repeated t parameter is rejected even when every copy is the real token', async t => {
  const f = fixture(t), app = await f.start();
  for (const query of [`t=${app.token}&t=${app.token}`, `t=${app.token}&t=wrong`, `t=wrong&t=${app.token}`, `t=${app.token}&t=`]) {
    const response = await request(app, { target: '/api/status?' + query });
    assert.equal(response.status, 403, query); assert.equal(response.headers['set-cookie'], undefined);
  }
  assert.equal((await request(app, { target: `/?t=${app.token}` })).status, 302);
});

test('refresh is POST only: GET is 405 and a refused POST never starts a collection', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  await waitFor(() => !app.state.collecting);
  const get = await request(app, { target: '/api/refresh', headers: { Cookie: cookie } });
  assert.equal(get.status, 405); assert.equal(app.state.collecting, false);
  const refused = await request(app, { method: 'POST', target: '/api/refresh', headers: { Origin: app.baseUrl } });
  assert.equal(refused.status, 403); assert.equal(app.state.collecting, false);
});

test('two concurrent refresh POSTs share one collector child', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  await waitFor(() => !app.state.collecting);
  const post = () => request(app, { method: 'POST', target: '/api/refresh', headers: { Cookie: cookie, Origin: app.baseUrl } });
  const replies = await Promise.all([post(), post()]);
  const bodies = replies.map(reply => { assert.equal(reply.status, 202); return JSON.parse(reply.text); });
  assert.deepEqual(bodies.map(body => body.started).sort(), [false, true], 'exactly one request starts a child');
  assert.ok(bodies.every(body => body.collecting === true));
  assert.ok(app.state.childPid > 0);
  await waitFor(() => !app.state.collecting);
});

test('the session cookie has one fixed name; any matching duplicate passes and other names do not', async t => {
  const f = fixture(t), app = await f.start();
  const login = await request(app, { target: `/?t=${app.token}` });
  assert.equal(login.headers['set-cookie'][0], `aium_dashboard=${app.token}; HttpOnly; SameSite=Strict; Path=/`);
  const status = cookie => request(app, { target: '/api/status', headers: { Cookie: cookie } }).then(reply => reply.status);
  const good = `aium_dashboard=${app.token}`, stale = `aium_dashboard=${'0'.repeat(64)}`;
  assert.equal(await status(good), 200);
  assert.equal(await status(`${stale}; ${good}`), 200, 'a stale cookie before the real one');
  assert.equal(await status(`${good}; ${stale}`), 200, 'a stale cookie after the real one');
  assert.equal(await status(stale), 403);
  assert.equal(await status(`${stale}; aium_dashboard=short`), 403);
  assert.equal(await status(`aium_dashboard_${app.port}=${app.token}`), 403, 'port-suffixed names are not accepted');
  assert.equal(await status(`xaium_dashboard=${app.token}`), 403);
  assert.equal(await status(''), 403);
});

test('refused requests never extend the idle deadline', async t => {
  const f = fixture(t); f.env.AIUM_IDLE_MS = '1500';
  const child = serverChild(t, f), state = await childState(f);
  let finished = false;
  const flood = (async () => {
    while (!finished) {
      await quiet(request(state, { target: '/' }));
      await quiet(request(state, { target: '/api/status?t=wrong' }));
      await quiet(request(state, { target: '/api/status', headers: { Host: 'evil.example' } }));
      await quiet(request(state, { method: 'POST', target: '/api/refresh' }));
      await pause(150);
    }
  })();
  try { assert.equal(await deadline(child, '403 traffic kept the dashboard alive'), 0); }
  finally { finished = true; await flood; }
});

test('authenticated requests do extend the idle deadline', async t => {
  const f = fixture(t); f.env.AIUM_IDLE_MS = '1500';
  const child = serverChild(t, f), state = await childState(f);
  const login = await request(state, { target: `/?t=${state.token}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0], started = Date.now();
  while (Date.now() - started < 3200) {
    assert.equal((await request(state, { target: '/api/status', headers: { Cookie: cookie } })).status, 200);
    await pause(300);
  }
  assert.ok(running(child), 'activity for longer than the idle period keeps it running');
  assert.equal(await deadline(child, 'Idle shutdown did not happen'), 0);
});

test('a health probe grants a bounded grace period but cannot keep the dashboard alive', async t => {
  const f = fixture(t); f.env.AIUM_IDLE_MS = '2000';
  const child = serverChild(t, f), state = await childState(f), started = Date.now();
  await pause(1500 - (Date.now() - started));
  assert.equal((await request(state, { target: '/health' })).status, 200);
  await pause(2300 - (Date.now() - started));
  assert.ok(running(child), 'the probe at 1.5 s moved the deadline beyond the original 2 s');
  let finished = false;
  const probes = (async () => { while (!finished) { await quiet(request(state, { target: '/health' })); await pause(100); } })();
  try { assert.equal(await deadline(child, 'Health probes kept it alive'), 0); }
  finally { finished = true; await probes; }
  assert.ok(Date.now() - started < 4800, 'grace is bounded to half the idle period past the last real activity');
});

test('the refresh collector runs from the data directory, never the install folder', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  const expected = fs.realpathSync(f.data), install = fs.realpathSync(path.join(import.meta.dirname, '..'));
  assert.notEqual(expected, install);
  let observed;
  for (let attempt = 0; attempt < 8 && !observed; attempt++) {
    if (!app.state.collecting) {
      const response = await request(app, { method: 'POST', target: '/api/refresh', headers: { Cookie: cookie, Origin: app.baseUrl } });
      assert.equal(response.status, 202);
    }
    try { observed = fs.readlinkSync(`/proc/${app.state.childPid}/cwd`); } catch { /* exited already: try another refresh */ }
    await waitFor(() => !app.state.collecting);
  }
  assert.ok(observed, 'could not observe a collector child');
  assert.equal(fs.realpathSync(observed), expected);
});

test('a malformed config.json falls back to defaults, is reported once and recovers when fixed', async t => {
  const f = fixture(t), app = await f.start(), cookie = await authenticate(app);
  await waitFor(() => !app.state.collecting);
  const writes = [];
  t.mock.method(process.stderr, 'write', chunk => { writes.push(String(chunk)); return true; });
  const get = route => request(app, { target: route, headers: { Cookie: cookie } });
  const account = async () => JSON.parse((await get('/api/summary?range=custom&from=2026-11-01&to=2026-11-06')).text)
    .tools.find(row => row.account === 'claude-code').name;
  for (const broken of ['{ not json', '[]', JSON.stringify({ accountNames: 'oops' })]) {
    fs.writeFileSync(path.join(f.data, 'config.json'), broken);
    writes.length = 0;
    for (const route of ['/api/summary?range=30d', '/api/filters', '/api/breakdown?from=2026-11-01&to=2026-11-06&by=account']) {
      const reply = await get(route); assert.equal(reply.status, 200, broken + ' ' + route);
    }
    const status = JSON.parse((await get('/api/status')).text);
    assert.equal(typeof status.configError, 'string', broken);
    assert.equal(writes.filter(line => line.includes('invalid config.json')).length, 1, 'reported once: ' + broken);
    assert.equal(await account(), 'Claude', 'built-in default name, not the configured one');
  }
  fs.writeFileSync(path.join(f.data, 'config.json'), JSON.stringify(f.config));
  assert.equal(JSON.parse((await get('/api/status')).text).configError, undefined);
  assert.equal(await account(), 'Main fixture');
});
