import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { workspace, machine, withDb } from './sync-helpers.mjs';
import { readJson } from '../collector/lib/sync.mjs';

async function powershell(root, args, env = {}) {
  const output = path.join(root, 'platform output'), errors = path.join(root, 'platform errors');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  let child;
  const executable = path.join(process.env.SystemRoot ?? process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { child = spawn(executable, ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args],
    { cwd: process.cwd(), env: { ...process.env, ...env, TEMP: root, TMP: root }, windowsHide: true, stdio: ['ignore', out, err] }); }
  finally { fs.closeSync(out); fs.closeSync(err); }
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, fs.readFileSync(errors, 'utf8'));
  return fs.readFileSync(output, 'utf8');
}
test('C# pure sync models, keyboard, backoff and installer/setup decisions pass via Add-Type', async t => {
  const root = workspace(t);
  assert.match(await powershell(root, ['-File', 'test/sync-ui.ps1']), /PASS:/);
});
test('setup script runs actual collector setup for fixture homes and data/token paths with spaces', async t => {
  const root = workspace(t);
  const hub = machine(root, 'Desktop Work', 'd-hub'), spoke = machine(root, 'Laptop Work', 'd-spoke', undefined, 'spoke');
  for (const f of [hub, spoke]) {
    const file = path.join(f.data, 'config.json'), config = readJson(file); config.nodePath = process.execPath;
    fs.writeFileSync(file, JSON.stringify(config));
  }
  const output = await powershell(root, ['-File', 'collector/setup-device.ps1', '-Name', 'Desktop Work', '-Role', 'hub', '-DataDir', hub.data], hub.env);
  assert.match(output, /New-NetFirewallRule/); assert.match(output, /-LocalPort 47821/); assert.match(output, /-RemoteAddress '100.64.0.0\/10'/);
  assert.equal(readJson(path.join(hub.data, 'config.json')).sync.role, 'hub');
  const copied = path.join(root, 'privately copied token');
  fs.copyFileSync(path.join(hub.data, 'sync-token'), copied);
  await powershell(root, ['-File', 'collector/setup-device.ps1', '-Name', 'Laptop Work', '-Role', 'spoke', '-Hub', 'http://100.64.0.1:47821', '-TokenFile', copied, '-DataDir', spoke.data], spoke.env);
  const config = readJson(path.join(spoke.data, 'config.json'));
  assert.equal(config.deviceName, 'Laptop Work'); assert.equal(config.sync.hub, 'http://100.64.0.1:47821');
  for (const f of [hub, spoke]) withDb(f, db => assert.equal(db.prepare("SELECT value FROM meta WHERE key='device_id'").get().value, f.id));
});
