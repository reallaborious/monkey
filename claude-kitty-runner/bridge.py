#!/usr/bin/env python3
"""Loopback-only bridge between Claude and one explicitly selected Kitty shell."""

from __future__ import annotations

import argparse
import base64
import hmac
import json
import math
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


APP_DIR = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "claude-kitty-runner"
DEFAULT_CONFIG = APP_DIR / "config.json"
DEFAULT_TOKEN = APP_DIR / "token"
DEFAULT_PENDING = APP_DIR / "pending.json"
DEFAULT_ACTIVE = APP_DIR / "active.json"
VERSION = "1.2.1"
MAX_ACKNOWLEDGED_JOB_IDS = 128
MAX_RETAINED_RESULTS = 64
# A job in one of these states no longer reserves the Runner.
TERMINAL_STATUSES = frozenset({"completed", "aborted", "lost", "released"})
RUNNERS = frozenset({"kitty_run", "legacy"})

SHELL_SNIPPET = """# >>> claude-kitty-runner >>>
# The bridge runs commands only in the Kitty window where claude-runner-on was run.
claude-runner-on() { python3 "$HOME/.local/lib/claude-kitty-runner/bridge.py" --activate --shell-pid "$$"; }
claude-runner-off() { python3 "$HOME/.local/lib/claude-kitty-runner/bridge.py" --deactivate; }
claude-runner-status() { python3 "$HOME/.local/lib/claude-kitty-runner/bridge.py" --status; }
# <<< claude-kitty-runner <<<
"""


class BridgeError(Exception):
    def __init__(self, message: str, error_type: str = "bridge_error", http_status: int = 500):
        super().__init__(message)
        self.error_type = error_type
        self.http_status = http_status


@dataclass
class Job:
    job_id: str
    marker: str
    window_id: int
    socket: str = ""
    status: str = "dispatching"
    output: str = ""
    exit_code: int | None = None
    output_truncated: bool = False
    error: str = ""
    error_type: str = ""
    cwd: str = ""
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    def as_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "status": self.status,
            "output": self.output,
            "exit_code": self.exit_code,
            "output_truncated": self.output_truncated,
            "error": self.error,
            "error_type": self.error_type,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


def default_config() -> dict[str, Any]:
    return {
        "host": "127.0.0.1",
        "port": 8765,
        "kitty_password_file": "",
        "kitten_binary": "kitten",
        "timeout_seconds": 300,
        "poll_interval_seconds": 0.25,
        "max_command_bytes": 65536,
        "max_output_bytes": 1000000,
        "window_shells": ["bash", "zsh"],
        # How a command reaches the shell. "kitty_run": kitty_run.py types it verbatim into a dedicated "claude"
        # window, so that window's history shows the real command. "legacy": the previous base64/eval wrapper typed
        # into the activated window itself (set this to roll back without reinstalling).
        "runner": "kitty_run",
        # Empty: kitty_run.py next to bridge.py (installed), else tools/kitty_run.py of the repository checkout.
        "kitty_run_path": "",
        # Where kitty_run.py creates its "claude" window when there is none: "vsplit" (side by side with the activated
        # window, vertical divider; switches that tab to kitty's splits layout), "tab" (its own tab), "os-window"
        # (its own OS window) or "window" (a pane in the active tab, placed by that tab's layout).
        "kitty_run_launch": "vsplit",
        # Refuse new commands while a program runs in the Runner window, and release a job
        # automatically when the shell is back at its prompt without the completion marker.
        # Needs Kitty shell integration (the at_prompt field of `kitten @ ls`).
        "prompt_check": True,
        "idle_confirm_seconds": 1.5,
        "start_grace_seconds": 5,
        "target_lost_seconds": 20,
        "result_ttl_seconds": 900,
    }


def write_json_private(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        os.chmod(path, 0o600)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def initialise(config_path: Path) -> tuple[Path, Path]:
    config_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    token_path = config_path.parent / "token"
    if not config_path.exists():
        write_json_private(config_path, default_config())
    if not token_path.exists():
        fd = os.open(token_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as stream:
            stream.write(secrets.token_urlsafe(48) + "\n")
    os.chmod(token_path, 0o600)
    return config_path, token_path


def load_config(config_path: Path) -> tuple[dict[str, Any], str, Path]:
    initialise(config_path)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    merged = default_config()
    merged.update(config)
    token_path = config_path.parent / "token"
    token = token_path.read_text(encoding="ascii").strip()
    if len(token) < 40:
        raise BridgeError("Bridge token file is invalid; run --init to regenerate it.", "configuration", 500)
    if merged["host"] != "127.0.0.1":
        raise BridgeError("The bridge may bind only to 127.0.0.1.", "configuration", 500)
    if not isinstance(merged["port"], int) or not 1 <= merged["port"] <= 65535:
        raise BridgeError("Invalid bridge port in config.json.", "configuration", 500)
    return merged, token, token_path


def validate_runtime_config(config: dict[str, Any]) -> None:
    for key, minimum, maximum in (
        ("timeout_seconds", 5, 1800),
        ("max_command_bytes", 1, 262144),
        ("max_output_bytes", 1024, 10000000),
    ):
        value = config.get(key)
        if type(value) is not int or not minimum <= value <= maximum:
            raise BridgeError(key + " must be an integer from " + str(minimum) + " to " + str(maximum) + ".", "configuration", 500)
    for key, minimum, maximum in (
        ("idle_confirm_seconds", 0.5, 30),
        ("start_grace_seconds", 1, 60),
        ("target_lost_seconds", 5, 600),
        ("result_ttl_seconds", 60, 86400),
    ):
        value = config.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not minimum <= value <= maximum:
            raise BridgeError(key + " must be a number from " + str(minimum) + " to " + str(maximum) + ".", "configuration", 500)
    if not isinstance(config.get("prompt_check"), bool):
        raise BridgeError("prompt_check must be true or false.", "configuration", 500)
    if config.get("runner") not in RUNNERS:
        raise BridgeError("runner must be one of: " + ", ".join(sorted(RUNNERS)) + ".", "configuration", 500)
    if not isinstance(config.get("kitty_run_path"), str):
        raise BridgeError("kitty_run_path must be a string.", "configuration", 500)
    if config.get("kitty_run_launch") not in ("vsplit", "tab", "window", "os-window"):
        raise BridgeError("kitty_run_launch must be one of: vsplit, tab, window, os-window.", "configuration", 500)
    password_file = str(config.get("kitty_password_file") or "")
    if password_file:
        try:
            permissions = Path(password_file).stat().st_mode & 0o777
        except OSError as exc:
            raise BridgeError("kitty_password_file is not readable: " + str(exc), "configuration", 500) from exc
        if permissions & 0o077:
            raise BridgeError("kitty_password_file must not be accessible by group or other users (chmod 600).", "configuration", 500)


def flatten_windows(listing: Any) -> list[dict[str, Any]]:
    windows: list[dict[str, Any]] = []
    if not isinstance(listing, list):
        raise BridgeError("Kitty ls returned an unexpected JSON structure.", "kitty_protocol", 502)
    for os_window in listing:
        if not isinstance(os_window, dict):
            continue
        for tab in os_window.get("tabs", []) or []:
            if not isinstance(tab, dict):
                continue
            for window in tab.get("windows", []) or []:
                if isinstance(window, dict):
                    windows.append(window)
    return windows


def shell_from_window(window: dict[str, Any]) -> str:
    command_line = window.get("cmdline", [])
    if isinstance(command_line, str):
        try:
            command_line = shlex.split(command_line)
        except ValueError:
            command_line = command_line.split()
    if not isinstance(command_line, list) or not command_line:
        raise BridgeError("Could not identify the target window's shell from Kitty ls.", "target_shell", 409)
    shell_candidates = [Path(str(part)).name for part in command_line]
    shell = next((candidate for candidate in shell_candidates if candidate in {"bash", "zsh"}), shell_candidates[0])
    if shell not in {"bash", "zsh"}:
        raise BridgeError(
            "The configured Claude Runner window must run an interactive bash or zsh shell; found: " + shell,
            "unsupported_shell",
            409,
        )
    return shell


def at_prompt_of(window: dict[str, Any] | None) -> bool | None:
    """True/False when Kitty reports whether the shell sits at a prompt, None when it does not."""
    if not isinstance(window, dict):
        return None
    value = window.get("at_prompt")
    return value if isinstance(value, bool) else None


def build_shell_wrapper(command: str, marker: str) -> str:
    encoded = base64.b64encode(command.encode("utf-8")).decode("ascii")
    prefix = "__claude_kitty_" + secrets.token_hex(8)
    errexit_var = prefix + "_errexit"
    status_var = prefix + "_status"
    # The payload is base64, so shell quoting is independent of the command's quotes,
    # backslashes, newlines, Unicode, substitutions, and other shell metacharacters.
    # eval executes in the existing interactive shell, preserving cwd and environment changes.
    payload_var = prefix + "_payload"
    return (
        "printf '\\n" + start_marker_for(marker) + "\\n'; "
        + errexit_var + "=0; "
        + "case $- in *e*) " + errexit_var + "=1; set +e;; esac; "
        + payload_var + "=\"$(printf '%s' '" + encoded + "' | base64 -d; printf x)\"; "
        + payload_var + "=${" + payload_var + "%x}; "
        + "eval \"$" + payload_var + "\"; "
        + status_var + "=$?; "
        + "if [ \"$" + errexit_var + "\" = 1 ]; then set -e; fi; "
        + "printf '\\n" + marker + ":%s\\n' \"$" + status_var + "\"; "
        + "unset " + errexit_var + " " + status_var + " " + payload_var + "\n"
    )


def start_marker_for(marker: str) -> str:
    return marker.replace("_DONE_", "_START_", 1)


def parse_completion(terminal_text: str, marker: str, require_start: bool = False) -> tuple[str, int] | None:
    end = re.search(r"(?m)^" + re.escape(marker) + r":(-?\d+)\r?$", terminal_text)
    if not end:
        return None
    head = terminal_text[:end.start()]
    # Keep only what this job printed. Scrollback returned by last_cmd_output can include
    # earlier commands when shell prompt marks are missing, so cut at this job's start marker.
    starts = list(re.finditer(r"(?m)^" + re.escape(start_marker_for(marker)) + r"\r?$", head))
    if starts:
        output = head[starts[-1].end():]
        if output.startswith("\n"):
            output = output[1:]
    elif require_start:
        return None
    else:
        output = head
    # The wrapper emits one separator newline immediately before the end marker.
    if output.endswith("\n"):
        output = output[:-1]
    if output.endswith("\r"):
        output = output[:-1]
    return output, int(end.group(1))


def limit_output(output: str, max_bytes: int) -> tuple[str, bool]:
    encoded = output.encode("utf-8")
    if len(encoded) <= max_bytes:
        return output, False
    clipped = encoded[:max_bytes].decode("utf-8", errors="ignore")
    return clipped + "\n[Kitty output truncated at configured byte limit]", True


def process_start_ticks(pid: int) -> str | None:
    """Return the process start time (clock ticks since boot) or None if the process is gone."""
    try:
        stat = Path("/proc/" + str(pid) + "/stat").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    # comm may contain spaces and parentheses; everything after the last ")" is fixed-format.
    tail = stat.rpartition(")")[2].split()
    if len(tail) < 20 or tail[0] == "Z":
        return None
    return tail[19]


def valid_socket_path(value: Any) -> bool:
    return isinstance(value, str) and value.startswith("/") and not value.startswith("unix:")


def write_activation(path: Path, window_id: int, socket_path: str, shell_pid: int) -> None:
    start = process_start_ticks(shell_pid)
    if start is None:
        raise BridgeError("Shell process " + str(shell_pid) + " does not exist.", "activation_stale", 409)
    write_json_private(path, {
        "window_id": window_id,
        "socket": socket_path,
        "shell_pid": shell_pid,
        "shell_start": start,
        "activated_at": time.time(),
    })


def clear_activation(path: Path) -> bool:
    try:
        path.unlink()
    except FileNotFoundError:
        return False
    return True


def read_activation(path: Path) -> dict[str, Any]:
    """Return the activation record or raise. Any doubt means not activated."""
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise BridgeError(
            "The Runner is not activated. Run claude-runner-on in the target Kitty window.",
            "not_activated",
            403,
        ) from None
    except (OSError, UnicodeDecodeError) as exc:
        raise BridgeError("active.json is unreadable; run claude-runner-on again.", "activation_invalid", 403) from exc
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BridgeError("active.json is not valid JSON; run claude-runner-on again.", "activation_invalid", 403) from exc
    activated_at = value.get("activated_at") if isinstance(value, dict) else None
    if (
        not isinstance(value, dict)
        or type(value.get("window_id")) is not int or value["window_id"] <= 0
        or not valid_socket_path(value.get("socket"))
        or type(value.get("shell_pid")) is not int or value["shell_pid"] <= 0
        or not isinstance(value.get("shell_start"), str) or not value["shell_start"]
        or isinstance(activated_at, bool) or not isinstance(activated_at, (int, float))
    ):
        raise BridgeError("active.json is malformed; run claude-runner-on again.", "activation_invalid", 403)
    if process_start_ticks(value["shell_pid"]) != value["shell_start"]:
        raise BridgeError(
            "The activated shell has exited. Run claude-runner-on in the target Kitty window.",
            "activation_stale",
            403,
        )
    return value


def kitty_run_script(config: dict[str, Any]) -> Path:
    """The kitty_run.py to use: the configured path, else the one installed next to bridge.py, else the checkout's."""
    configured = str(config.get("kitty_run_path") or "")
    if configured:
        return Path(configured).expanduser()
    here = Path(__file__).resolve()
    beside = here.with_name("kitty_run.py")
    return beside if beside.is_file() else here.parents[1] / "tools" / "kitty_run.py"


def kitty_run_environment(config: dict[str, Any]) -> dict[str, str]:
    env = dict(os.environ)
    kitten = shutil.which(str(config.get("kitten_binary") or "kitten"))
    if kitten:
        env["KITTY_RUN_KITTEN"] = kitten
    env["KITTY_RUN_LAUNCH"] = str(config.get("kitty_run_launch") or "vsplit")
    password_file = str(config.get("kitty_password_file") or "")
    if password_file:
        env["KITTY_RUN_PASSWORD_FILE"] = password_file
    return env


def interpret_kitty_run(returncode: int, stdout: bytes, stderr: bytes, max_bytes: int) -> dict[str, Any]:
    """Map one finished kitty_run.py to a job outcome.

    kitty_run.py writes to its own stderr only when it fails, and the command's output only to stdout, so a silent
    stderr means the exit status is the command's. Its own failure codes (2, 3, 4, 124) are then never mistaken for one.
    """
    output = stdout.decode("utf-8", errors="replace")
    if output.endswith("\n"):
        output = output[:-1]  # the shell's own newline after the last line
    limited, truncated = limit_output(output, max_bytes)
    message = stderr.decode("utf-8", errors="replace").strip()
    outcome: dict[str, Any] = {"output": limited, "truncated": truncated, "exit_code": None, "error": "", "error_type": ""}
    if returncode < 0:
        outcome.update(status="lost", error="kitty_run.py was stopped by signal " + str(-returncode) + ". The command may have run; it was not re-run.", error_type="runner_stopped")
    elif not message:
        outcome.update(status="completed", exit_code=returncode)
    elif returncode == 3:
        busy = "another kitty_run" in message
        outcome.update(status="aborted", error=message, error_type="runner_busy" if busy else "shell_busy")
    elif returncode == 124:
        outcome.update(status="lost", error=message + " The command was not re-run.", error_type="execution_timeout")
    elif returncode == 4:
        outcome.update(status="lost", error=message + " The command was not re-run.", error_type="no_result")
    else:
        outcome.update(status="aborted", error=message[:600], error_type="runner_failed")
    return outcome


class KittyClient:
    def __init__(self, config: dict[str, Any], socket_path: str, window_id: int):
        self.config = config
        self.socket = socket_path
        self.window_id = window_id
        self.kitten = str(config.get("kitten_binary") or "kitten")
        self.password_file = str(config.get("kitty_password_file") or "")

    def _run(self, action_args: list[str], input_data: bytes | None = None, timeout: float = 8.0) -> str:
        command = [self.kitten, "@", "--to", "unix:" + self.socket]
        if self.password_file:
            command += ["--password-file", self.password_file]
        command += action_args
        try:
            completed = subprocess.run(
                command,
                input=input_data,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout,
                check=False,
            )
        except FileNotFoundError as exc:
            raise BridgeError("Kitty's kitten executable was not found: " + self.kitten, "kitty_unavailable", 503) from exc
        except subprocess.TimeoutExpired as exc:
            raise BridgeError("Kitty remote-control request timed out.", "kitty_communication", 502) from exc
        except OSError as exc:
            raise BridgeError("Could not communicate with Kitty: " + str(exc), "kitty_communication", 502) from exc
        if completed.returncode != 0:
            detail = completed.stderr.decode("utf-8", errors="replace").strip()
            raise BridgeError(
                "Kitty remote-control command failed" + (": " + detail[:500] if detail else "."),
                "kitty_communication",
                502,
            )
        return completed.stdout.decode("utf-8", errors="replace")

    def _listing(self) -> list[dict[str, Any]]:
        try:
            listing = json.loads(self._run(["ls"], timeout=8))
        except json.JSONDecodeError as exc:
            raise BridgeError("Kitty ls returned invalid JSON.", "kitty_protocol", 502) from exc
        return flatten_windows(listing)

    def window_info(self, window_id: int) -> dict[str, Any] | None:
        """Return the window's `ls` record, or None when the window no longer exists."""
        for window in self._listing():
            if str(window.get("id", "")) == str(window_id):
                return window
        return None

    def resolve_window(self) -> dict[str, Any]:
        matches = [window for window in self._listing() if str(window.get("id", "")) == str(self.window_id)]
        if not matches:
            raise BridgeError(
                "Activated Kitty window ID " + str(self.window_id) + " was not found. No window was selected as a fallback.",
                "target_missing",
                503,
            )
        if len(matches) != 1:
            raise BridgeError("Activated Kitty window ID is not unique.", "target_ambiguous", 409)
        return matches[0]

    def resolve_target(self) -> tuple[int, str]:
        window = self.resolve_window()
        return int(window["id"]), shell_from_window(window)

    def send(self, window_id: int, wrapper: str) -> None:
        # --stdin avoids putting command text in process arguments or logs.
        self._run(
            ["send-text", "--match", "id:" + str(window_id), "--stdin"],
            input_data=wrapper.encode("utf-8"),
            timeout=10,
        )

    def last_command_output(self, window_id: int) -> str:
        return self._run(
            ["get-text", "--match", "id:" + str(window_id), "--extent", "last_cmd_output"],
            timeout=8,
        )


class BridgeState:
    def __init__(
        self,
        config: dict[str, Any],
        token: str,
        pending_path: Path,
        client: KittyClient | None = None,
        activation_path: Path | None = None,
    ):
        self.config = config
        self.token = token
        self.pending_path = pending_path
        self.activation_path = activation_path or pending_path.parent / "active.json"
        self.lock = threading.RLock()
        # In-flight job plus finished jobs whose result has not been acknowledged or expired.
        self.jobs: dict[str, Job] = {}
        # Retain only bounded ACK tombstones, never acknowledged job output.
        self.acknowledged_job_ids: dict[str, None] = {}
        # The Runner is reserved only while this job is in flight. Finished jobs never reserve it.
        self.active_job_id: str | None = None
        # Tests inject a fake client; production builds one per job from the activation record.
        self._injected_client = client
        # kitty_run.py processes of in-flight jobs, so a release can stop one.
        self.procs: dict[str, subprocess.Popen] = {}
        self.pending = self._read_pending()
        if self.pending:
            self._recover(self.pending)

    def _client_for(self, socket_path: str, window_id: int) -> KittyClient:
        if self._injected_client is not None:
            return self._injected_client
        if not socket_path:
            raise BridgeError("No Kitty socket is recorded for this job.", "kitty_configuration", 503)
        return KittyClient(self.config, socket_path, window_id)

    def _recovery_socket(self, pending: dict[str, Any]) -> str:
        stored = pending.get("socket")
        if isinstance(stored, str) and stored:
            return stored
        try:
            activation = read_activation(self.activation_path)
        except BridgeError:
            return ""
        return activation["socket"] if activation["window_id"] == int(pending["window_id"]) else ""

    def _recover(self, pending: dict[str, Any]) -> None:
        recovered = Job(
            job_id=pending["job_id"],
            marker=pending["marker"],
            window_id=int(pending["window_id"]),
            socket=self._recovery_socket(pending),
            status="uncertain",
            error="Bridge restarted while this command was in flight. It will not be sent again.",
            error_type="recovered_after_restart",
            created_at=float(pending.get("created_at", time.time())),
        )
        with self.lock:
            self.jobs[recovered.job_id] = recovered
            self.active_job_id = recovered.job_id
        if self.config["runner"] == "kitty_run":
            # kitty_run.py ran as a child of the old service and is gone with it; there is no marker to look for.
            self._finish(
                recovered,
                "lost",
                error="The bridge restarted while this command was in flight. It may still be running in the claude window; it was not re-run.",
                error_type="recovered_after_restart",
            )
            return
        # A job whose Kitty instance is gone can never be observed again: release it at once
        # instead of reserving the Runner across restarts. The command is never re-sent.
        if self._injected_client is None and not (recovered.socket and Path(recovered.socket).exists()):
            self._finish(
                recovered,
                "lost",
                error="The Kitty socket of the interrupted job no longer exists (Kitty restarted). The command was not re-run.",
                error_type="target_lost",
            )
            return
        self._start_watcher(recovered, command=None)

    def _read_pending(self) -> dict[str, Any] | None:
        try:
            raw = self.pending_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        except (OSError, UnicodeDecodeError) as exc:
            raise BridgeError(
                "pending.json is unreadable. No command will be accepted. Inspect the file and Runner shell; "
                "after confirming the shell is idle, stop the service and use --clear-pending.",
                "pending_state",
                500,
            ) from exc

        try:
            value = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise BridgeError(
                "pending.json is not valid JSON. No command will be accepted. Inspect the file and Runner shell; "
                "after confirming the shell is idle, stop the service and use --clear-pending.",
                "pending_state",
                500,
            ) from exc

        if not isinstance(value, dict):
            raise BridgeError(
                "pending.json must contain a JSON object. No command will be accepted; inspect the Runner shell "
                "and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        required = ("job_id", "marker", "window_id", "created_at")
        missing = [key for key in required if key not in value]
        if missing:
            raise BridgeError(
                "pending.json is missing required field(s): " + ", ".join(missing)
                + ". No command will be accepted; inspect the Runner shell and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        job_id = value["job_id"]
        try:
            canonical_job_id = str(uuid.UUID(job_id)) if isinstance(job_id, str) else ""
        except (ValueError, AttributeError):
            canonical_job_id = ""
        if not canonical_job_id or canonical_job_id != job_id:
            raise BridgeError(
                "pending.json contains an invalid job_id. No command will be accepted; inspect the Runner shell "
                "and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        marker = value["marker"]
        if not isinstance(marker, str) or not re.fullmatch(r"__CLAUDE_KITTY_DONE_[0-9a-f]{32}", marker):
            raise BridgeError(
                "pending.json contains an invalid completion marker. No command will be accepted; inspect the Runner shell "
                "and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        window_id = value["window_id"]
        if type(window_id) is not int or window_id <= 0:
            raise BridgeError(
                "pending.json contains an invalid Kitty window ID. No command will be accepted; inspect the Runner shell "
                "and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        created_at = value["created_at"]
        try:
            created_at_number = float(created_at)
        except (TypeError, ValueError, OverflowError):
            created_at_number = float("nan")
        if isinstance(created_at, bool) or not isinstance(created_at, (int, float)) or not math.isfinite(created_at_number):
            raise BridgeError(
                "pending.json contains an invalid created_at timestamp. No command will be accepted; inspect the Runner shell "
                "and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        if "socket" in value and not (isinstance(value["socket"], str) and (not value["socket"] or valid_socket_path(value["socket"]))):
            raise BridgeError(
                "pending.json contains an invalid Kitty socket. No command will be accepted; inspect the Runner shell "
                "and use --clear-pending only after confirming it is idle.",
                "pending_state",
                500,
            )

        value["created_at"] = created_at_number
        return value

    def _write_pending(self, job: Job) -> None:
        write_json_private(self.pending_path, {
            "job_id": job.job_id,
            "marker": job.marker,
            "window_id": job.window_id,
            "socket": job.socket,
            "created_at": job.created_at,
        })

    def _raise_if_busy(self) -> None:
        if self.active_job_id:
            active = self.jobs.get(self.active_job_id)
            status = active.status if active else "unknown"
            raise BridgeError(
                "The Claude Runner shell is reserved by job " + self.active_job_id + " (" + status + "). "
                "If nothing is running, release it: Violentmonkey menu > Release stuck Kitty job, or bridge.py --release.",
                "runner_busy",
                409,
            )

    def submit(self, command: str) -> Job:
        if not isinstance(command, str) or not command.strip():
            raise BridgeError("Command must be a non-empty string.", "invalid_command", 400)
        if "\x00" in command:
            raise BridgeError("Shell commands cannot contain NUL characters.", "invalid_command", 400)
        if len(command.encode("utf-8")) > int(self.config["max_command_bytes"]):
            raise BridgeError("Command exceeds max_command_bytes.", "command_too_large", 413)

        # Fail closed unless the Runner shell was explicitly activated and is still alive.
        activation = read_activation(self.activation_path)
        # Report a held Runner before probing Kitty: a busy shell is then the expected state.
        with self.lock:
            self._raise_if_busy()
        # Resolve and validate the activated window before reserving or sending anything.
        client = self._client_for(activation["socket"], activation["window_id"])
        window = client.resolve_window()
        legacy = self.config["runner"] == "legacy"
        if legacy:
            shell_from_window(window)
        window_id = int(window["id"])
        if legacy and self.config["prompt_check"] and at_prompt_of(window) is False:
            # Right after a job ends the prompt may not be redrawn yet; allow a short settle time.
            settle_deadline = time.monotonic() + 2.0
            while at_prompt_of(window) is False and time.monotonic() < settle_deadline:
                time.sleep(0.2)
                window = client.window_info(window_id) or window
            if at_prompt_of(window) is False:
                raise BridgeError(
                    "The Runner shell is not at a prompt (a program is running in that window). "
                    "Quit it, then retry; nothing was sent.",
                    "shell_busy",
                    409,
                )
        with self.lock:
            self._raise_if_busy()
            current = read_activation(self.activation_path)
            if current["window_id"] != activation["window_id"] or current["socket"] != activation["socket"]:
                raise BridgeError("Runner activation changed during submission; retry.", "activation_changed", 409)
            job_id = str(uuid.uuid4())
            marker = "__CLAUDE_KITTY_DONE_" + secrets.token_hex(16)
            job = Job(job_id=job_id, marker=marker, window_id=window_id, socket=activation["socket"], cwd=str(window.get("cwd") or ""))
            # Persist only a random job ID, marker and window ID, never the command or output.
            self._write_pending(job)
            self.jobs[job_id] = job
            self.active_job_id = job_id
            self._start_watcher(job, command=command)
            return job

    def _start_watcher(self, job: Job, command: str | None) -> None:
        thread = threading.Thread(
            target=self._watch,
            args=(job, command),
            name="kitty-job-" + job.job_id[:8],
            daemon=True,
        )
        thread.start()

    def _set_uncertain(self, job: Job, error: str, error_type: str) -> None:
        with self.lock:
            if job.status in TERMINAL_STATUSES:
                return
            job.status = "uncertain"
            job.error = error
            job.error_type = error_type
            job.updated_at = time.time()

    def _purge_results_locked(self) -> None:
        now = time.time()
        ttl = float(self.config["result_ttl_seconds"])
        finished = [job for job in self.jobs.values() if job.status in TERMINAL_STATUSES]
        for job in finished:
            if now - job.updated_at > ttl:
                self.jobs.pop(job.job_id, None)
        finished = [job for job in self.jobs.values() if job.status in TERMINAL_STATUSES]
        excess = len(finished) - MAX_RETAINED_RESULTS
        if excess > 0:
            for job in sorted(finished, key=lambda item: item.updated_at)[:excess]:
                self.jobs.pop(job.job_id, None)

    def _finish(
        self,
        job: Job,
        status: str,
        *,
        output: str | None = None,
        exit_code: int | None = None,
        truncated: bool | None = None,
        error: str = "",
        error_type: str = "",
    ) -> bool:
        """Move a job to a terminal state and release the Runner. Idempotent; the command is never re-sent."""
        with self.lock:
            if job.status in TERMINAL_STATUSES:
                return False
            job.status = status
            if output is not None:
                job.output = output
            if exit_code is not None:
                job.exit_code = exit_code
            if truncated is not None:
                job.output_truncated = truncated
            job.error = error
            job.error_type = error_type
            job.updated_at = time.time()
            if self.active_job_id == job.job_id:
                self.active_job_id = None
                # pending.json marks an in-flight job only; a finished job must not survive a restart.
                try:
                    self.pending_path.unlink()
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    job.error = (job.error + " " if job.error else "") + "Could not remove pending state: " + str(exc)
            self._purge_results_locked()
            return True

    def _try_complete(self, job: Job, require_start: bool) -> bool:
        output = self._client_for(job.socket, job.window_id).last_command_output(job.window_id)
        completion = parse_completion(output, job.marker, require_start=require_start)
        partial = False
        if completion is None and require_start:
            # The end marker is unique to this job, so it proves completion even when the start
            # marker scrolled out of Kitty's buffer or was cleared. The output is then incomplete.
            completion = parse_completion(output, job.marker, require_start=False)
            partial = completion is not None
        if completion is None:
            return False
        raw_output, exit_code = completion
        if partial:
            raw_output = "[start marker lost; output may be incomplete]\n" + raw_output
        limited, truncated = limit_output(raw_output, int(self.config["max_output_bytes"]))
        self._finish(job, "completed", output=limited, exit_code=exit_code, truncated=truncated or partial)
        return True

    def _runner_shell_gone(self, job: Job) -> bool:
        try:
            value = json.loads(self.activation_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        if not isinstance(value, dict) or value.get("window_id") != job.window_id or value.get("socket") != job.socket:
            return False
        pid = value.get("shell_pid")
        start = value.get("shell_start")
        return type(pid) is int and isinstance(start, str) and process_start_ticks(pid) != start

    def _probe(self, job: Job, ctx: dict[str, Any], now: float, require_start: bool) -> bool:
        """Check the Runner window. Returns True when the job reached a terminal state."""
        if self._runner_shell_gone(job):
            self._finish(job, "lost", error="The Runner shell exited. The command was not re-run.", error_type="target_lost")
            return True
        try:
            info = self._client_for(job.socket, job.window_id).window_info(job.window_id)
        except BridgeError:
            info = None
        if info is None:
            if ctx["unreachable_since"] is None:
                ctx["unreachable_since"] = now
            if now - ctx["unreachable_since"] >= float(self.config["target_lost_seconds"]):
                self._finish(
                    job,
                    "lost",
                    error="The Runner window is no longer reachable (Kitty closed or the shell exited). The command was not re-run.",
                    error_type="target_lost",
                )
                return True
            return False
        ctx["unreachable_since"] = None
        prompt = at_prompt_of(info)
        if prompt is False:
            ctx["seen_busy"] = True
            ctx["idle_since"] = None
            return False
        if prompt is not True:
            return False
        if not ctx["seen_busy"] and now - ctx["started"] < float(self.config["start_grace_seconds"]):
            return False
        if ctx["idle_since"] is None:
            ctx["idle_since"] = now
        if now - ctx["idle_since"] < float(self.config["idle_confirm_seconds"]):
            return False
        # The shell is idle. Look once more for the marker before declaring the job lost.
        try:
            if self._try_complete(job, require_start):
                return True
        except BridgeError:
            return False
        self._finish(
            job,
            "aborted",
            error=(
                "The shell is back at its prompt but the completion marker was never seen "
                "(command interrupted, e.g. Ctrl-C, never started, or marker lost). "
                "The Runner was released; the command was not re-run."
            ),
            error_type="interrupted",
        )
        return True

    def _run_with_kitty_run(self, job: Job, command: str) -> None:
        script = kitty_run_script(self.config)
        if not script.is_file():
            self._finish(job, "aborted", error="kitty_run.py was not found at " + str(script) + ". Nothing was sent.", error_type="runner_unavailable")
            return
        timeout = int(self.config["timeout_seconds"])
        argv = [sys.executable, "-I", str(script), "--to", "unix:" + job.socket, "--keep-cwd", "--stdin", "-t", str(timeout)]
        if job.cwd and os.path.isdir(job.cwd):
            argv += ["-C", job.cwd]
        env = kitty_run_environment(self.config)
        env["KITTY_RUN_BESIDE"] = str(job.window_id)
        try:
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
        except OSError as exc:
            self._finish(job, "aborted", error="Could not start kitty_run.py: " + str(exc) + ". Nothing was sent.", error_type="runner_unavailable")
            return
        with self.lock:
            self.procs[job.job_id] = proc
            if job.status not in TERMINAL_STATUSES:
                job.status = "running"
                job.updated_at = time.time()
        try:
            # The command goes in through stdin, never through the process list.
            stdout, stderr = proc.communicate(command.encode("utf-8"), timeout=2 * timeout + 60)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            self._finish(job, "lost", error="kitty_run.py did not return in time and was stopped. The command may have run; it was not re-run.", error_type="runner_stopped")
            return
        finally:
            with self.lock:
                self.procs.pop(job.job_id, None)
        outcome = interpret_kitty_run(proc.returncode, stdout, stderr, int(self.config["max_output_bytes"]))
        self._finish(
            job,
            outcome["status"],
            output=outcome["output"],
            exit_code=outcome["exit_code"],
            truncated=outcome["truncated"],
            error=outcome["error"],
            error_type=outcome["error_type"],
        )

    def _watch(self, job: Job, command: str | None) -> None:
        try:
            if self.config["runner"] == "kitty_run":
                if command is not None:
                    self._run_with_kitty_run(job, command)
                return
            self._watch_inner(job, command)
        except Exception as exc:  # never leave the Runner reserved by a dead watcher thread
            self._finish(job, "lost", error="Internal watcher error: " + repr(exc)[:300], error_type="watcher_failed")

    def _watch_inner(self, job: Job, command: str | None) -> None:
        if command is not None:
            try:
                wrapper = build_shell_wrapper(command, job.marker)
                self._client_for(job.socket, job.window_id).send(job.window_id, wrapper)
                with self.lock:
                    if job.status not in TERMINAL_STATUSES:
                        job.status = "running"
                        job.error = ""
                        job.error_type = ""
                        job.updated_at = time.time()
            except BridgeError as exc:
                # A send-text transport error can occur after Kitty accepted the input.
                # Treat it as uncertain and keep watching; never retry the command.
                self._set_uncertain(job, str(exc), "kitty_communication")

        started = time.monotonic()
        deadline = started + int(self.config["timeout_seconds"])
        base_interval = max(0.1, min(float(self.config["poll_interval_seconds"]), 2.0))
        # Recovered jobs (command is None) may predate the start marker; new jobs always print it.
        require_start = command is not None
        # A recovered job was already running when the bridge stopped, so a prompt now means it ended.
        ctx: dict[str, Any] = {
            "started": started,
            "seen_busy": command is None,
            "idle_since": None,
            "unreachable_since": None,
        }
        last_probe = 0.0
        while True:
            with self.lock:
                if job.status in TERMINAL_STATUSES:
                    return
            now = time.monotonic()
            try:
                if self._try_complete(job, require_start):
                    return
                with self.lock:
                    if job.status == "uncertain" and job.error_type != "execution_timeout" and now < deadline:
                        job.status = "running"
                        job.error = ""
                        job.error_type = ""
                        job.updated_at = time.time()
            except BridgeError as exc:
                self._set_uncertain(job, str(exc), exc.error_type)

            if now - last_probe >= 1.0:
                last_probe = now
                if self._probe(job, ctx, now, require_start):
                    return

            if now >= deadline:
                # The shell may still be busy with a long command, so the Runner stays reserved;
                # the prompt probe above releases it as soon as the shell is idle again.
                self._set_uncertain(
                    job,
                    "Completion marker was not observed before the configured timeout. The command was not retried; the shell remains reserved.",
                    "execution_timeout",
                )
            elapsed = now - started
            interval = base_interval if elapsed < 10 else max(base_interval, 0.5) if elapsed < 60 else max(base_interval, 1.0)
            with self.lock:
                uncertain = job.status == "uncertain"
            time.sleep(max(1.0, interval) if uncertain else interval)

    def get_job(self, job_id: str) -> Job | None:
        with self.lock:
            self._purge_results_locked()
            return self.jobs.get(job_id)

    def acknowledge(self, job_id: str) -> bool:
        with self.lock:
            # The bounded tombstone preserves idempotency if the ACK response was lost,
            # without retaining the completed job or its potentially large output.
            if job_id in self.acknowledged_job_ids:
                return True
            job = self.jobs.get(job_id)
            if job is None:
                # Expired, or lost across a restart. Nothing is held for it, so this is a no-op.
                return True
            if job.status not in TERMINAL_STATUSES:
                return False
            self.jobs.pop(job_id, None)
            self.acknowledged_job_ids[job_id] = None
            if len(self.acknowledged_job_ids) > MAX_ACKNOWLEDGED_JOB_IDS:
                oldest_job_id = next(iter(self.acknowledged_job_ids))
                del self.acknowledged_job_ids[oldest_job_id]
            return True

    def release(self, force: bool) -> str | None:
        """Release the Runner from an in-flight job. Returns the released job ID, or None if none was held."""
        with self.lock:
            job = self.jobs.get(self.active_job_id) if self.active_job_id else None
        if job is None:
            return None
        if self.config["runner"] == "kitty_run":
            # Stopping kitty_run.py frees the Runner. The command itself keeps running in the claude window;
            # the next run is then refused as "window busy" until it ends.
            with self.lock:
                proc = self.procs.get(job.job_id)
            if proc is not None:
                proc.terminate()
        elif not force and self.config["prompt_check"]:
            try:
                info = self._client_for(job.socket, job.window_id).window_info(job.window_id)
            except BridgeError:
                info = None
            if info is not None and at_prompt_of(info) is False:
                raise BridgeError(
                    "The Runner shell is still running a command (not at a prompt). Quit it, "
                    "or release with force; after a forced release the next command is typed into that program.",
                    "shell_busy",
                    409,
                )
        self._finish(job, "released", error="Released manually.", error_type="released")
        return job.job_id

    def health(self) -> dict[str, Any]:
        with self.lock:
            self._purge_results_locked()
            active = self.jobs.get(self.active_job_id) if self.active_job_id else None
            retained = sum(1 for job in self.jobs.values() if job.status in TERMINAL_STATUSES)
            try:
                activation = {"activated": True, "window_id": read_activation(self.activation_path)["window_id"]}
            except BridgeError as exc:
                activation = {"activated": False, "reason": exc.error_type, "message": str(exc)}
            return {
                "ok": True,
                "version": VERSION,
                "runner": self.config["runner"],
                "configured": True,
                "activation": activation,
                "kitty_window_id": activation.get("window_id"),
                "active_job": active.as_dict() if active else None,
                "retained_results": retained,
            }


def make_handler(state: BridgeState):
    class Handler(BaseHTTPRequestHandler):
        server_version = "ClaudeKittyBridge/" + VERSION

        def log_message(self, _format: str, *_args: Any) -> None:
            # Do not log request bodies, tokens, command strings, or command output.
            return

        def _reply(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _authorized(self) -> bool:
            host = self.headers.get("Host", "").split(":", 1)[0].strip("[]").lower()
            if host not in {"127.0.0.1", "localhost"}:
                self._reply(403, {"error": "invalid_host", "message": "Only loopback Host headers are accepted."})
                return False
            if not self.client_address[0].startswith("127.") and self.client_address[0] != "::1":
                self._reply(403, {"error": "loopback_only", "message": "Only loopback clients are accepted."})
                return False
            authorization = self.headers.get("Authorization", "")
            if not authorization.startswith("Bearer "):
                self._reply(401, {"error": "unauthorized", "message": "Bearer token required."})
                return False
            supplied = authorization[7:].strip()
            if not hmac.compare_digest(supplied, state.token):
                self._reply(401, {"error": "unauthorized", "message": "Invalid bearer token."})
                return False
            return True

        def do_OPTIONS(self) -> None:
            # The userscript uses Violentmonkey's privileged request API; no general CORS access is exposed.
            self._reply(405, {"error": "method_not_allowed"})

        def do_GET(self) -> None:
            if not self._authorized():
                return
            if self.path == "/api/health":
                self._reply(200, state.health())
                return
            match = re.fullmatch(r"/api/jobs/([0-9a-fA-F-]{36})", self.path)
            if not match:
                self._reply(404, {"error": "not_found"})
                return
            job_id = match.group(1)
            job = state.get_job(job_id)
            if not job:
                try:
                    pending = state._read_pending()
                except BridgeError:
                    pending = None
                if pending and pending.get("job_id") == job_id:
                    # A recovered pending record is normally loaded during bridge startup.
                    self._reply(503, {"error": "job_recovery", "message": "Job recovery is still initializing."})
                    return
                self._reply(404, {"error": "job_not_found", "message": "Job is unknown; it was not re-executed."})
                return
            self._reply(200, job.as_dict())

        def do_POST(self) -> None:
            if not self._authorized():
                return
            ack_match = re.fullmatch(r"/api/jobs/([0-9a-fA-F-]{36})/ack", self.path)
            if ack_match:
                acknowledged = state.acknowledge(ack_match.group(1))
                if acknowledged:
                    self._reply(200, {"ok": True, "acknowledged": True})
                else:
                    self._reply(409, {"error": "job_not_complete", "message": "A job that is still in flight cannot be acknowledged."})
                return
            if self.path == "/api/release":
                try:
                    try:
                        length = int(self.headers.get("Content-Length", "0"))
                    except ValueError:
                        raise BridgeError("Invalid Content-Length.", "invalid_request", 400) from None
                    payload: Any = {}
                    if length > 0:
                        if length > 4096:
                            raise BridgeError("Invalid request body size.", "invalid_request", 413)
                        payload = json.loads(self.rfile.read(length).decode("utf-8"))
                    if (
                        not isinstance(payload, dict)
                        or not set(payload) <= {"force"}
                        or not isinstance(payload.get("force", False), bool)
                    ):
                        raise BridgeError("Request body may contain only a boolean force field.", "invalid_request", 400)
                    released = state.release(bool(payload.get("force", False)))
                    self._reply(200, {"ok": True, "released": released})
                except BridgeError as exc:
                    self._reply(exc.http_status, {"error": exc.error_type, "message": str(exc)})
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._reply(400, {"error": "invalid_json", "message": "Request body must be UTF-8 JSON."})
                return
            if self.path != "/api/run":
                self._reply(404, {"error": "not_found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > int(state.config["max_command_bytes"]) * 2:
                    raise BridgeError("Invalid request body size.", "invalid_request", 413)
                raw = self.rfile.read(length)
                payload = json.loads(raw.decode("utf-8"))
                if not isinstance(payload, dict) or set(payload) != {"command"}:
                    raise BridgeError("Request body must contain only a command field.", "invalid_request", 400)
                job = state.submit(payload["command"])
                self._reply(202, {"job_id": job.job_id, "status": job.status})
            except BridgeError as exc:
                self._reply(exc.http_status, {"error": exc.error_type, "message": str(exc)})
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._reply(400, {"error": "invalid_json", "message": "Request body must be UTF-8 JSON."})

    return Handler


def doctor(config_path: Path) -> int:
    try:
        config, token, token_path = load_config(config_path)
        validate_runtime_config(config)
    except BridgeError as exc:
        print(json.dumps({"ok": False, "error": exc.error_type, "message": str(exc)}, indent=2))
        print("No Kitty configuration was modified.")
        return 1
    print("Config:", config_path)
    print("Token:", token_path, "(mode 0600; do not paste into logs)")
    print("Bridge:", "http://127.0.0.1:" + str(config["port"]))
    script = kitty_run_script(config)
    print("Runner:", config["runner"] + (" (" + str(script) + (")" if script.is_file() else ", NOT FOUND)") if config["runner"] == "kitty_run" else ""))
    try:
        activation = read_activation(config_path.parent / "active.json")
        client = KittyClient(config, activation["socket"], activation["window_id"])
        window = client.resolve_window()
        shell = shell_from_window(window)
        prompt = at_prompt_of(window)
        print(json.dumps({
            "ok": True,
            "socket": activation["socket"],
            "window_id": int(window["id"]),
            "shell": shell,
            "at_prompt": prompt,
            "prompt_detection": (
                "available" if prompt is not None
                else "unavailable: busy-shell check and automatic release are inactive; use --release"
            ),
            "shell_integration": "not proven by ls; verify with the harmless marker probe before relying on output capture",
        }, indent=2))
        return 0
    except (BridgeError, json.JSONDecodeError) as exc:
        print(json.dumps({"ok": False, "error": getattr(exc, "error_type", "kitty_protocol"), "message": str(exc)}, indent=2))
        return 1


def activate(config_path: Path, shell_pid: int | None) -> int:
    try:
        config, _token, _token_path = load_config(config_path)
        validate_runtime_config(config)
        window_text = os.environ.get("KITTY_WINDOW_ID", "")
        listen = os.environ.get("KITTY_LISTEN_ON", "")
        if not (window_text.isascii() and window_text.isdigit()) or int(window_text) <= 0:
            raise BridgeError("KITTY_WINDOW_ID is not set. Run this inside the target Kitty window.", "not_in_kitty", 409)
        if not listen.startswith("unix:/"):
            raise BridgeError("KITTY_LISTEN_ON is not a unix:/ socket. Kitty remote control is not reachable from this shell.", "not_in_kitty", 409)
        socket_path = listen[len("unix:"):]
        pid = shell_pid if shell_pid is not None else os.getppid()
        window_id, shell = KittyClient(config, socket_path, int(window_text)).resolve_target()
        write_activation(config_path.parent / "active.json", window_id, socket_path, pid)
    except (BridgeError, json.JSONDecodeError) as exc:
        print("Activation failed:", str(exc))
        return 1
    print("Runner activated: Kitty window ID " + str(window_id) + " (" + shell + "), shell PID " + str(pid) + ".")
    print("Socket:", socket_path)
    print("Deactivate with claude-runner-off. Activation ends when this shell exits.")
    return 0


def deactivate(config_path: Path) -> int:
    if clear_activation(config_path.parent / "active.json"):
        print("Runner deactivated. A job already in flight is still tracked until it finishes or is released.")
    else:
        print("Runner was not activated.")
    return 0


def status(config_path: Path) -> int:
    try:
        activation = read_activation(config_path.parent / "active.json")
    except BridgeError as exc:
        print(json.dumps({"activated": False, "reason": exc.error_type, "message": str(exc)}, indent=2))
        return 1
    print(json.dumps({
        "activated": True,
        "window_id": activation["window_id"],
        "socket": activation["socket"],
        "shell_pid": activation["shell_pid"],
        "activated_at": activation["activated_at"],
    }, indent=2))
    return 0


def release_cli(config_path: Path, force: bool) -> int:
    """Ask the running service to release a held Runner. No service restart is needed."""
    try:
        config, token, _token_path = load_config(config_path)
    except (BridgeError, json.JSONDecodeError) as exc:
        print("Bridge configuration error:", str(exc))
        return 2
    request = urllib.request.Request(
        "http://127.0.0.1:" + str(config["port"]) + "/api/release",
        data=json.dumps({"force": force}).encode("utf-8"),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            print(response.read().decode("utf-8"))
            return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8", errors="replace"))
        return 1
    except (urllib.error.URLError, OSError) as exc:
        print("Bridge is not reachable: " + str(exc))
        return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Loopback Claude-to-Kitty command bridge")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--init", action="store_true", help="create config and a random token without overwriting existing files")
    group.add_argument("--show-token", action="store_true", help="print the local bridge token to the terminal")
    group.add_argument("--doctor", action="store_true", help="inspect configured Kitty socket and target window")
    group.add_argument("--clear-pending", action="store_true", help="clear a stale uncertain job after verifying the Runner shell is idle")
    group.add_argument("--serve", action="store_true", help="run the HTTP service")
    group.add_argument("--activate", action="store_true", help="activate the current Kitty window as the Runner (run inside that window)")
    group.add_argument("--deactivate", action="store_true", help="deactivate the Runner; new commands are refused")
    group.add_argument("--status", action="store_true", help="show whether the Runner is activated")
    group.add_argument("--release", action="store_true", help="release a Runner held by an unfinished job (service keeps running)")
    group.add_argument("--print-shell-snippet", action="store_true", help="print the bash/zsh functions for ~/.bashrc or ~/.zshrc")
    parser.add_argument("--shell-pid", type=int, default=None, help="PID of the shell being activated (used with --activate)")
    parser.add_argument("--force", action="store_true", help="with --release: release even if a program is still running in the Runner window")
    args = parser.parse_args()

    if args.print_shell_snippet:
        print(SHELL_SNIPPET, end="")
        return 0
    if args.activate:
        return activate(args.config, args.shell_pid)
    if args.deactivate:
        return deactivate(args.config)
    if args.status:
        return status(args.config)
    if args.release:
        return release_cli(args.config, args.force)

    if args.init:
        config_path, token_path = initialise(args.config)
        print("Created or preserved:", config_path)
        print("Created or preserved:", token_path)
        print("No existing Kitty configuration was changed.")
        return 0
    if args.show_token:
        _config_path, token_path = initialise(args.config)
        print(token_path.read_text(encoding="ascii").strip())
        return 0
    if args.clear_pending:
        pending = args.config.parent / "pending.json"
        if pending.exists():
            confirmation = input("Type YES only after verifying the Claude Runner shell is idle: ").strip()
            if confirmation != "YES":
                print("Pending state was not changed.")
                return 1
            print("Stop the systemd user service before clearing a pending job.")
            print("Run: systemctl --user stop claude-kitty-bridge.service")
            confirmation = input("Type YES only after verifying the Runner shell is idle: ").strip()
            if confirmation != "YES":
                print("Pending state was not changed.")
                return 1
            pending.unlink()
            print("Removed stale pending marker. Restart the service after checking config.")
        else:
            print("No pending job exists.")
        return 0
    if args.doctor:
        return doctor(args.config)

    try:
        config, token, _token_path = load_config(args.config)
        validate_runtime_config(config)
        state = BridgeState(config, token, args.config.parent / "pending.json")
    except (BridgeError, json.JSONDecodeError) as exc:
        print("Bridge configuration error:", str(exc))
        return 2

    server = ThreadingHTTPServer(("127.0.0.1", int(config["port"])), make_handler(state))
    server.daemon_threads = True
    print("Claude Kitty bridge listening on 127.0.0.1:" + str(config["port"]))
    print("Activation file:", state.activation_path)
    print("No commands are run unless the Runner is activated (claude-runner-on) and an authenticated POST /api/run is received.")
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
