// daemon/bg-lost.ts: 重生 → 过 settle 才判 → 仍开着的后台任务补一行 bg-lost (去重 / CLI 自己补报过不重复 / 无 duty 不写 / 关了不写);
// waiting: 活 pane 里的未完成后台任务挡死叶子早催 (接进 createOverdueScan 的 bgWaiting)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createBgLostWatch } from "../src/daemon/bg-lost.js";
import { createOverdueScan } from "../src/daemon/room-overdue.js";
import { DAEMON, type Who } from "../src/shared/room.js";
import { uid, W } from "./room-fixture.js";

const MIN = 60_000;
const A = W(uid(1)), B = W(uid(2));
const log = { info: () => {}, warn: () => {}, child: () => log } as never;
let clock = Date.parse("2027-01-01T01:00:00Z");
const names: Record<string, { target: string; name: string }> = { [uid(1)]: { target: "chat:wrG", name: "lead" }, [uid(2)]: { target: "chat:wrG#b", name: "b" } };
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (names[w.id]?.name ?? w.id) : w.id);
const store = openRoomStore(mkdtempSync(join(tmpdir(), "bg-lost-")));
const hub = createRoomHub({
  store, log, now: () => clock, wizardOf: (u) => names[u], nameOf,
  roomLabel: (r) => r, mirror: async () => true, live: async () => false, idle: async () => true,
  interrupt: async () => {}, paste: async () => "ok",
});
const r = "adhoc:bg";
store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(r, [
  { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
]);

// transcript 原文 (按 path): b1 起于 00:30, b2 起于 00:40, 00:20 的 b0 起于成员出生之前 (克隆继承的历史)
const iso = (h: number, m: number): string => `2027-01-01T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;
const start = (id: string, at: string, cmd: string): string => [
  JSON.stringify({ type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", id: "u-" + id, name: "Bash", input: { command: cmd, run_in_background: true } }] } }),
  JSON.stringify({ type: "user", timestamp: at, toolUseResult: { backgroundTaskId: id, backgroundOutputPath: `/tmp/${id}.output` }, message: { content: [{ type: "tool_result", tool_use_id: "u-" + id, content: "bg" }] } }),
].join("\n");
const notice = (id: string, status: string): string => JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: iso(1, 5), content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` });
const files: Record<string, string> = {
  "/old.jsonl": [start("b0", iso(0, 20), "old"), start("b1", iso(0, 30), "npm test"), start("b2", iso(0, 40), "make")].join("\n"),
};
let bound = "/old.jsonl", alive = true, lost = true;
const watch = createBgLostWatch({
  log, now: () => clock, cfg: () => ({ waitMin: 60, lost }),
  rooms: () => [r], stateOf: (x) => store.get(x), append: (x, d, extra) => hub.append(x, d, extra),
  memberOf: (t) => (t === "chat:wrG#b" ? { uid: B.id, bornAt: Date.parse(iso(0, 25)) } : t === "chat:wrG" ? { uid: A.id } : undefined),
  targetOf: (u) => names[u]?.target,
  jsonlOf: () => bound, readTail: (p) => files[p] ?? "",
  statOf: (p) => (p === "/tmp/b1.output" ? { size: 10, mtimeMs: clock - MIN } : undefined),
  alive: async () => alive,
});
const lostRows = () => store.get(r)!.msgs.filter((m) => m.sys === "bg-lost");

// 没有 duty: 判了也不写
watch.respawned("chat:wrG#b", "/old.jsonl", clock);
clock += 3 * MIN;
assert.equal(watch.scan(), 0, "名下没有开着的 duty → 不写");
assert.equal(watch.pending(), 0, "判过即删");

const k = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [B], text: "跑测试" });
assert.ok(k.ok);
const kid = k.ok ? k.row.id : "";

// 重生: settle 之内不判 (给 CLI 自己补报留时间)
const before = clock;
watch.respawned("chat:wrG#b", "/old.jsonl", before);
watch.respawned("chat:zzz", "/old.jsonl", before);
assert.equal(watch.pending(), 1, "不是成员的不记");
clock += MIN;
assert.equal(watch.scan(), 0, "settle 之内不判");
// CLI 重生后自己补了 b2 的 stopped 通知 (写进重生后迁到的新 jsonl)
// 新文件的尾巴够不着分叉复制过来的起始行 (旧历史太长): 起始行从旧文件读, 通知从新文件读
files["/new.jsonl"] = notice("b2", "stopped");
bound = "/new.jsonl";
clock += 2 * MIN;
assert.equal(watch.scan(), 1, "过了 settle: 补一行");
const rows = lostRows();
assert.equal(rows.length, 1);
const row = rows[0]!;
assert.equal(row.kind, "trigger");
assert.deepEqual(row.re, [kid], "挂在它名下开着的 duty 上");
assert.ok(row.wake.includes(B.id), "唤醒处理人");
assert.match(row.text, /^- bash b1 · npm test · .* · 输出 \/tmp\/b1\.output \(10 字节, 最后写入 1 分钟前\)$/m);
assert.doesNotMatch(row.text, /b2/, "CLI 自己补报过 (stopped) 的不重复说");
assert.doesNotMatch(row.text, /b0/, "起于成员出生之前的 (继承的历史) 不算");

// 再重生一次: 同一任务不再报
watch.respawned("chat:wrG#b", "/new.jsonl", clock);
clock += 3 * MIN;
assert.equal(watch.scan(), 0, "报过的不再报");
// 开关关了: 不记
lost = false;
watch.respawned("chat:wrG#b", "/new.jsonl", clock);
assert.equal(watch.pending(), 0, "bgLost=false 不记");
lost = true;

// waiting: 活 pane 里 waitMin 内起的、没报过的后台任务
files["/live.jsonl"] = start("b9", new Date(clock - 10 * MIN).toISOString(), "long") + "\n" + start("b8", new Date(clock - 90 * MIN).toISOString(), "older");
bound = "/live.jsonl";
assert.equal(await watch.waiting(B.id), true, "10 分钟前起的后台任务还开着, pane 活着");
alive = false;
assert.equal(await watch.waiting(B.id), false, "pane 死了: 通知不会来, 不挡");
alive = true;
files["/live.jsonl"] += "\n" + notice("b9", "completed");
assert.equal(await watch.waiting(B.id), false, "收到通知了; 90 分钟前的超出 waitMin");
files["/new.jsonl"] = files["/old.jsonl"] + "\n" + notice("b2", "stopped");
bound = "/new.jsonl"; // 旧进程的任务 (b1 已报丢, b2 已补报) 复制进新 jsonl 也不算在等
assert.equal(await watch.waiting(B.id), false, "报过丢失的不算在等");

// 接进逾期扫描: 死叶子早催被 bgWaiting 挡住; 常规阈值照催
{
  const r2 = "adhoc:bg2";
  store.ensure(r2, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r2, [
    { op: "join", at: 1, room: r2, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r2, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k2 = hub.append(r2, { author: A, kind: "ask", origin: "tool", to: [B], text: "等后台" });
  assert.ok(k2.ok);
  const id2 = k2.ok ? k2.row.id : "";
  const base = clock;
  const waiting = true;
  const scan = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 60, groupMin: 120, deadLeafMin: 5 }), rooms: () => [r2],
    stateOf: (x) => store.get(x), append: (x, d, extra) => hub.append(x, d, extra), wizardOf: (u) => names[u], nameOf, roomLabel: (x) => x,
    driven: () => () => false, bgWaiting: () => waiting,
  });
  const reminds = () => store.get(r2)!.msgs.filter((m) => m.sys === "overdue-remind" && (m.re ?? []).includes(id2)).length;
  clock = base + 6 * MIN;
  await scan.scan();
  assert.equal(reminds(), 0, "在等活着的后台任务: 死叶子不早催");
  clock = base + 61 * MIN;
  await scan.scan();
  assert.equal(reminds(), 1, "常规 remindMin 照催 (bgWaiting 只挡早催)");
}

console.log("bg-lost ok");
