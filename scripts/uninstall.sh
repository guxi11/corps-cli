#!/usr/bin/env bash
set -uo pipefail
HOME_DIR="$HOME"
OS="$(uname -s)"

# label | systemd unit | entry script (for the pkill sweep)
# 两代名字都清 (corps / wezard): 改名前装的机器上可能只有旧的, 装过新版的只有新的, 半途升级的并存。
# 只删 unit 文件本身, 不碰 <unit>.d/ drop-in 目录 (管理员手配的), 留着就在输出里提示一下。
SERVICES=(
  "com.corps.daemon|corps.service|dist/daemon/index.js"
  "com.corps.svr|corps-svr.service|dist/svr/index.js"
  "com.wezard.daemon|wezard.service|dist/daemon/index.js"
  "com.wezard.svr|wezard-svr.service|dist/svr/index.js"
)

# Best-effort: drop the legacy Claude Code plugin + marketplace registration that old `corps init` versions installed
# (corps@corps-local, and wezard@wezard-local from before the rename). Both `claude` and `claude-internal` are tried; nothing
# here may fail the uninstall (scripts/plugin-cleanup.sh is idempotent and silent when claude is absent).
sh "$(dirname "$0")/plugin-cleanup.sh" || true

for svc in "${SERVICES[@]}"; do
  IFS='|' read -r LABEL UNIT ENTRY <<< "$svc"
  case "$OS" in
    Darwin)
      PLIST="$HOME_DIR/Library/LaunchAgents/${LABEL}.plist"
      if [[ -f "$PLIST" ]]; then
        launchctl unload "$PLIST" 2>/dev/null || true
        rm -f "$PLIST"
        echo "[uninstall] removed $PLIST"
      fi
      # Belt-and-braces: launchctl unload can leave a stray process if the plist
      # was edited mid-flight. bootout the label, then SIGTERM any survivors.
      launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
      pkill -f "$ENTRY" 2>/dev/null || true
      ;;
    Linux)
      UNIT_PATH="$HOME_DIR/.config/systemd/user/$UNIT"
      if [[ -f "$UNIT_PATH" ]]; then
        systemctl --user disable --now "$UNIT" 2>/dev/null || true
        rm -f "$UNIT_PATH"
        systemctl --user daemon-reload
        echo "[uninstall] removed $UNIT_PATH"
      fi
      [[ -d "$UNIT_PATH.d" ]] && echo "[uninstall] NOTE: drop-in dir $UNIT_PATH.d left untouched (hand-written config)"
      pkill -f "$ENTRY" 2>/dev/null || true
      ;;
  esac
done
echo "[uninstall] done."
