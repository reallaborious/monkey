import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "kitty_run.py"
spec = importlib.util.spec_from_file_location("kitty_run_under_test", SCRIPT)
kitty_run = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kitty_run)


def refused(command):
    """The message check_command refused the command with, or None when it accepted it."""
    errors = io.BytesIO()
    stderr = mock.Mock(buffer=errors, flush=lambda: None)
    with mock.patch.object(kitty_run.sys, "stderr", stderr):
        try:
            kitty_run.check_command(command)
        except SystemExit as stop:
            assert stop.code == 2
            return errors.getvalue().decode()
    return None


class CheckCommandTests(unittest.TestCase):
    def test_accepts_one_line_and_multiline_commands(self):
        for command in ("echo hi", "printf 'a\\n' | cat", "echo one\necho two", "# first, a comment\nsudo true\n", "echo\ttab"):
            self.assertIsNone(refused(command), command)

    def test_refuses_empty_and_comment_only_commands(self):
        for command in ("", "   ", "# nothing", "# a\n# b\n\n"):
            self.assertIn("empty command", refused(command), repr(command))

    def test_refuses_control_characters_other_than_newline_and_tab(self):
        for command in ("echo \x01", "echo a\rb", "echo \x1b[0m", "echo \x7f"):
            self.assertIn("no control characters", refused(command), repr(command))

    def test_refuses_what_would_wait_for_more_input_or_expand_history(self):
        self.assertIn("backslash", refused("echo one \\"))
        self.assertIn("backslash", refused("echo one\necho two \\"))
        self.assertIsNone(refused("echo one \\\\"))
        self.assertIn("history", refused("echo hi!x"))
        self.assertIsNone(refused("echo hi!"))
        self.assertIsNone(refused("echo 'hi!'"))
        self.assertIn("syntax check failed", refused("echo 'unterminated"))
        self.assertIn("syntax check failed", refused("cat <<EOF\nno end"))
        self.assertIn("syntax check failed", refused("if true; then\necho x"))
        self.assertIn("syntax check failed", refused("echo a\n}\necho b"))  # would close the group early

    def test_history_risk(self):
        self.assertTrue(kitty_run.history_risk("echo !x"))
        self.assertFalse(kitty_run.history_risk("echo 'a!b'"))
        self.assertFalse(kitty_run.history_risk("[ ! -f x ]"))


class RunTests(unittest.TestCase):
    """run() types the command and logs it. kitten and the window are replaced; no kitty is involved."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.log = Path(directory.name) / "commands.log"
        patch = mock.patch.object(kitty_run, "LOG", str(self.log))
        patch.start()
        self.addCleanup(patch.stop)
        self.sent = []

    def window(self, count, status=None):
        variables = {kitty_run.DONE: f"{count} {status}" if status is not None else f"{count} 0"}
        return {"id": 5, "cwd": "/tmp", "at_prompt": True, "user_vars": variables}

    def run_command(self, command, status="0"):
        def kitten(*args, data=None):
            self.sent.append(data)
            return ""
        with mock.patch.object(kitty_run, "kitten", kitten), \
                mock.patch.object(kitty_run, "find_window", lambda window_id: self.window(2, status)):
            return kitty_run.run(self.window(1), command, 5)

    def test_one_line_command_is_typed_key_by_key_exactly_as_given(self):
        result, problem, _window = self.run_command("echo hi", "0")
        self.assertEqual((result, problem), (0, ""))
        self.assertEqual(self.sent, [b"\x05\x15echo hi\r"])
        fields = self.log.read_text(encoding="utf-8").rstrip("\n").split("\t")
        self.assertEqual(fields[1:], ["0", "/tmp", "echo hi"])

    def test_multiline_command_is_one_bracketed_paste_and_one_log_record(self):
        command = "echo one\n\techo \"two\"\necho three"
        result, _problem, _window = self.run_command(command, "7")
        self.assertEqual(result, 7)
        self.assertEqual(self.sent, [b"\x05\x15\x1b[200~{\n" + command.encode() + b"\n}\x1b[201~\r"])
        lines = self.log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 1)
        fields = lines[0].split("\t")
        self.assertEqual(fields[1], "7")
        self.assertEqual(json.loads(fields[3]), command)

    def test_a_tab_alone_also_goes_in_as_a_paste_so_nothing_is_completed(self):
        self.run_command("echo\tx")
        self.assertEqual(self.sent, [b"\x05\x15\x1b[200~echo\tx\x1b[201~\r"])  # one line: no braces

    def test_typed_form_groups_only_commands_with_newlines(self):
        self.assertEqual(kitty_run.typed_form("echo hi"), "echo hi")
        self.assertEqual(kitty_run.typed_form("a\nb"), "{\na\nb\n}")


def message_of(call):
    """(exit code, stderr) of a call that must end in fail()."""
    raw = io.BytesIO()
    with contextlib.redirect_stderr(io.TextIOWrapper(raw, encoding="utf-8", write_through=True)):
        try:
            call()
        except SystemExit as stop:
            return stop.code, raw.getvalue().decode()
    raise AssertionError("not refused")


def terminal(at_prompt=True, pid=100, shell="/bin/bash", **user_vars):
    return {"id": 4, "pid": 100, "cwd": "/", "at_prompt": at_prompt, "user_vars": user_vars,
            "foreground_processes": [{"pid": pid, "cmdline": [shell, "--posix"], "cwd": "/tmp"}]}


class ShellTests(unittest.TestCase):
    def test_bash_waiting_at_its_prompt_is_accepted(self):
        for name in ("/bin/bash", "-bash", "bash"):
            self.assertEqual(kitty_run.shell_of(terminal(shell=name), 100)["cwd"], "/tmp")

    def test_nothing_is_typed_into_another_program_a_busy_shell_or_another_shell(self):
        for window, code, text in ((terminal(pid=200), 3, "another program or a nested shell"),
                                   (terminal(at_prompt=False), 3, "a command is running"),
                                   (terminal(shell="/usr/bin/fish"), 2, "not bash")):
            status, message = message_of(lambda: kitty_run.shell_of(window, 100))
            self.assertEqual(status, code)
            self.assertIn(text, message)


class FlowTests(unittest.TestCase):
    """main() up to the typed command; kitten and the window are replaced."""

    def flow(self, window):
        made = []
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(kitty_run, "LOG", os.path.join(directory, "log")), \
                mock.patch.object(sys, "argv", ["kitty_run.py", "--window", "4", "echo hi"]), \
                mock.patch.object(kitty_run, "setup", lambda to: None), \
                mock.patch.object(kitty_run, "kitten", lambda *args, **kw: made.append((args, kw.get("data"))) or ""), \
                mock.patch.object(kitty_run, "find_window", lambda window_id: window), \
                mock.patch.object(kitty_run, "wait", lambda window_id, ready, seconds: {**window, "user_vars": {
                    kitty_run.HOOK: "100", kitty_run.DONE: "1 0"}}), \
                mock.patch.object(kitty_run, "run", side_effect=SystemExit("ran")):
            with self.assertRaises(SystemExit):
                kitty_run.main()
        return made

    def test_the_first_run_in_a_shell_attaches_the_watcher_and_loads_the_hook(self):
        made = self.flow(terminal())
        self.assertEqual([args[0] for args, _ in made], ["kitten", "send-text"])
        self.assertEqual(made[0][0][1], "--match=id:4")
        self.assertEqual(made[0][0][2], str(SCRIPT))
        self.assertIn(b" . ", made[1][1])
        self.assertTrue(made[1][1].endswith(b".hook\r"))

    def test_a_shell_that_has_the_hook_gets_only_the_command(self):
        made = self.flow(terminal(**{kitty_run.HOOK: "100"}))
        self.assertEqual([args[0] for args, _ in made], ["kitten"])

    def test_no_window_tab_or_split_is_ever_created(self):
        source = SCRIPT.read_text(encoding="utf-8")
        for action in ('"launch"', '"goto-layout"', '"close-window"'):
            self.assertNotIn(action, source)


class WatcherTests(unittest.TestCase):
    class Watchers:
        def __init__(self):
            self.on_set_user_var, self.on_cmd_startstop = [], []

        def copy(self):
            other = type(self)()
            other.on_set_user_var, other.on_cmd_startstop = list(self.on_set_user_var), list(self.on_cmd_startstop)
            return other

    class Window:
        def __init__(self, watchers):
            self.watchers, self.user_vars = watchers, {}

        def set_user_var(self, key, value):
            if value is None:
                self.user_vars.pop(key, None)
            else:
                self.user_vars[key] = value

        def cmd_output(self):
            return "out\n"

    def test_attaching_twice_leaves_one_watcher_of_each_kind_and_keeps_others(self):
        other = lambda *args: None
        watchers = self.Watchers()
        watchers.on_set_user_var.append(other)
        window = self.Window(watchers)
        boss = mock.Mock(window_id_map={4: window})
        for _ in range(2):
            kitty_run.handle_result(["kitty_run.py", "/tmp/out"], None, 4, boss)
        self.assertEqual(window.watchers.on_set_user_var, [other, kitty_run.on_set_user_var])
        self.assertEqual(window.watchers.on_cmd_startstop, [kitty_run.on_cmd_startstop])
        self.assertEqual(window.user_vars[kitty_run.OUT], "/tmp/out")
        self.assertTrue(kitty_run.handle_result.no_ui)

    def test_status_stores_the_output_and_a_command_without_a_report_drops_the_hook(self):
        with tempfile.TemporaryDirectory() as directory:
            out = os.path.join(directory, "out")
            window = self.Window(self.Watchers())
            window.user_vars.update({kitty_run.OUT: out, kitty_run.HOOK: "100"})
            kitty_run.on_set_user_var(None, window, {"key": kitty_run.RC, "value": "7"})
            self.assertEqual(window.user_vars[kitty_run.DONE], "1 7")
            self.assertEqual(Path(out).read_text(encoding="utf-8"), "out\n")
            kitty_run.on_cmd_startstop(None, window, {"is_start": False})
            self.assertIn(kitty_run.HOOK, window.user_vars)  # that command reported
            kitty_run.on_cmd_startstop(None, window, {"is_start": False})
            self.assertNotIn(kitty_run.HOOK, window.user_vars)  # this one did not


class SeveralWindowTests(unittest.TestCase):
    """Two tabs must not share a lock or an output file."""

    def test_a_key_names_the_window_and_its_kitty(self):
        keys = {kitty_run.window_key(address, window) for address in ("unix:/a", "unix:/b") for window in (1, 2)}
        self.assertEqual(len(keys), 4)

    def test_the_lock_holds_one_window_and_leaves_the_others_free(self):
        hold = ("import importlib.util, sys\n"
                "spec = importlib.util.spec_from_file_location('k', sys.argv[1]); k = importlib.util.module_from_spec(spec)\n"
                "spec.loader.exec_module(k); k.LOG = sys.argv[2]\n"
                "k.take_lock(0, 'first'); print('held', flush=True); sys.stdin.read()\n")
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(kitty_run, "LOG", os.path.join(directory, "log")):
            other = subprocess.Popen([sys.executable, "-c", hold, str(SCRIPT), kitty_run.LOG],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(other.stdout.readline(), "held\n")
                os.close(kitty_run.take_lock(0, "second"))
                status, message = message_of(lambda: kitty_run.take_lock(0.2, "first"))
                self.assertEqual(status, 3)
                self.assertIn("another kitty_run", message)
            finally:
                other.communicate("")

    def test_the_output_copy_is_per_window_and_removed_once_printed(self):
        made, printed = [], []
        with tempfile.TemporaryDirectory() as directory:
            log = os.path.join(directory, "log")
            out = f"{log}.out.{kitty_run.window_key('unix:/k', 4)}"
            window = terminal(**{kitty_run.HOOK: "100", kitty_run.OUT: out})
            Path(out).write_text("result\n", encoding="utf-8")
            with mock.patch.object(kitty_run, "LOG", log), \
                    mock.patch.object(sys, "argv", ["kitty_run.py", "--window", "4", "--to", "unix:/k", "echo hi"]), \
                    mock.patch.object(kitty_run, "setup", lambda to: None), \
                    mock.patch.object(kitty_run, "kitten", lambda *args, **kw: made.append(args) or ""), \
                    mock.patch.object(kitty_run, "find_window", lambda window_id: window), \
                    mock.patch.object(kitty_run, "run", lambda *args: (0, "", window)), \
                    mock.patch.object(kitty_run, "emit", printed.append):
                with self.assertRaises(SystemExit) as stop:
                    kitty_run.main()
            self.assertEqual(stop.exception.code, 0)
            self.assertEqual(printed, [b"result\n"])
            self.assertEqual(made[0][-1], out)
            self.assertEqual(made[-1], ("set-user-vars", "--match=id:4", kitty_run.OUT))
            self.assertFalse(os.path.exists(out))

    def test_your_own_commands_are_not_stored_and_keep_the_hook(self):
        window = WatcherTests.Window(WatcherTests.Watchers())
        window.user_vars[kitty_run.HOOK] = "100"
        for _ in range(2):  # no run is waiting: OUT is not set
            kitty_run.on_set_user_var(None, window, {"key": kitty_run.RC, "value": "0"})
            kitty_run.on_cmd_startstop(None, window, {"is_start": False})
        self.assertEqual(window.user_vars, {kitty_run.HOOK: "100"})


class SetupAndArgumentTests(unittest.TestCase):
    def test_password_file_is_passed_to_kitten(self):
        with mock.patch.dict(os.environ, {"KITTY_RUN_PASSWORD_FILE": "/tmp/pw", "KITTY_RUN_KITTEN": sys.executable}):
            kitty_run.setup("unix:/tmp/k.sock")
        self.assertEqual(kitty_run.PREFIX, [sys.executable, "@", "--to", "unix:/tmp/k.sock", "--password-file", "/tmp/pw"])
        with mock.patch.dict(os.environ, {"KITTY_RUN_KITTEN": sys.executable}, clear=True):
            kitty_run.setup("unix:/tmp/k.sock")
        self.assertEqual(kitty_run.PREFIX, [sys.executable, "@", "--to", "unix:/tmp/k.sock"])

    def test_a_window_must_be_named(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            code, message = self.run_main(["echo hi"], window=False)
        self.assertEqual(code, 2)
        self.assertIn("--window", message)

    def run_main(self, argv, stdin=b"", window=True):
        argv = (["--window", "4"] if window else []) + argv
        raw = io.BytesIO()
        errors = io.TextIOWrapper(raw, encoding="utf-8", write_through=True)
        with mock.patch.object(sys, "argv", ["kitty_run.py"] + argv), \
                mock.patch.object(sys, "stdin", mock.Mock(buffer=io.BytesIO(stdin))), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit) as stop:
                kitty_run.main()
        return stop.exception.code, raw.getvalue().decode()

    def test_command_must_come_from_exactly_one_place(self):
        code, message = self.run_main([])
        self.assertEqual(code, 2)
        self.assertIn("either as an argument or with --stdin", message)
        code, message = self.run_main(["--stdin", "echo hi"])
        self.assertEqual(code, 2)
        self.assertIn("either as an argument or with --stdin", message)

    def test_a_command_from_stdin_is_checked_like_an_argument(self):
        code, message = self.run_main(["--stdin"], b"echo 'unterminated\n")
        self.assertEqual(code, 2)
        self.assertIn("syntax check failed", message)
        code, message = self.run_main(["--stdin"], b"\n\n")
        self.assertIn("empty command", message)


if __name__ == "__main__":
    unittest.main()
