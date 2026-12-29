// 成员右栏的 duty 依赖图: 节点 = 一条 duty, 边 = `for` (血缘) / `after` (前置), 方向一律「等的人 → 被等的」。
// 纯函数: 吃全体 room 状态 (路由边界已按 view-scope 裁过, 本层不放宽), 吐可直接上线的小图; 排版 / 筛选归前端。
//   种子  = 此成员欠的 (处理人) / 派出的 (提问方), 开着的全收, 已关的只收近 CLOSED_WINDOW_MS 内最近 CLOSED_MAX 条
//   上下文 = 从种子沿 for / after 两个方向补齐 (别人的父账 / 子账 / 前置), 已关且过了窗口的不补
// 自派步骤 (处理人 = 提问方 = 此成员) 是种子, 靠 `for` 自然挂在根账下, 不再折叠成 ↓ 行。
import { dutyBall, type DutyBall, type LateOf } from "./room-view.js";
import { holderOf, sameWho, type Duty, type RenderNames, type ReplyStatus, type RoomState, type Who } from "./room.js";
import { titleOfRow } from "./row-derived.js";

export type GraphRole = "owes" | "owed" | "ctx";
export interface GraphNode {
  id: string; msg: string; room: string; roomLabel: string; title: string; kind: string; at: number;
  open: boolean; status?: ReplyStatus; closedAt?: number; ball?: DutyBall; late?: true;
  /** 开着、且 after 里至少一条前置还没交代: 排队中, 还没轮到。 */
  blocked?: true;
  role: GraphRole; holder: string; asker: string; holderWho?: { kind: string; id: string };
}
export interface GraphEdge { from: string; to: string; type: "for" | "after" }
export interface DutyGraph { nodes: GraphNode[]; edges: GraphEdge[]; total: number; truncated?: true }

export const CLOSED_WINDOW_MS = 7 * 24 * 3600_000;
export const CLOSED_MAX = 30;
export const GRAPH_MAX = 80;

type Entry = { s: RoomState; d: Duty; holder: Who | undefined };

export const dutyGraphOf = (states: readonly RoomState[], uid: string, n: RenderNames, now: number, late?: (s: RoomState) => LateOf): DutyGraph => {
  const me: Who = { kind: "wizard", id: uid };
  const all: Entry[] = states.flatMap((s) => [...s.duties.values()].filter((d) => d.kind !== "join-req").map((d) => ({ s, d, holder: holderOf(s, d) })));
  const byKey = new Map(all.map((x) => [x.d.key, x] as const));
  const byMsg = (msg: string): Entry[] => all.filter((x) => x.d.msg === msg);
  // 边: 全体账上一次算好 (for: 父等子; after: 自己等前置)。
  const edgesAll: GraphEdge[] = all.flatMap((x) => [
    ...(x.d.for ? byMsg(x.d.for).map((p) => ({ from: p.d.key, to: x.d.key, type: "for" as const })) : []),
    ...(x.d.after ?? []).flatMap((id) => byMsg(id).map((p) => ({ from: x.d.key, to: p.d.key, type: "after" as const }))),
  ]);
  const adj = edgesAll.reduce((m, e) => m.set(e.from, [...(m.get(e.from) ?? []), e.to]).set(e.to, [...(m.get(e.to) ?? []), e.from]), new Map<string, string[]>());
  const recent = (x: Entry): boolean => !x.d.closed || x.d.closed.at >= now - CLOSED_WINDOW_MS;
  const mine = (x: Entry): boolean => (!!x.holder && sameWho(x.holder, me)) || sameWho(x.d.asker, me);
  const byAgeDesc = (a: Entry, b: Entry): number => b.d.at - a.d.at;
  const open = all.filter((x) => !x.d.closed && mine(x)).sort((a, b) => a.d.at - b.d.at);
  const shut = all.filter((x) => x.d.closed && recent(x) && mine(x)).sort((a, b) => (b.d.closed!.at - a.d.closed!.at) || byAgeDesc(a, b)).slice(0, CLOSED_MAX);
  // 种子起 BFS 补上下文: 先种子后外圈, 超过 GRAPH_MAX 外圈先被砍。
  const seeds = [...open, ...shut].map((x) => x.d.key);
  const seen = new Set(seeds);
  const order = [...seeds];
  for (let i = 0; i < order.length; i++) {
    for (const k of adj.get(order[i]!) ?? []) {
      const x = byKey.get(k);
      if (!x || seen.has(k) || !recent(x)) continue;
      seen.add(k); order.push(k);
    }
  }
  const keep = order.slice(0, GRAPH_MAX);
  const inSet = new Set(keep);
  const waitsOnOpen = (x: Entry): boolean => (x.d.after ?? []).some((id) => byMsg(id).some((p) => !p.d.closed));
  const node = (x: Entry): GraphNode => {
    const row = x.s.byId.get(x.d.msg);
    const ball = dutyBall(x.d, x.holder, (w) => n.nameOf(w));
    const isLate = !x.d.closed && late?.(x.s)(x.d);
    const holderMe = !!x.holder && sameWho(x.holder, me);
    return {
      id: x.d.key, msg: x.d.msg, room: x.s.id, roomLabel: n.roomLabel(x.s.id), kind: x.d.kind, at: x.d.at,
      title: (row ? titleOfRow(row) : "") || "(无正文)",
      open: !x.d.closed, ...(x.d.closed ? { status: x.d.closed.status, closedAt: x.d.closed.at } : {}),
      ...(ball ? { ball } : {}), ...(isLate ? { late: true as const } : {}), ...(!x.d.closed && waitsOnOpen(x) ? { blocked: true as const } : {}),
      role: holderMe ? "owes" : sameWho(x.d.asker, me) ? "owed" : "ctx",
      holder: x.holder ? n.nameOf(x.holder) : "", asker: n.nameOf(x.d.asker),
      ...(x.holder ? { holderWho: { kind: x.holder.kind, id: x.holder.id } } : {}),
    };
  };
  const nodes = keep.map((k) => node(byKey.get(k)!)).sort((a, b) => a.at - b.at);
  const edges = edgesAll.filter((e) => inSet.has(e.from) && inSet.has(e.to));
  return { nodes, edges, total: order.length, ...(order.length > keep.length ? { truncated: true as const } : {}) };
};
