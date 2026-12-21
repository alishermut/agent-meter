import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSummary } from '../collector/lib/summary.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function directory(t) {
  const dir = fs.mkdtempSync(path.join(root, '.summary-retry-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('summary replacement tolerates extended transient contention and preserves the old JSON until replacement', t => {
  const dir = directory(t), file = path.join(dir, 'summary.json');
  writeSummary(file, { generation: 'old' });
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  t.mock.method(fs, 'renameSync', (from, to) => {
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { generation: 'old' });
    if (++attempts <= 40) {
      throw Object.assign(new Error('reader temporarily holds the destination'), { code: attempts % 2 ? 'EPERM' : 'EBUSY' });
    }
    return rename(from, to);
  });
  writeSummary(file, { generation: 'new' });
  assert.equal(attempts, 41);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { generation: 'new' });
  assert.deepEqual(fs.readdirSync(dir), ['summary.json']);
});

test('persistent summary contention has a finite deadline, preserves old JSON and cleans the temporary file', t => {
  const dir = directory(t), file = path.join(dir, 'summary.json');
  writeSummary(file, { generation: 'old' });
  let elapsed = 0, waits = 0;
  const blocked = Object.assign(new Error('destination remains busy'), { code: 'EPERM' });
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Atomics, 'wait', (_array, _index, _value, timeout) => {
    assert.ok(Number.isFinite(timeout) && timeout > 0 && timeout <= 101);
    elapsed += timeout; waits++;
    return 'timed-out';
  });
  t.mock.method(fs, 'renameSync', () => { throw blocked; });
  assert.throws(() => writeSummary(file, { generation: 'new' }), error => error === blocked);
  assert.ok(waits > 0);
  assert.ok(elapsed >= 1000 && elapsed <= 10000, 'retry time stays bounded to a few seconds');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { generation: 'old' });
  assert.deepEqual(fs.readdirSync(dir), ['summary.json']);
});

test('summary replacement reports non-transient errors immediately without waiting', t => {
  const dir = directory(t), file = path.join(dir, 'summary.json');
  writeSummary(file, { generation: 'old' });
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  t.mock.method(fs, 'renameSync', () => { throw denied; });
  const wait = t.mock.method(Atomics, 'wait');
  assert.throws(() => writeSummary(file, { generation: 'new' }), error => error === denied);
  assert.equal(wait.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { generation: 'old' });
  assert.deepEqual(fs.readdirSync(dir), ['summary.json']);
});
