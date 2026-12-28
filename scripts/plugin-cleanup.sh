#!/bin/sh
# 清掉老版本 `corps init` 登记在 Claude 家族 CLI 里的全局插件 (`corps@corps-local`, 改名前是 `wezard@wezard-local`)
# 和对应的 `corps-local` / `wezard-local` marketplace —— 不清的话 /corps:audit、/corps:update 两条斜杠命令会留成死链。
# 现在 corps 不再向任何 CLI 注册全局插件: hooks / MCP / skills 都在 spawn 时按会话注入。
#
# 幂等、静默: claude / claude-internal 不在 PATH 就跳过; 没装过就什么都不输出; 任何失败都不报错 (调用方是 npm postinstall /
# corps init / update / uninstall, 都不该因此失败)。只有真清掉了东西才打印一行。
for bin in claude claude-internal; do
  command -v "$bin" >/dev/null 2>&1 || continue
  for plugin in corps@corps-local wezard@wezard-local; do
    "$bin" plugin uninstall "$plugin" </dev/null >/dev/null 2>&1 \
      && echo "[corps] $bin: 已卸掉遗留插件 $plugin"
  done
  for market in corps-local wezard-local; do
    "$bin" plugin marketplace remove "$market" </dev/null >/dev/null 2>&1 \
      && echo "[corps] $bin: 已移除遗留 marketplace $market"
  done
done
exit 0
