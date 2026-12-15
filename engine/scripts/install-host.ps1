[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [string]$ExtensionId,

    [Alias('Browser')]
    [string[]]$Browsers = @('all'),

    [switch]$ReplaceOrigins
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
# The Windows test redirects all three literal Software roots to its disposable HKCU tree.
$chromeRoot = 'Software\'
$registryRoots = [ordered]@{
    chrome = $chromeRoot + 'Google\Chrome\NativeMessagingHosts'
    chromium = $chromeRoot + 'Chromium\NativeMessagingHosts'
    edge = 'Software\Microsoft\Edge\NativeMessagingHosts'
    brave = 'Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'
}
# powershell.exe -File passes a comma-separated argument as one string.
$targets = @()
foreach ($item in ($Browsers -split ',')) {
    $browser = $item.Trim().ToLowerInvariant()
    if ($browser -eq 'all') {
        $targets = @($registryRoots.Keys)
    } elseif (-not $registryRoots.Contains($browser)) {
        throw "Unknown browser: $item. Choose chrome, chromium, edge, brave or all."
    } elseif ($targets -notcontains $browser) {
        $targets += $browser
    }
}
if (-not $targets.Count) { throw 'Select at least one browser.' }

function Register-HostForBrowser([string]$selected) {
    $manifestDir = Join-Path $env:LOCALAPPDATA "LinkSwift\NativeMessagingHosts\$selected"
    $manifestPath = Join-Path $manifestDir "$hostName.json"
    [void][IO.Directory]::CreateDirectory($manifestDir)
    $hadManifest = [IO.File]::Exists($manifestPath)
    $origins = @()
    if ($hadManifest -and -not $ReplaceOrigins) {
        $old = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
        if ($old.name -cne $hostName -or $old.type -cne 'stdio' -or $old.allowed_origins -isnot [array]) {
            throw 'Cannot preserve allowed_origins from an invalid native host manifest.'
        }
        foreach ($origin in $old.allowed_origins) {
            if ($origin -isnot [string] -or $origin -cnotmatch '\Achrome-extension://[a-p]{32}/\z') {
                throw 'Cannot preserve an invalid extension origin.'
            }
            if ($origins -cnotcontains $origin) { $origins += $origin }
        }
    }
    $newOrigin = "chrome-extension://$ExtensionId/"
    if ($origins -cnotcontains $newOrigin) { $origins += $newOrigin }
    $json = [ordered]@{
        name = $hostName
        description = 'LinkSwift download engine'
        path = $hostBinary
        type = 'stdio'
        allowed_origins = $origins
    } | ConvertTo-Json

    $registry = [Microsoft.Win32.Registry]::CurrentUser
    $keyPath = $registryRoots[$selected] + '\' + $hostName
    $key = $registry.OpenSubKey($keyPath, $true)
    $hadKey = $null -ne $key
    $temp = Join-Path $manifestDir ([Guid]::NewGuid().ToString())
    $backup = "$temp.bak"
    try {
        $hadValue = $hadKey -and ($key.GetValueNames() -contains '')
        if ($hadValue) {
            $kind = $key.GetValueKind('')
            $previous = $key.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        }
        [IO.File]::WriteAllText($temp, $json, [Text.UTF8Encoding]::new($false))
        if ($hadManifest) {
            [IO.File]::Replace($temp, $manifestPath, $backup)
        } else {
            [IO.File]::Move($temp, $manifestPath)
        }
        try {
            if (-not $hadKey) { $key = $registry.CreateSubKey($keyPath) }
            $key.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String)
            $key.Flush()
        } catch {
            # Restore the file even if the registry has become inaccessible.
            try {
                if ($hadValue) {
                    $key.SetValue('', $previous, $kind)
                } elseif ($null -ne $key) {
                    $key.DeleteValue('', $false)
                    if (-not $hadKey -and !$key.ValueCount -and !$key.SubKeyCount) {
                        $key.Dispose()
                        $key = $null
                        $registry.DeleteSubKey($keyPath, $false)
                    }
                }
            } finally {
                if ($hadManifest) {
                    [IO.File]::Replace($backup, $manifestPath, $temp)
                } else {
                    [IO.File]::Delete($manifestPath)
                }
            }
            throw
        }
        [IO.File]::Delete($backup)
        Write-Output "HKCU:\$keyPath -> $manifestPath"
    } finally {
        if ($null -ne $key) { $key.Dispose() }
        [IO.File]::Delete($temp)
    }
}

$failures = @()
foreach ($selected in $targets) {
    try {
        Register-HostForBrowser $selected
    } catch {
        $failures += $selected
        Write-Warning "Registration failed for $selected. $($_.Exception.Message)"
    }
}
if ($failures.Count) {
    throw "Registration incomplete for $($failures -join ', '). Re-run the installer to retry."
}
