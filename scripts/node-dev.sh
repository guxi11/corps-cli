#!/usr/bin/env bash
# 同机第二个部署 (阶段 2 远端入座的「节点」), 开发 / 验收用 —— docs/design/multi-deploy-cochannel.md §8.5 步骤 0。
#
#   scripts/node-dev.sh up            生成配置 (只在没有时), 从本 checkout 的 dist 后台起节点 daemon, 等 /status 应答
#   scripts/node-dev.sh status        节点 daemon 的 corps status + 它名下的 tmux pane
#   scripts/node-dev.sh spawn [target] 在节点上起一个成员 pane (POST /mirror/spawn; 缺省 target user:node-dev)
#   scripts/node-dev.sh env           打印切到节点的 shell 片段: eval "$(scripts/node-dev.sh env)"
#   scripts/node-dev.sh down          停 daemon, 收掉节点的 tmux session, 确认 socket / pane 不留
#
# 同机再起一个 (例如步骤 2 验收用的临时中枢): CORPS_NODE_HOME / CORPS_NODE_PORT / CORPS_NODE_PREFIX 三个一起换。
#
# 隔离靠这几样 (缺一样就会和线上互相踩, 见 §8.6 与 stage2-probe §8):
#   · CORPS_HOME / CORPS_CONFIG 指向 $NODE_HOME —— state 目录、socket、名册、账本全分开;
#   · wrc.tmuxPrefix 显式写 corps-node —— 两边共用同一个 tmux server, reaper / reapUnborn / 孤儿清扫
#     只认「自己的主 session」, 显式前缀是精确匹配 (shared/tmux-session.ts);
#   · 独立工作区 wrc.cwd —— ~/.claude/projects 两边共用, 同 cwd 时 pane 漂移重绑会领走对方的会话;
#   · daemon.port 显式避开 17890–17911 且 portSpan 0 —— 不往上退去占线上的视图口 / svr 口;
#   · 不配任何 IM (企微缺凭据 = 休眠), 不起 svr, 不注册 systemd / launchd 服务。
#   · 起进程前清掉继承来的 CORPS_* / WEZARD_* / TMUX* —— 在 corps 成员的 pane 里跑时, 环境里带着
#     线上 daemon 的 CORPS_DAEMON_SOCK, 不清就会打到线上去。
set -uo pipefail

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_HOME="${CORPS_NODE_HOME:-$HOME/.corps-node}"
NODE_PORT="${CORPS_NODE_PORT:-17990}"
PREFIX="${CORPS_NODE_PREFIX:-corps-node}"   # 同机再起一个 (如临时中枢) 时换前缀, 免得两边互认 session
CONFIG="$NODE_HOME/config.jsonc"
SOCK="$NODE_HOME/state/run/daemon.sock"
PIDFILE="$NODE_HOME/run/node-dev.pid"
OUTLOG="$NODE_HOME/daemon.stdout.log"
SESSIONS=("$PREFIX" "$PREFIX-warm" "$PREFIX-usage")

die() { echo "node-dev: $*" >&2; exit 1; }

# 继承来的 corps 环境 (含旧代前缀) 与 tmux 客户端环境, 一律清掉; 只留节点自己的两项。
UNSET_ARGS=()
while IFS='=' read -r v _; do
  [[ "$v" =~ ^(CORPS|WEZARD)_ || "$v" == TMUX || "$v" == TMUX_PANE ]] && UNSET_ARGS+=(-u "$v")
done < <(env)
clean_env() { env "${UNSET_ARGS[@]}" CORPS_HOME="$NODE_HOME" CORPS_CONFIG="$CONFIG" "$@"; }

probe() { curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 3 http://corps/status >/dev/null 2>&1; }
pid_alive() { local p; p="$(cat "$PIDFILE" 2>/dev/null)"; [[ "$p" =~ ^[0-9]+$ ]] && kill -0 "$p" 2>/dev/null && echo "$p"; }
node_panes() {
  local s
  for s in "${SESSIONS[@]}"; do
    tmux list-panes -s -t "=$s" -F "#{session_name} #{pane_id} #{window_name} #{pane_current_command}" 2>/dev/null
  done
}

write_config() {
  [[ -f "$CONFIG" ]] && return 0
  mkdir -p "$NODE_HOME"
  cat >"$CONFIG" <<EOF
// scripts/node-dev.sh 生成: 同机第二个部署 (节点), 只供开发验收。删掉本文件再 up 会重新生成。
{
  "defaultChat": "",
  "wrc": {
    "cwd": "$NODE_HOME/workspace",
    "allowFrom": [],
    "tmuxPrefix": "$PREFIX",
    "sparePool": { "enabled": false },
    "mirror": { "maxPanes": 2, "idleReapMin": 15 }
  },
  // 审批中转是步骤 7 的事; 这里不推卡, 成员的权限走 CLI 自己的提示。
  "approval": { "enabled": false },
  "daemon": { "port": $NODE_PORT, "portSpan": 0 }
}
EOF
  echo "node-dev: wrote $CONFIG"
}

cmd_up() {
  [[ -f "$REPO_ROOT/dist/daemon/index.js" ]] || die "没有 $REPO_ROOT/dist —— 先在本 checkout 里 npm run build"
  if probe; then echo "node-dev: already up (pid $(pid_alive || echo ?), socket $SOCK)"; return 0; fi
  [[ -n "$(pid_alive)" ]] && die "pid $(pid_alive) 还活着但 socket 不应答 —— 先 down"
  write_config
  mkdir -p "$NODE_HOME/workspace" "$(dirname "$PIDFILE")"
  # 直接 env → nohup → node 一路 exec, $! 就是 daemon 本身的 pid (经 shell 函数后台会多一层子 shell)。
  ( cd "$NODE_HOME" || exit 1; env "${UNSET_ARGS[@]}" CORPS_HOME="$NODE_HOME" CORPS_CONFIG="$CONFIG" \
      nohup node "$REPO_ROOT/dist/daemon/index.js" >>"$OUTLOG" 2>&1 & echo $! >"$PIDFILE" )
  local end=$((SECONDS + 60))
  while (( SECONDS < end )); do
    probe && { echo "node-dev: up (pid $(pid_alive), socket $SOCK, view :$NODE_PORT)"; return 0; }
    [[ -z "$(pid_alive)" ]] && { tail -n 20 "$OUTLOG" >&2; die "daemon 退出了 (上面是 $OUTLOG 末尾)"; }
    sleep 0.5
  done
  die "60s 内 /status 没应答 —— 看 $NODE_HOME/daemon.log"
}

cmd_status() {
  echo "pid: $(pid_alive || echo none)  home: $NODE_HOME" >&2
  clean_env "$REPO_ROOT/cli/corps.sh" status; local rc=$?
  echo "panes:" >&2; node_panes | sed 's/^/  /' >&2
  return $rc
}

cmd_spawn() {
  probe || die "节点 daemon 没起 (scripts/node-dev.sh up)"
  local target="${1:-user:node-dev}" tok
  tok="$(cat "$NODE_HOME/daemon-token" 2>/dev/null || true)"
  curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 120 -X POST -H "x-corps-token: $tok" \
    -H 'content-type: application/json' -d "{\"target\":\"$target\"}" http://corps/mirror/spawn
  echo
}

cmd_env() {
  local v
  while IFS='=' read -r v _; do
    [[ "$v" =~ ^(CORPS|WEZARD)_ ]] && echo "unset $v"
  done < <(env)
  printf 'export CORPS_HOME=%q\nexport CORPS_CONFIG=%q\n' "$NODE_HOME" "$CONFIG"
}

cmd_down() {
  local pid; pid="$(pid_alive)"
  if probe; then curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 5 -X POST http://corps/shutdown >/dev/null 2>&1 || true; fi
  if [[ -n "$pid" ]]; then
    local end=$((SECONDS + 20))
    while kill -0 "$pid" 2>/dev/null && (( SECONDS < end )); do sleep 0.3; done
    kill -0 "$pid" 2>/dev/null && { echo "node-dev: pid $pid 没在 20s 内退出, SIGTERM" >&2; kill "$pid"; sleep 2; }
    kill -0 "$pid" 2>/dev/null && { echo "node-dev: SIGKILL $pid" >&2; kill -9 "$pid"; }
  fi
  rm -f "$PIDFILE"
  # daemon 退出不收 pane (线上也是: reload 后 pane 照旧活着); 节点是一次性的, 整个 session 收掉。
  local s
  for s in "${SESSIONS[@]}"; do tmux kill-session -t "=$s" 2>/dev/null && echo "node-dev: killed tmux session $s"; done
  local left; left="$(node_panes)"
  [[ -n "$left" ]] && die "还有 pane 没收掉: $left"
  # pane 收了, CLI 收到 SIGHUP 后还要落盘几秒: 等它们 (启动行里带着节点 home 的进程) 真的退出。
  local end=$((SECONDS + 15))
  while pgrep -f -- "$NODE_HOME/" >/dev/null && (( SECONDS < end )); do sleep 0.5; done
  left="$(pgrep -af -- "$NODE_HOME/")"
  [[ -n "$left" ]] && die "还有进程没退出: $left"
  [[ -e "$SOCK" ]] && die "socket 还在: $SOCK"
  echo "node-dev: down (no pane, no socket)"
}

case "${1:-}" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  spawn) shift; cmd_spawn "$@" ;;
  env) cmd_env ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
