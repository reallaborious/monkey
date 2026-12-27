# Kitty Command Runner for Claude and ChatGPT

The same [userscript](../claude-kitty-runner.user.js) works on claude.ai and chatgpt.com. Both sites share one bridge token and one Runner. Review commands before running them and check the output for sensitive data before sending it.

This feature adds a Run in Kitty button to eligible shell code blocks in Claude. One click submits the code once to a dedicated interactive Kitty shell. When the matching completion marker is found, the bridge appends command output and the exit status to the current Claude draft. It never clicks Send.

## Safety and execution model

- The local HTTP service binds only to 127.0.0.1 and requires a random bearer token.
- The bridge talks to Kitty only through the configured Unix socket; the browser never receives the Kitty socket or unrestricted Kitty RPC access.
- Every run needs an activated Runner (claude-runner-on). The bridge validates the activated window ID with kitten @ ls before dispatch and talks only to that window's Kitty socket. There is no active-window fallback and no broadcast.
- Only one job can reserve the configured shell at a time.
- Default runner ("runner": "kitty_run"): tools/kitty_run.py, installed next to bridge.py, types each command unchanged into one dedicated bash window titled claude, which it opens on first use side by side with the activated window, with a vertical divider ("kitty_run_launch": "vsplit", the default). Kitty takes a split direction only in its splits layout, so the activated window's tab is switched to that layout, which can rearrange other windows already in that tab; the split is made next to that tab's active window. Splits must be in enabled_layouts (it is by default). "tab" gives the claude window its own tab, "os-window" its own OS window, and "window" adds it to the active tab as that tab's layout places it. Focus stays where it was. That window's screen and history therefore show the real commands and nothing else. The command text reaches kitty_run.py on stdin, not through the process list. A command with several lines is typed as one bracketed paste between a { line and a } line, so bash runs it as one command in that shell and Kitty captures the output of all of it (without the braces Kitty would keep only the last line's output); one-line commands are typed exactly as given.
- The window's shell reports each exit status to Kitty (OSC 1337 user variable) and a Kitty window watcher stores the output when that status arrives. The bridge takes the output and the exit status from the finished kitty_run.py. There is no completion marker and no polling delay.
- The claude window keeps its shell state: a cd or an exported variable in one command is still there in the next.
- Every command is also logged, one line each, to ~/.claude_commands.log (time, exit status, directory, command). Unlike the legacy runner, the command text is therefore kept on disk; the output is not (only the last output, in ~/.claude_commands.log.out).
- Legacy runner ("runner": "legacy"): the previous behaviour. Commands are base64-encoded into a wrapper that is typed into the activated window itself and evaluated there; a random per-job marker carries the exit status and the bridge polls Kitty's last_cmd_output for it. Choose it in config.json to roll back without reinstalling, then restart the service.
- kitty_run.py reports its own failures on stderr; the bridge ends the job as aborted (nothing was sent, or the claude window is busy) or lost (it may have run; it is never re-run).
- Kitty send-text does not report whether a matched window actually accepted text. The bridge therefore treats a missing completion marker as uncertain and never retries the command.
- A bridge restart recovers the pending marker and watches the same Kitty window. It never sends the command again. The completed result is retained until the browser acknowledges successful insertion.
- The bridge validates every existing pending file strictly. Missing or invalid fields, invalid JSON, and unreadable files prevent startup; they never unlock the shell or permit a new command.
- After acknowledgement, the completed job and its output are deleted from memory. The bridge keeps only the last 128 acknowledged job IDs so an immediate repeated ACK remains idempotent without retaining command output.
- stdout and stderr are combined in terminal output. They are not represented as separate streams.
- A command that waits for input or never ends keeps the claude window busy; the bridge then refuses the next command as shell_busy until it ends. With the legacy runner, commands that invoke exit or exec, crash the shell, or alter shell options in ways that stop the wrapper may leave an uncertain job. Do not retry until the Runner shell has been inspected.
- The claude window runs bash (loading ~/.bashrc). A code block labelled sh is executed by that bash and should use POSIX-compatible syntax. The legacy runner supports interactive Bash and Zsh in the activated window.
- A command must be valid bash syntax and must not end in a backslash or contain a history expansion such as !x; kitty_run.py refuses it before typing anything.
- Output is limited by max_output_bytes. Kitty scrollback must also retain the command output long enough for last_cmd_output to retrieve it.

## 1. Inspect the existing Kitty configuration first

Do not overwrite kitty.conf or replace remote-control settings. On the computer running Kitty:

1. Inspect the existing settings for allow_remote_control, listen_on and shell_integration in the effective Kitty configuration.
2. In a shell launched by Kitty, check whether KITTY_LISTEN_ON is set.
3. If it is set, test the existing endpoint. If not, read the existing listen_on setting in kitty.conf and test its exact path:

    kitten @ --to unix:/existing/socket/path ls

Kitty remote control already works in this setup. Keep the current allow_remote_control setting unchanged.

If an existing externally accessible Unix socket works, reuse it. If remote control is enabled but no external Unix socket is configured, add only a listen_on line to the existing kitty.conf. For example:

    listen_on unix:/run/user/1000/claude-kitty-runner.sock

Replace 1000 with the output of id -u. Do not add this line if a suitable socket already exists. Kitty does not apply listen_on changes via a normal configuration reload; restart Kitty after adding it. Do not disable or replace existing remote-control settings.

Kitty supports restricted remote-control passwords. When using one, define a dedicated password limited to the required actions in kitty.conf:

    remote_control_password "replace-with-a-long-random-password" ls send-text get-text

Store that same password in a private file and set kitty_password_file in bridge config. Do not commit the password or put it in chat. Do not change an existing password policy without reviewing it first. Unix socket filesystem permissions should also restrict access to the same user.

Official documentation:
- https://sw.kovidgoyal.net/kitty/remote-control/
- https://sw.kovidgoyal.net/kitty/shell-integration/
- https://sw.kovidgoyal.net/kitty/rc_protocol/

## 2. Identify a dedicated persistent shell window

Choose one Kitty window running an interactive Bash or Zsh shell. Give it a visible title such as Claude Runner. Use the existing socket to inspect windows:

    kitten @ --to unix:/existing/socket/path ls

Find the target window's numeric id and keep it stable while the service is running. The bridge rejects a missing or ambiguous ID and never chooses the active window instead. Re-check the ID after restarting Kitty because IDs can change between Kitty instances.

With the default kitty_run runner the activated window only selects the Kitty instance (its socket) and the directory where the claude window starts; the commands run in the claude window. The legacy runner runs them in the activated window.

Kitty shell integration is required for last_cmd_output. It is normally enabled by default for supported shells unless disabled in configuration. Check shell_integration and make sure no-prompt-mark or disabled is not configured. Enable only the missing feature if required. Remote control working does not by itself prove shell integration works.

## 3. Install the service

From the repository's claude-kitty-runner directory (it needs the whole checkout, because it also installs tools/kitty_run.py):

    ./install.sh

The installer copies bridge.py, kitty_run.py and the instructions to ~/.local/lib/claude-kitty-runner, creates private config and token files if absent, and installs a systemd --user unit. It does not edit Kitty configuration and does not start the service before the target window has been configured.

### Updating an installed runner

One command, from any terminal or through the Runner:

    bash ~/projects/monkey/claude-kitty-runner/update.sh

It pulls (main, once main contains update.sh; before that the current branch), backs up the installed files to ~/claude-kitty-runner-backup/previous, runs install.sh, restarts the service and closes the old claude window. When run through the Runner it restarts after the job ends and writes the result to ~/.claude_kitty_update.log. `update.sh --rollback` restores the backup; `update.sh BRANCH` tries another branch.

Edit ~/.config/claude-kitty-runner/config.json (or the XDG config path printed by the installer):

    {
      "host": "127.0.0.1",
      "port": 8765,
      "kitty_socket": "/path/to/the/existing-kitty.sock",
      "kitty_password_file": "",
      "kitten_binary": "/usr/bin/kitten",
      "window_id": 123,
      "timeout_seconds": 300,
      "poll_interval_seconds": 0.25,
      "max_command_bytes": 65536,
      "max_output_bytes": 1000000,
      "window_shells": ["bash", "zsh"],
      "runner": "kitty_run",
      "kitty_run_launch": "vsplit"
    }

Use the actual socket, numeric Kitty window ID and kitten executable path. Set kitty_password_file only when a restricted Kitty password is configured; with the kitty_run runner that password must also allow launch and goto-layout (ls, goto-layout, launch, send-text and get-text). Keep the token and config private. The claude window is looked up by its marker in every tab, so changing kitty_run_launch affects only a window that has to be created: close the existing claude window to make the next command create it again. kitty_run_path is normally empty (the kitty_run.py next to bridge.py is used).

Run the diagnostic:

    ~/.local/lib/claude-kitty-runner/bridge.py --doctor

Then enable and start the user service:

    systemctl --user daemon-reload
    systemctl --user enable --now claude-kitty-bridge.service
    systemctl --user status claude-kitty-bridge.service

The random token is stored in ~/.config/claude-kitty-runner/token with permissions 0600. Display it locally:

    ~/.local/lib/claude-kitty-runner/bridge.py --show-token

Never paste that token into chat or repository files.

## 4. Configure Violentmonkey

Install claude-kitty-runner.user.js from this repository. In Violentmonkey's script menu, choose Configure Kitty bridge token. Paste the local token and leave the bridge URL as http://127.0.0.1:8765 unless the port was changed.

If you already use the Claude script, update it in place and allow access to `https://chatgpt.com/*`. Keep a single copy enabled. The filename and configuration keys still use `claude`. No bridge update is required.

### Using ChatGPT

Wait for the reply to finish, then click **Run in Kitty** under a shell or unlabelled code block in an assistant reply. The script appends the command, output and exit status to the draft in the same chat. You send the draft manually. If you change chats before the command finishes, the script skips insertion.

To check the setup, ask ChatGPT for a Bash block containing `echo hello`. Leave some text in the composer, click **Run in Kitty** once and verify that your text remains above the result and no message is sent. The script skips CodeMirror blocks with gaps or folded lines to avoid running incomplete commands.

## 5. API

Every endpoint requires Authorization: Bearer TOKEN:

- GET /api/health — bridge version, target ID and active job.
- POST /api/run — JSON body {"command":"..."}; returns a job ID.
- GET /api/jobs/JOB_ID — returns dispatching, running, uncertain or completed state and result.
- POST /api/jobs/JOB_ID/ack — releases the shell only after the browser confirms successful draft insertion.

The pending file stores only a random job ID, marker, window ID and creation timestamp. The bridge rejects malformed or incomplete pending state and stops accepting commands until an operator inspects the Runner shell and explicitly clears the record. It never interprets a malformed existing file as an empty queue.

The bridge does not persist command text or output. Completed output remains in memory and can be recovered from Kitty's last_cmd_output after a bridge restart while the output remains in scrollback, until the browser acknowledges insertion. On acknowledgement, that job and its output are removed from memory; only a bounded history of the last 128 ACK IDs is retained for retry idempotency.

To clear a stale uncertain job, first inspect the Kitty Runner shell and verify it is idle. Then run:

    ~/.local/lib/claude-kitty-runner/bridge.py --clear-pending

The tool requires typing YES before it removes the marker. Clearing pending state while a command is still running could allow a later command to enter the same shell.

## 6. Harmless end-to-end verification

After setting the existing socket, target window ID, shell integration, service and token, use Claude to run these commands one at a time:

    echo hello

    printf 'first line\nsecond line\n'

    sh -c 'exit 7'

    true

    printf 'Привет мир\n'

Also test multiline input containing quotes and backslashes, sleep 2, and output larger than max_output_bytes. Confirm that the exact command runs in the dedicated window, the matching marker is observed, the exit code and Unicode output are correct, and the result is appended after an existing Claude draft. Verify that Claude's Send button was not activated.

Repository tests mock Kitty and the Claude and ChatGPT pages. They cannot verify the socket, current Kitty window, local shell integration or live composers. A real end-to-end acceptance test must be run on the desktop where Kitty and Firefox are running.

## Troubleshooting

- Missing socket: verify the configured socket path and kitten @ --to unix:... ls. The bridge will not fall back to another Kitty window.
- Missing window: run ls again and update window_id. A Kitty restart may change IDs.
- Uncertain job: inspect the target shell; do not click Run again. The bridge deliberately does not retry.
- No completion marker: verify the target runs Bash/Zsh with Kitty shell integration and prompt marking enabled. A working remote-control socket alone is insufficient.
- Output missing or clipped: increase Kitty scrollback and/or max_output_bytes, then test with harmless output.
- Service logs: use journalctl --user -u claude-kitty-bridge.service. The bridge suppresses request/body logs and never persists command output (the commands themselves are in ~/.claude_commands.log, see above).
- Job ends as "aborted" with shell_busy: the claude window is still running something or waiting for input. Look at the window titled claude, end the program, then run again. Nothing was sent.
- Job ends as "lost" with no_result or execution_timeout: the command may have run. Look at the claude window; it is never re-run. After a timeout its output is written to ~/.claude_commands.log.out when it ends.
- A multi-line command ran line by line instead of as one unit: the claude window's bash has bracketed paste switched off (set enable-bracketed-paste on in ~/.inputrc). One-line commands are not affected.
- kitty_run.py was updated but Kitty still behaves as before: Kitty keeps the version of the watcher it first loaded; restart Kitty.
