// 成员视图执行中一轮的实时过程 (登录人的可见范围下): 一轮刚开、还没写出任何账本行时 (第一条 chat_reply / chat_say 之前)
// 不再被 view-scope 过滤掉 —— `/api/steps?uid=` / 名片 doing / 时间轴的 live 过程块都能拿到开着的这一轮;
// 但写进不可见 room 的轮与已收口的无行轮照旧不给 (不拿旧账凑数, 不越范围)。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type Authn, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailRecord, DetailStore, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), C = W(uid(2)), H1 = H("U1"), H2 = H("U2");
const G = room("chat:wrG", [A, H1]);
const G2 = room("chat:wrH2", [C, H2, A]);
const secretAsk = say(G2, { author: H2, kind: "say", text: "范围外的话", origin: "inbound" });
const secret = say(G2, { author: A, kind: "reply", text: "范围外的回话", re: [secretAsk.id], origin: "tool" });
say(G, { author: H1, kind: "say", text: "谁来搭把手", origin: "inbound" });

const now = Date.now();
// updatedAt 逐版递增: viewMemo 的签名由记录时间戳算, 同一时刻换一份记录不算变化 (生产中每次 put 都会更新它)。
let upd = now;
const turn = (id: string, target: string, closed: boolean, items: TurnDetailRecord["items"] = []): TurnDetailRecord => ({
  kind: "turn", id, createdAt: now - 9000, updatedAt: ++upd, closed, target, sessionId: "s-" + id, userQuery: "q-" + id, items,
} as TurnDetailRecord);
const bashUse = { t: "tool_use" as const, toolUseId: "u-bash", toolName: "Bash", toolInput: { command: "git status" }, ts: now - 5000 };

// 写进范围外 room 的一行 → 那一轮整轮不可见 (即便还开着)
const hiddenRow = { t: "tool_result" as const, toolUseId: "u-hid", body: JSON.stringify({ ok: true, id: secret.id }), ts: now - 4000 };
let recs: DetailRecord[] = [
  { kind: "chat", id: "tk", createdAt: now - 9000, target: "chat:wrG#alice" } as DetailRecord,
  turn("t-open", "chat:wrG#alice", false, [bashUse]),
];
const store = { get: (id: string) => recs.find((r) => r.id === id), list: () => recs } as unknown as DetailStore;
const wizard = (target: string, name: string, u: string, busy: boolean) => ({
  target, name, uid: u, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude",
  busy, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "",
});
const NAMES: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张一" : w.id === A.id ? "alice" : "bob"), roomLabel: (r) => r };
const facts: WorldFacts = {
  wizards: [wizard("chat:wrG#alice", "alice", A.id, true), wizard("chat:wrH2#bob", "bob", C.id, true)],
  rooms: buildRoomFacts([G, G2], NAMES), plans: [], schedules: [],
  chatNames: { "chat:wrG": "群G", "chat:wrH2": "群H2" },
  names: { [A.id]: "alice", [C.id]: "bob", U1: "张一", U2: "李二" },
  humanNames: { "human:U1": "张一", "human:U2": "李二" },
};
const ROOMS = [G, G2];
const rooms = { ids: () => ROOMS.map((r) => r.id), get: (id: string) => ROOMS.find((r) => r.id === id) };
// H1 (U1) 只在群 G 里: 有范围的登录人 (不是 all)。
const authn: Authn = (req) => {
  const c = /sess=(\w+)/.exec(String(req.headers.cookie ?? ""))?.[1];
  return c === "h1" ? { who: { kind: "human", id: "U1" } } : undefined;
};
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn });
const get = (handler: SimpleHandler, query: string): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
  const res = {
    statusCode: 200, setHeader() {}, removeHeader() {},
    end(b: string | Buffer) { try { resolve({ status: this.statusCode, body: JSON.parse(String(b)) }); } catch (e) { reject(e); } },
  } as unknown as ServerResponse;
  handler({ headers: { cookie: "sess=h1" } } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  // 执行中、还没写出账本行的一轮: 按 uid 取得到实时步骤
  const s = await get(routes.steps, "id=tk&uid=" + A.id);
  assert.equal(s.status, 200, "执行中轮按 uid 拿得到: " + JSON.stringify(s.body));
  assert.equal(s.body.ok, true);
  assert.equal(s.body.turn, "t-open");
  assert.equal(s.body.live, true);
  assert.equal(s.body.steps.length, 1);
  assert.equal(s.body.steps[0].name, "Bash");
  assert.equal(s.body.steps[0].state, "run");
  // 名片 doing 带这一轮 + turn id (成员视图「正在」指示的数据源)
  const w = await get(routes.wizard, "id=tk&role=alice&card=1");
  assert.equal(w.body.doing?.turn, "t-open", "名片 doing 带执行中的轮: " + JSON.stringify(w.body.doing));
  assert.equal(w.body.doing?.tool, "Bash");
  // 按轮 id 也读得到 (过程块轮询 /api/steps?turn=)
  const st = await get(routes.steps, "id=tk&turn=t-open");
  assert.equal(st.body.ok, true);
  assert.equal(st.body.live, true);
  // 时间轴里有这一轮的 proc 行 (成员视图的 live 过程块)
  const ws = await get(routes.wizard, "id=tk&role=alice");
  assert.ok(ws.body.stream.some((x: { proc?: boolean; turn?: string; staleAt?: number }) => x.proc && x.turn === "t-open" && (x.staleAt ?? 0) > 0),
    "时间轴 live 过程块: " + JSON.stringify(ws.body.stream.filter((x: any) => x.proc)));

  // 收口后且没写过任何可见账本行: 不再给 (不拿旧账凑数)
  recs = [recs[0]!, turn("t-open", "chat:wrG#alice", true, [bashUse])];
  const w2 = await get(routes.wizard, "id=tk&role=alice&card=1");
  assert.equal(w2.body.doing, undefined, "收口的无行轮不再作为「正在」");
  const s2 = await get(routes.steps, "id=tk&uid=" + A.id);
  assert.equal(s2.body.ok, false);
  assert.equal(s2.body.why, "noturn");

  // 开着的轮写进了范围外的 room: 照旧整轮不给 (可见范围不越界)
  recs = [recs[0]!, { ...turn("t-open", "chat:wrG#alice", false, [bashUse, hiddenRow]) }];
  const s3 = await get(routes.steps, "id=tk&uid=" + A.id);
  assert.equal(s3.body.ok, false, "写进范围外 room 的轮不给: " + JSON.stringify(s3.body));
  const st3 = await get(routes.steps, "id=tk&turn=t-open");
  assert.equal(st3.status, 404, "按轮 id 也读不到范围外轮");
  // 范围外 wizard 的轮更不给
  recs = [recs[0]!, turn("t-bob", "chat:wrH2#bob", false, [bashUse])];
  assert.equal((await get(routes.steps, "id=tk&turn=t-bob")).status, 404, "范围外成员的轮不给");
  console.log("live-turn-scope: OK");
};
run().catch((e) => { console.error(e); process.exit(1); });
