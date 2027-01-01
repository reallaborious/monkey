#!/usr/bin/env python3
# kitty_run: type one command verbatim into an existing kitty window, print its output, return its exit status.
# version: 0.3.3
# usage:  kitty_run.py --window ID [--shell-pid PID] [--to ADDRESS] [-t SECONDS] [--stdin] ['COMMAND']
# kitty:  needs a running kitty with remote control on a socket, for example
#         kitty --listen-on unix:/run/user/1000/kitty.sock -o allow_remote_control=socket-only
#         (kitty.conf can stay as it is; shell integration must be on, which is the default)
#         written against kitty 0.32.2, which does not tell watchers the exit status; the shell reports it instead
# window: --window (or $KITTY_RUN_WINDOW) names the window; no window, tab or split is ever created. Its bash (--shell-pid,
#         default the window's own process) must be at its prompt and in the foreground, so nothing is typed into an editor,
#         an ssh session or a nested shell. The shell is shared with you: cd and variables set by a command stay, and a
#         half-typed line is cleared first (Ctrl+Y brings it back).
# setup:  automatic. This file is attached to the window as a watcher (`kitten @ kitten`), and on the first run in a shell
#         the line " . LOG.hook" is typed into it: a PROMPT_COMMAND hook that reports each exit status to kitty.
# socket: --to ADDRESS, else $KITTY_RUN_TO, else $KITTY_LISTEN_ON. Never guessed: with none of them the run is refused.
# kitten: looked up on PATH and in the usual install directories; else set KITTY_RUN_KITTEN=/full/path/to/kitten
#         a restricted remote-control password: KITTY_RUN_PASSWORD_FILE=/path (it must allow ls, kitten, send-text,
#         get-text, set-user-vars)
# lines:  a command with newlines or tabs is typed as one bracketed paste, so nothing is completed or run line by line.
#         With newlines it goes between a "{" line and a "}" line: bash then sees one command, runs it in this shell
#         and kitty marks one output for all of it; without the braces kitty would keep only the output of the last line.
#         A one-line command is typed key by key, exactly as given.
# daemon: works without a tty and with a minimal environment (systemd --user): set KITTY_RUN_TO, and KITTY_RUN_KITTEN if
#         kitten is not on the service's PATH
# log:    ~/.claude_commands.log (override: KITTY_RUN_LOG), tab separated: time, exit status, directory, command
#         (a command with newlines or tabs is written as one JSON string, so a record stays on one line)
#         next to it: LOG.lock (one run per window at a time; different windows run in parallel), LOG.hook (the shell hook),
#         LOG.out.WINDOW (that window's output; removed once printed, kept after a timeout)
# exit:   the command's status; 2 setup or usage error; 3 window busy or another run holds the lock; 4 kitty gave
#         no result although the prompt is back (the command may have run); 124 timeout
import os
import sys

OUT = "claude_out"  # user var: file that receives the output of the last command
DONE = "claude_done"  # user var: "<commands finished> <last exit status>"
RC = "claude_rc"  # user var: exit status, set by the shell right before each prompt
HOOK = "claude_hook"  # user var: PID of the shell that has loaded the hook
LOG = os.path.abspath(os.environ.get("KITTY_RUN_LOG") or os.path.expanduser("~/.claude_commands.log"))
CALL = 20  # seconds allowed for one kitten call
STALL = 8  # seconds at an idle prompt after which a missing result counts as lost
PREFIX = ["kitten", "@"]  # replaced by setup()

# Sourced once into the shell that runs the commands. The hook goes first in PROMPT_COMMAND so that $? is still the status of
# the command that just ended; it reports it through kitty's user variables (OSC 1337) and gives $? back unchanged.
HOOK_SCRIPT = r'''# written by kitty_run.py; sourced into the shell where commands run
__kitty_run_status() { local s=$?; printf '\033]1337;SetUserVar=claude_rc=%s\007' "$(printf %s "$s" | command base64)"; return "$s"; }
case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in
    *__kitty_run_status*) ;;
    "declare -a"*) PROMPT_COMMAND=(__kitty_run_status "${PROMPT_COMMAND[@]}") ;;
    *) PROMPT_COMMAND="__kitty_run_status${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
printf '\033]1337;SetUserVar=claude_hook=%s\007' "$(printf %s "$$" | command base64)"
'''

def private(path, flags):
    return os.open(path, flags, 0o600)

def handle_result(args, data, target_window_id, boss):
    """Run inside kitty by `kitten @ kitten THIS_FILE OUTPUT_FILE`: make on_set_user_var a watcher of that window."""
    window = boss.window_id_map.get(target_window_id)
    if window is None:
        return "no such window"
    watchers = window.watchers.copy()  # replaces those attached by an earlier run, so updates apply without a kitty restart
    for name, mine in (("on_set_user_var", on_set_user_var), ("on_cmd_startstop", on_cmd_startstop)):
        setattr(watchers, name, [w for w in getattr(watchers, name) if not getattr(w, "kitty_run", False)] + [mine])
    window.watchers = watchers
    window.set_user_var(OUT, args[1])
    return "attached"

handle_result.no_ui = True  # no overlay window: kitty calls handle_result directly

def on_set_user_var(boss, window, data):  # called by kitty, not by this script
    if data["key"] != RC or data["value"] is None:
        return
    window.claude_reported = True  # the hook is alive, whether or not a run is waiting for the output
    if OUT not in window.user_vars:
        return
    # The status arrives before the prompt is drawn, so the output of the command still ends at the cursor. Read it now:
    # after the prompt is drawn, the next prompt overwrites kitty's start-of-output mark when the output is empty or has no
    # final newline, and "last command output" would then return an older command's output.
    try:
        with open(window.user_vars[OUT], "w", encoding="utf-8", opener=private) as file:
            file.write(window.cmd_output())
        status = data["value"]
    except Exception as error:  # kitty would only print this on its own stderr
        status = f"watcher failed: {error!r}"
    count = int(window.user_vars.get(DONE, "0").split()[0]) + 1
    window.set_user_var(DONE, f"{count} {status}")

def on_cmd_startstop(boss, window, data):  # called by kitty
    if data["is_start"]:
        return
    if not getattr(window, "claude_reported", True) and HOOK in window.user_vars:
        window.set_user_var(HOOK, None)  # a command ended without a report: the hook is gone, load it on the next run
    window.claude_reported = False

on_set_user_var.kitty_run = on_cmd_startstop.kitty_run = True

def fail(message, code=2):
    sys.stdout.flush()
    sys.stderr.flush()
    sys.stderr.buffer.write(f"kitty_run: {message}\n".encode("utf-8", "replace"))
    sys.stderr.buffer.flush()
    sys.exit(code)

def emit(data):
    sys.stdout.flush()
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()

def sockets():
    """Sockets that look like kitty's and belong to this user. Only listed as hints, never used."""
    import glob, stat
    uid = os.getuid()
    found = []
    for pattern in (os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{uid}", "kitty*"), "/tmp/kitty*"):
        for path in sorted(glob.glob(pattern)):
            try:
                info = os.stat(path)
            except OSError:
                continue
            if stat.S_ISSOCK(info.st_mode) and info.st_uid == uid:
                found.append("unix:" + path)
    return found

def find_kitten():
    import shutil
    explicit = os.environ.get("KITTY_RUN_KITTEN")
    if explicit:
        if not (os.path.isfile(explicit) and os.access(explicit, os.X_OK)):
            fail(f"KITTY_RUN_KITTEN is not an executable file: {explicit}")
        return explicit
    found = shutil.which("kitten")
    if found:
        return found
    home = os.path.expanduser("~")
    for directory in (f"{home}/.local/kitty.app/bin", f"{home}/.local/bin", f"{home}/bin", "/usr/local/bin",
                      "/usr/bin", "/opt/kitty/bin", "/snap/bin"):
        path = os.path.join(directory, "kitten")
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    fail(f"kitten not found (PATH={os.environ.get('PATH', '')}); set KITTY_RUN_KITTEN=/full/path/to/kitten")

def find_bash():
    import shutil
    path = shutil.which("bash") or "/bin/bash"
    if not (os.path.isfile(path) and os.access(path, os.X_OK)):
        fail(f"bash not found (PATH={os.environ.get('PATH', '')})")
    return path

def setup(to):
    address = to or os.environ.get("KITTY_RUN_TO") or ""
    if not address and not os.environ.get("KITTY_LISTEN_ON"):
        hint = "".join(f"\n  candidate (not used): {path}" for path in sockets())
        fail("no kitty socket: pass --to ADDRESS or set KITTY_RUN_TO (example: unix:/run/user/1000/kitty.sock)" + hint)
    password = os.environ.get("KITTY_RUN_PASSWORD_FILE") or ""
    PREFIX[:] = [find_kitten(), "@"] + (["--to", address] if address else []) + (["--password-file", password] if password else [])

def window_key(address, window_id):
    """Names one window of one kitty: window IDs repeat between kitty processes."""
    import hashlib
    return f"{window_id}-{hashlib.sha256(address.encode('utf-8', 'surrogateescape')).hexdigest()[:8]}"

def take_lock(seconds, key):
    """One command per window at a time: lock the byte of LOG.lock that belongs to the window.
    Wait at most `seconds` for another run in the same window to finish."""
    import fcntl, hashlib, time
    offset = int.from_bytes(hashlib.sha256(key.encode()).digest()[:6], "big")
    path = LOG + ".lock"
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT, 0o600)
    except OSError as error:
        fail(f"cannot open {path}: {error}")
    end = time.monotonic() + seconds
    while True:
        try:
            fcntl.lockf(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, offset)
            return descriptor
        except (BlockingIOError, PermissionError):
            if time.monotonic() >= end:
                fail(f"another kitty_run is still running in this window (waited {seconds:g}s); nothing sent", 3)
            time.sleep(0.1)

def kitten(*args, data=None):
    import subprocess
    stdio = {"input": data} if data is not None else {"stdin": subprocess.DEVNULL}
    try:
        result = subprocess.run(PREFIX + list(args), capture_output=True, timeout=CALL, **stdio)
    except subprocess.TimeoutExpired:
        fail(f"kitten @ {args[0]} gave no answer in {CALL}s: kitty is not responding ({' '.join(PREFIX[2:]) or '$KITTY_LISTEN_ON'})")
    except OSError as error:
        fail(f"cannot run {PREFIX[0]}: {error}")
    if result.returncode:
        fail(result.stderr.decode(errors="replace").strip() or f"kitten @ {args[0]} failed")
    return result.stdout.decode(errors="replace")

def find_window(window_id):
    import json
    for os_window in json.loads(kitten("ls") or "[]"):
        for tab in os_window["tabs"]:
            for window in tab["windows"]:
                if window["id"] == window_id:
                    return window
    return None

def wait(window_id, ready, seconds):
    """Poll the window until ready(window) is true or time runs out. Return the last state."""
    import time
    end = time.monotonic() + seconds
    while True:
        window = find_window(window_id)
        if window is None:
            fail("the terminal closed")
        if ready(window) or time.monotonic() >= end:
            return window
        time.sleep(0.1)

def finished_count(window):
    return window["user_vars"].get(DONE, "0").split()[0]

def lost(window):
    variables = window["user_vars"]
    return (f"the prompt is back but kitty reported no result within {STALL}s; the command may have run "
            f"({RC}={variables.get(RC)!r}, {DONE}={variables.get(DONE)!r}). "
            "The shell hook is loaded again on the next run.")

def typed_form(command):
    """The text that goes into the window: the command itself; with several lines, between { and } lines."""
    return "{\n" + command + "\n}" if "\n" in command else command

def run(window, command, timeout):
    """Type command into the window. Return (exit status or None, problem, window state); problem is "", "timeout" or a message."""
    import json, time
    from datetime import datetime
    before, cwd = finished_count(window), window["cwd"]
    typed, multiline = os.fsencode(typed_form(command)), "\n" in command or "\t" in command
    if multiline:  # one bracketed paste: the shell edits it as one unit and Enter runs it once
        typed = b"\x1b[200~" + typed + b"\x1b[201~"
    # Ctrl+E Ctrl+U first: drop anything left on the input line
    kitten("send-text", f"--match=id:{window['id']}", "--stdin", data=b"\x05\x15" + typed + b"\r")
    end, idle, status, problem = time.monotonic() + timeout, None, None, ""
    while True:
        window = find_window(window["id"])
        if window is None:
            fail("the terminal closed; the command may have run", 4)
        now = time.monotonic()
        if window["at_prompt"] and finished_count(window) != before:
            text = window["user_vars"][DONE].partition(" ")[2]
            if text.isascii() and text.isdigit():
                status = int(text)
            else:
                problem = f"kitty reported no exit status: {text or 'empty'}"
            break
        idle = (idle or now) if window["at_prompt"] else None
        if now >= end:
            problem = "timeout"
            break
        if idle is not None and now - idle >= STALL:
            problem = lost(window)
            break
        time.sleep(0.1)
    stamp = datetime.now().astimezone().isoformat(timespec="seconds")
    outcome = status if status is not None else ("timeout" if problem == "timeout" else "lost")
    shown = json.dumps(command, ensure_ascii=False) if multiline else command
    with open(LOG, "ab", buffering=0, opener=private) as log:
        log.write(f"{stamp}\t{outcome}\t{cwd}\t{shown}\n".encode("utf-8", "surrogateescape"))
    return status, problem, window

def history_risk(command):
    """True if an interactive shell may read a '!' as history expansion (only single quotes and a backslash protect it)."""
    quote, i = None, 0
    while i < len(command):
        c = command[i]
        if quote == "'":
            quote = None if c == "'" else quote
        elif c == "\\":
            i += 1
        elif c in "'\"":
            quote = None if quote == c else (quote or c)
        elif c == "!":
            following = command[i + 1:i + 2]
            if following and following not in " =(" and not (quote == '"' and following == '"'):
                return True
        i += 1
    return False

def check_command(command):
    """Refuse anything that would leave the shell waiting for more input, or would not run as typed."""
    import subprocess
    if not any(line.strip() and not line.lstrip().startswith("#") for line in command.split("\n")):
        fail("empty command")
    if any((ord(c) < 32 and c not in "\n\t") or 127 <= ord(c) < 160 for c in command):
        fail("no control characters except newline and tab")
    if (len(command) - len(command.rstrip("\\"))) % 2:
        fail("command ends with a backslash")
    if history_risk(command):
        fail("'!' would trigger history expansion in the window; put that text in single quotes or write \\!")
    shell = find_bash()
    try:
        result = subprocess.run([shell, "-n", "-c", typed_form(command)], capture_output=True, stdin=subprocess.DEVNULL, timeout=CALL)
    except (OSError, subprocess.TimeoutExpired) as error:
        fail(f"syntax check could not run with {shell}: {error}")
    if result.returncode or result.stderr:
        fail(f"syntax check failed, not sent: {result.stderr.decode(errors='replace').strip()}")

def shell_of(window, shell_pid):
    """The entry of the shell in the window's foreground processes. Refuses unless that bash is waiting at its prompt."""
    front = [p for p in window.get("foreground_processes") or [] if p.get("pid") == shell_pid]
    if not front:
        fail("window busy (another program or a nested shell is in the foreground of that terminal); nothing sent", 3)
    if not window["at_prompt"]:
        fail("window busy (a command is running, or this shell lost kitty's prompt marks, e.g. after `exec bash`; then use a new terminal); "
             "nothing sent", 3)
    name = os.path.basename((front[0].get("cmdline") or [""])[0]).lstrip("-")
    if name != "bash":
        fail(f"that terminal runs {name or 'an unknown shell'}, not bash; nothing sent")
    return front[0]

def load_hook(window_id, shell_pid):
    """Type one line that loads the hook into the shell. Return the window once the hook has reported."""
    import shlex
    path = LOG + ".hook"
    try:
        temporary = f"{path}.{os.getpid()}"
        with open(temporary, "w", encoding="utf-8", opener=private) as file:
            file.write(HOOK_SCRIPT)
        os.replace(temporary, path)
    except OSError as error:
        fail(f"cannot write {path}: {error}")
    # the leading space keeps the line out of bash history where HISTCONTROL has ignorespace
    line = os.fsencode(f" . {shlex.quote(path)}")
    kitten("send-text", f"--match=id:{window_id}", "--stdin", data=b"\x05\x15" + line + b"\r")
    def ready(state):
        return state["at_prompt"] and state["user_vars"].get(HOOK) == str(shell_pid) and DONE in state["user_vars"]
    window = wait(window_id, ready, 10)
    if not ready(window):
        fail(f"the shell hook did not report within 10s ({HOOK}={window['user_vars'].get(HOOK)!r}, "
             f"{DONE}={window['user_vars'].get(DONE)!r}); the command was not sent")
    return window

def main():
    import argparse
    parser = argparse.ArgumentParser(description="Run one command verbatim in an existing kitty window.")
    parser.add_argument("--window", metavar="ID", type=int, default=os.environ.get("KITTY_RUN_WINDOW") or None,
                        help="kitty window that runs the command (default: $KITTY_RUN_WINDOW)")
    parser.add_argument("--shell-pid", metavar="PID", type=int, default=os.environ.get("KITTY_RUN_SHELL_PID") or None,
                        help="bash that must be in the foreground there (default: $KITTY_RUN_SHELL_PID, else the window's process)")
    parser.add_argument("--to", metavar="ADDRESS", help="kitty socket, e.g. unix:/run/user/1000/kitty.sock (default: $KITTY_RUN_TO, then $KITTY_LISTEN_ON)")
    parser.add_argument("-t", "--timeout", type=float, default=110, help="seconds to wait for the lock and, separately, for the command (default 110)")
    parser.add_argument("--stdin", action="store_true", help="read the command from standard input instead of the argument list")
    parser.add_argument("command", nargs="?", help="the command, quoted as a single argument; may have several lines")
    args = parser.parse_args()
    if args.stdin == (args.command is not None):
        parser.error("give the command either as an argument or with --stdin")
    if args.window is None:
        parser.error("name the window with --window ID or $KITTY_RUN_WINDOW")
    command = args.command if not args.stdin else sys.stdin.buffer.read().decode("utf-8", "surrogateescape")
    command = command.rstrip("\n")
    check_command(command)
    setup(args.to)
    key = window_key(args.to or os.environ.get("KITTY_RUN_TO") or os.environ.get("KITTY_LISTEN_ON") or "", args.window)
    lock = take_lock(args.timeout, key)
    out = f"{LOG}.out.{key}"
    window = find_window(args.window)
    if window is None:
        fail(f"window {args.window} is closed; nothing sent. Run claude-runner-on in the terminal to use")
    shell_pid = args.shell_pid or window["pid"]
    shell = shell_of(window, shell_pid)
    kitten("kitten", f"--match=id:{args.window}", os.path.abspath(__file__), out)
    if window["user_vars"].get(HOOK) != str(shell_pid):
        window = load_hook(args.window, shell_pid)
    else:
        window = find_window(args.window)
    window["cwd"] = shell.get("cwd") or window["cwd"]  # for the log
    status, problem, window = run(window, command, args.timeout)
    output = window["user_vars"].get(OUT, out)
    if status is None:
        emit(kitten("get-text", f"--match=id:{args.window}", "--extent=screen").encode("utf-8", "replace"))
        if problem == "timeout":
            fail(f"no completion after {args.timeout:g}s: still running or waiting for input in that terminal; "
                 f"output goes to {output} when it ends", 124)
        kitten("set-user-vars", f"--match=id:{args.window}", HOOK)  # no value: removes it, e.g. after `exec bash`
        fail(problem, 4)
    with open(output, "rb") as file:
        data = file.read()
    # Stop the watcher storing what you type yourself, then remove the copy of this output.
    kitten("set-user-vars", f"--match=id:{args.window}", OUT)
    try:
        os.unlink(output)
    except FileNotFoundError:
        pass
    emit(data)
    sys.exit(status)

if __name__ == "__main__":
    main()
