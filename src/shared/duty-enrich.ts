// 把「做」这一段补到账上 —— 账本只记 说了什么 / 谁欠谁, 「怎么做的」在 turn 记录里。
// 这一层是两边的接缝: 纯函数 + 注入的读口 (按消息找 turn / 取 turn 摘要), 不碰存储, 路由只管把读口接上。
//   decorateMsgs  房 / wizard 页的消息: 派活行挂「开着 / 已交代」, 回复行挂「交代了哪件事」, 有 turn 的挂过程摘要
//   enrichBoard   看板的卡片: 已关的挂关账那一轮的摘要, 在跑的挂「正在: …」
// 抓不到 turn (老记录 / 没有 turn 的后端) = 不挂, 前端退回现状。
import type { BoardCard, DutyBoard } from "./duty-board.js";
import type { DutyTree, TreeNode } from "./duty-tree.js";
import { dutyMarksOf, toRoomMsg, type CloseMark, type DutyMark, type LateOf, type RoomMsg } from "./room-view.js";
import { buildClosedDone, buildDependencyLeaf, buildDescendantActivity, buildOpenChildDuties, overdueStateOf, type OverdueThresholds } from "./room-overdue.js";
import { holderOf, rowText, type Duty, type MsgKind, type MsgRow, type RenderNames, type RoomState } from "./room.js";
import { excerptOf, FORWARD_EXCERPT_MAX } from "./forward.js";
import type { LiveLine } from "./turn-digest.js";

export interface TurnReader {
  /** 一条账本消息是哪一轮写的 (见 chat-http turnLinker); 认不出 = undefined。 */
  turnOf: (m: RoomMsg) => string | undefined;
  /** 一轮的摘要行; 空串 = 没有可说的。 */
  digestOf: (turnId: string) => string;
  /** 某 wizard (uid) 此刻最近一轮的「正在做」; 没有 = undefined。 */
  liveOf: (uid: string) => { line: LiveLine; dg: string; /** 这一轮开始的时刻 (「已 42s」) */ since: number; /** 这一轮的 turn id (前端点「正在」开过程面板用; 只读, 页面不显示) */ turn?: string } | undefined;
}

/** 「逾期」只认服务端: 与 daemon 催办 / 看板「超时」列同一个谓词 (`overdueStateOf`: 看无动静时长, 子件血缘上的活动算数,
 *  球在人手里 / 子件还开着不算) —— 前端不再按「开账满多久」自己猜。再加一条: 处理人此刻在跑一轮 (busy 且没停在审批卡上)
 *  就不算逾期, 与催办扫描「忙的这一轮不催」同义。索引 (血缘 / 子件 / 前置) 对传进来的全体 room 建一次。 */
export interface LateEnv { now: number; thresholds: OverdueThresholds; known?: (uid: string) => boolean; working?: (uid: string) => boolean; sessionActivity?: (uid: string) => number }
export const lateOracle = (states: readonly RoomState[], env: LateEnv): ((s: RoomState) => LateOf) => {
  const descendant = buildDescendantActivity(states);
  const openChild = buildOpenChildDuties(states, env.known);
  const closedDone = buildClosedDone(states);
  const depLeaf = buildDependencyLeaf(states, env.known, closedDone);
  return (s) => (d: Duty) => {
    if (d.closed || d.kind === "join-req") return false;
    const h = holderOf(s, d);
    if (h?.kind === "wizard" && env.working?.(h.id)) return false;
    return overdueStateOf(s, d, env.now, env.thresholds, env.known, descendant, openChild, closedDone, env.sessionActivity, depLeaf).overdue;
  };
};

/** 一行被转发 / 派到别的 room 之后落在哪: 子行 (ask / task) 的 `for` = 这一行的 id, 且住在另一个 room (dm / adhoc / 另一个群)。
 *  纯读: `for` 血缘本来就在账本里 (催办与看板树都在用), 不改写入格式。前端据 (id, room) 走现成的跳行逻辑。 */
export interface FwdMark { id: string; room: string; roomLabel: string; kind: MsgKind; toNames: string[]; at: number }
/** 这一行引用转发的那几条 (账本 `forward`): 原作者 + 截取, 前端画成行内引用块, 点了跳回原行。认不出的 (账本被清) 不画。 */
export interface QuoteMark { id: string; room: string; authorName: string; text: string; cut: boolean }
export interface MsgExtras { duties?: DutyMark[]; closed?: CloseMark[]; dg?: string; fwd?: FwdMark[]; quoted?: QuoteMark[] }

/** 引用块截取上限 (字): 与 IM 侧同一口径。 */
const QUOTE_MAX = FORWARD_EXCERPT_MAX;
const quoteMarksOf = (ids: readonly string[] | undefined, rowOf: (id: string) => MsgRow | undefined, n: RenderNames): QuoteMark[] =>
  (ids ?? []).flatMap((id) => {
    const r = rowOf(id);
    if (!r) return [];
    const ex = excerptOf(rowText(r), QUOTE_MAX);
    return [{ id: r.id, room: r.room, authorName: n.nameOf(r.author), text: ex.text, cut: ex.cut }];
  });

/** 全体账本 → 父行 id → 它派出去的子行。建一次, 之后按行查。 */
export const fwdIndex = (states: readonly RoomState[], n: RenderNames): Map<string, FwdMark[]> =>
  states.flatMap((s) => s.msgs.filter((r) => r.for && (r.kind === "ask" || r.kind === "task")))
    .sort((a, b) => a.at - b.at)
    .reduce((acc, r) => acc.set(r.for!, [...(acc.get(r.for!) ?? []), {
      id: r.id, room: r.room, roomLabel: n.roomLabel(r.room), kind: r.kind, toNames: (r.to ?? []).map((w) => n.nameOf(w)), at: r.at,
    }]), new Map<string, FwdMark[]>());

/** 按 room 懒算标 (一个 wizard 页的消息横跨很多 room, 不为没出现的 room 付账)。 */
export const msgDecorator = (states: readonly RoomState[], n: RenderNames, late?: (s: RoomState) => LateOf, world?: readonly RoomState[]) => {
  const byRoom = new Map(states.map((s) => [s.id, s] as const));
  // 转发去向要看全体账本 (子行在别的 room): 没给 world 就不挂 (svr 没有账本读口时前端照旧)。
  const fwd = world ? fwdIndex(world, n) : undefined;
  const rowAnywhere = (id: string): MsgRow | undefined => { for (const s of world ?? states) { const r = s.byId.get(id); if (r) return r; } return undefined; };
  const memo = new Map<string, ReturnType<typeof dutyMarksOf>>();
  const marks = (room: string): ReturnType<typeof dutyMarksOf> => {
    const hit = memo.get(room);
    if (hit) return hit;
    const s = byRoom.get(room);
    const m = s ? dutyMarksOf(s, n, late?.(s)) : { asks: new Map<string, DutyMark[]>(), closes: new Map<string, CloseMark[]>() };
    memo.set(room, m);
    return m;
  };
  return (digestOf: (turn: string) => string) => <M extends RoomMsg & { turn?: string }>(m: M): M & MsgExtras => {
    const mk = marks(m.room);
    const a = mk.asks.get(m.id), c = mk.closes.get(m.id);
    const dg = m.turn ? digestOf(m.turn) : "";
    const f = (fwd?.get(m.id) ?? []).filter((x) => x.room !== m.room);
    const q = quoteMarksOf(m.forward, rowAnywhere, n);
    return { ...m, ...(a ? { duties: a } : {}), ...(c ? { closed: c } : {}), ...(dg ? { dg } : {}), ...(f.length ? { fwd: f } : {}), ...(q.length ? { quoted: q } : {}) };
  };
};

const nodesOf = (t: DutyTree | undefined): BoardCard[] => {
  const walk = (x: TreeNode): BoardCard[] => [x.card, ...x.children.flatMap(walk)];
  return (t?.roots ?? []).flatMap(walk);
};

/** 回包里的全部卡片: 树按层序在前 (先根、再各层子节点), 列在后; 去重。
 *  层序 = 前端列表从上往下的可见顺序的近似: 只补前 N 张时优先盖住顶层行。 */
export const boardCardsOf = (board: DutyBoard): BoardCard[] => {
  const out: BoardCard[] = [], seen = new Set<BoardCard>();
  const add = (c: BoardCard): void => { if (!seen.has(c)) { seen.add(c); out.push(c); } };
  const roots = (board.tree?.roots ?? []).map((r) => r.card);
  roots.forEach(add);
  let level = (board.tree?.roots ?? []).slice();
  while (level.length) {
    const next: TreeNode[] = [];
    for (const n of level) { for (const k of n.children) { add(k.card); next.push(k); } }
    level = next;
  }
  for (const c of board.columns.overdue.cards) add(c);
  for (const c of board.columns.open.cards) add(c);
  for (const c of board.columns.done.cards) add(c);
  for (const c of board.columns.dropped.cards) add(c);
  for (const c of board.columns.stale.cards) add(c);
  return out;
};

/** 给一组卡补「做」(就地)。 */
export const enrichCards = (cards: readonly BoardCard[], states: readonly RoomState[], n: RenderNames, rd: TurnReader): void => {
  const byRoom = new Map(states.map((s) => [s.id, s] as const));
  const rowOf = (c: BoardCard): MsgRow | undefined => (c.closeMsg ? byRoom.get(c.room)?.byId.get(c.closeMsg) : undefined);
  for (const c of cards) {
    const row = rowOf(c);
    const turn = row ? rd.turnOf(toRoomMsg(row, n)) : undefined;
    const dg = turn ? rd.digestOf(turn) : "";
    if (dg) c.dg = dg;
    if (c.blocker === "running" && c.holder?.kind === "wizard") {
      const live = rd.liveOf(c.holder.id);
      if (live) { c.live = live.line; if (live.dg) c.dg = live.dg; }
    }
  }
};

export interface EnrichOpt {
  /** 只补前 N 张卡 (层序, 见 boardCardsOf); 缺省 = 全部。 */
  limit?: number;
  /** 只补这些卡 key (按需详情); 给了就忽略 limit。 */
  keys?: ReadonlySet<string>;
}

/** 看板卡片补「做」。卡片对象在列与树里是同一份, 就地补 (调用方是路由边界, 刚建完的回包)。
 *  opt 给了 limit / keys 时只补选中的卡 —— 列表首屏只补前 30 张, 其余点开再按需补。 */
export const enrichBoard = (board: DutyBoard, states: readonly RoomState[], n: RenderNames, rd: TurnReader, opt: EnrichOpt = {}): DutyBoard => {
  let cards = boardCardsOf(board);
  if (opt.keys) cards = cards.filter((c) => opt.keys!.has(c.key));
  else if (opt.limit !== undefined) {
    // 在跑的卡 (blocker=running) 不受 limit 限: 「正在: …」是它的当前执行态, 不能排在第 31 张就要点开才见 (liveOf 只是内存读, 很便宜)。
    const head = Math.max(0, opt.limit);
    cards = cards.filter((c, i) => i < head || c.blocker === "running");
  }
  enrichCards(cards, states, n, rd);
  return board;
};
