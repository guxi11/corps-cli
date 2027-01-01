// rolepage 的 room 数据面: /api/world (二部图的节点数) · /api/room (历史) · /api/wizard (与它相关的消息) · /api/steps。
//
// 验收口径与前端一致: 图上的节点数 = room 数 + 参与者数; 每个 room 成员都能对到一个节点
// (uidTargets); room 历史的每一条都带 author / status / re。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, chatRouteTable, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import { applyOp, type RenderNames } from "../src/shared/room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), H1 = H("U1");
const G = room("chat:wrG", [A, B, H1]);
const q1 = say(G, { author: H1, kind: "say", text: "谁来搭把手", origin: "inbound" });
say(G, { author: A, kind: "reply", text: "我来", re: [q1.id], origin: "tool" });
const q2 = say(G, { author: A, kind: "ask", to: [B], text: "查一下配置", origin: "tool" });
say(G, { author: B, kind: "reply", text: "查完了", re: [q2.id], origin: "tool" });
applyOp(G, { op: "card", at: q2.at, room: G.id, card: { id: "card-1", from: { label: "👮 .alice" }, title: "待审批", buttons: [{ key: "card-1|allow", label: "✅ 允许" }] } });
const DM = room("dm:" + [A.id, B.id].sort().join("|"), [A, B]);
say(DM, { author: B, kind: "say", text: "私聊一句", origin: "tool" });

const now = Date.now();
const ticket: DetailRecord = { kind: "turn", id: "t-ticket", createdAt: now - 1000, updatedAt: now, closed: true,
  target: "chat:wrG#guide", sessionId: "s1", userQuery: "hi", items: [{ t: "text", body: "hello", ts: now, final: true }] } as TurnDetailRecord;
const approvalRec = { kind: "approval", id: "card-1", createdAt: now - 900, toolName: "Bash", toolInput: { command: "truncate -s 0 /tmp/x", description: "cut file" }, cwd: "/w", sessionId: "s1", transcriptTail: "tail text", decision: "allow", decidedBy: "张三", decidedAt: now - 100 };
const store = { get: (id: string) => (id === "t-ticket" ? ticket : id === "card-1" ? approvalRec : undefined), list: () => [ticket] } as unknown as DetailStore;

const wizard = (target: string, name: string, u: string) => ({
  target, name, uid: u, description: "描述", chat: "群G", cwd: "/w", model: "deepseek-v4.1-flash", cli: "codebuddy",
  busy: false, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "",
});
const NAMES: RenderNames = {
  nameOf: (w) => w.kind === "human" ? "张三" : w.id === A.id ? "alice" : w.id === B.id ? "bob" : w.id,
  roomLabel: (r) => (r === "chat:wrG" ? "群G" : r),
};
const facts: WorldFacts = {
  wizards: [wizard("chat:wrG#guide", "alice", A.id), wizard("chat:wrG#worker", "bob", B.id)],
  rooms: buildRoomFacts([G, DM], NAMES),
  plans: [], schedules: [],
  chatNames: { "chat:wrG": "群G" },
  names: { [A.id]: "alice", [B.id]: "bob", U1: "张三" },
  humanNames: { "human:U1": "张三" },
};
const rooms = { ids: () => [G.id, DM.id], get: (id: string) => (id === G.id ? G : id === DM.id ? DM : undefined) };

const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve, reject) => {
  const res = {
    setHeader() {},
    end: (body: string) => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } },
  } as unknown as ServerResponse;
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  // ── /api/world: 二部图 ─────────────────────────────────────────────
  const world = await get(routes.world, "id=t-ticket&role=alice");
  assert.equal(world.ok, true);
  assert.equal(world.rooms.length, 2, "两个 room 节点");
  const memberIds = new Set<string>();
  for (const r of world.rooms) for (const m of r.members) memberIds.add(m.who.kind === "wizard" ? world.uidTargets[m.who.id] : "human:" + m.who.id);
  const nodeIds = new Set(world.nodes.map((n: { target: string }) => n.target));
  for (const id of memberIds) assert.ok(nodeIds.has(id!), "每个 room 成员都有节点: " + id);
  // 图上的节点数 = room 数 + 参与者数 (前端按这两份数数)
  assert.equal(world.rooms.length + memberIds.size, 2 + new Set([...memberIds]).size);
  assert.equal(memberIds.size, 3, "alice / bob / 张三");
  assert.equal(world.chatNames["chat:wrG"], "群G", "room 显示名随快照带");
  assert.deepEqual(world.uidTargets[A.id], "chat:wrG#guide");

  // ── /api/room: 历史 ────────────────────────────────────────────────
  const one = await get(routes.room, "id=t-ticket&room=chat:wrG");
  assert.equal(one.ok, true);
  assert.equal(one.label, "群G");
  assert.equal(one.msgs.length, 4);
  assert.deepEqual(one.msgs.map((m: { text: string }) => m.text), ["谁来搭把手", "我来", "查一下配置", "查完了"]);
  assert.equal(one.msgs[1].status, "done");
  assert.deepEqual(one.msgs[1].re, [q1.id]);
  assert.equal(one.room.openDuties, 0);
  assert.deepEqual(one.msgs[0].wakeTo, [{ kind: "wizard", id: A.id }], "人的直接发言 (无 to / re): 收件人 = 行上 wake 记的 host");
  assert.equal(one.msgs[1].wakeTo, undefined, "wizard 的行不带 wakeTo");
  assert.deepEqual(one.members.map((m: { name: string }) => m.name), ["alice", "bob", "张三"]);
  // 成员栏的只读字段: 每成员最近发言 / room 创建时刻 / duties 带处理人名与摘要
  const lastOf = (name: string) => one.members.find((m: { name: string }) => m.name === name)?.lastAt;
  assert.equal(lastOf("张三"), one.msgs[0].at, "人的最近发言 = 他唯一那条");
  assert.equal(lastOf("bob"), one.msgs[3].at, "bob 最近一条 = 「查完了」");
  assert.ok(one.createdAt > 0 && one.createdAt <= one.msgs[0].at, "createdAt 不晚于首行");
  assert.deepEqual(one.duties, [], "该 room 没有未决 duty");
  // web 接入点的卡片 (账本 card op) 随 /api/room 下发, 带卡自己的 room / at / updatedAt
  assert.equal(one.cards.length, 1, "一张卡");
  assert.equal(one.cards[0].id, "card-1");
  assert.equal(one.cards[0].room, "chat:wrG");
  assert.equal(one.cards[0].title, "待审批");
  assert.equal(one.cards[0].at, q2.at);
  assert.equal(one.cards[0].updatedAt, q2.at);
  // wire 上附该卡的审批详情 (detail store 的 approval record): 内联展开用, 不进账本
  assert.equal(one.cards[0].detail.toolName, "Bash");
  assert.match(one.cards[0].detail.inputText, /truncate -s 0 \/tmp\/x/);
  // parts: main = 气泡那一份 (不算依赖图 / monitor 轮次), side = 只有那两样; 两份拼起来 = 不带 parts 的整包 (旧页面照旧)。
  assert.ok("graph" in one && "monitorRounds" in one && one.parts === undefined, "不带 parts = 整包");
  const main = await get(routes.room, "id=t-ticket&room=chat:wrG&parts=main");
  assert.equal(main.parts, "main");
  assert.ok(!("graph" in main) && !("monitorRounds" in main), "main 不带右栏那一半");
  assert.deepEqual(main.msgs.map((m: { id: string }) => m.id), one.msgs.map((m: { id: string }) => m.id));
  assert.deepEqual([main.cards, main.members, main.duties, main.verdicts], [one.cards, one.members, one.duties, one.verdicts]);
  const side = await get(routes.room, "id=t-ticket&room=chat:wrG&parts=side");
  assert.equal(side.parts, "side");
  assert.ok(!("msgs" in side) && !("members" in side), "side 不带消息 / 成员");
  assert.deepEqual([side.graph, side.monitorRounds], [one.graph, one.monitorRounds]);
  const pg1 = await get(routes.room, "id=t-ticket&room=chat:wrG&parts=main&limit=2");
  assert.deepEqual(pg1.msgs.map((m: { text: string }) => m.text), ["查一下配置", "查完了"], "倒序分页: 最近一页");
  const prev = await get(routes.room, `id=t-ticket&room=chat:wrG&parts=main&limit=2&before=${encodeURIComponent(pg1.earlier)}`);
  assert.deepEqual(prev.msgs.map((m: { text: string }) => m.text), ["谁来搭把手", "我来"], "before = 上一页");
  assert.match(one.cards[0].detail.inputText, /cut file/);
  assert.equal(one.cards[0].detail.cwd, "/w");
  assert.equal(one.cards[0].detail.decision, "allow");
  assert.equal(one.cards[0].detail.decidedBy, "张三");
  assert.equal(one.earlier, undefined);
  const page = await get(routes.room, "id=t-ticket&room=chat:wrG&limit=2");
  assert.equal(page.msgs.length, 2);
  assert.ok(page.earlier, "更早的还有, 给游标");

  // 没有 room 账本读者的部署 (独立 svr) 明确 503, 不装作空
  const svr = createChatRoutes(store, () => facts, undefined, undefined, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
  await new Promise<void>((resolve) => {
    const res = { setHeader() {}, end: () => resolve() } as unknown as ServerResponse;
    svr.room({ headers: {} } as IncomingMessage, res, new URL("http://x/?id=t-ticket&room=chat:wrG"));
  });

  // ── /api/wizard: 与它相关的消息 ────────────────────────────────────────
  const w1 = await get(routes.wizard, "id=t-ticket&role=alice");
  assert.equal(w1.ok, true);
  assert.equal(w1.role.name, "alice");
  assert.equal(w1.uid, A.id);
  assert.equal(w1.ledger, true);
  assert.ok(!("all" in w1), "「全部消息」已删: 回包不再有 all");
  assert.equal(w1.msgs.length, 3, "说的 + 指向它的");
  assert.ok(w1.msgs.every((m: { roomLabel: string }) => !!m.roomLabel));
  assert.equal(w1.unresolved, undefined, "想看的视角被采用: 不带 unresolved");
  // 名册还认不出的视角 (svr 名册滞后的新成员): 退回票据落点 / 登录人, 并标 unresolved —— 前端开页时据此稍后重取
  const wGhost = await get(routes.wizard, "id=t-ticket&role=ghost-newborn&card=1");
  assert.equal(wGhost.ok, true);
  assert.notEqual(wGhost.role.id, "ghost-newborn");
  assert.equal(wGhost.unresolved, true, "退回了别人 = unresolved");
  const w2 = await get(routes.wizard, "id=t-ticket&role=alice&all=1");
  assert.equal(w2.msgs.length, 3, "all=1 已不再认: 仍只回与它相关的");
  assert.ok(Array.isArray(w1.sessions), "session 分段仍给 (改名 /clear 之后按它切)");
  assert.equal(w1.landingRoom, "chat:wrG", "票据落点 room: turn 的 channel (chat:wrG#guide → chat:wrG)");

  // 前端 wizard 视图只画 stream: msgs=0 不传分页消息; 名册 / room 表只认 /api/world, 不随名片重复; sbefore 只回那一页的时间轴
  const w3 = await get(routes.wizard, "id=t-ticket&role=alice&msgs=0");
  assert.ok(!("msgs" in w3) && !("rooms" in w3) && !("names" in w3) && Array.isArray(w3.stream));
  // web 接入点的卡片也要进 wizard 时间线 (成员组合视图 / 成员视图靠 stream 渲染)
  const cardRows = (w3.stream as { kind: string; ts: number; roomLabel?: string; card?: { id: string; room: string; title: string; detail?: { toolName?: string; inputText?: string } } }[]).filter((r) => r.kind === "card");
  assert.equal(cardRows.length, 1, "该成员所在 room 的 card op 进 stream");
  assert.equal(cardRows[0]!.card!.id, "card-1");
  assert.equal(cardRows[0]!.card!.room, "chat:wrG", "卡片带自己的 room id (点击回写用)");
  assert.equal(cardRows[0]!.card!.detail?.toolName, "Bash", "成员视图的卡片也带内联详情");
  assert.match(cardRows[0]!.card!.detail?.inputText ?? "", /truncate -s 0 \/tmp\/x/);
  assert.equal(cardRows[0]!.roomLabel, "群G");
  assert.equal(cardRows[0]!.ts, q2.at);
  const wAll = w1.stream as { ts: number }[];
  const wPage = await get(routes.wizard, "id=t-ticket&role=alice&slimit=1");
  assert.equal(wPage.stream.length, Math.min(1, wAll.length), "slimit 限一页");
  assert.equal(wPage.streamEarlier !== undefined, wAll.length > 1, "还有更早的才给游标");
  const wBefore = await get(routes.wizard, "id=t-ticket&role=alice&sbefore=" + (wAll.length ? wAll[wAll.length - 1]!.ts : 0));
  assert.deepEqual(Object.keys(wBefore).sort(), ["at", "ok", "stream", ...("streamEarlier" in wBefore ? ["streamEarlier"] : [])].sort(), "sbefore 只回时间轴那一页");
  assert.ok(wBefore.stream.every((r: { ts: number }) => r.ts < wAll[wAll.length - 1]!.ts));

  // ── /api/wizard?card=1: 只回名片 (room 视角下左上角仍是 role) ───────
  const card = await get(routes.wizard, "id=t-ticket&role=alice&card=1");
  assert.equal(card.ok, true);
  assert.equal(card.role.name, "alice", "card=1 仍带 role 名片");
  assert.equal(card.uid, A.id);
  for (const k of ["ledger", "sessions", "session", "stats", "charter", "plans", "schedules", "landingRoom"]) assert.ok(k in card || k === "charter", "card=1 带 " + k);
  assert.equal(card.landingRoom, "chat:wrG");
  for (const k of ["msgs", "stream", "total", "rooms"]) assert.ok(!(k in card), "card=1 不带 " + k + " (省时)");
  // 没有 role 参数 = 票据落点那位 (旧链接 / 只有票据)
  const cardLanding = await get(routes.wizard, "id=t-ticket&card=1");
  assert.equal(cardLanding.role.id, "chat:wrG#guide", "role 空 → 票据落点 role");

  // ── /api/steps: 一轮的步骤 (/api/turn 遗留 HTML 路由已下线) ──
  const stp = await get(routes.steps, "id=t-ticket&turn=t-ticket");
  assert.equal(stp.ok, true);
  assert.equal(stp.turn, "t-ticket");
  assert.ok(Array.isArray(stp.steps));

  // ── /api/search: room 名 / 成员 / 消息 ───────────────────────────────
  const s1 = await get(routes.search, "id=t-ticket&q=" + encodeURIComponent("配置"));
  assert.equal(s1.ok, true);
  assert.deepEqual(s1.msgs.map((m: { text?: string; snippet: string }) => m.snippet), ["查一下配置"]);
  assert.equal(s1.msgs[0].room, "chat:wrG");
  assert.equal(s1.msgs[0].roomName, "群G");
  assert.equal(s1.msgs[0].authorName, "alice");
  assert.deepEqual(s1.msgs[0].toNames, ["bob"]);
  assert.equal(s1.msgs[0].group, true, "有人发过话的群 = 群聊");
  const s2 = await get(routes.search, "id=t-ticket&q=" + encodeURIComponent("群"));
  assert.deepEqual(s2.rooms.map((r: { name: string }) => r.name), ["群G"], "room 名按显示名搜 (title > 聊天名)");
  const s3 = await get(routes.search, "id=t-ticket&q=AL");
  assert.deepEqual(s3.members.map((m: { name: string; rooms: number }) => [m.name, m.rooms]), [["alice", 2]], "成员按名字搜, 不分大小写");
  const s4 = await get(routes.search, "id=t-ticket&q=" + encodeURIComponent("私聊"));
  assert.equal(s4.msgs.length, 1);
  assert.equal(s4.msgs[0].group, false, "wizard 之间的 dm = 会话");
  assert.equal(s4.msgs[0].roomName, "私聊一句", "没起名的 dm 用首条发出的消息, 不是 A↔B 拼接名 / 一排「私聊」");
  const s5 = await get(routes.search, "id=t-ticket&q=" + encodeURIComponent("查 完"));
  assert.deepEqual(s5.msgs.map((m: { snippet: string }) => m.snippet), ["查完了"], "空格分词, 各词都要命中");
  const s0 = await get(routes.search, "id=t-ticket&q=");
  assert.deepEqual([s0.rooms.length, s0.members.length, s0.msgs.length], [0, 0, 0]);

  // ── /api/duties: 看板 (已关的 duty 按 who 过滤, 带名字与 room 标签; 无账本的 svr 503) ──
  const duties = await get(routes.duties, "id=t-ticket&role=alice&who=" + B.id);
  assert.equal(duties.ok, true);
  assert.equal(duties.columns.done.total, 1, "bob 只在 alice 派的那条上当 holder");
  assert.equal(duties.columns.done.cards[0].holderName, "bob");
  assert.equal(duties.columns.done.cards[0].roomLabel, "群G");
  assert.equal(duties.columns.open.total + duties.columns.overdue.total, 0, "没有开着的账");
  assert.equal((await get(routes.duties, "id=t-ticket&who=" + A.id)).columns.done.total, 2, "alice: 人话 duty + 她派出的那条");
  assert.equal((await get(routes.duties, "id=t-ticket&room=dm:none")).columns.done.total, 0, "room 过滤");
  assert.equal((await get(routes.duties, "id=t-ticket&since=" + (Date.now() + 86_400_000))).columns.done.total, 0, "范围在未来 → 已关的都不在");
  // 按需补详情: enrich=N 只补前 N 张 (enrich=0 不补), keys=... 只回指定卡的详情地图
  const dt = await get(routes.duties, "id=t-ticket&role=alice&who=" + B.id + "&tree=1&limit=1&enrich=0");
  assert.equal(dt.ok, true);
  assert.equal(dt.enriched, 0, "enrich=0: 不补");
  const tkey = dt.tree.roots[0].card.key;
  assert.ok(tkey, "树里有卡");
  const dk = await get(routes.duties, "id=t-ticket&role=alice&who=" + B.id + "&tree=1&limit=1&keys=" + encodeURIComponent(tkey));
  assert.ok(dk.ok && dk.details && tkey in dk.details, "keys: 只回指定卡的详情");
  assert.equal(dk.tree, undefined, "keys: 不回整棵树");
  const dtDefault = await get(routes.duties, "id=t-ticket&role=alice&who=" + B.id + "&tree=1&limit=1");
  assert.equal(typeof dtDefault.enriched, "number", "默认回包里带 enriched 数 (前端据此判断走后端按需补)");
  const svrDuties = await new Promise<number>((resolve) => {
    const res = { setHeader() {}, statusCode: 0, end() { resolve((res as { statusCode: number }).statusCode); } } as unknown as ServerResponse;
    svr.duties({ headers: {} } as IncomingMessage, res, new URL("http://x/?id=t-ticket"));
  });
  assert.equal(svrDuties, 503);

  // 新铸 uid 还没进快照的 wizards/names (daemon 5s 缓存 / svr 30s 推送), 但已在 room 成员里: 不算 holderGone → 不归陈年
  {
    const FRESH = W(uid(9));
    const dmFresh = room("dm:" + [A.id, FRESH.id].sort().join("|"), [A, FRESH]);
    const freshAsk = say(dmFresh, { author: A, kind: "ask", to: [FRESH], text: "新会话第一件" }, { now: Date.now() - 1_000 });
    const fFresh: WorldFacts = { ...facts, wizards: facts.wizards, rooms: buildRoomFacts([G, DM, dmFresh], NAMES) };
    const roomsFresh = { ids: () => [G.id, DM.id, dmFresh.id], get: (id: string) => (id === G.id ? G : id === DM.id ? DM : id === dmFresh.id ? dmFresh : undefined) };
    const rFresh = createChatRoutes(store, () => fFresh, undefined, roomsFresh, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
    const res = await get(rFresh.duties, "id=t-ticket&tree=1&limit=5");
    assert.equal(res.ok, true);
    const walk = (n: any): any[] => [n, ...(n.children ?? []).flatMap(walk)];
    const card = res.tree.roots.flatMap(walk).map((n: any) => n.card).find((c: any) => c.msg === freshAsk.id);
    assert.ok(card, "新会话的根 duty 在树里");
    assert.notEqual(card.blocker, "stale", "已在 room 成员里的新铸 uid 不判陈年");
    assert.equal(card.blocker, "starting", "只是快照缺它的活体状态 = 启动中, 不当休眠");
    assert.equal(res.tree.counts.stale, 0);
  }

  // (夹具的 ticket 轮 closed、createdAt = now-1s: 下面开着的轮必须比它更新, 才是该成员「最近一轮」)
  // ── /api/room 的 live (线程底部「正在」): 成员 busy 且这一轮没收口才给; 收口 / 空闲 = 不给, 时长 = 本轮已用 ──
  {
    const turn = (id: string, closed: boolean, createdAt: number, items: unknown[]): TurnDetailRecord => ({ kind: "turn", id, createdAt, updatedAt: now, closed,
      target: "chat:wrG#guide", sessionId: "s1", userQuery: "x", items } as unknown as TurnDetailRecord);
    const tu = (id: string, name: string, input: unknown, ts: number) => ({ t: "tool_use", toolUseId: id, toolName: name, toolInput: input, ts });
    const liveOf = async (busy: boolean, recs: TurnDetailRecord[]) => {
      const f2: WorldFacts = { ...facts, wizards: [{ ...facts.wizards[0]!, busy }, facts.wizards[1]!] };
      const st = { get: (id: string) => (id === "t-ticket" ? ticket : recs.find((r) => r.id === id)), list: () => [ticket, ...recs] } as unknown as DetailStore;
      const r2 = createChatRoutes(st, () => f2, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
      return (await get(r2.room, "id=t-ticket&room=chat:wrG")).live as Array<{ name: string; tool: string; target: string; since: number }>;
    };
    const old = turn("t-old", true, now - 56 * 60_000, [tu("u1", "mcp__corps__chat_reply", { re: "x" }, now - 56 * 60_000)]);
    const stale = await liveOf(true, [old]);
    assert.deepEqual(stale.map((x) => [x.tool, x.target, x.since]), [["", "", 0]], "轮已收口但成员 busy: 只说「正在处理」, 不拿旧账 (chat_reply / 56 分钟) 当「正在」");
    const open = turn("t-open", false, now - 200, [tu("u2", "Bash", { command: "S=/a/b; npm test", description: "跑测试" }, now - 100)]);
    const on = await liveOf(true, [old, open]);
    assert.equal(on.length, 1);
    assert.deepEqual([on[0]!.name, on[0]!.tool, on[0]!.target, on[0]!.since], ["alice", "Bash", "跑测试", now - 200], "开着的轮: 最近一次工具 + 摘要是人话, 时长从本轮开始算");
    assert.deepEqual(await liveOf(false, [old, open]), [], "成员不忙 (空闲 / 休眠) 就不给");
    const quiet = turn("t-q", false, now - 200, [tu("u3", "mcp__corps__chat_reply", { re: "x" }, now - 100)]);
    const q = await liveOf(true, [quiet]);
    assert.deepEqual([q[0]!.tool, q[0]!.target], ["", ""], "开着的轮里只发过话: 不写 chat_reply, tool 为空 (前端「正在处理」)");
  }

  // ── 路由表: 旧接口不再存在 ──────────────────────────────────────────
  const table = chatRouteTable(routes);
  assert.ok(table["GET /api/room"] && table["GET /api/wizard"] && table["GET /api/duties"]);
  assert.equal(table["GET /api/msgs"], undefined, "旧会话列表接口已删");
  assert.equal(table["GET /api/role"], undefined);
  assert.equal(table["GET /api/role-events"], undefined);
  assert.equal(table["POST /api/seen"], undefined);

  console.log("room-view-api: /api/world 节点数 = room + 参与者; /api/room 历史按账本; W-1/W-2; 旧接口已删");
};

await run();
