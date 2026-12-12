<#
.SYNOPSIS  Removes the Nivora Pulse service and the native messaging registration. Run from an elevated PowerShell.
.PARAMETER RemoveFiles  also delete %ProgramFiles%\NivoraPulse (the programs)
.PARAMETER RemoveData   also delete %ProgramData%\NivoraPulse (the database and logs - your recorded history!)
.PARAMETER DryRun       print what would be done
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'NivoraPulse'),
  [string]$DataDir    = (Join-Path $env:ProgramData  'NivoraPulse'),
  [switch]$RemoveFiles, [switch]$RemoveData, [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ServiceName = 'NivoraPulseReceiver'; $HostName = 'com.nivora.pulse.monitor'
function Step([string]$Text, [scriptblock]$Action) { Write-Host "-> $Text"; if (-not $DryRun) { & $Action } }

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $DryRun -and -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated (Administrator) PowerShell.' }

if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
  Step "Stopping and deleting service '$ServiceName'" { Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue; sc.exe delete $ServiceName | Out-Null }
} else { Write-Host "Service '$ServiceName' is not installed." }

foreach ($k in "HKLM:\SOFTWARE\Google\Chrome\NativeMessagingHosts\$HostName", "HKLM:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\$HostName",
               "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName", "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName") {
  if (Test-Path $k) { Step "Removing $k" { Remove-Item $k -Force } }
}
if ($RemoveFiles -and (Test-Path $InstallDir)) { Step "Deleting $InstallDir" { Remove-Item $InstallDir -Recurse -Force } }
if ($RemoveData -and (Test-Path $DataDir)) {
  Step "Deleting $DataDir (database + logs)" { Remove-Item $DataDir -Recurse -Force }
} elseif (Test-Path $DataDir) { Write-Host "Kept your data in $DataDir (use -RemoveData to delete it)." }
if ($DryRun) { Write-Host 'Dry run only - nothing was changed.' } else { Write-Host 'Done. Remove the extension from the browser separately.' }
