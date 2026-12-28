#!/bin/sh
# `npm install -g` 之后清掉老版本 `corps init` 留在 Claude 家族 CLI 里的全局插件 / marketplace (corps@corps-local、
# 改名前的 wezard@wezard-local): corps 不再注册全局插件, 留着只会剩两条死链的 /corps:* 斜杠命令。
# 幂等、静默 (claude 不在 PATH / 本地开发安装 / 没装过插件都是 no-op)。绝不能让 npm install 失败。

[ "$npm_config_global" = "true" ] || exit 0
sh "$(dirname "$0")/plugin-cleanup.sh" || true
exit 0
