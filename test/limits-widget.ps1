param([string]$ArtifactDir)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$sources = @('Summary', 'Format', 'FocusLogic', 'FocusTheme', 'FocusPopup', 'LimitsSchedule') | ForEach-Object { Join-Path $repoRoot ('widget/' + $_ + '.cs') }
Add-Type -Path $sources -ReferencedAssemblies System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
function Require($condition, [string]$message) { if (-not $condition) { throw $message } }
$now = [DateTimeOffset]::Parse('2026-11-04T10:30:00Z')
$schedule = New-Object AIUsageMetrics.LimitsSchedule($now)
Require ($schedule.Decide($now.AddSeconds(29.999),$false,$false).ToString() -eq 'Wait') 'Startup before 30 s'
Require ($schedule.Decide($now.AddSeconds(30),$false,$false).ToString() -eq 'Start') 'Startup at 30 s'
$schedule.Request($now.AddSeconds(20),$true,$false)
Require ($schedule.NextRun -eq $now.AddSeconds(30)) 'Wake must not postpone startup'
$schedule.Begin($now,$null)
$schedule.Request($now,$false,$false)
Require ($schedule.Decide($now.AddMinutes(2),$true,$false).ToString() -eq 'Wait') 'No overlap'
Require ($schedule.Decide($now.AddMinutes(3),$true,$false).ToString() -eq 'StopHung') 'Hang at 3 min'
Require ($schedule.Decide($now.AddMinutes(3),$true,$true).ToString() -eq 'ClearExited') 'Missed exit first'
Require ($schedule.Decide($now,$false,$false).ToString() -eq 'ClearExited') 'Lost process handle'
Require ($schedule.Finish($now.AddMinutes(3),$null,$null,$true) -eq $false) 'Hung result'
Require ($schedule.NextRun -eq $now.AddMinutes(18)) 'Normal delay after hang'
foreach ($code in @($null,3,0)) {
    $schedule.Begin($now,$now)
    Require ($schedule.Finish($now.AddSeconds(1),$code,$now,$false) -eq $false) 'Unchanged file or failed exit'
    Require ($schedule.NextRun -eq $now.AddSeconds(1).AddMinutes(5)) 'Retry after 5 min'
}
$schedule.Begin($now,$null)
Require ($schedule.Finish($now.AddSeconds(1),0,$now.AddSeconds(1),$false)) 'New limits success'
Require ($schedule.NextRun -eq $now.AddSeconds(1).AddMinutes(15)) 'Normal cadence after finish'
$before = $schedule.NextRun
$schedule.Request($now.AddSeconds(1).AddMinutes(5),$false,$true)
Require ($schedule.NextRun -eq $before) 'Opening at exactly 5 min remains fresh'
$schedule.Request($now.AddSeconds(2).AddMinutes(5),$false,$true)
Require ($schedule.NextRun -eq $now.AddSeconds(2).AddMinutes(5)) 'Opening stale checks now'
$schedule.Request($now.AddMinutes(10),$true,$false)
Require ($schedule.NextRun -eq $now.AddSeconds(2).AddMinutes(5)) 'Wake preserves earlier pending run'
$wake = New-Object AIUsageMetrics.LimitsSchedule($now)
$wake.Request($now,$true,$false)
Require ($wake.NextRun -eq $now.AddSeconds(15)) 'Wake delay'

$window = New-Object AIUsageMetrics.LimitWindow
$window.UsedPercent = 84
$window.ResetsAt = $now.AddDays(5).AddHours(1)
Require ([AIUsageMetrics.LimitsFormat]::Percent($window,$now) -eq ('84% used ' + [char]0x00b7 + ' low')) 'Warning percent'
Require ([AIUsageMetrics.LimitsFormat]::ResetText($window,$now) -eq '5d 1h') 'Day countdown'
Require ([AIUsageMetrics.LimitsFormat]::Countdown($now.AddHours(10).AddMinutes(30),$now) -eq '10h 30m') 'Hour countdown'
Require ([AIUsageMetrics.LimitsFormat]::Countdown($now.AddMinutes(45),$now) -eq '45m') 'Minute countdown'
Require ([AIUsageMetrics.LimitsFormat]::Countdown($now.AddSeconds(30),$now) -eq 'now') 'Near reset'
$window.ResetsAt = $now
Require ([AIUsageMetrics.LimitsFormat]::Percent($window,$now) -eq '0% used') 'Expired usage'
Require ([AIUsageMetrics.LimitsFormat]::ResetText($window,$now) -eq 'reset') 'Expired reset'
Require (-not [AIUsageMetrics.LimitsFormat]::Warning($window,$now)) 'Expired is muted'
$window.UsedPercent = $null
Require ([AIUsageMetrics.LimitsFormat]::Percent($window,$now) -eq [string][char]0x2014) 'Unstarted percent'
Require ([AIUsageMetrics.LimitsFormat]::ResetText($window,$now) -eq 'not started') 'Unstarted reset'
$window.UsedPercent = 74.9
$window.ResetsAt = $now.AddHours(1)
Require (-not [AIUsageMetrics.LimitsFormat]::Warning($window,$now)) 'Warning boundary below'
$window.UsedPercent = 75
Require ([AIUsageMetrics.LimitsFormat]::Warning($window,$now)) 'Warning boundary at 75'
$account = New-Object AIUsageMetrics.LimitAccount
$account.Status = 'error'; $account.LastGoodAt = $now
Require ([AIUsageMetrics.LimitsFormat]::Status($account).StartsWith("Couldn't check")) 'Failure status'
$missingAccount = New-Object AIUsageMetrics.LimitAccount
$missingAccount.Status = 'not-found'; $missingAccount.Message = 'Claude Code not found'
Require ([AIUsageMetrics.LimitsFormat]::Status($missingAccount) -eq 'Claude Code not found') 'Missing executable uses account message'
$account.Status = 'signed-out'
Require ([AIUsageMetrics.LimitsFormat]::Status($account) -eq 'Signed out') 'Signed out'
Require ([AIUsageMetrics.LimitsFormat]::AsOf($now.AddDays(-1),$now).Contains('3 Nov')) 'Old Codex date'
Require (-not [AIUsageMetrics.LimitsFormat]::AsOf($now,$now).Contains('Nov')) 'Today Codex time'

$popup = New-Object AIUsageMetrics.FocusPopup
try {
    $popup.AnimationsEnabled = $false
    $popup.SetLimits($null,$true); $popup.SelectView(1)
    Require ($popup.VisibleText().Contains('Checking limits')) 'Initial limits state'
    Require ($popup.Width -eq 360 -and $popup.Height -eq 560) 'Logical dimensions'
    $accounts = @()
    for ($i=0; $i -lt 6; $i++) {
        $accounts += @{ id="account-$i"; name="Claude account $i"; source='claude'; plan='Team'; status='ok'; checkedAtMs=1793788200000; lastGoodAtMs=1793788200000;
            windows=@(@{kind='session';label='Session';usedPercent=$null;resetsAtMs=$null},@{kind='weekly';label='Weekly';usedPercent=84;resetsAtMs=1893456000000}) }
    }
    $snapshot = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;checkedAtMs=1793788200000;accounts=$accounts} | ConvertTo-Json -Depth 8 -Compress))
    $popup.SetLimits($snapshot,$false)
    Require ($popup.VisibleText().Contains('Claude account 5')) 'All accounts accessible'
    Require ($popup.VisibleText().Contains('Limits checked')) 'Header timestamp'
    Require ($popup.VisibleText().Contains('no tokens used')) 'Limits footer'
    $flags = [Reflection.BindingFlags]'Instance,NonPublic'
    $height = $popup.GetType().GetMethod('ListHeight',$flags).Invoke($popup,@())
    Require ($height -gt 397) 'Six accounts need scrolling'
    $popup.GetType().GetField('scroll',$flags).SetValue($popup,[single]100000)
    $popup.SetLimits($snapshot,$false)
    $offset = $popup.GetType().GetField('scroll',$flags).GetValue($popup)
    Require ($offset -eq ($height-397)) 'Scroll stays within list'
    $popup.GetType().GetField('scroll',$flags).SetValue($popup,[single]0)
    $accounts = $accounts[0..3]
    $accounts[0].name = 'Claude'; $accounts[0].plan = 'Max'
    $accounts[1].name = 'Claude (Globex)'
    $accounts[2].name = 'Claude (Acme)'; $accounts[2].status = 'error'
    $accounts[3].name = 'Codex'; $accounts[3].source = 'codex'; $accounts[3].plan = 'Pro Lite'; $accounts[3].asOfMs = 1793788200000
    $snapshot = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;checkedAtMs=1793788200000;accounts=$accounts} | ConvertTo-Json -Depth 8 -Compress))
    $popup.SetLimits($snapshot,$false)
    $summaryFile = Join-Path $repoRoot 'test/fixtures/widget/summary-sample.json'
    $popup.SetSummary([AIUsageMetrics.Summary]::Parse([IO.File]::ReadAllText($summaryFile)),$false,'')
    foreach ($dark in @($false,$true)) {
        $popup.SetTheme($dark)
        foreach ($scale in @(1,1.5)) {
            $popup.RenderScale = $scale
            $bitmap = New-Object Drawing.Bitmap($popup.Width,$popup.Height)
            try {
                $popup.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$popup.Width,$popup.Height)))
                if ($ArtifactDir) { $bitmap.Save((Join-Path $ArtifactDir ("limits-$dark-$scale.png"))) }
            } finally { $bitmap.Dispose() }
            $popup.SelectView(0)
            $bitmap = New-Object Drawing.Bitmap($popup.Width,$popup.Height)
            try {
                $popup.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$popup.Width,$popup.Height)))
                if ($ArtifactDir) { $bitmap.Save((Join-Path $ArtifactDir ("usage-$dark-$scale.png"))) }
            } finally { $bitmap.Dispose() }
            $popup.SelectView(1)
        }
    }
    $popup.ResetView()
    Require (-not $popup.IsLimits) 'Popup opens on Usage'
    Require ($popup.VisibleText().Contains('Open dashboard')) 'Usage footer'
    $popup.SelectedPeriod = 2
    $popup.SelectView(1); $popup.SelectView(0)
    Require ($popup.SelectedPeriod -eq 2) 'Period retained between views'
    $popup.ResetView()
    $method = $popup.GetType().GetMethod('ProcessCmdKey',$flags)
    function Press([Windows.Forms.Keys]$key) {
        $message = New-Object Windows.Forms.Message
        [void]$method.Invoke($popup,@($message,$key))
    }
    Press Right
    Require ($popup.IsLimits) 'Top switch keyboard Right'
    Press Tab; Press End
    Require ($popup.GetType().GetField('scroll',$flags).GetValue($popup) -eq [Math]::Max(0,$popup.GetType().GetMethod('ListHeight',$flags).Invoke($popup,@())-397)) 'Keyboard scroll End'
    $script:refreshes = 0
    $popup.add_RefreshRequested({ $script:refreshes++ })
    Press Tab; Press Enter
    Require ($script:refreshes -eq 1) 'Keyboard Refresh'
    Press Tab; Press Left
    Require (-not $popup.IsLimits) 'Tab wraps to top switch'
    Press Tab; Press Right
    Require ($popup.SelectedPeriod -eq 0) 'Period underline keyboard Right'
    Require (-not $popup.GetType().GetField('viewMoving',$flags).GetValue($popup)) 'Reduced motion disables top pill'
    Require (-not $popup.GetType().GetField('moving',$flags).GetValue($popup)) 'Reduced motion disables underline'
} finally { $popup.Dispose() }
Write-Output 'PASS: limits schedule, formatting, parsing, popup states, six-account scrolling and light/dark rendering at 100/150 percent'
