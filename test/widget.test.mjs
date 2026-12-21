import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };
let evaluated;
function logic() {
  if (evaluated) return evaluated;
  const dir = fs.mkdtempSync(path.join(root, '.widget-test-'));
  const outFile = path.join(dir, 'out.json'), errFile = path.join(dir, 'stderr.txt');
  const out = fs.openSync(outFile, 'w'), err = fs.openSync(errFile, 'w');
  const now = '2026-11-01T12:00:00+05:00';
  const pad = n => String(n).padStart(2, '0');
  const day = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const localToday = new Date(), localYesterday = new Date(localToday);
  localYesterday.setDate(localYesterday.getDate() - 1);
  const generated = from => JSON.stringify({ generatedAtMs: Date.now(), ranges: { today: from === undefined ? {} : { from } } });
  const sample = { version: 1, generatedAtMs: Date.parse('2026-11-01T11:45:00+05:00'),
    ok: false, lastRun: { errors: 2 }, warnings: ['Fixture warning'], unknownModels: [{ tool: 'pi', model: 'auto', records: 5 }],
    ranges: { today: { costUsd: 12.34, tokens: 1234567, sessions: 4,
      tools: [{ id: 'claude-code', name: 'Claude', costUsd: 10.5, tokens: 1000000, sessions: 2 }] },
    week: { costUsd: 80.1, tokens: 9750000000 }, month: { costUsd: 512, tokens: 44800000000 } } };
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path @(${quote(path.join(root, 'widget', 'Format.cs'))}, ${quote(path.join(root, 'widget', 'Summary.cs'))}) -ReferencedAssemblies System.dll,System.Core.dll,System.Web.Extensions.dll
    $now = [DateTimeOffset]::Parse(${quote(now)})
    $summary = [AIUsageMetrics.Summary]::Parse(${quote(JSON.stringify(sample))})
    $missing = [AIUsageMetrics.Summary]::Parse('{}')
    $iso = [AIUsageMetrics.Summary]::Parse('{"generatedAt":"2026-11-01T11:30:00+05:00"}')
    $large = [AIUsageMetrics.Summary]::Parse('{"generatedAt":"2026-11-01T11:59:00+05:00","ranges":{"today":{"costUsd":123456789012345,"tokens":9223372036854775807},"week":{"costUsd":345678901234567,"tokens":9223372036854775807},"month":{"costUsd":999999999999999,"tokens":9223372036854775807}}}')
    $bad = [AIUsageMetrics.Summary]::Parse('{"ranges":{"today":{"tokens":"bad","tools":[null,{"id":"pi"}]}}}')
    $todayFrom = [AIUsageMetrics.Summary]::Parse(${quote(generated(day(localToday)))})
    $yesterdayFrom = [AIUsageMetrics.Summary]::Parse(${quote(generated(day(localYesterday)))})
    $noFrom = [AIUsageMetrics.Summary]::Parse(${quote(generated(undefined))})
    $realNow = [DateTimeOffset]::Now
    $invalidRejected = $false
    try { [void][AIUsageMetrics.Summary]::Parse('[]') } catch { $invalidRejected = $true }
    $versionRejected = $false
    try { [void][AIUsageMetrics.Summary]::Parse('{"version":2}') } catch { $versionRejected = $true }
    [ordered]@{
      icons = @(0L,950L,999L,1000L,7449L,7450L,74000L,999499L,999500L,8200000L,820000000L,1200000000L,44000000000L,1200000000000L | ForEach-Object { [AIUsageMetrics.Format]::IconText($_) })
      tokens = @(0,999,1000,1200000,3400000000,999999 | ForEach-Object { [AIUsageMetrics.Format]::CompactTokens($_) })
      tooltip = [AIUsageMetrics.Format]::Tooltip($summary, $now)
      largeTooltip = [AIUsageMetrics.Format]::Tooltip($large, $now)
      missingTooltip = [AIUsageMetrics.Format]::Tooltip($null, $now)
      cost = $summary.Today.CostUsd; tokenCount = $summary.Today.Tokens; sessions = $summary.Today.Sessions
      toolName = $summary.Today.Tools[0].Name; toolCost = $summary.Today.Tools[0].CostUsd
      unknownModels = $summary.UnknownModels; errors = $summary.CollectorErrors; ok = $summary.Ok
      warning = $summary.WarningText(); fresh = -not $summary.IsStale($now)
      exactBoundary = $iso.IsStale($now); afterBoundary = $iso.IsStale($now.AddMilliseconds(1))
      missingStale = $missing.IsStale($now); missingCost = $missing.Month.CostUsd; missingTools = $missing.Week.Tools.Count
      fallbackName = $bad.Today.Tools[0].Name; invalidTokens = $bad.Today.Tokens
      invalidRejected = $invalidRejected; versionRejected = $versionRejected
      rangeFrom = $todayFrom.Today.From; noRangeFrom = $noFrom.Today.From
      todayFresh = -not $todayFrom.IsStale($realNow); yesterdayStale = $yesterdayFrom.IsStale($realNow); noFromFresh = -not $noFrom.IsStale($realNow)
    } | ConvertTo-Json -Depth 8 -Compress
  `;
  let result;
  try {
    result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
      cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  try {
    if (result.error) throw result.error;
    assert.equal(result.status, 0, fs.readFileSync(errFile, 'utf8'));
    evaluated = JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^\uFEFF/, ''));
    return evaluated;
  } finally {
    assert.equal(path.dirname(dir), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('widget icon rounding and compact token formatting run from the pure C# sources', windowsOnly, () => {
  assert.deepEqual(logic().icons, ['0', '950', '999', '1.0K', '7.4K', '7.5K', '74K', '999K', '1.0M', '8.2M', '820M', '1.2B', '44B', '1.2T']);
  assert.deepEqual(logic().tokens, ['0', '999', '1K', '1.2M', '3.4B', '1M']);
});

test('widget tooltips retain range values and updated time within the NotifyIcon limit', windowsOnly, () => {
  const result = logic();
  for (const text of [result.tooltip, result.largeTooltip, result.missingTooltip]) {
    assert.ok(text.length <= 63);
    assert.doesNotMatch(text, /\$/);
  }
  assert.match(result.tooltip, /Today 1\.23M/);
  assert.match(result.tooltip, /7 days 9\.75B/);
  assert.match(result.tooltip, /30 days 44\.8B/);
  assert.match(result.largeTooltip, /updated \d{2}:\d{2}/);
});

test('widget parses summary fields, unknown models and errors while tolerating missing values', windowsOnly, () => {
  const result = logic();
  assert.equal(result.cost, 12.34); assert.equal(result.tokenCount, 1234567); assert.equal(result.sessions, 4);
  assert.equal(result.toolName, 'Claude'); assert.equal(result.toolCost, 10.5);
  assert.equal(result.unknownModels, 1); assert.equal(result.errors, 2); assert.equal(result.ok, false);
  assert.match(result.warning, /Collector error/); assert.match(result.warning, /Unknown models: 1/);
  assert.match(result.warning, /Fixture warning/);
  assert.equal(result.missingCost, 0); assert.equal(result.missingTools, 0);
  assert.equal(result.fallbackName, 'pi'); assert.equal(result.invalidTokens, 0);
  assert.equal(result.invalidRejected, true); assert.equal(result.versionRejected, true);
});

test('widget stale detection handles epoch and ISO timestamps, missing data and the 30-minute boundary', windowsOnly, () => {
  assert.equal(logic().fresh, true);
  assert.equal(logic().exactBoundary, false);
  assert.equal(logic().afterBoundary, true);
  assert.equal(logic().missingStale, true);
});

test('widget treats a summary whose Today range started on an earlier local day as stale after midnight', windowsOnly, () => {
  const result = logic();
  assert.match(result.rangeFrom, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(result.noRangeFrom, '');
  assert.equal(result.todayFresh, true);
  assert.equal(result.yesterdayStale, true);
  assert.equal(result.noFromFresh, true);
});
