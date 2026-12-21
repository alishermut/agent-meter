import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { root } from './helpers.mjs';

const quote = value => "'" + value.replaceAll("'", "''") + "'";
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };

test('installer pure C# logic validates Node, fixed paths, registration, dashboard identity and runtime-only payload', windowsOnly, t => {
  const dir = fs.mkdtempSync(path.join(root, '.installer-test-'));
  t.after(() => { assert.equal(path.dirname(dir), path.resolve(root)); fs.rmSync(dir, { recursive: true, force: true }); });
  const output = path.join(dir, 'result.json'), errors = path.join(dir, 'errors.txt');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  const fixtureRoot = path.join(dir, 'payload');
  const hex = '0123456789abcdef'.repeat(2), prefix = 'AIUsageMetrics-Uninstall-';
  for (const file of ['collector/collector.mjs', 'collector/lib/db.mjs', 'collector/prices.json',
    'collector/test/fixture.mjs', 'collector/fixtures/example.json', 'collector/.env', 'collector/dev.test.mjs',
    'dashboard/server.mjs', 'dashboard/README.md', 'dashboard/public/app.js', 'dashboard/public/app.css',
    'dashboard/public/index.html', 'dashboard/public/.env', 'dashboard/public/generated/mock.js',
    'dashboard/scripts/dev.mjs', 'dashboard/public/credentials.json']) {
    const target = path.join(fixtureRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, 'fixture');
  }
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -Path ${quote(path.join(root, 'installer/InstallerLogic.cs'))}
    $local=Join-Path ${quote(dir)} 'Local'
    $install=[AIUsageMetrics.Installer.InstallerLogic]::InstallPath($local)
    $node=@('v24.12.0','v22.11.0','garbage','v25.0.0','v240x12x0','v24.12.0 junk','v999999999999999999.0.0') | ForEach-Object { [AIUsageMetrics.Installer.InstallerLogic]::NodeMajor($_) }
    $dashboard=Join-Path $install 'dashboard/server.mjs'
    $collector=Join-Path $install 'collector/collector.mjs'
    [ordered]@{
      majors=@($node)
      install=$install
      data=[AIUsageMetrics.Installer.InstallerLogic]::DataPath($local)
      key=[AIUsageMetrics.Installer.InstallerLogic]::RegistryPath
      registration=[AIUsageMetrics.Installer.InstallerLogic]::RegistryValues($install,'1.0.0',1234)
      files=@([AIUsageMetrics.Installer.InstallerLogic]::PayloadFiles(${quote(fixtureRoot)}))
      dashboard=@(
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledDashboard(('node.exe --lite-mode "'+$dashboard+'"'),$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledDashboard(('node.exe "'+$dashboard+'.backup"'),$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledDashboard('node.exe C:\\elsewhere\\dashboard\\server.mjs',$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledDashboard(('node.exe other.mjs "'+$dashboard+'"'),$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledDashboard(('node.exe --eval "'+$dashboard+'"'),$install)
      )
      collector=@(
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledCollector(('node.exe --max-old-space-size=96 "'+$collector+'" collect --quiet'),$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledCollector(('node.exe "'+$collector+'.backup" collect'),$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledCollector(('node.exe "'+$dashboard+'"'),$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledCollector('node.exe C:\\elsewhere\\collector\\collector.mjs',$install)
        [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledCollector(('node.exe -e "'+$collector+'"'),$install)
      )
      samePath=@(
        [AIUsageMetrics.Installer.InstallerLogic]::SamePath('C:\\Temp\\','c:\\temp')
        [AIUsageMetrics.Installer.InstallerLogic]::SamePath('C:\\Temp\\Sub\\..','C:\\TEMP')
        [AIUsageMetrics.Installer.InstallerLogic]::SamePath('C:\\Temp','C:\\Temp2')
        [AIUsageMetrics.Installer.InstallerLogic]::SamePath($null,'C:\\Temp')
      )
      tempNames=@(
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix + hex)})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix + hex.toUpperCase())})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix + hex.slice(1))})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix + hex + '0')})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix + hex.slice(1) + 'g')})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix.toLowerCase() + hex)})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote('X' + prefix + hex.slice(1))})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix + hex.slice(1))}+[char]10)
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName(${quote(prefix)})
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName('')
        [AIUsageMetrics.Installer.InstallerLogic]::IsUninstallTempFolderName($null)
      )
      absolute=@(
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('C:\\Program Files\\nodejs')
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('\\\\server\\share\\node')
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('.')
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('node')
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('C:node')
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('\\node')
        [AIUsageMetrics.Installer.InstallerLogic]::IsAbsoluteDirectory('')
      )
    } | ConvertTo-Json -Depth 8 -Compress
  `;
  let child;
  try { child = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
    stdio: ['ignore', out, err], timeout: 30000
  }); } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errors, 'utf8'));
  const result = JSON.parse(fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(result.majors, [24, 22, -1, 25, -1, -1, -1]);
  assert.equal(result.install, path.join(dir, 'Local', 'Programs', 'Agent Meter'));
  assert.equal(result.data, path.join(dir, 'Local', 'AIUsageMetrics'));
  assert.equal(result.key, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AIUsageMetrics');
  assert.deepEqual(result.registration, {
    DisplayName: 'Agent Meter', DisplayVersion: '1.0.0', Publisher: 'Agent Meter',
    InstallLocation: result.install, DisplayIcon: path.join(result.install, 'widget', 'AIUsageMetrics.exe'),
    UninstallString: `"${path.join(result.install, 'Uninstall.exe')}" /uninstall`,
    QuietUninstallString: `"${path.join(result.install, 'Uninstall.exe')}" /uninstall /quiet`,
    EstimatedSize: 1234, NoModify: 1, NoRepair: 1
  });
  assert.deepEqual(result.files, ['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md', 'collector/collector.mjs', 'collector/lib/db.mjs',
    'collector/prices.json', 'dashboard/public/app.css', 'dashboard/public/app.js', 'dashboard/public/index.html',
    'dashboard/server.mjs', 'package.json', 'widget/AIUsageMetrics.exe']);
  assert.deepEqual(result.dashboard, [true, false, false, false, false]);
  assert.deepEqual(result.collector, [true, false, false, false, false]);
  assert.deepEqual(result.samePath, [true, true, false, false]);
  assert.deepEqual(result.tempNames, [true, false, false, false, false, false, false, false, false, false, false]);
  assert.deepEqual(result.absolute, [true, true, false, false, false, false, false]);
});

test('widget app-root discovery supports installed and dev layouts and explicit config via Add-Type', windowsOnly, t => {
  const dir = fs.mkdtempSync(path.join(root, '.app-root-test-'));
  t.after(() => { assert.equal(path.dirname(dir), path.resolve(root)); fs.rmSync(dir, { recursive: true, force: true }); });
  const output = path.join(dir, 'result.json'), errors = path.join(dir, 'errors.txt');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -Path ${quote(path.join(root, 'widget/AppPaths.cs'))}
    $fixture=${quote(dir)}
    foreach($name in @('installed','dev','override')) {
      New-Item -ItemType Directory -Path (Join-Path $fixture ($name+'/collector')) -Force | Out-Null
      [IO.File]::WriteAllText((Join-Path $fixture ($name+'/collector/collector.mjs')),'')
    }
    $installed=Join-Path $fixture 'installed/widget'
    $dev=Join-Path $fixture 'dev/dist/widget'
    @(
      [AIUsageMetrics.AppPaths]::Discover($installed,$null)
      [AIUsageMetrics.AppPaths]::Discover($dev,$null)
      [AIUsageMetrics.AppPaths]::Discover($installed,(Join-Path $fixture 'override'))
      [AIUsageMetrics.AppPaths]::Discover($installed,'../override')
      [AIUsageMetrics.AppPaths]::Discover($dev,'../override')
    ) | ConvertTo-Json -Compress
  `;
  let child;
  try { child = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
    stdio: ['ignore', out, err], timeout: 30000
  }); } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errors, 'utf8'));
  const result = JSON.parse(fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(result, ['installed', 'dev', 'override', 'override', 'override'].map(name => path.join(dir, name)));
});
