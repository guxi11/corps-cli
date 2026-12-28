// web 视图的可见范围 (纯函数, 无 IO): 登录人只看得到「自己所在的 duty 链」。
//
// 链 (chain) = 从一个人 / 成员出发, 顺着 `re` (回复 / 关账) 与 `for` (派活时记下的血缘) 往下数得到的行的闭包:
//   人对 a 说话 → a 的回复 duty; a 为此 chat_ask b → 那一行 `for` 着人的那句 → b 的 duty; b 的回复 `re` 着 a 的 ask …
// 种子 = 观看者自己写的行、点名观看者的行 (`to`)、观看者名下 / 观看者提的 duty 的开账行。
// 方向只往下 (子孙): 一条 `re` 了两个人的回复对两边都可见, 但它的祖先不会因此连带泄给另一边。
// 链外的行、没有可见行的 room、只出现在链外的成员, 一律不进视图。
//
// 保守默认 (见 CHANGELOG): 没有 re / for 的系统行与 chat_say 不在任何人的链上 (除非点名了观看者); 没有 admin 全可见; 链接断了 (for 缺省)
// 的子孙看不到 —— 宁可少给。IO (读账本 / 读轮次 / 验登录) 全在 shared/chat-http.ts 的路由边界。
import { sameWho, whoKey, type MsgRow, type RoomState, type Who } from "./room.js";
import type { WorldFacts } from "./world.js";

export interface ViewScope {
  /** room id → 可见行 id; 没有可见行的 room 不在表里。 */
  rows: ReadonlyMap<string, ReadonlySet<string>>;
  /** 可见行里出现过的人 / 成员 (whoKey) + 观看者自己。 */
  who: ReadonlySet<string>;
  /** 可见行带的 planId。 */
  plans: ReadonlySet<string>;
}

/** 一行挂在哪些行下面: 它回复的 (re) 与它为之派出的 (for)。 */
const parentsOf = (m: MsgRow): string[] => [...(m.re ?? []), ...(m.for ? [m.for] : [])];

/** 观看者的种子行: 他写的 / 点名他的 / 他名下或他提的 duty 的开账行。 */
const seedsOf = (s: RoomState, me: Who): string[] => [
  ...s.msgs.filter((m) => sameWho(m.author, me) || (m.to ?? []).some((t) => sameWho(t, me))).map((m) => m.id),
  ...[...s.duties.values()].filter((d) => d.slot === whoKey(me) || sameWho(d.asker, me)).map((d) => d.msg).filter((id) => s.byId.has(id)),
];

/** 对全体 room 状态算观看者的链集合 (跨 room: for 的血缘可以落在别的 room)。 */
export const chainScope = (states: readonly RoomState[], me: Who): ViewScope => {
  const kids = new Map<string, string[]>();
  const home = new Map<string, string>();
  const rowOf = new Map<string, MsgRow>();
  for (const s of states) for (const m of s.msgs) {
    home.set(m.id, s.id);
    rowOf.set(m.id, m);
    for (const p of parentsOf(m)) kids.set(p, [...(kids.get(p) ?? []), m.id]);
  }
  const seen = new Set<string>();
  const queue = states.flatMap((s) => seedsOf(s, me));
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id) || !rowOf.has(id)) continue;
    seen.add(id);
    queue.push(...(kids.get(id) ?? []));
  }
  const rows = new Map<string, Set<string>>();
  const who = new Set<string>([whoKey(me)]);
  const plans = new Set<string>();
  for (const id of seen) {
    const m = rowOf.get(id)!, room = home.get(id)!;
    rows.set(room, (rows.get(room) ?? new Set()).add(id));
    who.add(whoKey(m.author));
    for (const t of m.to ?? []) who.add(whoKey(t));
    if (m.planId) plans.add(m.planId);
  }
  return { rows, who, plans };
};

/** 一个 room 状态裁成观看者可见的那一份; 没有可见行 = undefined (整间 room 不出现)。
 *  只留可见行开的 duty、出现过的成员; 公告 / 副源绑定 (带别的群的 principal) 不给。 */
export const scopeState = (s: RoomState, scope: ViewScope): RoomState | undefined => {
  const ids = scope.rows.get(s.id);
  if (!ids?.size) return undefined;
  const msgs = s.msgs.filter((m) => ids.has(m.id));
  const keep = (w: Who): boolean => scope.who.has(whoKey(w));
  const { notice: _notice, ...rest } = s;
  return {
    ...rest,
    msgs,
    byId: new Map(msgs.map((m) => [m.id, m] as const)),
    duties: new Map([...s.duties].filter(([, d]) => ids.has(d.msg))),
    members: new Map([...s.members].filter(([, m]) => keep(m.who))),
    everMembers: new Map([...s.everMembers].filter(([, w]) => keep(w))),
    memberLog: s.memberLog.filter((e) => keep(e.who)),
    bindings: new Map(),
    verdicts: new Map([...s.verdicts].filter(([id]) => ids.has(id))),
  };
};

export const scopeStates = (states: readonly RoomState[], scope: ViewScope): RoomState[] =>
  states.flatMap((s) => { const x = scopeState(s, scope); return x ? [x] : []; });

/** 一轮 (turn) 的可见性: 它写出的账本行全部可见才给 (一轮里混着链外的行 = 过程框会带出链外的上下文, 整轮不给); 一行也没写 = 不给。
 *  links: [轮 id, 它写的某一行此刻在不在可见范围内] —— 一行一条。 */
export const visibleTurnIds = (links: Iterable<readonly [string, boolean]>): Set<string> => {
  const verdict = new Map<string, boolean>();
  for (const [turn, visible] of links) verdict.set(turn, (verdict.get(turn) ?? true) && visible);
  return new Set([...verdict].filter(([, ok]) => ok).map(([t]) => t));
};

export interface FactsScopeIn {
  scope: ViewScope;
  /** 可见的 room id (裁剪后还有行的)。 */
  rooms: ReadonlySet<string>;
  /** 可见的轮次所属的 wizard target。 */
  turnTargets: ReadonlySet<string>;
}

const inWho = (scope: ViewScope, kind: Who["kind"], id: string): boolean => scope.who.has(kind + ":" + id);

/** 名册快照裁成观看者可见的那一份: 只留在链上出现过 (或有可见轮次) 的成员及其名字; 日程 / 微信号 / 领主表 / 频道种子不给; plans 只留可见行带的。 */
export const scopeFacts = (f: WorldFacts, { scope, rooms, turnTargets }: FactsScopeIn): WorldFacts => {
  const wizards = f.wizards.filter((w) => (w.uid && inWho(scope, "wizard", w.uid)) || turnTargets.has(w.target));
  const uids = new Set(wizards.flatMap((w) => (w.uid ? [w.uid] : [])));
  const bases = new Set(wizards.map((w) => w.chat));
  const names = new Set(wizards.map((w) => w.name));
  const pick = <V>(rec: Readonly<Record<string, V>> | undefined, ok: (k: string) => boolean): Record<string, V> =>
    Object.fromEntries(Object.entries(rec ?? {}).filter(([k]) => ok(k)));
  return {
    ...f,
    wizards,
    plans: f.plans.filter((p) => scope.plans.has(p.id)),
    schedules: [],
    chatNames: pick(f.chatNames, (k) => rooms.has(k) || bases.has(k)),
    humanNames: pick(f.humanNames, (k) => inWho(scope, "human", k.replace(/^human:/, ""))),
    names: pick(f.names, (k) => uids.has(k) || inWho(scope, "human", k) || inWho(scope, "wizard", k)),
    nameAliases: pick(f.nameAliases, (k) => names.has(k)),
    weixin: [],
    classes: [],
    channels: [],
    rooms: (f.rooms ?? []).filter((r) => rooms.has(r.id)),
  };
};
