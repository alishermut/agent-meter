import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir, root } from './helpers.mjs';

export function m7Fixture(t) {
  const dir = tempDir(t), home = path.join(dir, 'home'), data = path.join(dir, 'data');
  fs.mkdirSync(home);
  const env = { ...process.env, AIUM_DATA_DIR: data, USERPROFILE: home, HOME: home,
    CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: '' };
  return { dir, home, data, env };
}
// File descriptors avoid Windows sandbox named-pipe restrictions while keeping
// the process-level CLI tests intact. No installed browser or external CLI runs.
export function child(t, args, env) {
  const dir = tempDir(t), outFile = path.join(dir, 'stdout.txt'), errFile = path.join(dir, 'stderr.txt');
  const out = fs.openSync(outFile, 'w'), err = fs.openSync(errFile, 'w');
  let result;
  try { result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], {
    cwd: root, env, stdio: ['ignore', out, err], timeout: 30000
  }); } finally { fs.closeSync(out); fs.closeSync(err); }
  if (result.error) throw result.error;
  return { status: result.status, stdout: fs.readFileSync(outFile, 'utf8'), stderr: fs.readFileSync(errFile, 'utf8') };
}
