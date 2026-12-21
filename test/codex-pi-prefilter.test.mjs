import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexParser } from '../collector/parsers/codex.mjs';
import { createPiParser } from '../collector/parsers/pi.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';

const table = loadPrices({ overrides: {} });
const ctx = { identity: 'id', lineNo: 3, now: 1700000000000, file: '/x/session.jsonl' };

// Count JSON.parse calls made while `run` executes, to show the prefilter avoids parsing at all.
function parsesDuring(run) {
  const original = JSON.parse; let calls = 0;
  JSON.parse = (...args) => { calls++; return original.apply(JSON, args); };
  try { const value = run(); return { calls, value }; } finally { JSON.parse = original; }
}

test('Codex skips JSON.parse for lines without turn_context, token_count or a backslash-u escape', () => {
  const parser = createCodexParser({ table });
  const state = parser.initState(), before = structuredClone(state);
  const huge = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(2_000_000) } });
  const lines = [huge, '{"type":"event_msg","payload":{"type":"agent_message","message":"hi"}}',
    '{"type":"session_meta","payload":{"model":"gpt-x"}}', '{"model":"m","turn_contexts":1}', 'not json', '', 'null'];
  for (const line of lines) {
    const { calls, value } = parsesDuring(() => parser.parseLine(line, state, ctx));
    assert.deepEqual(value, []); assert.deepEqual(state, before, 'state is untouched');
    if (line !== 'null' && line !== 'not json' && line !== '') assert.equal(calls, 0, 'irrelevant line is not parsed');
  }
  assert.equal(parsesDuring(() => parser.parseLine('{"type":"turn_context","payload":{}}', state, ctx)).calls, 1, 'control: relevant lines parse');
});

test('Codex still handles every relevant spelling, including escaped keys and values', () => {
  const parser = createCodexParser({ table }), state = parser.initState();
  const model = (type, name) => `{"type":${type},"payload":{"type":${type},"model":"${name}"}}`;
  parser.parseLine(model('"turn_context"', 'm-plain'), state, ctx); assert.equal(state.currentModel, 'm-plain');
  parser.parseLine(model('"turn\\u005fcontext"', 'm-escaped'), state, ctx); assert.equal(state.currentModel, 'm-escaped');
  parser.parseLine('{"type":"turn_context","payload":{"mod\\u0065l":"m-key"}}', state, ctx); assert.equal(state.currentModel, 'm-key');
  const usage = '"last_token_usage":{"input_tokens":5,"output_tokens":2}';
  const plain = parser.parseLine(`{"type":"event_msg","timestamp":1700000000000,"payload":{"type":"token_count",${usage}}}`, state, ctx);
  const escaped = parser.parseLine(`{"type":"event_msg","timestamp":1700000000000,"payload":{"type":"token\\u005fcount",${usage}}}`, state, ctx);
  const escapedKey = parser.parseLine(`{"type":"event_msg","timestamp":1700000000000,"payload":{"type":"token_count","last_token_\\u0075sage":{"input_tokens":5,"output_tokens":2}}}`, state, ctx);
  assert.equal(plain.length, 1); assert.equal(plain[0].input, 5); assert.equal(plain[0].model, 'm-key');
  assert.deepEqual(escaped, plain); assert.deepEqual(escapedKey, plain);
});

test('Pi skips JSON.parse for lines without assistant or a backslash-u escape', () => {
  const parser = createPiParser({ table }), state = parser.initState();
  const huge = JSON.stringify({ message: { role: 'toolResult', content: 'x'.repeat(2_000_000), usage: { input_tokens: 5 } } });
  for (const line of [huge, '{"role":"user","usage":{"input_tokens":5}}', '{"type":"context.append_loop_event","event":{"role":"user"}}']) {
    const { calls, value } = parsesDuring(() => parser.parseLine(line, state, ctx));
    assert.deepEqual(value, []); assert.equal(calls, 0);
  }
  assert.deepEqual(state, {});
  assert.equal(parsesDuring(() => parser.parseLine('{"role":"assistant"}', state, ctx)).calls, 1, 'control: relevant lines parse');
});

test('Pi still records plain, wrapped and escaped assistant lines', () => {
  const parser = createPiParser({ table }), state = parser.initState();
  const usage = { input_tokens: 5, output_tokens: 2 };
  const plain = parser.parseLine(JSON.stringify({ timestamp: 1700000000000, message: { role: 'assistant', model: 'm', usage } }), state, ctx);
  const wrapped = parser.parseLine(JSON.stringify({ type: 'context.append_loop_event', time: 1700000000000, event: { role: 'assistant', model: 'm', usage } }), state, ctx);
  const escaped = parser.parseLine('{"timestamp":1700000000000,"message":{"role":"assist\\u0061nt","model":"m","usage":{"input_tokens":5,"output_tokens":2}}}', state, ctx);
  for (const result of [plain, wrapped, escaped]) { assert.equal(result.length, 1); assert.equal(result[0].input, 5); assert.equal(result[0].model, 'm'); }
});
