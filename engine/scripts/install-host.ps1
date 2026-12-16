[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$ExtensionId,

    [Alias('Browser')]
    [string[]]$Browsers = @('all'),

    [switch]$ReplaceOrigins,
    [switch]$InPlace
)

$ErrorActionPreference = 'Stop'

$idPattern = '\A[a-p]{32}\z'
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

function Find-ExtensionIds {
    $roots = @{
        chrome = 'Google\Chrome\User Data'
        chromium = 'Chromium\User Data'
        edge = 'Microsoft\Edge\User Data'
        brave = 'BraveSoftware\Brave-Browser\User Data'
    }
    $bundle = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $extension = Join-Path $bundle 'extension'
    # Windows PowerShell's ConvertFrom-Json rejects empty keys in real profiles.
    $parser = $null
    if ($PSVersionTable.PSVersion.Major -lt 6) {
        try {
            Add-Type -AssemblyName System.Web.Extensions
            $parser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
            $parser.MaxJsonLength = [int]::MaxValue
        } catch {
            Write-Warning 'Profile scanning unavailable. Enter the ID manually.'
            return @{}
        }
    }
    $found = @{}
    foreach ($browser in $targets) {
        $root = Join-Path $env:LOCALAPPDATA $roots[$browser]
        foreach ($profile in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
            foreach ($file in 'Preferences', 'Secure Preferences') {
                $path = Join-Path $profile.FullName $file
                if (-not [IO.File]::Exists($path)) { continue }
                try {
                    $text = [IO.File]::ReadAllText($path)
                    if ($parser) {
                        $prefs = $parser.DeserializeObject($text)
                    } else {
                        $prefs = ConvertFrom-Json -InputObject $text -AsHashtable
                    }
                    $settings = $prefs.extensions.settings
                    if ($settings -isnot [Collections.IDictionary]) { continue }
                    foreach ($id in $settings.Keys) {
                        if ($id -cnotmatch $idPattern) { continue }
                        $entry = $settings[$id]
                        if ($entry -isnot [Collections.IDictionary]) { continue }
                        # Chromium marks unpacked and command-line loads as locations 4 and 8.
                        if ($null -ne $entry.location -and $entry.location -notin 4, 8) { continue }
                        $match = $entry.manifest.name -in 'LinkSwift', 'LinkSwift Next' -or
                                 $entry.name -in 'LinkSwift', 'LinkSwift Next'
                        if (!$match -and $entry.path -is [string] -and [IO.Path]::IsPathRooted($entry.path)) {
                            try { $match = [IO.Path]::GetFullPath($entry.path).TrimEnd('\') -eq $extension }
                            catch { continue }
                        }
                        if ($match -and !$found.ContainsKey($id)) {
                            $found[$id] = "$browser / $($profile.Name)"
                        }
                    }
                } catch {
                    # A locked or malformed profile must not hide other profiles.
                    Write-Verbose "Skipping $path"
                }
            }
        }
    }
    return $found
}

if (!$PSBoundParameters.ContainsKey('ExtensionId')) {
    $found = Find-ExtensionIds
    $ids = @($found.Keys | Sort-Object)
    if ($ids.Count -eq 1) {
        $ExtensionId = $ids[0]
        Write-Host "Detected LinkSwift $ExtensionId ($($found[$ExtensionId]))"
    } elseif ($ids.Count -gt 1) {
        Write-Host 'Multiple LinkSwift extensions found:'
        for ($i = 0; $i -lt $ids.Count; $i++) {
            Write-Host "$($i + 1). $($ids[$i]) ($($found[$ids[$i]]))"
        }
        $choice = Read-Host 'Select a number'
        if ($choice -notmatch '^[1-9][0-9]{0,8}$' -or [int]$choice -gt $ids.Count) {
            throw 'Invalid selection. Registration cancelled.'
        }
        $ExtensionId = $ids[[int]$choice - 1]
    } else {
        $ExtensionId = Read-Host 'No LinkSwift extension found. Enter its 32-letter ID from the extensions page'
    }
}
if ($ExtensionId -cnotmatch $idPattern) {
    throw 'Extension ID must contain exactly 32 lowercase letters from a through p.'
}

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

$installed = Join-Path $env:LOCALAPPDATA 'LinkSwift\bin\linkswift-host.exe'
$stage = "$installed.$([Guid]::NewGuid()).tmp"
$saved = "$stage.bak"
$copied = $false
$registered = 0
try {
    if (!$InPlace -and $hostBinary -ne $installed) {
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $installed))
        $hadBinary = [IO.File]::Exists($installed)
        # Re-registering an identical running host needs no executable replacement.
        if (!$hadBinary -or (Get-FileHash -LiteralPath $hostBinary).Hash -ne (Get-FileHash -LiteralPath $installed).Hash) {
            try {
                [IO.File]::Copy($hostBinary, $stage)
                if ($hadBinary) {
                    [IO.File]::Replace($stage, $installed, $saved)
                } else {
                    [IO.File]::Move($stage, $installed)
                }
            } catch {
                throw "Cannot install $installed. Close any running LinkSwift host and retry. $($_.Exception.Message)"
            }
            $copied = $true
        }
        $hostBinary = $installed
    }
    $failures = @()
    foreach ($selected in $targets) {
        try {
            Register-HostForBrowser $selected
            $registered++
        } catch {
            $failures += $selected
            Write-Warning "Registration failed for $selected. $($_.Exception.Message)"
        }
    }
    if ($failures.Count) {
        throw "Registration incomplete for $($failures -join ', '). Re-run the installer to retry."
    }
} finally {
    if ($copied -and !$registered) {
        if ($hadBinary) {
            [IO.File]::Replace($saved, $installed, $stage)
        } else {
            [IO.File]::Delete($installed)
        }
    } elseif ($copied -and $hadBinary) {
        # Successful registrations survive failures in other browsers.
        [IO.File]::Delete($saved)
    }
    if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
}
