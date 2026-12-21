import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openDb, upsertRecord, totals } from '../collector/lib/db.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(root, '.focus-'));
  t.after(() => { assert.equal(path.dirname(dir), path.resolve(root)); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
function powershell(dir, args) {
  const output = path.join(dir, 'out.json'), errors = path.join(dir, 'err.txt');
  const out = fs.openSync(output, 'w'), err = fs.openSync(errors, 'w');
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', ...args], { cwd: root,
      env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true, stdio: ['ignore', out, err], timeout: 60000 });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errors, 'utf8'));
  return JSON.parse(fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, ''));
}
let evaluated;
function logic(t) {
  if (evaluated) return evaluated;
  const dir = temporary(t);
  const sources = ['Format', 'Summary', 'FocusLogic', 'FocusTheme', 'FocusPopup', 'IconRenderer'].map(name => quote(path.join(root, 'widget', `${name}.cs`))).join(',');
  evaluated = powershell(dir, ['-Command', `
    $ErrorActionPreference='Stop'
    Add-Type -Path @(${sources}) -ReferencedAssemblies System.dll,System.Core.dll,System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll
    $summary=[AIUsageMetrics.Summary]::Parse([IO.File]::ReadAllText(${quote(path.join(root, 'test', 'fixtures', 'widget', 'summary-sample.json'))}))
    $control=New-Object AIUsageMetrics.FocusPopup
    $control.AnimationsEnabled=$false
    $control.SetSummary($summary,$false,'')
    try {
      $texts=@(0,1,2 | ForEach-Object { $control.SelectedPeriod=$_; $control.VisibleText() })
      $control.SetSummary($summary,$false,'node.exe unavailable')
      $node=$control.ErrorText()
      $control.SetSummary($summary,$false,'read failure')
      $failure=$control.ErrorText()
      $control.SetSummary($summary,$false,'')
      $clean=$control.ErrorText()
      $control.SelectedPeriod=1
      $control.SetSummary($summary,$true,'')
      $retained=$control.SelectedPeriod
      $control.SetSummary($null,$true,'')
      $importing=$control.VisibleText()
      $light=New-Object AIUsageMetrics.FocusTheme($false)
      $dark=New-Object AIUsageMetrics.FocusTheme($true)
      [ordered]@{
        indices=@(-1,0,1,2,99 | ForEach-Object { [AIUsageMetrics.FocusLogic]::Select($_) })
        keys=@([AIUsageMetrics.FocusLogic]::Key(0,'Left'),[AIUsageMetrics.FocusLogic]::Key(2,'Right'),[AIUsageMetrics.FocusLogic]::Key(1,'Home'),[AIUsageMetrics.FocusLogic]::Key(0,'End'),[AIUsageMetrics.FocusLogic]::Key(1,'Up'))
        tabs=@([AIUsageMetrics.FocusLogic]::Tab(2,$false),[AIUsageMetrics.FocusLogic]::Tab(0,$true))
        easing=@(-1,0,0.275,1,2 | ForEach-Object { [AIUsageMetrics.FocusLogic]::Ease($_) })
        curve=@(0..200 | ForEach-Object { [AIUsageMetrics.FocusLogic]::Ease($_/200.0) })
        close=@(0,0.5,1 | ForEach-Object { [AIUsageMetrics.FocusLogic]::EaseIn($_) })
        widths=@([AIUsageMetrics.FocusLogic]::SplitWidths(326,703000,935000,216570684))
        zero=@([AIUsageMetrics.FocusLogic]::SplitWidths(326,0,0,0))
        cacheOnly=@([AIUsageMetrics.FocusLogic]::SplitWidths(326,0,0,100))
        noCache=@([AIUsageMetrics.FocusLogic]::SplitWidths(326,100,100,0))
        skew=@([AIUsageMetrics.FocusLogic]::SplitWidths(326,1,1000000,0))
        tiny=@([AIUsageMetrics.FocusLogic]::SplitWidths(4,1,1,100000))
        share=[AIUsageMetrics.FocusLogic]::Share(127300000,218208684,326)
        compact=@(218208684L,9990000000L,44900000000L | ForEach-Object { [AIUsageMetrics.Format]::CompactTokens($_) })
        detail=@(703000L,935000L,216570684L,127300000L,51500000L | ForEach-Object { [AIUsageMetrics.Format]::DetailTokens($_) })
        exact=[AIUsageMetrics.Format]::ExactTokens(218208684)
        activity=[AIUsageMetrics.Format]::Activity($summary.Week)
        missingRecords=[AIUsageMetrics.Summary]::Parse('{}').Today.Records
        texts=$texts; node=$node; failure=$failure; clean=$clean; importing=$importing; retained=$retained
        light=@($light.Background.ToArgb(),$light.Text.ToArgb(),$light.Input.ToArgb(),$light.Output.ToArgb(),$light.Cache.ToArgb())
        dark=@($dark.Background.ToArgb(),$dark.Secondary.ToArgb(),$dark.Link.ToArgb())
      } | ConvertTo-Json -Depth 8 -Compress
    } finally { $control.Dispose() }
  `]);
  return evaluated;
}

test('Focus segmented keyboard navigation and Bezier easing are pure and deterministic', windowsOnly, t => {
  const result = logic(t);
  assert.deepEqual(result.indices, [0, 0, 1, 2, 2]);
  assert.deepEqual(result.keys, [2, 0, 0, 2, 1]);
  assert.deepEqual(result.tabs, [0, 2]);
  assert.deepEqual(result.easing.slice(0, 2), [0, 0]);
  assert.ok(Math.abs(result.easing[2] - .8) < 1e-8);
  assert.deepEqual(result.easing.slice(3), [1, 1]);
  assert.deepEqual(result.close, [0, .125, 1]);
  for (let i = 1; i < result.curve.length; i++) assert.ok(result.curve[i] >= result.curve[i - 1]);
  assert.equal(result.retained, 1);
});

test('Focus formatting, states and split shares preserve token semantics without displaying prices', windowsOnly, t => {
  const result = logic(t);
  assert.deepEqual(result.compact, ['218M', '9.99B', '44.9B']);
  assert.deepEqual(result.detail, ['703K', '935K', '216.6M', '127.3M', '51.5M']);
  assert.equal(result.exact, '218,208,684 tokens');
  assert.equal(result.activity, '256 sessions · 32,698 model calls');
  assert.equal(result.missingRecords, 0);
  assert.deepEqual(result.widths, [3, 3, 316]);
  assert.deepEqual(result.zero, [0, 0, 0]);
  assert.deepEqual(result.cacheOnly, [0, 0, 326]);
  assert.deepEqual(result.noCache, [162, 162, 0]);
  assert.deepEqual(result.skew, [3, 321, 0]);
  assert.ok(result.tiny.every(value => value >= 0));
  assert.ok(Math.abs(result.share - 326 * 127300000 / 218208684) < 1e-9);
  assert.equal(result.clean, '');
  assert.match(result.node, /Set nodePath in config\.json/);
  assert.match(result.failure, /Collector error/);
  assert.match(result.importing, /Importing your history/);
  for (const text of [...result.texts, result.importing, result.node, result.failure]) assert.doesNotMatch(text, /\$|Unknown models/);
  const color = hex => (parseInt(hex, 16) | 0xff000000);
  assert.deepEqual(result.light, ['FAFAFA', '1A1A1A', '2F6FEB', 'D9731A', 'A2A7AE'].map(color));
  assert.deepEqual(result.dark, ['1F1F1F', 'C2C2C2', '7FD4FF'].map(color));
  const luminance = hex => {
    const channels = hex.match(/../g).map(part => parseInt(part, 16) / 255)
      .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
  };
  for (const [foreground, background] of [['1A1A1A', 'FAFAFA'], ['5B5B5B', 'FAFAFA'], ['5B5B5B', 'EDEDED'],
    ['0F5FA8', 'FAFAFA'], ['FFFFFF', '1F1F1F'], ['C2C2C2', '1F1F1F'], ['C2C2C2', '2D2D2D'], ['7FD4FF', '1F1F1F']]) {
    const a = luminance(foreground), b = luminance(background);
    assert.ok((Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5);
  }
});

test('Focus model calls come from summary range record counts without changing stored costs', t => {
  const dir = temporary(t), db = openDb(path.join(dir, 'usage.db'));
  try {
    const now = new Date(2026, 10, 4, 12).getTime();
    for (let i = 0; i < 4; i++) upsertRecord(db, { id: String(i), ts_ms: now - i * 86400000,
      tool: 'pi', model: 'm', session_id: 's', input: 10, cost_usd: .5 });
    for (const range of Object.values(buildSummary(db, { now }).ranges)) {
      const expected = totals(db, range.from, range.to);
      assert.equal(range.records, expected.records);
      assert.equal(range.costUsd, expected.costUsd);
      assert.equal(range.tokens, expected.tokens);
    }
  } finally { db.close(); }
});

test('Focus previews render every tab/theme/scale and importing state without launching the widget', windowsOnly, t => {
  const dir = temporary(t), output = path.join(dir, 'images');
  const result = powershell(dir, ['-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'render-widget-preview.ps1'), '-OutputDirectory', output]);
  const names = [];
  for (const theme of ['light', 'dark']) for (const scale of [100, 150]) for (const tab of ['', '-week', '-month']) names.push(`popup-${theme}${tab}-${scale}.png`);
  names.push('popup-importing-100.png', 'icons.png');
  assert.deepEqual(result.files.map(file => file.file).sort(), names.sort());
  assert.equal(result.unknownModelsRetained, 1);
  for (const preview of result.files) {
    const bytes = fs.readFileSync(path.join(output, preview.file));
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG'); assert.ok(bytes.length > 1000);
    const expected = preview.file === 'icons.png' ? [660, 774] : preview.file.includes('-150') ? [540, 840] : [360, 560];
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], expected);
    if (!preview.text) continue;
    assert.equal(preview.children, 0); assert.ok(preview.inkPixels > 500);
    assert.doesNotMatch(preview.text, /\$|Unknown models/);
    assert.match(preview.text, /Refresh/); assert.match(preview.text, /Open dashboard/);
    if (preview.file.includes('importing')) assert.match(preview.text, /Importing your history/);
    else {
      assert.ok(preview.text.includes(['218M tokens', '9.99B tokens', '44.9B tokens'][preview.tab]));
      assert.ok(preview.text.includes(['727 model calls', '32,698 model calls', '141,944 model calls'][preview.tab]));
      assert.match(preview.text, /Claude \(Acme\)/);
    }
  }
});
