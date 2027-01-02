// 远端入座 (阶段 2 步骤 3, docs/design/multi-deploy-cochannel.md 附录 A.2 `seat.req` / `seat.res`) 的纯规则:
// 远端成员的合成 target、seat.req 的形状校验、中枢的准入与判定、节点本地「已入座」表。IO 在 daemon/node-attach.ts (中枢) 与
// daemon/node-seat.ts (节点) 两边。
//
// 远端成员在中枢只是一条名册记录 (target = `node:<nodeId>/<uid>`, 带 node / owner), **中枢没有它的 pane、绑定、transcript**:
// 凡是会拿 target 去碰 tmux / 绑定的入口都必须先问 isNodeTarget 并拒 (REMOTE_OP_REFUSAL)。
import { isUid } from "./room.js";
import { isBoundId, kindOfId } from "./room-kind.js";
import { principalOf } from "./principal.js";
import { normalizeTag } from "./session-label.js";

export const NODE_TARGET_PREFIX = "node:";
export const nodeTargetOf = (nodeId: string, uid: string): string => `${NODE_TARGET_PREFIX}${nodeId}/${uid}`;
export const isNodeTarget = (t: string | undefined): boolean => !!t && t.startsWith(NODE_TARGET_PREFIX);
export const parseNodeTarget = (t: string): { nodeId: string; uid: string } | undefined => {
  const m = /^node:([^/]+)\/(.+)$/.exec(t);
  return m ? { nodeId: m[1]!, uid: m[2]! } : undefined;
};

/** 中枢对远端成员做本机操作 (起 pane / 贴字 / 打断 / 换模型 / 交接 / 看 pane / fork) 时的统一拒绝原话。 */
export const REMOTE_OP_REFUSAL = (name: string): string =>
  `.${name || "?"} 是远端成员 (住在别的节点上), 链路上没有此操作 —— 只能在 room 里跟它说话`;

/** 人在远端成员**没入座**的群里点名它、又不满足主人点名自动入座 (mentionSeatVerdict) 时落的系统行: 这次点名不算数。 */
export const REMOTE_MENTION_NOTE = (name: string): string =>
  `.${name || "?"} 是远端成员 (住在别的节点上), 没有入座这个群, 不能在这里点名叫它 —— 这句已按没点名交给本群; 要请它进本群, 由它的节点主人本人在这里点名它即可入座 (节点开着 autoSeat), 或在节点上 corps seat`;

/** 想把远端成员拉进 room (room({with}) / 邀请 / chat_ask 自动落 dm·adhoc) 时的拒绝原话: 入座只走节点侧 corps seat (过准入)。 */
export const REMOTE_INVITE_REFUSAL = (name: string): string =>
  `.${name || "?"} 是远端成员 (住在别的节点上): 只能由它的节点主人在节点上 corps seat 请进 room (要过入座准入), 不能被拉进来 —— 在它已入座的 room 里找它`;

/** 人话点名的落点 (中枢 inbound humanLine 用)。点到远端成员时落点 (principal) 一律退回这个聊天 (base) 自己 —— 它不能当新 room 的
 *  founder / 卡头 / 冷启动对象 (中枢没有它的 pane):
 *  - 它已入座这个 room (seated, 步骤 5): 点名照常算 (routed = 它, 开账、经下行唤醒);
 *  - 没入座: 点名不算数 (不拉它进 room、不开账), remote = 它 (要落一行提示)。 */
export const mentionRoute = <R extends { node?: string }>(named: R | undefined, principal: string, base: string, seated = false): { principal: string; routed: R | undefined; remote: R | undefined } =>
  !named?.node ? { principal, routed: named, remote: undefined }
    : seated ? { principal: base, routed: named, remote: undefined }
    : { principal: base, routed: undefined, remote: named };

/** 落盘前的兜底闸: 远端成员的 join 只认入座写的那种 (role remote); 别的入口漏网拉它进来的行丢掉。 */
export const dropUnseatedRemoteJoins = <O extends { op: string; who?: { kind: string; id: string }; role?: string }>(ops: readonly O[], isRemote: (uid: string) => boolean): O[] =>
  ops.filter((o) => !(o.op === "join" && o.who?.kind === "wizard" && o.role !== "remote" && isRemote(o.who.id)));

export const SEAT_DESC_MAX = 300;
export const SEAT_AVOID_MAX = 2000;

export type SeatFailCode = "uid-taken" | "room-unknown" | "room-refused" | "name-invalid" | "not-seatable" | "bad-request";
export interface SeatReq { idem?: string; uid: string; name: string; room: string; description: string; tier?: string; avoid: string[] }
export type SeatFail = { ok: false; code: SeatFailCode; reason: string };

/** seat.req 帧 → 规整后的请求; 形状不对 = bad-request / name-invalid。 */
export const parseSeatReq = (f: Record<string, unknown>): { ok: true; req: SeatReq } | SeatFail => {
  const str = (k: string): string => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
  const uid = str("uid"), room = str("room"), name = str("name");
  if (!isUid(uid)) return { ok: false, code: "bad-request", reason: `uid 要 w + 12 位 hex, 收到 ${uid || "(空)"}` };
  if (!room) return { ok: false, code: "bad-request", reason: "room 必填 (中枢 room id)" };
  if (!normalizeTag(name)) return { ok: false, code: "name-invalid", reason: `名字规整后为空: ${name || "(空)"}` };
  const avoid = Array.isArray(f.avoid) ? (f.avoid as unknown[]).filter((x): x is string => typeof x === "string" && !!x).slice(0, SEAT_AVOID_MAX) : [];
  const idem = str("idem");
  const tier = str("tier");
  return { ok: true, req: { ...(idem ? { idem } : {}), uid, name, room, description: str("description").slice(0, SEAT_DESC_MAX), ...(tier ? { tier } : {}), avoid } };
};

/** 一跳、不传递信任 (§8.8): 本部署同时是别处的节点时, 它拿到的只读副本不能再让下游节点入座 / 写入 —— 上游中枢没认过下游。 */
export const REPLICA_RESEAT_REFUSAL = "这是本部署作为节点拿到的只读副本, 不能再转给下游入座";

/** 这个 room 的人类成员 (人类成员表 ∪ 账本里人写的行的作者, 与 rolepage 参与者同口径): 人的 id 原样 (企微裸 userid / `feishu:ou_…`)。 */
export const humansOfRoom = (s: { members: ReadonlyMap<string, { who: { kind: string; id: string } }>; msgs: readonly { author: { kind: string; id: string } }[] }): string[] =>
  [...new Set([...[...s.members.values()].map((m) => m.who), ...s.msgs.map((r) => r.author)].filter((w) => w.kind === "human").map((w) => w.id))];

/** 节点主人能不能把成员请进这个 room (MVP): 只认绑定 room —— dm / adhoc / `.me` 拒。
 *  单聊 room 只能是主人自己的单聊; 群 / 话题 = 主人是该 room 的人类成员 (在里面说过话 / 在人类成员表里), 或主人是中枢运营者。
 *  刻意**不**认「主人 / 群在 allowFrom」: 兑换入网码时主人本来就在 allowFrom, 那条兜底等于放行任何群 —— 多人部署里 A 的节点
 *  能把成员塞进 A 从没进过的 B 群 (步骤 4 之后 B 群账本就流到 A 的节点上)。单主人部署不受影响 (主人本来就在自己的群里说过话)。 */
export const seatAdmission = (a: { room: string; owner: string; humans: readonly string[]; operators: readonly string[] }): { ok: true } | SeatFail => {
  const refused = (reason: string): SeatFail => ({ ok: false, code: "room-refused", reason });
  if (!isBoundId(a.room)) return refused("MVP 只能入座绑定了传输的 room (群 / 单聊 / 话题), dm / adhoc 不行");
  const kind = kindOfId(a.room);
  const owner = principalOf(a.owner);
  if (!owner) return refused(`节点主人认不出是谁: ${a.owner || "(空)"}`);
  if (kind === "me") return refused("`.me` 的 room 不收远端成员");
  if (kind === "direct") return principalOf(a.room) === owner ? { ok: true } : refused("单聊 room 只能是节点主人自己的单聊");
  if (a.operators.some((o) => principalOf(o) === owner)) return { ok: true };
  if (a.humans.some((h) => principalOf(h) === owner)) return { ok: true };
  return refused(`节点主人 ${owner} 不在该 room (没在里面说过话, 也不是中枢运营者) —— 主人先在这个群里说一句, 再 corps seat`);
};

/** 中枢名册里这个 uid 现有的记录 (只看判定要的几个字段)。 */
export interface SeatExisting { node?: string; name: string }
export type SeatVerdict =
  | { ok: true; fresh: boolean; name: string; renamed: boolean; join: boolean }
  | SeatFail;

/** 中枢判一次入座: uid 归属 → room 存在 → 准入 → 名字。
 *  - uid 已在中枢且属于别的节点 / 是本地成员 = uid-taken;
 *  - 已属本节点 = 幂等: 名字沿用中枢已定的那个, 已是该 room 成员就不再写 join;
 *  - 新的: `pick(want, taken)` (中枢的 pickName, 注入) 在「中枢现有名 ∪ 节点本地已有名 (avoid)」之外取名, 撞了退 -N。 */
export const judgeSeat = (a: {
  req: SeatReq; nodeId: string; existing: SeatExisting | undefined; roomExists: boolean; isMember: boolean;
  admission: { ok: true } | SeatFail; hubNames: readonly string[]; pick: (want: string, taken: readonly string[]) => string;
}): SeatVerdict => {
  if (a.existing && a.existing.node !== a.nodeId) {
    return { ok: false, code: "uid-taken", reason: a.existing.node ? "这个 uid 在中枢已属另一个节点" : "这个 uid 在中枢是本地成员" };
  }
  if (!a.roomExists) return { ok: false, code: "room-unknown", reason: `中枢没有 room ${a.req.room}` };
  if (!a.admission.ok) return a.admission;
  if (a.existing) return { ok: true, fresh: false, name: a.existing.name, renamed: a.existing.name !== a.req.name, join: !a.isMember };
  const name = a.pick(a.req.name, [...a.hubNames, ...a.req.avoid]);
  return { ok: true, fresh: true, name, renamed: name !== a.req.name, join: true };
};

/** 节点侧: 这个本地成员能不能入座。分身 (有 ordinal) 改名会改到领主名上, `.me` / perceptron 不是能被请进别处的成员。 */
export const localSeatRefusal = (rec: { ordinal?: number; kind?: string; uid?: string; name: string } | undefined, ask: string): string | undefined =>
  !rec ? `本机没有叫 .${ask} 的成员`
  : rec.ordinal !== undefined ? `.${rec.name} 是分身 (有序号), 不能入座 —— 只有自由成员可以 (分身改名会改到领主名上)`
  : rec.kind === "me" || rec.kind === "monitor" ? `.${rec.name} 是 ${rec.kind === "me" ? "用户分身 (.me)" : "perceptron"}, 不能入座`
  : !isUid(rec.uid) ? `.${rec.name} 没有 uid (记录还没落盘?)`
  : undefined;

// ── 节点本地「已入座」表 (`<stateDir>/node-seats.json`, 给步骤 4 用) ───────────

export interface NodeSeat { hubId: string; name: string; rooms: string[]; at: number }
export type NodeSeats = Readonly<Record<string, NodeSeat>>;

export const parseNodeSeats = (v: unknown): NodeSeats => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const seats = (v as { seats?: unknown }).seats;
  if (!seats || typeof seats !== "object") return {};
  return Object.fromEntries(Object.entries(seats as Record<string, unknown>).flatMap(([uid, s]) => {
    const r = s as Record<string, unknown> | null;
    if (!isUid(uid) || !r || typeof r.hubId !== "string") return [];
    const rooms = Array.isArray(r.rooms) ? r.rooms.filter((x): x is string => typeof x === "string") : [];
    return [[uid, { hubId: r.hubId, name: typeof r.name === "string" ? r.name : "", rooms, at: Number(r.at) || 0 }]];
  }));
};

/** 修剪座位表: 只留 keep(hubId) 为真的座位。detach = 去掉那个中枢的; 重新 attach = 同一把钥匙 (同一 nodeId) 接同一中枢才留 ——
 *  拿到新 nodeId 时中枢那边是一个新节点, 旧座位它不认 (busy 帧永远回 n:0、下行拉不到), 留着只会让节点一直重报。 */
export const keepSeats = (t: NodeSeats, keep: (hubId: string) => boolean): NodeSeats =>
  Object.fromEntries(Object.entries(t).filter(([, s]) => keep(s.hubId)));

/** 记一次成功入座: 同一中枢下 room 并集; 换了中枢 = 旧中枢的座位作废, 只留这一个。 */
export const recordSeat = (t: NodeSeats, s: { uid: string; hubId: string; name: string; room: string; at: number }): NodeSeats => {
  const prev = t[s.uid]?.hubId === s.hubId ? t[s.uid]!.rooms : [];
  return { ...t, [s.uid]: { hubId: s.hubId, name: s.name, rooms: [...new Set([...prev, s.room])], at: s.at } };
};

// ── 无感入座 (§8.9): 节点预登记可入座成员 + 主人点名自动入座 ───────────────

/** 节点开关 `daemon.nodeLink.autoSeat`: true = 报全部自由成员; false = 不报 (只许 corps seat); 字符串数组 = 成员名白名单。 */
export type AutoSeat = boolean | readonly string[];
/** hello.seatable 的一项 (节点报给中枢的可入座成员)。 */
export interface SeatableEntry { uid: string; name: string; description?: string; tier?: string }
export const SEATABLE_MAX = 200;

/** 节点侧: 按开关列出可入座成员 —— 与 corps seat 同一套 localSeatRefusal (分身 / .me / perceptron / 没 uid 的滤掉),
 *  本部署作为中枢时名册里的远端记录 (node) 也不是本机成员。白名单按名字大小写不敏感比 (`fold` 注入 = wizard.ts foldName)。 */
export const seatableOf = (
  recs: readonly { ordinal?: number; kind?: string; uid?: string; name: string; node?: string; endedAt?: number; description?: string; tier?: string }[],
  autoSeat: AutoSeat, fold: (n: string) => string,
): SeatableEntry[] => {
  if (autoSeat === false) return [];
  const allow = Array.isArray(autoSeat) ? new Set(autoSeat.map((n) => fold(n.replace(/^\./, "")))) : undefined;
  return recs
    // 已结束 (endedAt) 的不报: 报了中枢会重建记录、下一拍退役扫描又 decline 掉, 每次 hello 一个来回; 主人点名也不该把它拉进来。
    .filter((r) => !r.node && r.endedAt === undefined && !localSeatRefusal(r, r.name) && (!allow || allow.has(fold(r.name))))
    .slice(0, SEATABLE_MAX)
    .map((r) => ({ uid: r.uid!, name: r.name, ...(r.description ? { description: r.description.slice(0, SEAT_DESC_MAX) } : {}), ...(r.tier ? { tier: r.tier } : {}) }));
};

/** hello 帧 → 预登记请求; 老节点不带 seatable = undefined (中枢照旧, ack 不带 seatable)。坏项丢掉, 不拒整帧。
 *  `avoid` = 节点本地不可入座的名字 (分身 / .me …), 中枢挑名时与别的 seatable 名字一起避开。 */
export const parseHelloSeatable = (f: Record<string, unknown>): { entries: SeatableEntry[]; avoid: string[] } | undefined => {
  if (!Array.isArray(f.seatable)) return undefined;
  const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const seen = new Set<string>();
  const entries = (f.seatable as unknown[]).slice(0, SEATABLE_MAX).flatMap((x): SeatableEntry[] => {
    const r = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const uid = str(r.uid), name = str(r.name), description = str(r.description).slice(0, SEAT_DESC_MAX), tier = str(r.tier);
    if (!isUid(uid) || !normalizeTag(name) || seen.has(uid)) return [];
    seen.add(uid);
    return [{ uid, name, ...(description ? { description } : {}), ...(tier ? { tier } : {}) }];
  });
  const avoid = Array.isArray(f.avoid) ? (f.avoid as unknown[]).filter((x): x is string => typeof x === "string" && !!x).slice(0, SEAT_AVOID_MAX) : [];
  return { entries, avoid };
};

/** 预登记的一项判定结果: fresh = 新建远端记录; 否则刷新已有的 (本节点的)。 */
export type SeatablePlan =
  | { uid: string; ok: true; fresh: boolean; name: string; renamed: boolean; hubRename?: true; entry: SeatableEntry }
  | { uid: string; ok: false; code: "uid-taken"; reason: string };

/** 中枢判一次预登记 (与 judgeSeat 同一套 uid 归属 + 取名, 但不看 room): 逐项累积已占名 —— 同一帧里两个成员不会挑到同一个 -N。
 *  新成员避开 = 中枢现有名 ∪ hello.avoid ∪ 本帧其余成员的节点名 (节点就地改名才不会再撞)。 */
export const planSeatable = (a: {
  entries: readonly SeatableEntry[]; avoid: readonly string[]; nodeId: string;
  existing: (uid: string) => SeatExisting | undefined; hubNames: readonly string[]; pick: (want: string, taken: readonly string[]) => string;
}): SeatablePlan[] =>
  a.entries.reduce<{ taken: string[]; out: SeatablePlan[] }>((acc, e) => {
    const prev = a.existing(e.uid);
    if (prev && prev.node !== a.nodeId) {
      return { ...acc, out: [...acc.out, { uid: e.uid, ok: false, code: "uid-taken", reason: prev.node ? "这个 uid 在中枢已属另一个节点" : "这个 uid 在中枢是本地成员" }] };
    }
    const others = a.entries.filter((o) => o.uid !== e.uid).map((o) => o.name);
    if (prev?.name === e.name) return { ...acc, out: [...acc.out, { uid: e.uid, ok: true, fresh: false, name: prev.name, renamed: false, entry: e }] };
    // 已有记录、节点上改过名: 以节点名为准在中枢改名 (避开除它自己以外的名字) —— 否则每次 hello 都把节点上的改名悄悄改回去。
    if (prev) {
      const name = a.pick(e.name, [...acc.taken.filter((n) => n !== prev.name), ...a.avoid, ...others]);
      const taken = [...acc.taken.filter((n) => n !== prev.name), name];
      return { taken, out: [...acc.out, { uid: e.uid, ok: true, fresh: false, name, renamed: name !== e.name, ...(name !== prev.name ? { hubRename: true as const } : {}), entry: e }] };
    }
    const name = a.pick(e.name, [...acc.taken, ...a.avoid, ...others]);
    return { taken: [...acc.taken, name], out: [...acc.out, { uid: e.uid, ok: true, fresh: true, name, renamed: name !== e.name, entry: e }] };
  }, { taken: [...a.hubNames], out: [] }).out;

/** 主人点名自动入座的判定 (中枢 inbound 点名处; §8.9-2): 全部成立才入座, 否则照旧只落 REMOTE_MENTION_NOTE。
 *  - 这句显式点了名 (named !== false; 主人只说话不点名不拉人);
 *  - room 不是本部署作为节点拿到的副本 (一跳, §8.8);
 *  - 远端记录带 seatable 标记 (节点最近一次 hello 列为可入座; 链路断着也认);
 *  - 节点仍登记在册, 行作者 principal == 登记表里的节点主人 (不看节点自报, 也不看记录上缓存的 owner);
 *  - seatAdmission(room, owner) 通过 (单聊只许主人自己的, 群 = 主人是人类成员 / 运营者)。 */
export const mentionSeatVerdict = (a: {
  named?: boolean; replica: boolean; seatable: boolean; author: string; owner: string | undefined;
  admission: () => { ok: true } | SeatFail;
}): { ok: true } | { ok: false; why: string } => {
  if (a.named === false) return { ok: false, why: "没点名" };
  if (a.replica) return { ok: false, why: "副本 room" };
  if (!a.seatable) return { ok: false, why: "节点没把它列为可入座" };
  if (!a.owner) return { ok: false, why: "节点未登记 / 已撤销" };
  const who = principalOf(a.author);
  if (!who || who !== principalOf(a.owner)) return { ok: false, why: "说话人不是节点主人" };
  const adm = a.admission();
  return adm.ok ? { ok: true } : { ok: false, why: adm.reason };
};
// ── 在座表以中枢为准 + seat.decline (§8.9-3 / s4, 附录 A.2) ─────────────────

/** 中枢视角的一条在座 (hello ack / rows 的 seats): 这个 uid 在中枢有远端记录, 此刻坐在 rooms 里 (可为空: 有记录没入座)。 */
export interface HubSeatView { uid: string; name: string; rooms: string[] }

/** rows.seats 规整; 帧里没有 seats 字段 = 老中枢 (undefined, 节点保持原表)。坏条目丢掉。 */
export const parseHubSeats = (v: unknown): HubSeatView[] | undefined =>
  !Array.isArray(v) ? undefined : v.flatMap((x): HubSeatView[] => {
    const r = x as Record<string, unknown> | null;
    if (!r || typeof r.uid !== "string" || !isUid(r.uid)) return [];
    const rooms = Array.isArray(r.rooms) ? [...new Set(r.rooms.filter((y): y is string => typeof y === "string" && !!y))] : [];
    return [{ uid: r.uid as string, name: typeof r.name === "string" ? r.name : "", rooms }];
  });

export interface SeatDiff { uid: string; room: string }
/** 按中枢的在座全量重写本中枢名下的座位 (纯)。
 *  - 中枢说在座、refuse(room) 给出理由的 (本地有同 id 的非副本 room / 属另一个中枢的副本) 不记, 列进 declines —— 由节点发 seat.decline;
 *  - 中枢名下没有的 uid / room 去掉 (副本随后照 gone 冻结);
 *  - 本地在 since (这次 pull 发出的时刻) 之后才记的座位 (corps seat 与这一轮 pull 并发) 保留: 这份 seats 是它入座之前拍的;
 *  - 别的中枢的座位不动。 */
export const reconcileSeats = (t: NodeSeats, a: {
  hubId: string; seats: readonly HubSeatView[]; at: number; since: number; refuse: (room: string) => string | undefined;
}): { table: NodeSeats; added: SeatDiff[]; removed: SeatDiff[]; declines: Array<SeatDiff & { reason: string }> } => {
  const declines = a.seats.flatMap((s) => s.rooms.flatMap((room) => { const reason = a.refuse(room); return reason ? [{ uid: s.uid, room, reason }] : []; }));
  const refused = new Set(declines.map((d) => `${d.uid}|${d.room}`));
  const mine = Object.entries(t).filter(([, s]) => s.hubId === a.hubId);
  const fresh = (uid: string): NodeSeat | undefined => { const p = t[uid]; return p?.hubId === a.hubId && p.at > a.since ? p : undefined; };
  const fromHub = a.seats.map((s): [string, NodeSeat] => {
    const prev = t[s.uid]?.hubId === a.hubId ? t[s.uid] : undefined;
    const rooms = [...new Set([...s.rooms.filter((r) => !refused.has(`${s.uid}|${r}`)), ...(fresh(s.uid)?.rooms ?? [])])];
    const same = !!prev && prev.rooms.length === rooms.length && rooms.every((r) => prev.rooms.includes(r));
    return [s.uid, { hubId: a.hubId, name: s.name || prev?.name || "", rooms, at: same ? prev!.at : a.at }];
  });
  const listed = new Set(a.seats.map((s) => s.uid));
  const kept = mine.filter(([uid, s]) => !listed.has(uid) && s.at > a.since);
  const next: Record<string, NodeSeat> = { ...Object.fromEntries(Object.entries(t).filter(([, s]) => s.hubId !== a.hubId)), ...Object.fromEntries([...kept, ...fromHub]) };
  const roomsOf = (x: NodeSeats, uid: string): string[] => (x[uid]?.hubId === a.hubId ? x[uid]!.rooms : []);
  const uids = [...new Set([...mine.map(([u]) => u), ...fromHub.map(([u]) => u)])];
  return {
    table: next,
    added: uids.flatMap((uid) => roomsOf(next, uid).filter((r) => !roomsOf(t, uid).includes(r)).map((room) => ({ uid, room }))),
    removed: uids.flatMap((uid) => roomsOf(t, uid).filter((r) => !roomsOf(next, uid).includes(r)).map((room) => ({ uid, room }))),
    declines,
  };
};

/** 座位表里的两份有没有不同 (要不要写盘)。 */
export const sameSeats = (a: NodeSeats, b: NodeSeats): boolean => JSON.stringify(a) === JSON.stringify(b);

/** 节点侧: 已入座 (node-seats.json 有它) 的成员是否已在本机退役 —— 回理由 (要发 seat.decline why:"retired"), 没退役 = undefined。
 *  名册里没了 / 会话被显式结束 (endedAt) / 不再是本机自由成员 (localSeatRefusal: 变成分身、.me、perceptron) / 是别处的远端记录。 */
export const retireReason = (rec: { ordinal?: number; kind?: string; uid?: string; name: string; endedAt?: number; node?: string } | undefined): string | undefined =>
  !rec ? "名册里已没有它"
  : rec.node ? `.${rec.name} 在本机是别处的远端记录, 不是本机成员`
  : rec.endedAt !== undefined ? `.${rec.name} 的会话已被结束 (stop_wizard end)`
  : localSeatRefusal(rec, rec.name);

export type DeclineWhy = "local-room" | "retired";
export interface SeatDecline { uid: string; room?: string; why: DeclineWhy; reason: string }
/** seat.decline 帧 → 规整后的请求。local-room 必须带 room (只退那一间); retired 不带 room (= 全部)。 */
export const parseSeatDecline = (f: Record<string, unknown>): { ok: true; d: SeatDecline } | SeatFail => {
  const uid = typeof f.uid === "string" ? f.uid.trim() : "";
  const room = typeof f.room === "string" ? f.room.trim() : "";
  const reason = typeof f.reason === "string" ? f.reason.slice(0, SEAT_DESC_MAX) : "";
  if (!isUid(uid)) return { ok: false, code: "bad-request", reason: `uid 要 w + 12 位 hex, 收到 ${uid || "(空)"}` };
  if (f.why === "local-room") return room ? { ok: true, d: { uid, room, why: "local-room", reason } } : { ok: false, code: "bad-request", reason: "why local-room 要带 room" };
  if (f.why === "retired") return { ok: true, d: { uid, why: "retired", reason } };
  return { ok: false, code: "bad-request", reason: `why 只认 local-room / retired, 收到 ${String(f.why ?? "(空)")}` };
};

/** 中枢对 local-room 离座落的那行提示 (不静默)。 */
export const LOCAL_ROOM_DECLINE_NOTE = (name: string, label: string): string =>
  `.${name || "?"} 远端离座 @${label}: 节点本地已有同 id 的 room, 接不了这里的账本 (节点回了 seat.decline) —— 它名下的活已按离座收掉`;
