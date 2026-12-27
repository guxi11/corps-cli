// 假 tmux 可执行文件: 被测模块照常经 `runTmux` 起子进程, 只是 PATH 最前面的 `tmux` 换成这个脚本 ——
// 这样「pane 探活 / 收旧 shell pane」测的是真函数 + 真 runTmux, 不是源码切片 + 手塞的替身。
// 脚本对 `display-message` 回放 stdout / stderr / 退出码 (每次调用前由测试改写), 别的子命令一律退 0;
// 每次调用的 argv (去掉 tmux 自己的 `-u`) 追加进 calls.log。`hang` = 对 display-message 阻塞, 用来逼出 runTmux 的硬超时; `die` = 被信号杀掉 (退出码 null, 又不是超时)。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeTmux {
  /** 下一次 display-message 的回答; hang = 阻塞到被 runTmux 超时杀掉。 */
  answer: (r: { stdout?: string; stderr?: string; code?: number; hang?: boolean; die?: boolean }) => void;
  /** 按格式 / 子命令分答 (给了才覆盖, `undefined` 保持上次): paneId = `#{pane_id}` 的答案, command = 前台命令 (`zsh` / `claude`), capture = capture-pane 的屏幕。 */
  screen: (r: { paneId?: string; command?: string; capture?: string }) => void;
  /** 迄今每次调用的 argv (不含 `-u`)。 */
  calls: () => string[][];
  dispose: () => void;
}

const SCRIPT = `#!/bin/sh
d="$(dirname "$0")"
shift # -u
printf '%s\\n' "$*" >> "$d/calls.log"
# 按格式 / 子命令分答 (设了才生效, 缺省行为不变): paneid ← #{pane_id}, command ← #{pane_current_command}, capture ← capture-pane。
if [ "$1" = "capture-pane" ] && [ -e "$d/capture" ]; then cat "$d/capture"; exit 0; fi
if [ "$1" = "display-message" ]; then
  case "$*" in
    *pane_current_command*) if [ -e "$d/command" ]; then cat "$d/command"; exit 0; fi;;
    *'#{pane_id}'*) if [ -e "$d/paneid" ]; then cat "$d/paneid"; exit 0; fi;;
  esac
  [ -e "$d/hang" ] && exec sleep 30
  [ -e "$d/die" ] && kill -9 $$
  cat "$d/stdout"
  cat "$d/stderr" >&2
  exit "$(cat "$d/code")"
fi
exit 0
`;

/** 把假 tmux 放到 PATH 最前; 必须在 import 被测模块之前调用 (runTmux 的硬超时在 import 时读 env, 见 `timeoutMs`)。 */
export const installFakeTmux = (opts: { timeoutMs?: number } = {}): FakeTmux => {
  const dir = mkdtempSync(join(tmpdir(), "fake-tmux-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tmux"), SCRIPT);
  chmodSync(join(dir, "tmux"), 0o755);
  writeFileSync(join(dir, "calls.log"), "");
  const answer: FakeTmux["answer"] = ({ stdout = "", stderr = "", code = 0, hang = false, die = false }) => {
    writeFileSync(join(dir, "stdout"), stdout);
    writeFileSync(join(dir, "stderr"), stderr);
    writeFileSync(join(dir, "code"), String(code));
    if (hang) writeFileSync(join(dir, "hang"), "");
    else rmSync(join(dir, "hang"), { force: true });
    if (die) writeFileSync(join(dir, "die"), "");
    else rmSync(join(dir, "die"), { force: true });
  };
  const screen: FakeTmux["screen"] = ({ paneId, command, capture }) => {
    if (paneId !== undefined) writeFileSync(join(dir, "paneid"), paneId);
    if (command !== undefined) writeFileSync(join(dir, "command"), command);
    if (capture !== undefined) writeFileSync(join(dir, "capture"), capture);
  };
  answer({});
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  if (opts.timeoutMs !== undefined) process.env.CORPS_TMUX_TIMEOUT_MS = String(opts.timeoutMs);
  return {
    answer,
    screen,
    calls: () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
};
