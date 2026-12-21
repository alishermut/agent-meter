import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openDb, upsertRecord, totals } from '../collector/lib/db.mjs';
import { buildSummary } from '../collector/lib/summary.mjs';
import { queryApi } from '../dashboard/api.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows PowerShell' };
function directory(t, beforeCleanup = () => {}) {
  const dir = fs.mkdtempSync(path.join(root, '.tokens-'));
  t.after(() => {
    beforeCleanup();
    assert.equal(path.dirname(dir), path.resolve(root));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('summary and dashboard rank tokens before cost, retain pricing data, and paginate sessions by tokens', t => {
  const dir = directory(t, () => db.close());
  const db = openDb(path.join(dir, 'usage.db'));
  const now = new Date(2026, 10, 5, 12).getTime();
  const rows = [
    ['tiny', 1, 100], ['top', 900, 0], ['tie-z', 100, 5], ['tie-b', 100, 6], ['tie-a', 100, 6]
  ];
  for (const [id, tokens, cost] of rows) upsertRecord(db, { id, tool: 'claude', account: id,
    model: 'm', session_id: id, ts_ms: now - tokens, input: tokens, thinking: 999,
    cost_usd: cost, cost_source: cost ? 'reported' : 'unknown' });
  const summary = buildSummary(db, { now });
  for (const range of Object.values(summary.ranges)) {
    assert.deepEqual(range.tools.map(row => row.id), ['top', 'tie-a', 'tie-b', 'tie-z', 'tiny']);
    assert.equal(range.tokens, 1201);
    assert.equal(range.costUsd, totals(db, range.from, range.to).costUsd);
  }
  assert.equal(summary.unknownModels[0].records, 1);
  assert.deepEqual(summary.warnings, []);
  const options = { now, config: {}, collecting: false, dataDir: '', dbBytes: 0 };
  const apiSummary = queryApi(db, '/api/summary', new URLSearchParams({ range: 'today' }), options);
  assert.deepEqual(apiSummary.tools, summary.ranges.today.tools);
  const range = { from: summary.ranges.today.from, to: summary.ranges.today.to, limit: '2', sort: 'tokens' };
  const first = queryApi(db, '/api/sessions', new URLSearchParams(range), options);
  assert.equal(first.total, 5); assert.equal(first.sessions[0].sessionId, 'top');
  assert.deepEqual(first.sessions.map(row => row.tokens), [900, 100]);
  const last = queryApi(db, '/api/sessions', new URLSearchParams({ ...range, offset: '4' }), options);
  assert.equal(last.sessions[0].sessionId, 'tiny');
  assert.throws(() => queryApi(db, '/api/sessions', new URLSearchParams({ ...range, sort: 'invalid' }), options), /sort/);
});

test('Focus previews cover all tabs, themes and scales; the long Claude account name fits', windowsOnly, t => {
  const dir = directory(t), output = path.join(dir, 'images');
  const outFile = path.join(dir, 'out.json'), errFile = path.join(dir, 'err.txt');
  const out = fs.openSync(outFile, 'w'), err = fs.openSync(errFile, 'w');
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const script = `
    $ErrorActionPreference='Stop'
    $result = & ${quote(path.join(root, 'scripts', 'render-widget-preview.ps1'))} -OutputDirectory ${quote(output)} | ConvertFrom-Json
    $sample = [AIUsageMetrics.Summary]::Parse([IO.File]::ReadAllText(${quote(path.join(root, 'test', 'fixtures', 'widget', 'summary-sample.json'))}))
    $sample.Today.Tools[0].Name = 'Claude (Globex)'
    $longNames = @(foreach ($scale in @(1,1.5)) {
      $control = New-Object AIUsageMetrics.FocusPopup
      $bitmap = $null; $graphics = $null; $font = $null; $strong = $null; $format = $null
      try {
        $control.AnimationsEnabled = $false
        $control.RenderScale = $scale
        $control.SetSummary($sample,$false,'')
        $bitmap = New-Object Drawing.Bitmap($control.Width,$control.Height)
        $bitmap.SetResolution(96,96)
        $control.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$control.Width,$control.Height)))
        $name = 'long-name-' + [int]($scale*100) + '.png'
        $bitmap.Save((Join-Path ${quote(dir)} $name),[Drawing.Imaging.ImageFormat]::Png)
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        $font = [AIUsageMetrics.FocusDrawing]::Font(13,$false,'Text')
        $strong = [AIUsageMetrics.FocusDrawing]::Font(13,$true,'Text')
        $format = [Drawing.StringFormat]::GenericTypographic.Clone()
        $format.FormatFlags = [Drawing.StringFormatFlags]::NoWrap -bor [Drawing.StringFormatFlags]::MeasureTrailingSpaces
        $nameWidth = $graphics.MeasureString($sample.Today.Tools[0].Name,$font,[int]::MaxValue,$format).Width
        $value = [AIUsageMetrics.Format]::DetailTokens($sample.Today.Tools[0].Tokens)
        $available = 326 - $graphics.MeasureString($value,$strong,[int]::MaxValue,$format).Width - 16
        [pscustomobject]@{ file=$name; nameWidth=$nameWidth; available=$available; text=$control.VisibleText() }
      } finally {
        if ($format) { $format.Dispose() }; if ($font) { $font.Dispose() }; if ($strong) { $strong.Dispose() }
        if ($graphics) { $graphics.Dispose() }; if ($bitmap) { $bitmap.Dispose() }; $control.Dispose()
      }
    })
    $result | Add-Member -NotePropertyName longNames -NotePropertyValue $longNames
    $result | ConvertTo-Json -Depth 8 -Compress
  `;
  let child;
  try {
    child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      cwd: root, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true,
      stdio: ['ignore', out, err], timeout: 60000
    });
  } finally { fs.closeSync(out); fs.closeSync(err); }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, fs.readFileSync(errFile, 'utf8'));
  const result = JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(result.unknownModelsRetained, 1);
  assert.deepEqual(result.compactSamples, ['218M', '9.99B', '44.9B', '10.0B']);
  const names = ['icons.png', 'popup-importing-100.png'];
  for (const theme of ['light', 'dark']) for (const scale of [100, 150]) for (const tab of ['', '-week', '-month'])
    names.push(`popup-${theme}${tab}-${scale}.png`);
  assert.deepEqual(result.files.map(file => file.file).sort(), names.sort());
  for (const preview of result.files) {
    const bytes = fs.readFileSync(path.join(output, preview.file));
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    assert.ok(bytes.length > 1000);
    const expected = preview.file === 'icons.png' ? [660, 774] : preview.file.includes('-150') ? [540, 840] : [360, 560];
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], expected);
    if (!preview.text) continue;
    assert.equal(preview.children, 0);
    assert.ok(preview.inkPixels > 100, `${preview.file} must contain rendered controls`);
    assert.doesNotMatch(preview.text, /\$|Unknown models/);
    assert.match(preview.text, /Refresh/); assert.match(preview.text, /Open dashboard/);
    if (!preview.file.includes('importing')) {
      for (const label of ['Today', '7 days', '30 days', ['218M', '9.99B', '44.9B'][preview.tab], 'Claude (Acme)'])
        assert.ok(preview.text.includes(label), `${preview.file}: ${label}`);
      assert.match(preview.text, /Input \S+ \| Output \S+ \| Cache \S+/);
    }
  }
  assert.equal(result.longNames.length, 2);
  for (const sample of result.longNames) {
    assert.ok(sample.nameWidth <= sample.available, 'full account name fits beside the token count');
    assert.ok(sample.text.includes('Claude (Globex)'));
    assert.doesNotMatch(sample.text, /\u2026|\$/);
    const png = fs.readFileSync(path.join(dir, sample.file));
    const expected = sample.file.includes('-150') ? [540, 840] : [360, 560];
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], expected);
    assert.ok(png.length > 1000);
  }
});
