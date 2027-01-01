#requires -Version 7.0
# version: 1.0.1
# Manage an opt-in, per-user PowerShell runner with Windows Task Scheduler.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('Install', 'Definition', 'Start', 'Status', 'Stop', 'Remove', 'Run')]
    [string]$Action,
    [string]$ExpectedSid
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'The logon task requires Windows.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$name = "Claude-Pwsh-Runner-$sid"
$task = @{ TaskName = $name; TaskPath = '\' }

if ($Action -eq 'Run') {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($ExpectedSid -ne $sid -or $identity.IsSystem -or
        $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'The runner requires the registered user in a non-elevated session.'
    }
    . (Join-Path $PSScriptRoot 'runner.ps1')
    $ErrorActionPreference = 'Continue'
    Start-ClaudeRunner
    return
}

switch ($Action) {
    { $_ -in 'Install', 'Definition' } {
        $pwsh = Join-Path $PSHOME 'pwsh.exe'
        $arguments = '-NoLogo -NoProfile -NonInteractive -File "{0}" Run -ExpectedSid {1}' -f $PSCommandPath, $sid
        $launch = New-ScheduledTaskAction -Execute $pwsh -Argument $arguments -WorkingDirectory $HOME
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
        $user = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $task.Action = $launch
        $task.Principal = $user
        $task.Trigger = $trigger
        $task.Settings = $settings
        $task.Description = 'Local PowerShell runner for Claude and ChatGPT. Starts at user sign-in.'
        if ($Action -eq 'Definition') { return $task }
        Register-ScheduledTask @task
    }
    'Start' { Start-ScheduledTask @task }
    'Status' {
        Get-ScheduledTask @task | Select-Object TaskName, State
        Get-ScheduledTaskInfo @task | Select-Object LastRunTime, LastTaskResult
    }
    'Stop' { Stop-ScheduledTask @task }
    'Remove' {
        if ((Get-ScheduledTask @task).State -in 'Running', 'Queued') { Stop-ScheduledTask @task }
        Unregister-ScheduledTask @task -Confirm:$false
    }
}
