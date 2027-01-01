# PowerShell Runner for Claude and ChatGPT (Windows 11)

[The userscript](../claude-pwsh-runner.user.js) adds **Run in pwsh** to blocks labelled `powershell`, `pwsh` or `ps1` on claude.ai and chatgpt.com. A click runs the code as your Windows account. Review the entire block first. The script appends output and exit status to your existing draft without sending it. If the chat URL changes or the composer disappears before completion, it skips insertion.

Use one PowerShell 7 runner in either mode. The optional per-user service runs through Windows Task Scheduler at sign-in. The foreground mode runs in a window you choose. Both use the same authenticated listener, configuration and token. Neither requires Kitty or a machine-wide service.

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
- Use **Stop running pwsh job** in Violentmonkey to cancel a job. In foreground mode Ctrl+C stops the entire runner.
- If the runner stops answering for ~20 s the button reports "Runner unreachable" and the command is **not** re-sent.
- State is in memory only. Command text is dropped once the job starts; results are deleted on acknowledgement
  (last 128 ack IDs kept) or after `result_ttl_seconds`.
- The sign-in task uses `-NoProfile -NonInteractive` and starts in your home directory. Use foreground mode if a command needs console input or your profile. Avoid running the listener as an administrator.
- Native tools that print in a legacy OEM code page may show wrong characters; the runner sets the console output
  encoding to UTF-8 while it runs.

## 1. Install

Run one installer command from this directory in a non-elevated PowerShell 7 window under the account that will use the runner.

- For the sign-in service, run `./install.ps1 -Service`. This registers the task. Start it manually once or sign out and back in.
- For foreground mode, run `./install.ps1`. Dot-source the installed runner when needed or add that line to your PowerShell profile.

Both modes install under `%LOCALAPPDATA%\claude-pwsh-runner` and preserve existing configuration and tokens. The installer unblocks the installed scripts. Review them first. Neither mode changes your profile.

`config.json` (all optional):

    { "port": 8766, "max_command_bytes": 65536, "max_output_bytes": 1000000, "result_ttl_seconds": 900, "output_width": 200 }

## 2. Start, stop and remove

In PowerShell, set the paths for this session.

    $dir = Join-Path $env:LOCALAPPDATA 'claude-pwsh-runner'
    $service = Join-Path $dir 'service.ps1'
    . (Join-Path $dir 'runner.ps1')

For the sign-in service, run `& $service Start` and then `& $service Status`. Check for a running task. The task uses a limited interactive token for the registered user, refuses an elevated or different identity, and stores no password. A PowerShell window may appear. Sign-out ends the session. If policy prevents registration, use foreground mode.

Run `& $service Stop` to stop it until restarted or until the next sign-in. Run `& $service Remove` to stop and unregister it. Finish active commands before stopping. In-memory results are lost when the runner stops.

For foreground mode, run `claude-runner-on` in the window that should execute the commands. Stop it with Ctrl+C. Only one listener can own the configured port.

To update, remove the task if registered or stop the foreground runner, then run the appropriate installer again. For complete removal, stop the runner and unregister the task first. Remove any profile line you added, delete the installed folder and, if you want to discard your token and settings, delete `%APPDATA%\claude-pwsh-runner`. Remove the script from Violentmonkey.

## 3. Configure Violentmonkey

Print the token locally with `claude-runner-token` after dot-sourcing the installed runner. In foreground mode use a second terminal. Never paste it in a chat.

Install or update `claude-pwsh-runner.user.js` in place and allow both sites. Choose **Configure pwsh runner token** in Violentmonkey, paste the token and keep `http://127.0.0.1:8766` unless you changed the port. Each runner has its own token. Review terminal output before sending the draft.

## 4. API

Every endpoint requires `Authorization: Bearer TOKEN`:

- `GET /api/health` - version, active job.
- `POST /api/run` - `{"command":"..."}`; returns a job ID.
- `GET /api/jobs/JOB_ID` - `dispatching`, `running`, `completed`, `released`, `aborted` and the result.
- `POST /api/jobs/JOB_ID/ack` - frees the stored result after the browser inserted it.
- `POST /api/release` - stops the running command (or cancels a queued one).

## 5. Harmless end-to-end check

Run these one at a time from Claude and ChatGPT and check an existing draft: `"hello"`, `Get-Location`, `cmd /c exit 7`,
`$global:probe = 42` then `"probe=$probe"`, `"Привет мир"`, `Start-Sleep 3`, and a block that prints more than
`max_output_bytes`. Confirm Send was never clicked.

Run `node --test test/claude-pwsh-runner.test.mjs` from the repository root after installing npm dependencies. The test uses jsdom and starts a temporary listener with PowerShell 7 when available. On Windows it also checks installation and task construction without registering a task. Real sign-in, terminal interaction and live chat pages require a desktop check.

## Troubleshooting

- *Cannot connect*: the task or foreground runner is stopped, or the port differs from the URL in Violentmonkey.
- *Port in use*: change `port` in `config.json` (restart the runner and update the URL).
- *Runner busy*: a job is running; wait, or use **Stop running pwsh job**.
- *Script cannot be loaded (execution policy)*: `Unblock-File "$env:LOCALAPPDATA\claude-pwsh-runner\runner.ps1"`.
