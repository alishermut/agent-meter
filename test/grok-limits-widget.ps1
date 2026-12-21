$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$sources = @('Summary', 'Format', 'FocusLogic', 'FocusTheme', 'FocusPopup') | ForEach-Object { Join-Path $repoRoot ('widget/' + $_ + '.cs') }
Add-Type -Path $sources -ReferencedAssemblies System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
function Require($condition, [string]$message) { if (-not $condition) { throw $message } }
$accounts = @()
foreach ($name in @('Claude', 'Claude (Globex)', 'Claude (Acme)', 'Codex')) {
    $accounts += @{ id=$name; name=$name; source='claude'; plan='Max'; status='ok';
        windows=@(@{kind='session';label='Session';usedPercent=20;resetsAtMs=1893456000000},
            @{kind='weekly';label='Weekly';usedPercent=28;resetsAtMs=1893456000000}) }
}
$accounts[3].source = 'codex'; $accounts[3].plan = 'Pro Lite'
$accounts += @{ id='grok'; name='Grok'; source='grok'; plan='SuperGrok'; status='ok'; message='';
    windows=@(@{kind='weekly';label='Weekly';usedPercent=42;resetsAtMs=1893456000000}) }
$snapshot = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;checkedAtMs=1793788200000;accounts=$accounts} | ConvertTo-Json -Depth 8 -Compress))
$popup = New-Object AIUsageMetrics.FocusPopup
try {
    $popup.AnimationsEnabled = $false
    $popup.SetLimits($snapshot,$false); $popup.SelectView(1)
    Require ($snapshot.Accounts.Count -eq 5) 'Five accounts parsed'
    Require ($popup.VisibleText().Contains('Grok | SuperGrok')) 'VisibleText includes Grok and plan'
    Require ($popup.VisibleText().Contains('Weekly 42% used')) 'VisibleText includes Grok usage'
    $flags = [Reflection.BindingFlags]'Instance,NonPublic'
    $type = $popup.GetType()
    # The real set (3 Claude, Codex, Grok) must fit without scrolling; a sixth account exercises the scroll.
    Require ($type.GetMethod('ListHeight',$flags).Invoke($popup,@()) -le 397) 'Five accounts fit without scrolling'
    $accounts += @{ id='extra'; name='Claude (Extra)'; source='claude'; plan='Pro'; status='ok'; message='';
        windows=@(@{kind='session';label='Session';usedPercent=5;resetsAtMs=1893456000000}, @{kind='weekly';label='Weekly';usedPercent=6;resetsAtMs=1893456000000}) }
    $snapshot = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;checkedAtMs=1793788200000;accounts=$accounts} | ConvertTo-Json -Depth 8 -Compress)); $popup.SetLimits($snapshot,$false)
    $scroll = $type.GetField('scroll',$flags)
    $height = $type.GetMethod('ListHeight',$flags).Invoke($popup,@())
    Require ($height -gt 397) 'Six accounts require scrolling'
    $wheel = New-Object Windows.Forms.MouseEventArgs([Windows.Forms.MouseButtons]::None,0,100,200,-120)
    [void]$type.GetMethod('OnMouseWheel',$flags).Invoke($popup,@($wheel.PSObject.BaseObject))
    Require ($scroll.GetValue($popup) -eq [Math]::Min(48,$height-397)) 'Wheel scrolls within bounds'
    $type.GetField('focusPart',$flags).SetValue($popup,1)
    $keyMethod = $type.GetMethod('ProcessCmdKey',$flags)
    function Press([Windows.Forms.Keys]$key) {
        $message = New-Object Windows.Forms.Message
        [void]$keyMethod.Invoke($popup,@($message,$key))
    }
    Press Home; Require ($scroll.GetValue($popup) -eq 0) 'Home scrolls to start'
    Press Down; Require ($scroll.GetValue($popup) -eq 24) 'Down scrolls'
    Press Up; Require ($scroll.GetValue($popup) -eq 0) 'Up scrolls'
    Press PageDown; Require ($scroll.GetValue($popup) -eq ($height-397)) 'PageDown reaches bottom'
    Press PageUp; Require ($scroll.GetValue($popup) -eq 0) 'PageUp reaches top'
    Press End; Require ($scroll.GetValue($popup) -eq ($height-397)) 'End reveals last card'
    $grok = $snapshot.Accounts[4]
    foreach ($state in @('not-found','signed-out')) {
        $grok.Status = $state; $grok.Message = if ($state -eq 'not-found') { 'Grok not found' } else { 'Signed out' }
        Require ([AIUsageMetrics.LimitsFormat]::Status($grok) -eq $grok.Message) 'Account message used'
        Require ($popup.VisibleText().Contains($grok.Message)) 'Grok message accessible'
    }
    $grok.Message = 'Account-specific sign-in message'
    Require ([AIUsageMetrics.LimitsFormat]::Status($grok) -eq $grok.Message) 'Signed-out message is not hard-coded'
    $grok.Status = 'error'; $grok.LastGoodAt = [DateTimeOffset]::Parse('2026-11-04T10:30:00Z')
    $statusNow = [DateTimeOffset]::Now
    Require ([AIUsageMetrics.LimitsFormat]::Status($grok, $statusNow) -eq ("Couldn't check " + [char]0x00b7 + ' ' + [AIUsageMetrics.LimitsFormat]::ValueAge($grok, $statusNow))) 'Error shows the age of the retained values'
    $grok.Status = 'ok'
    # Render only in memory. No executable or browser is launched.
    foreach ($dark in @($false,$true)) {
        $popup.SetTheme($dark)
        foreach ($scale in @(1,1.5)) {
            $popup.RenderScale = $scale
            $type.GetField('keyboardFocus',$flags).SetValue($popup,$false)
            $scroll.SetValue($popup,[single]0)
            $type.GetField('listHover',$flags).SetValue($popup,$false)
            $top = New-Object Drawing.Bitmap($popup.Width,$popup.Height)
            $hover = New-Object Drawing.Bitmap($popup.Width,$popup.Height)
            $bottom = New-Object Drawing.Bitmap($popup.Width,$popup.Height)
            try {
                $rect = New-Object Drawing.Rectangle(0,0,$popup.Width,$popup.Height)
                $popup.DrawToBitmap($top,$rect)
                $type.GetField('listHover',$flags).SetValue($popup,$true)
                $popup.DrawToBitmap($hover,$rect)
                $scroll.SetValue($popup,[single]($height-397))
                $popup.DrawToBitmap($bottom,$rect)
                $thumbChanges = 0
                for ($y=[int](99*$scale); $y -lt [int](495*$scale); $y++) {
                    for ($x=[int](337*$scale); $x -lt [int](342*$scale); $x++) {
                        if ($top.GetPixel($x,$y) -ne $hover.GetPixel($x,$y)) { $thumbChanges++ }
                    }
                }
                Require ($thumbChanges -gt 0) 'Thin scrollbar appears on hover'
                for ($y=[int](497*$scale); $y -lt $popup.Height; $y++) {
                    for ($x=0; $x -lt $popup.Width; $x++) {
                        Require ($top.GetPixel($x,$y) -eq $bottom.GetPixel($x,$y)) 'Scrolling cannot overflow into or move footer'
                    }
                }
            } finally { $top.Dispose(); $hover.Dispose(); $bottom.Dispose() }
        }
    }
} finally { $popup.Dispose() }
Write-Output 'PASS: five accounts, Grok status messages, wheel and keyboard scrolling, hover scrollbar and fixed footer at 100/150 percent in light/dark'
