// room_search 搜冷 (已归档) room: 真 RoomStore + 真 gz 归档, 验证命中带 room / 消息 id、不恢复、上限与说明行、无命中。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSerial } from "../src/shared/std.js";
import { lookupRoom } from "../src/daemon/room-lookup.js";
import { openRoomStore, type RoomStore } from "../src/daemon/rooms.js";
import { COLD_ROOM_MAX_BYTES, COLD_SCAN_MAX_BYTES, coldNote, matchRowSearch, planColdScan, renderRowMatches, scanColdRooms } from "../src/shared/room-search.js";
import { dmRoomId, judge, type Draft, type RenderNames, type Who } from "../src/shared/room.js";

const W = (id: string): Who => ({ kind: "wizard", id });
const uid = (n: number): string => "w" + n.toString(16).padStart(12, "0");
const DAY = 86_400_000, IDLE = 30 * DAY, OLD = Date.now() - 40 * DAY;
const names: RenderNames = { nameOf: (w) => (w.kind === "wizard" ? "." + w.id.slice(-2) : w.id), roomLabel: (id) => "R:" + id };

const root = mkdtempSync(join(tmpdir(), "cold-search-"));
const st: RoomStore = openRoomStore(join(root, "rooms"), { archiveDir: join(root, "rooms-archive"), log: () => {} });

const mk = (id: string, ms: Who[]): void => {
  st.ensure(id, { at: OLD, kind: "dm", by: ms[0]! });
  st.append(id, ms.map((who, i) => ({ op: "join" as const, at: OLD, room: id, who, ord: i + 1, via: "founder" as const, by: who })));
};
const say = (id: string, author: Who, text: string, at: number): string => {
  const v = judge(st.get(id)!, { kind: "say", text, origin: "tool", author } as Draft, { now: at });
  if (!v.ok) throw new Error(v.reason);
  st.append(id, [v.row]);
  return v.row.id;
};
const coldify = async (id: string): Promise<void> => {
  const s = st.get(id)!;
  st.append(id, [...s.members.values()].map((m) => ({ op: "seen" as const, at: OLD + 5, room: id, who: m.who, seq: s.seq })));
  utimesSync(st.fileOf(id), OLD / 1000, OLD / 1000);
  const r = await st.archive(id, { idleMs: IDLE });
  assert.ok(r.ok, "fixture: 归档成功 " + JSON.stringify(r));
};

const [A, B, C] = [uid(1), uid(2), uid(3)];
const coldDm = dmRoomId(A, B), liveDm = dmRoomId(A, C), coldAdhoc = "adhoc:0000c01d";
mk(coldDm, [W(A), W(B)]);
const coldMsg = say(coldDm, W(A), "归档里的暗号: 蓝鲸迁移方案已定", OLD + 1000);
say(coldDm, W(B), "不相干", OLD + 2000);
mk(coldAdhoc, [W(A), W(B), W(C)]);
say(coldAdhoc, W(C), "adhoc 里也提到蓝鲸", OLD + 3000);
mk(liveDm, [W(A), W(C)]);
const liveMsg = say(liveDm, W(A), "活 room 里的蓝鲸", Date.now() - 1000);
await coldify(coldDm); await coldify(coldAdhoc);

assert.ok(!st.ids().includes(coldDm) && !st.ids().includes(coldAdhoc), "fixture: 冷 room 不在 ids()");
assert.deepEqual(st.ids(), [liveDm], "fixture: 只剩活 room");
const q = { query: "蓝鲸" };

// ① 现状复现: 只扫 ids() (旧逻辑) 搜不到冷 room
{
  const live = st.ids().map((id) => st.get(id)!);
  assert.equal(matchRowSearch(live, q).length, 1, "旧路径只命中活 room");
}

// ② 新路径: 冷 room 命中, 带 room id 与消息 id, 格式与活 room 一致, 且不恢复
{
  const live = st.ids().map((id) => st.get(id)!);
  const entries = [...st.archived().values()];
  const plan = planColdScan(entries, q);
  assert.equal(plan.pick.length, 2); assert.equal(plan.skipped, 0);
  const cold = await scanColdRooms(plan, q, (id) => st.readArchived(id));
  assert.equal(cold.scanned, 2); assert.equal(cold.unreadable, 0);
  const v = renderRowMatches([...matchRowSearch(live, q), ...cold.matches], q, names, Date.now(), coldNote(cold));
  assert.equal(v.total, 3, "活 1 + 冷 2");
  assert.ok(v.text.includes("· R:" + coldDm + "] [" + coldMsg + "] .01: 归档里的暗号"), "带 room 与消息 id, 行形同活 room");
  assert.match(v.text, /· R:adhoc:0000c01d\] \[[^\]]+\] \.03: adhoc 里也提到蓝鲸/);
  assert.ok(v.text.includes(liveMsg), "活 room 的命中仍在");
  assert.ok(!v.text.includes("超出单次扫描上限"), "扫全了不多说一行");
  assert.ok(!existsSync(st.fileOf(coldDm)) && st.archived().size === 2, "搜索没有把冷 room 恢复回来");
  assert.ok(!st.ids().includes(coldDm), "ids() 不变 (唤醒泵 / 看门狗不会扫到它)");
}

// ③ 作者 / 时间窗: 窗外的冷 room 根本不解压
{
  const entries = [...st.archived().values()];
  assert.equal(planColdScan(entries, { since: Date.now() - DAY }).pick.length, 0, "since 比最后写入还晚 = 不扫");
  assert.equal(planColdScan(entries, { until: OLD - DAY }).pick.length, 0, "until 早于开房 = 不扫");
  const only = await scanColdRooms(planColdScan(entries, {}), { query: "蓝鲸", author: W(C) }, (id) => st.readArchived(id));
  assert.equal(only.matches.length, 1, "按作者筛: 只剩 C 在 adhoc 里那句");
}

// ④ 上限: 个数 / 字节; 超出的如实报数
{
  const entries = [...st.archived().values()];
  const byRooms = planColdScan(entries, {}, { rooms: 1 });
  assert.equal(byRooms.pick.length, 1); assert.equal(byRooms.skipped, 1);
  assert.equal(byRooms.pick[0]!.id, entries.sort((a, b) => b.lastWriteAt - a.lastWriteAt)[0]!.id, "新的先扫");
  const byBytes = planColdScan(entries, {}, { bytes: 1 });
  assert.equal(byBytes.pick.length, 0); assert.equal(byBytes.skipped, 2);
  const cold = await scanColdRooms(byRooms, q, (id) => st.readArchived(id));
  assert.match(coldNote(cold), /1 个归档 room 超出单次扫描上限没扫/);
  assert.match(renderRowMatches(cold.matches, q, names, Date.now(), coldNote(cold)).text, /超出单次扫描上限/, "说明行进回包末尾");
}

// ⑤ 读不出的冷 room 计 unreadable, 不抛
{
  const entries = [...st.archived().values()];
  const cold = await scanColdRooms(planColdScan(entries, {}), q, async (id) => (id === coldDm ? undefined : st.readArchived(id)));
  assert.equal(cold.unreadable, 1); assert.equal(cold.scanned, 1);
  assert.match(coldNote(cold), /1 个归档 room 读不出/);
  assert.equal(await st.readArchived("dm:nope|nope"), undefined, "没归档的 id = undefined");
}

// ⑥ 无命中
{
  const cold = await scanColdRooms(planColdScan([...st.archived().values()], {}), { query: "没有的词" }, (id) => st.readArchived(id));
  assert.equal(cold.matches.length, 0);
  assert.match(renderRowMatches(cold.matches, { query: "没有的词" }, names).text, /没有命中: 没有的词/);
}

// ⑦ peek 不恢复: 归档 room 给显示名只拿轻状态; 活 room = get; 不存在 = undefined
{
  const lite = st.peek(coldDm)!;
  assert.equal(lite.members.size, 2, "轻状态带成员");
  assert.ok(st.archived().has(coldDm) && !existsSync(st.fileOf(coldDm)), "peek 没恢复");
  assert.ok(st.peek(liveDm)!.msgs.length === 1);
  assert.equal(st.peek("dm:none|none"), undefined);
}

// ⑧ 按 id 访问仍然透明恢复 (契约 §1a 不变)
{
  assert.ok(st.get(coldDm)!.msgs.length === 2);
  assert.ok(existsSync(st.fileOf(coldDm)) && !st.archived().has(coldDm));
}
// ⑨ 上限用 continue: 一个超限的大 room 不拖累后面的小 room (评审必修 2); 单个 room 上限 + 末行报数 (必修 5)
{
  const E = (id: string, size: number, lastWriteAt: number) => ({ id, size, lastWriteAt });
  // 总字节: 最新的一个就超 maxBytes, 后面的小 room 仍要扫。
  const byBytes = planColdScan([E("big", 500, 300), E("s1", 10, 200), E("s2", 10, 100)], {}, { bytes: 100, room: 1000 });
  assert.deepEqual(byBytes.pick.map((e) => e.id), ["s1", "s2"], "大 room 跳过, 小 room 继续");
  assert.equal(byBytes.skipped, 1); assert.equal(byBytes.oversize, 0);
  // 个数上限仍是 break。
  const byCount = planColdScan([E("a", 1, 3), E("b", 1, 2), E("c", 1, 1)], {}, { rooms: 2 });
  assert.deepEqual(byCount.pick.map((e) => e.id), ["a", "b"]); assert.equal(byCount.skipped, 1);
  // 单 room 上限: 超过的计 oversize (不算 skipped), 后面照扫, 末行单独报数。
  const one = planColdScan([E("huge", COLD_ROOM_MAX_BYTES + 1, 300), E("ok", 5, 200)], {});
  assert.deepEqual(one.pick.map((e) => e.id), ["ok"]); assert.equal(one.oversize, 1); assert.equal(one.skipped, 0);
  assert.match(coldNote({ skipped: 0, unreadable: 0, oversize: 1 }), /1 个归档 room 单个超过 16MB 没扫/);
  assert.equal(coldNote({ skipped: 0, unreadable: 0, oversize: 0 }), "", "没有 oversize / 没扫全才不说话");
  assert.ok(COLD_ROOM_MAX_BYTES < COLD_SCAN_MAX_BYTES);
  // 端到端: 大 room 在前 (最新), 小 room 在后, 搜索仍命中后者。
  const entries = [...st.archived().values()];
  const fake = [{ ...entries[0]!, id: "dm:huge|huge", size: COLD_ROOM_MAX_BYTES + 5, lastWriteAt: Date.now() }, ...entries];
  const plan = planColdScan(fake, {});
  const cold = await scanColdRooms(plan, q, (id) => st.readArchived(id));
  assert.equal(plan.oversize, 1); assert.ok(cold.matches.length >= 1, "大 room 之后的小 room 仍命中");
}

// ⑩ createSerial: 同一时刻只跑一个, 前一个抛错不堵后面 (并发 room_search 不叠加解压)
{
  const serial = createSerial();
  let running = 0, peak = 0;
  const job = (ms: number, fail = false) => serial(async () => {
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, ms));
    running--;
    if (fail) throw new Error("boom");
    return ms;
  });
  const rs = await Promise.allSettled([job(20), job(5, true), job(5), job(1)]);
  assert.equal(peak, 1, "任何时刻最多一个在跑");
  assert.deepEqual(rs.map((r) => r.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"], "抛错不影响后面");
}

// ⑪ lookupRoom: 取不到分 404 (没有) / 503 (有但读不出), 不再是 500 TypeError
{
  const ok = lookupRoom((id) => (id === "live" ? st.get(liveDm) : undefined), (id) => id === "live" || id === "broken", "live");
  assert.ok(ok.ok);
  const broken = lookupRoom(() => undefined, (id) => id === "broken", "broken", "R:broken");
  assert.ok(!broken.ok && broken.status === 503 && /R:broken 的账本读不出/.test(broken.reason));
  const none = lookupRoom(() => undefined, () => false, "nope");
  assert.ok(!none.ok && none.status === 404 && /没有这个 room 的账本: nope/.test(none.reason));
}
console.log("room-search-cold ok");
