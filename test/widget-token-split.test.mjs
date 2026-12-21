import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { splitTenths } from '../dashboard/public/format.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };
test('widget split formatting, minimum widths, exact hover hit-testing and zero state run via Add-Type', windowsOnly, t => {
  const dir = fs.mkdtempSync(path.join(root, '.split-'));
  t.after(() => { assert.equal(path.dirname(dir), path.resolve(root)); fs.rmSync(dir, { recursive: true, force: true }); });
  const cases = [[6, 0, 979, 15], [1, 0, 1, 1], [1, 0, 1, 4], [0, 0, 0, 0], [1e300, 0, 1e300, 1e300]];
  let seed = 123;
  for (let i = 0; i < 25; i++) cases.push(Array.from({ length: 4 }, () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; }));
  const outFile = path.join(dir, 'result.json'), errFile = path.join(dir, 'errors.txt');
  const out = fs.openSync(outFile, 'w'), err = fs.openSync(errFile, 'w');
  const sources = ['Format', 'Summary', 'FocusLogic', 'FocusTheme', 'FocusPopup'].map(name => quote(path.join(root, 'widget', name + '.cs'))).join(',');
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -Path @(${sources}) -ReferencedAssemblies System.dll,System.Core.dll,System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll
    $cases=ConvertFrom-Json ${quote(JSON.stringify(cases))}
    $results=@(foreach($c in $cases) { ,@([AIUsageMetrics.Format]::CachePercentTenths($c[0],$c[1],$c[2],$c[3])) })
    $summary=[AIUsageMetrics.Summary]::Parse('{"ranges":{"today":{"input":1570000,"output":1900000,"cacheRead":42342989886,"cacheWrite":657068400}}}')
    $popup=New-Object AIUsageMetrics.FocusPopup
    try {
      $popup.SetSummary($summary,$false,'')
      $hits=@(for($y=0;$y -lt 460;$y++) { $text=$popup.TooltipTextAt((New-Object Drawing.Point(100,$y))); if($text.StartsWith('Cache read:')) { $text } })
      [ordered]@{
        percentages=$results
        fresh=@(1570000,1900000,138400000,703000,0,999999,1005000 | ForEach-Object { [AIUsageMetrics.Format]::FreshTokens($_) })
        zero=@([AIUsageMetrics.Format]::CachePercentages((New-Object AIUsageMetrics.RangeSummary)))
        widths=@([AIUsageMetrics.FocusLogic]::CacheSplitWidths(326,979,15,6))
        tiny=@([AIUsageMetrics.FocusLogic]::CacheSplitWidths(4,100,1,1))
        empty=@([AIUsageMetrics.FocusLogic]::CacheSplitWidths(326,0,0,0))
        readOnly=@([AIUsageMetrics.FocusLogic]::CacheSplitWidths(326,100,0,0))
        tooltip=[AIUsageMetrics.Format]::CacheSplitTooltip($summary.Today)
        hits=$hits
        visible=$popup.VisibleText()
      } | ConvertTo-Json -Depth 8 -Compress
    } finally { $popup.Dispose() }
  `;
  let child;
  try { child = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true, stdio: ['ignore', out, err], timeout: 60000
  }); } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errFile, 'utf8'));
  const result = JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(result.percentages, cases.map(row => splitTenths(...row)));
  assert.deepEqual(result.fresh, ['1.57M', '1.90M', '138.4M', '703K', '0', '1.00M', '1.01M']);
  assert.deepEqual(result.zero, ['0.0%', '0.0%', '0.0%']); assert.deepEqual(result.empty, [0, 0, 0]);
  assert.equal(result.widths[1] >= 3, true); assert.equal(result.widths[2] >= 3, true);
  assert.ok(Math.abs(result.widths.reduce((a, b) => a + b, 0) + 4 - 326) < 1e-9);
  assert.deepEqual(result.readOnly, [316, 3, 3]); assert.ok(result.tiny.every(value => value >= 0));
  assert.match(result.tooltip, /Cache read: 42,342,989,886 tokens/);
  assert.match(result.tooltip, /Cache write: 657,068,400 tokens/);
  assert.match(result.tooltip, /Input \+ output: 3,470,000 tokens/);
  assert.ok(result.hits.length > 0); assert.equal(result.hits[0], result.tooltip);
  assert.match(result.visible, /Input 1\.57M.*Output 1\.90M.*Cache read.*write.*in \+ out.*not from cache/);
});
