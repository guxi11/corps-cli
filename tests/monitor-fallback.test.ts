// perceptron 判决兜底: 纯判定 (shared/monitor-fallback) + daemon 外壳 (daemon/monitor-fallback) 的八个场景。
import assert from "node:assert/strict";
import { applyOp, DAEMON, type MsgRow, type RoomState } from "../src/shared/room.js";
import { verdictFacts } from "../src/shared/room-view.js";
import { MONITOR_FALLBACK_DEFAULTS, awaitingVerdict, judgeFallback, probeOf, wasJudged, type MonitorFallbackCfg } from "../src/shared/monitor-fallback.js";
import { createMonitorFallback } from "../src/daemon/monitor-fallback.js";
import { createSpawnBreaker } from "../src/daemon/spawn-breaker.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), M = W(uid(9)), H1 = H("u1");
const MIN = 60_000;
const cfg = (o: Partial<MonitorFallbackCfg> = {}): MonitorFallbackCfg => ({ ...MONITOR_FALLBACK_DEFAULTS, ...o });

const withMonitor = (): RoomState => {
  const s = mkRoom("chat:wrG", [A]);
  applyOp(s, { op: "join", at: 2_000, room: s.id, who: M, ord: s.nextOrd, via: "invite", by: A, role: "monitor" });
  return s;
};
const T0 = 10_000_000;
const human = (s: RoomState, at = T0): MsgRow => say(s, { author: H1, kind: "say", text: "这几个不留了", origin: "inbound" }, { now: at });
/** monitor 读过这行 (seen 游标越过它)。 */
const seen = (s: RoomState, row: MsgRow): void => { applyOp(s, { op: "seen", at: row.at + 1, room: s.id, who: M, seq: row.seq, batch: true }); };
const perceive = (s: RoomState, row: MsgRow, to: typeof A[], by = M, at = row.at + 5_000): void => {
  applyOp(s, { op: "perceive", at, room: s.id, duty: row.id, to, asker: row.author, by });
};

// ── 纯判定 ─────────────────────────────────────────────────────
{
  const row = { at: T0 };
  const j = (o: Partial<Parameters<typeof judgeFallback>[0]>, c = cfg()) =>
    judgeFallback({ now: T0, row, delivered: true, paneGone: false, probe: "ok", ...o }, c);
  assert.equal(j({ now: T0 + 59_000 }), "wait", "reactMin 未到");
  assert.equal(j({ now: T0 + MIN }), "renew", "reactMin 到了 → 换新");
  assert.equal(j({ now: T0 + 4 * MIN, renewedAt: T0 + MIN }), "host", "换新后 afterMin 到了 → 转 host");
  assert.equal(j({ now: T0 + 3 * MIN, renewedAt: T0 + MIN }), "wait", "换新后 afterMin 未到");
  assert.equal(j({ probe: "missing" }), "renew", "A: 工具面缺 room_activate → 不等超时立刻换新");
  assert.equal(j({ probe: "missing", renewedAt: T0 }), "host", "换过新仍缺 → 直接转 host");
  assert.equal(j({ probe: "unknown" }), "wait", "没有 tools/list 记录 = 不知道, 不当缺");
  assert.equal(j({ paneGone: true }), "renew", "读了却没 pane → 不等超时直接换新");
  assert.equal(j({ paneGone: true, delivered: false }), "wait", "没读过 + 没 pane: 泵投递时会重生它, 不抢");
  assert.equal(j({ probe: "missing" }, cfg({ probe: false })), "wait", "probe 关了不看工具面");
  assert.equal(j({ now: T0 + 10 * MIN }, cfg({ reactMin: 0 })), "host", "reactMin=0 关换新这一级: 按 afterMin 从落账起数");
  assert.equal(j({ now: T0 + 2 * MIN }, cfg({ reactMin: 0 })), "wait");
  assert.equal(j({ now: T0 + 99 * MIN, renewedAt: T0 }, cfg({ afterMin: 0 })), "wait", "afterMin=0 关转 host");
  assert.equal(j({ now: T0 + 99 * MIN }, cfg({ reactMin: 0, afterMin: 0, probe: false })), "wait", "全关 = 永远 wait");
  assert.equal(probeOf(undefined), "unknown");
  assert.equal(probeOf({ face: undefined }), "missing", "发的是默认面");
  assert.equal(probeOf({ face: new Set(["room_read"]) }), "missing");
  assert.equal(probeOf({ face: new Set(["room_activate", "room_read"]) }), "ok");
}

// ── 悬空判定 + 「判过」(含空判决) ───────────────────────────────
{
  const s = withMonitor();
  assert.equal(awaitingVerdict(s, T0), undefined, "没有人话");
  const row = human(s);
  assert.equal(awaitingVerdict(s, T0 + 1)?.id, row.id);
  assert.equal(awaitingVerdict(s, T0 + 3 * 3600_000), undefined, "老账不翻");
  perceive(s, row, []);
  assert.equal(wasJudged(s, row.id), true, "空判决 (to:[]) 算判过");
  assert.equal(awaitingVerdict(s, T0 + 1), undefined);
  assert.deepEqual(verdictFacts(s, { nameOf: () => "x" } as never), [], "空判决不进 rolepage 的 verdict 展示");
  assert.equal(s.duties.size, 0, "空判决不开 duty");
  const s2 = withMonitor();
  const r2 = human(s2);
  perceive(s2, r2, [A]);
  assert.equal(wasJudged(s2, r2.id), true, "非空判决也算");
  const s3 = withMonitor();
  human(s3);
  const web = say(s3, { author: H1, kind: "say", text: "web 里补一句", via: "web", origin: "inbound" }, { now: T0 + 1000 });
  assert.equal(awaitingVerdict(s3, T0 + 2000), undefined, "最后一条人话不带 monitor 标记 (web 直达 host) → 不兜");
  assert.equal(web.monitor, undefined);
}

// ── daemon 外壳 ────────────────────────────────────────────────
interface Harness { s: RoomState; row: MsgRow; fb: ReturnType<typeof createMonitorFallback>; calls: string[]; clock: { t: number }; state: { pane?: string; busy: boolean; face?: ReadonlySet<string> | null; hostOk: boolean }; cfg: MonitorFallbackCfg }
const harness = (c: Partial<MonitorFallbackCfg> = {}, o: { delivered?: boolean } = {}): Harness => {
  const s = withMonitor();
  const row = human(s);
  if (o.delivered !== false) seen(s, row);
  const calls: string[] = [];
  const clock = { t: T0 + 1_000 };
  const state: Harness["state"] = { pane: "%9", busy: false, face: new Set(["room_activate", "room_read"]), hostOk: true };
  const config = cfg(c);
  const fb = createMonitorFallback({
    now: () => clock.t,
    cfg: () => config,
    rooms: () => [s],
    targetOf: (uid) => (uid === M.id ? "chat:wrG#monitor" : undefined),
    paneOf: () => state.pane,
    served: () => (state.face === null ? undefined : { face: state.face }),
    isBusy: async () => state.busy,
    recycle: async (t) => { calls.push("recycle:" + t); state.pane = undefined; return { ok: true }; },
    nudge: (_r, m, text) => { calls.push("nudge:" + m.id + ":" + (text.includes(row.id) ? "id" : "?")); return true; },
    handToHost: (_r, r) => {
      if (!state.hostOk) return false;
      calls.push("host:" + r.id);
      perceive(s, r, [A], DAEMON, clock.t);
      return true;
    },
    kick: () => { calls.push("kick"); },
    breaker: createSpawnBreaker(() => ({ maxAttempts: 3, windowMs: 30 * MIN })),
  });
  return { s, row, fb, calls, clock, state, cfg: config };
};
const at = (h: Harness, ms: number): void => { h.clock.t = T0 + ms; };

// 1. 缺 room_activate 的 monitor: 绑定后第一拍就换 (没有人话也换 = 人话来之前就换掉)
{
  const s = withMonitor(); // 没有悬空人话
  const calls: string[] = [];
  const st = { pane: "%9" as string | undefined };
  const fb = createMonitorFallback({
    now: () => T0, cfg: () => cfg(), rooms: () => [s], targetOf: () => "chat:wrG#monitor", paneOf: () => st.pane,
    served: () => ({ face: undefined }), isBusy: async () => false,
    recycle: async (t) => { calls.push("recycle:" + t); st.pane = undefined; return { ok: true }; },
    nudge: () => { calls.push("nudge"); return true; }, handToHost: () => { calls.push("host"); return true; }, kick: () => {},
  });
  const r = await fb.scan();
  assert.deepEqual(calls, ["recycle:chat:wrG#monitor"], "自检: 只回收, 没有人话就不补投也不转 host");
  assert.equal(r.probed, 1);
  await fb.scan();
  assert.deepEqual(calls, ["recycle:chat:wrG#monitor"], "回收后 pane 没了, 下一拍不重复");
}
// 1b. 同上但有悬空人话: 回收 + 补投 trigger, 不等任何超时, 不转 host
{
  const h = harness();
  h.state.face = new Set(["room_read"]);
  at(h, 1_000);
  await h.fb.scan();
  assert.deepEqual(h.calls, ["recycle:chat:wrG#monitor", `nudge:${M.id}:id`, "kick"]);
  await h.fb.scan();
  assert.deepEqual(h.calls.filter((c) => c.startsWith("recycle") || c.startsWith("nudge") || c.startsWith("host")).length, 2, "不重复换新 / 补投");
}
// 2. 超时换新: reactMin 之前不动, 到点回收 + 补投
{
  const h = harness();
  at(h, 30_000); await h.fb.scan();
  assert.deepEqual(h.calls, [], "30s 内什么都不做");
  at(h, MIN + 1); await h.fb.scan();
  assert.deepEqual(h.calls, ["recycle:chat:wrG#monitor", `nudge:${M.id}:id`, "kick"]);
}
// 3. 换新后判决到了: 不转 host
{
  const h = harness();
  at(h, MIN + 1); await h.fb.scan();
  perceive(h.s, h.row, [A], M, T0 + MIN + 20_000);
  h.calls.length = 0;
  at(h, 10 * MIN); await h.fb.scan();
  assert.deepEqual(h.calls, [], "判过了: 不动");
}
// 4. 换新仍无判决: afterMin 后转 host, 且只转一次
{
  const h = harness();
  at(h, MIN + 1); await h.fb.scan();
  h.calls.length = 0;
  at(h, 3 * MIN); await h.fb.scan();
  assert.deepEqual(h.calls, [], "换新后 afterMin 未到");
  at(h, 4 * MIN + 2_000); await h.fb.scan();
  assert.deepEqual(h.calls, [`host:${h.row.id}`, "kick"]);
  assert.equal(h.s.verdicts.get(h.row.id)?.to[0]?.id, A.id, "判决写给 host");
  at(h, 9 * MIN); await h.fb.scan();
  assert.equal(h.calls.filter((c) => c.startsWith("host")).length, 1, "账本去重: 不重复转");
}
// 5. 已判 (含空判决) 不动
{
  const h = harness();
  perceive(h.s, h.row, [], M, T0 + 10_000);
  at(h, 20 * MIN); await h.fb.scan();
  assert.deepEqual(h.calls, []);
}
// 6. 0 = 关
{
  const h = harness({ reactMin: 0, afterMin: 0, probe: false });
  h.state.face = new Set();
  at(h, 60 * MIN); await h.fb.scan();
  assert.deepEqual(h.calls, [], "全 0 / probe 关: 什么都不做");
  const h2 = harness({ reactMin: 0 });
  at(h2, 2 * MIN); await h2.fb.scan();
  assert.deepEqual(h2.calls, [], "关换新这一级、afterMin 未到");
  at(h2, 3 * MIN + 2_000); await h2.fb.scan();
  assert.deepEqual(h2.calls, [`host:${h2.row.id}`, "kick"], "关换新这一级: 直接按 afterMin 转 host, 不回收");
}
// 7. pane 已无 (读了却没 pane): 不等超时, 不回收 (没东西可收), 补投叫它重生重判
{
  const h = harness();
  h.state.pane = undefined;
  at(h, 5_000); await h.fb.scan();
  assert.deepEqual(h.calls, [`nudge:${M.id}:id`, "kick"]);
  // 没读过 + 没 pane: 泵投递会重生它, 不抢
  const g = harness({}, { delivered: false });
  g.state.pane = undefined;
  at(g, 5_000); await g.fb.scan();
  assert.deepEqual(g.calls, []);
}
// 8. 正忙: 超时路径不打断, 记作换过 (补投排队), afterMin 后转 host; 缺工具又正忙: 等闲下来, 总时限到了改走 host
{
  const h = harness();
  h.state.busy = true;
  at(h, MIN + 1); await h.fb.scan();
  assert.deepEqual(h.calls, [`nudge:${M.id}:id`, "kick"], "正忙: 不回收");
  at(h, 4 * MIN + 2_000); await h.fb.scan();
  assert.equal(h.calls.some((c) => c.startsWith("host")), true, "afterMin 后转 host");
  const g = harness();
  g.state.busy = true; g.state.face = new Set();
  at(g, 10_000); await g.fb.scan();
  assert.deepEqual(g.calls, [], "缺工具又正忙: 不回收、不记换过, 等闲下来");
  at(g, 4 * MIN + 2_000); await g.fb.scan();
  assert.deepEqual(g.calls, [`host:${g.row.id}`, "kick"], "忙到总时限: 不再等, 转 host");
}
// 9. host 暂时落不了 (没有 host 之类): 不记成已转, 下一拍重试
{
  const h = harness();
  h.state.hostOk = false;
  at(h, MIN + 1); await h.fb.scan();
  at(h, 5 * MIN); await h.fb.scan();
  assert.equal(h.calls.some((c) => c.startsWith("host")), false);
  h.state.hostOk = true;
  at(h, 5 * MIN + 30_000); await h.fb.scan();
  assert.equal(h.calls.filter((c) => c.startsWith("host")).length, 1);
}
// 10. 唤醒投递前自检: 缺 room_activate 的 monitor pane 先回收; 没记录 / 正常 / probe 关 都不动
{
  const h = harness();
  h.state.face = new Set();
  await h.fb.preflight("chat:wrG#monitor");
  assert.deepEqual(h.calls, ["recycle:chat:wrG#monitor"]);
  const ok = harness(); await ok.fb.preflight("chat:wrG#monitor"); assert.deepEqual(ok.calls, []);
  const unk = harness(); unk.state.face = null; await unk.fb.preflight("chat:wrG#monitor"); assert.deepEqual(unk.calls, []);
  const off = harness({ probe: false }); off.state.face = new Set(); await off.fb.preflight("chat:wrG#monitor"); assert.deepEqual(off.calls, []);
}
// 11. 熔断: 同一 monitor 近期回收次数到顶不再回收 (仍按 afterMin 转 host)
{
  const h = harness();
  h.state.face = new Set();
  for (let i = 0; i < 4; i++) { h.state.pane = "%9"; await h.fb.preflight("chat:wrG#monitor"); }
  assert.equal(h.calls.filter((c) => c.startsWith("recycle")).length, 3, "30 分钟内最多回收 3 次");
}

// 12. 空判决落盘重放: 重开账本后仍是「判过」, 且不开 duty
{
  const dir = mkdtempSync(join(tmpdir(), "mf-"));
  const id = "chat:wrP";
  const st = openRoomStore(dir);
  st.ensure(id, { kind: "wecom-group", by: DAEMON, at: 1 } as never);
  st.append(id, [{ op: "join", at: 2, room: id, who: A, ord: 1, via: "founder", by: DAEMON }, { op: "join", at: 3, room: id, who: M, ord: 2, via: "invite", by: A, role: "monitor" }]);
  const live = st.get(id)!;
  const row = say(live, { author: H1, kind: "say", text: "在吗", origin: "inbound" }, { now: T0 });
  st.append(id, [row]);
  st.append(id, [{ op: "perceive", at: T0 + 1, room: id, duty: row.id, to: [], asker: row.author, by: M }]);
  const again = openRoomStore(dir).get(id)!;
  assert.equal(wasJudged(again, row.id), true, "重放后仍是判过");
  assert.equal(awaitingVerdict(again, T0 + 2), undefined);
  assert.equal(again.duties.size, 0);
}

console.log("monitor-fallback ok");
