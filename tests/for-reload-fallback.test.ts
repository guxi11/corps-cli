// daemon reload 后 turns 清空 + codebuddy 这类只能说 idle/undefined 的后端:
// defaultFor 不再押在 inRound === true, 用落盘投递批次 + 会话活跃 (activeAt/inFlight) 补判;
// forCandidates 为空但本轮有投递 / 名下还有开着 duty 时, resolveForEx 回包带 forNote 并落 warn。
// 运行: npx tsx tests/for-reload-fallback.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { openShortIdLog } from "../src/daemon/short-id-log.js";
import { present } from "../src/mcp/output.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2);
const WA: Who = { kind: "wizard", id: A }, WB: Who = { kind: "wizard", id: B };
const H: Who = { kind: "human", id: "T1" };

interface Env {
  at: number;
  store: ReturnType<typeof openRoomStore>;
  logFile: string;
  warns: unknown[];
  makeHub: (opts?: { inRound?: (t: string) => boolean | undefined; activeAt?: (t: string) => number; inFlight?: (t: string) => boolean }) => ReturnType<typeof createRoomHub>;
  mkRoom: (id: string, extra?: Who[]) => void;
}

const newEnv = (): Env => {
  const dir = mkdtempSync(join(tmpdir(), "for-reload-fallback-"));
  const store = openRoomStore(join(dir, "rooms"));
  const logFile = join(dir, "short-id-deliveries.json");
  const env: Env = {
    at: 10_000,
    store,
    logFile,
    warns: [],
    makeHub: (opts = {}) => createRoomHub({
      store, now: () => env.at,
      deliveryLog: openShortIdLog(logFile, { now: () => env.at }),
      log: { warn: (...a: unknown[]) => { env.warns.push(a); }, info: () => {}, debug: () => {} } as unknown as Logger,
      wizardOf: (u) => (u === A ? { target: "chat:wrA", name: "a" } : u === B ? { target: "chat:wrB", name: "b" } : undefined),
      nameOf: (w: Who) => (w.kind === "wizard" ? (w.id === A ? ".a" : ".b") : w.id),
      roomLabel: (r) => r,
      mirror: async () => true,
      live: async () => true,
      idle: async () => true,
      activeAt: opts.activeAt,
      inFlight: opts.inFlight,
      inRound: opts.inRound,
      interrupt: async () => undefined,
      paste: async () => "ok" as const,
      stopGraceMs: 0,
    }),
    mkRoom: (id, extra = []) => {
      store.ensure(id, { at: 1, kind: "wecom-group", by: DAEMON });
      store.append(id, [[WA, WB, ...extra].map((who, i) => ({
        op: "join" as const, at: 1 + i, room: id, who, ord: i + 1, via: "founder" as const, by: DAEMON,
      }))].flat());
    },
  };
  return env;
};

// ① reload 中 (内存 turns 空) 且后端判不出在轮 (inRound undefined): 用落盘投递批次 + 最近窗口
//    仍能认出本轮唤醒的 duty → chat_ask 缺省 for 自动挂上 (corps-171 案例的修复主路径)。
{
  const env = newEnv();
  const R = "chat:wrReload1";
  env.mkRoom(R);
  env.at += 1000;
  const first = env.makeHub({ inRound: () => true });
  const say = first.append(R, { author: H, kind: "say", origin: "inbound", text: "请派给 Bob 做" });
  assert.ok(say.ok);
  await first.pump();
  const dutyId = say.ok ? say.row.id : "";
  assert.equal(first.defaultFor(A), dutyId, "前提: 轮内有内存 turns 时 defaultFor 认得出");

  env.at += 30_000; // reload 后 ~30s, 还在轮里
  const reloaded = env.makeHub({ inRound: () => undefined });
  assert.deepEqual(reloaded.turnRooms(A), [], "前提: 重启后内存 turns 是空的");
  assert.deepEqual(reloaded.defaultRoom(A), { room: R, many: [R] }, "判不出在轮时回落落盘批次 → 缺省 room 仍在");
  assert.equal(reloaded.defaultFor(A), dutyId, "判不出在轮时回落落盘批次 → defaultFor 仍挂上");
  const res = reloaded.resolveForEx(A);
  assert.equal(res.for, dutyId, "resolveForEx 自动挂上 for");
  assert.equal(res.note, undefined, "自动挂上时无 note");
}

// ② 判不出在轮 + 批次已超过宽限窗口、又没有活跃信号: 不把旧批次当本轮 (pane 崩溃遗留)
{
  const env = newEnv();
  const R = "chat:wrReload2";
  env.mkRoom(R);
  env.at += 1000;
  const first = env.makeHub({ inRound: () => true });
  const say = first.append(R, { author: H, kind: "say", origin: "inbound", text: "旧批次" });
  assert.ok(say.ok);
  await first.pump();
  const dutyId = say.ok ? say.row.id : "";

  env.at += 11 * 60_000;
  const stale = env.makeHub({ inRound: () => undefined, activeAt: () => 0, inFlight: () => false });
  assert.deepEqual(stale.defaultRoom(A), { many: [] }, "超宽限且无活跃信号 → 不当本轮");
  assert.equal(stale.defaultFor(A), undefined, "defaultFor 不给");
  const res = stale.resolveForEx(A);
  assert.equal(res.for, undefined);
  assert.match(res.note ?? "", new RegExp("没自动挂上 for.*" + dutyId), "零候选但名下仍开着 duty → note 点名残留 duty");
  assert.ok(env.warns.length > 0, "零候选失联时落 warn 日志");
}

// ③ 判不出在轮 + 旧批次, 但会话仍在活跃 (activeAt >= 批次时刻) / 悬着 tool_use → 仍算本轮
{
  for (const kind of ["active", "inFlight"] as const) {
    const env = newEnv();
    const R = "chat:wrReload3" + kind;
    env.mkRoom(R);
    env.at += 1000;
    const first = env.makeHub({ inRound: () => true });
    const say = first.append(R, { author: H, kind: "say", origin: "inbound", text: "活跃信号" });
    assert.ok(say.ok);
    await first.pump();
    const dutyId = say.ok ? say.row.id : "";
    const batchAt = openShortIdLog(env.logFile, { now: () => env.at }).turnAt(A);
    assert.ok(batchAt > 0, "前提: 投递批次有时刻");

    env.at += 11 * 60_000;
    const hub = env.makeHub({
      inRound: () => undefined,
      activeAt: kind === "active" ? () => batchAt + 5_000 : () => 0,
      inFlight: kind === "inFlight" ? () => true : () => false,
    });
    assert.equal(hub.defaultFor(A), dutyId, kind + ": 活跃信号把仍在进行的轮认回来");
    assert.equal(hub.resolveForEx(A).for, dutyId);
  }
}

// ④ 明确闲着 (inRound false): 即使有落盘批次也不回落 (旧行为不变)
{
  const env = newEnv();
  const R = "chat:wrReload4";
  env.mkRoom(R);
  env.at += 1000;
  const first = env.makeHub({ inRound: () => true });
  const say = first.append(R, { author: H, kind: "say", origin: "inbound", text: "明确闲着" });
  assert.ok(say.ok);
  await first.pump();

  env.at += 1000;
  const idle = env.makeHub({ inRound: () => false });
  assert.deepEqual(idle.defaultRoom(A), { many: [] }, "明确闲着 → 不回落");
  assert.equal(idle.defaultFor(A), undefined, "明确闲着 → defaultFor 不给");
}

// ⑤ 本轮有投递记录但 duty 已关 (零候选、名下无开着的 duty) → 仍提示未挂血缘并 warn
{
  const env = newEnv();
  const R = "chat:wrReload5";
  env.mkRoom(R);
  const hub = env.makeHub({ inRound: () => true });
  env.at += 1000;
  const ask = hub.append(R, { author: WB, kind: "ask", origin: "tool", to: [WA], text: "问 A 的" });
  assert.ok(ask.ok);
  await hub.pump();
  const askId = ask.ok ? ask.row.id : "";
  // A 在同一轮里 done 关掉；turns 还在（未 onIdle），所以本轮有投递记录、但 forCandidates 为零。
  const done = hub.append(R, { author: WA, kind: "reply", origin: "tool", re: [askId], text: "好了", status: "done", statusGiven: true });
  assert.ok(done.ok);
  const before = env.warns.length;
  const res = hub.resolveForEx(A);
  assert.equal(res.for, undefined);
  assert.match(res.note ?? "", /没自动挂上 for/, "零候选但有本轮投递 → 回包明确告知");
  assert.ok(env.warns.length > before, "并落 warn 日志");
}

// ⑥ MCP 回包白名单不能把 forNote 滤掉 (否则模型仍看不见)
{
  const ask = present("chat_ask", { ok: true, room: "dm:a|b", id: "x.1", seq: 1, name: "BobTaylor1", names: ["BobTaylor1"], woke: [], forNote: "没自动挂上 for" }) as Record<string, unknown>;
  assert.equal(ask.forNote, "没自动挂上 for", "chat_ask present 保留 forNote");
  const spawn = present("spawn", { ok: true, name: "BobTaylor1", dispatched: true, forNote: "没自动挂上 for" }) as Record<string, unknown>;
  assert.equal(spawn.forNote, "没自动挂上 for", "spawn present 保留 forNote");
}

console.log("for-reload-fallback: ok");
