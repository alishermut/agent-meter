import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../collector/lib/db.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aium-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aium-test-'));
  const file = path.join(dir, 'usage.db');
  const db = openDb(file);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, file };
}
export function node(args, env = {}) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], {
    cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000
  });
}
