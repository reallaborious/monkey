#!/usr/bin/env python3
# kitty_run: type one command verbatim into a dedicated kitty window, print its output, return its exit status.
# version: 0.3.1
# usage:  kitty_run.py [--to ADDRESS] [-C DIR] [-K] [-L vsplit|tab|window|os-window] [--beside ID] [-t SECONDS] [--stdin] ['COMMAND']
# kitty:  needs a running kitty with remote control on a socket, for example
#         kitty --listen-on unix:/run/user/1000/kitty.sock -o allow_remote_control=socket-only
#         (kitty.conf can stay as it is; shell integration must be on, which is the default)
#         written against kitty 0.32.2, which does not tell watchers the exit status; the shell reports it instead
# window: one window titled "claude" (found again by its user var, in any tab) running bash with an rc file (LOG.rc) that loads ~/.bashrc and then reports each
#         exit status to kitty. Commands are typed in unchanged, so its screen and history show only the real commands.
# socket: --to ADDRESS, else $KITTY_RUN_TO, else $KITTY_LISTEN_ON. Never guessed: with none of them the run is refused.
# kitten: looked up on PATH and in the usual install directories; else set KITTY_RUN_KITTEN=/full/path/to/kitten
#         a restricted remote-control password: KITTY_RUN_PASSWORD_FILE=/path (it must allow ls, goto-layout, launch, send-text, get-text)
# lines:  a command with newlines or tabs is typed as one bracketed paste, so nothing is completed or run line by line.
#         With newlines it goes between a "{" line and a "}" line: bash then sees one command, runs it in this shell
#         (cd and variables persist) and kitty marks one output for all of it; without the braces kitty would keep only
#         the output of the last line. A one-line command is typed key by key, exactly as given.
# cwd:    -C DIR runs in DIR (default: the current directory) and cds there when the window is elsewhere; -K (--keep-cwd)
#         never cds, so what an earlier command changed stays (DIR is then only where a new window starts)
# stdin:  --stdin reads the command from standard input instead of the argument list (it stays out of the process list)
# daemon: works without a tty and with a minimal environment (systemd --user): set KITTY_RUN_TO, pass -C DIR
#         (a service starts in $HOME), and set KITTY_RUN_KITTEN if kitten is not on the service's PATH
# log:    ~/.claude_commands.log (override: KITTY_RUN_LOG), tab separated: time, exit status, directory, command
#         (a command with newlines or tabs is written as one JSON string, so a record stays on one line)
#         next to it: LOG.lock (one run at a time), LOG.out (output of the last command), LOG.rc (rc file of the window)
# exit:   the command's status; 2 setup or usage error; 3 window busy or another run holds the lock; 4 kitty gave
#         no result although the prompt is back (the command may have run); 124 timeout
# launch: where a missing claude window is created, -L/--launch or $KITTY_RUN_LAUNCH:
#         "vsplit" (default): side by side with your window, vertical divider, in the tab of window --beside ID ($KITTY_RUN_BESIDE),
#         else of the window kitty_run runs in ($KITTY_WINDOW_ID), else of the active window; that tab is switched to kitty's
#         "splits" layout, the only one that takes a split direction
#         "tab" (its own tab titled "claude"), "os-window" (its own OS window), "window" (a pane in the active tab, placed by
#         that tab's layout). The focus stays where it was in all four. An existing claude window is reused wherever it is.
# kitty also loads this file as a window watcher and keeps the first version it loaded: restart kitty after replacing it.
import os
import sys

MARK = "claude_run"  # user var that identifies the dedicated window
OUT = "claude_out"  # user var: file that receives the output of the last command
DONE = "claude_done"  # user var: "<commands finished> <last exit status>"
RC = "claude_rc"  # user var: exit status, set by the shell right before each prompt
LOG = os.path.abspath(os.environ.get("KITTY_RUN_LOG") or os.path.expanduser("~/.claude_commands.log"))
CALL = 20  # seconds allowed for one kitten call
STALL = 8  # seconds at an idle prompt after which a missing result counts as lost
LAUNCH = ("vsplit", "tab", "window", "os-window")  # where a missing claude window is created
PREFIX = ["kitten", "@"]  # replaced by setup()

# Sourced by the window's bash instead of ~/.bashrc. The hook goes first in PROMPT_COMMAND so that $? is still the status of
# the command that just ended; it reports it through kitty's user variables (OSC 1337) and gives $? back unchanged.
RCFILE = r'''# written by kitty_run.py for the bash of the claude window; replaced whenever that window is opened
[ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"
__kitty_run_status() { local s=$?; printf '\033]1337;SetUserVar=claude_rc=%s\007' "$(printf %s "$s" | command base64)"; return "$s"; }
if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
    PROMPT_COMMAND=(__kitty_run_status "${PROMPT_COMMAND[@]}")
else
    PROMPT_COMMAND="__kitty_run_status${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
fi
'''

def private(path, flags):
    return os.open(path, flags, 0o600)

def on_set_user_var(boss, window, data):  # called by kitty, not by this script
    if data["key"] != RC or data["value"] is None:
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
        fail(f"bash not found (PATH={os.environ.get('PATH', '')}); the claude window runs bash")
    return path

def setup(to):
    address = to or os.environ.get("KITTY_RUN_TO") or ""
    if not address and not os.environ.get("KITTY_LISTEN_ON"):
        hint = "".join(f"\n  candidate (not used): {path}" for path in sockets())
        fail("no kitty socket: pass --to ADDRESS or set KITTY_RUN_TO (example: unix:/run/user/1000/kitty.sock)" + hint)
    password = os.environ.get("KITTY_RUN_PASSWORD_FILE") or ""
    PREFIX[:] = [find_kitten(), "@"] + (["--to", address] if address else []) + (["--password-file", password] if password else [])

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

def lost(window):
    variables = window["user_vars"]
    return (f"the prompt is back but kitty reported no result within {STALL}s; the command may have run "
            f"({RC}={variables.get(RC)!r}, {DONE}={variables.get(DONE)!r}). "
            f"If {RC} is empty the shell hook never ran: close the claude window and run again. "
            "If it is set, kitty is not using this file as watcher: restart kitty.")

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
        window = find_window()
        if window is None:
            fail("the claude window is closed")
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
    with open(LOG, "a", encoding="utf-8", errors="surrogateescape", opener=private) as log:
        shown = json.dumps(command, ensure_ascii=False) if multiline else command
        log.write(f"{stamp}\t{outcome}\t{cwd}\t{shown}\n")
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

def tab_next_to(beside):
    """(window id, layout) of the tab a vsplit goes into: the tab of window `beside`, else of this process's window,
    else the active tab. The id is one of that tab's windows, for kitten's --match=window_id:ID."""
    import json
    os_windows = json.loads(kitten("ls") or "[]")
    tabs = [tab for os_window in os_windows for tab in os_window["tabs"]]
    own = os.environ.get("KITTY_WINDOW_ID", "")
    for wanted in (beside, int(own) if own.isdigit() else None):
        for tab in tabs:
            if wanted is not None and any(window["id"] == wanted for window in tab["windows"]):
                return wanted, tab.get("layout")
        if beside is not None:
            fail(f"window {beside} is not open; nothing sent")
    for key in ("is_focused", "last_focused", None):
        for os_window in os_windows:
            if key is None or os_window.get(key):
                for tab in os_window["tabs"]:
                    if tab.get("is_active") and tab["windows"]:
                        return tab["windows"][0]["id"], tab.get("layout")
    fail("no active kitty tab to split; nothing sent")

def open_window(here, kind="vsplit", beside=None):
    path = LOG + ".rc"
    try:
        with open(path, "w", encoding="utf-8", opener=private) as file:
            file.write(RCFILE)
    except OSError as error:
        fail(f"cannot write {path}: {error}")
    if kind == "vsplit":
        target, layout = tab_next_to(beside)
        if layout != "splits":
            kitten("goto-layout", f"--match=window_id:{target}", "splits")
        placement = ["--type=window", "--location=vsplit", f"--match=window_id:{target}"]
    else:
        placement = [f"--type={kind}", *(["--tab-title=claude"] if kind == "tab" else [])]
    kitten("launch", *placement, "--keep-focus", "--title=claude",
           f"--cwd={here}", f"--var={MARK}=1", f"--var={OUT}={LOG}.out", f"--watcher={os.path.abspath(__file__)}",
           "--", find_bash(), "--rcfile", path)
    def ready(state):
        return state["at_prompt"] and RC in state["user_vars"]
    window = wait(ready, 20)
    if not ready(window):
        fail(f"new window not ready after 20s (at_prompt={window['at_prompt']}, {RC}={window['user_vars'].get(RC)!r}): "
             f"kitty shell integration must be on, and bash must get through {path}")
    return window

def main():
    import argparse, shlex
    parser = argparse.ArgumentParser(description="Run one command verbatim in a dedicated kitty window.")
    parser.add_argument("--to", metavar="ADDRESS", help="kitty socket, e.g. unix:/run/user/1000/kitty.sock (default: $KITTY_RUN_TO, then $KITTY_LISTEN_ON)")
    parser.add_argument("-C", "--cwd", metavar="DIR", help="run the command in DIR (default: the current directory)")
    parser.add_argument("-K", "--keep-cwd", action="store_true", help="do not cd: run where the window already is (DIR is only where a new window starts)")
    parser.add_argument("-t", "--timeout", type=float, default=110, help="seconds to wait for the lock and, separately, for the command (default 110)")
    parser.add_argument("-L", "--launch", choices=LAUNCH, default=os.environ.get("KITTY_RUN_LAUNCH") or "vsplit",
                        help='where to create the claude window when there is none (default: $KITTY_RUN_LAUNCH, else "vsplit")')
    parser.add_argument("--beside", metavar="ID", type=int, default=os.environ.get("KITTY_RUN_BESIDE") or None,
                        help="vsplit: kitty window to open the claude window next to (default: $KITTY_RUN_BESIDE)")
    parser.add_argument("--stdin", action="store_true", help="read the command from standard input instead of the argument list")
    parser.add_argument("command", nargs="?", help="the command, quoted as a single argument; may have several lines")
    args = parser.parse_args()
    if args.stdin == (args.command is not None):
        parser.error("give the command either as an argument or with --stdin")
    if args.launch not in LAUNCH:
        parser.error(f"KITTY_RUN_LAUNCH must be one of: {', '.join(LAUNCH)} (got {args.launch!r})")
    command = args.command if not args.stdin else sys.stdin.buffer.read().decode("utf-8", "surrogateescape")
    command = command.rstrip("\n")
    check_command(command)
    here = os.path.abspath(args.cwd or os.getcwd())
    if not os.path.isdir(here):
        fail(f"not a directory: {here}")
    setup(args.to)
    lock = take_lock(args.timeout)
    window = find_window() or open_window(here, args.launch, args.beside)
    if not window["at_prompt"]:
        fail("window busy (a command is still running or waiting for input); nothing sent", 3)
    if not args.keep_cwd and os.path.realpath(window["cwd"]) != os.path.realpath(here):
        status, problem, window = run(window, f"cd {shlex.quote(here)}", 20)
        if status != 0:
            fail("cd failed; command not sent" if status else f"cd gave no result ({problem}); command not sent")
    status, problem, window = run(window, command, args.timeout)
    output = window["user_vars"][OUT]
    if status is None:
        emit(kitten("get-text", f"--match=id:{window['id']}", "--extent=screen").encode("utf-8", "replace"))
        if problem == "timeout":
            fail(f"no completion after {args.timeout:g}s: still running or waiting for input in the claude window; "
                 f"output goes to {output} when it ends", 124)
        fail(problem, 4)
    with open(output, "rb") as file:
        emit(file.read())
    sys.exit(status)

if __name__ == "__main__":
    main()
