import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('limits C# schedule, formatting and popup smoke checks', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.limits-widget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = fs.openSync(path.join(dir, 'stdout.txt'), 'w'), err = fs.openSync(path.join(dir, 'stderr.txt'), 'w');
  let child;
  try { child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.resolve('test/limits-widget.ps1'), '-ArtifactDir', dir], {
    cwd: process.cwd(), env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true, stdio: ['ignore', out, err], timeout: 60000
  }); } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  const stdout = fs.readFileSync(path.join(dir, 'stdout.txt'), 'utf8'), stderr = fs.readFileSync(path.join(dir, 'stderr.txt'), 'utf8');
  assert.equal(child.status, 0, stdout + stderr);
  assert.match(stdout, /PASS: limits schedule/);
});

test('limits runner lifecycle uses only owned fixture processes', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.limits-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = fs.openSync(path.join(dir, 'stdout.txt'), 'w'), err = fs.openSync(path.join(dir, 'stderr.txt'), 'w');
  let child;
  try { child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.resolve('test/limits-runner.ps1'), '-WorkDir', dir, '-NodePath', process.execPath], {
    cwd: process.cwd(), env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true, stdio: ['ignore', out, err], timeout: 60000
  }); } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  const stdout = fs.readFileSync(path.join(dir, 'stdout.txt'), 'utf8'), stderr = fs.readFileSync(path.join(dir, 'stderr.txt'), 'utf8');
  assert.equal(child.status, 0, stdout + stderr);
  assert.match(stdout, /PASS: limits runner/);
});
