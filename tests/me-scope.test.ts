// .me = 用户的长期分身 (user 的副本) —— 2026-12 重定位的回归:
//   A. 用户 id 无损进 room / target (飞书 `feishu:ou_…` 不再被 normalizeTag 截成 32 字符、冒号变横线)
//   B. 读权限边界: 该用户参与的 room 才可见; 别人的私聊 / 别的群不可见 (纯函数 meScopeOf / userInRoom)
//   C. 出站按发生地选路 (飞书话题 / 飞书单聊 / 企微群各走各的), 绝不再把 me: 编码当 chatid; 认不出才回用户单聊
//   D. 占位卡: 盖卡走发生地 room (传输认得), 账 (rowOpen) 查 me-room —— 不再因 me: 无传输地址被撤回
//   E. 行渲染带「发生地」, 宪章写明分身职责
import assert from "node:assert/strict";
import { createBubbleTable, rowOpenIn, type Bubble } from "../src/daemon/bubble-table.js";
import { dmRoomOfUser, ensureMeWizard, meRoomId, meRowMirror, meScopeOf, meTargetOf, meUser, meUserOf, meUserOfTarget, unmeUser, userInRoom, meMark } from "../src/daemon/me-room.js";
import { renderCharter, loadWizardStore, type CharterArgs } from "../src/daemon/wizard.js";
import { renderMsgLine, type MsgRow, type RoomState, type Who } from "../src/shared/room.js";
import { loadJsonMap } from "../src/shared/json-map-store.js";
import type { ReplyHandle } from "../src/shared/transport.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { H, room, say, uid, W } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);

const FEI = "feishu:ou_5062c052522f336e7b30bf1149610689"; // 真实飞书人 id (37 位, 带冒号)
const ME = W(uid(9));

// ── A. 无损 id ────────────────────────────────────────────────
{
  assert.equal(meUser("tester"), "tester", "干净 id 原样 (企微老用户的 room / target 不变)");
  assert.equal(meRoomId("tester"), "me:tester");
  assert.equal(meTargetOf("tester"), "user:tester#me");
  assert.notEqual(meUser(FEI), "feishu-ou_5062c052522f336e7b30bf", "不再是旧的截断改写");
  assert.equal(unmeUser(meUser(FEI)), FEI, "可逆");
  assert.equal(meUserOf(meRoomId(FEI)), FEI, "me-room → 真实用户 id");
  assert.equal(meUserOfTarget(meTargetOf(FEI)), FEI, "me target → 真实用户 id");
  assert.equal(meUserOfTarget("user:tester#other"), undefined, "不是 me 的 target");
  assert.equal(meUserOfTarget("chat:wrx"), undefined);
  // 两个只在 32 位之后不同的飞书 id 不会撞同一个 me (旧版截断会撞)
  assert.notEqual(meRoomId(FEI + "1"), meRoomId(FEI + "2"));
  assert.ok(!/[:#\s]/.test(meUser(FEI)), "编码后能安全进 target key / room id");
  const store = loadWizardStore(join(mkdtempSync(join(tmpdir(), "me-scope-")), "w.json"));
  const t = ensureMeWizard(store, FEI);
  assert.equal(t, meTargetOf(FEI));
  assert.equal(store.get(t)!.kind, "me");
  assert.ok(store.get(t)!.name.startsWith("me-"), "名字照旧 me- 起手: " + store.get(t)!.name);
  ok("A. 用户 id 无损可逆; 老用户的 room / target 不变");
}

// ── dmRoomOfUser ─────────────────────────────────────────────
{
  assert.equal(dmRoomOfUser("admin"), "user:admin");
  assert.equal(dmRoomOfUser(FEI), "feishu:user:ou_5062c052522f336e7b30bf1149610689");
  assert.equal(dmRoomOfUser("wecom@wecom2:admin"), "wecom@wecom2:user:admin");
  assert.equal(dmRoomOfUser("slack:U123"), "slack:user:U123");
  ok("用户单聊 room 按命名空间推 (与真实 DM room 文件名同形)");
}

// ── B. 读权限边界 ─────────────────────────────────────────────
{
  const USER = FEI;
  const other = "feishu:ou_other";
  const wz = W(uid(1));
  const dmMine = room(dmRoomOfUser(USER), [wz]);                    // 用户的单聊 (没人话行也算)
  const groupSpoke = room("chat:wrGroup", [wz]);                    // 他在里面说过话
  say(groupSpoke, { author: H(USER), text: "我在群里说过", origin: "inbound" });
  say(groupSpoke, { author: H(other), text: "别人的话也给", origin: "inbound" });
  const groupSilent = room("chat:wrSilent", [wz]);                  // 他没说过话 / 不在册
  say(groupSilent, { author: H(other), text: "他不在这个群", origin: "inbound" });
  const dmOther = room(dmRoomOfUser(other), [wz]);                  // 别人的私聊
  say(dmOther, { author: H(other), text: "别人的私聊", origin: "inbound" });
  const meOther = room(meRoomId(other), [W(uid(8))]);               // 别人的 me-room
  const joined = room("chat:wrJoined", [wz, H(USER)]);              // 以人成员在座 (没说过话)
  const meOwn = room(meRoomId(USER), [ME, H(USER)]);                // 自己的 me-room
  const dmPeer = room("dm:" + uid(9) + "|" + uid(1), [ME, wz]);     // me 与同伴的 dm (me 自己坐着)
  const dmOthers = room("dm:" + uid(1) + "|" + uid(2), [wz, W(uid(2))]); // 别人之间的 dm
  const all: RoomState[] = [dmMine, groupSpoke, groupSilent, dmOther, meOther, joined, meOwn, dmPeer, dmOthers];
  const ids = (xs: RoomState[]): string[] => xs.map((s) => s.id).sort();
  assert.deepEqual(
    ids(meScopeOf(all, USER, ME)),
    ids([dmMine, groupSpoke, joined, meOwn, dmPeer]),
    "可读 = 他的单聊 / 说过话的群 / 以人在座的 room / me 自己坐着的; 含群里别人的话",
  );
  assert.equal(userInRoom(groupSilent, USER), false, "他没出现过的群不可见");
  assert.equal(userInRoom(dmOther, USER), false, "别人的私聊不可见");
  assert.equal(userInRoom(meOther, USER), false, "别人的 me-room 不可见");
  assert.equal(userInRoom(dmOthers, USER), false, "别人之间的 dm 不可见");
  assert.equal(userInRoom(groupSpoke, other), true, "对另一个用户同样按他自己的参与算");
  ok("B. 读权限 = 该用户参与的 room, 别人的私聊 / 别的群 / 别人的 me-room 不可见");
}

// ── C. 出站按发生地选路 ───────────────────────────────────────
{
  const sent: Array<{ principal: string; md: string }> = [];
  const media: Array<{ principal: string }> = [];
  const covered: string[] = [];
  const roomId = meRoomId(FEI);
  const humanRow = (id: string, src?: string): MsgRow => ({ op: "msg", at: 1, room: roomId, id, seq: 1, author: H(FEI), ord: 0, speak: "human", kind: "say", text: "问", wake: [ME.id], origin: "inbound", ...(src ? { src } : {}) });
  const rows = new Map<string, MsgRow>();
  const reply = (re: string[], over: Partial<MsgRow> = {}): MsgRow => ({ op: "msg", at: 2, room: roomId, id: "r.2", seq: 2, author: ME, ord: 1, speak: "member", kind: "reply", text: "答复正文", re, wake: [], origin: "tool", ...over });
  const deps = (cover = false) => ({
    authorTargetOf: () => meTargetOf(FEI),
    coverBubble: async (id: string) => { covered.push(id); return cover; },
    sendMedia: async (principal: string) => { media.push({ principal }); return { ok: true }; },
    notify: (principal: string, md: string) => { sent.push({ principal, md }); },
    rowById: (_r: string, id: string) => rows.get(id),
    replyToSource: async () => false, // 非频道: 评论路径不认
  });
  for (const src of ["feishu:thread:oc_g/om_root", "feishu:user:ou_5062c052522f336e7b30bf1149610689", "chat:wrGroup", "user:admin"]) {
    sent.length = 0;
    rows.set("h", humanRow("h", src));
    assert.equal(await meRowMirror(reply(["h"]), undefined, deps()), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.principal, src, "发回人话的发生地: " + src);
    assert.ok(sent[0]!.md.endsWith(meMark()), "署分身标注, 不冒充本人");
  }
  // 文件同样走发生地
  rows.set("h", humanRow("h", "feishu:chat:oc_g"));
  await meRowMirror(reply(["h"], { text: "", files: [{ path: "/tmp/a.png", kind: "image", name: "a.png" }] }), undefined, deps());
  assert.equal(media.at(-1)!.principal, "feishu:chat:oc_g");
  // 认不出发生地 (老行没 src / 没 re) → 用户真实的单聊, 不是 me: 编码 / user:feishu-ou_… 假 id
  sent.length = 0;
  rows.set("h", humanRow("h"));
  await meRowMirror(reply(["h"]), undefined, deps());
  assert.equal(sent[0]!.principal, "feishu:user:ou_5062c052522f336e7b30bf1149610689");
  await meRowMirror(reply([]), undefined, deps());
  assert.equal(sent[1]!.principal, "feishu:user:ou_5062c052522f336e7b30bf1149610689");
  assert.ok(sent.every((s) => !s.principal.startsWith("me:") && !s.principal.startsWith("user:feishu")), "不再有 93006 的假 chatid");
  // 占位覆盖仍最优先
  sent.length = 0;
  assert.equal(await meRowMirror(reply(["h"]), humanRow("h", "x"), { ...deps(true) }), true);
  ok("C. 出站按发生地: 飞书话题 / 飞书单聊 / 企微群 / 企微单聊各走各的; 认不出才回真实单聊");
}

// ── D. 占位卡: 盖卡走发生地, 账查 me-room ──────────────────────
{
  const handle: ReplyHandle = { transport: "feishu", data: { chatId: "oc_1", messageId: "om_in" } };
  const covers: string[] = [];
  const closes: string[] = [];
  const asked: string[] = [];
  const store = loadJsonMap<Bubble>(join(mkdtempSync(join(tmpdir(), "me-bubble-")), "b.json"), (r) => r, { strict: true });
  const t = createBubbleTable({
    store, now: () => 1_000,
    coverFrame: async () => {},
    openCard: async (h) => ({ ...h, data: { ...(h.data as object), placeholder: "ph1" } }),
    // 与 registry.coverPlaceholder 同形: 传输 room 才有地址; me: 没有 → false (旧 bug 的根)
    coverCard: async (rm) => { covers.push(rm); return !rm.startsWith("me:"); },
    closeCard: async () => { closes.push("close"); },
    rowOpen: (rm, row) => { asked.push(rm); return rowOpenIn(undefined, row); },
  });
  t.hang("m1", "feishu:user:ou_x", "r1", handle, "⏳", 9_000, "me:~abc");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.get("m1")!.room, "feishu:user:ou_x");
  assert.equal((store.get("m1") as { ledger?: string }).ledger, "me:~abc", "账所在的 room 另记");
  await t.sweep();
  assert.ok(asked.every((r) => r === "me:~abc"), "sweep 判「人话账关了没」查 me-room: " + asked.join());
  assert.equal(await t.cover("m1", "答复"), true, "盖卡走发生地 room, 盖成, 不撤回");
  assert.deepEqual(covers, ["feishu:user:ou_x"]);
  assert.deepEqual(closes, [], "没有「corps recalled a message」");
  // 同 room 时不冗余写 ledger
  t.hang("m2", "feishu:chat:oc_g", "r2", handle, "⏳", 9_000, "feishu:chat:oc_g");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal((store.get("m2") as { ledger?: string }).ledger, undefined);
  ok("D. 占位卡盖在发生地、账查 me-room; 盖成不撤回");
}

// ── E. 行渲染 + 宪章 ──────────────────────────────────────────
{
  const names = { nameOf: (w: Who) => (w.kind === "human" ? "人" : "." + w.id), roomLabel: (r: string) => (r === "feishu:user:ou_x" ? "单聊" : "") };
  const row: MsgRow = { op: "msg", at: 1, room: "me:tester", id: "x.1", seq: 1, author: H("tester"), ord: 0, speak: "human", kind: "say", text: "记一下", wake: [], origin: "inbound", src: "feishu:user:ou_x" };
  const line = renderMsgLine(row, names);
  assert.ok(line.includes("‹发生地 单聊 · feishu:user:ou_x›"), line);
  assert.ok(!renderMsgLine({ ...row, src: undefined }, names).includes("发生地"), "没记发生地 (老行) 不渲染");
  assert.ok(!renderMsgLine({ ...row, room: "chat:wr1" }, names).includes("发生地"), "只有 me-room 的人话行带这个标");
  assert.ok(!renderMsgLine({ ...row, author: ME }, names).includes("发生地"), "me 自己的行不带");
  const base: CharterArgs = {
    self: { name: "me-tester", address: "me-tester", description: "d", cwd: "/x", kind: "me" },
    chat: "", principal: "user:tester", inherited: false, siblings: [], memory: [], chatMemory: "", workspaceMemory: "", steward: false, stewardBudget: 4, lead: false, tiers: [],
  };
  const c = renderCharter(base);
  assert.match(c, /## 我是用户的全局分身 \(\.me\)/);
  assert.match(c, /room_read\(\{room: <发生地>\}\)/, "宪章写明要上文先读发生地");
  assert.ok(!renderCharter({ ...base, self: { ...base.self, kind: "worker" } }).includes("全局分身"), "普通成员宪章不带这一章");
  ok("E. me-room 人话行渲染发生地; 宪章只给 me 写分身章");
}

console.log("me-scope: id lossless + read scope + source routing + bubble ledger + render/charter all passed");
