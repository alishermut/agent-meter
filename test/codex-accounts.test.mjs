import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discoverCodex, discoverCodexHomes } from '../collector/parsers/codex.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { openDb } from '../collector/lib/db.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { planLabel } from '../collector/lib/limit-values.mjs';
import { runLimits } from '../collector/lib/limits.mjs';
import { appendLog } from '../collector/lib/cli.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { tempDir } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const ts = Date.parse('2030-01-02T10:00:00Z');
// A Codex session in the shape Codex writes it (turn_context, then token_count with usage and rate limits).
function session(file, { model, input, weeklyUsed, planType, at = ts }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { timestamp: new Date(at).toISOString(), type: 'turn_context', payload: { model } },
    { timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10 }, total_token_usage: { input_tokens: input } },
      rate_limits: { primary: { used_percent: weeklyUsed, window_minutes: 10080, resets_at: Math.floor(at / 1000) + 86400 }, secondary: null, plan_type: planType } } }
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
}
const name = id => `rollout-2030-01-02T10-00-00-${id}.jsonl`;

test('Each ~/.codex-<name> login is its own Codex account, the personal ~/.codex stays unnamed', t => {
  const home = tempDir(t);
  session(path.join(home, '.codex', 'sessions', '2030', '01', '02', name('00000000-0000-4000-8000-000000000001')), { model: 'gpt-6.1-sol', input: 100, weeklyUsed: 19, planType: 'prolite' });
  session(path.join(home, '.codex-work', 'sessions', '2030', '01', '02', name('00000000-0000-4000-8000-000000000002')), { model: 'gpt-6.2-sol', input: 40, weeklyUsed: 3, planType: 'self_serve_business_prolite' });
  fs.mkdirSync(path.join(home, '.codex-empty'));
  fs.writeFileSync(path.join(home, '.codex-notes'), 'a file, not a login');
  assert.deepEqual(discoverCodexHomes({ home, env: {} }).map(h => [path.basename(h.root), h.account]),
    [['.codex', ''], ['.codex-empty', 'codex-empty'], ['.codex-notes', 'codex-notes'], ['.codex-work', 'codex-work']]);
  const sources = discoverCodex({ home, env: {}, table });
  assert.equal(sources.length, 2); // folders without sessions add no source

  const data = path.join(home, 'data'); fs.mkdirSync(data);
  const db = openDb(path.join(data, 'usage.db'));
  try {
    assert.deepEqual(scanSources(db, sources).errors, []);
    assert.deepEqual(db.prepare('SELECT account, model, input FROM records ORDER BY account').all().map(r => ({ ...r })),
      [{ account: '', model: 'gpt-6.1-sol', input: 100 }, { account: 'codex-work', model: 'gpt-6.2-sol', input: 40 }]);
    const keys = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'codex_rate_limits%' ORDER BY key").all();
    assert.deepEqual(keys.map(k => [k.key, JSON.parse(k.value).windows[0].usedPercent]), [['codex_rate_limits', 19], ['codex_rate_limits:codex-work', 3]]);
    const tools = buildSummary(db, { now: ts + 60000, config: {} }).ranges.today.tools.map(tool => [tool.name, tool.tokens]);
    assert.deepEqual(tools, [['Codex', 110], ['Codex Work', 50]]);
  } finally { db.close(); }
});

test('Limits show a card per Codex login, named and with the plan in plain words', async t => {
  const home = tempDir(t), data = path.join(home, 'data');
  session(path.join(home, '.codex', 'sessions', name('00000000-0000-4000-8000-000000000001')), { model: 'm', input: 1, weeklyUsed: 19, planType: 'prolite' });
  session(path.join(home, '.codex-work', 'sessions', name('00000000-0000-4000-8000-000000000002')), { model: 'm', input: 1, weeklyUsed: 3, planType: 'self_serve_business_prolite' });
  fs.mkdirSync(data);
  const db = openDb(path.join(data, 'usage.db'));
  try { scanSources(db, discoverCodex({ home, env: {}, table })); } finally { db.close(); }
  const env = { AIUM_HOME: home, AIUM_DATA_DIR: data, USERPROFILE: home, PATH: '' };
  assert.equal(await runLimits({ home, env, appendLog, quiet: true, now: ts + 1000 }), 0);
  const cards = JSON.parse(fs.readFileSync(path.join(data, 'limits.json'), 'utf8')).accounts.filter(a => a.source === 'codex');
  assert.deepEqual(cards.map(c => [c.id, c.name, c.plan, c.asOfMs, c.windows.map(w => `${w.label} ${w.usedPercent}`)]), [
    ['codex', 'Codex', 'Pro Lite', ts, ['Weekly 19']],
    ['codex-work', 'Codex Work', 'Business Pro Lite', ts, ['Weekly 3']]]);
});

test('Plan labels', () => {
  assert.equal(planLabel('self_serve_business_prolite'), 'Business Pro Lite');
  assert.equal(planLabel('prolite'), 'Pro Lite');
  assert.equal(planLabel('Team'), 'Team');
  assert.equal(planLabel('some_new-plan'), 'Some New Plan');
  assert.equal(planLabel(null), '');
});
