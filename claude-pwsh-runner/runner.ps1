#requires -Version 7.0
# Claude to pwsh command runner (Windows 11 analog of claude-kitty-runner).
#
# Dot-source this file from the PowerShell profile. It defines:
#   claude-runner-on      turns the current window into the dedicated Runner and serves the loopback API
#   claude-runner-token   prints the bearer token for the userscript
# The window runs commands one at a time and stays blocked until Ctrl+C. Nothing is served unless it is running.

$script:ClaudeRunnerVersion = '1.0.0'

function Get-ClaudeRunnerHome {
    if ($env:CLAUDE_PWSH_RUNNER_HOME) { return $env:CLAUDE_PWSH_RUNNER_HOME }
    if ($IsWindows -and $env:APPDATA) { return Join-Path $env:APPDATA 'claude-pwsh-runner' }
    $base = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME '.config' }
    return Join-Path $base 'claude-pwsh-runner'
}

function Protect-ClaudeRunnerPath([string]$Path, [bool]$IsDirectory) {
    if ($IsWindows) {
        $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $grant = if ($IsDirectory) { "*${sid}:(OI)(CI)(F)" } else { "*${sid}:(F)" }
        & icacls.exe $Path /inheritance:r /grant:r $grant | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls failed to restrict $Path (exit $LASTEXITCODE)." }
    } else {
        $mode = if ($IsDirectory) { 'UserRead,UserWrite,UserExecute' } else { 'UserRead,UserWrite' }
        [System.IO.File]::SetUnixFileMode($Path, [System.IO.UnixFileMode]$mode)
    }
}

function Get-ClaudeRunnerDefaultConfig {
    [ordered]@{
        port               = 8766
        max_command_bytes  = 65536
        max_output_bytes   = 1000000
        result_ttl_seconds = 900
        output_width       = 200
    }
}

# Creates the private config directory, config.json and token. Never overwrites existing files.
function Initialize-ClaudeRunner {
    $dir = Get-ClaudeRunnerHome
    if (-not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir }
    Protect-ClaudeRunnerPath $dir $true
    $config = Join-Path $dir 'config.json'
    if (-not (Test-Path -LiteralPath $config)) {
        Get-ClaudeRunnerDefaultConfig | ConvertTo-Json | Set-Content -LiteralPath $config -Encoding utf8
    }
    $token = Join-Path $dir 'token'
    if (-not (Test-Path -LiteralPath $token)) {
        $raw = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
        $raw.Replace('+', '-').Replace('/', '_').TrimEnd('=') | Set-Content -LiteralPath $token -Encoding ascii
    }
    Protect-ClaudeRunnerPath $config $false
    Protect-ClaudeRunnerPath $token $false
    return $dir
}

function claude-runner-token {
    $null = Initialize-ClaudeRunner
    (Get-Content -LiteralPath (Join-Path (Get-ClaudeRunnerHome) 'token') -Raw).Trim()
}

function Read-ClaudeRunnerConfig {
    $path = Join-Path (Get-ClaudeRunnerHome) 'config.json'
    $cfg = Get-ClaudeRunnerDefaultConfig
    $user = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json -AsHashtable
    foreach ($key in @($cfg.Keys)) { if ($user.ContainsKey($key)) { $cfg[$key] = $user[$key] } }
    foreach ($spec in @(@('port', 0, 65535), @('max_command_bytes', 1, 262144), @('max_output_bytes', 1024, 10000000),
                        @('result_ttl_seconds', 60, 86400), @('output_width', 40, 1000))) {
        $v = $cfg[$spec[0]]
        if (($v -isnot [int] -and $v -isnot [long]) -or $v -lt $spec[1] -or $v -gt $spec[2]) {
            throw "config.json: $($spec[0]) must be an integer from $($spec[1]) to $($spec[2])."
        }
        $cfg[$spec[0]] = [int]$v
    }
    return $cfg
}

# ---------------------------------------------------------------------------------------------------------------
# HTTP server: runs in its own runspace, shares the state table $S with the foreground loop.
# ---------------------------------------------------------------------------------------------------------------
$script:ClaudeRunnerServer = {
    param($S)

    $statusText = @{ 200 = 'OK'; 202 = 'Accepted'; 400 = 'Bad Request'; 401 = 'Unauthorized'; 403 = 'Forbidden'
                     404 = 'Not Found'; 405 = 'Method Not Allowed'; 409 = 'Conflict'; 413 = 'Payload Too Large'
                     500 = 'Internal Server Error' }
    $terminal = @('completed', 'aborted', 'released')
    $utf8 = [System.Text.UTF8Encoding]::new($false)

    function Use-Lock([scriptblock]$Body) {
        [System.Threading.Monitor]::Enter($S.Lock)
        try { & $Body } finally { [System.Threading.Monitor]::Exit($S.Lock) }
    }

    function ConvertTo-JobView($job) {
        [ordered]@{
            job_id = $job.job_id; status = $job.status; output = $job.output; exit_code = $job.exit_code
            output_truncated = $job.output_truncated; error = $job.error; error_type = $job.error_type
            created_at = $job.created_at; updated_at = $job.updated_at
        }
    }

    # Caller holds the lock.
    function Clear-Results {
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        foreach ($id in @($S.Jobs.Keys)) {
            $j = $S.Jobs[$id]
            if ($j.status -in $terminal -and ($now - $j.updated_at) -gt $S.ResultTtl) { $S.Jobs.Remove($id) }
        }
        $done = @($S.Jobs.Values | Where-Object { $_.status -in $terminal } | Sort-Object updated_at)
        for ($i = 0; $i -lt $done.Count - 64; $i++) { $S.Jobs.Remove($done[$i].job_id) }
    }

    function Send-Reply($stream, [int]$status, $payload) {
        $body = $utf8.GetBytes(($payload | ConvertTo-Json -Depth 6 -Compress))
        $head = "HTTP/1.1 $status $($statusText[$status])`r`nContent-Type: application/json; charset=utf-8`r`n" +
                "Cache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n" +
                "Content-Length: $($body.Length)`r`n`r`n"
        $h = [System.Text.Encoding]::ASCII.GetBytes($head)
        $stream.Write($h, 0, $h.Length)
        $stream.Write($body, 0, $body.Length)
        $stream.Flush()
    }

    function Read-Request($stream) {
        $buf = [byte[]]::new(8192)
        $ms = [System.IO.MemoryStream]::new()
        $end = -1
        while ($end -lt 0) {
            $n = $stream.Read($buf, 0, $buf.Length)
            if ($n -le 0) { return $null }
            $ms.Write($buf, 0, $n)
            if ($ms.Length -gt 16384) { return @{ Error = 413 } }
            $end = [System.Text.Encoding]::Latin1.GetString($ms.GetBuffer(), 0, [int]$ms.Length).IndexOf("`r`n`r`n")
        }
        $lines = [System.Text.Encoding]::Latin1.GetString($ms.GetBuffer(), 0, $end) -split "`r`n"
        $parts = $lines[0] -split ' '
        if ($parts.Count -lt 2) { return @{ Error = 400 } }
        $headers = @{}
        foreach ($l in $lines | Select-Object -Skip 1) {
            $i = $l.IndexOf(':')
            if ($i -gt 0) { $headers[$l.Substring(0, $i).Trim().ToLowerInvariant()] = $l.Substring($i + 1).Trim() }
        }
        $length = 0
        if ($headers.ContainsKey('content-length') -and -not [int]::TryParse($headers['content-length'], [ref]$length)) { return @{ Error = 400 } }
        if ($length -lt 0 -or $length -gt $S.MaxCommandBytes * 2) { return @{ Error = 413 } }
        $have = [int]$ms.Length - ($end + 4)
        $body = [byte[]]::new($length)
        if ($length -gt 0) {
            [Array]::Copy($ms.GetBuffer(), $end + 4, $body, 0, [Math]::Min($have, $length))
            $got = [Math]::Min($have, $length)
            while ($got -lt $length) {
                $n = $stream.Read($body, $got, $length - $got)
                if ($n -le 0) { return @{ Error = 400 } }
                $got += $n
            }
        }
        @{ Method = $parts[0]; Path = $parts[1]; Headers = $headers; Body = $body }
    }

    function Test-Authorized($req) {
        $hostName = ($req.Headers['host'] + '') -replace ':\d+$', '' -replace '^\[|\]$', ''
        if ($hostName.ToLowerInvariant() -notin @('127.0.0.1', 'localhost')) {
            return @{ Status = 403; Body = @{ error = 'invalid_host'; message = 'Only loopback Host headers are accepted.' } }
        }
        $auth = $req.Headers['authorization'] + ''
        $supplied = if ($auth.StartsWith('Bearer ')) { $auth.Substring(7).Trim() } else { '' }
        $a = $utf8.GetBytes($supplied); $b = $utf8.GetBytes($S.Token)
        if (-not $supplied -or -not [System.Security.Cryptography.CryptographicOperations]::FixedTimeEquals($a, $b)) {
            return @{ Status = 401; Body = @{ error = 'unauthorized'; message = 'Valid bearer token required.' } }
        }
        return $null
    }

    function Read-Json($req) {
        if ($req.Body.Length -eq 0) { return @{ Empty = $true } }
        try { $v = $utf8.GetString($req.Body) | ConvertFrom-Json -AsHashtable -NoEnumerate } catch { return @{ Bad = $true } }
        if ($v -isnot [hashtable]) { return @{ Bad = $true } }
        return @{ Value = $v }
    }

    function Submit-Job($req) {
        $json = Read-Json $req
        if ($json.Bad -or $json.Empty) { return @{ Status = 400; Body = @{ error = 'invalid_json'; message = 'Request body must be a UTF-8 JSON object.' } } }
        $v = $json.Value
        if ($v.Count -ne 1 -or -not $v.ContainsKey('command')) {
            return @{ Status = 400; Body = @{ error = 'invalid_request'; message = 'Request body must contain only a command field.' } }
        }
        $cmd = $v['command']
        if ($cmd -isnot [string] -or -not $cmd.Trim()) { return @{ Status = 400; Body = @{ error = 'invalid_command'; message = 'Command must be a non-empty string.' } } }
        if ($cmd.Contains([char]0)) { return @{ Status = 400; Body = @{ error = 'invalid_command'; message = 'Commands cannot contain NUL characters.' } } }
        if ($utf8.GetByteCount($cmd) -gt $S.MaxCommandBytes) { return @{ Status = 413; Body = @{ error = 'command_too_large'; message = 'Command exceeds max_command_bytes.' } } }
        Use-Lock {
            if ($S.Active) {
                return @{ Status = 409; Body = @{ error = 'runner_busy'
                    message = "The Runner is reserved by job $($S.Active). Wait for it, or release it (Violentmonkey menu or Ctrl+C in the pwsh window)." } }
            }
            $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
            $job = [hashtable]::Synchronized(@{
                job_id = [guid]::NewGuid().ToString(); status = 'dispatching'; output = ''; exit_code = $null
                output_truncated = $false; error = ''; error_type = ''; created_at = $now; updated_at = $now
                command = $cmd; release = $false
            })
            $S.Jobs[$job.job_id] = $job
            $S.Active = $job.job_id
            $S.Queue.Enqueue($job.job_id)
            return @{ Status = 202; Body = @{ job_id = $job.job_id; status = $job.status } }
        }
    }

    function Invoke-Release($req) {
        $json = Read-Json $req
        if ($json.Bad -or (-not $json.Empty -and ($json.Value.Keys | Where-Object { $_ -ne 'force' }))) {
            return @{ Status = 400; Body = @{ error = 'invalid_request'; message = 'Request body may contain only a boolean force field.' } }
        }
        Use-Lock {
            $id = $S.Active
            if (-not $id) { return @{ Status = 200; Body = @{ ok = $true; released = $null } } }
            $job = $S.Jobs[$id]
            if ($job.status -eq 'dispatching') {
                $job.status = 'released'; $job.error = 'Released manually.'; $job.error_type = 'released'
                $job.command = $null; $job.updated_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                $S.Active = $null
            } else {
                $job.release = $true
                if ($S.Current) { try { $S.Current.Stop() } catch { } }
            }
            return @{ Status = 200; Body = @{ ok = $true; released = $id } }
        }
    }

    function Invoke-Route($req) {
        $denied = Test-Authorized $req
        if ($denied) { return $denied }
        $path = ($req.Path -split '\?')[0]
        $m = $req.Method
        if ($path -eq '/api/health' -and $m -eq 'GET') {
            return Use-Lock {
                Clear-Results
                $active = if ($S.Active) { ConvertTo-JobView $S.Jobs[$S.Active] } else { $null }
                $kept = @($S.Jobs.Values | Where-Object { $_.status -in $terminal }).Count
                @{ Status = 200; Body = [ordered]@{ ok = $true; version = $S.Version; runner = 'pwsh'; pid = $PID
                                                  active_job = $active; retained_results = $kept } }
            }
        }
        if ($path -match '^/api/jobs/([0-9a-fA-F-]{36})$' -and $m -eq 'GET') {
            $id = $Matches[1].ToLowerInvariant()
            return Use-Lock {
                Clear-Results
                if ($S.Jobs.ContainsKey($id)) { @{ Status = 200; Body = ConvertTo-JobView $S.Jobs[$id] } }
                else { @{ Status = 404; Body = @{ error = 'job_not_found'; message = 'Job is unknown; it was not re-executed.' } } }
            }
        }
        if ($path -match '^/api/jobs/([0-9a-fA-F-]{36})/ack$' -and $m -eq 'POST') {
            $id = $Matches[1].ToLowerInvariant()
            return Use-Lock {
                if ($S.Acked.Contains($id)) { return @{ Status = 200; Body = @{ ok = $true; acknowledged = $true } } }
                $job = $S.Jobs[$id]
                if ($job -and $job.status -notin $terminal) {
                    return @{ Status = 409; Body = @{ error = 'job_not_complete'; message = 'A job that is still in flight cannot be acknowledged.' } }
                }
                if ($job) {
                    $S.Jobs.Remove($id)
                    $S.Acked.Add($id)
                    if ($S.Acked.Count -gt 128) { $S.Acked.RemoveAt(0) }
                }
                @{ Status = 200; Body = @{ ok = $true; acknowledged = $true } }
            }
        }
        if ($path -eq '/api/run' -and $m -eq 'POST') { return Submit-Job $req }
        if ($path -eq '/api/release' -and $m -eq 'POST') { return Invoke-Release $req }
        return @{ Status = 404; Body = @{ error = 'not_found' } }
    }

    $listener = $S.Listener
    while (-not $S.Stop) {
        if (-not $listener.Pending()) { Start-Sleep -Milliseconds 25; continue }
        $client = $listener.AcceptTcpClient()
        try {
            $client.ReceiveTimeout = 5000
            $client.SendTimeout = 5000
            $stream = $client.GetStream()
            $req = Read-Request $stream
            if ($null -eq $req) { continue }
            if ($req.Error) {
                Send-Reply $stream $req.Error @{ error = 'invalid_request'; message = 'Malformed or oversized request.' }
                continue
            }
            $res = Invoke-Route $req
            Send-Reply $stream $res.Status $res.Body
        } catch {
            try { Send-Reply $stream 500 @{ error = 'server_error'; message = ($_.Exception.Message + '').Substring(0, [Math]::Min(300, ($_.Exception.Message + '').Length)) } } catch { }
        } finally {
            $client.Close()
        }
    }
}

# ---------------------------------------------------------------------------------------------------------------
# Foreground side: executes queued jobs in this session (cwd, environment and $global: state persist).
# ---------------------------------------------------------------------------------------------------------------
# Runs the command inside a nested pipeline of the current runspace so the listener thread can Stop() it.
# The status line is appended to the user's code so that $? / $LASTEXITCODE describe the user's last statement.
$script:ClaudeRunnerWrapper = {
    param($Command, $St, $Lines)
    $global:LASTEXITCODE = $null
    $emit = {
        param($line)
        if ($St.size -lt $St.cap) { $Lines.Add($line); $St.size += $line.Length + 1 } else { $St.truncated = $true }
        Write-Host $line
    }
    try {
        $parseError = $null
        try { $null = [scriptblock]::Create($Command) } catch { $parseError = $_.Exception.InnerException.Message }
        if ($parseError) { $St.ok = $false; & $emit ('ParserError: ' + $parseError); return }
        $sb = [scriptblock]::Create($Command + "`n" + '$St.ok = $?; $St.code = $LASTEXITCODE')
        . $sb *>&1 | Out-String -Stream -Width $St.width | ForEach-Object { & $emit $_ }
    } catch {
        $St.ok = $false
        & $emit (($_ | Out-String).TrimEnd())
    }
}

function Invoke-ClaudeRunnerJob($S, [string]$Id) {
    $job = $null
    [System.Threading.Monitor]::Enter($S.Lock)
    try {
        $job = $S.Jobs[$Id]
        if (-not $job -or $job.status -ne 'dispatching') { return }
        $command = $job.command
        $job.command = $null
        $job.status = 'running'
        $job.updated_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $ps = [powershell]::Create([System.Management.Automation.RunspaceMode]::CurrentRunspace)
        $S.Current = $ps
    } finally { [System.Threading.Monitor]::Exit($S.Lock) }

    $st = @{ ok = $null; code = $null; size = 0; cap = $S.MaxOutputBytes; truncated = $false; width = $S.Width }
    $lines = [System.Collections.Generic.List[string]]::new()
    Write-Host ("PS> " + $command) -ForegroundColor Cyan
    $failure = ''
    try {
        $null = $ps.AddScript($script:ClaudeRunnerWrapper.ToString()).AddArgument($command).AddArgument($st).AddArgument($lines)
        if (-not $job.release) { $null = $ps.Invoke() }
    } catch {
        $failure = "Execution failed: $($_.Exception.Message)"
    } finally {
        [System.Threading.Monitor]::Enter($S.Lock)
        try { $S.Current = $null } finally { [System.Threading.Monitor]::Exit($S.Lock) }
        $ps.Dispose()
    }

    $text = ($lines -join "`n").TrimEnd("`r", "`n")
    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($text)
    $truncated = [bool]$st.truncated
    if ($bytes.Length -gt $S.MaxOutputBytes) {
        $text = [System.Text.UTF8Encoding]::new($false).GetString($bytes, 0, $S.MaxOutputBytes).TrimEnd([char]0xFFFD)
        $truncated = $true
    }
    if ($truncated) { $text += "`n[pwsh output truncated at configured byte limit]" }

    $code = $null
    if ($st.ok -eq $true) { $code = 0 }
    elseif ($st.ok -eq $false) { $code = if ($st.code -is [int] -and $st.code -ne 0) { $st.code } else { 1 } }
    else { $code = if ($global:LASTEXITCODE -is [int]) { $global:LASTEXITCODE } else { 0 } }   # exit / return skipped the status line

    [System.Threading.Monitor]::Enter($S.Lock)
    try {
        $job.output = $text
        $job.output_truncated = $truncated
        if ($job.release) {
            $job.status = 'released'; $job.error = 'Released manually; the command was stopped.'; $job.error_type = 'released'
        } elseif ($failure) {
            $job.status = 'aborted'; $job.error = $failure; $job.error_type = 'execution_failed'
        } else {
            $job.status = 'completed'; $job.exit_code = $code
        }
        $job.updated_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        if ($S.Active -eq $Id) { $S.Active = $null }
    } finally { [System.Threading.Monitor]::Exit($S.Lock) }
    Write-Host ("[$($job.status)" + $(if ($job.status -eq 'completed') { ", exit $code" } else { '' }) + ']') -ForegroundColor DarkGray
}

function Start-ClaudeRunner {
    [CmdletBinding()]
    param([ValidateRange(0, 65535)][int]$Port = -1)

    $null = Initialize-ClaudeRunner
    $cfg = Read-ClaudeRunnerConfig
    if ($Port -lt 0) { $Port = $cfg.port }
    $token = (Get-Content -LiteralPath (Join-Path (Get-ClaudeRunnerHome) 'token') -Raw).Trim()
    if ($token.Length -lt 40) { throw 'Runner token is invalid; delete the token file and run Initialize-ClaudeRunner.' }

    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    $listener.ExclusiveAddressUse = $true
    $listener.Start()
    $actualPort = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port

    $S = [hashtable]::Synchronized(@{
        Lock = [object]::new(); Token = $token; Version = $script:ClaudeRunnerVersion; Listener = $listener; Stop = $false
        Jobs = @{}; Queue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new(); Active = $null
        Acked = [System.Collections.Generic.List[string]]::new(); Current = $null
        MaxCommandBytes = $cfg.max_command_bytes; MaxOutputBytes = $cfg.max_output_bytes
        ResultTtl = $cfg.result_ttl_seconds; Width = $cfg.output_width
    })

    $prevOut = [Console]::OutputEncoding
    try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
    $rs = [runspacefactory]::CreateRunspace()
    $rs.Open()
    $server = [powershell]::Create()
    $server.Runspace = $rs
    $null = $server.AddScript($script:ClaudeRunnerServer.ToString()).AddArgument($S)
    $async = $server.BeginInvoke()
    try {
        Write-Host "Claude pwsh runner listening on 127.0.0.1:$actualPort. This window now executes Claude's commands. Ctrl+C stops it."
        while ($true) {
            $id = $null
            if ($S.Queue.TryDequeue([ref]$id)) { Invoke-ClaudeRunnerJob $S $id }
            else { Start-Sleep -Milliseconds 100 }
            if ($async.IsCompleted) { throw 'The runner HTTP server stopped unexpectedly.' }
        }
    } finally {
        $S.Stop = $true
        try { if ($S.Current) { $S.Current.Stop() } } catch { }
        $null = $async.AsyncWaitHandle.WaitOne(2000)
        $listener.Stop()
        $server.Dispose()
        $rs.Dispose()
        try { [Console]::OutputEncoding = $prevOut } catch { }
        Write-Host 'Claude pwsh runner stopped.'
    }
}

Set-Alias -Name 'claude-runner-on' -Value Start-ClaudeRunner -Scope Global -Force
