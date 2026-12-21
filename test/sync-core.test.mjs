import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDb, getMeta, upsertRecord, deleteRecord, deleteRecordsForFile, upsertFile, totals, rebuildAggregates } from '../collector/lib/db.mjs';
import { ensureLocalDevice, resolveDeviceId } from '../collector/lib/device.mjs';
import { localChanges, applyRemoteChanges, changesForPeer, mergeAccounts, remapUnknownOrgs, combineLimits } from '../collector/lib/sync.mjs';
import { tailscaleAddress, allowedAddress, detectTailscaleAddress } from '../collector/lib/hub.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { repriceAll } from '../collector/lib/cost.mjs';
import { runCommand } from '../collector/collector.mjs';
import { queryApi, BadRequest } from '../dashboard/api.mjs';
import { workspace, machine, v2Fixture, record, withDb, now, fakeRegistry } from './sync-helpers.mjs';

const total = (db, device) => totals(db, '2026-01-01', '2027-01-01', { device });
function memory(t, id) {
  const db = openDb(':memory:'); t.after(() => db.close()); ensureLocalDevice(db, { id, name: id, now }); return db;
}
test('registry runner is injectable, identity is namespaced and usernames are case insensitive', () => {
  let calls = 0;
  const runner = (file, args, options) => { calls++; assert.equal(file, 'reg.exe'); assert.equal(args.at(-1), 'MachineGuid'); assert.equal(options.windowsHide, true); return fakeRegistry(); };
  const expected = 'd-' + createHash('sha256').update('aium-device\0' + '01234567-89ab-cdef-0123-456789abcdef\0alice').digest('hex').slice(0, 16);
  assert.equal(resolveDeviceId({ env: { USERNAME: 'Alice' }, execFile: runner }), expected);
  assert.equal(resolveDeviceId({ env: { USERNAME: 'ALICE' }, execFile: runner }), expected);
  assert.equal(calls, 2);
  const fail = () => { throw new Error('not available'); };
  assert.notEqual(resolveDeviceId({ env: {}, execFile: fail }), resolveDeviceId({ env: {}, execFile: fail }));
});
test('migration 3 on a copy of a v2 fixture preserves history and backfills exactly once', t => {
  const root = workspace(t), original = path.join(root, 'v2.db'), copy = path.join(root, 'copy.db');
  v2Fixture(original); const before = fs.readFileSync(original); fs.copyFileSync(original, copy);
  const db = openDb(copy);
  try {
  assert.equal(getMeta(db, 'schema_version'), '3'); assert.equal(total(db).tokens, 17);
  assert.equal(db.prepare('SELECT device FROM records').get().device, '');
  ensureLocalDevice(db, { id: 'd-local', name: 'Laptop', now });
  assert.equal(db.prepare('SELECT rev FROM records').get().rev, 1);
  assert.equal(getMeta(db, 'next_rev'), '2'); assert.equal(total(db, 'd-local').tokens, 17);
  ensureLocalDevice(db, { id: 'd-replacement', name: 'Renamed', now });
  assert.equal(getMeta(db, 'device_id'), 'd-local'); assert.equal(getMeta(db, 'next_rev'), '2');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM devices').get().n, 1);
  for (const table of ['daily', 'day_sessions', 'day_model_sessions']) {
    assert.ok(db.prepare(`PRAGMA table_info(${table})`).all().find(c => c.name === 'device' && c.pk));
  }
  assert.deepEqual(fs.readFileSync(original), before);
  } finally { db.close(); }
});
test('local revisions, tombstones, no-op writes, retagging and repricing', t => {
  const db = memory(t, 'd-local');
  const file = upsertFile(db, { tool: 'claude', path: 'test file', identity: 'fixture' });
  upsertRecord(db, { ...record(), file_id: file.id });
  assert.equal(localChanges(db)[0].rev, 1);
  upsertRecord(db, { ...record(), file_id: file.id }); assert.equal(getMeta(db, 'next_rev'), '2');
  upsertRecord(db, { ...record(), account: 'claude-org-12345678', file_id: file.id });
  assert.equal(remapUnknownOrgs(db, { '12345678-organization': 'known' }), 1);
  assert.equal(localChanges(db)[0].account, 'known'); assert.equal(localChanges(db)[0].rev, 3);
  repriceAll(db, {}); assert.equal(localChanges(db)[0].rev, 3);
  assert.equal(deleteRecordsForFile(db, file.id), 1);
  assert.deepEqual(localChanges(db), [{ op: 'delete', id: 'r1', device: 'd-local', rev: 4 }]);
  upsertRecord(db, record()); assert.equal(localChanges(db)[0].rev, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tombstones').get().n, 0);
});
test('remote batches are atomic, idempotent, ordered by revision, and recompute local days', t => {
  const a = memory(t, 'd-a'), b = memory(t, 'd-b');
  upsertRecord(a, record()); const first = localChanges(a);
  upsertRecord(a, record('r1', 23)); const second = localChanges(a);
  assert.equal(applyRemoteChanges(b, 'd-a', second), 1);
  assert.equal(applyRemoteChanges(b, 'd-a', first), 0);
  assert.equal(applyRemoteChanges(b, 'd-a', second), 0); assert.equal(total(b).tokens, 23);
  assert.equal(b.prepare('SELECT file_id FROM records').get().file_id, null);
  deleteRecord(a, 'r1'); const deleted = localChanges(a);
  applyRemoteChanges(b, 'd-a', deleted); applyRemoteChanges(b, 'd-a', first);
  assert.equal(total(b).tokens, 0);
  upsertRecord(a, record('r1', 30)); applyRemoteChanges(b, 'd-a', localChanges(a));
  applyRemoteChanges(b, 'd-a', deleted); assert.equal(total(b).tokens, 30);
  assert.throws(() => applyRemoteChanges(b, 'd-a', [first[0], { ...first[0], id: 'bad', device: 'd-c' }]), /Foreign/);
  const snapshot = total(b); rebuildAggregates(b); assert.deepEqual(total(b), snapshot);
});
test('lower device wins collisions on both replicas and local losing upserts are counted', t => {
  const a = memory(t, 'd-a'), z = memory(t, 'd-z');
  upsertRecord(a, record('shared', 10)); upsertRecord(z, record('shared', 90));
  const zChanges = localChanges(z), aChanges = localChanges(a);
  applyRemoteChanges(a, 'd-z', zChanges); applyRemoteChanges(z, 'd-a', aChanges);
  assert.equal(total(a).tokens, 10); assert.deepEqual(total(a), total(z));
  assert.equal(upsertRecord(z, record('shared', 300)), false);
  assert.equal(getMeta(z, 'collision_skipped'), '1'); assert.equal(total(z, 'd-z').tokens, 0);
  applyRemoteChanges(z, 'd-z-other', [{ op: 'delete', device: 'd-z-other', id: 'shared', rev: 1 }]);
  assert.equal(total(z).tokens, 10);
});
test('pull pagination uses (origin,revision), excludes the requester and preserves cursors', t => {
  const a = memory(t, 'd-a'), b = memory(t, 'd-b');
  for (let i = 0; i < 6; i++) upsertRecord(a, record('a' + i));
  for (let i = 0; i < 3; i++) upsertRecord(b, record('b' + i));
  applyRemoteChanges(a, 'd-b', localChanges(b));
  let cursor = {}, seen = [];
  for (;;) {
    const page = changesForPeer(a, 'd-c', cursor, 2); seen.push(...page.changes); cursor = page.cursors;
    if (!page.more) break;
  }
  assert.equal(seen.length, 9); assert.equal(new Set(seen.map(c => c.id)).size, 9);
  assert.deepEqual(seen.map(c => c.device), [...Array(6).fill('d-a'), ...Array(3).fill('d-b')]);
  assert.equal(changesForPeer(a, 'd-a', {}, 5).changes.length, 3);
  assert.equal(changesForPeer(a, 'd-c', cursor, 2).changes.length, 0);
});
test('combined sessions are distinct across machines, tools and accounts while per-device counts stay exact', t => {
  const a = memory(t, 'd-a'), b = memory(t, 'd-b');
  upsertRecord(a, { ...record('on-a', 11), session_id: 'shared-session' });
  upsertRecord(b, { ...record('on-b', 13), session_id: 'shared-session' });
  applyRemoteChanges(a, 'd-b', localChanges(b));
  assert.equal(total(a).tokens, 24); assert.equal(total(a).sessions, 1);
  assert.equal(total(a, 'd-a').sessions, 1); assert.equal(total(a, 'd-b').sessions, 1);
  upsertRecord(a, { ...record('other-account', 17), account: 'other', session_id: 'shared-session' });
  assert.equal(total(a).sessions, 2);
  const api = queryApi(a, '/api/accounts', new URLSearchParams('from=2026-11-09&to=2026-11-10'), { now, config: {} });
  const combined = api.find(row => row.account === 'claude-code');
  assert.equal(combined.sessions, 1); assert.equal(combined.byDevice['d-a'].sessions, 1); assert.equal(combined.byDevice['d-b'].sessions, 1);
});
test('account merges retain hub keys, remapping touches only local unknown organizations', t => {
  const maps = mergeAccounts({ claudeAccounts: { org: 'hub' }, accountNames: { a: 'Hub' } }, { claudeAccounts: { org: 'spoke', other: 'Other' }, accountNames: { b: 'B' } });
  assert.deepEqual(maps, { claudeAccounts: { org: 'hub', other: 'Other' }, accountNames: { a: 'Hub', b: 'B' } });
  const a = memory(t, 'd-a'), b = memory(t, 'd-b');
  upsertRecord(a, { ...record('a'), account: 'claude-org-12345678' });
  upsertRecord(b, { ...record('b'), account: 'claude-org-12345678' });
  applyRemoteChanges(a, 'd-b', localChanges(b));
  assert.equal(remapUnknownOrgs(a, { '12345678-rest': 'known' }), 1);
  assert.equal(a.prepare("SELECT account FROM records WHERE id='b'").get().account, 'claude-org-12345678');
});
test('limits prefer ok, correct remote clocks, use Codex asOfMs and never add account windows', () => {
  const devices = [{ id: 'd-a', name: 'Laptop', local: true }, { id: 'd-b', name: 'Desktop', skewMs: -600000 }];
  const acct = (source, status, time, value) => ({ source, id: source, status, lastGoodAtMs: time, asOfMs: source === 'codex' ? value : null, windows: [value] });
  const local = { version: 1, checkedAtMs: 2, accounts: [acct('claude', 'signed-out', 100, 1), acct('grok', 'ok', 500, 2), acct('codex', 'ok', 9999999, 700)] };
  const remote = { 'd-b': { accounts: [acct('claude', 'ok', 600200, 3), acct('grok', 'ok', 600400, 4), acct('codex', 'ok', 1, 600800)] } };
  const result = combineLimits(local, remote, devices);
  assert.equal(result.version, 1); assert.equal(result.accounts.length, 3);
  assert.deepEqual(result.accounts.map(a => a.device), ['Desktop', 'Laptop', 'Desktop']);
  assert.deepEqual(result.accounts.map(a => a.windows), [[3], [2], [600800]]);
});
test('Tailscale address detection checks CIDR boundaries and refuses public/LAN/wildcard addresses', () => {
  for (const ip of ['100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::12']) assert.equal(tailscaleAddress(ip), true);
  for (const ip of ['100.63.255.255', '100.128.0.1', '192.168.1.2', '0.0.0.0', '::', 'fd7a:115c:a1e1::1']) assert.equal(tailscaleAddress(ip), false);
  assert.equal(allowedAddress('::ffff:127.0.0.1'), true);
  assert.equal(detectTailscaleAddress({ lan: [{ address: '192.168.1.1' }], tail: [{ address: '100.64.2.3' }] }), '100.64.2.3');
  assert.equal(detectTailscaleAddress({}), null);
});
test('device CLI persists names, full collection retains remote history, and summary/API filter every surface', async t => {
  const root = workspace(t), f = machine(root, 'User Machine', 'd-local');
  const out = { write() {} }, dependencies = { env: f.env, home: f.home, now, execFile: fakeRegistry, stdout: out, stderr: out };
  assert.equal(runCommand(['device', '--name', 'New Machine Name'], dependencies), 0);
  const other = memory(t, 'd-other'); upsertRecord(other, record('remote', 50));
  withDb(f, db => { upsertRecord(db, record('local', 20)); applyRemoteChanges(db, 'd-other', localChanges(other)); });
  assert.equal(await runCommand(['collect', '--full', '--home', f.home, '--quiet'], dependencies), 0);
  withDb(f, db => {
    assert.equal(total(db).tokens, 50); assert.equal(localChanges(db).filter(c => c.op === 'delete').length, 1);
    upsertRecord(db, record('local-new', 30));
    db.prepare('INSERT INTO devices(id,name,local,skew_ms) VALUES(?,?,0,?)').run('d-other', 'Other Machine', 600000);
    const summary = buildSummary(db, { now }); assert.equal(summary.ranges.today.tokens, 80);
    assert.equal(summary.byDevice['d-local'].today.tokens, 30); assert.match(summary.warnings.join(' '), /Clock skew/);
    const ctx = { now, config: {} }, query = (route, s) => queryApi(db, '/api/' + route, new URLSearchParams(s), ctx);
    const range = 'from=2026-11-09&to=2026-11-10&device=d-local';
    assert.equal(query('summary', 'range=today&device=d-local').tokens, 30);
    assert.equal(query('daily', range)[0].tokens, 30);
    assert.equal(query('hourly', 'day=2026-11-09&device=d-local').reduce((s, r) => s + r.tokens, 0), 30);
    assert.equal(query('breakdown', range + '&by=device')[0].name, 'New Machine Name');
    assert.equal(query('sessions', range).total, 1);
    assert.equal(query('months', 'device=d-local')[0].tokens, 30);
    assert.equal(query('devices', '').length, 2);
    const account = query('accounts', 'from=2026-11-09&to=2026-11-10')[0];
    assert.equal(account.tokens, 80); assert.equal(account.byDevice['d-other'].tokens, 50);
    for (const route of ['summary', 'daily', 'hourly', 'breakdown', 'sessions', 'months', 'accounts'])
      assert.throws(() => query(route, 'device=bad%00value'), BadRequest);
  });
});
