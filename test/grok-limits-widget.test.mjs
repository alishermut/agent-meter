import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('five-account Limits list scrolls and displays Grok messages with a fixed footer', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.grok-widget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = fs.openSync(path.join(dir, 'stdout.txt'), 'w'), err = fs.openSync(path.join(dir, 'stderr.txt'), 'w');
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('test/grok-limits-widget.ps1')], {
      cwd: process.cwd(), env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
      stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  const output = fs.readFileSync(path.join(dir, 'stdout.txt'), 'utf8') + fs.readFileSync(path.join(dir, 'stderr.txt'), 'utf8');
  assert.equal(child.status, 0, output);
  assert.match(output, /PASS: five accounts/);
});
