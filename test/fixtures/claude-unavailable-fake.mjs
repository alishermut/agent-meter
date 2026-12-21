import readline from 'node:readline';

// An isolated control-protocol agent. No installed Claude or login files are used.
const mode = process.argv[2];
let initialized = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type !== 'control_request') process.exit(2);
  let response;
  if (!initialized && message.request_id === 'init' && message.request.subtype === 'initialize') {
    initialized = true;
    response = {};
  } else if (initialized && message.request_id === 'usage' && message.request.subtype === 'get_usage' && message.request.skip_behaviors === true) {
    response = { subscription_type: null, rate_limits: null, rate_limits_available: false, ignored: 'fixture-body-must-be-discarded' };
    if (mode === 'good') response = { subscription_type: 'max', rate_limits: { seven_day: { utilization: 2 } } };
    if (mode === 'null') delete response.rate_limits_available;
    if (mode === 'absent') { delete response.rate_limits; delete response.rate_limits_available; }
    if (mode === 'false-with-limits') response.rate_limits = { seven_day: { utilization: 99 } };
    if (mode === 'malformed-limits') { response.rate_limits = 'invalid'; delete response.rate_limits_available; }
    if (mode === 'array-limits') { response.rate_limits = []; delete response.rate_limits_available; }
    if (mode === 'malformed') response = 'invalid';
    if (mode === 'array') response = [];
    if (mode === 'missing') response = null;
  } else process.exit(3);
  process.stdout.write(JSON.stringify({ type: 'control_response', response: {
    request_id: message.request_id, subtype: 'success', response
  } }) + '\n');
}
