#requires -Version 7.0
# version: 1.0.1
# Installing the logon task is opt-in. Never edit the profile.
param([switch]$Service)
if ($Service -and -not $IsWindows) { throw 'The logon task requires Windows.' }
$ErrorActionPreference = 'Stop'

$source = $PSScriptRoot
$localBase = if ($IsWindows -and $env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME '.local/share' }
$installDir = Join-Path $localBase 'claude-pwsh-runner'
$null = New-Item -ItemType Directory -Force -Path $installDir
Copy-Item -LiteralPath (Join-Path $source 'runner.ps1') -Destination $installDir -Force
Copy-Item -LiteralPath (Join-Path $source 'README.md') -Destination $installDir -Force
$installed = Join-Path $installDir 'runner.ps1'
if ($IsWindows) { Unblock-File -LiteralPath $installed }   # a zip/browser download carries the Zone.Identifier mark

$manager = Join-Path $installDir 'service.ps1'
Copy-Item -LiteralPath (Join-Path $source 'service.ps1') -Destination $installDir -Force
if ($IsWindows) { Unblock-File -LiteralPath $manager }
. $installed
$configDir = Initialize-ClaudeRunner

if ($Service) {
    & $manager Install
    Write-Host "Registered at sign-in. To start now, run: & '$manager' Start"
    return
}

@"
Runner installed: $installed
Config: $configDir\config.json
Token:  $configDir\token (readable only by you)

No profile was edited and nothing was started.
Next steps:
  1. Add this line to your pwsh profile (run:  notepad `$PROFILE  ), then open a new pwsh window:
       . "$installed"
  2. In the window that should run commands:  claude-runner-on
  3. In another window:  claude-runner-token   (paste it into Violentmonkey: "Configure pwsh runner token")
"@ | Write-Host
