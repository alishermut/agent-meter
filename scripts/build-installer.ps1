$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot 'build-widget.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$dist = Join-Path $repoRoot 'dist'
$stage = Join-Path $dist 'stage'
# All recursive writes/deletes are constrained to this repository's dist/stage.
if ([IO.Path]::GetFullPath($stage) -ne (Join-Path ([IO.Path]::GetFullPath($repoRoot)) 'dist\stage')) { throw 'Unsafe staging path' }
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
Add-Type -Path (Join-Path $repoRoot 'installer\InstallerLogic.cs')
$files = [AIUsageMetrics.Installer.InstallerLogic]::PayloadFiles($repoRoot)
foreach ($relative in $files) {
    $source = if ($relative -eq 'widget/AIUsageMetrics.exe') { Join-Path $dist 'widget\AIUsageMetrics.exe' } else { Join-Path $repoRoot $relative }
    $target = Join-Path $stage $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination $target
}
Add-Type -AssemblyName System.IO.Compression,System.IO.Compression.FileSystem
$payload = Join-Path $dist 'payload.zip'
if (Test-Path -LiteralPath $payload) { Remove-Item -LiteralPath $payload -Force }
# Open via ZipFile; add entries in ordinal order with a fixed DOS-compatible timestamp.
$zip = [IO.Compression.ZipFile]::Open($payload, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($relative in $files) {
        $entry = $zip.CreateEntry($relative, [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        $inputStream = [IO.File]::OpenRead((Join-Path $stage $relative))
        $outputStream = $entry.Open()
        try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose(); $inputStream.Dispose() }
    }
} finally { $zip.Dispose() }
$version = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid package version' }
$versionFile = Join-Path $dist 'InstallerVersion.cs'
[IO.File]::WriteAllText($versionFile, ('using System.Reflection; [assembly: AssemblyVersion("' + $version + '.0")] [assembly: AssemblyFileVersion("' + $version + '.0")]'))
$output = Join-Path $dist ('AIUsageMetrics-Setup-' + $version + '.exe')
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$compilerArgs = @('/target:winexe', '/optimize+', '/nologo', '/warnaserror+', '/langversion:5',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
    '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll', '/reference:System.Management.dll',
    ('/out:' + $output), ('/resource:' + $payload + ',AIUsageMetrics.Payload.zip'),
    ('/win32manifest:' + (Join-Path $repoRoot 'installer\app.manifest')))
$icon = Join-Path $repoRoot 'widget\app.ico'
if (Test-Path -LiteralPath $icon) { $compilerArgs += '/win32icon:' + $icon }
$compilerArgs += $versionFile
$compilerArgs += @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'installer') -Filter '*.cs' -File | Sort-Object Name | ForEach-Object { $_.FullName })
& $compiler @compilerArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output ('Built ' + $output + ' (' + (Get-Item -LiteralPath $output).Length + ' bytes)')
