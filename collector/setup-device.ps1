param(
    [string]$Name,
    [ValidateSet('hub','spoke')][string]$Role,
    [string]$Hub,
    [string]$TokenFile,
    [ValidateRange(1,65535)][int]$Port = 47821,
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'AIUsageMetrics')
)
$ErrorActionPreference = 'Stop'
function Get-SetupArguments([string]$Collector, [string]$DeviceName, [string]$DeviceRole, [string]$HubUrl, [string]$TokenPath, [int]$ListenPort) {
    $result = @('--disable-warning=ExperimentalWarning', $Collector, 'device', 'setup', '--name', $DeviceName, '--role', $DeviceRole, '--port', [string]$ListenPort)
    if ($HubUrl) { $result += @('--hub', $HubUrl) }
    if ($TokenPath) { $result += @('--token-file', [IO.Path]::GetFullPath($TokenPath)) }
    return $result
}
function Get-HubFirewallCommand([string]$Node, [int]$ListenPort) {
    $literal = "'" + $Node.Replace("'", "''") + "'"
    return "New-NetFirewallRule -DisplayName 'Agent Meter sync' -Direction Inbound -Action Allow -Program $literal -Protocol TCP -LocalPort $ListenPort -RemoteAddress '100.64.0.0/10' -Profile Any"
}
function Get-TailscaleIPv4([string[]]$Addresses) {
    foreach ($address in $Addresses) {
        $parsed = $null
        if ([Net.IPAddress]::TryParse($address, [ref]$parsed) -and $parsed.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork) {
            $bytes = $parsed.GetAddressBytes()
            if ($bytes[0] -eq 100 -and $bytes[1] -ge 64 -and $bytes[1] -le 127) { return $address }
        }
    }
    return ''
}
function Find-SetupNode([string]$Directory, [string]$AppRoot) {
    $wanted = ''
    $configFile = Join-Path $Directory 'config.json'
    if (Test-Path -LiteralPath $configFile) { $wanted = (Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json).nodePath }
    $candidates = @()
    if ($wanted) {
        $wanted = [Environment]::ExpandEnvironmentVariables($wanted)
        $candidates += $(if ([IO.Path]::IsPathRooted($wanted)) { $wanted } else { Join-Path $AppRoot $wanted })
    }
    foreach ($entry in ($env:PATH -split ';')) {
        $directoryPart = $entry.Trim().Trim('"')
        if ([IO.Path]::IsPathRooted($directoryPart) -and [IO.Path]::GetPathRoot($directoryPart).Length -ge 3) { $candidates += Join-Path $directoryPart 'node.exe' }
    }
    $candidates += Join-Path $env:ProgramFiles 'nodejs\node.exe'
    foreach ($candidate in $candidates) { if (Test-Path -LiteralPath $candidate -PathType Leaf) { return [IO.Path]::GetFullPath($candidate) } }
    throw 'Node 24 was not found. Install Node or set nodePath in config.json.'
}
# Dot-sourcing exposes only pure helpers for tests. It never starts setup.
if ($MyInvocation.InvocationName -eq '.') { return }
if (-not $Name) { $Name = Read-Host 'Machine name (Desktop or Laptop)' }
if (-not $Role) { $Role = Read-Host 'Role (hub or spoke)' }
if ($Role -notin @('hub','spoke')) { throw 'Role must be hub or spoke.' }
if ($Role -eq 'spoke' -and -not $Hub) { $Hub = Read-Host 'Hub URL (https://<cloud-hub-host> or http://100.x.y.z:47821)' }
if ($Role -eq 'spoke' -and -not $TokenFile -and -not (Test-Path -LiteralPath (Join-Path $DataDir 'sync-token'))) { $TokenFile = Read-Host 'Path to the privately copied sync-token file' }
$appRoot = Split-Path -Parent $PSScriptRoot
$node = Find-SetupNode $DataDir $appRoot
$version = & $node --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw 'Node 24 or newer is required.' }
$arguments = Get-SetupArguments (Join-Path $PSScriptRoot 'collector.mjs') $Name $Role $Hub $TokenFile $Port
$previousDataDir = $env:AIUM_DATA_DIR
try {
    $env:AIUM_DATA_DIR = [IO.Path]::GetFullPath($DataDir)
    # Native argument arrays quote paths and names containing spaces without a shell-built command.
    & $node @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Device setup failed.' }
    if ($Role -eq 'hub') {
        $addresses = @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object { $_.GetIPProperties().UnicastAddresses | ForEach-Object { $_.Address.ToString() } })
        $address = Get-TailscaleIPv4 $addresses
        if ($address) { Write-Output ('Hub URL: http://' + $address + ':' + $Port) }
        else { Write-Output 'Tailscale IPv4 not found. Connect Tailscale before starting the hub.' }
        Write-Output ('Token location: ' + (Join-Path $env:AIUM_DATA_DIR 'sync-token'))
        Write-Output 'Run this once in an administrator PowerShell (this script does not run it):'
        Write-Output (Get-HubFirewallCommand $node $Port)
    }
    Write-Output 'Setup saved. Open or restart the widget, then check collector status.'
} finally { $env:AIUM_DATA_DIR = $previousDataDir }
if (-not $PSBoundParameters.ContainsKey('Role')) { [void](Read-Host 'Press Enter to close') }
