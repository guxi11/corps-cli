// 单元测试: daemon/session/pane-io.ts 的 paneLiveness 三态判活 —
// 运行: npx tsx tests/pane-liveness.test.ts
//
// 为什么值得单独钉住: 探活以前是布尔 — `display-message` 只要不是「成功且回显同一个
// pane id」就算 pane 死了, 而 tmux server 卡住时它最常见的失败是**超时**。于是 server
// 一打嗝, 所有 pane 都"死"一遍, 每条消息都给会话重生一个 pane: 2026-10-14 实测 7 分钟
// 之内同一个 wizard 被重生 3 次 (22:43 → %656, 22:49 → %660, 22:50 → %661), 每次都用
// `--resume` 起新 pane、作废会话的现有输入队列。修法是让"问不出来"和"真的没了"分开:
// 只有 tmux 明确报「没有这个 pane / 没有 server」才叫 gone, 超时一律 unknown, 调用方
// (injectText / dispatch 的 inject job) 对 unknown 既不贴也不重生。
//
// 被测的是真 `paneLiveness` + 真 `runTmux`: PATH 最前放一个假 `tmux` 可执行文件 (tests/support/fake-tmux.ts)
// 回放各种答案; 超时那一条让假 tmux 阻塞, 走 runTmux 真实的「子进程挂住 → 硬超时 → timedOut」链路。
import assert from "node:assert";
import { installFakeTmux } from "./support/fake-tmux.js";

// runTmux 的硬超时在 import 时读 env: 假 tmux 必须先装好、超时先设短, 再动态 import 被测模块。
const tmux = installFakeTmux({ timeoutMs: 600 });
const { paneLiveness } = await import("../src/daemon/session/pane-io.js");
const { runTmux } = await import("../src/daemon/spawn-tmux.js");

/** 让假 tmux 对下一次 display-message 给定答案, 再问被测函数。 */
const probeWith = async (
  r: Partial<{ stdout: string; stderr: string; code: number; hang: boolean }>,
  paneId = "%7",
): Promise<string> => {
  tmux.answer(r);
  return paneLiveness(paneId);
};

let passed = 0;
let failed = 0;
const t = async (name: string, fn: () => Promise<void>): Promise<void> => {
  try {
    await fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(e as Error).message}`);
  }
};

await t("echo 回同一个 pane id = alive", async () => {
  assert.equal(await probeWith({ stdout: "%7\n" }), "alive");
  assert.deepEqual(tmux.calls().at(-1)?.slice(0, 2), ["display-message", "-p"]);
});

await t("tmux 明说 can't find pane = gone", async () => {
  assert.equal(await probeWith({ code: 1, stderr: "can't find pane: %7" }), "gone");
});

await t("server 没了 = gone (它的 pane 当然也没了)", async () => {
  assert.equal(await probeWith({ code: 1, stderr: "no server running on /tmp/tmux-501/default" }), "gone");
});

await t("空 pane id = gone, 不起子进程", async () => {
  const before = tmux.calls().length;
  assert.equal(await probeWith({}, ""), "gone");
  assert.equal(tmux.calls().length, before, "不该问 tmux");
});

await t("退 0 但输出为空 = gone (tmux 3.6a 对死 pane 的答法)", async () => {
  // 2026-11-19 实测 tmux 3.6a: display-message -p -t %3525 对一个已经不在的 pane
  // 退 0、输出空串。旧 tmux 在这里报 "can't find pane" 退 1。判成 unknown 的话,
  // 升级后 tmux server 一重启, 所有绑定都指向死 pane, 消息永远「探活无定论」卡住。
  assert.equal(await probeWith({ stdout: "\n" }), "gone");
});

await t("回答的不是同一个 pane id = unknown (不敢当它死了)", async () => {
  assert.equal(await probeWith({ stdout: "%8\n" }), "unknown");
});

await t("命令没跑完就被信号杀掉 (code null, 无 timedOut) = unknown", async () => {
  assert.equal(await probeWith({ die: true }), "unknown");
});

await t("真·卡住的 tmux (子进程阻塞 + 硬超时) = unknown, 不是 gone", async () => {
  // 假 tmux 对 display-message 阻塞不返回; 超时由 runTmux 自己的硬超时给 (这里设 600ms),
  // 结果里必须带 timedOut —— 探活就靠它把「问不出来」和「真的没了」分开。
  assert.equal(await probeWith({ hang: true }), "unknown");
  const direct = await runTmux(["display-message", "-p", "-t", "%7", "#{pane_id}"]);
  assert.equal(direct.timedOut, true, "runTmux 的超时路径必须标 timedOut — 探活就靠它");
});

tmux.dispose();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
