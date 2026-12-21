import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { m7Fixture, child } from './m7-helpers.mjs';

test('collector heap settings still accept a complete 32 MiB Claude JSON line', t => {
  const f = m7Fixture(t), project = path.join(f.home, '.claude', 'projects');
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, 'large.jsonl'), fd = fs.openSync(file, 'w');
  const prefix = '{"type":"progress","padding":"', suffix = '"}\n';
  try {
    fs.writeSync(fd, prefix);
    fs.writeSync(fd, Buffer.alloc(32 * 1048576 - prefix.length - suffix.length + 1, 120));
    fs.writeSync(fd, suffix);
    fs.writeSync(fd, JSON.stringify({ timestamp: Date.now(), message: { id: 'after-large-line',
      model: 'claude-opus-5-5', usage: { input_tokens: 10 } } }) + '\n');
  } finally { fs.closeSync(fd); }
  const result = child(t, ['collector/collector.mjs', 'collect', '--home', f.home], f.env);
  assert.equal(result.status, 0, result.stderr);
  const run = JSON.parse(result.stdout);
  assert.deepEqual(run.errors, []);
  assert.equal(run.linesParsed, 2);
  assert.equal(run.recordsUpserted, 1);
});
