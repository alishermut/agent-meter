import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { root } from './helpers.mjs';

const quote = value => "'" + value.replaceAll("'", "''") + "'";
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };

test('M19 runner decisions, PATH scan, resume lock grace and installer leftover cleanup', windowsOnly, t => {
  const dir = fs.mkdtempSync(path.join(root, '.m19-test-'));
  t.after(() => { assert.equal(path.dirname(dir), path.resolve(root)); fs.rmSync(dir, { recursive: true, force: true }); });
  const parent = path.join(dir, 'Programs'), target = path.join(dir, 'link-target');
  const linked = path.join(parent, 'Agent Meter.failed-' + 'b'.repeat(32));
  const nested = path.join(parent, 'Agent Meter.removing-' + 'c'.repeat(32));
  fs.mkdirSync(target); fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(target, 'preserved.txt'), 'preserve');
  fs.symlinkSync(target, linked, 'junction');
  fs.symlinkSync(target, path.join(nested, 'link'), 'junction');
  const harness = path.join(dir, 'Harness.cs');
  fs.writeFileSync(harness, `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Web.Script.Serialization;
using AIUsageMetrics.Installer;
namespace AIUsageMetrics {
    public static class M19Harness {
        public static Dictionary<string, object> Run(string root) {
            Dictionary<string, object> result = new Dictionary<string, object>();
            List<string> health = new List<string>();
            foreach (bool owned in new bool[] { false, true })
                foreach (bool healthy in new bool[] { false, true })
                    for (int attempt = 1; attempt <= 3; attempt++)
                        health.Add(RunnerLogic.DashboardHealth(healthy, attempt, owned).ToString());
            result["health"] = health;
            string[] directories = new string[] { @"C:\\Program Files\\nodejs", @"\\\\server\\share\\node", @"C:/node", ".", "node", @"C:node", @"\\node", "", "  ", null };
            List<bool> absolute = new List<bool>();
            foreach (string directory in directories) absolute.Add(RunnerLogic.IsAbsoluteDirectory(directory));
            result["absolute"] = absolute;
            DateTimeOffset now = DateTimeOffset.UtcNow;
            result["resume"] = new bool[] {
                RunnerLogic.DeferForResume(now, null, true),
                RunnerLogic.DeferForResume(now, now, true),
                RunnerLogic.DeferForResume(now.AddSeconds(59), now, true),
                RunnerLogic.DeferForResume(now.AddSeconds(60), now, true),
                RunnerLogic.DeferForResume(now.AddSeconds(61), now, true),
                RunnerLogic.DeferForResume(now, now, false)
            };
            string hex = "0123456789abcdef0123456789abcdef";
            List<bool> names = new List<bool>();
            foreach (string prefix in new string[] { "Agent Meter.failed-", "Agent Meter.removing-" }) {
                foreach (string suffix in new string[] { hex, hex.ToUpperInvariant(), hex.Substring(1), hex + "0", hex.Substring(1) + "g", "", Guid.NewGuid().ToString("D"), hex + "\\n", hex + ".backup" })
                    names.Add(InstallerLogic.IsInstallLeftoverFolderName(prefix + suffix));
                names.Add(InstallerLogic.IsInstallLeftoverFolderName(prefix.ToLowerInvariant() + hex));
            }
            names.Add(InstallerLogic.IsInstallLeftoverFolderName(null));
            names.Add(InstallerLogic.IsInstallLeftoverFolderName("Agent Meter.new-" + hex));
            names.Add(InstallerLogic.IsInstallLeftoverFolderName("Agent Meter.old"));
            result["names"] = names;
            string parent = Path.Combine(root, "Programs"); Directory.CreateDirectory(parent);
            string current = Path.Combine(parent, "Agent Meter.failed-" + hex);
            string failed = Path.Combine(parent, "Agent Meter.failed-" + new string('a', 32));
            string removing = Path.Combine(parent, "Agent Meter.removing-" + hex);
            string unrelated = Path.Combine(parent, "Agent Meter.removing-" + hex + ".backup");
            foreach (string folder in new string[] { current, failed, removing, unrelated }) {
                Directory.CreateDirectory(Path.Combine(folder, "nested"));
                File.WriteAllText(Path.Combine(folder, "nested", "fixture.txt"), "fixture");
            }
            List<string> logs = new List<string>();
            InstallOperations.CleanupInstallLeftovers(parent, current, logs.Add);
            InstallOperations.CleanupInstallLeftovers(parent, current, logs.Add);
            result["cleanup"] = new bool[] { Directory.Exists(current), !Directory.Exists(failed), !Directory.Exists(removing), Directory.Exists(unrelated) };
            result["cleanupLogs"] = logs;

            string data = Path.Combine(root, "runner"); Directory.CreateDirectory(data);
            File.WriteAllText(Path.Combine(data, "config.json"), new JavaScriptSerializer().Serialize(
                new Dictionary<string, object> { { "nodePath", Path.Combine(root, "absent.exe") } }));
            BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
            using (Runner runner = new Runner(data)) {
                string lockFile = Path.Combine(data, "collector.lock");
                string contents = "{\\"pid\\":" + Process.GetCurrentProcess().Id + "}";
                File.WriteAllText(lockFile, contents);
                File.SetLastWriteTimeUtc(lockFile, DateTime.UtcNow.AddHours(-1));
                runner.RequestCollection("resume");
                CollectorSchedule schedule = (CollectorSchedule)typeof(Runner).GetField("schedule", fields).GetValue(runner);
                DateTimeOffset nextRun = schedule.NextRun;
                runner.Collect();
                result["resumeDeferred"] = !schedule.LastStart.HasValue && nextRun == schedule.NextRun;
                typeof(Runner).GetField("resumedAt", fields).SetValue(runner, (DateTimeOffset?)DateTimeOffset.UtcNow.AddSeconds(-61));
                runner.Collect();
                result["resumeExpired"] = schedule.LastStart.HasValue && File.ReadAllText(lockFile) == contents;
                result["resumeLog"] = File.ReadAllText(Path.Combine(data, "widget.log"));
            }
            using (Runner runner = new Runner(data)) {
                File.Delete(Path.Combine(data, "collector.lock"));
                runner.RequestCollection("resume"); runner.Collect();
                CollectorSchedule schedule = (CollectorSchedule)typeof(Runner).GetField("schedule", fields).GetValue(runner);
                result["resumeWithoutLock"] = schedule.LastStart.HasValue;
            }

            File.Delete(Path.Combine(data, "config.json"));
            string relative = Path.Combine(root, "relative"), trusted = Path.Combine(root, "absolute");
            Directory.CreateDirectory(relative); Directory.CreateDirectory(trusted);
            string relativeNode = Path.Combine(relative, "node.exe"), trustedNode = Path.Combine(trusted, "node.exe");
            File.WriteAllText(relativeNode, "not executable"); File.WriteAllText(trustedNode, "not executable");
            string previousPath = Environment.GetEnvironmentVariable("PATH"), previousDirectory = Environment.CurrentDirectory;
            try {
                Environment.CurrentDirectory = root;
                Environment.SetEnvironmentVariable("PATH", "relative");
                using (Runner runner = new Runner(data)) result["relativeRejected"] = (string)typeof(Runner).GetMethod("ScanForNode", fields).Invoke(runner, null) != relativeNode;
                Environment.SetEnvironmentVariable("PATH", "relative;\\"" + trusted + "\\"");
                using (Runner runner = new Runner(data)) result["absoluteAccepted"] = (string)typeof(Runner).GetMethod("ScanForNode", fields).Invoke(runner, null) == trustedNode;
            } finally { Environment.SetEnvironmentVariable("PATH", previousPath); Environment.CurrentDirectory = previousDirectory; }
            return result;
        }
    }
}
`);
  const sources = ['widget/Runner.cs', 'widget/CollectorSchedule.cs', 'widget/WidgetLog.cs', 'widget/Summary.cs',
    'widget/AppPaths.cs', 'installer/InstallerLogic.cs', 'installer/InstallOperations.cs'].map(file => quote(path.join(root, file)));
  const script = path.join(dir, 'test.ps1');
  fs.writeFileSync(script, `$ErrorActionPreference='Stop'
Add-Type -Path @(${[...sources, quote(harness)].join(',')}) -ReferencedAssemblies System.dll,System.Core.dll,System.Web.Extensions.dll,System.Management.dll,System.IO.Compression.dll,System.IO.Compression.FileSystem.dll
[AIUsageMetrics.M19Harness]::Run(${quote(dir)}) | ConvertTo-Json -Depth 8 -Compress
`);
  const child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true, encoding: 'utf8', timeout: 60000
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.lstatSync(linked).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(nested, 'link')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(target, 'preserved.txt'), 'utf8'), 'preserve');
  const result = JSON.parse(child.stdout.replace(/^\uFEFF/, ''));
  assert.deepEqual(result.health, ['Retry', 'Retry', 'LeaveRunning', 'Open', 'Open', 'Open', 'Retry', 'Retry', 'StopOwned', 'Open', 'Open', 'Open']);
  assert.deepEqual(result.absolute, [true, true, true, false, false, false, false, false, false, false]);
  assert.deepEqual(result.resume, [false, true, true, false, false, false]);
  assert.deepEqual(result.names, [...Array.from({ length: 2 }, () => [true, ...Array(9).fill(false)]).flat(), false, false, false]);
  assert.deepEqual(result.cleanup, [true, true, true, true]);
  assert.equal(result.cleanupLogs.filter(line => line.includes('deleted')).length, 2);
  assert.equal(result.cleanupLogs.filter(line => line.includes('current-install')).length, 2);
  assert.equal(result.cleanupLogs.filter(line => line.includes('reparse-point')).length, 4);
  for (const key of ['resumeDeferred', 'resumeExpired', 'resumeWithoutLock', 'relativeRejected', 'absoluteAccepted']) assert.equal(result[key], true, key);
  assert.match(result.resumeLog, /collection deferred reason=resume live-lock grace=60s/);
  assert.match(result.resumeLog, /collection resume grace complete action=start/);
});
