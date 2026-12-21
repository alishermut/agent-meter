import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { COLLECTOR_NODE_FLAGS } from './lib/launch.mjs';

const require = createRequire(import.meta.url);
export function runCommand(...args) { return require('./lib/cli.mjs').runCommand(...args); }
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'collect';
  const heapConfigured = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].some(arg => /--max[-_]old[-_]space[-_]size(?:=|\s|$)/.test(arg));
  if (['collect', 'limits'].includes(command) && process.env.NODE_TEST_CONTEXT && !args.includes('--home') && !process.env.AIUM_HOME) {
    process.stderr.write(`${command} under node:test requires --home <dir> or AIUM_HOME; refusing to scan the real home\n`);
    process.exitCode = 3;
  } else if (command === 'collect' && (!heapConfigured || typeof globalThis.gc !== 'function')) {
    // The 7,000-file benchmark used only 12 MiB of live JS data but V8 grew
    // a 49 MiB heap. Start collection with smaller young spaces and a bounded
    // old heap; leave explicit operator heap settings alone. This launcher
    // stays small and forwards the child's exit status and standard streams.
    const defaults = COLLECTOR_NODE_FLAGS.filter(flag => flag !== '--expose-gc' && (!args.includes('--full') || flag !== '--lite-mode'));
    const result = require('node:child_process').spawnSync(process.execPath, [...(heapConfigured ? [] : defaults), '--expose-gc',
      ...process.execArgv, process.argv[1], ...args], { stdio: 'inherit', windowsHide: true });
    if (result.error) process.stderr.write(`${result.error.message}\n`);
    process.exitCode = result.status ?? 1;
  } else process.exitCode = await runCommand(args);
}
