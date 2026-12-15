# Claude to pwsh Command Runner (Windows 11)

Analog of `claude-kitty-runner` for Windows. It adds a **Run in pwsh** button to eligible PowerShell code blocks
(`powershell`, `pwsh`, `ps1`) in claude.ai. One click submits the code once to a dedicated PowerShell 7 window; when it
finishes, the output and exit code are appended to the current Claude draft. It never clicks Send.

Unlike the Kitty version there is no terminal remote control and no separate service: the dedicated pwsh window **is**
the runner. `claude-runner-on` turns it into a loopback HTTP server plus a command loop. Nothing listens unless that
window is running it.

## Safety and execution model

- Binds only to `127.0.0.1` and requires a random bearer token (constant-time comparison). The Host header must be
  `127.0.0.1` or `localhost` (DNS-rebinding guard).
- The token and `config.json` live in `%APPDATA%\claude-pwsh-runner`, restricted to your user with `icacls`.
- Only `POST /api/run` executes code. One job at a time; a second submission gets `409 runner_busy`.
- A command is queued once and executed once. There is no retry anywhere; a lost connection never re-sends it.
- Commands run in the Runner window's own session, so `cd`, environment variables, `$global:` variables and loaded
  modules persist. Plain `$x = 1` and `function f {}` are scoped to the single command (they do not persist); use
  `$global:x` / `function global:f` when a later command needs them.
- Output of every stream is merged (`*>&1`) and formatted like the console, capped by `max_output_bytes`.
  The window echoes `PS> <command>` and the output live.
- Exit code: `0` when the last statement succeeded, otherwise the last native exit code (or `1`);
  after `exit N` it is `N`. `exit` does not close the window.
- Stop a stuck command from the browser (Violentmonkey menu **Stop running pwsh job**) or with Ctrl+C in the window.
  Ctrl+C also stops the runner; start it again with `claude-runner-on`.
- If the runner stops answering for ~20 s the button reports "Runner unreachable" and the command is **not** re-sent.
- State is in memory only. Command text is dropped once the job starts; results are deleted on acknowledgement
  (last 128 ack IDs kept) or after `result_ttl_seconds`.
- Commands that wait for input (`Read-Host`, `pause`) block the window until you answer there or stop the job.
- Native tools that print in a legacy OEM code page may show wrong characters; the runner sets the console output
  encoding to UTF-8 while it runs.

## 1. Install

PowerShell 7 (`pwsh`) is required. From this directory:

    ./install.ps1

It copies `runner.ps1` to `%LOCALAPPDATA%\claude-pwsh-runner`, creates `config.json` and the token if absent, and
prints the profile line. It does not edit your profile or start anything. If the script was downloaded as a zip,
the installer runs `Unblock-File` for you (needed under the default `RemoteSigned` policy).

Add the printed line to `$PROFILE`:

    . "$env:LOCALAPPDATA\claude-pwsh-runner\runner.ps1"

`config.json` (all optional):

    { "port": 8766, "max_command_bytes": 65536, "max_output_bytes": 1000000, "result_ttl_seconds": 900, "output_width": 200 }

## 2. Run

In the window that should execute Claude's commands:

    claude-runner-on

In any other window, print the token once:

    claude-runner-token

## 3. Configure Violentmonkey

Install `claude-pwsh-runner.user.js`. In the Violentmonkey menu choose **Configure pwsh runner token**, paste the token and
keep `http://127.0.0.1:8766` unless you changed `port`.

## 4. API

Every endpoint requires `Authorization: Bearer TOKEN`:

- `GET /api/health` - version, active job.
- `POST /api/run` - `{"command":"..."}`; returns a job ID.
- `GET /api/jobs/JOB_ID` - `dispatching`, `running`, `completed`, `released`, `aborted` and the result.
- `POST /api/jobs/JOB_ID/ack` - frees the stored result after the browser inserted it.
- `POST /api/release` - stops the running command (or cancels a queued one).

## 5. Harmless end-to-end check

Run these one at a time from Claude and check the draft: `"hello"`, `Get-Location`, `cmd /c exit 7`,
`$global:probe = 42` then `"probe=$probe"`, `"Привет мир"`, `Start-Sleep 3`, and a block that prints more than
`max_output_bytes`. Confirm Send was never clicked.

The automated test (`test/claude-pwsh-runner.test.mjs`) drives the real `runner.ps1` with `pwsh` on Linux and mocks the
Claude DOM. It cannot verify `icacls`, a real Windows console, Windows Terminal or the live composer; run the checks
above once on the Windows 11 machine.

## Troubleshooting

- *Cannot connect*: `claude-runner-on` is not running, or the port differs from the URL in Violentmonkey.
- *Port in use*: change `port` in `config.json` (restart the runner and update the URL).
- *Runner busy*: a job is running; wait, or use **Stop running pwsh job**.
- *Script cannot be loaded (execution policy)*: `Unblock-File "$env:LOCALAPPDATA\claude-pwsh-runner\runner.ps1"`.
