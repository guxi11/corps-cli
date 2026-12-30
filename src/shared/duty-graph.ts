// 成员右栏的 duty 依赖图: 多层, 以当前成员为焦点层; 数据只出「森林 + 横向前置」, 分层 / 排版归前端。
//   纵向 = `for` 血缘 (单值 → 一棵棵树): 节点的 `parent` = 它是为哪条 duty 派出去的; 层边界 = 换了处理人 (前端按 holder 切带, 不是 for 深度)。
//   横向 = `after` (x 要等前置 y): 只画箭头, 不产生新层。
//   最上层画根 duty 的提问者 (前端用 asker, 不硬造 user 节点); `for` 指向看不见的 duty (view-scope 已裁掉) = 一枚无正文的 ghost「不可见的上层」, 链不断、内容不漏。
//   种子 = 此成员持有的 + 此成员提问的 duty (开着的全收, 已关的只收近 CLOSED_WINDOW_MS 内最近 CLOSED_MAX 条); 向上 / 向下各最多 MAX_LAYERS 层 (换处理人算一层)。
// 纯函数: 吃全体 room 状态 (路由边界已按 view-scope 裁过, 本层不放宽)。节点按 duty key (= 消息 id + 处理人) 去重 —— 多收件人的 chat_ask 是每人一条。
import { dutyBall, type DutyBall, type LateOf } from "./room-view.js";
import { holderOf, sameWho, type Duty, type RenderNames, type ReplyStatus, type RoomState, type Who } from "./room.js";
import { titleOfRow } from "./row-derived.js";

export interface GraphWho { kind: string; id: string }
export interface GraphNode {
  id: string; msg: string; room: string; roomLabel: string; title: string; kind: string; at: number;
  open: boolean; status?: ReplyStatus; closedAt?: number; /** 关账那一行 (交代) 的消息 id: 卡上「交代」钮跳它。 */ closeMsg?: string; ball?: DutyBall; late?: true;
  /** 开着、且 after 里至少一条前置还没交代: 排队中, 还没轮到。 */
  blocked?: true;
  holder: string; holderWho?: GraphWho; asker: string; askerWho: GraphWho;
  /** `for` 父节点 id (duty key 或 ghost id); 没有 = 一棵树的根 (根的提问者就是最上层)。 */
  parent?: string;
  /** 处理人是当前成员: 焦点层的带。 */
  focus?: true;
  /** 与当前成员无关 (既不是它持有、也不是它问的): 上 / 下层别人的账, 前端画淡。 */
  ctx?: true;
  /** 祖先在 view-scope 外: 只有占位, 没有正文。 */
  ghost?: true;
}
/** 横向前置: `from` 要等 `to` 做完。 */
export interface GraphEdge { from: string; to: string }
export interface DutyGraph { nodes: GraphNode[]; after: GraphEdge[]; total: number; truncated?: true }

export const CLOSED_WINDOW_MS = 7 * 24 * 3600_000;
export const CLOSED_MAX = 30;
export const GRAPH_MAX = 80;
export const MAX_LAYERS = 5;
export const GHOST_TITLE = "不可见的上层";

type Entry = { s: RoomState; d: Duty; holder: Who | undefined };
const GHOST = "ghost:";

/** scopeRooms 给了 = room 视角 (右栏 room 模式): 种子是这些 room 里的全部 duty (与 uid 无关), 室内 = focus, 沿 for 补进来的室外上下文 = ctx; 不给 = 成员视角 (uid)。 */
export const dutyGraphOf = (states: readonly RoomState[], uid: string, n: RenderNames, now: number, late?: (s: RoomState) => LateOf, scopeRooms?: readonly string[]): DutyGraph => {
  const me: Who = { kind: "wizard", id: uid };
  const inScope = new Set(scopeRooms ?? []);
  const all: Entry[] = states.flatMap((s) => [...s.duties.values()].filter((d) => d.kind !== "join-req").map((d) => ({ s, d, holder: holderOf(s, d) })));
  const byKey = new Map(all.map((x) => [x.d.key, x] as const));
  const byMsg = all.reduce((m, x) => m.set(x.d.msg, [...(m.get(x.d.msg) ?? []), x]), new Map<string, Entry[]>());
  // for 父: 优先「派它的人持有的那条」(多收件人时精确到人); 目标是一条普通消息 (不是 duty) = 树根; 哪儿都找不到 = 看不见的上层。
  // need (成员向人反问开的账) 不带 for: 它是对哪条 duty 的进度 / 反问, 就挂在那条 (reply 行的 re[0]) 下 —— 只改画图, 不改 done 的子件语义。
  const forOf = (x: Entry): string | undefined => x.d.for ?? (x.d.kind === "need" ? x.s.byId.get(x.d.msg)?.re?.[0] : undefined);
  const parentOf = (x: Entry): Entry | "ghost" | undefined => {
    const f = forOf(x);
    if (!f) return undefined;
    const c = byMsg.get(f) ?? [];
    if (c.length) return c.find((p) => p.holder && sameWho(p.holder, x.d.asker)) ?? c[0];
    return states.some((s) => s.byId.has(f)) ? undefined : "ghost";
  };
  const parents = new Map(all.map((x) => [x.d.key, parentOf(x)] as const));
  const kids = all.reduce((m, x) => { const p = parents.get(x.d.key); return p && p !== "ghost" ? m.set(p.d.key, [...(m.get(p.d.key) ?? []), x]) : m; }, new Map<string, Entry[]>());
  const recent = (x: Entry): boolean => !x.d.closed || x.d.closed.at >= now - CLOSED_WINDOW_MS;
  const mine = (x: Entry): boolean => scopeRooms ? inScope.has(x.s.id) : (!!x.holder && sameWho(x.holder, me)) || sameWho(x.d.asker, me);
  const swap = (a: Entry, b: Entry): number => (sameWho(a.holder, b.holder) ? 0 : 1);
  const open = all.filter((x) => !x.d.closed && mine(x)).sort((a, b) => a.d.at - b.d.at);
  const shut = all.filter((x) => x.d.closed && recent(x) && mine(x)).sort((a, b) => b.d.closed!.at - a.d.closed!.at || b.d.at - a.d.at).slice(0, CLOSED_MAX);
  const seeds = [...open, ...shut];

  // 向上: 每个种子沿 for 父走, 换了处理人算一层, 至多 MAX_LAYERS 层; 路径上的已关祖先照收 (「未完成」筛选要靠它们保持连通)。
  const ups = seeds.flatMap((s) => {
    const walk = (x: Entry, layers: number, steps: number): Entry[] => {
      const p = parents.get(x.d.key);
      if (!p || p === "ghost" || steps > GRAPH_MAX) return [];   // steps: 账本里手写出环 (for 互指) 也不会走不完
      const l = layers + swap(x, p);
      return l > MAX_LAYERS ? [] : [p, ...walk(p, l, steps + 1)];
    };
    return walk(s, 0, 0);
  });
  // 向下: 子账 (开着的, 或近窗口内关的), 同样换处理人计层。
  const downs: Entry[] = [];
  const seenDown = new Set<string>();
  const queue: Array<[Entry, number]> = seeds.map((s) => [s, 0]);
  for (let i = 0; i < queue.length; i++) {
    const [x, layers] = queue[i]!;
    for (const c of kids.get(x.d.key) ?? []) {
      const l = layers + swap(x, c);
      if (l > MAX_LAYERS || seenDown.has(c.d.key) || !recent(c)) continue;
      seenDown.add(c.d.key); downs.push(c); queue.push([c, l]);
    }
  }
  const order = [...new Set([...seeds, ...ups, ...downs].map((x) => x.d.key))];
  const keep = new Set(order.slice(0, GRAPH_MAX));
  const waitsOnOpen = (x: Entry): boolean => (x.d.after ?? []).some((id) => (byMsg.get(id) ?? []).some((p) => !p.d.closed));
  const whoOf = (w: Who): GraphWho => ({ kind: w.kind, id: w.id });

  const ghostIds = new Set<string>();
  const node = (x: Entry): GraphNode => {
    const row = x.s.byId.get(x.d.msg);
    const ball = dutyBall(x.d, x.holder, (w) => n.nameOf(w));
    const p = parents.get(x.d.key);
    const parent = p === "ghost" ? GHOST + forOf(x) : p && keep.has(p.d.key) ? p.d.key : undefined;
    if (p === "ghost") ghostIds.add(GHOST + forOf(x));
    const focus = scopeRooms ? inScope.has(x.s.id) : !!x.holder && sameWho(x.holder, me);
    return {
      id: x.d.key, msg: x.d.msg, room: x.s.id, roomLabel: n.roomLabel(x.s.id), kind: x.d.kind, at: x.d.at,
      title: (row ? titleOfRow(row) : "") || "(无正文)",
      open: !x.d.closed, ...(x.d.closed ? { status: x.d.closed.status, closedAt: x.d.closed.at, closeMsg: x.d.closed.by } : {}),
      ...(ball ? { ball } : {}), ...(!x.d.closed && late?.(x.s)(x.d) ? { late: true as const } : {}), ...(!x.d.closed && waitsOnOpen(x) ? { blocked: true as const } : {}),
      holder: x.holder ? n.nameOf(x.holder) : "", ...(x.holder ? { holderWho: whoOf(x.holder) } : {}),
      asker: n.nameOf(x.d.asker), askerWho: whoOf(x.d.asker),
      ...(parent ? { parent } : {}),
      ...(focus ? { focus: true as const } : scopeRooms || !sameWho(x.d.asker, me) ? { ctx: true as const } : {}),
    };
  };
  // 排序只在这一处: 新的在上 (开账时间降序, 同刻按消息 seq 降序)。前端 dagHTML 按数组顺序分根 / 分兄弟, 不再另排, 所以「根」「同一父下的兄弟」「未完成 / 全部」两种筛选下都是这个顺序; 缩进 (parent) 与顺序无关。
  const real = order.filter((k) => keep.has(k)).map((k) => byKey.get(k)!).sort((a, b) => b.d.at - a.d.at || b.d.seq - a.d.seq).map(node);
  const ghosts: GraphNode[] = [...ghostIds].map((id) => ({
    id, msg: id.slice(GHOST.length), room: "", roomLabel: "", title: GHOST_TITLE, kind: "ask", at: 0, open: false,
    holder: "", asker: "", askerWho: { kind: "system", id: "" }, ghost: true as const, ctx: true as const,
  }));
  const after: GraphEdge[] = [...keep].flatMap((k) => {
    const x = byKey.get(k)!;
    return (x.d.after ?? []).flatMap((id) => (byMsg.get(id) ?? []).filter((p) => keep.has(p.d.key)).map((p) => ({ from: k, to: p.d.key })));
  });
  return { nodes: [...ghosts, ...real], after, total: order.length, ...(order.length > keep.size ? { truncated: true as const } : {}) };
};
