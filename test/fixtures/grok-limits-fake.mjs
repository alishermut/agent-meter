import assert from 'node:assert/strict';
import readline from 'node:readline';

// Run with process.execPath in a temporary data directory, never the installed Grok.
assert.deepEqual(process.argv.slice(2), ['agent', 'stdio']);
const mode = process.env.GROK_FAKE_MODE;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let initialized = false, billing = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    assert.deepEqual(message, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    } });
    initialized = true;
    if (mode === 'timeout') continue;
    if (mode === 'init-auth') { send({ id: 1, error: { code: 401, message: 'Unauthorized' } }); continue; }
    send({ id: 1, result: {} });
  } else if (message.method === '_x.ai/billing') {
    assert.equal(initialized, true);
    assert.deepEqual(message, { jsonrpc: '2.0', id: 2, method: '_x.ai/billing', params: {} });
    billing = true;
    if (mode === 'auth') { send({ id: 2, error: { code: -32000, message: 'Please login' } }); continue; }
    send({ method: 'notification', params: {} });
    send({ id: 'agent-request', method: 'fs/read_text_file', params: {} });
  } else {
    assert.equal(billing, true);
    assert.deepEqual(message, { jsonrpc: '2.0', id: 'agent-request', error: { code: -32601, message: 'Method not found' } });
    send({ id: 2, result: { subscription_tier: 'SuperGrok', config: { creditUsagePercent: 42,
      currentPeriod: { type: 'WEEK', start: '2030-01-01T00:00:00Z', end: '2030-01-08T00:00:00Z' },
      prepaidBalance: { val: 1000 }, isUnifiedBillingUser: true } } });
  }
}
