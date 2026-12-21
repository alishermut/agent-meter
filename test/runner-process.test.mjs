import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };

const root = fileURLToPath(new URL('../', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";

test('runner recovers missed events and unreadable exit codes, retries failures, and stops only its hung child', windowsOnly, t => {
  const dir = fs.mkdtempSync(path.join(root, '.runner-test-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const harness = path.join(dir, 'Harness.cs');
  fs.writeFileSync(harness, `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Web.Script.Serialization;
namespace AIUsageMetrics {
    public static class RunnerHarness {
        private static readonly BindingFlags Fields = BindingFlags.Instance | BindingFlags.NonPublic;
        private static object Get(Runner r, string name) { return typeof(Runner).GetField(name, Fields).GetValue(r); }
        private static CollectorSchedule Schedule(Runner r) { return (CollectorSchedule)Get(r, "schedule"); }
        private static Process Child(Runner r) { return (Process)Get(r, "collector"); }
        private static Runner Create(string root, string name, string node, string script) {
            string directory = Path.Combine(root, name);
            Directory.CreateDirectory(Path.Combine(directory, "collector"));
            if (script != null) File.WriteAllText(Path.Combine(directory, "collector", "collector.mjs"), script);
            File.WriteAllText(Path.Combine(directory, "config.json"), new JavaScriptSerializer().Serialize(
                new Dictionary<string, object> { { "appRoot", directory }, { "nodePath", node } }));
            return new Runner(directory);
        }
        private static void Wait(Runner r) {
            Stopwatch clock = Stopwatch.StartNew();
            while (r.IsCollecting && clock.ElapsedMilliseconds < 10000) Thread.Sleep(10);
            if (r.IsCollecting) throw new Exception("Owned fixture child did not exit");
        }
        private static void Stop(Process p) {
            if (p == null) return;
            try { if (!p.HasExited) { p.Kill(); p.WaitForExit(5000); } }
            catch (InvalidOperationException) { }
        }
        private static bool Failed(Runner r) {
            CollectorSchedule s = Schedule(r);
            return !r.IsCollecting && !s.Running && s.Failures == 1
                && (s.NextRun - s.LastExit.Value).TotalSeconds == 60;
        }
        public static Dictionary<string, object> Run(string root, string node) {
            Dictionary<string, object> result = new Dictionary<string, object>();
            string success = "import fs from 'node:fs'; import path from 'node:path'; fs.writeFileSync(path.join(process.env.AIUM_DATA_DIR,'summary.json'),JSON.stringify({ok:true,generatedAtMs:Date.now()}));";
            using (Runner r = Create(root, "success", node, success)) {
                r.Tick(); result["startupWait"] = !r.IsCollecting && !Schedule(r).Running;
                r.Collect(); Process p = Child(r);
                try { Wait(r); result["eventSuccess"] = !Schedule(r).Running && Schedule(r).Failures == 0 && Schedule(r).LastExitCode == 0; }
                finally { Stop(p); }
            }
            using (Runner r = Create(root, "nonzero", node, "process.exit(7);")) {
                r.Collect(); Process p = Child(r);
                try { Wait(r); result["nonzero"] = Failed(r) && Schedule(r).LastExitCode == 7; }
                finally { Stop(p); }
            }
            using (Runner r = Create(root, "no-summary", node, "")) {
                r.Collect(); Process p = Child(r);
                try { Wait(r); result["noSummary"] = Failed(r) && r.LastError.Contains("summary.json"); }
                finally { Stop(p); }
            }
            foreach (bool force in new bool[] { false, true }) {
                string name = force ? "before-collect" : "missed-event";
                using (Runner r = Create(root, name, node, "setTimeout(()=>process.exit(7),200);")) {
                    r.Collect(); Process p = Child(r);
                    try {
                        p.EnableRaisingEvents = false;
                        if (!p.WaitForExit(10000)) throw new Exception("Missed-event fixture timeout");
                        result[name + "WasStuck"] = r.IsCollecting;
                        if (force) {
                            r.Collect(); Process second = Child(r);
                            try { Wait(r); } finally { Stop(second); }
                        } else r.Tick();
                        string log = File.ReadAllText(Path.Combine(root, name, "widget.log"));
                        result[name] = !r.IsCollecting && !Schedule(r).Running && Schedule(r).LastExitCode == 7
                            && log.Contains("code=7") && Schedule(r).Failures == (force ? 2 : 1);
                    } finally { Stop(p); }
                }
            }
            using (Runner r = Create(root, "exit-code", node, "")) {
                Process unstarted = new Process();
                typeof(Runner).GetField("collector", Fields).SetValue(r, unstarted);
                Schedule(r).Begin(DateTimeOffset.UtcNow, null);
                typeof(Runner).GetMethod("FinishCollector", Fields).Invoke(r,
                    new object[] { unstarted, DateTimeOffset.UtcNow, "event", false });
                result["unreadableCode"] = Failed(r) && !Schedule(r).LastExitCode.HasValue;
            }
            using (Runner r = Create(root, "lost-state", node, "")) {
                Schedule(r).Begin(DateTimeOffset.UtcNow, null);
                r.Tick(); result["lostState"] = Failed(r);
            }
            using (Runner r = Create(root, "missing-node", Path.Combine(root, "absent.exe"), "")) {
                r.Collect(); result["missingNode"] = Failed(r) && r.NodeUnavailable && r.LastError.Contains("Node.js");
            }
            using (Runner r = Create(root, "missing-script", node, null)) {
                r.Collect(); result["missingScript"] = Failed(r) && r.LastError.Contains("script");
            }
            string invalidNode = Path.Combine(root, "invalid-node.exe"); File.WriteAllText(invalidNode, "not executable");
            using (Runner r = Create(root, "start-failure", invalidNode, "")) {
                r.Collect(); result["startFailure"] = Failed(r) && r.LastError.Contains("Cannot start");
            }
            using (Runner r = Create(root, "hung", node, "setInterval(()=>{},1000);"))
            using (Runner sibling = Create(root, "sibling", node, "setInterval(()=>{},1000);")) {
                r.Collect(); sibling.Collect(); Process p = Child(r), other = Child(sibling);
                try {
                    Schedule(r).Begin(DateTimeOffset.UtcNow.AddMinutes(-21), null);
                    r.Tick(); r.Tick();
                    Schedule(r).Begin(DateTimeOffset.UtcNow.AddMinutes(-46), null);
                    r.Tick();
                    result["hungCleared"] = Failed(r);
                    result["siblingAlive"] = sibling.IsCollecting && !other.HasExited;
                    string log = File.ReadAllText(Path.Combine(root, "hung", "widget.log"));
                    result["warnOnce"] = log.Split(new string[] { "collector long-running" }, StringSplitOptions.None).Length == 2;
                    result["hungLogged"] = log.Contains("action=stop-owned-child") && log.Contains("source=hung");
                } finally { Stop(p); Stop(other); }
            }
            return result;
        }
    }
}
`);
  const script = path.join(dir, 'test.ps1');
  const sources = ['Runner', 'CollectorSchedule', 'WidgetLog', 'Summary', 'AppPaths'].map(name => quote(path.join(root, 'widget', name + '.cs')));
  fs.writeFileSync(script, `$ErrorActionPreference='Stop'
Add-Type -Path @(${[...sources, quote(harness)].join(',')}) -ReferencedAssemblies System.dll,System.Core.dll,System.Web.Extensions.dll
[AIUsageMetrics.RunnerHarness]::Run(${quote(dir)},${quote(process.execPath)}) | ConvertTo-Json -Compress
`);
  const output = path.join(dir, 'out.json'), errors = path.join(dir, 'err.txt');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
      stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errors, 'utf8'));
  const result = JSON.parse(fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(Object.keys(result).length, 17);
  for (const [scenario, passed] of Object.entries(result)) assert.equal(passed, true, scenario);
});
