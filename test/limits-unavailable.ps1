$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$sources = @('Summary','Format','FocusLogic','FocusTheme','FocusPopup') | ForEach-Object { Join-Path $repoRoot ('widget/' + $_ + '.cs') }
Add-Type -Path $sources -ReferencedAssemblies System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
function Require($condition, [string]$message) { if (-not $condition) { throw $message } }
$now = [DateTimeOffset]::Parse('2026-11-10T20:00:00')
$dot = ' ' + [char]0x00b7 + ' '
$account = New-Object AIUsageMetrics.LimitAccount
$account.Status = 'ok'
Require ([AIUsageMetrics.LimitsFormat]::Status($account,$now) -eq '') 'Ok has no status'
$account.Status = 'signed-out'
Require ([AIUsageMetrics.LimitsFormat]::Status($account,$now) -eq 'Signed out') 'Default signed out unchanged'
$account.Message = 'Please sign in'
$account.LastGoodAt = $now.AddDays(-2)
Require ([AIUsageMetrics.LimitsFormat]::Status($account,$now) -eq 'Please sign in') 'Signed out message unchanged'
$account.Status = 'not-found'; $account.Message = 'Claude Code not found'
Require ([AIUsageMetrics.LimitsFormat]::Status($account,$now) -eq $account.Message) 'Not found unchanged'
$account.LastGoodAt = $null
foreach ($status in @('unavailable','error')) {
    $account.Status = $status
    $prefix = if ($status -eq 'unavailable') { "Claude didn't report limits${dot}sign in again" } else { "Couldn't check" }
    Require ([AIUsageMetrics.LimitsFormat]::Status($account,$now) -eq $prefix) "$status without old values"
    foreach ($case in @(@('2026-11-10T19:43:00','from 19:43'),@('2026-11-09T19:43:00','from yesterday 19:43'),@('2026-11-08T19:43:00','from 8 Nov 19:43'))) {
        $account.LastGoodAt = [DateTimeOffset]::Parse($case[0])
        Require ([AIUsageMetrics.LimitsFormat]::Status($account,$now) -eq ($prefix + $dot + $case[1])) "$status $($case[1])"
    }
    $account.LastGoodAt = $null
}
$account.Status = 'error'; $account.LastGoodAt = [DateTimeOffset]::Parse('2026-11-09T23:59:00')
$midnight = [DateTimeOffset]::Parse('2026-11-10T00:01:00')
Require ([AIUsageMetrics.LimitsFormat]::Status($account,$midnight) -eq ("Couldn't check${dot}from yesterday 23:59")) 'Local day boundary, not elapsed 24 hours'
Require (-not [AIUsageMetrics.LimitsFormat]::OldValues($account,$midnight)) 'Recent values across midnight'
$account.LastGoodAt = $now.AddMinutes(-30)
Require (-not [AIUsageMetrics.LimitsFormat]::OldValues($account,$now)) 'Exactly thirty minutes is secondary'
$account.LastGoodAt = $now.AddMinutes(-30).AddTicks(-1)
Require ([AIUsageMetrics.LimitsFormat]::OldValues($account,$now)) 'Older than thirty minutes warns'
$account.Status = 'ok'
Require (-not [AIUsageMetrics.LimitsFormat]::OldValues($account,$now)) 'Ok does not get failure warning'
$account.Status = 'unavailable'; $account.LastGoodAt = [DateTimeOffset]::Parse('2026-11-09T19:43:00')
$culture = [Threading.Thread]::CurrentThread.CurrentCulture
try {
    [Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::GetCultureInfo('fr-FR')
    Require ([AIUsageMetrics.LimitsFormat]::ValueAge($account,$now) -eq 'from yesterday 19:43') 'Invariant relative date'
    $account.LastGoodAt = $now.AddDays(-2)
    Require ([AIUsageMetrics.LimitsFormat]::ValueAge($account,$now) -eq 'from 8 Nov 20:00') 'Invariant English month'
    $account.LastGoodAt = $account.LastGoodAt.ToUniversalTime()
    Require ([AIUsageMetrics.LimitsFormat]::ValueAge($account,$now) -eq 'from 8 Nov 20:00') 'UTC stored time displays in local time'
} finally { [Threading.Thread]::CurrentThread.CurrentCulture = $culture }
$account.LastGoodAt = [DateTimeOffset]::Parse('2026-11-09T19:43:00')
$bitmap = New-Object Drawing.Bitmap(360,560)
$g = [Drawing.Graphics]::FromImage($bitmap)
$font = [AIUsageMetrics.FocusDrawing]::Font(11,$false,'Text')
try {
    $full = [AIUsageMetrics.LimitsFormat]::Status($account,$now)
    $measure = [Func[string,bool]] { param($value) $g.MeasureString($value,$font,1000,[Drawing.StringFormat]::GenericTypographic).Width -le 302 }
    Require (-not $measure.Invoke($full)) 'Longest status requires fallback at actual card width'
    $fitted = [AIUsageMetrics.LimitsFormat]::FitStatus($account,$now,$measure)
    Require ($fitted -eq 'from yesterday 19:43') 'Fallback retains age only'
    Require ($measure.Invoke($fitted)) 'Age fits in card'
    $account.Status = 'error'
    Require ([AIUsageMetrics.LimitsFormat]::FitStatus($account,$now,$measure) -eq [AIUsageMetrics.LimitsFormat]::Status($account,$now)) 'Fitting status stays complete'
} finally { $font.Dispose(); $g.Dispose(); $bitmap.Dispose() }

# Draw in memory and inspect status pixels, including the separate machine line.
$popup = New-Object AIUsageMetrics.FocusPopup
try {
    $popup.AnimationsEnabled = $false; $popup.SelectView(1)
    $summary = Get-Content -LiteralPath (Join-Path $repoRoot 'test/fixtures/widget/summary-sample.json') -Raw | ConvertFrom-Json
    $summary | Add-Member NoteProperty devices @(@{id='local';name='Laptop';local=$true})
    $popup.SetSummary([AIUsageMetrics.Summary]::Parse(($summary | ConvertTo-Json -Depth 15 -Compress)),$false,'')
    foreach ($dark in @($false,$true)) {
        $popup.SetTheme($dark)
        $theme = New-Object AIUsageMetrics.FocusTheme($dark)
        foreach ($minutes in @(5,31)) {
            $at = [DateTimeOffset]::Now.AddMinutes(-$minutes)
            $atMs = ($at.ToUniversalTime() - [DateTimeOffset]'1970-01-01T00:00:00Z').TotalMilliseconds
            $snapshot = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;accounts=@(@{id='claude';source='claude';name='Claude';plan='Max';status='unavailable';device='Desktop';lastGoodAtMs=$atMs;windows=@(@{label='Weekly';kind='weekly';usedPercent=2;resetsAtMs=$null})})} | ConvertTo-Json -Depth 8 -Compress))
            $popup.SetLimits($snapshot,$false)
            $bitmap = New-Object Drawing.Bitmap(360,560)
            try {
                $popup.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,360,560)))
                $expected = if ($minutes -gt 30) { $theme.Warn } else { $theme.Secondary }
                $pixels = 0
                for ($y=149; $y -lt 167; $y++) { for ($x=30; $x -lt 332; $x++) { if ($bitmap.GetPixel($x,$y).ToArgb() -eq $expected.ToArgb()) { $pixels++ } } }
                Require ($pixels -gt 0) 'Status uses the expected warning or secondary ink'
                $viaPixels = 0
                for ($y=171; $y -lt 189; $y++) { for ($x=30; $x -lt 130; $x++) { if ($bitmap.GetPixel($x,$y).ToArgb() -eq $theme.Secondary.ToArgb()) { $viaPixels++ } } }
                Require ($viaPixels -gt 0) 'Machine line has separate visible space below status'
            } finally { $bitmap.Dispose() }
        }
    }
} finally { $popup.Dispose() }
Write-Output 'PASS: unavailable status, local ages, width fallback and warning rendering'
