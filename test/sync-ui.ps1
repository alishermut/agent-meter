$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$temp = Join-Path $root ('.sync-csharp-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $temp | Out-Null
$previousTemp = $env:TEMP; $previousTmp = $env:TMP
try {
    $env:TEMP = $temp; $env:TMP = $temp
    $files = @('widget/Format.cs','widget/Summary.cs','widget/FocusLogic.cs','widget/HubRetry.cs','installer/InstallerLogic.cs') | ForEach-Object { Join-Path $root $_ }
    Add-Type -Path $files -ReferencedAssemblies System.dll,System.Core.dll,System.Web.Extensions.dll
    function Assert($value, [string]$message) { if (-not $value) { throw $message } }
    $old = [AIUsageMetrics.Summary]::Parse('{"version":1,"ranges":{}}'.Replace('\u0022','"'))
    Assert ($old.Devices.Count -eq 0) 'Old summaries must parse'
    $json = @{version=1; ranges=@{today=@{tokens=30}}; devices=@(@{id='d-other';name='Desktop';local=$false;firstSeenMs=1;skewMs=600000},@{id='d-local';name='Laptop';local=$true;firstSeenMs=2});byDevice=@{'d-local'=@{today=@{tokens=10;sessions=1;records=2;input=3;output=7;tools=@(@{id='pi';name='Pi';tokens=10})}}};sync=@{role='spoke';ok=$false;message='Hub offline';pendingPush=1234;lastOkMs=60000}} | ConvertTo-Json -Depth 12 -Compress
    $summary = [AIUsageMetrics.Summary]::Parse($json)
    Assert ($summary.Devices[0].Name -eq 'Laptop') 'Local device first'
    Assert ($summary.RangeFor('d-local',0).Tokens -eq 10 -and $summary.RangeFor('',0).Tokens -eq 30) 'Machine ranges'
    Assert ($summary.RangeFor('d-local',0).Tools[0].Name -eq 'Pi') 'Machine top tools'
    $limits = [AIUsageMetrics.LimitsSnapshot]::Parse('{"version":1,"accounts":[{"id":"claude-code","source":"claude","device":"Desktop"}]}')
    Assert ($limits.Accounts[0].Device -eq 'Desktop') 'Limits machine attribution'
    Assert ([AIUsageMetrics.FocusLogic]::SyncText('spoke',$false,'Hub offline',0,1234,0,240000) -eq 'Hub offline · 1,234 waiting') 'Offline status'
    Assert ([AIUsageMetrics.FocusLogic]::SyncText('spoke',$true,'',60000,0,0,240000) -eq 'Synced 3 min ago') 'Sync age'
    Assert ([AIUsageMetrics.FocusLogic]::SyncText('spoke',$true,'',0,0,-600000,240000) -eq 'Clock off by 10 min') 'Signed clock skew'
    Assert ([AIUsageMetrics.FocusLogic]::SyncText('standalone',$true,'',0,0,0,0) -eq '') 'No standalone status'
    Assert ([AIUsageMetrics.FocusLogic]::MachineKey(0,4,'Left') -eq 3) 'Machine arrows wrap'
    Assert ([AIUsageMetrics.FocusLogic]::MachineKey(0,4,'End') -eq 3) 'Machine End key'
    Assert ([AIUsageMetrics.HubRetry]::DelaySeconds(1) -eq 5 -and [AIUsageMetrics.HubRetry]::DelaySeconds(2) -eq 10 -and [AIUsageMetrics.HubRetry]::DelaySeconds(20) -eq 300) 'Backoff bounds'
    Assert ([AIUsageMetrics.HubRetry]::FailuresAfterExit(8,600) -eq 1) 'Backoff resets after 10 min'
    $install = Join-Path $temp 'User Home\Agent Meter'
    $collector = Join-Path $install 'collector\collector.mjs'
    $command = '"C:\Program Files\nodejs\node.exe" --lite-mode "' + $collector + '" hub --quiet'
    Assert ([AIUsageMetrics.Installer.InstallerLogic]::IsInstalledHub($command,$install)) 'Installed hub identity'
    Assert (-not [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledHub($command.Replace(' hub ',' collect '),$install)) 'Collect is not hub'
    Assert (-not [AIUsageMetrics.Installer.InstallerLogic]::IsInstalledHub('node -e "hub"',$install)) 'Eval is not hub'
    Assert ([AIUsageMetrics.Installer.InstallerLogic]::SetupShortcutArguments($install).Contains('"'+(Join-Path $install 'collector\setup-device.ps1')+'"')) 'Shortcut quotes path'
    Assert ([AIUsageMetrics.Installer.InstallerLogic]::IncludePayloadFile('collector/setup-device.ps1')) 'Setup payload included'
    . (Join-Path $root 'collector/setup-device.ps1') -DataDir (Join-Path $temp 'User Home\Data Folder')
    $args = @(Get-SetupArguments $collector 'Laptop Work' 'spoke' 'http://100.64.0.1:47821' (Join-Path $temp 'User Home\token file') 47821)
    Assert ($args[1] -eq $collector -and $args[5] -eq 'Laptop Work') 'Setup argument boundaries'
    Assert ((Get-HubFirewallCommand 'C:\Program Files\nodejs\node.exe' 47821).Contains("-Program 'C:\Program Files\nodejs\node.exe'")) 'Firewall program quoted'
    Assert ((Get-TailscaleIPv4 @('192.168.1.1','100.63.1.1','100.64.0.2')) -eq '100.64.0.2') 'Tailscale address'
    Write-Output 'PASS: sync summary, status, keyboard, backoff, installer identity, setup arguments and firewall helpers'
} finally {
    $env:TEMP = $previousTemp; $env:TMP = $previousTmp
    $resolved = [IO.Path]::GetFullPath($temp)
    if ([IO.Path]::GetDirectoryName($resolved) -ne [IO.Path]::GetFullPath($root)) { throw 'Unsafe test cleanup' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
