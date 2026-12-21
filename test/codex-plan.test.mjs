import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discoverCodex, rereadCodexForPlanAccounts } from '../collector/parsers/codex.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { openDb } from '../collector/lib/db.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { loadConfig } from '../collector/lib/config.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { tempDir } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const ts = Date.parse('2030-01-02T10:00:00Z');
const business = 'self_serve_business_prolite';
// One Codex Desktop session that switches from the personal to the company account, then a token_count without
// rate limits (it keeps the last plan).
function session(home) {
  const file = path.join(home, '.codex', 'sessions', '2030', '01', '02', 'rollout-2030-01-02T10-00-00-00000000-0000-4000-8000-000000000001.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let total = 0;
  const count = (input, plan, used, at) => {
    total += input;
    return { timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { input_tokens: input, output_tokens: 1 }, total_token_usage: { input_tokens: total } },
      ...(plan ? { rate_limits: { primary: { used_percent: used, window_minutes: 10080, resets_at: Math.floor(at / 1000) + 3600 }, plan_type: plan } } : {}) } };
  };
  fs.writeFileSync(file, [
    { timestamp: new Date(ts).toISOString(), type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    count(100, 'prolite', 19, ts), count(40, business, 64, ts + 1000), count(5, null, 0, ts + 2000)
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  return file;
}
const records = db => db.prepare('SELECT id, account, input FROM records ORDER BY input DESC').all().map(r => ({ ...r }));

test('Each Codex event counts for the account of its plan; limits split the same way', t => {
  const home = tempDir(t); session(home);
  const db = openDb(path.join(home, 'usage.db'));
  try {
    const config = { codexPlanAccounts: { [business]: 'codex-work' } };
    assert.deepEqual(scanSources(db, discoverCodex({ home, env: {}, table, config })).errors, []);
    assert.deepEqual(records(db).map(r => [r.account, r.input]), [['', 100], ['codex-work', 40], ['codex-work', 5]]);
    const limits = Object.fromEntries(db.prepare("SELECT key, value FROM meta WHERE key LIKE 'codex_rate_limits%'").all()
      .map(r => [r.key, JSON.parse(r.value)]));
    assert.deepEqual(Object.keys(limits).sort(), ['codex_rate_limits', 'codex_rate_limits:codex-work']);
    assert.equal(limits.codex_rate_limits.planType, 'prolite');
    assert.equal(limits.codex_rate_limits.windows[0].usedPercent, 19);
    assert.equal(limits['codex_rate_limits:codex-work'].windows[0].usedPercent, 64);
    const tools = buildSummary(db, { now: ts + 60000, config: {} }).ranges.today.tools.map(tool => [tool.name, tool.tokens]);
    assert.deepEqual(tools, [['Codex', 101], ['Codex Work', 47]]);
  } finally { db.close(); }
});

test('A new plan mapping re-reads Codex history once: same records, new accounts, nothing doubled', t => {
  const home = tempDir(t); session(home);
  const db = openDb(path.join(home, 'usage.db'));
  try {
    scanSources(db, discoverCodex({ home, env: {}, table, config: {} }));
    const before = records(db);
    assert.deepEqual(before.map(r => r.account), ['', '', '']);
    assert.equal(rereadCodexForPlanAccounts(db, {}), false); // nothing changed yet
    const config = { codexPlanAccounts: { [business]: 'codex-work' } };
    assert.equal(rereadCodexForPlanAccounts(db, config), true);
    assert.deepEqual(scanSources(db, discoverCodex({ home, env: {}, table, config })).errors, []);
    const after = records(db);
    assert.deepEqual(after.map(r => r.id), before.map(r => r.id));
    assert.deepEqual(after.map(r => r.account), ['', 'codex-work', 'codex-work']);
    assert.equal(rereadCodexForPlanAccounts(db, config), false); // once only
    // The daily totals follow the records.
    const daily = db.prepare("SELECT account, SUM(input) AS input FROM daily WHERE tool='codex' GROUP BY account ORDER BY account").all().map(r => [r.account, r.input]);
    assert.deepEqual(daily, [['', 100], ['codex-work', 45]]);
  } finally { db.close(); }
});

test('codexPlanAccounts must map plan types to account ids', t => {
  const data = tempDir(t), env = { AIUM_DATA_DIR: data };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ codexPlanAccounts: { [business]: 'codex-work' } }));
  assert.deepEqual(loadConfig({ env }).codexPlanAccounts, { [business]: 'codex-work' });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ codexPlanAccounts: { [business]: 7 } }));
  assert.throws(() => loadConfig({ env }), /codexPlanAccounts/);
});

// The personal account reports no credits; a company account does, and a new one first reports plan "pro".
function creditsSession(home) {
  const file = path.join(home, '.codex', 'sessions', '2030', '01', '02', 'rollout-2030-01-02T10-00-00-00000000-0000-4000-8000-000000000002.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let total = 0;
  const count = (input, plan, hasCredits, used, at, reset) => {
    total += input;
    return { timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { input_tokens: input, output_tokens: 1 }, total_token_usage: { input_tokens: total } },
      rate_limits: { primary: { used_percent: used, window_minutes: 10080, resets_at: reset }, plan_type: plan,
        credits: { has_credits: hasCredits, unlimited: false, balance: hasCredits ? null : '0' } } } };
  };
  fs.writeFileSync(file, [
    { timestamp: new Date(ts).toISOString(), type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    count(100, 'pro', false, 97, ts, 1000), count(30, 'pro', true, 2, ts + 1000, 2000), count(40, business, true, 59, ts + 2000, 2000)
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
}

test('codexCreditsAccount takes unmapped events with company credits; the personal card keeps its own limits', t => {
  const home = tempDir(t); creditsSession(home);
  const db = openDb(path.join(home, 'usage.db'));
  try {
    const config = { codexPlanAccounts: { [business]: 'codex-work' }, codexCreditsAccount: 'codex-work' };
    assert.deepEqual(scanSources(db, discoverCodex({ home, env: {}, table, config })).errors, []);
    assert.deepEqual(records(db).map(r => [r.account, r.input]), [['', 100], ['codex-work', 40], ['codex-work', 30]]);
    const limits = Object.fromEntries(db.prepare("SELECT key, value FROM meta WHERE key LIKE 'codex_rate_limits%'").all()
      .map(r => [r.key, JSON.parse(r.value)]));
    assert.equal(limits.codex_rate_limits.windows[0].usedPercent, 97);
    assert.equal(limits.codex_rate_limits.windows[0].resetsAtMs, 1000000);
    assert.equal(limits['codex_rate_limits:codex-work'].windows[0].usedPercent, 59);
  } finally { db.close(); }
});

test('Without codexCreditsAccount, events with credits keep the plan rule; setting it re-reads once', t => {
  const home = tempDir(t); creditsSession(home);
  const db = openDb(path.join(home, 'usage.db'));
  try {
    const plans = { codexPlanAccounts: { [business]: 'codex-work' } };
    rereadCodexForPlanAccounts(db, plans);
    scanSources(db, discoverCodex({ home, env: {}, table, config: plans }));
    assert.deepEqual(records(db).map(r => r.account), ['', 'codex-work', '']);
    assert.equal(rereadCodexForPlanAccounts(db, plans), false); // the stored value is unchanged without the new setting
    const config = { ...plans, codexCreditsAccount: 'codex-work' };
    assert.equal(rereadCodexForPlanAccounts(db, config), true);
    scanSources(db, discoverCodex({ home, env: {}, table, config }));
    assert.deepEqual(records(db).map(r => r.account), ['', 'codex-work', 'codex-work']);
    assert.equal(rereadCodexForPlanAccounts(db, config), false);
  } finally { db.close(); }
});

// The second company account in its own folder: same plan as the first one, with company credits.
function folderSession(home, folder, input, used, at) {
  // Codex names each session file by a unique id; take one from the input so no two test sessions share it.
  const file = path.join(home, folder, 'sessions', '2030', '01', '02', `rollout-2030-01-02T10-00-00-00000000-0000-4000-8000-0000000000${input}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { timestamp: new Date(at).toISOString(), type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    { timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { input_tokens: input, output_tokens: 1 }, total_token_usage: { input_tokens: input } },
      rate_limits: { primary: { used_percent: used, window_minutes: 10080, resets_at: 5000 }, plan_type: business,
        credits: { has_credits: true, unlimited: false, balance: null } } } }
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
}

test('A ~/.codex-<name> login keeps its folder account even when its plan is mapped; the personal login still follows the plan', t => {
  const home = tempDir(t); session(home);
  folderSession(home, '.codex-work', 21, 100, ts + 3000); // newer than the mapped personal event (64%)
  folderSession(home, '.codex-work-2', 32, 0, ts + 5000); // newer, so the old rule overwrote Codex Work's card
  const db = openDb(path.join(home, 'usage.db'));
  try {
    const config = { codexPlanAccounts: { [business]: 'codex-work' }, codexCreditsAccount: 'codex-work' };
    assert.deepEqual(scanSources(db, discoverCodex({ home, env: {}, table, config })).errors, []);
    assert.deepEqual(records(db).map(r => [r.account, r.input]),
      [['', 100], ['codex-work', 40], ['codex-work-2', 32], ['codex-work', 21], ['codex-work', 5]]);
    const limits = Object.fromEntries(db.prepare("SELECT key, value FROM meta WHERE key LIKE 'codex_rate_limits%'").all()
      .map(r => [r.key, JSON.parse(r.value).windows[0].usedPercent]));
    assert.deepEqual(limits, { codex_rate_limits: 19, 'codex_rate_limits:codex-work': 100, 'codex_rate_limits:codex-work-2': 0 });
    const tools = buildSummary(db, { now: ts + 60000, config: {} }).ranges.today.tools.map(tool => tool.name).sort();
    assert.deepEqual(tools, ['Codex', 'Codex Work', 'Codex Work 2']);
  } finally { db.close(); }
});

test('An install that read a company folder under a plan mapping re-reads once with folder accounts', t => {
  const home = tempDir(t);
  folderSession(home, '.codex-work-2', 32, 0, ts);
  const db = openDb(path.join(home, 'usage.db'));
  try {
    const config = { codexPlanAccounts: { [business]: 'codex-work' } };
    // What 1.10.1 stored after reading with this mapping.
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('codex_plan_accounts',?)").run(JSON.stringify(config.codexPlanAccounts));
    assert.equal(rereadCodexForPlanAccounts(db, config), true);
    scanSources(db, discoverCodex({ home, env: {}, table, config }));
    assert.deepEqual(records(db).map(r => r.account), ['codex-work-2']);
    assert.equal(rereadCodexForPlanAccounts(db, config), false); // once only
    assert.equal(rereadCodexForPlanAccounts(db, {}), true); // dropping the mapping still re-reads, as before
  } finally { db.close(); }
});

test('codexCreditsAccount must be an account id', t => {
  const data = tempDir(t), env = { AIUM_DATA_DIR: data };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ codexCreditsAccount: 'codex-work' }));
  assert.equal(loadConfig({ env }).codexCreditsAccount, 'codex-work');
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ codexCreditsAccount: true }));
  assert.throws(() => loadConfig({ env }), /codexCreditsAccount/);
});
