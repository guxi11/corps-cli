// 回包体积: 模型实际收到的 JSON 文本要最小 —— room 改名成功只回 {ok:true}, 消息类回包不带 seq / 空 woke / 重复 names。
// 旧形状 (历史 transcript) 仍能被 rolepage 的 tool-brief 解析。
import assert from "node:assert/strict";
import { present, presentRoomManaged, presentRoomOpened } from "../src/mcp/output.js";
import { briefOfTool } from "../src/shared/tool-brief.js";

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));
const R = "web:~ZmVpc2h1Om91XzUwNjJjMDUyNTIyZjMzNmU3YjMwYmYxMTQ5NjEwNjg5|wa7c319cf5ced";

// ── room 改名: 旧回包 (实录) vs 新回包 ──
const oldRename = { ok: true, room: R, steps: [{ name: { ok: true, room: R, name: "等待态判定与改黄色", changed: true, messageId: "08147400.3" } }] };
const newRename = presentRoomManaged({ name: { ok: true, room: R, name: "等待态判定与改黄色", changed: true, messageId: "08147400.3" }, invites: [] }, { title: "等待态判定与改黄色" });
assert.deepEqual(newRename, { ok: true });
assert.ok(bytes(newRename) <= 11 && bytes(oldRename) > 250, `改名回包 ${bytes(oldRename)}B → ${bytes(newRename)}B`);
console.log(`room 改名回包: ${bytes(oldRename)}B → ${bytes(newRename)}B`);

// 没生效的要说: 本就如此 / 已有显式名字被跳过 (auto)
assert.deepEqual(presentRoomManaged({ name: { ok: true, room: R }, invites: [] }, { title: "同名" }), { ok: true, unchanged: true });
assert.deepEqual(presentRoomManaged({ name: { ok: true, room: R, notice: "N", changed: false }, invites: [] }, { notice: "N" }), { ok: true, unchanged: true });
assert.deepEqual(presentRoomManaged({ name: { ok: true, room: R, skipped: true, reason: "已有显式名字, 不覆盖" }, invites: [] }, { title: "x" }), { ok: true, skipped: true, reason: "已有显式名字, 不覆盖" });
assert.deepEqual(presentRoomManaged({ name: { ok: true, room: R, alias: "x" }, invites: [] }, { title: "x" }), { ok: true, alias: "x" }, "auto 短名成功: 不误报 unchanged");
// 两项一起改时 changed 混着, 不猜
assert.deepEqual(presentRoomManaged({ name: { ok: true, room: R, changed: true }, invites: [] }, { title: "a", notice: "b" }), { ok: true });

// 拉人: 直接入座 vs 转成待批 join-req (调用方需要知道区别)
assert.deepEqual(presentRoomManaged({ invites: [{ who: "bob", row: { ok: true, room: R, joined: "bob" } }, { who: "eve", row: { ok: true, room: R, id: "ab12cd34.5", seq: 5, woke: ["host"] } }] }, {}),
  { ok: true, joined: ["bob"], pending: [{ who: "eve", id: "ab12cd34.5" }] });

// 开 adhoc: 只回新 room id (id 与 room 同值, members / hint 不回显)
assert.deepEqual(presentRoomOpened({ ok: true, room: "adhoc:abc", id: "adhoc:abc", members: ["a", "b"], hint: "…" }), { ok: true, room: "adhoc:abc" });
assert.deepEqual(present("room", { ok: true, room: "adhoc:abc", id: "adhoc:abc", members: ["a"] }), { ok: true, room: "adhoc:abc" });

// ── 消息类回包: 去掉 seq (id = hash8.seq) 与空 woke, 保留 id / room / 非空 woke ──
assert.deepEqual(present("chat_say", { ok: true, room: "dm:a|b", id: "54462462.3", seq: 3, woke: [] }), { ok: true, room: "dm:a|b", id: "54462462.3" });
assert.deepEqual(present("chat_reply", { ok: true, room: "dm:a|b", id: "1f154b71.14", seq: 14, woke: ["u1"], status: "done" }), { ok: true, room: "dm:a|b", id: "1f154b71.14", status: "done", woke: ["u1"] });
assert.deepEqual(present("chat_reply", { ok: true, seq: 7 }), { ok: true, seq: 7 }, "没有 id 时 seq 还是唯一的定位, 保留");
const ask = present("chat_ask", { ok: true, room: "dm:a|b", id: "x.1", seq: 1, name: "TessDavis", names: ["TessDavis"], woke: [] }) as Record<string, unknown>;
assert.deepEqual(ask, { ok: true, room: "dm:a|b", id: "x.1", name: "TessDavis", said: "已交给 .TessDavis" });
assert.deepEqual((present("chat_ask", { ok: true, id: "x.1", names: ["A", "B"], woke: [] }) as Record<string, unknown>).names, ["A", "B"], "多人时 names 保留");
const spawn = present("spawn", { ok: true, name: "KatePrice0", cwd: "/w", inherited: false, model: "sonnet", effort: "high", tier: "standard", dispatched: true, queued: true, event: "83f1062f.1" }) as Record<string, unknown>;
assert.equal(spawn.inherited, undefined); assert.equal(spawn.dispatched, undefined);
assert.deepEqual([spawn.name, spawn.event, spawn.queued, spawn.said], ["KatePrice0", "83f1062f.1", true, "已起了 .KatePrice0"]);
assert.equal((present("spawn", { ok: true, name: "K", inherited: true }) as Record<string, unknown>).inherited, true, "克隆 (inherited:true) 保留");

// ── rolepage 摘要: 新回包 ({ok:true}) 靠入参出摘要, 旧回包 (带 steps) 照旧解析不崩 ──
const brief = (input: unknown, res: unknown) => briefOfTool("mcp__corps__room", input, JSON.stringify(res))?.output;
assert.equal(brief({ room: R, title: "等待态" }, newRename), "改名「等待态」 ✓");
assert.equal(brief({ room: R, title: "等待态" }, oldRename), "改名「等待态」 ✓");
assert.equal(brief({ room: R, with: ["bob"] }, { ok: true, joined: ["bob"] }), "拉入 bob ✓");
assert.equal(brief({ room: R, with: ["eve"] }, { ok: true, pending: [{ who: "eve", id: "a.1" }] }), "待 host 批准: eve ✓");
assert.equal(brief({ with: ["a"], title: "T" }, { ok: true, room: "adhoc:abc" }), `已开 #${(await import("../src/shared/room.js")).roomHash("adhoc:abc")} ✓`);
assert.equal(brief({ room: R, title: "x" }, { ok: false, reason: "无权" }), undefined, "失败不出摘要");
console.log("mcp-reply-size ok");
