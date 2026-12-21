import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../collector/lib/cli.mjs';
import { m7Fixture, child } from './m7-helpers.mjs';

test('node:test collect refuses implicit home discovery before creating data', t => {
  const f = m7Fixture(t);
  const env = { ...f.env, NODE_TEST_CONTEXT: 'child-v8', AIUM_HOME: '' };
  for (const args of [[], ['collect'], ['collect', '--full']]) {
    const result = child(t, ['collector/collector.mjs', ...args], env);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /requires --home <dir> or AIUM_HOME/);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(f.data), false);
  }
});

test('node:test collect accepts explicit CLI or environment homes and CLI takes precedence', t => {
  const f = m7Fixture(t);
  const env = { ...f.env, NODE_TEST_CONTEXT: 'child-v8', AIUM_HOME: f.home };
  const project = path.join(f.home, '.claude', 'projects');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'usage.jsonl'), JSON.stringify({ timestamp: Date.now(),
    message: { id: 'safe-home', model: 'claude-opus-5-5', usage: { input_tokens: 10 } } }) + '\n');
  const first = child(t, ['collector/collector.mjs'], env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).recordsUpserted, 1);
  const empty = path.join(f.home, 'empty');
  fs.mkdirSync(empty);
  const second = child(t, ['collector/collector.mjs', 'collect', '--home', empty], env);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).filesSeen, 0);
});

test('in-process callers can inject a safe home without changing the process environment', t => {
  const f = m7Fixture(t);
  const env = { ...f.env, NODE_TEST_CONTEXT: 'child-v8', AIUM_HOME: '' };
  let stderr = '';
  const output = { write() {} }, errors = { write(text) { stderr += text; } };
  assert.equal(runCommand(['collect'], { env, stdout: output, stderr: errors }), 3);
  assert.equal(runCommand(['collect'], { env, home: undefined, stdout: output, stderr: errors }), 3);
  assert.match(stderr, /refusing to scan the real home/);
  assert.equal(fs.existsSync(f.data), false);
  assert.equal(runCommand(['collect'], { env, home: f.home, stdout: output, stderr: errors }), 0);
});
