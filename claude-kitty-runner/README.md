# Kitty Command Runner for Claude and ChatGPT

The same [userscript](../claude-kitty-runner.user.js) works on claude.ai and chatgpt.com. Both sites share one bridge token and one Runner. Review commands before running them and check the output for sensitive data before sending it.

This feature adds a Run in Kitty button to eligible shell code blocks in Claude. One click types the code, unchanged, into the Kitty window where you ran claude-runner-on. When the command ends, its output and exit status are appended to the current Claude draft. It never clicks Send.

## Safety and execution model

- The local HTTP service binds only to 127.0.0.1 and requires a random bearer token.
- The bridge talks to Kitty only through the configured Unix socket; the browser never receives the Kitty socket or unrestricted Kitty RPC access.
- Every run needs an activated Runner (claude-runner-on). The bridge validates the activated window ID with kitten @ ls before dispatch and talks only to that window's Kitty socket. There is no active-window fallback and no broadcast.
- Only one job runs at a time.
- tools/kitty_run.py, installed next to bridge.py, types each command into the activated window. No window, tab or split is created. It reaches kitty_run.py on stdin, not through the process list. A one-line command is typed exactly as given; a command with several lines is one bracketed paste between a { line and a } line, so bash runs it as one command and Kitty captures the output of all of it.
- You share the shell with Claude. A cd, export or set in a command stays in your shell, and your cd changes where Claude's next command runs. An exit closes the window. A half-typed line is cleared before the command is typed (Ctrl+Y brings it back). Do not leave an unfinished multi-line command (a > prompt) in that window: the typed command would become part of it.
- Nothing is typed unless the activated bash is at its prompt and in the foreground: a running program, an editor, ssh or a nested shell gives shell_busy.
- Setup in the shell is automatic: on the first command, the line " . ~/.claude_commands.log.hook" is typed into it. The hook reports each exit status to Kitty (OSC 1337 user variable), and kitty_run.py, attached to the window as a watcher with kitten @ kitten, stores the output at that moment. There is no completion marker and nothing is encoded. If the hook disappears (for example after re-sourcing ~/.bashrc), it is typed again on the next command.
- Bash only.
- Every command is logged, one line each, to ~/.claude_commands.log (time, exit status, directory, command). The output is not kept on disk, except the last one in ~/.claude_commands.log.out.
- kitty_run.py reports its own failures on stderr; the bridge ends the job as aborted (nothing was sent) or lost (it may have run; it is never re-run).
- A bridge restart marks the job in flight as lost. It is never sent again.
- The bridge validates every existing pending file strictly. Missing or invalid fields, invalid JSON, and unreadable files prevent startup; they never permit a new command.
- After acknowledgement, the completed job and its output are deleted from memory. The bridge keeps only the last 128 acknowledged job IDs so an immediate repeated ACK remains idempotent without retaining command output.
- stdout and stderr are combined in terminal output. They are not represented as separate streams.
- A command must be valid bash syntax and must not end in a backslash or contain a history expansion such as !x; kitty_run.py refuses it before typing anything.
- Output is limited by max_output_bytes. Kitty scrollback must also retain the command output long enough for it to be read.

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

    remote_control_password "replace-with-a-long-random-password" ls kitten send-text get-text set-user-vars

Store that same password in a private file and set kitty_password_file in bridge config. Do not commit the password or put it in chat. Do not change an existing password policy without reviewing it first. Unix socket filesystem permissions should also restrict access to the same user.

Official documentation:
- https://sw.kovidgoyal.net/kitty/remote-control/
- https://sw.kovidgoyal.net/kitty/shell-integration/
- https://sw.kovidgoyal.net/kitty/rc_protocol/

## 2. Choose the window

In the terminal that should run Claude's commands (bash), run claude-runner-on (after installing, see below). To move to another terminal, run it there. It stays activated until that shell exits; run it again after restarting Kitty.

Kitty shell integration is required. It is enabled by default unless disabled in configuration: check that shell_integration is not disabled or no-prompt-mark.

## 3. Install the service

From the repository's claude-kitty-runner directory (it needs the whole checkout, because it also installs tools/kitty_run.py):

    ./install.sh

The installer copies bridge.py, kitty_run.py and the instructions to ~/.local/lib/claude-kitty-runner, creates private config and token files if absent, and installs a systemd --user unit. It does not edit Kitty configuration and does not start the service before the target window has been configured.

### Updating an installed runner

One command, from any terminal or through the Runner:

    bash ~/projects/monkey/claude-kitty-runner/update.sh

It pulls (main, once main contains update.sh; before that the current branch), backs up the installed files to ~/claude-kitty-runner-backup/previous, runs install.sh, restarts the service and closes the claude window that earlier versions opened. When run through the Runner it restarts after the job ends and writes the result to ~/.claude_kitty_update.log. `update.sh --rollback` restores the backup; `update.sh BRANCH` tries another branch.

Edit ~/.config/claude-kitty-runner/config.json (or the XDG config path printed by the installer):

    {
      "host": "127.0.0.1",
      "port": 8765,
      "kitty_password_file": "",
      "kitten_binary": "/usr/bin/kitten",
      "timeout_seconds": 300,
      "max_command_bytes": 65536,
      "max_output_bytes": 1000000
    }

Set the actual kitten executable path. Set kitty_password_file only when a restricted Kitty password is configured; it must allow ls, kitten, send-text, get-text and set-user-vars. Keep the token and config private. kitty_run_path is normally empty (the kitty_run.py next to bridge.py is used).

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
- GET /api/jobs/JOB_ID — returns the state (dispatching, running, completed, aborted, lost or released) and result.
- POST /api/jobs/JOB_ID/ack — drops the result after the browser confirms successful draft insertion.
- POST /api/release — stops waiting for the job in flight; the command keeps running in the terminal.

The pending file stores only a random job ID, marker, window ID and creation timestamp. The bridge rejects malformed or incomplete pending state and stops accepting commands until an operator inspects the Runner shell and explicitly clears the record. It never interprets a malformed existing file as an empty queue.

Completed output is held in memory until the browser acknowledges insertion. On acknowledgement, that job and its output are removed from memory; only a bounded history of the last 128 ACK IDs is retained for retry idempotency.

To clear a pending record that blocks startup, first verify that the terminal is idle. Then run:

    ~/.local/lib/claude-kitty-runner/bridge.py --clear-pending

The tool requires typing YES before it removes the marker. Clearing pending state while a command is still running could allow a later command to enter the same shell.

## 6. Harmless end-to-end verification

After installing, activating the window and setting the token, use Claude to run these commands one at a time:

    echo hello

    printf 'first line\nsecond line\n'

    sh -c 'exit 7'

    true

    printf 'Привет мир\n'

Also test multiline input containing quotes and backslashes, sleep 2, and output larger than max_output_bytes. Confirm that the exact command runs in the activated window, the exit code and Unicode output are correct, and the result is appended after an existing Claude draft. Verify that Claude's Send button was not activated.

Repository tests mock Kitty and the Claude and ChatGPT pages. They cannot verify the socket, current Kitty window, local shell integration or live composers. A real end-to-end acceptance test must be run on the desktop where Kitty and Firefox are running.

## Troubleshooting

- Missing socket or window: run claude-runner-on again in the terminal to use.
- Job ends as "aborted" with shell_busy: a program, a nested shell or a command is running in the activated terminal. End it and run again. Nothing was sent.
- "lost kitty's prompt marks": after exec bash, or a ~/.bashrc that replaces PROMPT_COMMAND when sourced again, Kitty no longer knows where the prompt is. Open a new terminal and run claude-runner-on there.
- Output missing or clipped: increase Kitty scrollback and/or max_output_bytes, then test with harmless output.
- Service logs: use journalctl --user -u claude-kitty-bridge.service. The bridge suppresses request/body logs and never persists command output (the commands themselves are in ~/.claude_commands.log, see above).
- Job ends as "lost" with no_result or execution_timeout: the command may have run. Look at the terminal; it is never re-run. After a timeout its output is written to ~/.claude_commands.log.out when it ends.
- A multi-line command ran line by line instead of as one unit: the shell has bracketed paste switched off (set enable-bracketed-paste on in ~/.inputrc). One-line commands are not affected.
