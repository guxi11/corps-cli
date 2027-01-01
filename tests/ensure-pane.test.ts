// 注入门 ① (session/ensure-pane.ts): 探活 → 熔断 → --resume 重生 → 重绑 → 挂宪章。
// injectText (room 泵 / 同伴 / 定时任务) 与 dispatch (斜杠命令) 共用这一道门; 这里用假的 tmux 口子直接驱动它,
// 钉住两边曾各写一份、合并时取了哪一边的每个分支 (见 CHANGELOG 第 3 步)。
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { bindCliBackends } from "../src/shared/cli-backends.js";
import { createEnsurePane, type EnsurePaneDeps } from "../src/daemon/session/ensure-pane.js";
import type { AttachState } from "../src/daemon/session/types.js";

type Probe = { state: "session" | "shell" | "gone" | "unknown" };
const log = pino({ level: "silent" });

const mk = (over: {
  probe?: Probe; spawn?: Record<string, unknown>; refusal?: string; missing?: string; killOk?: boolean;
  codexPane?: string; jsonl?: string; owed?: string | undefined; baseline?: string[]; defaultCli?: string;
} = {}) => {
  const calls: string[] = [];
  const stored: Array<Record<string, unknown>> = [];
  const watchers: Array<{ baseline: Set<string> }> = [];
  const retired: string[] = [];
  const killed: string[][] = [];
  const pendings: Array<string | undefined> = [];
  const respawns: Array<[string, string, number]> = [];
  const deps = {
    cfg: { wrc: { defaultCli: over.defaultCli ?? "claude" } } as never, log, store: { set: (_t: string, r: Record<string, unknown>) => { stored.push(r); } } as never,
    ports: {
      probePane: (async () => { calls.push("probe"); return over.probe ?? { state: "session" }; }) as never,
      spawnTmuxClaude: (async (args: Record<string, unknown>) => { calls.push("spawn"); calls.push(`cli:${args.cli}`); return over.spawn ?? { ok: true, tmuxPane: "%new", tmuxSession: "s-new", cwd: "/w2", model: "m2" }; }) as never,
    },
    runTmux: (async (argv: string[]) => { killed.push(argv); return over.killOk === false ? { ok: false, code: 1, stdout: "" } : { ok: true, code: 0, stdout: "" }; }) as never,
    retireShellPane: (async (p: string) => { retired.push(p); }) as never,
    codexPaneForTranscript: (async () => over.codexPane ?? "") as never,
    resumeTranscriptMissing: (() => over.missing) as never,
    listJsonls: () => new Set(over.baseline ?? ["old.jsonl"]),
    respawnRefusal: () => { calls.push("breaker"); return over.refusal; },
    charterFor: () => "CHARTER",
    respawnSpec: () => ({ model: "m1" }),
    noticeExternalImports: () => { calls.push("notice"); },
    refreshPaneIdentity: (_t: string, pane: string) => { calls.push(`identity:${pane}`); },
    startMigrationWatcher: ((_a: unknown, baseline: Set<string>) => { watchers.push({ baseline }); }) as never,
    forkOf: (() => () => true) as never,
    setCharterPending: (_a: unknown, c?: string) => { pendings.push(c); },
    charterOwedOnResume: (_a: unknown, c?: string) => ("owed" in over ? over.owed : c),
    onRespawned: (a: AttachState, oldJsonl: string, before: number) => { respawns.push([a.target, oldJsonl, before]); },
  } as unknown as EnsurePaneDeps;
  const a = {
    target: "user:t", sessionId: "sid", jsonlPath: over.jsonl ?? "/nowhere/s.jsonl", tmuxPane: "%old", tmuxSession: "s-old",
    runningCwd: "/w", model: "m0", justSpawned: false,
  } as unknown as AttachState;
  return { ensure: createEnsurePane(deps), a, calls, stored, watchers, retired, killed, pendings, respawns };
};
const yes = () => true;

// ── 活着的 pane: 原样放行, 不碰重生 ──
{
  const t = mk();
  const r = await t.ensure(t.a, { permitted: yes });
  assert.deepEqual(r, { ok: true, fresh: false });
  assert.deepEqual(t.calls, ["probe"], "活 pane 不问熔断、不起 pane");
  t.a.justSpawned = true;
  assert.deepEqual(await t.ensure(t.a, { permitted: yes }), { ok: true, fresh: true }, "刚生的 pane 要冷启动宽限");
  assert.equal(t.a.justSpawned, true, "justSpawned 的消费归调用方 (注入落定 / afterProbe), 这道门不清它");
}

// ── afterProbe: 探活一出结果就调, 先于任何判决, 且能读到未清的 justSpawned ──
{
  const t = mk({ probe: { state: "unknown" } });
  t.a.justSpawned = true;
  const seen: boolean[] = [];
  const r = await t.ensure(t.a, { permitted: yes, afterProbe: () => { seen.push(t.a.justSpawned === true); t.a.justSpawned = false; } });
  assert.deepEqual(seen, [true]);
  assert.equal(r.ok, false);
}

// ── tmux 没给出定论: 既不贴也不重生, 稍后重发 ──
{
  const t = mk({ probe: { state: "unknown" } });
  const r = await t.ensure(t.a, { permitted: yes });
  assert.equal(r.ok, false);
  assert.equal((r as { kind: string }).kind, "unknown");
  assert.equal((r as { retryable: boolean }).retryable, true);
  assert.deepEqual(t.calls, ["probe"], "无定论不问熔断、不起 pane");
  assert.equal(t.a.tmuxPane, "%old");
}

// ── handoff 携带: 原 CLI 没了就放弃, 绝不重生 ──
{
  const t = mk({ probe: { state: "gone" } });
  const r = await t.ensure(t.a, { permitted: yes, noRespawn: true });
  assert.equal((r as { kind: string }).kind, "no-respawn");
  assert.equal((r as { retryable: boolean }).retryable, false);
  assert.ok(!t.calls.includes("spawn") && !t.calls.includes("breaker"));
}

// ── 转录没了: 不可重试, 且不消耗熔断额度 ──
{
  const t = mk({ probe: { state: "gone" }, missing: "no transcript" });
  const r = await t.ensure(t.a, { permitted: yes });
  assert.equal((r as { kind: string }).kind, "skipped");
  assert.equal((r as { retryable: boolean }).retryable, false);
  assert.match((r as { reason: string }).reason, /respawn skipped: no transcript/);
  assert.ok(!t.calls.includes("breaker"), "转录缺失在熔断之前判");
}

// ── 熔断: 可重试 (窗口滑出后 pump 的下一轮自然恢复), 不起 pane ──
{
  const t = mk({ probe: { state: "gone" }, refusal: "5 次" });
  const r = await t.ensure(t.a, { permitted: yes });
  assert.equal((r as { kind: string }).kind, "breaker");
  assert.equal((r as { retryable: boolean }).retryable, true);
  assert.match((r as { reason: string }).reason, /^respawn 已熔断: 5 次$/);
  assert.ok(!t.calls.includes("spawn"));
}

// ── 起不来: kind spawn, retryable 照 spawn 的说法, 绑定原样不动 ──
for (const [retryable, expected] of [[undefined, true], [true, true], [false, false]] as const) {
  const t = mk({ probe: { state: "gone" }, spawn: { ok: false, reason: "boom", ...(retryable === undefined ? {} : { retryable }) } });
  const r = await t.ensure(t.a, { permitted: yes });
  assert.equal((r as { kind: string }).kind, "spawn");
  assert.equal((r as { retryable: boolean }).retryable, expected);
  assert.equal((r as { reason: string }).reason, "respawn failed: boom");
  assert.equal(t.a.tmuxPane, "%old", "失败不抹 pane id / tmuxSession —— 下一条入站再试");
  assert.equal(t.a.tmuxSession, "s-old");
  assert.equal(t.stored.length, 0);
}

// ── 重生成功 (shell 残骸): 重绑 + 落盘 + 退役旧 shell + 跟分叉 + 挂宪章 ──
{
  const t = mk({ probe: { state: "shell" } });
  const r = await t.ensure(t.a, { permitted: yes });
  assert.deepEqual(r, { ok: true, fresh: true });
  assert.equal(t.a.tmuxPane, "%new");
  assert.equal(t.a.tmuxSession, "s-new");
  assert.equal(t.a.runningCwd, "/w2");
  assert.equal(t.a.model, "m2", "记真落地的模型");
  assert.deepEqual(t.retired, ["%old"], "只有 shell 残骸才退役旧 pane");
  assert.equal(t.stored.length, 1);
  assert.equal(t.stored[0]!.tmuxPane, "%new");
  assert.ok(t.calls.includes("identity:%new"));
  assert.equal(t.watchers.length, 1, "--resume 会分叉转录, 要跟");
  assert.deepEqual([...t.watchers[0]!.baseline], ["old.jsonl"]);
  assert.deepEqual(t.pendings, ["CHARTER"], "重生后宪章重挂");
  assert.equal(t.respawns.length, 1, "重生成功 → onRespawned 一次 (bg-lost 补报)");
  assert.deepEqual(t.respawns[0]!.slice(0, 2), ["user:t", "/nowhere/s.jsonl"], "带旧进程写的 transcript");
  assert.ok(t.respawns[0]![2] <= Date.now(), "before = 起新进程之前的时刻");
}
// 同上, gone (pane 都没了): 没有旧 shell 可退役; /clear 自带 watcher 时不再另起
{
  const t = mk({ probe: { state: "gone" } });
  const r = await t.ensure(t.a, { permitted: yes, skipForkWatch: true });
  assert.equal(r.ok, true);
  assert.deepEqual(t.retired, [""], "gone 时传空串 (retireShellPane 对空串什么也不做)");
  assert.equal(t.watchers.length, 0);
}
// 宪章: 上下文里已有就不重挂; codex 不挂 (developer_instructions 已带)
{
  const t = mk({ probe: { state: "gone" }, owed: undefined });
  await t.ensure(t.a, { permitted: yes });
  assert.deepEqual(t.pendings, [undefined]);
  bindCliBackends({ defaultCli: "codex", projectsDirOverride: "/tmp/ensure-pane-codex-root" });
  try {
    const c = mk({ probe: { state: "gone" }, jsonl: "/tmp/ensure-pane-codex-root/2026/rollout-x.jsonl", defaultCli: "codex" });
    await c.ensure(c.a, { permitted: yes });
    assert.deepEqual(c.pendings, [undefined], "codex 不重挂宪章 (developer_instructions 已带)");
    assert.ok(c.calls.includes("cli:codex"), "按转录路径认后端");
  } finally { bindCliBackends({}); }
}
// ── 旧绑定后端 ≠ 当前默认 CLI (codebuddy 绑定 vs defaultCli=tclaude): 仍按原绑定 CLI 重生, 不报 skipped ──
{
  bindCliBackends({ defaultCli: "tclaude" });
  try {
    const old = mk({ probe: { state: "gone" }, defaultCli: "tclaude", jsonl: join(homedir(), ".codebuddy/projects/p/s.jsonl") });
    const r = await old.ensure(old.a, { permitted: yes });
    assert.equal(r.ok, true, "旧绑定后端照常重生, 不因 defaultCli 变了就跳过");
    assert.ok(old.calls.includes("spawn"), "要起 pane");
    assert.ok(old.calls.includes("cli:codebuddy"), "用原绑定的 CLI (codebuddy) 重启, 不用当前默认 tclaude");
    assert.ok(!old.calls.includes("cli:tclaude"));
    const cur = mk({ probe: { state: "gone" }, defaultCli: "tclaude", jsonl: join(homedir(), ".tclaude/projects/p/s.jsonl") });
    assert.equal((await cur.ensure(cur.a, { permitted: yes })).ok, true, "当前默认后端照常重生");
    assert.ok(cur.calls.includes("cli:tclaude"));
  } finally { bindCliBackends({}); }
}
// spawn 没回 tmuxSession: 沿用旧的 (原 injectText 口径; 原 dispatch 会当失败)
{
  const t = mk({ probe: { state: "gone" }, spawn: { ok: true, tmuxPane: "%n2" } });
  assert.equal((await t.ensure(t.a, { permitted: yes })).ok, true);
  assert.equal(t.a.tmuxSession, "s-old");
}

// ── 授权中途撤了 ──
// ① 起 pane 之前 (拿 codex pane 之后): 什么也不碰
{
  const t = mk({ probe: { state: "gone" }, codexPane: "%cx" });
  t.a.tmuxPane = "";
  const r = await t.ensure(t.a, { permitted: () => false });
  assert.equal((r as { kind: string }).kind, "withdrawn");
  assert.equal((r as { stage: string }).stage, "recover");
  assert.equal(t.a.tmuxPane, "", "撤权后不把恢复出的 pane 写进绑定");
  assert.deepEqual(t.calls, []);
}
// ② 探活之后 (permitted 在探活期间翻成 false): 不重生
{
  const t = mk({ probe: { state: "gone" } });
  let n = 0;
  const r = await t.ensure(t.a, { permitted: () => ++n < 1 });
  assert.equal((r as { kind: string }).kind, "withdrawn");
  assert.ok(!t.calls.includes("spawn"));
}
// ③ 探活期间绑定换了 pane (别的路径重绑): 撤, 不在别人的绑定上重生
{
  const t = mk({ probe: { state: "gone" } });
  const swap = { permitted: yes, afterProbe: () => { t.a.tmuxPane = "%other"; } };
  const r = await t.ensure(t.a, swap);
  assert.equal((r as { kind: string }).kind, "withdrawn");
  assert.ok(!t.calls.includes("spawn"));
}
// ④ 新 pane 生出来之后撤: 只杀这只新生的 (绝不动旧执行者), 不绑定
{
  const t = mk({ probe: { state: "shell" } });
  let n = 0;
  // 第 1 次 (探活后) 放行, 第 2 次 (起 pane 后) 撤
  const r = await t.ensure(t.a, { permitted: () => ++n < 2 });
  assert.equal((r as { kind: string }).kind, "withdrawn");
  assert.equal((r as { stage: string }).stage, "spawn");
  assert.match((r as { reason: string }).reason, /new pane removed before injection/);
  assert.deepEqual(t.killed, [["kill-pane", "-t", "%new"]]);
  assert.equal(t.a.tmuxPane, "%old", "撤权的新 pane 不绑定");
  assert.equal(t.stored.length, 0);
  assert.deepEqual(t.retired, [], "旧 shell 也不退役 —— 绑定没换");
}
// ⑤ 清理失败: 明说「不确定」, 不可重试, 带上新 pane id 供对账
{
  const t = mk({ probe: { state: "gone" }, killOk: false });
  let n = 0;
  const r = await t.ensure(t.a, { permitted: () => ++n < 2 }) as { kind: string; uncertain?: boolean; retryable: boolean; reason: string };
  assert.equal(r.kind, "withdrawn");
  assert.equal(r.uncertain, true);
  assert.equal(r.retryable, false);
  assert.match(r.reason, /reconcile new pane %new/);
}
// ⑥ 起不来 + 同时撤权: 报撤权 (没有新 pane 可清, 也不改绑定)
{
  const t = mk({ probe: { state: "gone" }, spawn: { ok: false, reason: "boom" } });
  let n = 0;
  const r = await t.ensure(t.a, { permitted: () => ++n < 2 }) as { kind: string; reason: string; uncertain?: boolean };
  assert.equal(r.kind, "withdrawn");
  assert.equal(r.reason, "respawn permission withdrawn; binding withheld");
  assert.equal(r.uncertain, undefined);
  assert.deepEqual(t.killed, []);
}

// ⑦ recheckAfterProbe:false (dispatch 的口径): 探活之后授权撤了也不在这里静默收手 —— 往下走, 起 pane 之后才核 (杀掉新 pane)
{
  const t = mk({ probe: { state: "gone" } });
  const r = await t.ensure(t.a, { permitted: () => false, recheckAfterProbe: false }) as { kind: string; stage?: string };
  assert.equal(r.kind, "withdrawn");
  assert.equal(r.stage, "spawn", "走到了起 pane 之后才撤");
  assert.ok(t.calls.includes("spawn"));
  assert.deepEqual(t.killed, [["kill-pane", "-t", "%new"]]);
  // 活 pane: 根本不核, 直接放行 (物理层的 guard 自己会拒)
  const live = mk();
  assert.deepEqual(await live.ensure(live.a, { permitted: () => false, recheckAfterProbe: false }), { ok: true, fresh: false });
}
// ⑧ 会话换了 sid (/clear 迁移落在探活期间): 探活后不算撤权 (dispatch 原口径), 起 pane 期间换身则撤 —— 重绑会把旧 sid 写回绑定
{
  const t = mk({ probe: { state: "session" } });
  const r = await t.ensure(t.a, { permitted: yes, recheckAfterProbe: false, afterProbe: () => { t.a.sessionId = "sid-rotated"; } });
  assert.deepEqual(r, { ok: true, fresh: false }, "活 pane: sid 变了照常放行");
  const u = mk({ probe: { state: "gone" } });
  const w = await u.ensure(u.a, { permitted: yes, recheckAfterProbe: false, afterProbe: () => { u.a.sessionId = "sid-rotated"; } }) as { kind: string; stage?: string };
  assert.equal(w.kind, "withdrawn");
  assert.equal(w.stage, "spawn");
  assert.equal(u.stored.length, 0, "不把旧 sid 写回绑定");
  assert.deepEqual(u.killed, [["kill-pane", "-t", "%new"]]);
}

console.log("ensure-pane: 活 pane 放行 / 无定论不重生 / handoff 不重生 / 转录缺失与熔断先于起 pane / 起不来不动绑定 / 重生重绑落盘退役挂宪章 / 三处撤权各自收口");
