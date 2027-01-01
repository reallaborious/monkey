#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$HOME/.local/lib/claude-kitty-runner"
CONFIG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
CONFIG_DIR="$CONFIG_ROOT/claude-kitty-runner"
UNIT_DIR="$CONFIG_ROOT/systemd/user"
UNIT_SOURCE="$SOURCE_DIR/claude-kitty-bridge.service"

RUNNER_SOURCE="$SOURCE_DIR/../tools/kitty_run.py"
if [ ! -f "$RUNNER_SOURCE" ]; then
  echo "kitty_run.py not found at $RUNNER_SOURCE; run install.sh from a full checkout of the repository." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" "$UNIT_DIR"

# The default port moved from 8765 to 18765. Rewrite the config only while the installed bridge still has the old
# default, so a port chosen later is kept. This runs before bridge.py is replaced.
if grep -qs '^        "port": 8765,$' "$INSTALL_DIR/bridge.py" && [ -f "$CONFIG_DIR/config.json" ]; then
  python3 - "$CONFIG_DIR/config.json" <<'PY'
import json, sys
from pathlib import Path
path = Path(sys.argv[1])
config = json.loads(path.read_text(encoding="utf-8"))
if config.get("port") == 8765:
    config["port"] = 18765
    path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Bridge port changed from 8765 to 18765.")
PY
fi

install -m 0755 "$SOURCE_DIR/bridge.py" "$INSTALL_DIR/bridge.py"
install -m 0755 "$RUNNER_SOURCE" "$INSTALL_DIR/kitty_run.py"
install -m 0644 "$SOURCE_DIR/README.md" "$INSTALL_DIR/README.md"
CONFIG_PATH="$CONFIG_DIR/config.json"
# Escape systemd command-line syntax before escaping sed's replacement syntax.
SYSTEMD_CONFIG_PATH="${CONFIG_PATH//\\/\\\\}"
SYSTEMD_CONFIG_PATH="${SYSTEMD_CONFIG_PATH//\"/\\\"}"
SYSTEMD_CONFIG_PATH="${SYSTEMD_CONFIG_PATH//\$/\$\$}"
SYSTEMD_CONFIG_PATH="${SYSTEMD_CONFIG_PATH//%/%%}"
SED_CONFIG_PATH="${SYSTEMD_CONFIG_PATH//\\/\\\\}"
SED_CONFIG_PATH="${SED_CONFIG_PATH//&/\\&}"
SED_CONFIG_PATH="${SED_CONFIG_PATH//|/\\|}"
sed "s|@CONFIG_PATH@|$SED_CONFIG_PATH|g" "$UNIT_SOURCE" > "$UNIT_DIR/claude-kitty-bridge.service"
chmod 0600 "$UNIT_DIR/claude-kitty-bridge.service"

python3 "$INSTALL_DIR/bridge.py" --config "$CONFIG_DIR/config.json" --init
chmod 0700 "$CONFIG_DIR"
chmod 0600 "$CONFIG_DIR/config.json" "$CONFIG_DIR/token"

systemctl --user daemon-reload

cat <<EOF
Bridge files installed.
Config: $CONFIG_DIR/config.json
Token:  $CONFIG_DIR/token

No Kitty settings were changed and the service was not started.
The Kitty socket and window ID are no longer configured here. They are recorded
when you run claude-runner-on inside a Kitty tab.

Next steps:
  1. Add the shell commands to ~/.bashrc and open a new Kitty window:
       $INSTALL_DIR/bridge.py --print-shell-snippet >> ~/.bashrc
  2. In every tab that may run commands: claude-runner-on
  3. Then run:
       $INSTALL_DIR/bridge.py --config "$CONFIG_DIR/config.json" --doctor
       systemctl --user enable --now claude-kitty-bridge.service
       $INSTALL_DIR/bridge.py --config "$CONFIG_DIR/config.json" --show-token
Optional: set kitten_binary (and kitty_password_file) in config.json.

Commands are typed unchanged into a tab where you ran claude-runner-on; no window, tab or split is opened.
Every command is logged to ~/.claude_commands.log.
EOF
