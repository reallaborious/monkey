import contextlib
import importlib.util
import io
import json
import os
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
                mock.patch.object(kitty_run, "find_window", lambda: self.window(2, status)):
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


class LaunchTests(unittest.TestCase):
    def launched(self, kind=None):
        calls = []
        window = {"at_prompt": True, "user_vars": {kitty_run.RC: "0"}, "id": 3, "cwd": "/tmp"}
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(kitty_run, "LOG", os.path.join(directory, "log")), \
                mock.patch.object(kitty_run, "kitten", lambda *args, **kw: calls.append(args) or ""), \
                mock.patch.object(kitty_run, "wait", lambda ready, seconds: window), \
                mock.patch.object(kitty_run, "find_bash", lambda: "/bin/bash"):
            kitty_run.open_window("/tmp", *([kind] if kind else []))
        return [call for call in calls if call[0] == "launch"][0]

    def test_a_missing_window_is_created_in_its_own_tab_by_default(self):
        args = self.launched()
        self.assertIn("--type=tab", args)
        self.assertIn("--tab-title=claude", args)
        self.assertIn("--keep-focus", args)
        self.assertNotIn("--type=window", args)

    def test_window_and_os_window_are_still_available(self):
        for kind in ("window", "os-window"):
            args = self.launched(kind)
            self.assertIn("--type=" + kind, args)
            self.assertFalse([a for a in args if a.startswith("--tab-title")])

    def chosen(self, argv, env):
        """The window type main() passes to open_window for this command line and environment."""
        def stop(here, kind):
            raise SystemExit(kind)
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(sys, "argv", ["kitty_run.py"] + argv), \
                mock.patch.object(kitty_run, "check_command", lambda command: None), \
                mock.patch.object(kitty_run, "setup", lambda to: None), \
                mock.patch.object(kitty_run, "take_lock", lambda seconds: None), \
                mock.patch.object(kitty_run, "find_window", lambda: None), \
                mock.patch.object(kitty_run, "open_window", stop):
            with self.assertRaises(SystemExit) as caught:
                kitty_run.main()
        return caught.exception.code

    def test_the_environment_and_the_option_choose_the_type(self):
        self.assertEqual(self.chosen(["x"], {"KITTY_RUN_LAUNCH": "os-window"}), "os-window")
        self.assertEqual(self.chosen(["-L", "window", "x"], {}), "window")
        self.assertEqual(self.chosen(["-L", "window", "x"], {"KITTY_RUN_LAUNCH": "os-window"}), "window")
        self.assertEqual(self.chosen(["x"], {}), "tab")

    def test_a_bad_value_from_the_environment_is_refused(self):
        raw = io.BytesIO()
        errors = io.TextIOWrapper(raw, encoding="utf-8", write_through=True)
        with mock.patch.dict(os.environ, {"KITTY_RUN_LAUNCH": "floating"}), mock.patch.object(sys, "argv", ["kitty_run.py", "x"]), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit) as stop:
                kitty_run.main()
        self.assertEqual(stop.exception.code, 2)
        self.assertIn("KITTY_RUN_LAUNCH must be one of", raw.getvalue().decode())


class SetupAndArgumentTests(unittest.TestCase):
    def test_password_file_is_passed_to_kitten(self):
        with mock.patch.dict(os.environ, {"KITTY_RUN_PASSWORD_FILE": "/tmp/pw", "KITTY_RUN_KITTEN": sys.executable}):
            kitty_run.setup("unix:/tmp/k.sock")
        self.assertEqual(kitty_run.PREFIX, [sys.executable, "@", "--to", "unix:/tmp/k.sock", "--password-file", "/tmp/pw"])
        with mock.patch.dict(os.environ, {"KITTY_RUN_KITTEN": sys.executable}, clear=True):
            kitty_run.setup("unix:/tmp/k.sock")
        self.assertEqual(kitty_run.PREFIX, [sys.executable, "@", "--to", "unix:/tmp/k.sock"])

    def run_main(self, argv, stdin=b""):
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
