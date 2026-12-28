// 一个对话一个 item (纯函数, 读侧): 同一对 (人, 成员) 的 web 1:1 (`web:<人>|<uid>`) 并入它们已有的那个两人对话
// (me-room / 绑定单聊), 列表只出一个。账本不迁移不改写 —— web room 仍是独立账本, 只在读侧并:
//   · 列表 / 图: web room 从 rooms 里拿掉, 主 room 带 `merged: [web id]`, 取 last 较新者、openDuties 相加、ball 逐人相加 (任一边等人 = 等人);
//   · 打开主 room: /api/room 把两边账本的行按时间合并成一条线 (每行仍带自己的 room 与 id, 见 mergedHistory)。
// 规则对所有 (人, 成员) 对一视同仁, 不为 me 分身写特例: 「同一对」= 绑定的、恰好两位成员 (一个 wizard = web room 的 uid, 一个人 = web room 的人) 的非 web room。
import { sameHuman } from "./display-names.js";
import type { RoomFact } from "./room-view.js";
import { sameWho, type MsgRow, type RenderNames, type RoomState, type Who } from "./room.js";
import { isWebRoom, parseWebRoom } from "./web-room.js";
import { roomHistory, toRoomMsg, type RoomMsg } from "./room-view.js";

export interface PairFold { rooms: RoomFact[]; /** web room id → 它并入的主 room id */ into: Record<string, string> }

/** 这个主 room 候选是不是 (人, wizard) 的两人对话。 */
const isPairRoom = (r: RoomFact, human: string, uid: string): boolean =>
  !isWebRoom(r.id) && r.bound && r.members.length === 2
  && r.members.some((m) => m.who.kind === "wizard" && m.who.id === uid)
  && r.members.some((m) => m.who.kind === "human" && sameHuman(m.who.id, human));

const addBall = (a: Record<string, number> | undefined, b: Record<string, number> | undefined): Record<string, number> | undefined => {
  if (!a && !b) return undefined;
  return Object.entries(b ?? {}).reduce((acc, [k, n]) => ({ ...acc, [k]: (acc[k] ?? 0) + n }), { ...(a ?? {}) });
};

export const foldWebPairs = (rooms: readonly RoomFact[]): PairFold => {
  const into: Record<string, string> = {};
  const webs = rooms.flatMap((r) => { const p = parseWebRoom(r.id); return p ? [{ r, ...p }] : []; });
  for (const w of webs) {
    // 多个候选 (同一对有过好几个单聊) 取最近有动静的; 没有候选 = 这个 web room 就是这一对唯一的对话, 留着。
    const main = rooms.filter((r) => isPairRoom(r, w.human, w.wizardUid)).sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0))[0];
    if (main) into[w.r.id] = main.id;
  }
  if (!Object.keys(into).length) return { rooms: [...rooms], into };
  const byId = new Map(rooms.map((r) => [r.id, r] as const));
  const out = rooms.filter((r) => !into[r.id]).map((r): RoomFact => {
    const ws = Object.entries(into).filter(([, m]) => m === r.id).map(([id]) => byId.get(id)!);
    if (!ws.length) return r;
    const lasts = [r.last, ...ws.map((x) => x.last)];
    const newest = lasts.reduce((a, b) => (b && (!a || b.at > a.at) ? b : a), undefined as RoomFact["last"]);
    // seq 只用来数「点开之后新来了几条」(前端 seenSeq): 两本账各有各的 seq, 取较新那行的 seq 会在另一边来新行时倒退 ——
    // 改成两边 seq 之和: 任何一边多一行它就严格变大。
    const last = newest ? { ...newest, seq: lasts.reduce((n, x) => n + (x?.seq ?? 0), 0) } : undefined;
    const ball = ws.reduce((acc, x) => addBall(acc, x.ball), r.ball);
    return { ...r, merged: ws.map((x) => x.id), openDuties: r.openDuties + ws.reduce((n, x) => n + x.openDuties, 0), ...(last ? { last } : {}), ...(ball ? { ball } : {}) };
  });
  return { rooms: out, into };
};

const orderKey = (m: MsgRow): string => m.at + "|" + m.room + "|" + String(m.seq).padStart(9, "0");

/** 主 room 与并进来的 web room 的合并历史: 按 (at, room, seq) 排成一条线, 分页游标 = 那一页第一行的 orderKey
 *  (前端也可能回传一条消息 id —— 它自己把 D.earlier 截回 id 的路径 —— 按 id 找回它的 orderKey)。
 *  只有一个 state 时就是 roomHistory (游标仍是消息 id), 单 room 的行为不变。 */
export const mergedHistory = (
  states: readonly RoomState[], q: { before?: string; limit?: number; from?: Who }, n: RenderNames,
): { msgs: RoomMsg[]; total: number; earlier?: string } => {
  if (states.length === 1) return roomHistory(states[0]!, q, n);
  const limit = Math.max(0, Math.min(q.limit ?? 60, 500));
  const rows = states.flatMap((s) => s.msgs).filter((m) => !q.from || sameWho(m.author, q.from)).sort((a, b) => a.at - b.at || (a.room < b.room ? -1 : a.room > b.room ? 1 : 0) || a.seq - b.seq);
  // 游标认不出 (消息已不在) = 没有更早的了, 不是「从头来过」: 否则前端翻页会原地打转。
  const cut = q.before ? (q.before.includes("|") ? q.before : ((r) => (r ? orderKey(r) : "\u0000"))(rows.find((m) => m.id === q.before))) : undefined;
  const pool = cut === undefined ? rows : rows.filter((m) => orderKey(m) < cut);
  const page = limit === 0 ? pool : pool.slice(-limit);
  return { msgs: page.map((m) => toRoomMsg(m, n)), total: pool.length, ...(page.length && pool.length > page.length ? { earlier: orderKey(page[0]!) } : {}) };
};
