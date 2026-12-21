import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, upsertRecord } from '../collector/lib/db.mjs';
import { tempDir, node, root } from './helpers.mjs';

test('paths honor AIUM_DATA_DIR, LOCALAPPDATA and home fallback, and only ensureDataDir creates directories', t => {
  const dir = tempDir(t);
  const pathsUrl = pathToFileURL(path.join(root, 'collector', 'lib', 'paths.mjs')).href;
  for (const mode of ['override', 'local', 'home']) {
    const expected = mode === 'override' ? path.join(dir, 'custom') : mode === 'local'
      ? path.join(dir, 'local', 'AIUsageMetrics') : path.join(dir, 'AppData', 'Local', 'AIUsageMetrics');
    const env = { AIUM_DATA_DIR: mode === 'override' ? expected : '', LOCALAPPDATA: mode === 'local' ? path.join(dir, 'local') : '',
      USERPROFILE: dir, HOME: dir };
    const script = `import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path';
      import * as p from ${JSON.stringify(pathsUrl)};
      const expected = ${JSON.stringify(expected)};
      assert.equal(p.dataDir(), expected);
      for (const [fn, name] of Object.entries({dbPath:'usage.db',summaryPath:'summary.json',configPath:'config.json',lockPath:'collector.lock',logPath:'collector.log'})) {
        assert.equal(p[fn](), path.join(expected, name));
      }
      assert.equal(fs.existsSync(expected), false);
      p.ensureDataDir(); p.ensureDataDir(); assert.equal(fs.existsSync(expected), true);`;
    const result = node(['--input-type=module', '-e', script], env);
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
  }
});

test('CLI init and reprice use only a temporary AIUM_DATA_DIR and load config overrides', t => {
  const dir = tempDir(t);
  const env = { AIUM_DATA_DIR: dir };
  let result = node(['collector/collector.mjs', 'init'], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const file = path.join(dir, 'usage.db');
  assert.equal(result.stdout.trim(), file);
  assert.ok(fs.existsSync(file));
  let db = openDb(file);
  try {
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM prices').get().n > 0);
    upsertRecord(db, { id: 'r', ts_ms: Date.now(), tool: 'codex', model: 'gpt-6.1-sol', session_id: 's', input: 1e6 });
  } finally { db.close(); }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ prices: { 'gpt-6.1-sol': { input: 7 } } }));
  result = node(['collector/collector.mjs', 'reprice'], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Repriced 1 records/);
  assert.equal(result.stderr, '');
  db = openDb(file);
  try {
    assert.equal(db.prepare('SELECT cost_usd FROM records').get().cost_usd, 7);
    assert.equal(db.prepare('SELECT cost_usd FROM daily').get().cost_usd, 7);
    assert.equal(db.prepare("SELECT input FROM prices WHERE model_key='gpt-6.1-sol'").get().input, 7);
  } finally { db.close(); }
  result = node(['collector/collector.mjs', 'init'], env);
  assert.equal(result.status, 0, result.stderr);
});

test('unknown commands exit 2 without creating data; implemented commands use an explicit temporary home; malformed config exits 1', async t => {
  const { child } = await import('./m7-helpers.mjs');
  const invoke = (args, env) => child(t, args, { ...process.env, ...env });
  const dir = tempDir(t);
  const absent = path.join(dir, 'absent');
  for (const args of [['anything']]) {
    const result = invoke(['collector/collector.mjs', ...args], { AIUM_DATA_DIR: absent });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /not implemented yet \(M7\)/);
  }
  assert.equal(fs.existsSync(absent), false);
  for (const args of [[], ['collect'], ['status']]) {
    const result = invoke(['collector/collector.mjs', ...args, '--home', dir], {
      AIUM_DATA_DIR: absent, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: ''
    });
    assert.equal(result.status, 0, result.stderr);
  }
  fs.writeFileSync(path.join(dir, 'config.json'), '{broken');
  const result = invoke(['collector/collector.mjs', 'init'], { AIUM_DATA_DIR: dir });
  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(path.join(dir, 'usage.db')), false);
});
