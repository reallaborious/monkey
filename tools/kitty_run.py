#!/usr/bin/env python3
# kitty_run: type one command verbatim into a dedicated kitty window, print its output, return its exit status.
# version: 0.1.0
# usage:  kitty_run.py [--to ADDRESS] [-C DIR] [-t SECONDS] 'COMMAND'
# kitty:  needs a running kitty with remote control on a socket, for example
#         kitty --listen-on unix:/run/user/1000/kitty.sock -o allow_remote_control=socket-only
#         (kitty.conf can stay as it is; shell integration must be on, which is the default)
# socket: --to ADDRESS, else $KITTY_RUN_TO, else $KITTY_LISTEN_ON. Never guessed: with none of them the run is refused.
# kitten: looked up on PATH and in the usual install directories; else set KITTY_RUN_KITTEN=/full/path/to/kitten
# daemon: works without a tty and with a minimal environment (systemd --user): set KITTY_RUN_TO, pass -C DIR
#         (a service starts in $HOME), and set KITTY_RUN_KITTEN if kitten is not on the service's PATH
# shell:  the syntax check uses the login shell from passwd; override: KITTY_RUN_SHELL=/path/to/shell
# log:    ~/.claude_commands.log (override: KITTY_RUN_LOG), tab separated: time, exit status, directory, command
# exit:   the command's status; 2 setup or usage error; 3 window busy or another run holds the lock; 124 timeout
# kitty also loads this file as a window watcher and caches it: restart kitty after replacing the file.
import os
import sys

MARK = "claude_run"  # user var that identifies the dedicated window
OUT = "claude_out"  # user var: file that receives the output of the last command
DONE = "claude_done"  # user var: "<commands finished> <last exit status>"
LOG = os.path.abspath(os.environ.get("KITTY_RUN_LOG") or os.path.expanduser("~/.claude_commands.log"))
CALL = 20  # seconds allowed for one kitten call
PREFIX = ["kitten", "@"]  # replaced by setup()
CHECKED = {"sh", "bash", "dash", "ash", "ksh", "mksh", "zsh", "fish"}  # shells that accept: SHELL -n -c COMMAND

def private(path, flags):
    return os.open(path, flags, 0o600)

def on_cmd_startstop(boss, window, data):  # called by kitty, not by this script
    if data["is_start"]:
        return
    # Read the output now: if it is empty or lacks a final newline, the next prompt overwrites kitty's
    # start-of-output mark, and "last command output" would then return an older command's output.
    with open(window.user_vars[OUT], "w", encoding="utf-8", opener=private) as file:
        file.write(window.cmd_output())
    count = int(window.user_vars.get(DONE, "0").split()[0]) + 1
    window.set_user_var(DONE, f"{count} {data.get('exit_status', window.last_cmd_exit_status)}")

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

def setup(to):
    address = to or os.environ.get("KITTY_RUN_TO") or ""
    if not address and not os.environ.get("KITTY_LISTEN_ON"):
        hint = "".join(f"\n  candidate (not used): {path}" for path in sockets())
        fail("no kitty socket: pass --to ADDRESS or set KITTY_RUN_TO (example: unix:/run/user/1000/kitty.sock)" + hint)
    PREFIX[:] = [find_kitten(), "@"] + (["--to", address] if address else [])

def take_lock(seconds):
    """One command at a time. Wait at most `seconds` for another run to finish."""
    import fcntl, time
    path = LOG + ".lock"
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT, 0o600)
    except OSError as error:
        fail(f"cannot open {path}: {error}")
    end = time.monotonic() + seconds
    while True:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return descriptor
        except BlockingIOError:
            if time.monotonic() >= end:
                fail(f"another kitty_run is still running (waited {seconds:g}s); nothing sent", 3)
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

def find_window():
    import json
    for os_window in json.loads(kitten("ls") or "[]"):
        for tab in os_window["tabs"]:
            for window in tab["windows"]:
                if window["user_vars"].get(MARK) == "1":
                    return window
    return None

def wait(ready, seconds):
    """Poll the window until ready(window) is true or time runs out. Return the last state."""
    import time
    end = time.monotonic() + seconds
    while True:
        window = find_window()
        if window is None:
            fail("the claude window is closed")
        if ready(window) or time.monotonic() >= end:
            return window
        time.sleep(0.1)

def finished_count(window):
    return window["user_vars"].get(DONE, "0").split()[0]

def run(window, command, timeout):
    """Type command into the window. Return (exit status, or None on timeout; window state)."""
    from datetime import datetime
    before, cwd = finished_count(window), window["cwd"]
    # Ctrl+E Ctrl+U first: drop anything left on the input line
    kitten("send-text", f"--match=id:{window['id']}", "--stdin", data=b"\x05\x15" + os.fsencode(command) + b"\r")
    def done(state):
        return state["at_prompt"] and finished_count(state) != before
    window = wait(done, timeout)
    status = int(window["user_vars"][DONE].split()[1]) if done(window) else None
    stamp = datetime.now().astimezone().isoformat(timespec="seconds")
    with open(LOG, "a", encoding="utf-8", errors="surrogateescape", opener=private) as log:
        log.write(f"{stamp}\t{'timeout' if status is None else status}\t{cwd}\t{command}\n")
    return status, window

def login_shell():
    import pwd
    try:
        return pwd.getpwuid(os.getuid()).pw_shell or "/bin/sh"
    except KeyError:
        return os.environ.get("SHELL") or "/bin/sh"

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
    if not command.strip() or command.lstrip().startswith("#"):
        fail("empty command")
    if any(ord(c) < 32 or 127 <= ord(c) < 160 for c in command):
        fail("one line only: no newlines, tabs or control characters")
    if (len(command) - len(command.rstrip("\\"))) % 2:
        fail("command ends with a backslash")
    if history_risk(command):
        fail("'!' would trigger history expansion in the window; put that text in single quotes or write \\!")
    shell = os.environ.get("KITTY_RUN_SHELL") or login_shell()
    if os.path.basename(shell).lstrip("-") not in CHECKED:
        return  # unknown shell: no syntax check
    try:
        result = subprocess.run([shell, "-n", "-c", command], capture_output=True, stdin=subprocess.DEVNULL, timeout=CALL)
    except (OSError, subprocess.TimeoutExpired) as error:
        fail(f"syntax check could not run with {shell}: {error}; set KITTY_RUN_SHELL to another shell")
    if result.returncode or result.stderr:
        fail(f"syntax check failed, not sent: {result.stderr.decode(errors='replace').strip()}")

def main():
    import argparse, shlex
    parser = argparse.ArgumentParser(description="Run one command verbatim in a dedicated kitty window.")
    parser.add_argument("--to", metavar="ADDRESS", help="kitty socket, e.g. unix:/run/user/1000/kitty.sock (default: $KITTY_RUN_TO, then $KITTY_LISTEN_ON)")
    parser.add_argument("-C", "--cwd", metavar="DIR", help="run the command in DIR (default: the current directory)")
    parser.add_argument("-t", "--timeout", type=float, default=110, help="seconds to wait for the lock and, separately, for the command (default 110)")
    parser.add_argument("command", help="one line of shell, quoted as a single argument")
    args = parser.parse_args()
    check_command(args.command)
    here = os.path.abspath(args.cwd or os.getcwd())
    if not os.path.isdir(here):
        fail(f"not a directory: {here}")
    setup(args.to)
    lock = take_lock(args.timeout)
    window = find_window()
    if window is None:
        kitten("launch", "--type=window", "--keep-focus", "--title=claude", f"--cwd={here}", f"--var={MARK}=1",
               f"--var={OUT}={LOG}.out", f"--watcher={os.path.abspath(__file__)}")
        window = wait(lambda state: state["at_prompt"], 20)
        if not window["at_prompt"]:
            fail("new window never reached a prompt; is kitty shell integration enabled?")
    if not window["at_prompt"]:
        fail("window busy (a command is still running or waiting for input); nothing sent", 3)
    if os.path.realpath(window["cwd"]) != os.path.realpath(here):
        status, window = run(window, f"cd {shlex.quote(here)}", 20)
        if status != 0:
            fail("cd failed; command not sent")
    status, window = run(window, args.command, args.timeout)
    output = window["user_vars"][OUT]
    if status is None:
        emit(kitten("get-text", f"--match=id:{window['id']}", "--extent=screen").encode("utf-8", "replace"))
        fail(f"no completion after {args.timeout:g}s: still running or waiting for input in the claude window; "
             f"output goes to {output} when it ends", 124)
    with open(output, "rb") as file:
        emit(file.read())
    sys.exit(status)

if __name__ == "__main__":
    main()
