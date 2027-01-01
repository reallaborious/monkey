#!/usr/bin/env python3
"""Loopback-only bridge between Claude or ChatGPT and explicitly activated Kitty shells."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import hmac
import json
import math
import os
import re
import secrets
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
VERSION = "1.2.4"
MAX_ACKNOWLEDGED_JOB_IDS = 128
MAX_RETAINED_RESULTS = 64
# A job in one of these states no longer reserves the Runner.
TERMINAL_STATUSES = frozenset({"completed", "aborted", "lost", "released"})

SHELL_SNIPPET = """# >>> claude-kitty-runner >>>
# The bridge runs commands only in Kitty tabs where claude-runner-on was run.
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
    shell_pid: int = 0
    target: str = ""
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
        "port": 18765,
        "kitty_password_file": "",
        "kitten_binary": "kitten",
        "timeout_seconds": 300,
        "max_command_bytes": 65536,
        "max_output_bytes": 1000000,
        # Empty: kitty_run.py next to bridge.py (installed), else tools/kitty_run.py of the repository checkout.
        "kitty_run_path": "",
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
    ttl = config.get("result_ttl_seconds")
    if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not 60 <= ttl <= 86400:
        raise BridgeError("result_ttl_seconds must be a number from 60 to 86400.", "configuration", 500)
    if not isinstance(config.get("kitty_run_path"), str):
        raise BridgeError("kitty_run_path must be a string.", "configuration", 500)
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


def shell_name(pid: int) -> str:
    try:
        return Path("/proc/" + str(pid) + "/comm").read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def valid_socket_path(value: Any) -> bool:
    return isinstance(value, str) and value.startswith("/") and not value.startswith("unix:")


def target_id(record: dict[str, Any]) -> str:
    """Opaque ID of one activated shell. It changes when Kitty reuses a window ID for another shell."""
    text = "\0".join((record["socket"], str(record["window_id"]), str(record["shell_pid"]), record["shell_start"]))
    return hashlib.sha256(text.encode("utf-8", "surrogateescape")).hexdigest()[:16]


@contextlib.contextmanager
def activation_lock(path: Path):
    """Serialise changes to active.json: claude-runner-on may run in two tabs at once."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path.with_name(path.name + ".lock"), os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def kept_activations(path: Path) -> list[dict[str, Any]]:
    """The records to carry over when active.json is rewritten. A missing or broken file starts afresh."""
    try:
        return read_activations(path)
    except BridgeError:
        return []


def write_activation(path: Path, window_id: int, socket_path: str, shell_pid: int) -> int:
    """Add or refresh one activated window. Return how many are activated."""
    start = process_start_ticks(shell_pid)
    if start is None:
        raise BridgeError("Shell process " + str(shell_pid) + " does not exist.", "activation_stale", 409)
    record = {
        "window_id": window_id,
        "socket": socket_path,
        "shell_pid": shell_pid,
        "shell_start": start,
        "activated_at": time.time(),
    }
    with activation_lock(path):
        others = [item for item in kept_activations(path) if (item["socket"], item["window_id"]) != (socket_path, window_id)]
        write_json_private(path, {"targets": others + [record]})
    return len(others) + 1


def clear_activation(path: Path, window: tuple[str, int] | None = None) -> bool:
    """Forget one window, given as (socket, window ID), or every window. Return whether anything changed."""
    with activation_lock(path):
        if window is not None:
            records = kept_activations(path)
            remaining = [item for item in records if (item["socket"], item["window_id"]) != window]
            if len(remaining) == len(records):
                return False
            if remaining:
                write_json_private(path, {"targets": remaining})
                return True
        try:
            path.unlink()
        except FileNotFoundError:
            return False
        return True


def valid_activation(value: Any) -> bool:
    activated_at = value.get("activated_at") if isinstance(value, dict) else None
    return not (
        not isinstance(value, dict)
        or type(value.get("window_id")) is not int or value["window_id"] <= 0
        or not valid_socket_path(value.get("socket"))
        or type(value.get("shell_pid")) is not int or value["shell_pid"] <= 0
        or not isinstance(value.get("shell_start"), str) or not value["shell_start"]
        or isinstance(activated_at, bool) or not isinstance(activated_at, (int, float))
    )


def read_activations(path: Path) -> list[dict[str, Any]]:
    """Return the activations whose shell still runs, oldest first, or raise. Any doubt means not activated."""
    not_activated = BridgeError(
        "The Runner is not activated. Run claude-runner-on in the target Kitty tab.",
        "not_activated",
        403,
    )
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise not_activated from None
    except (OSError, UnicodeDecodeError) as exc:
        raise BridgeError("active.json is unreadable; run claude-runner-on again.", "activation_invalid", 403) from exc
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BridgeError("active.json is not valid JSON; run claude-runner-on again.", "activation_invalid", 403) from exc
    # Before 1.2.3 the file held a single record.
    records = value["targets"] if isinstance(value, dict) and "targets" in value else [value]
    if not isinstance(records, list) or not all(valid_activation(item) for item in records):
        raise BridgeError("active.json is malformed; run claude-runner-on again.", "activation_invalid", 403)
    if not records:
        raise not_activated
    live = [item for item in records if process_start_ticks(item["shell_pid"]) == item["shell_start"]]
    if not live:
        raise BridgeError(
            "The activated shell has exited. Run claude-runner-on in the target Kitty tab.",
            "activation_stale",
            403,
        )
    return live


def choose_activation(records: list[dict[str, Any]], target: str | None) -> dict[str, Any]:
    """The activation a command goes to. Never picks one of several by itself."""
    if target:
        for record in records:
            if target_id(record) == target:
                return record
        raise BridgeError("The chosen Kitty tab is no longer activated. Nothing was sent; choose another tab.", "target_missing", 409)
    if len(records) > 1:
        raise BridgeError("Several Kitty tabs are activated; choose one. Nothing was sent.", "target_required", 409)
    return records[0]


def shorten(text: str, limit: int = 40, keep_end: bool = False) -> str:
    text = "".join(char for char in text if char.isprintable()).strip()
    if len(text) <= limit:
        return text
    return "…" + text[1 - limit:] if keep_end else text[:limit - 1] + "…"


def target_label(info: dict[str, Any], window_id: int) -> str:
    """What the drop-down shows, for example "Tab 2: logs — ~/projects (#3)"."""
    home, cwd = str(Path.home()), info["cwd"]
    if cwd == home or cwd.startswith(home + os.sep):
        cwd = "~" + cwd[len(home):]
    parts = [shorten(info["title"]), shorten(cwd, keep_end=True)]
    if parts[0] == parts[1]:
        parts.pop()
    place = "Tab " + str(info["tab"])
    if info["os_windows"] > 1:
        place = "Window " + str(info["os_window"]) + ", tab " + str(info["tab"])
    return place + ": " + " — ".join(part for part in parts if part) + " (#" + str(window_id) + ")"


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

    def _listing(self, timeout: float = 8.0) -> list[Any]:
        try:
            listing = json.loads(self._run(["ls"], timeout=timeout))
        except json.JSONDecodeError as exc:
            raise BridgeError("Kitty ls returned invalid JSON.", "kitty_protocol", 502) from exc
        if not isinstance(listing, list):
            raise BridgeError("Kitty ls returned an unexpected JSON structure.", "kitty_protocol", 502)
        return listing

    def describe_windows(self) -> dict[int, dict[str, Any]]:
        """Every window of this Kitty by ID, with its position and what it shows."""
        listing = [item for item in self._listing(timeout=4) if isinstance(item, dict)]
        found: dict[int, dict[str, Any]] = {}
        for os_index, os_window in enumerate(listing, 1):
            for tab_index, tab in enumerate(os_window.get("tabs") or [], 1):
                for window in (tab.get("windows") or []) if isinstance(tab, dict) else []:
                    if isinstance(window, dict) and type(window.get("id")) is int:
                        found[window["id"]] = {
                            "os_window": os_index,
                            "os_windows": len(listing),
                            "tab": tab_index,
                            "title": str(tab.get("title") or ""),
                            "cwd": str(window.get("cwd") or ""),
                            "at_prompt": window.get("at_prompt"),
                        }
        return found

    def resolve_window(self) -> dict[str, Any]:
        matches = [window for window in flatten_windows(self._listing()) if str(window.get("id", "")) == str(self.window_id)]
        if not matches:
            raise BridgeError(
                "Activated Kitty window ID " + str(self.window_id) + " was not found. No window was selected as a fallback.",
                "target_missing",
                503,
            )
        if len(matches) != 1:
            raise BridgeError("Activated Kitty window ID is not unique.", "target_ambiguous", 409)
        return matches[0]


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
        # (socket, window ID) -> job in flight. A window is reserved only while its job runs.
        self.active: dict[tuple[Any, ...], str] = {}
        # Tests inject a fake client; production builds one per job from the activation record.
        self._injected_client = client
        # kitty_run.py processes of in-flight jobs, so a release can stop one.
        self.procs: dict[str, subprocess.Popen] = {}
        pending = self._read_pending()
        if pending:
            self._recover(pending)

    @property
    def active_job_id(self) -> str | None:
        """The oldest job in flight, if any."""
        return next(iter(self.active.values()), None)

    def _client_for(self, socket_path: str, window_id: int) -> KittyClient:
        if self._injected_client is not None:
            return self._injected_client
        if not socket_path:
            raise BridgeError("No Kitty socket is recorded for this job.", "kitty_configuration", 503)
        return KittyClient(self.config, socket_path, window_id)

    def _recover(self, pending: list[dict[str, Any]]) -> None:
        recovered = [
            Job(
                job_id=record["job_id"],
                marker=record["marker"],
                window_id=record["window_id"],
                socket=record.get("socket", ""),
                status="running",
                created_at=record["created_at"],
            )
            for record in pending
        ]
        with self.lock:
            for job in recovered:
                self.jobs[job.job_id] = job
                self.active[("recovered", job.job_id)] = job.job_id
        # kitty_run.py ran as a child of the old service and is gone with it. The command is never re-sent.
        for job in recovered:
            self._finish(
                job,
                "lost",
                error="The bridge restarted while this command was in flight. It may still be running in your terminal; it was not re-run.",
                error_type="recovered_after_restart",
            )

    def _read_pending(self) -> list[dict[str, Any]]:
        try:
            raw = self.pending_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return []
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

        if isinstance(value, dict) and "jobs" in value:
            if not isinstance(value["jobs"], list):
                raise BridgeError(
                    "pending.json has an invalid job list. No command will be accepted; inspect the Runner shell "
                    "and use --clear-pending only after confirming it is idle.",
                    "pending_state",
                    500,
                )
            return [self._valid_pending(item) for item in value["jobs"]]
        return [self._valid_pending(value)]

    @staticmethod
    def _valid_pending(value: Any) -> dict[str, Any]:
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

    def _save_pending(self) -> None:
        """Record the jobs in flight: random IDs, markers and window IDs, never a command or output."""
        records = [
            {
                "job_id": job.job_id,
                "marker": job.marker,
                "window_id": job.window_id,
                "socket": job.socket,
                "created_at": job.created_at,
            }
            for job in (self.jobs[job_id] for job_id in self.active.values())
        ]
        if records:
            write_json_private(self.pending_path, {"jobs": records})
            return
        try:
            self.pending_path.unlink()
        except FileNotFoundError:
            pass

    def _raise_if_busy(self, window: tuple[str, int]) -> None:
        job_id = self.active.get(window)
        if job_id:
            job = self.jobs.get(job_id)
            raise BridgeError(
                "That Kitty tab is reserved by job " + job_id + " (" + (job.status if job else "unknown") + "). "
                "If nothing is running there, release it: Violentmonkey menu > Release stuck Kitty job, or bridge.py --release.",
                "runner_busy",
                409,
            )

    def submit(self, command: str, target: str | None = None) -> Job:
        if not isinstance(command, str) or not command.strip():
            raise BridgeError("Command must be a non-empty string.", "invalid_command", 400)
        if "\x00" in command:
            raise BridgeError("Shell commands cannot contain NUL characters.", "invalid_command", 400)
        if len(command.encode("utf-8")) > int(self.config["max_command_bytes"]):
            raise BridgeError("Command exceeds max_command_bytes.", "command_too_large", 413)

        # Fail closed unless the chosen shell was explicitly activated and is still alive.
        activation = choose_activation(read_activations(self.activation_path), target)
        window = (activation["socket"], activation["window_id"])
        chosen = target_id(activation)
        # Report a held tab before probing Kitty: a busy shell is then the expected state.
        with self.lock:
            self._raise_if_busy(window)
        # Validate the activated window before reserving or sending anything.
        self._client_for(*window).resolve_window()
        with self.lock:
            self._raise_if_busy(window)
            if chosen not in {target_id(item) for item in read_activations(self.activation_path)}:
                raise BridgeError("Runner activation changed during submission; retry.", "activation_changed", 409)
            job = Job(
                job_id=str(uuid.uuid4()),
                marker="__CLAUDE_KITTY_DONE_" + secrets.token_hex(16),
                window_id=activation["window_id"],
                socket=activation["socket"],
                shell_pid=activation["shell_pid"],
                target=chosen,
            )
            self.jobs[job.job_id] = job
            self.active[window] = job.job_id
            try:
                self._save_pending()
            except OSError:
                del self.active[window], self.jobs[job.job_id]
                raise
            self._start_watcher(job, command=command)
            return job

    def _start_watcher(self, job: Job, command: str) -> None:
        thread = threading.Thread(
            target=self._watch,
            args=(job, command),
            name="kitty-job-" + job.job_id[:8],
            daemon=True,
        )
        thread.start()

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
            held = [window for window, job_id in self.active.items() if job_id == job.job_id]
            if held:
                for window in held:
                    del self.active[window]
                # pending.json marks in-flight jobs only; a finished job must not survive a restart.
                try:
                    self._save_pending()
                except OSError as exc:
                    job.error = (job.error + " " if job.error else "") + "Could not update pending state: " + str(exc)
            self._purge_results_locked()
            return True

    def _run_with_kitty_run(self, job: Job, command: str) -> None:
        script = kitty_run_script(self.config)
        if not script.is_file():
            self._finish(job, "aborted", error="kitty_run.py was not found at " + str(script) + ". Nothing was sent.", error_type="runner_unavailable")
            return
        timeout = int(self.config["timeout_seconds"])
        argv = [sys.executable, "-I", str(script), "--to", "unix:" + job.socket, "--window", str(job.window_id),
                "--shell-pid", str(job.shell_pid), "--stdin", "-t", str(timeout)]
        try:
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=kitty_run_environment(self.config),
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

    def _watch(self, job: Job, command: str) -> None:
        try:
            self._run_with_kitty_run(job, command)
        except Exception as exc:  # never leave the Runner reserved by a dead watcher thread
            self._finish(job, "lost", error="Internal watcher error: " + repr(exc)[:300], error_type="watcher_failed")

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

    def release(self, force: bool, target: str | None = None) -> list[str]:
        """Release the jobs in flight, or only the chosen tab's. Return the released job IDs."""
        with self.lock:
            jobs = [self.jobs[job_id] for job_id in self.active.values()]
            jobs = [job for job in jobs if not target or job.target == target]
        # Stopping kitty_run.py frees the tab. The command itself keeps running in the terminal; the next run there is
        # then refused as "window busy" until it ends. `force` is accepted for older clients and changes nothing.
        for job in jobs:
            with self.lock:
                proc = self.procs.get(job.job_id)
            if proc is not None:
                proc.terminate()
            self._finish(job, "released", error="Released manually.", error_type="released")
        return [job.job_id for job in jobs]

    def targets(self) -> list[dict[str, Any]]:
        """The activated tabs for the drop-down, in tab order."""
        try:
            records = read_activations(self.activation_path)
        except BridgeError:
            return []
        listings: dict[str, dict[int, dict[str, Any]] | None] = {}
        found = []
        for record in records:
            socket_path, window_id = record["socket"], record["window_id"]
            if socket_path not in listings:
                try:
                    listings[socket_path] = self._client_for(socket_path, window_id).describe_windows()
                except BridgeError:
                    listings[socket_path] = None
            listing = listings[socket_path]
            with self.lock:
                busy = (socket_path, window_id) in self.active
            if listing is None:
                order, label = (socket_path, 0, 0, window_id), "Window #" + str(window_id) + " (Kitty not reachable)"
            elif window_id in listing:
                info = listing[window_id]
                order = (socket_path, info["os_window"], info["tab"], window_id)
                label = target_label(info, window_id)
                busy = busy or info["at_prompt"] is False
            else:
                continue
            found.append((order, {"id": target_id(record), "window_id": window_id, "label": label, "busy": busy}))
        return [item for _order, item in sorted(found, key=lambda pair: pair[0])]

    def health(self) -> dict[str, Any]:
        with self.lock:
            self._purge_results_locked()
            active = [self.jobs[job_id].as_dict() for job_id in self.active.values()]
            retained = sum(1 for job in self.jobs.values() if job.status in TERMINAL_STATUSES)
            try:
                records = read_activations(self.activation_path)
                activation = {"activated": True, "window_id": records[-1]["window_id"], "targets": len(records)}
            except BridgeError as exc:
                activation = {"activated": False, "reason": exc.error_type, "message": str(exc)}
            return {
                "ok": True,
                "version": VERSION,
                "configured": True,
                "activation": activation,
                "kitty_window_id": activation.get("window_id"),
                "active_job": active[0] if active else None,
                "active_jobs": active,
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
            if self.path == "/api/targets":
                self._reply(200, {"targets": state.targets()})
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
                    pending = []
                if any(record["job_id"] == job_id for record in pending):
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
                        or not set(payload) <= {"force", "target"}
                        or not isinstance(payload.get("force", False), bool)
                        or not isinstance(payload.get("target", ""), str)
                    ):
                        raise BridgeError("Request body may contain only a boolean force and a target.", "invalid_request", 400)
                    released = state.release(bool(payload.get("force", False)), payload.get("target") or None)
                    self._reply(200, {"ok": True, "released": ", ".join(released) or None, "released_jobs": released})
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
                if length <= 0 or length > int(state.config["max_command_bytes"]) * 2 + 64:
                    raise BridgeError("Invalid request body size.", "invalid_request", 413)
                raw = self.rfile.read(length)
                payload = json.loads(raw.decode("utf-8"))
                if (
                    not isinstance(payload, dict)
                    or not {"command"} <= set(payload) <= {"command", "target"}
                    or not isinstance(payload.get("target", ""), str)
                ):
                    raise BridgeError("Request body must contain a command and optionally a target.", "invalid_request", 400)
                job = state.submit(payload["command"], payload.get("target") or None)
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
    print("Runner:", str(script) + ("" if script.is_file() else " (NOT FOUND)"))
    try:
        targets = []
        for record in read_activations(config_path.parent / "active.json"):
            window = KittyClient(config, record["socket"], record["window_id"]).resolve_window()
            targets.append({
                "socket": record["socket"],
                "window_id": int(window["id"]),
                "shell": shell_name(record["shell_pid"]),
                "at_prompt": window.get("at_prompt"),
            })
        print(json.dumps({"ok": True, "targets": targets}, indent=2))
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
            raise BridgeError("KITTY_WINDOW_ID is not set. Run this inside the target Kitty tab.", "not_in_kitty", 409)
        if not listen.startswith("unix:/"):
            raise BridgeError("KITTY_LISTEN_ON is not a unix:/ socket. Kitty remote control is not reachable from this shell.", "not_in_kitty", 409)
        socket_path = listen[len("unix:"):]
        pid = shell_pid if shell_pid is not None else os.getppid()
        window_id = int(KittyClient(config, socket_path, int(window_text)).resolve_window()["id"])
        shell = shell_name(pid)
        if shell != "bash":
            raise BridgeError("The Runner needs bash; this shell is " + (shell or "unknown") + ".", "unsupported_shell", 409)
        count = write_activation(config_path.parent / "active.json", window_id, socket_path, pid)
    except (BridgeError, json.JSONDecodeError) as exc:
        print("Activation failed:", str(exc))
        return 1
    print("Runner activated: Kitty window ID " + str(window_id) + " (" + shell + "), shell PID " + str(pid) + ".")
    print("Activated tabs: " + str(count) + ".")
    print("Socket:", socket_path)
    print("Deactivate this tab with claude-runner-off. Activation ends when this shell exits.")
    return 0


def current_window() -> tuple[str, int] | None:
    """(socket, window ID) of the Kitty window this command runs in, or None outside Kitty."""
    window_text = os.environ.get("KITTY_WINDOW_ID", "")
    listen = os.environ.get("KITTY_LISTEN_ON", "")
    if not (window_text.isascii() and window_text.isdigit()) or not listen.startswith("unix:/"):
        return None
    return listen[len("unix:"):], int(window_text)


def deactivate(config_path: Path) -> int:
    """Inside Kitty: deactivate this tab only. Elsewhere: deactivate every tab."""
    window = current_window()
    if clear_activation(config_path.parent / "active.json", window):
        print(("This tab" if window else "Every tab") + " is deactivated. "
              "A job already in flight is still tracked until it finishes or is released.")
    else:
        print("This tab was not activated." if window else "Runner was not activated.")
    return 0


def status(config_path: Path) -> int:
    try:
        records = read_activations(config_path.parent / "active.json")
    except BridgeError as exc:
        print(json.dumps({"activated": False, "reason": exc.error_type, "message": str(exc)}, indent=2))
        return 1
    here = current_window()
    print(json.dumps({
        "activated": True,
        "targets": [
            {
                "window_id": record["window_id"],
                "socket": record["socket"],
                "shell_pid": record["shell_pid"],
                "activated_at": record["activated_at"],
                "this_tab": (record["socket"], record["window_id"]) == here,
            }
            for record in records
        ],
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
    group.add_argument("--activate", action="store_true", help="activate the current Kitty tab as a Runner (run inside that tab)")
    group.add_argument("--deactivate", action="store_true", help="deactivate this Kitty tab (outside Kitty: all tabs)")
    group.add_argument("--status", action="store_true", help="list the activated tabs")
    group.add_argument("--release", action="store_true", help="release tabs held by unfinished jobs (service keeps running)")
    group.add_argument("--print-shell-snippet", action="store_true", help="print the bash functions for ~/.bashrc")
    parser.add_argument("--shell-pid", type=int, default=None, help="PID of the shell being activated (used with --activate)")
    parser.add_argument("--force", action="store_true", help="accepted for older clients; --release always releases")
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
