[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [string]$ExtensionId,

    [ValidateSet('all', 'chrome', 'chromium', 'edge')]
    [string]$Browser = 'all'
)

$ErrorActionPreference = 'Stop'

if ($ExtensionId -cnotmatch '\A[a-p]{32}\z') {
    throw 'Extension ID must contain exactly 32 lowercase letters from a through p.'
}

$hostName = 'org.linkswift.engine'
$hostBinary = Join-Path (Split-Path -Parent $PSScriptRoot) 'bin\linkswift-host.exe'
if (-not (Test-Path -LiteralPath $hostBinary -PathType Leaf)) {
    throw "Missing $hostBinary. Extract the complete Windows release bundle or build the native host with npm run build:engine."
}
$hostBinary = (Resolve-Path -LiteralPath $hostBinary).ProviderPath
$json = [ordered]@{
    name = $hostName
    description = 'LinkSwift download engine'
    path = $hostBinary
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json

$registryRoots = @{
    chrome = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts'
    chromium = 'HKCU:\Software\Chromium\NativeMessagingHosts'
    edge = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts'
}
$browsers = if ($Browser -eq 'all') { @('chrome', 'chromium', 'edge') } else { @($Browser) }
$failures = @()
foreach ($selected in $browsers) {
    try {
        $manifestDir = Join-Path $env:LOCALAPPDATA "LinkSwift\NativeMessagingHosts\$selected"
        $manifestPath = Join-Path $manifestDir "$hostName.json"
        [void][IO.Directory]::CreateDirectory($manifestDir)
        $tempPath = Join-Path $manifestDir ([Guid]::NewGuid().ToString())
        try {
            [IO.File]::WriteAllText($tempPath, $json, [Text.UTF8Encoding]::new($false))
            if ([IO.File]::Exists($manifestPath)) {
                [IO.File]::Replace($tempPath, $manifestPath, $null)
            } else {
                [IO.File]::Move($tempPath, $manifestPath)
            }
        } finally {
            [IO.File]::Delete($tempPath)
        }

        $registryRoot = $registryRoots[$selected]
        $registryKey = Join-Path $registryRoot $hostName
        if (-not (Test-Path -LiteralPath $registryKey)) {
            [void](New-Item -Path $registryKey -Force)
        }
        Set-Item -LiteralPath $registryKey -Value $manifestPath
        Write-Output "$registryKey -> $manifestPath"
    } catch {
        $failures += $selected
        Write-Warning "Registration failed for $selected. $($_.Exception.Message)"
    }
}
if ($failures.Count) {
    throw "Registration incomplete for $($failures -join ', '). Re-run the installer to retry."
}
