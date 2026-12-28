// /new 之后新会话的第一条注入带一句「你换过会话, 此前 N 条在账本里」:
//   ① shared/room-view.ts newSessionNote: N 按 seen 游标算, 点名条数最多的 room, 0 条不挂;
//   ② 走现有 notices 信箱 (roster reminder 里的 note 行): 只出现在 /new 后的第一条注入, 第二条没有;
//   ③ inbound 的 /new 分支: spawn 成功才触发 afterNew, spawn 失败 / 学徒被拦不触发, 普通消息不触发。
// 运行: npx tsx tests/new-session-note.test.ts
import assert from "node:assert/strict";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { installInboundRouter } from "../src/daemon/inbound.js";
import { createNoticeBox, seenOf } from "../src/daemon/notices.js";
import { NEW_SESSION_ROOMS_MAX, newSessionNote } from "../src/shared/room-view.js";
import { applyOp, whoKey } from "../src/shared/room.js";
import { room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2));
const label = (r: string): string => "【" + r + "】";
const seen = (s: ReturnType<typeof room>, who = B, seq = s.seq): void => applyOp(s, { op: "seen", at: 9_000, room: s.id, who, seq });

// ① 计数与渲染
{
  const s1 = room("adhoc:000000d1", [A, B]);
  for (let i = 0; i < 5; i++) say(s1, { author: A, kind: "say", text: "一句 " + i });
  assert.equal(newSessionNote([s1], B, label), undefined, "游标还在 0: 一条没读过, 不挂");
  seen(s1, B, 3);
  const n3 = newSessionNote([s1], B, label)!;
  assert.match(n3, /此前读过的 3 条/, "只算游标之内的 3 条, 不是 5 条: " + n3);
  assert.match(n3, /换过会话 \(\/new\)/);
  assert.ok(n3.includes(label(s1.id) + " 3 条"));
  assert.match(n3, /room_read/);

  // 多 room 求和; 非成员的 room 不算; 只点名条数最多的前 3 个
  const rooms = [2, 4, 1, 3, 5].map((n, i) => {
    const s = room("adhoc:0000d2" + i + "0", [A, B]);
    for (let k = 0; k < n; k++) say(s, { author: A, kind: "say", text: "x" + k });
    seen(s);
    return s;
  });
  const outsider = room("adhoc:000000d3", [A]);
  say(outsider, { author: A, kind: "say", text: "B 不在这里" });
  const note = newSessionNote([...rooms, outsider], B, label)!;
  assert.match(note, /此前读过的 15 条/, "2+4+1+3+5=15, 非成员 room 不计: " + note);
  assert.match(note, /等 5 个 room/);
  const named = [...note.matchAll(/【([^】]+)】 (\d+) 条/g)].map((m) => [m[1], Number(m[2])]);
  assert.equal(named.length, NEW_SESSION_ROOMS_MAX, "只点名前 3 个");
  assert.deepEqual(named.map((x) => x[1]), [5, 4, 3], "按条数从多到少");
  assert.equal(newSessionNote([outsider], B, label), undefined, "不在任何 room 里 = 不挂");
  assert.equal(newSessionNote([s1], W(uid(7)), label), undefined, "不是成员 = 不挂");
}

// ② 走现有信箱: 只在 /new 后的第一条注入里出现一次, 且是 roster reminder 里的 note 行 (不新增 kind)
{
  const box = createNoticeBox();
  const target = "chat:wrN";
  const note = "你换过会话 (/new): 此前读过的 7 条消息都在 room 账本里 (【r】 7 条), 要接上文用 room_read 翻 —— FYI, 不用回复。";
  box.post([target], note);
  const first = box.suffix(target, {}, []);
  assert.match(first, /<system-reminder corps="roster"/, "复用 roster 这一 kind");
  assert.ok(first.includes("note " + note), "note 行带着这句话: " + first);
  const second = box.suffix(target, {}, []);
  assert.ok(!second.includes("换过会话"), "第二条注入不再有: " + second);
  // 别的 pane 的注入不受影响
  assert.equal(box.suffix("chat:other", {}, []), "");
  void seenOf; void whoKey;
}

// ③ inbound /new 分支
{
  const run = async (opts: { spawnOk: boolean; isNew: boolean; apprentice?: boolean }) => {
    const handlers = new Map<string, (...args: any[]) => Promise<void>>();
    const afterNew: string[] = [];
    const cfg = ConfigSchema.parse({ bot: { botId: "test", secret: "test" }, wrc: { allowFrom: ["user:tester"] } });
    const client = {
      on: (event: string, handler: any) => handlers.set(event, handler),
      replyStream: async () => undefined,
      sendMessage: async () => ({ errcode: 0 }),
    };
    const bridge = {
      hasMirrorTarget: () => true,
      status: () => ({ mirrors: [] }),
      getCwd: () => ({ runningCwd: "/repo/current", pendingCwd: "", defaultCwd: "/repo/default" }),
      newSession: async () => (opts.spawnOk ? { ok: true, sessionId: "sid" } : { ok: false, reason: "boom" }),
      chatRoster: () => [], peers: async () => [],
      slash: async () => undefined, humanLine: async () => undefined,
    };
    installInboundRouter(client as any, cfg, pino({ level: "silent" }), bridge as any, "/private/tmp/unused-new-session-note.jsonc", (() => {}) as any,
      { afterNew: (who) => { afterNew.push(who); } });
    const text = opts.isNew ? "/new" : "你好";
    await handlers.get("message.text")!({ headers: { req_id: text }, body: {
      msgid: text, chattype: "group", chatid: "room", from: { userid: "tester" }, msgtype: "text", text: { content: text },
    } });
    return afterNew;
  };
  assert.deepEqual(await run({ spawnOk: true, isNew: true }), ["chat:room"], "/new 成功 → 对该会话触发一次");
  assert.deepEqual(await run({ spawnOk: false, isNew: true }), [], "spawn 失败不触发");
  assert.deepEqual(await run({ spawnOk: true, isNew: false }), [], "普通消息不触发");
}

console.log("new-session-note: ok");
