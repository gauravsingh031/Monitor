<#
.SYNOPSIS  Registers the Nivora Pulse native messaging host for the CURRENT USER (no admin rights needed).
.DESCRIPTION
  1. Publishes NivoraPulse.NativeHost and NivoraPulse.Receiver to <InstallDir>.
  2. Writes the native-host manifest (allowed_origins = only our extension ID).
  3. Points HKCU\Software\{Google\Chrome,Microsoft\Edge}\NativeMessagingHosts\com.nivora.pulse.monitor at it.
.EXAMPLE   .\install\install.ps1
#>
[CmdletBinding()]
param(
  [string]$ExtensionId = 'afcdfhjmmcmkkdhcdlfmbbffiolkgeke',   # derived from the "key" in extension/manifest.json
  [string]$InstallDir  = (Join-Path $env:LOCALAPPDATA 'NivoraPulse'),
  [ValidateSet('Chrome','Edge')][string[]]$Browsers = @('Chrome','Edge')
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot

Write-Host "Publishing .NET components to $InstallDir ..."
dotnet publish "$repo\windows\NivoraPulse.NativeHost" -c Release -o "$InstallDir\host"     --nologo -v quiet
dotnet publish "$repo\windows\NivoraPulse.Receiver"   -c Release -o "$InstallDir\receiver" --nologo -v quiet

$hostName     = 'com.nivora.pulse.monitor'
$manifestPath = Join-Path $InstallDir "$hostName.json"
$manifest = [ordered]@{
  name            = $hostName
  description     = 'Nivora Pulse browser activity relay'
  path            = (Join-Path $InstallDir 'host\NivoraPulse.NativeHost.exe')
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding ascii

$keys = @{ Chrome = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts'; Edge = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts' }
foreach ($b in $Browsers) {
  $key = Join-Path $keys[$b] $hostName
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name '(default)' -Value $manifestPath
  Write-Host "Registered for $b -> $key"
}

Write-Host ""
Write-Host "Done. Start the receiver (keep it running while you browse):"
Write-Host "  & '$InstallDir\receiver\NivoraPulse.Receiver.exe' --allow-extension $ExtensionId"
Write-Host "Then load the unpacked extension from: $repo\extension"
