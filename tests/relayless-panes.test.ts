// 启动即没连上 corps MCP 的 pane 回收: 判据 (纯函数) + 一拍的行为 (空闲 / 宽限期 / 熔断 / 判不出不动)
// 运行: npx tsx tests/relayless-panes.test.ts
import assert from "node:assert/strict";
import type { ProcRow } from "../src/daemon/legacy-panes.js";
import { createRelaylessPaneReaper, isRelayArgs, isRelaylessCandidate, relaylessPanes, startAgeMs } from "../src/daemon/relayless-panes.js";

// ── argv 判据 ─────────────────────────────────────────────
const S = "/home/u/.corps/state";
const CLI = `claude --resume a --settings ${S}/session-hooks-stop.json --mcp-config ${S}/session-mcp-sock.json --model sonnet`;
assert.equal(isRelaylessCandidate(CLI), true, "新启动行的 claude");
assert.equal(isRelaylessCandidate(`codebuddy --mcp-config=${S}/session-mcp-sock.json`), true, "--mcp-config=path 写法");
assert.equal(isRelaylessCandidate(`claude --mcp-config ${S}/session-mcp-sock.json`), true, "行尾");
assert.equal(isRelaylessCandidate(`claude --mcp-config ${S}/session-mcp.json`), false, "旧产物归 legacy-panes");
assert.equal(isRelaylessCandidate("claude --resume a"), false, "没带 corps MCP 配置的 CLI 不判");
assert.equal(isRelaylessCandidate(`claude --mcp-config /home/u/mine/other.json`), false, "用户自己的 MCP 配置");
assert.equal(isRelaylessCandidate(`grep -r session-mcp-sock.json ${S}`), false, "随手 grep 的子进程不是 CLI");
assert.equal(isRelaylessCandidate(`codex resume sid -c mcp_servers.corps.env.CORPS_DAEMON_SOCK="/s/d.sock"`), false, "codex 不在此列");
assert.equal(isRelaylessCandidate(""), false);

assert.equal(isRelayArgs("node /home/u/develop/wezard/dist/mcp/relay.js"), true, "relay");
assert.equal(isRelayArgs("node /home/u/develop/wezard/.claude/worktrees/x/dist/mcp/relay.js"), true, "worktree 里的 relay");
assert.equal(isRelayArgs("node /usr/lib/node_modules/corps-cli/dist/mcp/server.js"), true, "stdio 全量 server");
assert.equal(isRelayArgs("node /x/dist/mcp/relay.js.bak"), false, "后缀不对");
assert.equal(isRelayArgs("node /x/other/relay.js"), false, "别家的 relay.js");
assert.equal(isRelayArgs("vim dist/mcp/relay.js"), true, "路径形似即算 (宁认有、不错杀)");

// ── startAgeMs: comm 带空格 / 括号也能数对 ───────────────────
//   /proc/<pid>/stat: pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice threads itrealvalue starttime …
const stat = (comm: string, start: number) => `123 (${comm}) S 1 123 123 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 8 0 ${start} 1000 200`;
assert.equal(startAgeMs(stat("claude", 30000), 400), 100_000, "uptime 400s, 起于 300s → 跑了 100s");
assert.equal(startAgeMs(stat("a b) (c", 30000), 400), 100_000, "comm 里带 ') (' 取最后一个 )");
assert.equal(startAgeMs("garbage", 400), undefined);
assert.equal(startAgeMs(stat("claude", 50000), 400), undefined, "起于未来 = 数据不对, 判不出");
assert.equal(startAgeMs(stat("claude", 30000), NaN), undefined);

// ── relaylessPanes: 只看 pane 进程树 ─────────────────────────
//   %1: bash(100) → claude(101) 没有 relay                 → 命中
//   %2: bash(200) → claude(201) → node relay(202)           → 不动
//   %3: bash(300) → sh(301) → claude(302), relay 在 303 (sh 下) → 不动 (树里任何位置有 relay 都算连着)
//   %4: bash(400) → vim                                      → 不动 (没带 corps MCP 的 CLI)
//   %5: bash(500) → claude(501) 无 relay, 别的 pane 有 relay   → 命中 (不看全局)
//   %6: bash(600) → claude(601, 旧 session-mcp.json)         → 不动 (归 legacy-panes)
const R = "node /x/dist/mcp/relay.js";
const procs = new Map<number, ProcRow>([
  [100, { ppid: 1, cmd: "bash" }], [101, { ppid: 100, cmd: CLI }],
  [200, { ppid: 1, cmd: "bash" }], [201, { ppid: 200, cmd: CLI }], [202, { ppid: 201, cmd: R }],
  [300, { ppid: 1, cmd: "bash" }], [301, { ppid: 300, cmd: "sh -c run" }], [302, { ppid: 301, cmd: CLI }], [303, { ppid: 301, cmd: R }],
  [400, { ppid: 1, cmd: "bash" }], [401, { ppid: 400, cmd: "vim notes.txt" }],
  [500, { ppid: 1, cmd: "bash" }], [501, { ppid: 500, cmd: CLI }],
  [600, { ppid: 1, cmd: "bash" }], [601, { ppid: 600, cmd: `claude --mcp-config ${S}/session-mcp.json` }],
]);
const panes = [100, 200, 300, 400, 500, 600].map((pid, i) => ({ id: `%${i + 1}`, pid }));
assert.deepEqual(relaylessPanes(panes, procs), [{ id: "%1", cliPids: [101] }, { id: "%5", cliPids: [501] }]);
assert.deepEqual(relaylessPanes(panes, new Map()), [], "空快照没有命中");

// ── 一拍的行为 ─────────────────────────────────────────────
const logs: { level: string; obj: any; msg: string }[] = [];
const log: any = { child: () => log };
for (const level of ["debug", "info", "warn", "error"]) log[level] = (obj: any, msg: string) => logs.push({ level, obj, msg });

const mk = (over: Partial<Parameters<typeof createRelaylessPaneReaper>[0]> = {}) => {
  const slept: string[] = [];
  const st = { tmuxOk: true, sleepOk: true, linux: true, now: 1_000_000, busy: new Set<string>(), ages: new Map<number, number | undefined>([[101, 600_000], [501, 600_000]]) };
  const reaper = createRelaylessPaneReaper({
    log,
    supported: () => st.linux,
    listPanes: async () => st.tmuxOk ? { ok: true, panes } : { ok: false, error: "no server" },
    procs: async () => procs,
    bindings: () => [{ target: "t1", pane: "%1" }, { target: "t2", pane: "%2" }, { target: "t5", pane: "%5" }, { target: "t6", pane: "%6" }],
    ageMs: (pid) => st.ages.get(pid),
    isBusy: async (t) => st.busy.has(t),
    sleepPane: async (t) => { slept.push(t); return st.sleepOk ? { ok: true } : { ok: false, reason: "kill-pane failed" }; },
    now: () => st.now,
    ...over,
  });
  return { reaper, slept, st };
};

{ // 空闲、够老、没 relay → sleep; 有 relay / 无痕迹 / 旧启动行的不碰
  const { reaper, slept } = mk();
  const s = await reaper.scan();
  assert.deepEqual(slept, ["t1", "t5"]);
  assert.deepEqual(s, { relayless: 2, slept: 2, busy: 0, young: 0, unknown: 0, refused: 0, failed: 0 });
  assert.equal(logs.filter((l) => l.level === "info").length, 2);
}
{ // 忙的等下一拍; 闲下来再回收
  const { reaper, slept, st } = mk();
  st.busy.add("t1");
  const a = await reaper.scan();
  assert.deepEqual(slept, ["t5"]);
  assert.equal(a.busy, 1);
  st.busy.delete("t1");
  await reaper.scan();
  assert.deepEqual(slept, ["t5", "t1", "t5"], "夹具是静态的, t5 第二拍仍在表里 (真机上 pane 已被收走)");
}
{ // 刚启动的 (宽限期内) 不动; 年龄判不出 = 不动
  const { reaper, slept, st } = mk();
  st.ages.set(101, 30_000);
  st.ages.set(501, undefined);
  const s = await reaper.scan();
  assert.deepEqual(slept, []);
  assert.equal(s.young, 1);
  assert.equal(s.unknown, 1);
  st.ages.set(101, 120_000);
  await reaper.scan();
  assert.deepEqual(slept, ["t1"], "刚好到宽限期就算够老");
}
{ // 判不出 → 什么也不动: tmux 问不出 / 非 Linux / 进程快照为空
  const a = mk(); a.st.tmuxOk = false;
  await a.reaper.scan(); assert.deepEqual(a.slept, [], "tmux 问不出");
  const b = mk(); b.st.linux = false;
  await b.reaper.scan(); assert.deepEqual(b.slept, [], "非 Linux 跳过");
  const c = mk({ procs: async () => new Map() });
  await c.reaper.scan(); assert.deepEqual(c.slept, [], "进程表读失败");
}
{ // 熔断: 同一成员 30 分钟内最多回收 2 次, 之后不再动 (第 3 次起 refused), 窗口滑出后恢复
  const { reaper, slept, st } = mk();
  for (let i = 0; i < 2; i++) { await reaper.scan(); st.now += 60_000; }
  assert.deepEqual(slept, ["t1", "t5", "t1", "t5"]);
  const warnsBefore = logs.filter((l) => l.level === "warn").length;
  const s3 = await reaper.scan();
  assert.equal(s3.refused, 2);
  assert.equal(s3.slept, 0);
  assert.deepEqual(slept.length, 4, "熔断后没有新的 sleep");
  assert.equal(logs.filter((l) => l.level === "warn").length, warnsBefore + 2, "每个成员只在第一次拦下时 warn");
  st.now += 60_000;
  await reaper.scan();
  assert.equal(logs.filter((l) => l.level === "warn").length, warnsBefore + 2, "再次拦下不重复 warn");
  assert.equal(slept.length, 4);
  st.now += 31 * 60_000;
  await reaper.scan();
  assert.equal(slept.length, 6, "窗口滑出后恢复");
}
{ // sleep 失败: 计 failed, 只 warn 一次 (不逐拍刷屏)
  const { reaper, st } = mk();
  st.sleepOk = false;
  const before = logs.filter((l) => l.level === "warn").length;
  const s = await reaper.scan();
  assert.equal(s.failed, 2);
  assert.equal(logs.filter((l) => l.level === "warn").length, before + 2);
}

console.log("relayless-panes: ok");
