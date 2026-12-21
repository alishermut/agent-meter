import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lockIsActive, acquireLock, lockStaleMs } from '../collector/lib/reader.mjs';

test('lockIsActive mirrors acquireLock without acquiring or removing anything', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aium-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'collector.lock');
  assert.equal(lockIsActive(file), false, 'missing');
  const lock = acquireLock(file);
  assert.equal(lockIsActive(file), true);
  assert.equal(lockIsActive(file, { now: Date.now() + lockStaleMs + 1000 }), false, 'no heartbeat for staleMs');
  assert.ok(fs.existsSync(file), 'a stale lock is left for acquireLock to reclaim');
  lock.releaseLock();
  assert.equal(lockIsActive(file), false);
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 31 - 2, startedAt: Date.now() }));
  assert.equal(lockIsActive(file), false, 'dead owner');
  assert.ok(fs.existsSync(file));
});
