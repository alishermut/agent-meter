param([string]$OutputDirectory = '', [switch]$Sync, [switch]$LimitsUnavailable)
$ErrorActionPreference = 'Stop'
# JSON consumers read stdout as UTF-8. Windows PowerShell otherwise uses the
# console code page, corrupting Unicode labels when stdout is redirected.
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $repoRoot $(if ($LimitsUnavailable) { 'generated\screens\limits-unavailable' } else { 'generated\screens\widget' }) }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if (-not $OutputDirectory.StartsWith($repoRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Preview output must stay inside the repository' }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
# A short repository-local compiler directory also avoids Framework MAX_PATH.
$compileDir = Join-Path $repoRoot ('.wp-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $compileDir | Out-Null
$oldTemp = $env:TEMP; $oldTmp = $env:TMP
try {
    $env:TEMP = $compileDir; $env:TMP = $compileDir
    $sources = @('Format.cs','Summary.cs','FocusLogic.cs','FocusTheme.cs','FocusPopup.cs','IconRenderer.cs') | ForEach-Object { Join-Path (Join-Path $repoRoot 'widget') $_ }
    Add-Type -Path $sources -ReferencedAssemblies System.dll,System.Core.dll,System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll
} finally {
    $env:TEMP = $oldTemp; $env:TMP = $oldTmp
    $resolved = [IO.Path]::GetFullPath($compileDir)
    if ([IO.Path]::GetDirectoryName($resolved) -ne $repoRoot -or -not [IO.Path]::GetFileName($resolved).StartsWith('.wp-')) { throw 'Unsafe compile cleanup path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
# Only drawing/model code is loaded. No Form, DWM, Runner, Program, executable,
# Show or Application.Run is used by these in-process bitmap previews.
$sample = [AIUsageMetrics.Summary]::Parse([IO.File]::ReadAllText((Join-Path $repoRoot 'test\fixtures\widget\summary-sample.json')))
$script:previews = @()
function Render-Popup([string]$name, [bool]$dark, [single]$scale, [int]$tab, [bool]$importing) {
    $control = New-Object AIUsageMetrics.FocusPopup
    $bitmap = $null
    try {
        $control.AnimationsEnabled = $false; $control.SetTheme($dark)
        $control.RenderScale = $scale; $control.SelectedPeriod = $tab
        $control.SetSummary($(if ($importing) { $null } else { $sample }), $importing, '')
        $bitmap = New-Object Drawing.Bitmap($control.Width, $control.Height)
        $bitmap.SetResolution(96,96)
        $control.DrawToBitmap($bitmap, (New-Object Drawing.Rectangle(0,0,$control.Width,$control.Height)))
        $bitmap.Save((Join-Path $OutputDirectory $name), [Drawing.Imaging.ImageFormat]::Png)
        $ink = 0; $background = $bitmap.GetPixel(10,10).ToArgb()
        for ($y=0; $y -lt $bitmap.Height; $y+=3) { for ($x=0; $x -lt $bitmap.Width; $x+=3) { if ($bitmap.GetPixel($x,$y).ToArgb() -ne $background) { $ink++ } } }
        $script:previews += [pscustomobject]@{ file=$name; width=$bitmap.Width; height=$bitmap.Height; tab=$tab; text=$control.VisibleText(); children=$control.Controls.Count; inkPixels=$ink }
    } finally { if ($bitmap) { $bitmap.Dispose() }; $control.Dispose() }
}
if ($LimitsUnavailable) {
    $epoch = [DateTimeOffset]'1970-01-01T00:00:00Z'
    $now = [DateTimeOffset]::Now
    $nowMs = ($now.ToUniversalTime() - $epoch).TotalMilliseconds
    $old = [DateTimeOffset]($now.LocalDateTime.Date.AddDays(-2).AddHours(19).AddMinutes(43))
    $oldMs = ($old.ToUniversalTime() - $epoch).TotalMilliseconds
    $source = Get-Content -LiteralPath (Join-Path $repoRoot 'test\fixtures\widget\summary-sample.json') -Raw | ConvertFrom-Json
    $source | Add-Member -Force NoteProperty devices @(@{id='local';name='Laptop';local=$true})
    $current = [AIUsageMetrics.Summary]::Parse(($source | ConvertTo-Json -Depth 15 -Compress))
    $limits = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;checkedAtMs=$nowMs;accounts=@(@{
        id='claude-code';name='Claude';source='claude';plan='Max';status='unavailable';message="Claude didn't report limits";
        device='Desktop';checkedAtMs=$nowMs;lastGoodAtMs=$oldMs;
        windows=@(@{kind='session';label='Session';usedPercent=2;resetsAtMs=$null},@{kind='weekly';label='Weekly';usedPercent=2;resetsAtMs=$null})
    })} | ConvertTo-Json -Depth 10 -Compress))
    foreach ($dark in @($false,$true)) {
        $control = New-Object AIUsageMetrics.FocusPopup; $bitmap = $null
        try {
            $control.AnimationsEnabled=$false; $control.SetTheme($dark); $control.SetSummary($current,$false,''); $control.SetLimits($limits,$false); $control.SelectView(1)
            $name = 'limits-unavailable-' + $(if ($dark) { 'dark' } else { 'light' }) + '.png'
            $bitmap = New-Object Drawing.Bitmap($control.Width,$control.Height)
            $control.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$control.Width,$control.Height)))
            $bitmap.Save((Join-Path $OutputDirectory $name),[Drawing.Imaging.ImageFormat]::Png)
            $script:previews += [pscustomobject]@{file=$name;width=$bitmap.Width;height=$bitmap.Height;text=$control.VisibleText()}
        } finally { if ($bitmap) { $bitmap.Dispose() }; $control.Dispose() }
    }
    [pscustomobject]@{files=$script:previews} | ConvertTo-Json -Depth 5 -Compress
    return
}
if ($Sync) {
    $source = Get-Content -LiteralPath (Join-Path $repoRoot 'test\fixtures\widget\summary-sample.json') -Raw | ConvertFrom-Json
    $nowMs = ([DateTimeOffset]::UtcNow - [DateTimeOffset]'1970-01-01T00:00:00Z').TotalMilliseconds
    $source.generatedAtMs = $nowMs
    $source.ranges.today.from = [DateTime]::Now.ToString('yyyy-MM-dd')
    function Part($ranges, [double]$share) {
        $copy = $ranges | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        foreach ($period in @('today','week','month')) {
            $range = $copy.$period
            foreach ($field in @('tokens','input','output','cacheRead','cacheWrite','records','sessions')) { $range.$field = [Math]::Floor($range.$field * $share) }
            foreach ($tool in $range.tools) { $tool.tokens = [Math]::Floor($tool.tokens * $share); $tool.sessions = [Math]::Floor($tool.sessions * $share) }
        }
        return $copy
    }
    foreach ($count in @(1,2)) {
        $devices = @(@{id='d-laptop';name='Laptop';local=$true;firstSeenMs=1;lastSyncMs=($nowMs-180000);skewMs=0})
        if ($count -eq 2) { $devices += @{id='d-desktop';name='Desktop';local=$false;firstSeenMs=2;lastSyncMs=($nowMs-180000);skewMs=0} }
        $source | Add-Member -Force NoteProperty devices $devices
        $source | Add-Member -Force NoteProperty byDevice @{'d-laptop'=(Part $source.ranges .6);'d-desktop'=(Part $source.ranges .4)}
        $source | Add-Member -Force NoteProperty sync @{role='spoke';ok=$true;lastOkMs=($nowMs-180000);pendingPush=0}
        $current = [AIUsageMetrics.Summary]::Parse(($source | ConvertTo-Json -Depth 15 -Compress))
        $limitAccounts = @()
        foreach ($account in @(@('claude-code','Claude','claude','Max'),@('claude-globex','Claude (Globex)','claude','Pro'),@('codex','Codex','codex','Pro'),@('grok','Grok','grok','SuperGrok'))) {
            $limitAccounts += @{id=$account[0];name=$account[1];source=$account[2];plan=$account[3];status='ok';device=$(if ($count -eq 2 -and $account[2] -eq 'claude') {'Desktop'} else {'Laptop'});checkedAtMs=$nowMs;lastGoodAtMs=$nowMs;asOfMs=$nowMs;windows=@(@{kind='session';label='Session';usedPercent=28;resetsAtMs=($nowMs+7200000)},@{kind='weekly';label='Weekly';usedPercent=49;resetsAtMs=($nowMs+172800000)})}
        }
        $limits = [AIUsageMetrics.LimitsSnapshot]::Parse((@{version=1;checkedAtMs=$nowMs;accounts=$limitAccounts} | ConvertTo-Json -Depth 10 -Compress))
        foreach ($dark in @($false,$true)) {
            foreach ($machine in $(if ($count -eq 2) { @(0,1) } else { @(0) })) {
                foreach ($view in @(0,1)) {
                    $control = New-Object AIUsageMetrics.FocusPopup; $bitmap = $null
                    try {
                        $control.AnimationsEnabled=$false; $control.SetTheme($dark); $control.SetSummary($current,$false,''); $control.SetLimits($limits,$false)
                        $control.SelectedMachine=$machine; $control.SelectView($view)
                        $name = 'widget-'+$(if($dark){'dark'}else{'light'})+'-'+$count+'-devices-'+$(if($machine){'laptop'}else{'all'})+'-'+$(if($view){'limits'}else{'usage'})+'.png'
                        $bitmap = New-Object Drawing.Bitmap($control.Width,$control.Height)
                        $control.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$control.Width,$control.Height)))
                        $bitmap.Save((Join-Path $OutputDirectory $name),[Drawing.Imaging.ImageFormat]::Png)
                        $script:previews += [pscustomobject]@{file=$name;width=$bitmap.Width;height=$bitmap.Height;text=$control.VisibleText()}
                    } finally { if($bitmap){$bitmap.Dispose()}; $control.Dispose() }
                }
            }
        }
    }
    [pscustomobject]@{files=$script:previews} | ConvertTo-Json -Depth 5 -Compress
    return
}
foreach ($dark in @($false,$true)) {
    $theme = $(if ($dark) { 'dark' } else { 'light' })
    foreach ($scale in @(1,1.5)) {
        $percent = [int]($scale*100)
        for ($tab=0; $tab -lt 3; $tab++) {
            $suffix = @('','-week','-month')[$tab]
            Render-Popup ('popup-'+$theme+$suffix+'-'+$percent+'.png') $dark $scale $tab $false
        }
    }
}
Render-Popup 'popup-importing-100.png' $false 1 0 $true
$sheet = New-Object Drawing.Bitmap(660,774)
$graphics = [Drawing.Graphics]::FromImage($sheet)
$font = New-Object Drawing.Font('Segoe UI',9)
try {
    $graphics.Clear([Drawing.Color]::White)
    $graphics.DrawString('Focus tray icons: native size and 4x detail', $font, [Drawing.Brushes]::Black,10,5)
    $row=0
    foreach ($light in @($true,$false)) {
        foreach ($size in @(16,20,24)) {
            $column=0
            foreach ($value in @(7400L,218208684L,1200000000L)) {
                $x=$column*220; $y=30+$row*124
                $background=[Drawing.ColorTranslator]::FromHtml($(if ($light) { '#EEEEEE' } else { '#1C1C1C' }))
                $brush=New-Object Drawing.SolidBrush($background)
                try { $graphics.FillRectangle($brush,$x,$y,220,124) } finally { $brush.Dispose() }
                $text=[AIUsageMetrics.Format]::IconText($value)
                $ink=$(if ($light) { [Drawing.Brushes]::Black } else { [Drawing.Brushes]::White })
                $graphics.DrawString(($text+' / '+$size+' px'),$font,$ink,($x+10),($y+4))
                $icon=[AIUsageMetrics.IconRenderer]::DrawBitmap($text,(New-Object Drawing.Size($size,$size)),$false,$light)
                try {
                    $graphics.DrawImageUnscaled($icon,($x+12),($y+36))
                    $graphics.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
                    $graphics.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::Half
                    $graphics.DrawImage($icon,(New-Object Drawing.Rectangle(($x+60),($y+23),($size*4),($size*4))))
                    $graphics.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::Default
                } finally { $icon.Dispose() }
                $column++
            }
            $row++
        }
    }
    $sheet.Save((Join-Path $OutputDirectory 'icons.png'),[Drawing.Imaging.ImageFormat]::Png)
    $script:previews += [pscustomobject]@{ file='icons.png'; width=$sheet.Width; height=$sheet.Height }
} finally { $graphics.Dispose(); $sheet.Dispose(); $font.Dispose() }
[pscustomobject]@{ files=$script:previews; unknownModelsRetained=$sample.UnknownModels; compactSamples=@(218208684L,9990000000L,44900000000L,10000000000L | ForEach-Object { [AIUsageMetrics.Format]::CompactTokens($_) }) } | ConvertTo-Json -Depth 5 -Compress
