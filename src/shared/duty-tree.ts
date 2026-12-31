// 进展树的纯函数 —— duty 卡片 → 「一件事」的森林 + 每张卡「卡在谁」的分类 + 陈年判据 (docs/archive/evolve/progress-view.md 方案 A)。
//
// 不新增账本语义: 树边是 `Duty.for` (派生它的上一条 duty 的 msg id, 催办本来就在用), 状态是读时现算。
// `for` 不是每条 duty 都有 (只在 daemon 能无歧义补时才有): 没有 `for` / `for` 指向不在这批卡片里的 duty = 自成一根,
// 退化成平的看板而不是出错。陈年只是「读时折叠」的口径, 不会、也不该替人 canceled。
import type { BoardCard } from "./duty-board.js";
import type { Who } from "./room.js";
import { sameWho } from "./room.js";

/** 开着的账静默超过这么久 (或持有人已不在名册) 算陈年: 看板 / 树折叠, 泳道不再为它画「欠账闲着」。 */
export const STALE_MS = 24 * 3_600_000;

/** 持有人此刻的活体事实 (世界快照 `WorldFactWizard` 的子集)。 */
export interface HolderState {
  alive: boolean;
  busy: boolean;
  parked?: boolean;
  waiting?: readonly string[];
  /** 刚创建 / 启动中 (pane 还没拉起, 还没有过会话) —— 不是休眠。 */
  starting?: boolean;
}

/** 一张卡此刻卡在谁身上 (或已不卡): 人 / 审批卡 / 没人在跑 (休眠 · 闲着) / 同伴 / 在跑 / 启动中 / 陈年 / 已交代 / 已放弃。 */
export type Blocker = "human" | "approval" | "cold" | "idle" | "peer" | "running" | "starting" | "stale" | "done" | "dropped";

/** 汇总时取「最该被看到」的: 数字越小越靠前; 陈年只在没有别的开着的账时才显。 */
export const BLOCKER_RANK: Readonly<Record<Blocker, number>> = {
  human: 0, approval: 1, cold: 2, idle: 3, peer: 4, running: 5, starting: 6, stale: 7, done: 8, dropped: 9,
};
export const BLOCKERS: readonly Blocker[] = ["human", "approval", "cold", "idle", "peer", "running", "starting", "stale", "done", "dropped"];

type StaleFacts = Pick<BoardCard, "closedAt" | "idleMs">;

/** 陈年: 还开着, 且 (静默超过 staleMs, 或持有人是 wizard 却已不在名册)。已关的永远不陈年。 */
export const isStale = (c: StaleFacts, holderGone: boolean, staleMs: number = STALE_MS): boolean =>
  c.closedAt === undefined && (holderGone || (c.idleMs ?? 0) >= staleMs);

export interface BlockerFacts extends StaleFacts {
  closeStatus?: string;
  holder?: Who;
  asker: Who;
  /** holder 最近一条非终态 status (need / progress / error)。 */
  lastStatus?: string;
}

/** 这张卡此刻卡在谁身上。openChild = 它名下还挂着一条可催的未关子 duty (在等下游)。 */
export const blockerOf = (
  c: BlockerFacts, h: HolderState | undefined, o: { openChild?: boolean; holderGone?: boolean; staleMs?: number } = {},
): Blocker => {
  if (c.closedAt !== undefined) return c.closeStatus === "done" ? "done" : "dropped";
  if (o.staleMs !== undefined && isStale(c, !!o.holderGone, o.staleMs)) return "stale";
  if (c.holder?.kind === "human") return "human";
  if (h?.parked || h?.waiting?.length) return "approval";
  if (h?.busy) return "running";
  if (c.lastStatus === "need") return c.asker.kind === "human" ? "human" : "peer";   // 它反问了, 球在提问者手里
  if (o.openChild) return "peer";
  // 启动中 / 此刻没有它的活体事实 (刚 spawn, 快照还没跟上): 不能当「休眠」—— 休眠是 pane 不在且有会话可续。
  if (!h || h.starting) return "starting";
  return h.alive ? "idle" : "cold";
};

export interface TreeNode {
  card: BoardCard;
  children: TreeNode[];
  /** 子树汇总: 取最该被看到的那个 blocker (含自己)。 */
  summary: Blocker;
  /** 后代 (不含自己) 总数 / 已关 (done + dropped) 数。 */
  descendants: number;
  closed: number;
}

export interface DutyTree {
  roots: TreeNode[];
  /** 满足过滤的树的总数 (roots 可能被 limit 截断)。 */
  total: number;
  /** 满足过滤的树里的全部卡片按 blocker 计数 (顶部 chip; 与屏上的范围一致, 不受 limit 截断)。 */
  counts: Record<Blocker, number>;
}

const MAX_DEPTH = 8;

const isClosed = (b: Blocker): boolean => b === "done" || b === "dropped";

const worse = (a: Blocker, b: Blocker): Blocker => (BLOCKER_RANK[b] < BLOCKER_RANK[a] ? b : a);

const nodeOf = (card: BoardCard, children: TreeNode[]): TreeNode => ({
  card, children,
  summary: children.reduce<Blocker>((acc, c) => worse(acc, c.summary), card.blocker),
  descendants: children.reduce((n, c) => n + 1 + c.descendants, 0),
  closed: children.reduce((n, c) => n + (isClosed(c.card.blocker) ? 1 : 0) + c.closed, 0),
});

const nodes = (n: TreeNode): TreeNode[] => [n, ...n.children.flatMap(nodes)];

/** 把一批卡片按 `for` 串成森林。parent = msg 等于 child.for 的卡; 同一条消息派给多人 (多张卡同 msg) 时取持有人就是 child 的 asker 的那张。
 *  keep: 只留「子树里至少有一张它认的卡」的树 (「仅我相关」过滤: 整棵树都给, 不把我相关的那条从上下文里剪出来)。
 *  timeOf: 一张卡所属对话的「最新消息时刻」; 根按树里这个值的最大值从新到旧排 (不按 duty 开/关账时刻)。缺省退回 duty 自身的开/关账时刻。
 *  limit / offset: 根按上面的全序取 [offset, offset + limit) 一页 (分页; total 是全部根数, counts 数全部树, 不受分页影响)。 */
/** `rooms` 给了 = 不分页, 只回根卡落在这些对话里 (room 或 topRoom 命中) 的根, 至多 limit 棵 (仍按全序): 列表上已经露出来、但它的根排在已加载页之外的对话, 按 room 补它的树。 */
export const buildDutyTree = (cards: readonly BoardCard[], keep: (c: BoardCard) => boolean = () => true, limit = 60, timeOf?: (c: BoardCard) => number, offset = 0, rooms?: ReadonlySet<string>): DutyTree => {
  const byMsg = new Map<string, BoardCard[]>();
  cards.forEach((c) => byMsg.set(c.msg, [...(byMsg.get(c.msg) ?? []), c]));
  const parentOf = (c: BoardCard): BoardCard | undefined => {
    const ps = (c.for ? byMsg.get(c.for) ?? [] : []).filter((p) => p !== c);
    return ps.find((p) => p.holder && sameWho(p.holder, c.asker)) ?? ps[0];
  };
  const parents = new Map(cards.flatMap((c) => { const p = parentOf(c); return p ? [[c, p] as const] : []; }));
  const kids = cards.reduce((m, c) => { const p = parents.get(c); return p ? m.set(p, [...(m.get(p) ?? []), c]) : m; }, new Map<BoardCard, BoardCard[]>());
  const placed = new Set<BoardCard>();
  const build = (c: BoardCard, depth: number): TreeNode => {
    placed.add(c);
    const sub = depth >= MAX_DEPTH ? [] : (kids.get(c) ?? []).filter((k) => !placed.has(k)).sort((a, b) => a.openedAt - b.openedAt).map((k) => build(k, depth + 1));
    return nodeOf(c, sub);
  };
  const tops = cards.filter((c) => !parents.has(c)).map((c) => build(c, 0));
  // `for` 成环的孤岛没有根: 每个未落位的卡自成一根, 不丢账。
  const islands = cards.reduce<TreeNode[]>((acc, c) => (placed.has(c) ? acc : [...acc, build(c, 0)]), []);
  const forest = [...tops, ...islands].filter((r) => nodes(r).some((n) => keep(n.card)));
  const stamp = timeOf ?? ((c: BoardCard) => c.closedAt ?? c.openedAt);
  const newest = (n: TreeNode): number => Math.max(...nodes(n).map((x) => stamp(x.card)));
  // 按树里最新的消息时刻从新到旧; 同一时刻再按 blocker 优先 (人 > 审批 > … > 已交代), 再按开账新的在前、msg 定序 —— 全序稳定, 分页的相邻页不重不漏。
  const sorted = [...forest].sort((a, b) =>
    newest(b) - newest(a)
    || BLOCKER_RANK[a.summary] - BLOCKER_RANK[b.summary]
    || b.card.openedAt - a.card.openedAt
    || (a.card.key < b.card.key ? -1 : a.card.key > b.card.key ? 1 : 0));
  // 配额: 纯按时间优先 —— 直接取全序的 [offset, offset + limit), 不再按对话 (topRoom ?? room) 去重。
  // 旧版第一轮「一个对话一个根」在有 duty 的对话数 > limit 时会把名额占满, 同对话其余根 (及子树) 全被裁;
  // 现在最新的根/树优先入选, 同对话多根按各自树的最新时刻一起竞争 (子树随根整棵带出)。
  // 取舍: 极活跃的单个对话可能连续占多席 —— 它确实是当下最新发生的; 更早的根/对话靠 offset 分页翻到。
  const from = Math.max(0, Math.floor(offset) || 0);
  const size = Math.max(0, Math.floor(limit) || 0);
  const inRooms = (r: TreeNode): boolean => rooms!.has(r.card.room) || (!!r.card.topRoom && rooms!.has(r.card.topRoom));
  const roots = rooms ? sorted.filter(inRooms).slice(0, size) : sorted.slice(from, from + size);
  const shown = forest.flatMap(nodes);
  const counts = BLOCKERS.reduce((m, b) => ({ ...m, [b]: shown.filter((x) => x.card.blocker === b).length }), {} as Record<Blocker, number>);
  return { roots, total: sorted.length, counts };
};
