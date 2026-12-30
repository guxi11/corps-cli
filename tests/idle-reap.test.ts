// 空闲回收 (wrc.mirror.idleReapMin): 阈值 + 豁免矩阵 (纯函数), 外加 bridge / index 接线的源码钉。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { idleSkipReason, idleThresholdMs, lastActiveOf, paneBornAt, owingUids, ballInHandUids, type IdleCandidate } from "../src/daemon/idle-reap.js";
import { buildClosedDone } from "../src/shared/room-overdue.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";
import { ConfigSchema } from "../src/shared/config.js";
import { mkdtempSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastRecordMs, openToolUses } from "../src/daemon/peers.js";

const MIN = 60_000;
const now = 1_000_000_000_000;
const idleMs = 60 * MIN;
const idle = (over: Partial<IdleCandidate> = {}): IdleCandidate => ({
  lastActiveAt: now - 61 * MIN, watched: false, inFlight: false, ...over,
});

// ── ① 阈值 ──
assert.equal(idleSkipReason(idle(), now, idleMs), undefined, "闲过 61 分钟 → 收");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 60 * MIN }), now, idleMs), undefined, "恰好到阈值 → 收");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 59 * MIN }), now, idleMs), "recent", "59 分钟 → 不收");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 10 * MIN }), now, 5 * MIN), undefined, "阈值按传入的 idleMs (热改)");
assert.equal(idleSkipReason(idle(), now, 0), "disabled", "0 = 关闭");
assert.equal(idleSkipReason(idle({ lastActiveAt: 0 }), now, idleMs), "activity unknown", "不知道最后活动 → 不收");

// ── ② 豁免 (即使早已闲过阈值) ──
assert.equal(idleSkipReason(idle({ veto: "owns scheduled task" }), now, idleMs), "owns scheduled task", "名下有定时任务");
assert.equal(idleSkipReason(idle({ veto: "pending approval" }), now, idleMs), "pending approval", "挂着审批");
assert.equal(idleSkipReason(idle({ watched: true }), now, idleMs), "watched", "人正 attach 着看");
assert.equal(idleSkipReason(idle({ inFlight: true }), now, idleMs), "in flight", "正在出生 / 有注入在途");

// ── ③ 配置: 默认 60, 热生效 ──
const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } });
assert.equal(cfg.wrc.mirror.idleReapMin, 60, "idleReapMin 默认 60 分钟");
const conf = readFileSync(new URL("../src/shared/config.ts", import.meta.url), "utf8");
assert.match(conf, /idleReapMin: hot\(/, "idleReapMin 标记为热生效");
assert.equal(cfg.wrc.mirror.idleReapWaitingMin, 5, "idleReapWaitingMin 默认 5 分钟");
assert.match(conf, /idleReapWaitingMin: hot\(/, "idleReapWaitingMin 标记为热生效");

// ── ③b 两档阈值: 不欠活的取小, 欠活的只认普通档; 普通档关着时只有不欠活的有阈值 ──
assert.equal(idleThresholdMs(15 * MIN, 5 * MIN, true), 5 * MIN, "不欠活 → 短档");
assert.equal(idleThresholdMs(15 * MIN, 5 * MIN, false), 15 * MIN, "欠活 → 普通档");
assert.equal(idleThresholdMs(3 * MIN, 5 * MIN, true), 3 * MIN, "普通档更短时不被等待档拉长");
assert.equal(idleThresholdMs(0, 5 * MIN, true), 5 * MIN, "普通档关着、短档开着 → 不欠活的有阈值");
assert.equal(idleThresholdMs(0, 5 * MIN, false), 0, "普通档关着 → 欠活的不是候选");
assert.equal(idleThresholdMs(15 * MIN, 0, true), 15 * MIN, "等待档关着 → 照普通档");
assert.equal(idleThresholdMs(0, 0, true), 0, "两档都关 = 0");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 6 * MIN }), now, idleThresholdMs(15 * MIN, 5 * MIN, true)), undefined, "不欠活 + 闲 6 分钟 (< 15) → 收");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 6 * MIN }), now, idleThresholdMs(15 * MIN, 5 * MIN, false)), "recent", "欠活 + 闲 6 分钟 → 不收");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 6 * MIN, veto: "owns scheduled task" }), now, idleThresholdMs(15 * MIN, 5 * MIN, true)), "owns scheduled task", "短档不绕过外部否决");
assert.equal(idleSkipReason(idle({ lastActiveAt: now - 6 * MIN, watched: true }), now, idleThresholdMs(15 * MIN, 5 * MIN, true)), "watched", "短档不绕过 watched");

// ── ③c owingUids: 账本判据 (严格: 持有任何未关账即欠活; 只有派出账或没有账的不在集合里) ──
{
  const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), P = H("p1");
  const need = { kind: "reply" as const, status: "need" as const, statusGiven: true, origin: "tool" as const };
  const calc = (...ss: ReturnType<typeof mkRoom>[]): string[] => [...owingUids(ss, buildClosedDone(ss))].sort();
  // 派出去等交代: 欠活的是接活的 B, 派活的 A 不欠
  const r1 = mkRoom("adhoc:a", [A, B]);
  say(r1, { author: A, kind: "ask", to: [B], text: "干活" }, { now: 0 });
  assert.deepEqual(calc(r1), [B.id], "A 派给 B: B 持有未关账 → 欠活; A 只在等 → 不欠");
  // 账关了 → 谁都不欠
  const r2 = mkRoom("adhoc:b", [A, B]);
  const ask2 = say(r2, { author: A, kind: "ask", to: [B], text: "干活" }, { now: 0 });
  say(r2, { author: B, kind: "reply", re: [ask2.id], status: "done", statusGiven: true, text: "ok" }, { now: 1 });
  assert.deepEqual(calc(r2), [], "账都关了 → 谁都不欠 (纯空闲也走短档)");
  // 自己手里有活 (又转派别人) → 仍欠
  const r3 = mkRoom("adhoc:c", [A, B, C]);
  say(r3, { author: A, kind: "ask", to: [B], text: "活" }, { now: 0 });
  say(r3, { author: B, kind: "ask", to: [C], text: "转派" }, { now: 1 });
  assert.deepEqual(calc(r3), [B.id, C.id].sort(), "B 既持有 A 的账又派给 C → 欠; A 不欠");
  // holder 回 need 给 wizard 提问者: holder 仍持有未关账 (严格口径: 球在提问者也算欠), 提问者也欠 (球在它手里)
  const r4 = mkRoom("adhoc:d", [A, B]);
  const ask4 = say(r4, { author: A, kind: "ask", to: [B], text: "活" }, { now: 0 });
  say(r4, { author: B, ...need, re: [ask4.id], text: "要补信息" }, { now: 1 });
  assert.deepEqual(calc(r4), [A.id, B.id].sort(), "B 回 need: B 持有未关账 → 欠; 球在 A 手里 → A 也欠");
  say(r4, { author: A, kind: "say", re: [ask4.id], text: "补充" }, { now: 2 });
  assert.deepEqual(calc(r4), [B.id], "A 已回应 → A 不欠; B 仍持有 → 欠");
  // 对人 need: 原账球在人手里, 但 A 仍持有它 → 严格口径下 A 欠; B 派给 A 等 A → 不欠
  const r5 = mkRoom("adhoc:e", [A, B, P]);
  const ask5 = say(r5, { author: B, kind: "ask", to: [A], text: "要拍板" }, { now: 0 });
  say(r5, { author: A, ...need, re: [ask5.id], to: [P], text: "选哪个?" }, { now: 1 });
  assert.deepEqual(calc(r5), [A.id], "A 对人 need 后仍持有原账 → 欠 (严格); B 只在等 A → 不欠");
  // 待批的 join-req 算 host 手里的活
  const r6 = mkRoom("adhoc:f", [A, B]);
  say(r6, { author: C, kind: "join-req", text: "想进群" }, { now: 3 });
  assert.deepEqual(calc(r6), [A.id], "host A 手上有待批的 join-req → 欠");
  // 跨 room 汇总: 任一 room 持有未关账即欠
  const r7 = mkRoom("adhoc:g", [A, C]);
  say(r7, { author: C, kind: "ask", to: [A], text: "另一件" }, { now: 0 });
  assert.deepEqual(calc(r1, r7), [A.id, B.id].sort(), "跨 room: A 在 r7 持有 → 欠; B 在 r1 持有 → 欠; C 只派出 → 不欠");
  // ballInHandUids (超 pane 上限用, 比 owingUids 宽): 只数「球在自己手里」的
  const inHand = (...ss: ReturnType<typeof mkRoom>[]): string[] => [...ballInHandUids(ss, buildClosedDone(ss))].sort();
  assert.deepEqual(inHand(r1), [B.id], "A 派给 B: 球在 B 手里 → B; 派出方 A 不算");
  assert.deepEqual(inHand(r2), [], "账关了 → 没有");
  assert.deepEqual(inHand(r4), [B.id], "r4 此刻 A 已补充回应 → 球回到 holder B 手里");
  assert.deepEqual(inHand(r5), [], "A 对人 need: 球在人手里 → A 醒来靠人回话, 不算球在手里 (owingUids 严格口径下它仍算欠)");
  // 人派的账 (human asker) 也是 holder 欠活
  const r8 = mkRoom("chat:wr_h", [A, P]);
  say(r8, { author: P, kind: "say", text: "帮我看下" }, { now: 0 });
  assert.deepEqual(calc(r8), [A.id], "人对 host 的未点名话开 human duty → host 欠");
}


// ── ④ 源码钉: bridge 侧 ──
const src = readFileSync(new URL("../src/daemon/mirror-bridge.ts", import.meta.url), "utf8");
// 步 2 之后 reap* / 忙闲判定各有自己的模块: 门面只剩装配与活动时钟
const reapSrc = readFileSync(new URL("../src/daemon/session/reap.ts", import.meta.url), "utf8");
const statusSrc = readFileSync(new URL("../src/daemon/session/status.ts", import.meta.url), "utf8");
const reaper = (() => {
  const a = reapSrc.indexOf("const reapIdle: Reaper[\"reapIdle\"]");
  const b = reapSrc.indexOf("const reapUnborn", a);
  assert.ok(a >= 0 && b > a, "reapIdle 切片");
  return reapSrc.slice(a, b);
})();
assert.ok(reaper.includes("seenAt.get(target)") && reaper.includes("transcriptActiveAt(target)") && !reaper.includes("mtimeMs"), "空闲 = 本进程见到的活动与 transcript 最后一条真记录取晚者, 不看 mtime");
assert.ok(reaper.includes("putDownPane(pane"), "kill 前过 putDownPane (截屏判忙 + watched)");
assert.ok(reaper.includes("skip?.(target, sessionId)"), "外部否决 (任务 / 审批) 生效");
assert.ok(reaper.includes("queues.has(sessionId)") && reaper.includes("spawningPanes.has(pane)"), "出生中 / 注入在途不收");
assert.ok(!reaper.includes("store.drop") && !reaper.includes("downPane("), "只收 pane, 不动绑定");
const putDown = statusSrc.slice(statusSrc.indexOf("const putDownPane = async"), statusSrc.indexOf("const putDownPane = async") + 800);
assert.ok(putDown.includes("paneIsBusy("), "putDownPane 截屏判忙");
// 步 4b: tail 的条目先进核心的 feedItem (touch → 新 pane 静默门 → 派发 item 事件), 不再是 presenter 的 onItem 开头。
assert.ok(/const feedItem = \(a: AttachState, item: RenderItem\): void => \{\s*touch\(a\.target\);/.test(src), "tail 每条条目 (含 turn_end) 都刷新活动时钟");
assert.equal((src.match(/touch\((?:a\.)?target\);\s*rememberInject\(/g) ?? []).length, 2, "两条注入路径落 pane 前刷新活动时钟");

// ── ⑤ 源码钉: index 接线现读配置 ──
const idx = readFileSync(new URL("../src/daemon/index.ts", import.meta.url), "utf8");
const wiring = idx.slice(idx.indexOf("const idleSweep = (): void => {"), idx.indexOf("setInterval(idleSweep"));
assert.ok(wiring.includes("cfg.wrc.mirror.idleReapMin"), "每轮现读 idleReapMin (热生效)");
assert.ok(wiring.includes("reapVeto()"), "与 maxPanes 共用豁免");
assert.ok(!/notify|sendText|replyStream|sendMessage/.test(wiring), "只打日志, 不往群里发");

// ── ⑥ 活动时刻取 transcript 最后一条真记录, 不取 mtime (本次根因) ──
{
  const dir = mkdtempSync(join(tmpdir(), "idle-reap-"));
  try {
    const f = join(dir, "s.jsonl");
    const real = "2026-11-22T03:46:28.758Z";
    writeFileSync(f, [
      { type: "assistant", timestamp: real, message: { role: "assistant", content: [] } },
      { type: "system", subtype: "turn_duration", timestamp: real },
      { type: "data-flow-records", v: 1 },
      { type: "mode", mode: "normal" },
      { type: "last-prompt", lastPrompt: "x" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    utimesSync(f, new Date(), new Date()); // 外部把闲置会话碰新: mtime = 此刻
    assert.equal(lastRecordMs(f), Date.parse(real), "元数据行 / mtime 都不算活动, 取最后一条带时间戳的记录");
    const g = join(dir, "fresh.jsonl");
    writeFileSync(g, JSON.stringify({ type: "mode", mode: "normal" }) + "\n");
    assert.equal(lastRecordMs(g), 0, "没说过话的会话没有带时间戳的记录 → 0 (调用方回落 mtime)");
    assert.equal(lastRecordMs(join(dir, "missing.jsonl")), 0, "读不到 → 0");
    const h = join(dir, "numeric.jsonl");
    writeFileSync(h, JSON.stringify({ type: "assistant", timestamp: 1_700_000_000_000 }) + "\n");
    assert.equal(lastRecordMs(h), 1_700_000_000_000, "CodeBuddy 的数字时间戳");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
assert.ok(/const mtimeOf = \(target: string\): number => transcriptActiveAt\(target\) \|\| now;/.test(reapSrc), "pane 上限的「最久没动」排序同口径");
// 关系图 / 名册的 lastActivity 同口径: 只认 transcript 最后一条真记录, mtime 仅作回落 (外部碰新不算活动)
{
  const peer = statusSrc.slice(statusSrc.indexOf("const peerInfoOf = async"), statusSrc.indexOf("const byRecent = "));
  assert.ok(peer.includes("lastRecordMs(jsonlPath) || statSync(jsonlPath).mtimeMs"), "peerInfoOf 的 lastActivity 优先 lastRecordMs, 拿不到才回落 mtime");
  assert.ok(src.includes("lastActivity: (target) => transcriptActiveAt(target)"), "bridge.lastActivity 与 transcriptActiveAt / 空闲回收同口径");
}
assert.ok(idx.slice(idx.indexOf("const idleSweep"), idx.indexOf("setInterval(idleSweep")).includes('"idle reap sweep"') && !/if \(r\.reaped\.length\) log\.info/.test(wiring), "每轮清扫都留日志");

// ── ⑦ 刚重生的 pane 不被回收 (BobZane 每 5 分钟被杀又拉起的死循环) ──
{
  const staleTranscript = now - 304 * MIN; // transcript 最后一条真记录: 5 小时前
  const justBorn = paneBornAt(now, 29); // 29s 前 respawn
  assert.equal(justBorn, now - 29_000, "etime 折成出生时刻");
  assert.equal(paneBornAt(now, undefined), 0, "认不出年龄 → 0, 不参与取最晚");
  const young = lastActiveOf({ transcriptAt: staleTranscript, paneBornAt: justBorn });
  assert.equal(idleSkipReason(idle({ lastActiveAt: young }), now, idleMs), "recent", "旧 transcript + 刚重生 → 不收");
  // 旧 transcript + pane 早就起来了且之后毫无动静 → 照旧回收
  const old = lastActiveOf({ transcriptAt: staleTranscript, paneBornAt: paneBornAt(now, 200 * 60) });
  assert.equal(idleSkipReason(idle({ lastActiveAt: old }), now, idleMs), undefined, "旧 transcript + 旧 pane + 无新活动超过 idleReapMin → 照旧收");
  assert.equal(lastActiveOf({ seenAt: now - MIN, transcriptAt: staleTranscript, paneBornAt: 0 }), now - MIN, "三个时钟取最晚");
  assert.equal(lastActiveOf({}), 0, "全不知道 → 0 (activity unknown, 不收)");
}
assert.ok(reaper.includes("lastActiveOf(") && reaper.includes("paneBornAt(now") && reaper.includes("psSnap()"), "reapIdle 把 pane 出生时刻并进活动时钟");
assert.ok(!reaper.includes("lastRecordMs") && !reaper.includes("mtimeMs"), "仍不信外部 mtime");
assert.ok(wiring.length > 0 && idx.slice(idx.indexOf("const reapVeto"), idx.indexOf("const serialReap")).includes('"wake owed"'), "有待投唤醒行的 pane 不收");

// ── ⑧ 上一个进程留下的悬空 tool_use 不算「停在审批卡」 (唤醒贴不进去的根因) ──
{
  const dir = mkdtempSync(join(tmpdir(), "idle-reap-hang-"));
  try {
    const f = join(dir, "s.jsonl");
    const t0 = Date.parse("2026-11-22T15:13:00.165Z");
    writeFileSync(f, JSON.stringify({ type: "assistant", timestamp: "2026-11-22T15:13:00.165Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }) + "\n");
    assert.deepEqual(openToolUses(f), ["Bash"], "不给 sinceMs: 照旧悬着");
    assert.deepEqual(openToolUses(f, t0 - 1), ["Bash"], "CLI 进程在它之前启动 → 它可能在等审批, 照旧悬着");
    assert.deepEqual(openToolUses(f, t0 + 1), [], "CLI 进程在它之后才启动 (resume 出来的) → 不可能在等审批, 不算悬着");
    const g = join(dir, "nots.jsonl");
    writeFileSync(g, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Read", input: {} }] } }) + "\n");
    assert.deepEqual(openToolUses(g, t0 + 1), ["Read"], "认不出时间戳 → 朝『有人在等』的方向失败");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const hangingSrc = statusSrc.slice(statusSrc.indexOf("const hanging = ("), statusSrc.indexOf("const parkedNow"));
assert.ok(hangingSrc.includes("openToolUses(jsonl, startedAt)"), "hanging 只数本 CLI 进程启动之后发出的调用");
assert.ok(statusSrc.includes("live.startedAt)") && (statusSrc.match(/hanging\(target, live\.sessionId, live\.startedAt\)/g) ?? []).length === 5, "idleVerdict / parkedNow / parkedOnPrompt / inFlightNow / transcriptBusy 都带上进程启动时刻 (667a50d 加了 inFlightNow, 旧钉还是 2 处; transcriptBusy 是 session log 判忙的新调用点)");

// ── ⑨ createReaper 真函数 (步 2: reap* 从闭包里拆出来后, 不再靠源码切片): 假绑定表 + 假 pane 快照直接驱动 ──
{
  const { createReaper } = await import("../src/daemon/session/reap.js");
  const { createSessionTable } = await import("../src/daemon/session/table.js");
  const drops: string[] = [];
  const store = { get: () => undefined, all: () => ({}), drop: (k: string) => { drops.push(k); } } as never;
  const table = createSessionTable(store);
  const a = { target: "chat:x", sessionId: "sid-1", tmuxPane: "%1" } as never;
  table.byTarget.set("chat:x", a);
  const log = { info: () => {}, warn: () => {} } as never;
  const detached: string[] = [];
  const downs: string[] = [];
  const mk = (over: Record<string, unknown> = {}) => {
    const seenAt = new Map<string, number>();
    const deps = {
      cfg: ConfigSchema.parse({ bot: { botId: "b", secret: "s" } }), log, store,
      seenAt, transcriptActiveAt: () => Date.now() - 120 * MIN, spawningPanes: new Set<string>(),
      detach: (_a: unknown, why: string) => { detached.push(why); },
      paneSnapshot: async () => ({ rows: [["%1", "", "", "424242"]], watchedBy: new Map([["%1", false]]) }),
      putDownPane: async (pane: string) => { downs.push(pane); return undefined; },
      allTargets: () => ["chat:x"], paneOf: () => "%1", ...over,
    };
    return { seenAt, reaper: createReaper(table, deps as never) };
  };
  let r = await mk().reaper.reapIdle(60 * MIN);
  assert.deepEqual(r.reaped, ["chat:x"], "闲过阈值 → 收 pane");
  assert.deepEqual(detached, ["idle reap"], "收掉的绑定 detach (内存), 不碰 store");
  assert.deepEqual(downs, ["%1"], "kill 前走 putDownPane");
  assert.deepEqual(drops, [], "绑定 / 身份留着: store.drop 不被调用");
  const fresh = mk(); fresh.seenAt.set("chat:x", Date.now());
  r = await fresh.reaper.reapIdle(60 * MIN);
  assert.deepEqual(r.reaped, [], "本进程刚见过活动 → 不收");
  r = await mk({ spawningPanes: new Set(["%1"]) }).reaper.reapIdle(60 * MIN);
  assert.deepEqual([r.reaped, r.skipped["chat:x"]], [[], "in flight"], "出生中的 pane 不收");
  r = await mk().reaper.reapIdle(60 * MIN, () => "owns scheduled task");
  assert.deepEqual([r.reaped, r.skipped["chat:x"]], [[], "owns scheduled task"], "外部否决生效");
  r = await mk({ putDownPane: async () => "busy" }).reaper.reapIdle(60 * MIN);
  assert.deepEqual([r.reaped, r.skipped["chat:x"]], [[], "busy"], "putDownPane 判忙 → 不收, 也不 detach");
  assert.equal(detached.length, 1, "上面几个否决路径都没有 detach");
  r = await mk().reaper.reapIdle(0);
  assert.deepEqual(r, { reaped: [], skipped: {} }, "idleMs ≤ 0 = 关");
  // 短档: transcript 闲了 120 分钟的假 pane 都够老, 这里把活动设成 8 分钟前来分辨两档
  const eight = { transcriptActiveAt: () => Date.now() - 8 * MIN };
  const before = detached.length;
  r = await mk(eight).reaper.reapIdle(15 * MIN, undefined, { ms: 5 * MIN, targets: new Set() });
  assert.deepEqual(r.reaped, [], "不在等待名单 + 闲 8 分钟 < 15 → 不收");
  r = await mk(eight).reaper.reapIdle(15 * MIN, undefined, { ms: 5 * MIN, targets: new Set(["chat:x"]) });
  assert.deepEqual(r.reaped, ["chat:x"], "在等待名单 + 闲 8 分钟 ≥ 5 → 收");
  assert.equal(detached.length, before + 1, "只收一次");
  r = await mk(eight).reaper.reapIdle(0, undefined, { ms: 5 * MIN, targets: new Set(["chat:x"]) });
  assert.deepEqual(r.reaped, ["chat:x"], "普通档关着 (0) 时等待名单里的照收");
  r = await mk(eight).reaper.reapIdle(0, undefined, { ms: 5 * MIN, targets: new Set() });
  assert.deepEqual(r, { reaped: [], skipped: {} }, "普通档关着 + 空名单 → 什么都不收, 也不刷 skipped");
  r = await mk({ transcriptActiveAt: () => Date.now() - 2 * MIN }).reaper.reapIdle(0, undefined, { ms: 5 * MIN, targets: new Set(["chat:x"]) });
  assert.deepEqual(r.reaped, [], "等待名单里但才闲 2 分钟 < 5 → 不收");
  r = await mk(eight).reaper.reapIdle(0, () => "pending approval", { ms: 5 * MIN, targets: new Set(["chat:x"]) });
  assert.deepEqual([r.reaped, r.skipped["chat:x"]], [[], "pending approval"], "短档照样过外部否决 (审批 / 定时任务 / 待投唤醒)");
  r = await mk({ ...eight, putDownPane: async () => "busy" }).reaper.reapIdle(0, undefined, { ms: 5 * MIN, targets: new Set(["chat:x"]) });
  assert.deepEqual([r.reaped, r.skipped["chat:x"]], [[], "busy"], "短档照样截屏判忙");
}

// ── ⑩ 源码钉: 等待档接线 ──
{
  const a = idx.indexOf("const waitingSweep = (): void => {");
  const w = idx.slice(a, idx.indexOf("setInterval(waitingSweep"));
  assert.ok(a >= 0 && w.length > 0, "waitingSweep 切片");
  assert.ok(w.includes("cfg.wrc.mirror.idleReapWaitingMin"), "每轮现读 idleReapWaitingMin (热生效)");
  assert.ok(w.includes("owingUidsNow()") && w.includes("reapVeto()"), "名单来自账本判据 (owingUidsNow = owingUids 的共用取数), 豁免与 idleReapMin 共用");
  assert.ok(idx.includes("owingUids(states, buildClosedDone(states))"), "共用取数仍走 owingUids 账本判据");
  assert.ok(w.includes("reapIdle(0,"), "独立于 idleReapMin: 普通档传 0, 只有等待名单是候选");
  assert.ok(!/notify|sendText|replyStream|sendMessage/.test(w), "只打日志, 不往群里发");
}

console.log("idle-reap: 阈值 + 豁免矩阵 + 配置 + 接线全过");
