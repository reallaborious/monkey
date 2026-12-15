#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$HOME/.local/lib/claude-kitty-runner"
CONFIG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
CONFIG_DIR="$CONFIG_ROOT/claude-kitty-runner"
UNIT_DIR="$CONFIG_ROOT/systemd/user"
UNIT_SOURCE="$SOURCE_DIR/claude-kitty-bridge.service"

mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" "$UNIT_DIR"
install -m 0755 "$SOURCE_DIR/bridge.py" "$INSTALL_DIR/bridge.py"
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
when you run claude-runner-on inside the Runner window.

Next steps:
  1. Add the shell commands (bash: ~/.bashrc, zsh: ~/.zshrc) and open a new Kitty window:
       $INSTALL_DIR/bridge.py --print-shell-snippet >> ~/.bashrc
  2. In the Runner window run: claude-runner-on
  3. Then run:
       $INSTALL_DIR/bridge.py --config "$CONFIG_DIR/config.json" --doctor
       systemctl --user enable --now claude-kitty-bridge.service
       $INSTALL_DIR/bridge.py --config "$CONFIG_DIR/config.json" --show-token
Optional: set kitten_binary (and kitty_password_file) in config.json.
EOF
