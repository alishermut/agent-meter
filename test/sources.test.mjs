import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allSources } from '../collector/sources.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { compareDatabases } from '../scripts/parity.mjs';
import { tempDir, tempDb } from './helpers.mjs';

const prices = loadPrices({ overrides: {} }), timestamp = 1791633600000;
function write(file, rows) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n'); }

test('allSources yields fixed tool order and parsed fixtures match an independent four-tool reference', t => {
  const home = tempDir(t), { db, file: ours } = tempDb(t);
  write(path.join(home, '.pi', 'agent', 'sessions', 'pi-session.jsonl'), [{ role: 'assistant', timestamp, model: 'gpt-6.1-sol',
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40, reasoning_tokens: 3 } } }]);
  write(path.join(home, '.grok', 'sessions', 'grok-session', 'events.jsonl'), [{ timestamp, params: { sessionId: 'grok-session',
    update: { sessionUpdate: 'turn_completed', prompt_id: 'prompt', usage: { inputTokens: 100, cachedReadTokens: 40,
      cacheCreationTokens: 10, outputTokens: 20, modelUsage: { 'grok-4.7': {} }, costUsdTicks: 50000000 } } } }]);
  write(path.join(home, '.codex', 'sessions', 'codex-session.jsonl'), [
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', last_token_usage: { input_tokens: 100,
      cached_input_tokens: 40, cache_write_input_tokens: 10, output_tokens: 20, reasoning_output_tokens: 7 } } }
  ]);
  write(path.join(home, '.claude', 'projects', 'claude-session.jsonl'), [{ timestamp, sessionId: 'claude-session', message: {
    id: 'claude-reference', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 } } }]);
  const sources = allSources({ home, env: {}, config: {}, prices });
  assert.deepEqual(sources.map(source => source.tool), ['claude', 'codex', 'grok', 'pi']);
  assert.deepEqual(scanSources(db, sources).errors, []);
  const ref = path.join(tempDir(t), 'reference.db'), reference = new DatabaseSync(ref);
  try {
    reference.exec(`CREATE TABLE records(ts INTEGER,tool TEXT,session_id TEXT,input_tokens INTEGER,
      output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,thinking_tokens INTEGER,cost REAL)`);
    const insert = reference.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?)');
    insert.run(timestamp, 'claude-code', 'claude-session', 100, 10, 0, 0, 0, 0.0006);
    insert.run(timestamp, 'codex', 'codex-session', 50, 20, 40, 10, 7, 0.000304);
    insert.run(timestamp, 'grok', 'grok-session', 50, 20, 40, 10, 0, 0.005);
    insert.run(timestamp, 'pi', 'pi-session', 60, 20, 40, 0, 3, 0.000354);
  } finally { reference.close(); }
  const report = compareDatabases({ ours, ref });
  assert.deepEqual(report.internalErrors, []);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.rows.length, 4);
});

test('allSources honors injected roots, requires home and can return no sources', t => {
  const home = tempDir(t), custom = path.join(home, 'custom');
  assert.deepEqual(allSources({ home, env: {}, config: {}, prices }), []);
  for (const tool of ['claude', 'codex', 'grok', 'pi']) {
    const directory = tool === 'claude' ? 'projects' : 'sessions';
    write(path.join(custom, tool, directory, 'file.jsonl'), []);
  }
  const env = { CLAUDE_CONFIG_DIR: path.join(custom, 'claude'), CODEX_HOME: path.join(custom, 'codex'),
    GROK_HOME: path.join(custom, 'grok'), PI_CODING_AGENT_DIR: path.join(custom, 'pi') };
  assert.deepEqual(allSources({ home, env, config: {}, prices }).map(source => source.tool), ['claude', 'codex', 'grok', 'pi']);
  assert.throws(() => allSources({ config: {}, prices }), /explicit home/);
});
