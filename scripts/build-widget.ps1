$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$widgetDir = Join-Path $repoRoot 'widget'
$outputDir = Join-Path (Join-Path $repoRoot 'dist') 'widget'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
$version = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid package version' }
$versionFile = Join-Path $outputDir 'WidgetVersion.cs'
[IO.File]::WriteAllText($versionFile, ('using System.Reflection; [assembly: AssemblyVersion("' + $version + '.0")] [assembly: AssemblyFileVersion("' + $version + '.0")]'))
$compilerArgs = @(
    '/target:winexe', '/optimize+', '/nologo', '/warnaserror+', '/langversion:5',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Web.Extensions.dll',
    ('/out:' + (Join-Path $outputDir 'AIUsageMetrics.exe'))
)
$icon = Join-Path $widgetDir 'app.ico'
if (Test-Path -LiteralPath $icon) { $compilerArgs += '/win32icon:' + $icon }
$compilerArgs += '/win32manifest:' + (Join-Path $widgetDir 'app.manifest')
$compilerArgs += $versionFile
$compilerArgs += @(Get-ChildItem -LiteralPath $widgetDir -Filter '*.cs' -File | ForEach-Object { $_.FullName })
& $compiler @compilerArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
