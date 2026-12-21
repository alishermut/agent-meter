import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };

const root = fileURLToPath(new URL('../', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
function powershell(t, script) {
  const dir = fs.mkdtempSync(path.join(root, '.schedule-test-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const output = path.join(dir, 'out.json'), errors = path.join(dir, 'err.txt');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  const scriptFile = path.join(dir, 'test.ps1');
  fs.writeFileSync(scriptFile, `$ErrorActionPreference='Stop'\n${script(dir)}`);
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
      cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
      stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errors, 'utf8'));
  return JSON.parse(fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
}

test('UI-free collector schedule covers startup, failure ladder, success, missed exits and hung boundaries', windowsOnly, t => {
  const result = powershell(t, () => `
    Add-Type -Path ${quote(path.join(root, 'widget/CollectorSchedule.cs'))}
    $now=[DateTimeOffset]::Parse('2026-11-02T09:02:00+05:00')
    $s=New-Object AIUsageMetrics.CollectorSchedule($now)
    $before=$s.Decide($now.AddSeconds(14.999),$false,$false).ToString()
    $due=$s.Decide($now.AddSeconds(15),$false,$false).ToString()
    $delays=@(); $successes=@(); $failures=@(); $decisions=@()
    foreach ($code in @($null,7,0,0)) {
      $start=$s.NextRun; $s.Begin($start,$now)
      $end=$start.AddSeconds(75)
      # No replacement summary, even when the collector exits zero.
      $successes+= $s.Finish($end,$code,$now)
      $delays+=($s.NextRun-$end).TotalSeconds
      $failures+=$s.Failures
      $decisions+=$s.Decide($s.NextRun.AddMilliseconds(-1),$false,$false).ToString()
      $decisions+=$s.Decide($s.NextRun,$false,$false).ToString()
    }
    $start=$s.NextRun; $s.Begin($start,$now)
    $end=$start.AddSeconds(10); $success=$s.Finish($end,0,$end)
    $reset=$s.Failures; $normal=($s.NextRun-$end).TotalSeconds
    $exitRecorded=$s.LastExit -eq $end -and $s.LastExitCode -eq 0 -and $s.LastSuccessfulSummary -eq $end
    $s.Request($end)
    $wakeDelay=($s.NextRun-$end).TotalSeconds
    $s.Request($end.AddSeconds(2))
    $wakeNotPostponed=($s.NextRun-$end).TotalSeconds
    $start=$s.NextRun; $s.Begin($start,$end)
    $active=$s.Decide($start.AddMinutes(19),$true,$false).ToString()
    $exact20=$s.Decide($start.AddMinutes(20),$true,$false).ToString()
    $after20=$s.Decide($start.AddMinutes(20).AddMilliseconds(1),$true,$false).ToString()
    $s.MarkLongRunning()
    $warnOnce=$s.Decide($start.AddMinutes(21),$true,$false).ToString()
    $before45=$s.Decide($start.AddMinutes(45).AddMilliseconds(-1),$true,$false).ToString()
    $exact45=$s.Decide($start.AddMinutes(45),$true,$false).ToString()
    $missedExit=$s.Decide($start.AddHours(4),$true,$true).ToString()
    $lostHandle=$s.Decide($start.AddMinutes(1),$false,$false).ToString()
    $end=$start.AddMinutes(2); [void]$s.Finish($end,$null,$end)
    $unknownCleared= -not $s.Running -and $null -eq $s.LastExitCode
    $unknownRetry=($s.NextRun-$end).TotalSeconds
    $s.Request($end.AddSeconds(1))
    $failureRetained=$s.Failures
    $noPostpone=$s.NextRun
    $s.Request($end.AddMinutes(5))
    $pendingPreserved=$s.NextRun -eq $noPostpone
    $fresh=New-Object AIUsageMetrics.CollectorSchedule($now)
    $fresh.Begin($now,$null)
    $missingSummary=$fresh.Finish($now.AddSeconds(1),0,$null)
    $fresh.Begin($now,$now)
    $unchangedSummary=$fresh.Finish($now.AddSeconds(1),0,$now)
    $fresh.Begin($now,$now.AddMinutes(-10))
    $oldSummary=$fresh.Finish($now.AddSeconds(1),0,$now.AddMinutes(-1))
    $fresh.Begin($now,$null)
    $nonzeroWithSummary=$fresh.Finish($now.AddSeconds(1),9,$now.AddSeconds(1))
    $fresh.Begin($now,$null)
    $firstSummary=$fresh.Finish($now.AddSeconds(1),0,$now.AddSeconds(1))
    $fresh.Begin($now,$null)
    $warnReset=$fresh.Decide($now.AddMinutes(21),$true,$false).ToString()
    $jumpToHung=$fresh.Decide($now.AddHours(4),$true,$false).ToString()
    [ordered]@{ before=$before; due=$due; delays=$delays; successes=$successes; failures=$failures; decisions=$decisions
      success=$success; reset=$reset; normal=$normal; exitRecorded=$exitRecorded
      wakeDelay=$wakeDelay; wakeNotPostponed=$wakeNotPostponed; active=$active
      exact20=$exact20; after20=$after20; warnOnce=$warnOnce; before45=$before45; exact45=$exact45
      missedExit=$missedExit; lostHandle=$lostHandle; unknownCleared=$unknownCleared; unknownRetry=$unknownRetry
      failureRetained=$failureRetained; pendingPreserved=$pendingPreserved
      missingSummary=$missingSummary; unchangedSummary=$unchangedSummary; oldSummary=$oldSummary
      nonzeroWithSummary=$nonzeroWithSummary; firstSummary=$firstSummary; warnReset=$warnReset; jumpToHung=$jumpToHung
    } | ConvertTo-Json -Compress
  `);
  assert.equal(result.before, 'Wait'); assert.equal(result.due, 'Start');
  assert.deepEqual(result.delays, [60, 300, 600, 600]);
  assert.deepEqual(result.successes, [false, false, false, false]);
  assert.deepEqual(result.failures, [1, 2, 3, 3]);
  assert.deepEqual(result.decisions, Array.from({ length: 4 }, () => ['Wait', 'Start']).flat());
  assert.equal(result.success, true); assert.equal(result.reset, 0); assert.equal(result.normal, 600);
  assert.equal(result.exitRecorded, true);
  assert.equal(result.wakeDelay, 15); assert.equal(result.wakeNotPostponed, 15);
  assert.equal(result.active, 'Wait'); assert.equal(result.exact20, 'Wait');
  assert.equal(result.after20, 'LogLongRunning'); assert.equal(result.warnOnce, 'Wait');
  assert.equal(result.before45, 'Wait'); assert.equal(result.exact45, 'StopHung');
  assert.equal(result.missedExit, 'ClearExited'); assert.equal(result.lostHandle, 'ClearExited');
  assert.equal(result.unknownCleared, true); assert.equal(result.unknownRetry, 60);
  assert.equal(result.failureRetained, 1); assert.equal(result.pendingPreserved, true);
  for (const key of ['missingSummary', 'unchangedSummary', 'oldSummary', 'nonzeroWithSummary']) assert.equal(result[key], false, key);
  assert.equal(result.firstSummary, true); assert.equal(result.warnReset, 'LogLongRunning');
  assert.equal(result.jumpToHung, 'StopHung');
});

test('widget log appends local one-line timestamps, rotates at 1 MiB and tolerates write failure', windowsOnly, t => {
  const result = powershell(t, dir => `
    Add-Type -Path ${quote(path.join(root, 'widget/WidgetLog.cs'))}
    $directory=${quote(dir)}; $file=Join-Path $directory 'widget.log'
    $log=New-Object AIUsageMetrics.WidgetLog($directory)
    $log.Write("first\r\nentry")
    $log.Write('second entry')
    $appended=[IO.File]::ReadAllLines($file)
    [IO.File]::WriteAllText($file,('x' * (1024*1024-1)))
    $log.Write('rotated entry')
    $oldSize=(Get-Item -LiteralPath ($file+'.1')).Length
    $current=[IO.File]::ReadAllText($file)
    [IO.File]::WriteAllText($file,('y' * (1024*1024)))
    $log.Write('rotated again')
    $replaced=[IO.File]::ReadAllText($file+'.1').StartsWith('y')
    $blocked=Join-Path $directory 'blocked'
    [IO.File]::WriteAllText($blocked,'file blocks directory creation')
    $unwritable=New-Object AIUsageMetrics.WidgetLog($blocked)
    $unwritable.Write('must not throw')
    [ordered]@{ appended=@($appended); oldSize=$oldSize; current=$current; replaced=$replaced
      backups=@(Get-ChildItem -LiteralPath $directory -Filter 'widget.log.*' | Where-Object { $_.Name -ne 'widget.log' }).Count
    } | ConvertTo-Json -Compress
  `);
  assert.equal(result.appended.length, 2);
  assert.match(result.appended[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2} first  entry$/);
  assert.match(result.appended[1], / second entry$/);
  assert.equal(result.oldSize, 1024 * 1024 - 1);
  assert.match(result.current, / rotated entry\r?\n$/);
  assert.equal(result.replaced, true); assert.equal(result.backups, 1);
});

test('popup displays the last update and retrying even while collection is active', windowsOnly, t => {
  const result = powershell(t, () => `
    Add-Type -Path @(${['Format', 'Summary', 'FocusLogic', 'FocusTheme', 'FocusPopup'].map(name => quote(path.join(root, 'widget', name + '.cs'))).join(',')}) -ReferencedAssemblies System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
    $summary=[AIUsageMetrics.Summary]::Parse('{"generatedAt":"2000-01-01T10:17:00+05:00"}')
    $popup=New-Object AIUsageMetrics.FocusPopup
    try {
      $popup.SetSummary($summary,$false,'')
      $idle=$popup.VisibleText()
      $popup.SetSummary($summary,$true,'failure')
      $expected='Last updated '+$summary.GeneratedAt.ToLocalTime().ToString('HH:mm')+' '+[char]0x00b7+' retrying'
      @{ idle=$idle; active=$popup.VisibleText(); expected=$expected } | ConvertTo-Json -Compress
    } finally { $popup.Dispose() }
  `);
  assert.ok(result.idle.includes(result.expected)); assert.ok(result.active.includes(result.expected));
});
