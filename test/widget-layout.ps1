param([string]$ArtifactDir)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$sources = @('Summary', 'Format', 'FocusLogic', 'FocusTheme', 'FocusPopup') | ForEach-Object { Join-Path $repoRoot ('widget/' + $_ + '.cs') }
Add-Type -Path $sources -ReferencedAssemblies System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
function Require($condition, [string]$message) { if (-not $condition) { throw $message } }
$range = @{ tokens = 100; records = 4; sessions = 1; input = 10; output = 5; cacheRead = 80; cacheWrite = 5; tools = @(@{ id = 'claude-code'; name = 'Claude Personal'; tokens = 100 }) }
$empty = @{ tokens = 0; records = 0; sessions = 0; tools = @() }
function Popup($devices, $byDevice, $role) {
    $json = @{ version = 1; generatedAtMs = 1794396000000; ranges = @{ today = $range; week = $range; month = $range }; devices = $devices; byDevice = $byDevice;
        sync = @{ role = $role; ok = $true; message = 'Synced'; lastOkMs = 1794396000000; pendingPush = 0 } } | ConvertTo-Json -Depth 12 -Compress
    $popup = New-Object AIUsageMetrics.FocusPopup
    $popup.AnimationsEnabled = $false
    $popup.SetSummary([AIUsageMetrics.Summary]::Parse($json), $false, '')
    return $popup
}
$laptop = @{ id = 'd-laptop'; name = 'Laptop'; local = $true; firstSeenMs = 1 }
$hub = @{ id = 'd-hub'; name = 'Cloud hub'; local = $false; firstSeenMs = 2 }
$desktop = @{ id = 'd-desktop'; name = 'Desktop'; local = $false; firstSeenMs = 3 }

$standalone = Popup @($laptop) @{ 'd-laptop' = @{ today = $range; week = $range; month = $range } } 'standalone'
Require ($standalone.Height -eq 560) "Standalone keeps 560, got $($standalone.Height)"

$spoke = Popup @($laptop, $hub) @{ 'd-laptop' = @{ today = $range; week = $range; month = $range }; 'd-hub' = @{ today = $empty; week = $empty; month = $empty } } 'spoke'
Require ($spoke.Height -eq 578) "Sync line gets its own row (578), got $($spoke.Height)"
Require (-not $spoke.VisibleText().Contains('Cloud hub')) 'A device without usage is not a machine choice'
Require (-not $spoke.VisibleText().Contains('All |')) 'One machine with usage shows no switcher'

$two = Popup @($laptop, $hub, $desktop) @{ 'd-laptop' = @{ today = $range; week = $range; month = $range }; 'd-hub' = @{ today = $empty; week = $empty; month = $empty }; 'd-desktop' = @{ today = $range; week = $range; month = $range } } 'spoke'
Require ($two.Height -eq 616) "Switcher row adds height instead of squeezing (616), got $($two.Height)"
Require ($two.VisibleText().Contains('All | Laptop | Desktop | ')) 'Switcher lists machines with usage only'
$two.RenderScale = 1.5
Require ($two.Width -eq 540 -and $two.Height -eq 924) "Scaled size follows the content height, got $($two.Width)x$($two.Height)"

$grew = 0
$live = Popup @($laptop) @{ 'd-laptop' = @{ today = $range; week = $range; month = $range } } 'standalone'
$live.add_LogicalHeightChanged({ $script:grew++ })
$json = @{ version = 1; ranges = @{ today = $range }; devices = @($laptop, $desktop); byDevice = @{ 'd-laptop' = @{ today = $range }; 'd-desktop' = @{ today = $range } }; sync = @{ role = 'spoke'; ok = $true; lastOkMs = 1 } } | ConvertTo-Json -Depth 12 -Compress
$live.SetSummary([AIUsageMetrics.Summary]::Parse($json), $false, '')
Require ($grew -eq 1 -and $live.Height -eq 616) "Height change is announced once, got $grew / $($live.Height)"

if ($ArtifactDir) {
    $bitmap = New-Object Drawing.Bitmap($two.Width, $two.Height)
    try { $two.DrawToBitmap($bitmap, (New-Object Drawing.Rectangle(0, 0, $two.Width, $two.Height))); $bitmap.Save((Join-Path $ArtifactDir 'two-machines.png'), [Drawing.Imaging.ImageFormat]::Png) } finally { $bitmap.Dispose() }
}
Write-Output 'PASS: widget layout grows for the machine and sync rows, and hides devices without usage'
