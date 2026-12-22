import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalAccount } from '../collector/lib/config.mjs';
import { upsertRecord, withTransaction, byTool } from '../collector/lib/db.mjs';
import { remapAliases, combineLimits, localChanges } from '../collector/lib/sync.mjs';
import { machine, withDb, now, fakeRegistry, record } from './sync-helpers.mjs';

// The laptop tags Globex and Acme by organization (claude-globex, claude-acme); the desktop has no
// organization lines and tags them by folder (claude-global, claude-work). Aliases make them one account.
const aliases = { 'claude-globex': 'claude-global', 'claude-acme': 'claude-work' };
const names = { 'claude-code': 'Claude Personal', 'claude-global': 'Claude Global', 'claude-work': 'Claude Work' };

test('canonicalAccount follows alias chains, leaves unknown ids alone and stops on cycles', () => {
  const config = { accountAliases: { a: 'b', b: 'c', x: 'y', y: 'x' } };
  assert.equal(canonicalAccount(config, 'a'), 'c');
  assert.equal(canonicalAccount(config, 'claude-code'), 'claude-code');
  assert.ok(['x', 'y'].includes(canonicalAccount(config, 'x')));
  assert.equal(canonicalAccount({}, 'claude-acme'), 'claude-acme');
});

test('combineLimits merges an aliased id from another machine and names it from the shared names', () => {
  const config = { accountAliases: aliases, accountNames: names };
  const local = { version: 1, checkedAtMs: 0, accounts: [{ id: 'claude-work', name: 'Claude Work', source: 'claude', status: 'ok',
    lastGoodAtMs: 1000, windows: [{ id: 'weekly', usedPercent: 9 }] }] };
  const remote = { 'd-desk': { version: 1, accounts: [{ id: 'claude-acme', name: 'Claude (Acme)', source: 'claude', status: 'ok',
    lastGoodAtMs: 5000, windows: [{ id: 'weekly', usedPercent: 12 }] }] } };
  const devices = [{ id: 'd-lap', name: 'Laptop', local: true }, { id: 'd-desk', name: 'Desktop', skewMs: 0 }];
  const combined = combineLimits(local, remote, devices, config);
  assert.equal(combined.accounts.length, 1);
  assert.equal(combined.accounts[0].id, 'claude-work');
  assert.equal(combined.accounts[0].name, 'Claude Work');
  assert.equal(combined.accounts[0].windows[0].usedPercent, 12, 'the fresher value wins');
});

