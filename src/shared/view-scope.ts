// web 视图的可见范围 (纯函数, 无 IO): 粒度是 room —— 登录人只看得到「自己所在的 room」与「自己的 duty 链走过的 room」, 集合内的 room 整间 (含历史行) 可见, 集合外一概不存在。
//
// 可见 room 集合 = ① 他是 (或曾是) 成员的 room ∪ ② 他的 duty 链涉及的 room。
// 链 (chain) = 从一个人 / 成员出发, 顺着 `re` (回复 / 关账) 与 `for` (派活时记下的血缘) 往下数得到的行的闭包:
//   人对 a 说话 → a 的回复 duty; a 为此 chat_ask b → 那一行 `for` 着人的那句 → b 的 duty; b 的回复 `re` 着 a 的 ask …
// 种子 = 观看者自己写的行、点名观看者的行 (`to`)、观看者名下 / 观看者提的 duty 的开账行; 方向只往下 (子孙)。链只用来**找 room** (它可能跨进
// 观看者不在其中的 dm / adhoc), 找到之后那间 room 是整间可见的, 不再按行裁。
//
// 保守默认 (见 CHANGELOG): 没有 admin 全可见; 一个人「曾经是」成员的 room 仍可见 (everMembers, 永久); 链断了 (for 缺省) 到不了的 room 看不到; 冷归档 room 不出现。
// IO (读账本 / 读轮次 / 验登录) 全在 shared/chat-http.ts 的路由边界。
import { sameWho, whoKey, type MsgRow, type RoomState, type Who } from "./room.js";
import type { WorldFacts } from "./world.js";

export interface ViewScope {
  /** 可见的 room id。 */
  rooms: ReadonlySet<string>;
  /** 可见 room 里出现过的人 / 成员 (成员表 ∪ 历史成员 ∪ 行的作者 / 点名对象, whoKey) + 观看者自己。 */
  who: ReadonlySet<string>;
  /** 可见 room 的行带的 planId。 */
  plans: ReadonlySet<string>;
}

/** 一行挂在哪些行下面: 它回复的 (re) 与它为之派出的 (for)。 */
export const parentsOf = (m: MsgRow): string[] => [...(m.re ?? []), ...(m.for ? [m.for] : [])];

/** 沿 re / for 一路往上 (跨 room) 找链顶, 返回链顶那一行所在的 room; 往上走不通 (没有父 / 父不在已载入的 room) = 它自己所在的 room。
 *  与 chainRooms 同一张血缘, 方向相反: 列表要把 dm 里的账归到「这件事最初是在哪儿说起的」那间 room。 */
export const chainTopRoomOf = (states: readonly RoomState[]): ((room: string, msgId: string) => string) => {
  const byId = new Map(states.flatMap((s) => s.msgs.map((m) => [m.id, { m, room: s.id }] as const)));
  return (room, msgId) => {
    const seen = new Set<string>();
    let at = { room, m: byId.get(msgId)?.m };
    while (at.m && !seen.has(at.m.id) && seen.size < 32) {
      seen.add(at.m.id);
      const up = parentsOf(at.m).map((id) => byId.get(id)).find((x) => x && !seen.has(x.m.id));
      if (!up) break;
      at = { room: up.room, m: up.m };
    }
    return at.room;
  };
};

/** 观看者的种子行: 他写的 / 点名他的 / 他名下或他提的 duty 的开账行。 */
const seedsOf = (s: RoomState, me: Who): string[] => [
  ...s.msgs.filter((m) => sameWho(m.author, me) || (m.to ?? []).some((t) => sameWho(t, me))).map((m) => m.id),
  ...[...s.duties.values()].filter((d) => d.slot === whoKey(me) || sameWho(d.asker, me)).map((d) => d.msg).filter((id) => s.byId.has(id)),
];

/** 观看者的 duty 链走过的 room (跨 room: for 的血缘可以落在别的 room)。 */
export const chainRooms = (states: readonly RoomState[], me: Who): Set<string> => {
  const kids = new Map<string, string[]>();
  const home = new Map<string, string>();
  for (const s of states) for (const m of s.msgs) {
    home.set(m.id, s.id);
    for (const p of parentsOf(m)) kids.set(p, [...(kids.get(p) ?? []), m.id]);
  }
  const seen = new Set<string>();
  const queue = states.flatMap((s) => seedsOf(s, me));
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id) || !home.has(id)) continue;
    seen.add(id);
    queue.push(...(kids.get(id) ?? []));
  }
  return new Set([...seen].map((id) => home.get(id)!));
};

/** 观看者是 (或曾是) 成员的 room。 */
const memberRooms = (states: readonly RoomState[], me: Who): string[] =>
  states.filter((s) => s.members.has(whoKey(me)) || s.everMembers.has(whoKey(me))).map((s) => s.id);

/** 对全体 room 状态算观看者的可见范围。 */
export const viewScope = (states: readonly RoomState[], me: Who): ViewScope => {
  const rooms = new Set([...memberRooms(states, me), ...chainRooms(states, me)]);
  const shown = states.filter((s) => rooms.has(s.id));
  const who = new Set<string>([whoKey(me)]);
  const plans = new Set<string>();
  for (const s of shown) {
    for (const k of [...s.members.keys(), ...s.everMembers.keys()]) who.add(k);
    for (const m of s.msgs) {
      who.add(whoKey(m.author));
      for (const t of m.to ?? []) who.add(whoKey(t));
      if (m.planId) plans.add(m.planId);
    }
  }
  return { rooms, who, plans };
};

/** 可见 room 的状态原样给 (整间可见); 范围外的 room 不出现。 */
export const scopeStates = (states: readonly RoomState[], scope: ViewScope): RoomState[] =>
  states.filter((s) => scope.rooms.has(s.id));

/** 一轮 (turn) 的可见性: 它写出的账本行所在的 room 全部可见才给 (一轮里写进了范围外的 room = 过程框会带出那边的上下文, 整轮不给); 一行也没写 = 不给。
 *  links: [轮 id, 它写的某一行所在的 room 此刻在不在可见范围内] —— 一行一条。 */
export const visibleTurnIds = (links: Iterable<readonly [string, boolean]>): Set<string> => {
  const verdict = new Map<string, boolean>();
  for (const [turn, visible] of links) verdict.set(turn, (verdict.get(turn) ?? true) && visible);
  return new Set([...verdict].filter(([, ok]) => ok).map(([t]) => t));
};

export interface FactsScopeIn {
  scope: ViewScope;
  /** 可见的 room id。 */
  rooms: ReadonlySet<string>;
  /** 可见的轮次所属的 wizard target。 */
  turnTargets: ReadonlySet<string>;
}

const inWho = (scope: ViewScope, kind: Who["kind"], id: string): boolean => scope.who.has(kind + ":" + id);

/** 名册快照裁成观看者可见的那一份: 只留在可见 room 里出现过 (或有可见轮次) 的成员及其名字; 日程 / 微信号 / 领主表 / 频道种子不给; plans 只留可见行带的。 */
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
