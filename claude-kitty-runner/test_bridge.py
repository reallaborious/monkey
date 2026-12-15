import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


class FakeKitty:
    def __init__(self, output_factory=None, gate=None):
        self.output = ""
        self.output_factory = output_factory or (lambda marker, wrapper: "\n" + marker + ":0\n")
        self.gate = gate
        self.sent = []

    def resolve_window(self):
        return {"id": 77, "cmdline": ["bash"]}

    def window_info(self, window_id):
        return self.resolve_window()

    def send(self, window_id, wrapper):
        self.sent.append((window_id, wrapper))
        marker = re.search(r"__CLAUDE_KITTY_DONE_[0-9a-f]{32}", wrapper).group(0)
        if self.gate:
            self.gate.wait(timeout=2)
        # The real shell prints this job's start marker before the command output.
        self.output = "\n" + bridge.start_marker_for(marker) + "\n" + self.output_factory(marker, wrapper)

    def last_command_output(self, window_id):
        return self.output


class SlowFakeKitty(FakeKitty):
    def __init__(self):
        super().__init__()
        self.reads = 0

    def send(self, window_id, wrapper):
        self.sent.append((window_id, wrapper))
        self.marker = re.search(r"__CLAUDE_KITTY_DONE_[0-9a-f]{32}", wrapper).group(0)

    def last_command_output(self, window_id):
        self.reads += 1
        if self.reads >= 4:
            return bridge.start_marker_for(self.marker) + "\ndelayed result\n\n" + self.marker + ":0\n"
        return "previous output only\n"


class BridgeTests(unittest.TestCase):
    def config(self):
        # Start from the shipped defaults so new config keys do not break the tests.
        return {**bridge.default_config(), "timeout_seconds": 5, "poll_interval_seconds": 0.1}

    def activate(self, directory, **overrides):
        path = Path(directory) / "active.json"
        record = {
            "window_id": 77,
            "socket": "/tmp/fake-kitty.sock",
            "shell_pid": os.getpid(),
            "shell_start": bridge.process_start_ticks(os.getpid()),
            "activated_at": time.time(),
        }
        record.update(overrides)
        bridge.write_json_private(path, record)
        return path

    def wait_for(self, state, job_id, expected="completed", timeout=3):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            job = state.get_job(job_id)
            if job and job.status == expected:
                return job
            time.sleep(0.02)
        self.fail("job did not reach " + expected)

    def test_wrapper_preserves_quotes_backslashes_unicode_and_trailing_newlines(self):
        command = 'printf "%s" "Привет \\ world";\necho "second line"\n\n'
        marker = "__CLAUDE_KITTY_DONE_" + "a" * 32
        wrapper = bridge.build_shell_wrapper(command, marker)
        payload = re.search(r"printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d", wrapper).group(1)
        self.assertEqual(bridge.base64.b64decode(payload).decode("utf-8"), command)
        self.assertIn("eval ", wrapper)
        self.assertIn(marker, wrapper)
        self.assertNotIn(command, wrapper)

    def test_completion_marker_handles_multiline_output_and_nonzero_status(self):
        marker = "__CLAUDE_KITTY_DONE_" + "a" * 32
        parsed = bridge.parse_completion("first\nsecond\n\n" + marker + ":23\n", marker)
        self.assertEqual(parsed, ("first\nsecond\n", 23))

    def test_completion_marker_handles_no_output(self):
        marker = "__CLAUDE_KITTY_DONE_" + "b" * 32
        self.assertEqual(bridge.parse_completion("\n" + marker + ":0\n", marker), ("", 0))

    def test_previous_output_without_this_jobs_marker_is_not_accepted(self):
        marker = "__CLAUDE_KITTY_DONE_" + "c" * 32
        self.assertIsNone(bridge.parse_completion("old output\n__CLAUDE_KITTY_DONE_old:0", marker))

    def test_large_unicode_output_is_capped_without_invalid_utf8(self):
        clipped, truncated = bridge.limit_output("я" * 1000, 100)
        self.assertTrue(truncated)
        self.assertTrue(clipped.startswith("я"))
        clipped.encode("utf-8")

    def test_window_selection_is_explicit_and_rejects_missing_or_ambiguous_ids(self):
        class ListingClient(bridge.KittyClient):
            def __init__(self, listing, config):
                super().__init__(config, "/tmp/fake-kitty.sock", 77)
                self.listing = listing

            def _run(self, *_args, **_kwargs):
                return json.dumps(self.listing)

        config = self.config()
        listing = [{"tabs": [{"windows": [{"id": 77, "cmdline": ["/bin/bash", "-l"]}]}]}]
        self.assertEqual(ListingClient(listing, config).resolve_target(), (77, "bash"))
        with self.assertRaises(bridge.BridgeError):
            ListingClient([{"tabs": [{"windows": [{"id": 88, "cmdline": ["bash"]}]}]}], config).resolve_target()
        duplicate = [{"tabs": [{"windows": [
            {"id": 77, "cmdline": ["bash"]},
            {"id": 77, "cmdline": ["zsh"]},
        ]}]}]
        with self.assertRaises(bridge.BridgeError):
            ListingClient(duplicate, config).resolve_target()

    def test_unsupported_shell_is_rejected(self):
        with self.assertRaises(bridge.BridgeError):
            bridge.shell_from_window({"cmdline": ["/usr/bin/fish"]})

    def test_submit_without_activation_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            pending = Path(directory) / "pending.json"
            fake = FakeKitty()
            state = bridge.BridgeState(self.config(), "t" * 64, pending, client=fake)
            with self.assertRaises(bridge.BridgeError) as caught:
                state.submit("echo hi")
            self.assertEqual(caught.exception.error_type, "not_activated")
            self.assertEqual(fake.sent, [])
            self.assertFalse(pending.exists())
            self.assertIsNone(state.active_job_id)
            self.assertFalse(state.health()["activation"]["activated"])

    def test_deactivation_blocks_new_commands(self):
        with tempfile.TemporaryDirectory() as directory:
            active = self.activate(directory)
            fake = FakeKitty()
            state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
            self.assertTrue(state.health()["activation"]["activated"])
            first = state.submit("echo one")
            self.wait_for(state, first.job_id)
            self.assertTrue(state.acknowledge(first.job_id))
            self.assertTrue(bridge.clear_activation(active))
            with self.assertRaises(bridge.BridgeError) as caught:
                state.submit("echo two")
            self.assertEqual(caught.exception.error_type, "not_activated")
            self.assertEqual(len(fake.sent), 1)

    def test_deactivation_does_not_abandon_in_flight_job(self):
        with tempfile.TemporaryDirectory() as directory:
            active = self.activate(directory)
            gate = threading.Event()
            fake = FakeKitty(gate=gate)
            state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
            job = state.submit("echo one")
            bridge.clear_activation(active)
            gate.set()
            result = self.wait_for(state, job.job_id)
            self.assertEqual(result.exit_code, 0)
            self.assertIsNone(state.active_job_id)
            self.assertTrue(state.acknowledge(job.job_id))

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
            with self.subTest(overrides=overrides), tempfile.TemporaryDirectory() as directory:
                self.activate(directory, **overrides)
                fake = FakeKitty()
                state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
                with self.assertRaises(bridge.BridgeError) as caught:
                    state.submit("echo hi")
                self.assertEqual(caught.exception.error_type, expected)
                self.assertEqual(fake.sent, [])
        with tempfile.TemporaryDirectory() as directory:
            active = self.activate(directory)
            active.write_text("{not json", encoding="utf-8")
            with self.assertRaises(bridge.BridgeError) as caught:
                bridge.read_activation(active)
            self.assertEqual(caught.exception.error_type, "activation_invalid")
            active.write_text("[]", encoding="utf-8")
            with self.assertRaises(bridge.BridgeError) as caught:
                bridge.read_activation(active)
            self.assertEqual(caught.exception.error_type, "activation_invalid")

    def test_activation_roundtrip_and_dead_shell_refused_at_write(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "active.json"
            bridge.write_activation(path, 5, "/tmp/kitty-main-1", os.getpid())
            record = bridge.read_activation(path)
            self.assertEqual((record["window_id"], record["socket"], record["shell_pid"]), (5, "/tmp/kitty-main-1", os.getpid()))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertTrue(bridge.clear_activation(path))
            self.assertFalse(bridge.clear_activation(path))
            dead = subprocess.Popen([sys.executable, "-c", "pass"])
            dead.wait()
            with self.assertRaises(bridge.BridgeError):
                bridge.write_activation(path, 5, "/tmp/kitty-main-1", dead.pid)
            self.assertFalse(path.exists())

    def test_config_no_longer_needs_socket_or_window(self):
        config = self.config()
        bridge.validate_runtime_config(config)
        self.assertNotIn("window_id", bridge.default_config())
        self.assertNotIn("kitty_socket", bridge.default_config())

    def test_malformed_pending_state_blocks_startup_without_clearing_it(self):
        with tempfile.TemporaryDirectory() as directory:
            pending = Path(directory) / "pending.json"
            marker = "__CLAUDE_KITTY_DONE_" + "e" * 32
            # This parses as JSON but omits window_id, so it cannot prove the shell is idle.
            pending.write_text(json.dumps({
                "job_id": "00000000-0000-4000-8000-000000000003",
                "marker": marker,
                "created_at": time.time(),
            }), encoding="utf-8")
            fake = FakeKitty()

            with self.assertRaises(bridge.BridgeError) as caught:
                bridge.BridgeState(self.config(), "t" * 64, pending, client=fake)

            self.assertEqual(caught.exception.error_type, "pending_state")
            self.assertIn("window_id", str(caught.exception))
            self.assertIn("--clear-pending", str(caught.exception))
            self.assertTrue(pending.exists())
            self.assertEqual(fake.sent, [])

    def test_nul_in_command_is_rejected_before_sending(self):
        with tempfile.TemporaryDirectory() as directory:
            fake = FakeKitty()
            state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
            with self.assertRaises(bridge.BridgeError):
                state.submit("echo before\x00after")
            self.assertEqual(fake.sent, [])

    def test_job_captures_output_and_exit_status_until_acknowledged(self):
        with tempfile.TemporaryDirectory() as directory:
            self.activate(directory)
            pending = Path(directory) / "pending.json"
            fake = FakeKitty(lambda marker, wrapper: "hello\n\n" + marker + ":7\n")
            state = bridge.BridgeState(self.config(), "t" * 64, pending, client=fake)
            job = state.submit("echo hello")
            result = self.wait_for(state, job.job_id)
            self.assertEqual(result.output, "hello\n")
            self.assertEqual(result.exit_code, 7)
            self.assertEqual(len(fake.sent), 1)
            # A finished job frees the Runner at once; its result is kept until the ACK.
            self.assertFalse(pending.exists())
            self.assertIsNone(state.active_job_id)
            self.assertIs(state.get_job(job.job_id), result)
            self.assertTrue(state.acknowledge(job.job_id))
            self.assertIsNone(state.active_job_id)
            self.assertFalse(pending.exists())
            self.assertIsNone(state.get_job(job.job_id))
            self.assertTrue(state.acknowledge(job.job_id))

    def test_acknowledged_job_outputs_are_pruned_with_bounded_ack_history(self):
        with tempfile.TemporaryDirectory() as directory:
            self.activate(directory)
            pending = Path(directory) / "pending.json"
            fake = FakeKitty()
            state = bridge.BridgeState(self.config(), "t" * 64, pending, client=fake)
            first_job_id = None
            last_job_id = None

            for index in range(bridge.MAX_ACKNOWLEDGED_JOB_IDS + 3):
                job = state.submit("echo " + str(index))
                self.wait_for(state, job.job_id)
                self.assertTrue(state.acknowledge(job.job_id))
                self.assertIsNone(state.get_job(job.job_id))
                first_job_id = first_job_id or job.job_id
                last_job_id = job.job_id

            self.assertEqual(state.jobs, {})
            self.assertEqual(len(state.acknowledged_job_ids), bridge.MAX_ACKNOWLEDGED_JOB_IDS)
            self.assertNotIn(first_job_id, state.acknowledged_job_ids)
            self.assertIn(last_job_id, state.acknowledged_job_ids)
            # Acknowledging a job the bridge no longer holds is a harmless no-op.
            self.assertTrue(state.acknowledge(first_job_id))

    def test_long_running_job_waits_for_marker_instead_of_fixed_sleep(self):
        with tempfile.TemporaryDirectory() as directory:
            self.activate(directory)
            fake = SlowFakeKitty()
            state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
            job = state.submit("sleep 1")
            time.sleep(0.15)
            self.assertIn(state.get_job(job.job_id).status, {"dispatching", "running"})
            result = self.wait_for(state, job.job_id)
            self.assertEqual(result.output, "delayed result\n")
            self.assertGreaterEqual(fake.reads, 4)
            self.assertEqual(len(fake.sent), 1)

    def test_two_simultaneous_submissions_are_serialized(self):
        with tempfile.TemporaryDirectory() as directory:
            self.activate(directory)
            gate = threading.Event()
            fake = FakeKitty(gate=gate)
            state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
            first = state.submit("echo one")
            with self.assertRaises(bridge.BridgeError) as caught:
                state.submit("echo two")
            self.assertEqual(caught.exception.error_type, "runner_busy")
            gate.set()
            self.wait_for(state, first.job_id)
            self.assertEqual(len(fake.sent), 1)
            state.acknowledge(first.job_id)

    def test_restart_recovers_pending_job_without_resending(self):
        with tempfile.TemporaryDirectory() as directory:
            pending = Path(directory) / "pending.json"
            marker = "__CLAUDE_KITTY_DONE_" + "d" * 32
            bridge.write_json_private(pending, {
                "job_id": "00000000-0000-4000-8000-000000000002",
                "marker": marker,
                "window_id": 77,
                "created_at": time.time(),
            })
            fake = FakeKitty()
            # After a restart, the output is already in Kitty; recovery must only read it.
            fake.output = "recovered output\n\n" + marker + ":0\n"
            state = bridge.BridgeState(self.config(), "t" * 64, pending, client=fake)
            job = self.wait_for(state, "00000000-0000-4000-8000-000000000002")
            self.assertEqual(job.output, "recovered output\n")
            self.assertEqual(fake.sent, [])
            self.assertTrue(state.acknowledge(job.job_id))

    def test_http_api_requires_token_and_retains_result_until_ack(self):
        with tempfile.TemporaryDirectory() as directory:
            self.activate(directory)
            fake = FakeKitty(lambda marker, wrapper: "hello\n\n" + marker + ":0\n")
            state = bridge.BridgeState(self.config(), "t" * 64, Path(directory) / "pending.json", client=fake)
            server = bridge.ThreadingHTTPServer(("127.0.0.1", 0), bridge.make_handler(state))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = "http://127.0.0.1:" + str(server.server_port)
            token = "t" * 64
            headers = {"Authorization": "Bearer " + token}
            try:
                with self.assertRaises(HTTPError) as denied:
                    urlopen(base + "/api/health", timeout=2)
                self.assertEqual(denied.exception.code, 401)
                denied.exception.close()

                request = Request(
                    base + "/api/run",
                    data=json.dumps({"command": "echo hello"}).encode(),
                    headers={**headers, "Content-Type": "application/json"},
                    method="POST",
                )
                with urlopen(request, timeout=2) as response:
                    submitted = json.loads(response.read().decode())
                job_id = submitted["job_id"]
                result = None
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    request = Request(base + "/api/jobs/" + job_id, headers=headers)
                    with urlopen(request, timeout=2) as response:
                        result = json.loads(response.read().decode())
                    if result["status"] == "completed":
                        break
                    time.sleep(0.02)
                self.assertEqual(result["output"], "hello\n")
                self.assertEqual(result["exit_code"], 0)
                self.assertIsNone(state.active_job_id)
                self.assertIsNotNone(state.get_job(job_id))

                request = Request(base + "/api/jobs/" + job_id + "/ack", headers=headers, method="POST")
                with urlopen(request, timeout=2) as response:
                    ack = json.loads(response.read().decode())
                self.assertTrue(ack["acknowledged"])
                self.assertIsNone(state.get_job(job_id))
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
