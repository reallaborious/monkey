#!/usr/bin/env bash
# Kitty: Command Runner updater. One command: pull, back up, install, restart the service, close the old claude window.
# version: 1.0.0
# usage: update.sh             update from main once main contains this script, else from the current branch
#        update.sh BRANCH      update from BRANCH
#        update.sh --rollback  restore what was installed before the last update that changed something
# Run it in a terminal or through the Runner. While a Runner job is active the restart waits for that job to end and
# the result goes to ~/.claude_kitty_update.log.
set -euo pipefail

REPO="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
SELF="$REPO/claude-kitty-runner/update.sh"
LIB="$HOME/.local/lib/claude-kitty-runner"
CONFIG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
CONFIG_DIR="$CONFIG_ROOT/claude-kitty-runner"
UNIT="$CONFIG_ROOT/systemd/user/claude-kitty-bridge.service"
BACKUP="$HOME/claude-kitty-runner-backup/previous"
LOG="$HOME/.claude_kitty_update.log"
SERVICE=claude-kitty-bridge.service
SETTLE="${KITTY_UPDATE_SETTLE:-10}"  # seconds between the end of a Runner job and the restart, so its result is delivered

die() { echo "FAIL $*" >&2; exit 1; }

installed_version() { sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$LIB/bridge.py" 2>/dev/null || true; }

# Prints "<version> busy|idle", or "down idle" when the bridge does not answer. The token stays out of the process list.
health() {
  python3 - "$CONFIG_DIR" <<'PY'
import json, sys, urllib.request
from pathlib import Path
root = Path(sys.argv[1])
try:
    port = json.loads((root / "config.json").read_text(encoding="utf-8")).get("port", 8765)
    token = (root / "token").read_text(encoding="ascii").strip()
    request = urllib.request.Request(f"http://127.0.0.1:{port}/api/health", headers={"Authorization": "Bearer " + token})
    data = json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=3))
    print(data.get("version", "?"), "busy" if data.get("active_job") else "idle")
except Exception:
    print("down idle")
PY
}

close_claude_window() {
  python3 - "$CONFIG_DIR" <<'PY'
import json, shutil, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
try:
    config = json.loads((root / "config.json").read_text(encoding="utf-8"))
    socket = json.loads((root / "active.json").read_text(encoding="utf-8"))["socket"]
    kitten = shutil.which(config.get("kitten_binary") or "kitten")
    password = config.get("kitty_password_file") or ""
    command = [kitten, "@", "--to", "unix:" + socket] + (["--password-file", password] if password else [])
    done = subprocess.run(command + ["close-window", "--match", "var:claude_run=1"], capture_output=True, timeout=20)
    closed = done.returncode == 0
except Exception:
    closed = False
print("Closed the old claude window; the next command opens a new one." if closed else "No claude window was closed.")
PY
}

finish() {
  local want state
  want="$(installed_version)"
  systemctl --user restart "$SERVICE"
  for _ in $(seq 40); do
    state="$(health)"
    if [ "${state% *}" = "$want" ]; then
      close_claude_window
      echo "OK bridge $want is running."
      return 0
    fi
    sleep 0.25
  done
  die "the bridge does not answer with version $want (got: $state). See: journalctl --user -u $SERVICE"
}

restart_when_idle() {
  local state
  state="$(health)"
  if [ "${state#* }" = busy ]; then
    setsid -f bash "$SELF" --restart > "$LOG" 2>&1 < /dev/null
    echo "Installed. The bridge restarts after this job ends; result in $LOG"
  else
    finish
  fi
}

update() {
  local branch="${1:-}"
  [ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ] || die "$REPO has uncommitted changes; nothing updated."
  if [ -z "$branch" ]; then
    git -C "$REPO" fetch -q origin main
    if git -C "$REPO" cat-file -e FETCH_HEAD:claude-kitty-runner/update.sh 2>/dev/null; then
      branch=main
    else
      branch="$(git -C "$REPO" symbolic-ref --short HEAD)" || die "$REPO is not on a branch."
    fi
  fi
  git -C "$REPO" fetch -q origin "$branch" || die "branch $branch is not on origin; run: $SELF main"
  git -C "$REPO" switch -q "$branch" 2>/dev/null || git -C "$REPO" switch -q -c "$branch" FETCH_HEAD
  git -C "$REPO" merge -q --ff-only FETCH_HEAD || die "local $branch has its own commits; nothing updated."
  [ -f "$SELF" ] || die "branch $branch has no updater."
  exec bash "$SELF" --apply  # the freshly pulled version of this script does the rest
}

apply() {
  local old
  old="$(installed_version)"
  if [ -n "$old" ] && ! { cmp -s "$REPO/claude-kitty-runner/bridge.py" "$LIB/bridge.py" && cmp -s "$REPO/tools/kitty_run.py" "$LIB/kitty_run.py"; }; then
    rm -rf "$BACKUP"
    mkdir -p -m 0700 "$BACKUP"
    cp -a "$LIB" "$BACKUP/lib"
    cp -a "$CONFIG_DIR/config.json" "$BACKUP/config.json"
    cp -a "$UNIT" "$BACKUP/unit.service"
  fi
  bash "$REPO/claude-kitty-runner/install.sh" > /dev/null
  # 1.2.0 wrote its default "tab" into a new config.json; that is not a choice, so the new default applies.
  if [ "$old" = 1.2.0 ]; then
    python3 - "$CONFIG_DIR/config.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as stream:
    config = json.load(stream)
if config.get("kitty_run_launch") == "tab":
    del config["kitty_run_launch"]
    with open(path, "w", encoding="utf-8") as stream:
        json.dump(config, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
PY
  fi
  echo "Installed $(git -C "$REPO" rev-parse --short HEAD): bridge ${old:-none} -> $(installed_version)"
  restart_when_idle
}

rollback() {
  [ -d "$BACKUP/lib" ] || die "no backup in $BACKUP."
  rm -rf "$LIB"
  cp -a "$BACKUP/lib" "$LIB"
  cp -a "$BACKUP/config.json" "$CONFIG_DIR/config.json"
  cp -a "$BACKUP/unit.service" "$UNIT"
  systemctl --user daemon-reload
  echo "Restored bridge $(installed_version)"
  restart_when_idle
}

# Everything is in functions and this is the last line, so bash has read the whole file before git can replace it.
main() {
  case "${1:-}" in
    --apply) apply ;;
    --rollback) rollback ;;
    --restart)
      for _ in $(seq 600); do
        [ "$(health | cut -d' ' -f2)" = busy ] || break
        sleep 1
      done
      sleep "$SETTLE"
      finish
      ;;
    -*) die "unknown option $1" ;;
    *) update "${1:-}" ;;
  esac
}

main "$@"; exit
