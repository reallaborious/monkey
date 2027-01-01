"""update.sh against a throwaway HOME and origin: real git, install.sh and bridge; systemctl and kitten are stand-ins."""
import json
import os
import shutil
import socket
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1]
FILES = ("claude-kitty-runner/bridge.py", "claude-kitty-runner/install.sh", "claude-kitty-runner/update.sh",
         "claude-kitty-runner/README.md", "claude-kitty-runner/claude-kitty-bridge.service", "tools/kitty_run.py")

SYSTEMCTL = textwrap.dedent("""\
    #!/usr/bin/env bash
    [ "$2" = restart ] || exit 0
    [ -f "$HOME/bridge.pid" ] && kill "$(cat "$HOME/bridge.pid")" 2>/dev/null && sleep 0.3
    nohup python3 "$HOME/.local/lib/claude-kitty-runner/bridge.py" --config "$HOME/.config/claude-kitty-runner/config.json" --serve > "$HOME/bridge.log" 2>&1 &
    echo $! > "$HOME/bridge.pid"
    """)


@unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "needs git and bash")
class UpdateTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.home, self.work, self.repo = root / "home", root / "work", root / "clone"
        stubs = root / "bin"
        for folder in (self.home, stubs):
            folder.mkdir()
        for name, text in (("systemctl", SYSTEMCTL), ("kitten", '#!/usr/bin/env bash\necho "$@" >> "$HOME/kitten.log"\n')):
            (stubs / name).write_text(text, encoding="utf-8")
            (stubs / name).chmod(0o755)
        self.env = {"HOME": str(self.home), "PATH": f"{stubs}:{os.environ['PATH']}", "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        for name in FILES:
            (self.work / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(SOURCE / name, self.work / name)
        self.git("init", "-q", "-b", "main")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "one")
        self.sh("git", "clone", "-q", str(self.work), str(self.repo))
        config = self.home / ".config" / "claude-kitty-runner"
        config.mkdir(parents=True)
        self.config = config / "config.json"
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        self.config.write_text(json.dumps({"port": port}), encoding="utf-8")
        (config / "active.json").write_text(json.dumps({"socket": "/tmp/fake.sock"}), encoding="utf-8")
        self.lib = self.home / ".local" / "lib" / "claude-kitty-runner"
        self.addCleanup(self.stop_bridge)

    def stop_bridge(self):
        pid = self.home / "bridge.pid"
        if pid.exists():
            with self.subTest("stop bridge"):
                subprocess.run(["kill", pid.read_text().strip()], check=False)

    def sh(self, *command, check=True):
        result = subprocess.run(command, env=self.env, capture_output=True, text=True, timeout=60)
        if check:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def git(self, *args):
        self.sh("git", "-C", str(self.work), *args)

    def update(self, *args, check=True):
        return self.sh("bash", str(self.repo / "claude-kitty-runner" / "update.sh"), *args, check=check)

    def release(self, old, new):
        bridge = self.work / "claude-kitty-runner" / "bridge.py"
        text = bridge.read_text(encoding="utf-8")
        bridge.write_text(text.replace(f'VERSION = "{old}"', f'VERSION = "{new}"'), encoding="utf-8")
        self.git("commit", "-q", "-am", new)

    def test_update_pulls_installs_restarts_closes_the_window_and_rolls_back(self):
        version = next(line.split('"')[1] for line in (SOURCE / FILES[0]).read_text(encoding="utf-8").splitlines()
                       if line.startswith("VERSION = "))
        out = self.update().stdout
        self.assertIn(f"OK bridge {version} is running.", out)
        self.assertIn("close-window --match var:claude_run=1", (self.home / "kitten.log").read_text())
        self.release(version, "9.9.9")
        self.assertIn("OK bridge 9.9.9 is running.", self.update().stdout)
        self.update()  # nothing new: the backup must still hold the earlier version
        self.assertIn(f"OK bridge {version} is running.", self.update("--rollback").stdout)

    def test_the_old_default_port_moves_once(self):
        self.update()
        installed = self.lib / "bridge.py"
        installer = str(self.repo / "claude-kitty-runner" / "install.sh")

        def port_after_install(old_default):
            if old_default:
                text = installed.read_text(encoding="utf-8")
                installed.write_text(text.replace('"port": 18765,', '"port": 8765,'), encoding="utf-8")
            self.config.write_text(json.dumps({"port": 8765}), encoding="utf-8")
            self.sh("bash", installer)
            return json.loads(self.config.read_text(encoding="utf-8"))["port"]

        self.assertEqual(port_after_install(old_default=True), 18765)
        self.assertEqual(port_after_install(old_default=False), 8765)  # chosen after the move: kept

    def test_a_failed_switch_shows_the_reason_from_git(self):
        self.sh("git", "-C", str(self.repo), "switch", "-q", "-c", "other")
        self.sh("git", "-C", str(self.repo), "rm", "-q", "claude-kitty-runner/README.md")
        self.sh("git", "-C", str(self.repo), "commit", "-q", "-m", "without readme")
        (self.repo / "claude-kitty-runner" / "README.md").write_text("untracked\n", encoding="utf-8")
        result = self.update("main", check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("claude-kitty-runner/README.md", result.stderr)
        self.assertIn("cannot switch to main", result.stderr)
        self.assertNotIn("already exists", result.stderr)

    def test_a_dirty_checkout_is_not_touched(self):
        (self.repo / "tools" / "kitty_run.py").write_text("changed\n", encoding="utf-8")
        result = self.update(check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("uncommitted changes", result.stderr)
        self.assertFalse(self.lib.exists())


if __name__ == "__main__":
    unittest.main()
