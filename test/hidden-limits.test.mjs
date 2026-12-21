import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runLimits } from '../collector/lib/limits.mjs';
import { combineLimits } from '../collector/lib/sync.mjs';
import { loadConfig } from '../collector/lib/config.mjs';
import { appendLog } from '../collector/lib/cli.mjs';
import { tempDir } from './helpers.mjs';

test('hiddenLimits hides a Claude card and skips its check', async t => {
  const home = tempDir(t), data = path.join(home, 'data');
  for (const folder of ['.claude', '.claude-global', '.claude-work']) fs.mkdirSync(path.join(home, folder, 'projects'), { recursive: true });
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ hiddenLimits: ['claude-global'] }));
  const env = { AIUM_HOME: home, AIUM_DATA_DIR: data, USERPROFILE: home, PATH: '' };
  const checked = [];
  const check = async folder => { checked.push(path.basename(folder)); return { status: 'ok', message: '', plan: 'Max', windows: [] }; };
  assert.equal(await runLimits({ home, env, appendLog, quiet: true, now: 1000, check }), 0);
  assert.deepEqual(checked.sort(), ['.claude', '.claude-work']);
  const ids = JSON.parse(fs.readFileSync(path.join(data, 'limits.json'), 'utf8')).accounts.map(a => a.id);
  assert.ok(!ids.includes('claude-global'));
  assert.deepEqual(ids.filter(id => id.startsWith('claude')).sort(), ['claude-code', 'claude-work']);
});

test('A hidden card reported by another machine is dropped too, aliases included', () => {
  const card = (id, source = 'claude') => ({ id, source, status: 'ok', lastGoodAtMs: 1, windows: [] });
  const merged = combineLimits({ version: 1, accounts: [card('claude-code')] },
    { b: { accounts: [card('claude-globex'), card('grok', 'grok')] } },
    [{ id: 'a', name: 'Desktop', local: true }, { id: 'b', name: 'Laptop' }],
    { hiddenLimits: ['claude-global'], accountAliases: { 'claude-globex': 'claude-global' } });
  assert.deepEqual(merged.accounts.map(a => a.id), ['claude-code', 'grok']);
});

test('hiddenLimits must be a list of ids', t => {
  const data = tempDir(t), env = { AIUM_DATA_DIR: data };
  assert.equal(loadConfig({ env }).hiddenLimits, undefined);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ hiddenLimits: 'claude-global' }));
  assert.throws(() => loadConfig({ env }), /hiddenLimits/);
});
