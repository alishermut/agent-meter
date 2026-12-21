param([Parameter(Mandatory=$true)][string]$WorkDir, [Parameter(Mandatory=$true)][string]$NodePath)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$resolved = [IO.Path]::GetFullPath($WorkDir)
if (-not $resolved.StartsWith($repoRoot + [IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) { throw 'Fixture must stay inside repository' }
New-Item -ItemType Directory -Path $resolved -Force | Out-Null
$harness = Join-Path $resolved 'LimitsHarness.cs'
@'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Web.Script.Serialization;
namespace AIUsageMetrics {
    public static class LimitsHarness {
        private static readonly BindingFlags Fields = BindingFlags.Instance | BindingFlags.NonPublic;
        private static void Require(bool value, string message) { if (!value) throw new Exception(message); }
        private static LimitsSchedule Schedule(Runner runner) { return (LimitsSchedule)typeof(Runner).GetField("limitsSchedule", Fields).GetValue(runner); }
        private static void Wait(Runner runner) {
            Stopwatch watch = Stopwatch.StartNew();
            while (runner.IsCheckingLimits && watch.ElapsedMilliseconds < 10000) Thread.Sleep(10);
            Require(!runner.IsCheckingLimits, "Fixture limits process did not finish");
        }
        public static void Run(string root, string node) {
            string script = Path.Combine(root, "collector", "collector.mjs");
            Directory.CreateDirectory(Path.GetDirectoryName(script));
            File.WriteAllText(Path.Combine(root, "config.json"), new JavaScriptSerializer().Serialize(new { appRoot = root, nodePath = node }));
            string good = "import fs from 'node:fs'; if(process.argv.slice(2).join(' ')!=='limits --quiet')process.exit(9); fs.writeFileSync(process.env.AIUM_DATA_DIR+'/limits.json',JSON.stringify({version:1,checkedAtMs:Date.now(),accounts:[]}));";
            File.WriteAllText(script, good);
            using (Runner runner = new Runner(root)) {
                runner.RequestLimits(false); Wait(runner);
                LimitsSchedule schedule = Schedule(runner);
                Require(schedule.LastFinish.HasValue, "Finish was not recorded");
                Require((schedule.NextRun - DateTimeOffset.UtcNow).TotalMinutes > 14, "Success should wait 15 minutes");
                DateTimeOffset? before = schedule.LastStart;
                runner.RequestLimits(true);
                Require(schedule.LastStart == before && !runner.IsCheckingLimits, "Opening fresh Limits must not start another process");
                File.WriteAllText(script, "process.exit(7)");
                runner.RequestLimits(false); Wait(runner);
                Require((schedule.NextRun - DateTimeOffset.UtcNow).TotalMinutes > 4 && (schedule.NextRun - DateTimeOffset.UtcNow).TotalMinutes < 5.01, "Nonzero exit retries after 5 minutes");
                File.WriteAllText(script, "process.exit(0)");
                runner.RequestLimits(false); Wait(runner);
                Require((schedule.NextRun - DateTimeOffset.UtcNow).TotalMinutes < 5.01, "Unchanged file retries after 5 minutes");
                File.WriteAllText(script, "setInterval(()=>{},1000)");
                runner.RequestLimits(false);
                Process owned = (Process)typeof(Runner).GetField("limitsProcess", Fields).GetValue(runner);
                Require(owned != null, "Hang fixture did not start");
                DateTimeOffset? start = schedule.LastStart;
                runner.RequestLimits(false);
                Require(Object.ReferenceEquals(owned, typeof(Runner).GetField("limitsProcess", Fields).GetValue(runner)), "Refresh must not overlap");
                Require(start == schedule.LastStart, "Running refresh must not reset start time");
                schedule.Begin(DateTimeOffset.UtcNow.AddMinutes(-3), null);
                runner.RequestLimits(false); Wait(runner);
                Require((schedule.NextRun - DateTimeOffset.UtcNow).TotalMinutes > 14, "Stopped hang returns to normal cadence");
                string log = File.ReadAllText(Path.Combine(root, "widget.log"));
                Require(log.Contains("limits start pid=") && log.Contains("limits finish code=0") && log.Contains("limits finish code=7") && log.Contains("action=stop-owned-child"), "Limits lifecycle log is incomplete");
            }
        }
    }
}
'@ | Set-Content -LiteralPath $harness -Encoding UTF8
$sources = @('Runner', 'RunnerLimits', 'CollectorSchedule', 'LimitsSchedule', 'WidgetLog', 'Summary', 'AppPaths') | ForEach-Object { Join-Path $repoRoot ('widget/' + $_ + '.cs') }
Add-Type -Path ($sources + $harness) -ReferencedAssemblies System.dll,System.Core.dll,System.Web.Extensions.dll
[AIUsageMetrics.LimitsHarness]::Run($resolved,$NodePath)
Write-Output 'PASS: limits runner starts, finishes, avoids overlap, retries failed/unchanged output and stops its owned hung process'
