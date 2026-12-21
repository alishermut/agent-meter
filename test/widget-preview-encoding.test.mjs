import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };

test('preview JSON remains UTF-8 when PowerShell starts with a legacy console encoding', windowsOnly, t => {
  const dir = fs.mkdtempSync(path.join(root, '.enc-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const output = path.join(dir, 'stdout.json'), errors = path.join(dir, 'stderr.txt');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  const script = `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(1252)
    & ${quote(path.join(root, 'scripts', 'render-widget-preview.ps1'))} -OutputDirectory ${quote(path.join(dir, 'images'))}`;
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
      cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
      stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errors, 'utf8'));
  const bytes = fs.readFileSync(output);
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const result = JSON.parse(json.replace(/^\uFEFF/, ''));
  assert.equal(result.files.length, 14);
  const today = result.files.find(file => file.file === 'popup-light-100.png');
  assert.ok(today.text.includes('13 sessions \u00b7 727 model calls'));
  assert.ok(result.files.find(file => file.file === 'popup-importing-100.png').text.includes('history\u2026'));
  assert.doesNotMatch(json, /\uFFFD/);
});
