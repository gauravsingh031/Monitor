<#
.SYNOPSIS
  Installs the Nivora Pulse receiver as a Windows service that starts automatically with Windows, and registers the
  native messaging host for Chrome and Edge. Run from an ELEVATED (Administrator) PowerShell.

.DESCRIPTION
  * Files:    %ProgramFiles%\NivoraPulse\{host,receiver}   (not writable by standard users: the service runs them)
  * Data:     %ProgramData%\NivoraPulse\pulse.db, logs\    (ACL: SYSTEM, Administrators, the service, and the allowed users only)
  * Service:  NivoraPulseReceiver, Automatic (Delayed Start), runs as the virtual account "NT SERVICE\NivoraPulseReceiver"
              (no password, no admin rights), restarts itself on failure.
  * Pipe:     \\.\pipe\NivoraPulse.Monitor.v1, accessible only to SYSTEM, the service and -AllowUser accounts; network denied.
  * Browsers: native messaging host registered in HKLM for Chrome and Edge (all users), allowed_origins = our extension only.
  Re-running upgrades an existing installation in place.

.PARAMETER AllowUser
  Windows accounts whose browsers may send data (default: you). Use DOMAIN\user or MACHINE\user.

.PARAMETER DryRun
  Print what would be done without changing anything (works without elevation).

.EXAMPLE   .\install\install.ps1
.EXAMPLE   .\install\install.ps1 -AllowUser "$env:COMPUTERNAME\alice","$env:COMPUTERNAME\bob"
.EXAMPLE   .\install\install.ps1 -DryRun
#>
[CmdletBinding()]
param(
  [string]$ExtensionId = 'afcdfhjmmcmkkdhcdlfmbbffiolkgeke',   # derived from the "key" in extension/manifest.json
  [string]$InstallDir  = (Join-Path $env:ProgramFiles 'NivoraPulse'),
  [string]$DataDir     = (Join-Path $env:ProgramData  'NivoraPulse'),
  [string[]]$AllowUser = @("$env:USERDOMAIN\$env:USERNAME"),
  [ValidateSet('Chrome','Edge')][string[]]$Browsers = @('Chrome','Edge'),
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ServiceName = 'NivoraPulseReceiver'
$HostName    = 'com.nivora.pulse.monitor'
$repo        = Split-Path -Parent $PSScriptRoot

function Step([string]$Text, [scriptblock]$Action) {
  Write-Host "-> $Text"
  if (-not $DryRun) { & $Action }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $DryRun -and -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Installing a Windows service needs administrator rights. Open PowerShell as Administrator and run this script again (or use -DryRun to preview).'
}
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) { throw '.NET SDK not found (needed to build). Install it from https://dotnet.microsoft.com/download' }

# Resolve the allowed accounts to SIDs (the pipe ACL and the service arguments use SIDs).
$sids = foreach ($u in $AllowUser) {
  try { (New-Object Security.Principal.NTAccount($u)).Translate([Security.Principal.SecurityIdentifier]).Value }
  catch { throw "Cannot resolve Windows account '$u'. Use DOMAIN\user or MACHINE\user." }
}
Write-Host "Allowed users: $($AllowUser -join ', ')  ($($sids -join ', '))"

$hostExe     = Join-Path $InstallDir 'host\NivoraPulse.NativeHost.exe'
$receiverExe = Join-Path $InstallDir 'receiver\NivoraPulse.Receiver.exe'
$dbPath      = Join-Path $DataDir 'pulse.db'
$logPath     = Join-Path $DataDir 'logs\receiver.log'

# 1. remove a previous installation of the service (upgrade path)
if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
  Step "Stopping and removing existing service '$ServiceName'" {
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    sc.exe delete $ServiceName | Out-Null
    Start-Sleep -Seconds 2
  }
}

# 2. build + copy binaries
Step "Publishing binaries to $InstallDir" {
  foreach ($d in 'host', 'receiver') { $p = Join-Path $InstallDir $d; if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
  dotnet publish "$repo\windows\NivoraPulse.NativeHost" -c Release -o (Join-Path $InstallDir 'host')     --nologo -v quiet
  if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed (host)' }
  dotnet publish "$repo\windows\NivoraPulse.Receiver"   -c Release -o (Join-Path $InstallDir 'receiver') --nologo -v quiet
  if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed (receiver)' }
}

# 3. data directory
Step "Creating data directory $DataDir" { New-Item -ItemType Directory -Force -Path (Join-Path $DataDir 'logs') | Out-Null }

# 4. the service
$binPath = '"{0}" --db "{1}" --log "{2}" --allow-extension {3} {4}' -f $receiverExe, $dbPath, $logPath, $ExtensionId, (($sids | ForEach-Object { "--allow-user $_" }) -join ' ')
Step "Creating service '$ServiceName' (Automatic, delayed start)" {
  New-Service -Name $ServiceName -BinaryPathName $binPath -DisplayName 'Nivora Pulse Receiver' `
    -Description 'Receives browser activity from the Nivora Pulse extension and stores it locally in SQLite.' -StartupType Automatic | Out-Null
  sc.exe config $ServiceName start= delayed-auto obj= "NT SERVICE\$ServiceName" | Out-Null
  sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/30000/restart/60000 | Out-Null
  sc.exe failureflag $ServiceName 1 | Out-Null     # also restart when the service exits with an error code
}

# 5. lock the data directory down: no other local user can read browsing statistics
Step "Restricting access to $DataDir" {
  $grants = @('*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "NT SERVICE\${ServiceName}:(OI)(CI)M") + ($sids | ForEach-Object { "*${_}:(OI)(CI)M" })
  icacls $DataDir /inheritance:r /grant:r @grants | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'icacls failed' }
}

# 6. native messaging host (machine-wide)
$manifestPath = Join-Path $InstallDir "$HostName.json"
Step "Writing native host manifest $manifestPath" {
  [ordered]@{
    name = $HostName; description = 'Nivora Pulse browser activity relay'; path = $hostExe; type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
  } | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding ascii
}
$keys = @{ Chrome = 'HKLM:\SOFTWARE\Google\Chrome\NativeMessagingHosts'; Edge = 'HKLM:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts' }
$legacy = @{ Chrome = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts'; Edge = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts' }
foreach ($b in $Browsers) {
  Step "Registering the native host for $b ($($keys[$b]))" {
    $key = Join-Path $keys[$b] $HostName
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name '(default)' -Value $manifestPath
    # a per-user registration from an older version of this script would take precedence over HKLM: remove it
    $old = Join-Path $legacy[$b] $HostName
    if (Test-Path $old) { Remove-Item $old -Force }
  }
}

# 7. start it and check
Step "Starting service '$ServiceName'" {
  Start-Service -Name $ServiceName
  $pipeUp = { [System.IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\NivoraPulse.Monitor.v1' }
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline -and -not (& $pipeUp)) { Start-Sleep -Milliseconds 500 }
  $svc = Get-Service -Name $ServiceName
  if ($svc.Status -ne 'Running') { throw "Service is $($svc.Status). See $logPath" }
  if (-not (& $pipeUp)) { throw "Service is running but the pipe did not appear. See $logPath" }
}

Write-Host ''
if ($DryRun) { Write-Host 'Dry run only - nothing was changed.'; return }
Write-Host "Done. '$ServiceName' is running and will start automatically with Windows."
Write-Host "  Status : Get-Service $ServiceName"
Write-Host "  Log    : $logPath"
Write-Host "  Data   : $dbPath"
Write-Host "Next: load the unpacked extension from $repo\extension (chrome://extensions or edge://extensions) and click 'Test connection' in its settings."
