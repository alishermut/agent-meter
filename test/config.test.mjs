import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, importAiusageAccounts } from '../collector/lib/config.mjs';
import { tempDir } from './helpers.mjs';

function environment(t) {
  const dir = tempDir(t), previous = process.env.AIUM_DATA_DIR;
  process.env.AIUM_DATA_DIR = path.join(dir, 'data');
  t.after(() => { if (previous === undefined) delete process.env.AIUM_DATA_DIR; else process.env.AIUM_DATA_DIR = previous; });
  return { dir, file: path.join(process.env.AIUM_DATA_DIR, 'config.json') };
}

test('loadConfig defaults are read-only, preserves options and validates supported objects', t => {
  const { dir, file } = environment(t);
  assert.deepEqual(loadConfig(), { claudeAccounts: {}, accountNames: {}, prices: {} });
  assert.equal(fs.existsSync(path.dirname(file)), false);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ claudeAccounts: { org: 'claude-code' }, accountNames: { 'claude-code': 'Main' }, prices: { custom: { input: 1 } }, other: 42 }));
  assert.equal(loadConfig().other, 42);
  assert.equal(loadConfig().claudeAccounts.org, 'claude-code');
  assert.equal(loadConfig().accountNames['claude-code'], 'Main');
  assert.equal(loadConfig().prices.custom.input, 1);
  for (const value of ['null', '[]', '{"claudeAccounts":[]}', '{"prices":null}', '{invalid']) {
    fs.writeFileSync(file, value);
    assert.throws(() => loadConfig());
  }
  assert.deepEqual(fs.readdirSync(dir), ['data']);
});

test('account import reads only the temporary legacy config and preserves ours; repeat import does not read legacy', t => {
  const { dir, file } = environment(t);
  const home = path.join(dir, 'home'), legacy = path.join(home, '.aiusage', 'config.json');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, JSON.stringify({ claudeAccounts: { org: 'claude-work' }, unrelated: 'not imported' }));
  const bytes = fs.readFileSync(legacy), mtime = fs.statSync(legacy).mtimeMs;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ prices: { custom: { input: 1 } }, accountNames: { 'claude-work': 'Work' }, option: true }));
  const config = importAiusageAccounts({ home });
  assert.equal(config.claudeAccounts.org, 'claude-work');
  assert.equal(config.prices.custom.input, 1);
  assert.equal(config.accountNames['claude-work'], 'Work');
  assert.equal(config.option, true);
  assert.equal(config.unrelated, undefined);
  assert.deepEqual(loadConfig(), config);
  assert.deepEqual(fs.readFileSync(legacy), bytes);
  assert.equal(fs.statSync(legacy).mtimeMs, mtime);
  assert.deepEqual(fs.readdirSync(path.dirname(legacy)), ['config.json']);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (input, ...args) => {
    assert.notEqual(input, legacy, 'do not inspect legacy config when our mapping is already populated');
    return read(input, ...args);
  });
  assert.deepEqual(importAiusageAccounts({ home }), config);
});

test('missing, empty and malformed legacy mappings do not create our data; explicit home is required', t => {
  const { dir, file } = environment(t), home = path.join(dir, 'home');
  assert.deepEqual(importAiusageAccounts({ home }).claudeAccounts, {});
  fs.mkdirSync(path.join(home, '.aiusage'), { recursive: true });
  for (const value of ['{}', '{"claudeAccounts":{}}', '{invalid', '{"claudeAccounts":[]}']) {
    fs.writeFileSync(path.join(home, '.aiusage', 'config.json'), value);
    assert.deepEqual(importAiusageAccounts({ home }).claudeAccounts, {});
    assert.equal(fs.existsSync(file), false);
  }
  assert.throws(() => importAiusageAccounts({}), /explicit home/);
});
