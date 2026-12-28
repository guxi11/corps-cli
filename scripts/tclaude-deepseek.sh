#!/usr/bin/env bash
# `tclaude` 包装器: 让 corps 的 tclaude 后端 (claude 同族, 独立 ~/.tclaude) 走 DeepSeek 的
# Anthropic 兼容端点, 其余 claude 后端不受影响。配合 config 里 `models.backends.claude.tiers.standard.cli = "tclaude"`。
# 安装: install -m 0755 scripts/tclaude-deepseek.sh ~/.local/bin/tclaude   (PATH 里要有它, 且在 corps 起的 pane 里可见)
# 密钥由人提供, 不进仓库: 环境变量 DEEPSEEK_API_KEY, 或 <corps home>/secrets.json 里的 {"deepseek": {"apiKey": "sk-…"}}
#   (secrets.json 被 ConfigSchema 按未知键丢弃, 不会出现在 config_get 里; 文件本身应是 0600)。
# 未实测: DeepSeek 端点对 Claude Code 工具调用 / MCP / 子代理的兼容性 —— 接入前先用真实活对照 (见 CHANGELOG)。
set -euo pipefail

home="${CORPS_HOME:-${WEZARD_HOME:-}}"
if [[ -z "$home" ]]; then
  if [[ -e "$HOME/.corps" || -L "$HOME/.corps" ]]; then home="$HOME/.corps"
  elif [[ -d "$HOME/.wezard" ]]; then home="$HOME/.wezard"
  else home="$HOME/.corps"; fi
fi

key="${DEEPSEEK_API_KEY:-}"
if [[ -z "$key" && -r "$home/secrets.json" ]] && command -v jq >/dev/null 2>&1; then
  key="$(jq -r '.deepseek.apiKey // empty' "$home/secrets.json" 2>/dev/null || true)"
fi
if [[ -z "$key" ]]; then
  echo "tclaude(deepseek): 没有密钥 —— 设环境变量 DEEPSEEK_API_KEY, 或在 $home/secrets.json 写 {\"deepseek\":{\"apiKey\":\"…\"}}" >&2
  exit 78
fi

# 独立的配置家: 转录 / 会话注册表 / 信任标记都在这里 (cli-backends.ts 的 tclaude 家目录)。
export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.tclaude}"
mkdir -p "$CLAUDE_CONFIG_DIR"
# 全新家目录首次起会问主题 / 登录: 用 token 认证, 把 onboarding 标成已完成。corps 起 pane 前已经往
# .claude.json 写了信任标记 (文件已存在), 所以是合并而不是「没有才写」; 幂等, 先写临时文件再换。
cj="$CLAUDE_CONFIG_DIR/.claude.json"
if [[ -s "$cj" ]] && command -v jq >/dev/null 2>&1; then
  jq '.hasCompletedOnboarding = true' "$cj" > "$cj.tmp.$$" && mv "$cj.tmp.$$" "$cj" || rm -f "$cj.tmp.$$"
elif [[ ! -e "$cj" ]]; then
  printf '{"hasCompletedOnboarding":true}\n' > "$cj"
fi

unset ANTHROPIC_API_KEY
export ANTHROPIC_BASE_URL="${DEEPSEEK_BASE_URL:-https://api.deepseek.com/anthropic}"
export ANTHROPIC_AUTH_TOKEN="$key"
# 模型别名也指到 DeepSeek: 子代理 / 小模型调用不会再去找 claude-* 名字。corps 起会话时自己带 --model, 这里不设 ANTHROPIC_MODEL。
export ANTHROPIC_DEFAULT_OPUS_MODEL="${DEEPSEEK_MODEL:-deepseek-flash[1m]}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${DEEPSEEK_MODEL:-deepseek-flash[1m]}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="deepseek-flash"
export CLAUDE_CODE_SUBAGENT_MODEL="deepseek-flash"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-786432}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-1}"

exec "${TCLAUDE_REAL_CLAUDE:-claude}" "$@"
