import readline from 'node:readline';

// This fixture is launched with process.execPath, never an installed Claude executable.
let initialized = false;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type !== 'control_request') process.exit(2);
  const request = message.request;
  let response;
  if (message.request_id === 'init' && request.subtype === 'initialize' && request.hooks === null) {
    initialized = true; response = {};
  } else if (initialized && message.request_id === 'usage' && request.subtype === 'get_usage' && request.skip_behaviors === true) {
    response = { subscription_type: 'team', rate_limits: { five_hour: null,
      seven_day: { utilization: 17, resets_at: '2030-01-01T00:00:00Z' } } };
  } else process.exit(3);
  process.stdout.write(JSON.stringify({ type: 'control_response', response: {
    request_id: message.request_id, subtype: 'success', response
  } }) + '\n');
}
