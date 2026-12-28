// room-hub: 每个目标一条独立投递 lane —— 一个目标的慢 paste 不拖住别的目标 (旧泵一轮 await Promise.all
// 等最慢的), 同一目标仍严格串行不并发, 慢 paste 期间落的新行不丢 (rerun)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../src/daemon/room-hub.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid } from "./room-fixture.js";

const store = openRoomStore(mkdtempSync(join(tmpdir(), "room-lanes-")));
const L = uid(1), SLOW = uid(2), FAST = uid(3);
const wiz: Record<string, { target: string; name: string }> = {
  [L]: { target: "chat:wrL", name: "lead" },
  [SLOW]: { target: "chat:wrL#slow", name: "slow" },
  [FAST]: { target: "chat:wrL#fast", name: "fast" },
};
const log = { info: () => {}, debug: () => {}, warn: () => {}, child: () => log } as never;
const pasted: string[] = [];
let slowActive = 0, slowMaxActive = 0;
let releaseSlow: (() => void) | undefined;
const hub = createRoomHub({
  store, log,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async () => true,
  live: async () => false,
  idle: async () => true,
  interrupt: async () => {},
  paste: async (target, text): Promise<PasteResult> => {
    pasted.push(target + "|" + text);
    if (target !== "chat:wrL#slow") return "ok";
    slowActive++; slowMaxActive = Math.max(slowMaxActive, slowActive);
    // 第一次 paste 挂住直到 releaseSlow (模拟冷 pane respawn / 迟到粘贴)
    if (pasted.filter((x) => x.startsWith("chat:wrL#slow|")).length === 1) await new Promise<void>((r) => { releaseSlow = r; });
    slowActive--;
    return "ok";
  },
});
const room = "adhoc:lane1";
store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: L }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: SLOW }, ord: 2, via: "spawn", by: { kind: "wizard", id: L } },
  { op: "join", at: 3, room, who: { kind: "wizard", id: FAST }, ord: 3, via: "spawn", by: { kind: "wizard", id: L } },
]);
const ask = (to: string, text: string) => hub.append(room, { author: { kind: "wizard", id: L }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: to }], text });
const seen = (u: string) => store.get(room)!.members.get("wizard:" + u)!.seen;
const tick = () => new Promise<void>((r) => setTimeout(r, 20));

// 1) SLOW 的 paste 挂住时, 后来的 FAST 唤醒照样在它挂着的期间就投进去 (旧泵: 要等整轮结束)
assert.ok(ask(SLOW, "慢活").ok);
await tick();
assert.equal(slowActive, 1, "SLOW 的 paste 挂着");
const fastAsk = ask(FAST, "快活");
assert.ok(fastAsk.ok);
await tick(); await tick();
assert.ok(pasted.some((x) => x.startsWith("chat:wrL#fast|")), "FAST 不必等 SLOW 的慢 paste");
assert.ok(seen(FAST) > 0, "FAST 游标已推");
assert.equal(seen(SLOW), 0, "SLOW 还没投完, 游标不动");

// 2) SLOW 挂着时再来的行: 同 uid 不并发 (只有 1 条 paste 在跑), 放行后 rerun 补投, 不丢
assert.ok(ask(SLOW, "第二件").ok);
await tick();
assert.equal(slowMaxActive, 1, "同一 uid 严格串行");
releaseSlow!();
await hub.pump();
assert.equal(slowMaxActive, 1, "放行后补投也没并发");
const slowPastes = pasted.filter((x) => x.startsWith("chat:wrL#slow|"));
assert.equal(slowPastes.length, 2, "第一批 + 第二件各一次 (第二件不丢)");
assert.match(slowPastes[1]!, /第二件/);
assert.doesNotMatch(slowPastes[1]!, /慢活/, "第一批已读过的不重复投");
assert.ok(seen(SLOW) > 0);

// 3) 没新行再 pump: 不重复投
const n = pasted.length;
await hub.pump(); await hub.pump();
assert.equal(pasted.length, n, "已 seen 的不再投");
console.log("room-hub-lanes OK");
