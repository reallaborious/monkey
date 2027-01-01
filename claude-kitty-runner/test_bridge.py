import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import textwrap
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


FAKE_KITTY_RUN = textwrap.dedent("""
    import json, os, sys, time
    args = sys.argv[1:]
    command = sys.stdin.buffer.read().decode("utf-8")
    with open(os.environ["FAKE_KITTY_RUN_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps({
            "argv": args, "command": command,
            "kitten": os.environ.get("KITTY_RUN_KITTEN"), "password": os.environ.get("KITTY_RUN_PASSWORD_FILE"),
        }) + "\\n")
    word = command.split()[0] if command.split() else ""
    if word == "echo":
        sys.stdout.write(command.split(None, 1)[1] + "\\n")
    elif word == "status":      # a command that itself exits with a status that is also a kitty_run failure code
        sys.stdout.write("bye\\n")
        sys.exit(int(command.split()[1]))
    elif word == "cat":
        sys.stdout.write(command)
    elif word == "gate":        # finishes when the named file appears
        while not os.path.exists(command.split()[1]):
            time.sleep(0.02)
    elif word == "busy":
        sys.stderr.write("kitty_run: window busy (a command is running); nothing sent\\n")
        sys.exit(3)
    elif word == "locked":
        sys.stderr.write("kitty_run: another kitty_run is still running (waited 5s); nothing sent\\n")
        sys.exit(3)
    elif word == "timeout":
        sys.stdout.write("partial\\n")
        sys.stderr.write("kitty_run: no completion after 5s: still running in that terminal\\n")
        sys.exit(124)
    elif word == "noresult":
        sys.stderr.write("kitty_run: the prompt is back but kitty reported no result within 8s; the command may have run\\n")
        sys.exit(4)
    elif word == "bad":
        sys.stderr.write("kitty_run: syntax check failed, not sent: unexpected EOF\\n")
        sys.exit(2)
    elif word == "slow":
        time.sleep(30)
""")


class FakeKitty:
    def resolve_window(self):
        return {"id": 77}


class BridgeTests(unittest.TestCase):
    """Every command goes through kitty_run.py, here a stand-in script."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.dir = Path(self.directory.name)
        self.script = self.dir / "fake_kitty_run.py"
        self.script.write_text(FAKE_KITTY_RUN, encoding="utf-8")
        self.calls = self.dir / "calls.jsonl"
        self.pending = self.dir / "pending.json"
        patcher = mock.patch.dict(os.environ, {"FAKE_KITTY_RUN_LOG": str(self.calls)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.activate()

    def activate(self, **overrides):
        record = {
            "window_id": 77,
            "socket": "/tmp/fake-kitty.sock",
            "shell_pid": os.getpid(),
            "shell_start": bridge.process_start_ticks(os.getpid()),
            "activated_at": time.time(),
            **overrides,
        }
        path = self.dir / "active.json"
        bridge.write_json_private(path, record)
        return path

    def config(self, **overrides):
        return {**bridge.default_config(), "kitty_run_path": str(self.script), "timeout_seconds": 5, **overrides}

    def state(self, **overrides):
        return bridge.BridgeState(self.config(**overrides), "t" * 64, self.pending, client=FakeKitty())

    def wait_for(self, state, job_id, expected="completed", timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            job = state.get_job(job_id)
            if job and job.status == expected:
                return job
            time.sleep(0.02)
        self.fail("job did not reach " + expected + ": " + repr(state.get_job(job_id)))

    def run_job(self, state, command, expected="completed"):
        return self.wait_for(state, state.submit(command).job_id, expected)

    def last_call(self):
        return json.loads(self.calls.read_text(encoding="utf-8").splitlines()[-1])

    def test_job_runs_in_the_activated_window_and_is_kept_until_acknowledged(self):
        state = self.state()
        result = self.run_job(state, "echo hello world")
        self.assertEqual((result.output, result.exit_code), ("hello world", 0))
        call = self.last_call()
        self.assertEqual(call["command"], "echo hello world")
        self.assertNotIn("echo hello world", " ".join(call["argv"]))  # never in the process list
        self.assertEqual(call["argv"], ["--to", "unix:/tmp/fake-kitty.sock", "--window", "77",
                                        "--shell-pid", str(os.getpid()), "--stdin", "-t", "5"])
        self.assertIsNone(state.active_job_id)
        self.assertFalse(self.pending.exists())
        self.assertIs(state.get_job(result.job_id), result)
        self.assertTrue(state.acknowledge(result.job_id))
        self.assertIsNone(state.get_job(result.job_id))
        self.assertTrue(state.acknowledge(result.job_id))

    def test_there_is_no_other_runner_or_window_setting(self):
        for key in ("runner", "kitty_run_launch", "window_shells", "prompt_check", "window_id", "kitty_socket"):
            self.assertNotIn(key, bridge.default_config())
        # settings left in an older config.json are ignored, not rejected
        bridge.validate_runtime_config({**bridge.default_config(), "runner": "legacy", "kitty_run_launch": "tab"})
        with self.assertRaises(bridge.BridgeError):
            bridge.validate_runtime_config({**bridge.default_config(), "kitty_run_path": 5})

    def test_window_selection_is_explicit_and_rejects_missing_or_ambiguous_ids(self):
        class ListingClient(bridge.KittyClient):
            def __init__(self, listing, config):
                super().__init__(config, "/tmp/fake-kitty.sock", 77)
                self.listing = listing

            def _run(self, *_args, **_kwargs):
                return json.dumps(self.listing)

        config = self.config()
        self.assertEqual(ListingClient([{"tabs": [{"windows": [{"id": 77}]}]}], config).resolve_window(), {"id": 77})
        for windows in ([{"id": 88}], [{"id": 77}, {"id": 77}]):
            with self.assertRaises(bridge.BridgeError):
                ListingClient([{"tabs": [{"windows": windows}]}], config).resolve_window()

    def test_activation_needs_bash(self):
        class Client:
            def __init__(self, *_args):
                pass

            def resolve_window(self):
                return {"id": 3}

        environment = {"KITTY_WINDOW_ID": "3", "KITTY_LISTEN_ON": "unix:/tmp/k.sock"}
        for shell, code in (("bash", 0), ("zsh", 1)):
            with mock.patch.dict(os.environ, environment), mock.patch.object(bridge, "KittyClient", Client), \
                    mock.patch.object(bridge, "shell_name", lambda pid: shell), mock.patch("builtins.print"):
                self.assertEqual(bridge.activate(self.dir / "config.json", os.getpid()), code, shell)

    def test_submit_without_activation_fails_closed(self):
        bridge.clear_activation(self.dir / "active.json")
        state = self.state()
        with self.assertRaises(bridge.BridgeError) as caught:
            state.submit("echo hi")
        self.assertEqual(caught.exception.error_type, "not_activated")
        self.assertFalse(self.calls.exists())
        self.assertFalse(self.pending.exists())
        self.assertIsNone(state.active_job_id)
        self.assertFalse(state.health()["activation"]["activated"])

    def test_deactivation_does_not_abandon_in_flight_job(self):
        state = self.state()
        go = self.dir / "go"
        job = state.submit(f"gate {go}")
        bridge.clear_activation(self.dir / "active.json")
        go.touch()
        self.assertEqual(self.wait_for(state, job.job_id).exit_code, 0)
        self.assertIsNone(state.active_job_id)

    def test_stale_or_malformed_activation_is_rejected(self):
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        cases = [
            ({"shell_start": "0"}, "activation_stale"),
            ({"shell_pid": dead.pid}, "activation_stale"),
            ({"socket": "unix:/tmp/fake-kitty.sock"}, "activation_invalid"),
            ({"socket": "relative.sock"}, "activation_invalid"),
            ({"window_id": 0}, "activation_invalid"),
            ({"window_id": True}, "activation_invalid"),
            ({"shell_pid": "1"}, "activation_invalid"),
            ({"activated_at": None}, "activation_invalid"),
        ]
        for overrides, expected in cases:
            with self.subTest(overrides=overrides):
                self.activate(**overrides)
                with self.assertRaises(bridge.BridgeError) as caught:
                    self.state().submit("echo hi")
                self.assertEqual(caught.exception.error_type, expected)
                self.assertFalse(self.calls.exists())
        for text in ("{not json", "[]"):
            active = self.activate()
            active.write_text(text, encoding="utf-8")
            with self.assertRaises(bridge.BridgeError) as caught:
                bridge.read_activations(active)
            self.assertEqual(caught.exception.error_type, "activation_invalid")

    def test_activation_roundtrip_and_dead_shell_refused_at_write(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "active.json"
            bridge.write_activation(path, 5, "/tmp/kitty-main-1", os.getpid())
            [record] = bridge.read_activations(path)
            self.assertEqual((record["window_id"], record["socket"], record["shell_pid"]), (5, "/tmp/kitty-main-1", os.getpid()))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertTrue(bridge.clear_activation(path))
            self.assertFalse(bridge.clear_activation(path))
            dead = subprocess.Popen([sys.executable, "-c", "pass"])
            dead.wait()
            with self.assertRaises(bridge.BridgeError):
                bridge.write_activation(path, 5, "/tmp/kitty-main-1", dead.pid)
            self.assertFalse(path.exists())

    def test_malformed_pending_state_blocks_startup_without_clearing_it(self):
        # This parses as JSON but omits window_id, so it cannot prove the shell is idle.
        self.pending.write_text(json.dumps({
            "job_id": "00000000-0000-4000-8000-000000000003",
            "marker": "__CLAUDE_KITTY_DONE_" + "e" * 32,
            "created_at": time.time(),
        }), encoding="utf-8")
        with self.assertRaises(bridge.BridgeError) as caught:
            self.state()
        self.assertEqual(caught.exception.error_type, "pending_state")
        self.assertIn("window_id", str(caught.exception))
        self.assertIn("--clear-pending", str(caught.exception))
        self.assertTrue(self.pending.exists())

    def test_nul_in_command_is_rejected_before_sending(self):
        with self.assertRaises(bridge.BridgeError):
            self.state().submit("echo before\x00after")
        self.assertFalse(self.calls.exists())

    def test_acknowledged_job_outputs_are_pruned_with_bounded_ack_history(self):
        state = self.state()
        with mock.patch.object(bridge, "MAX_ACKNOWLEDGED_JOB_IDS", 3):
            ids = []
            for index in range(5):
                job = self.run_job(state, "echo " + str(index))
                self.assertTrue(state.acknowledge(job.job_id))
                ids.append(job.job_id)
            self.assertEqual(state.jobs, {})
            self.assertEqual(list(state.acknowledged_job_ids), ids[-3:])
            # Acknowledging a job the bridge no longer holds is a harmless no-op.
            self.assertTrue(state.acknowledge(ids[0]))

    def test_two_simultaneous_submissions_are_serialized(self):
        state = self.state()
        go = self.dir / "go"
        first = state.submit(f"gate {go}")
        with self.assertRaises(bridge.BridgeError) as caught:
            state.submit("echo two")
        self.assertEqual(caught.exception.error_type, "runner_busy")
        go.touch()
        self.wait_for(state, first.job_id)
        self.assertEqual(len(self.calls.read_text(encoding="utf-8").splitlines()), 1)

    def test_http_api_requires_token_and_retains_result_until_ack(self):
        state = self.state()
        server = bridge.ThreadingHTTPServer(("127.0.0.1", 0), bridge.make_handler(state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = "http://127.0.0.1:" + str(server.server_port)
        headers = {"Authorization": "Bearer " + "t" * 64}

        def call(path, **kwargs):
            with urlopen(Request(base + path, headers=headers, **kwargs), timeout=2) as response:
                return json.loads(response.read().decode())
        try:
            with self.assertRaises(HTTPError) as denied:
                urlopen(base + "/api/health", timeout=2)
            self.assertEqual(denied.exception.code, 401)
            denied.exception.close()
            job_id = call("/api/run", data=json.dumps({"command": "echo hello"}).encode(), method="POST")["job_id"]
            self.wait_for(state, job_id)
            result = call("/api/jobs/" + job_id)
            self.assertEqual((result["output"], result["exit_code"]), ("hello", 0))
            self.assertIsNotNone(state.get_job(job_id))
            self.assertTrue(call("/api/jobs/" + job_id + "/ack", method="POST")["acknowledged"])
            self.assertIsNone(state.get_job(job_id))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_a_command_status_equal_to_a_runner_failure_code_is_still_the_commands(self):
        state = self.state()
        for code in (2, 3, 4, 124):
            result = self.run_job(state, "status " + str(code))
            self.assertEqual((result.status, result.exit_code, result.error), ("completed", code, ""))
            self.assertEqual(result.output, "bye")
            state.acknowledge(result.job_id)

    def test_runner_failures_end_in_a_terminal_state_and_free_the_runner(self):
        state = self.state()
        expected = {
            "busy": ("aborted", "shell_busy", ""),
            "locked": ("aborted", "runner_busy", ""),
            "timeout": ("lost", "execution_timeout", "partial"),
            "noresult": ("lost", "no_result", ""),
            "bad": ("aborted", "runner_failed", ""),
        }
        for command, (status, error_type, output) in expected.items():
            result = self.run_job(state, command, status)
            self.assertEqual((result.error_type, result.output), (error_type, output), command)
            self.assertIn("kitty_run:", result.error)
            self.assertIsNone(result.exit_code)
            self.assertIsNone(state.active_job_id, command)

    def test_multiline_command_is_passed_unchanged(self):
        state = self.state()
        command = "cat <<'EOF'\n# a comment\n\tindented \"quoted\" \\ back\nEOF\n"
        result = self.run_job(state, command)
        self.assertEqual(self.last_call()["command"], command)
        self.assertEqual(result.output, command[:-1])

    def test_kitten_and_password_file_reach_the_runner(self):
        state = self.state(kitten_binary=sys.executable, kitty_password_file="/tmp/pw")
        self.run_job(state, "echo x")
        call = self.last_call()
        self.assertEqual(call["kitten"], shutil_which(sys.executable))
        self.assertEqual(call["password"], "/tmp/pw")

    def test_missing_script_aborts_without_sending(self):
        state = self.state(kitty_run_path=str(self.dir / "nowhere.py"))
        result = self.run_job(state, "echo x", "aborted")
        self.assertEqual(result.error_type, "runner_unavailable")
        self.assertFalse(self.calls.exists())
        self.assertIsNone(state.active_job_id)

    def test_release_stops_the_runner_process_and_frees_the_runner(self):
        state = self.state()
        job = state.submit("slow")
        deadline = time.monotonic() + 3
        while job.job_id not in state.procs and time.monotonic() < deadline:
            time.sleep(0.02)
        proc = state.procs[job.job_id]
        self.assertEqual(state.release(False), [job.job_id])
        self.assertEqual(state.get_job(job.job_id).status, "released")
        self.assertIsNone(state.active_job_id)
        proc.wait(timeout=3)
        self.assertEqual(state.get_job(job.job_id).status, "released")

    def test_restart_with_a_pending_job_releases_it_without_running_anything(self):
        bridge.write_json_private(self.dir / "pending.json", {
            "job_id": "00000000-0000-4000-8000-000000000003",
            "marker": "__CLAUDE_KITTY_DONE_" + "e" * 32,
            "window_id": 77,
            "created_at": time.time(),
        })
        state = self.state()
        job = state.get_job("00000000-0000-4000-8000-000000000003")
        self.assertEqual((job.status, job.error_type), ("lost", "recovered_after_restart"))
        self.assertIsNone(state.active_job_id)
        self.assertFalse((self.dir / "pending.json").exists())
        self.assertFalse(self.calls.exists())

    def two_tabs(self, **overrides):
        """Two activated windows (77 and 88) and a Kitty that lists them as two tabs."""
        class TwoTabs:
            def resolve_window(self):
                return {"id": 0}

            def describe_windows(self):
                return {
                    window_id: {"os_window": 1, "os_windows": 1, "tab": tab, "title": title,
                                "cwd": str(Path.home() / "work"), "at_prompt": True}
                    for window_id, tab, title in ((88, 2, "logs"), (77, 1, "~/work"))
                }

        path = self.dir / "active.json"
        path.unlink()
        for window_id in (88, 77):
            bridge.write_activation(path, window_id, "/tmp/fake-kitty.sock", os.getpid())
        state = bridge.BridgeState(self.config(**overrides), "t" * 64, self.pending, client=TwoTabs())
        return state, {item["window_id"]: item["id"] for item in state.targets()}

    def test_activating_a_second_tab_keeps_the_first_and_lists_both_in_tab_order(self):
        state, _ids = self.two_tabs()
        self.assertEqual([(item["window_id"], item["label"], item["busy"]) for item in state.targets()],
                         [(77, "Tab 1: ~/work (#77)", False), (88, "Tab 2: logs — ~/work (#88)", False)])
        path = self.dir / "active.json"
        self.assertEqual(bridge.write_activation(path, 77, "/tmp/fake-kitty.sock", os.getpid()), 2)  # again: no duplicate
        self.assertEqual(state.health()["activation"]["targets"], 2)

    def test_with_two_tabs_the_command_goes_only_where_it_was_sent(self):
        state, ids = self.two_tabs()
        for target, error in ((None, "target_required"), ("0" * 16, "target_missing")):
            with self.assertRaises(bridge.BridgeError) as caught:
                state.submit("echo hi", target)
            self.assertEqual(caught.exception.error_type, error)
        self.assertFalse(self.calls.exists())
        for window_id in (88, 77):
            job = state.submit("echo hi", ids[window_id])
            self.wait_for(state, job.job_id)
            argv = self.last_call()["argv"]
            self.assertEqual(argv[argv.index("--window") + 1], str(window_id))

    def test_tabs_run_in_parallel_and_each_is_reserved_and_released_on_its_own(self):
        state, ids = self.two_tabs()
        go = self.dir / "go"
        first = state.submit(f"gate {go}", ids[77])
        second = state.submit("slow", ids[88])
        with self.assertRaises(bridge.BridgeError) as caught:
            state.submit("echo again", ids[77])
        self.assertEqual(caught.exception.error_type, "runner_busy")
        self.assertEqual([item["busy"] for item in state.targets()], [True, True])
        records = json.loads(self.pending.read_text(encoding="utf-8"))["jobs"]
        self.assertEqual({record["job_id"] for record in records}, {first.job_id, second.job_id})
        self.assertEqual(len(state.health()["active_jobs"]), 2)

        self.assertEqual(state.release(False, ids[88]), [second.job_id])
        records = json.loads(self.pending.read_text(encoding="utf-8"))["jobs"]
        self.assertEqual([record["job_id"] for record in records], [first.job_id])
        go.touch()
        self.wait_for(state, first.job_id)
        self.assertEqual(state.active, {})
        self.assertFalse(self.pending.exists())

    def test_runner_off_in_one_tab_leaves_the_others(self):
        state, _ids = self.two_tabs()
        environment = {"KITTY_WINDOW_ID": "77", "KITTY_LISTEN_ON": "unix:/tmp/fake-kitty.sock"}
        with mock.patch.dict(os.environ, environment), mock.patch("builtins.print"):
            bridge.deactivate(self.dir / "config.json")
            bridge.deactivate(self.dir / "config.json")  # a tab that is not activated changes nothing
        self.assertEqual([item["window_id"] for item in state.targets()], [88])
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch("builtins.print"):
            bridge.deactivate(self.dir / "config.json")  # outside Kitty: every tab
        self.assertEqual(state.targets(), [])

    def test_a_record_written_before_the_update_still_works_and_a_closed_tab_disappears(self):
        state = self.state()  # setUp wrote the single-record format
        self.assertEqual(self.run_job(state, "echo old").output, "old")
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        path = self.dir / "active.json"
        [record] = bridge.read_activations(path)
        bridge.write_json_private(path, {"targets": [record, {**record, "window_id": 88, "shell_pid": dead.pid}]})
        self.assertEqual([item["window_id"] for item in bridge.read_activations(path)], [77])
        self.assertEqual(self.run_job(state, "echo still").output, "still")  # one live tab: no choice needed

    def test_restart_with_two_pending_jobs_marks_both_lost(self):
        records = [{"job_id": f"00000000-0000-4000-8000-00000000000{n}", "marker": "__CLAUDE_KITTY_DONE_" + "e" * 32,
                    "window_id": n, "created_at": time.time()} for n in (1, 2)]
        bridge.write_json_private(self.pending, {"jobs": records})
        state = self.state()
        self.assertEqual([state.get_job(record["job_id"]).status for record in records], ["lost", "lost"])
        self.assertFalse(self.pending.exists())
        bridge.write_json_private(self.pending, {"jobs": [records[0], {"job_id": "x"}]})
        with self.assertRaises(bridge.BridgeError):
            self.state()

    def test_http_api_lists_tabs_and_runs_in_the_chosen_one(self):
        state, ids = self.two_tabs()
        server = bridge.ThreadingHTTPServer(("127.0.0.1", 0), bridge.make_handler(state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = "http://127.0.0.1:" + str(server.server_port)
        headers = {"Authorization": "Bearer " + "t" * 64}

        def call(path, body=None):
            data = None if body is None else json.dumps(body).encode()
            with urlopen(Request(base + path, headers=headers, data=data), timeout=2) as response:
                return json.loads(response.read().decode())

        def refused(path, body):
            with self.assertRaises(HTTPError) as caught:
                call(path, body)
            error = json.loads(caught.exception.read())["error"]
            caught.exception.close()
            return error

        try:
            self.assertEqual([item["window_id"] for item in call("/api/targets")["targets"]], [77, 88])
            self.assertEqual(refused("/api/run", {"command": "echo hi"}), "target_required")
            self.assertEqual(refused("/api/run", {"command": "echo hi", "window": 88}), "invalid_request")
            job_id = call("/api/run", {"command": "echo hi", "target": ids[88]})["job_id"]
            self.wait_for(state, job_id)
            self.assertEqual(call("/api/release", {"force": False, "target": ids[88]})["released"], None)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_interpret_handles_a_killed_runner_and_output_limits(self):
        killed = bridge.interpret_kitty_run(-9, b"", b"", 1000)
        self.assertEqual((killed["status"], killed["error_type"]), ("lost", "runner_stopped"))
        big = bridge.interpret_kitty_run(0, ("я" * 1000).encode(), b"", 100)
        self.assertEqual((big["status"], big["truncated"]), ("completed", True))
        self.assertEqual(bridge.interpret_kitty_run(0, b"a\n\n", b"", 100)["output"], "a\n")


def shutil_which(path):
    import shutil
    return shutil.which(path)


if __name__ == "__main__":
    unittest.main()
