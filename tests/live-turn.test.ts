// 「正在」指示带出这一轮的 turn 标识 (前端点它开右栏过程面板): /api/room 的 live[] 与 /api/wizard 的 doing 都带 turn (只读字段);
// 轮已收口就不给 (不拿旧账凑数); 拿到的 turn 能用 /api/steps 读到进行中的步骤 (live:true, 没回包的调用 = run)。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type SimpleHandler } from "../src/shared/chat-http.js";
import type { DetailStore, DetailRecord, TurnDetailRecord } from "../src/shared/detail-store.js";
import type { WorldFacts } from "../src/shared/world.js";
import { buildRoomFacts } from "../src/shared/room-view.js";
import type { RenderNames } from "../src/shared/room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), H1 = H("U1");
const G = room("chat:wrG", [A, B, H1]);
say(G, { author: H1, kind: "say", text: "谁来搭把手", origin: "inbound" });
const now = Date.now();
const turn = (id: string, closed: boolean): TurnDetailRecord => ({ kind: "turn", id, createdAt: now - 9000, updatedAt: now, closed, target: "chat:wrG#guide", sessionId: "s-" + id, userQuery: "hi",
  items: [{ t: "tool_use", toolName: "Bash", toolInput: { command: "git merge --ff-only wt/x" }, toolUseId: "u1", ts: now - 5000 }] } as unknown as TurnDetailRecord);
let recs: DetailRecord[] = [turn("t-open", false)];
const store = { get: (id: string) => recs.find((r) => r.id === id), list: () => recs } as unknown as DetailStore;
const wizard = (target: string, name: string, u: string, busy: boolean) => ({ target, name, uid: u, description: "", chat: "群G", cwd: "/w", model: "m", cli: "claude", busy, alive: true, bornAt: now - 5000, lastActivity: now - 100, summary: "" });
const NAMES: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : w.id === A.id ? "alice" : "bob"), roomLabel: (r) => r };
const facts: WorldFacts = {
  wizards: [wizard("chat:wrG#guide", "alice", A.id, true), wizard("chat:wrG#worker", "bob", B.id, false)],
  rooms: buildRoomFacts([G], NAMES), plans: [], schedules: [], chatNames: { "chat:wrG": "群G" }, names: { [A.id]: "alice", [B.id]: "bob", U1: "张三" }, humanNames: {},
};
const rooms = { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined) };
const routes = createChatRoutes(store, () => facts, undefined, rooms, undefined, undefined, undefined, { authn: () => ({ who: { kind: "human", id: "t" }, all: true }) });
const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve, reject) => {
  const res = { setHeader() {}, end: (body: string) => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } } } as unknown as ServerResponse;
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  const r = await get(routes.room, "id=t-open&room=chat:wrG");
  const l = r.live.find((x: { who: string }) => x.who === A.id);
  assert.ok(l && l.turn === "t-open" && l.tool === "Bash", "live 带这一轮的 turn: " + JSON.stringify(r.live));
  assert.ok(!r.live.some((x: { who: string }) => x.who === B.id), "不忙的成员没有「正在」");
  const w = await get(routes.wizard, "id=t-open&role=alice&card=1");
  assert.equal(w.doing?.turn, "t-open", "成员名片的 doing 带 turn: " + JSON.stringify(w.doing));
  const st = await get(routes.steps, "id=t-open&turn=t-open");
  assert.ok(st.ok && st.live === true && st.steps.length === 1 && st.steps[0].state === "run" && typeof st.steps[0].ts === "number", "进行中的轮读得到步骤, 末步 run 且带起点 ts: " + JSON.stringify(st));
  // 轮收口: 不再有「正在」的 turn (不拿旧账凑数)
  recs = [turn("t-open", true), { ...turn("t-ticket", true) } as DetailRecord];
  const r2 = await get(routes.room, "id=t-ticket&room=chat:wrG");
  assert.ok(!(r2.live ?? []).some((x: { turn?: string }) => x.turn === "t-open"), "收口后的旧轮不再作为「正在」带出: " + JSON.stringify(r2.live));
  console.log("live-turn: OK");
};
run().catch((e) => { console.error(e); process.exit(1); });
