// 远端入座 (阶段 2 步骤 3) 的两端 IO; 判定在 shared/node-seat.ts。
//  - 中枢 `createHubSeat`: node-attach 的 frameRoute 收到 seat.req 后调它 —— 判一次, 建远端名册记录, 经 room-hub 正规入座 (join 行 + 一条系统行)。
//  - 节点 `createNodeSeat`: `POST /node/seat {name, room}` (corps seat) —— 校验本地自由成员, 经链路发 seat.req, 收 seat.res 后就地改名并记 node-seats.json。
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import { SYSTEM_HEAD } from "../shared/brand-ids.js";
import {
  REPLICA_RESEAT_REFUSAL, humansOfRoom, mentionRoute, judgeSeat, keepSeats, localSeatRefusal, nodeTargetOf, parseNodeSeats, recordSeat, seatAdmission, type NodeSeats, type SeatReq,
  mentionSeatVerdict, planSeatable, seatableOf, type AutoSeat, type SeatableEntry, type SeatExisting,
} from "../shared/node-seat.js";
import { LOCAL_ROOM_DECLINE_NOTE, parseHubSeats, reconcileSeats, retireReason, sameSeats, type DeclineWhy, type SeatDecline } from "../shared/node-seat.js";
import { expandHome } from "../shared/paths.js";
import { DAEMON, leaveOps, whoKey, type RoomOp, type RoomState, type Who } from "../shared/room.js";
import type { SeatAnswer } from "./node-attach.js";
import { foldName, ME_ALIAS, pickName, type WizardStore } from "./wizard.js";

export interface HubSeatDeps {
  wizards: WizardStore;
  roomState: (id: string) => RoomState | undefined;
  write: (room: string, ops: readonly RoomOp[]) => void;
  systemSay: (room: string, o: { text: string }) => void;
  /** 这个 room 所属传输实例的中枢运营者 (owner-model operatorsOf, principal 形)。 */
  operatorsOf: (room: string) => readonly string[];
  /** 本部署作为节点拿到的只读副本 (一跳、不传递信任: 不给下游入座)。 */
  isReplica?: (room: string) => boolean;
  /** 成员结束的离座 (daemon/room-leave.ts: 各 room 写 leave, 名下未决 duty 落 canceled 叫醒提问者 / 人问的转 host); 回没写成的 room 数。 */
  leaveRooms?: (target: string, why: string) => number;
  /** 登记表里仍有效 (未撤销) 的节点: 主人点名自动入座 (§8.9-2) 取 owner / label 用。缺省 = 一律不认 (不自动入座)。 */
  nodeOf?: (nodeId: string) => { label: string; owner: string } | undefined;
  /** 删掉的远端 uid 的墓碑 (uid → 当初属于哪个节点): 别的节点不能再认领它 —— 认领了就能以它的身份读到原成员离座前的账本
   *  (下行按「本节点 uid 的 leave 为止」给 op), 旧行也按 uid 显示成新主人的名字。缺省 = 不记 (老行为)。 */
  tombs?: { add: (uid: string, nodeId: string) => void; nodeOf: (uid: string) => string | undefined };
  /** 这个 uid 在中枢账本里出现过吗 (任一 room 的 everMembers / 归档索引; createKnownUid)。出现过、名册里却没有 = 被 forget 的成员:
   *  新远端记录不许认领它 —— 否则别的主人的节点 (从下行账本行里看得到它的 uid) 拿它预登记, 就按它的 leave 读到它原先在的 room。缺省 = 不查 (老行为)。 */
  knownUid?: (uid: string) => boolean;
  /** 退役离座后清掉这个远端成员在忙闲快照里的条目 (index.ts 的 busyBoard)。 */
  forgetBusy?: (nodeId: string, uid: string) => void;
  log: Logger;
  now?: () => number;
}

/** 人话点名处的路由 (index.ts humanLine; §8.9-2): 点名的远端成员没坐在本 room → 在**落这行之前**先试主人点名自动入座
 *  (ensureRoom + mentionSeat, named 原样传; 抛错按没入座 —— 人话不能丢), 再按「已入座 / 刚入座」交给 mentionRoute。
 *  先入座才行: 这行的 row.wake 在 append 时由 judge 算。本地成员 / 没点名照旧只走 mentionRoute。 */
export const routeHumanMention = <R extends { node?: string; uid?: string }>(a: {
  // 键都必填 (值可为 undefined): 调用方漏接哪一根 tsc 就报, 不会静默退回「远端点名一律不入座」。
  rec: R | undefined; principal: string; room: string; author: Who; named: boolean | undefined;
  seated: (room: string, uid: string) => boolean;
  ensureRoom: (room: string) => void;
  mentionSeat: ((a: { room: string; uid: string; author: Who; named?: boolean }) => boolean) | undefined;
  log: Logger;
}): { principal: string; routed: R | undefined; remote: R | undefined } => {
  const { rec, room } = a;
  const uid = rec?.node ? rec.uid : undefined;
  const seatedHere = !!uid && a.seated(room, uid);
  const autoSeated = !!uid && !seatedHere && !!a.mentionSeat && (() => {
    try {
      a.ensureRoom(room);
      return a.mentionSeat!({ room, uid, author: a.author, ...(a.named !== undefined ? { named: a.named } : {}) });
    } catch (e) { a.log.warn({ mod: "nodes", room, err: (e as Error).message }, "nodes: 主人点名自动入座失败, 按没入座处理"); return false; }
  })();
  return mentionRoute(rec, a.principal, room, seatedHere || autoSeated);
};

/** hello ack 的 seatable 一项 (§8.9-1): 中枢收下的可入座成员与它在中枢的名字; renamed = 节点就地 wizards.rename (与 seat.res 同效)。 */
export interface SeatableAnswer { uid: string; name: string; renamed: boolean }
/** seat.decline 的回答载荷 (不含 type / re / idem, frameRoute 补)。 */
export type DeclineAnswer = { ok: true; uid: string; room?: string; left: number; dropped?: true; already?: true } | { ok: false; uid: string; code: string; reason: string; retry: boolean };

/** 「这个 wizard uid 在中枢账本里出现过吗」: 活 room 查 fold 出的 everMembers (RoomStore 的缓存, 不重读文件), 归档 room 查索引里的
 *  everWizards (老索引没有就看归档时的 members) —— 不为此解档。出现过是永久事实 (everMembers 只增), 命中记进内存集合, 同一 uid 不再扫;
 *  没命中不记 (之后可能出现)。读不了的 room (坏账本) 跳过并记日志。只在中枢给新远端记录认 uid 时调 (createHubSeat existingOf)。 */
export const createKnownUid = (deps: {
  ids: () => string[];
  roomState: (id: string) => RoomState | undefined;
  archived: () => ReadonlyMap<string, { everWizards?: string[]; members: ReadonlyArray<{ who: Who }> }>;
  log: Logger;
}): ((uid: string) => boolean) => {
  const known = new Set<string>();
  return (uid) => {
    if (known.has(uid)) return true;
    const key = whoKey({ kind: "wizard", id: uid });
    const live = deps.ids().some((id) => {
      try { return deps.roomState(id)?.everMembers.has(key) ?? false; } catch (e) {
        deps.log.warn({ room: id, err: (e as Error).message }, "nodes: 查 uid 出现过没有时读不了这个 room, 跳过");
        return false;
      }
    });
    const hit = live || [...deps.archived().values()].some((e) => (e.everWizards ?? e.members.filter((m) => m.who.kind === "wizard").map((m) => m.who.id)).includes(uid));
    if (hit) known.add(uid);
    return hit;
  };
};

export const createHubSeat = (deps: HubSeatDeps) => {
  const now = deps.now ?? Date.now;
  /** 判定用的现有记录: 名册里的; 没有但墓碑记着属于**别的**节点 = 当作那个节点的 (judge 回 uid-taken)。同一节点认回自己的 uid 照常新建。
   *  名册和墓碑都没有、但中枢账本里出现过 (被 forget 的成员) = 当作中枢本地成员 (uid-taken)。只有新 uid 走到这一步 (已有记录的在第一行就回了)。 */
  const existingOf = (uid: string, nodeId: string): SeatExisting | undefined => {
    const w = deps.wizards.byUid(uid);
    if (w) return { ...(w.node ? { node: w.node } : {}), name: w.name };
    const was = deps.tombs?.nodeOf(uid);
    if (was) return was !== nodeId ? { node: was, name: "" } : undefined;
    return deps.knownUid?.(uid) ? { name: "" } : undefined;
  };
  /** 删远端记录一律经这里: 先立墓碑再删。 */
  const dropRemote = (w: { target: string; uid?: string; node?: string }): void => {
    if (w.uid && w.node) { try { deps.tombs?.add(w.uid, w.node); } catch (e) { deps.log.warn({ uid: w.uid, err: (e as Error).message }, "nodes: 墓碑没写成"); } }
    deps.wizards.drop(w.target);
  };
  const seat = (req: SeatReq, node: { nodeId: string; label: string; owner: string }): SeatAnswer => {
    const { wizards } = deps;
    // 副本 room 在一切判定 / upsert 之前拒: 否则副本里有上游的人能过 seatAdmission, upsert 完 join 被副本闸抛错, 留半截远端记录。
    if (deps.isReplica?.(req.room)) return { ok: false, uid: req.uid, room: req.room, code: "room-refused", reason: REPLICA_RESEAT_REFUSAL };
    const prev = wizards.byUid(req.uid);
    const s = deps.roomState(req.room);
    const who: Who = { kind: "wizard", id: req.uid };
    const reserved = [...(wizards.classes?.all().map((c) => c.name) ?? []), ME_ALIAS];
    const v = judgeSeat({
      req, nodeId: node.nodeId,
      existing: existingOf(req.uid, node.nodeId),
      roomExists: !!s, isMember: !!s?.members.has(whoKey(who)),
      admission: seatAdmission({ room: req.room, owner: node.owner, humans: s ? humansOfRoom(s) : [], operators: deps.operatorsOf(req.room) }),
      hubNames: wizards.all().map((w) => w.name),
      pick: (want, taken) => pickName(want, taken, reserved),
    });
    if (!v.ok) return { ok: false, uid: req.uid, room: req.room, code: v.code, reason: v.reason };
    const at = now();
    // owner 一律取登记表 (节点自报的不收); 描述 / 档位跟着最近一次入座刷新, 只供显示。
    const meta = { owner: node.owner, ...(req.description ? { description: req.description } : {}), ...(req.tier ? { tier: req.tier } : {}) };
    if (v.fresh) {
      const target = nodeTargetOf(node.nodeId, req.uid);
      const rec = wizards.upsert(target, { uid: req.uid, name: v.name, node: node.nodeId, kind: "worker", identity: target, bornAt: at, memory: [], ...meta });
      if (rec.uid !== req.uid) { // 守 upsert 的 uid 例外: 收不下就撤掉这条, 不留一个 uid 对不上的远端记录
        wizards.drop(target);
        return { ok: false, uid: req.uid, room: req.room, code: "uid-taken", reason: "中枢名册收不下这个 uid" };
      }
    } else wizards.upsert(prev!.target, meta);
    if (v.join) {
      deps.write(req.room, [{ op: "join", at, room: req.room, who, ord: s!.nextOrd, via: "invite", by: DAEMON, role: "remote" }]);
      deps.systemSay(req.room, { text: `${SYSTEM_HEAD}.${v.name} 远端入座 @${node.label} (主人 ${node.owner})` });
    }
    deps.log.info({ nodeId: node.nodeId, uid: req.uid, room: req.room, name: v.name, fresh: v.fresh, joined: v.join }, "nodes: 远端入座");
    return { ok: true, uid: req.uid, room: req.room, name: v.name, renamed: v.renamed };
  };
  /** hello ack 的 seats: 这个节点在中枢的远端记录 + 它坐在哪些 room。 */
  const seatsOf = (nodeId: string, roomIds: () => string[]): Array<{ uid: string; name: string; rooms: string[] }> => {
    const mine = deps.wizards.all().filter((w) => w.node === nodeId && w.uid);
    if (!mine.length) return [];
    const ids = roomIds();
    return mine.map((w) => ({
      uid: w.uid!, name: w.name,
      rooms: ids.filter((r) => { try { return deps.roomState(r)?.members.has(whoKey({ kind: "wizard", id: w.uid! })) ?? false; } catch { return false; } }),
    }));
  };
  /** 节点被撤销 (运营者 revoke / 节点 detach 帧, 同一入口): 它的每个远端成员按成员结束离座, 再删中枢名册里的远端记录。
   *  幂等靠数据: 记录删了, 第二次什么都找不到, 不再落行。有 room 没写成 (ENOSPC / EIO) 的成员**留着记录** —— 它还坐在那间 room、duty 还开着,
   *  下一次 revoke (或启动对账 reconcile) 照记录补完。成员本身 / transcript / 节点本地 room 在节点上, 不归这里。回 {left: 退干净的 uid, kept: 留着等补的}。 */
  const revoke = (nodeId: string): { left: string[]; kept: string[] } => {
    const mine = deps.wizards.all().filter((w) => w.node === nodeId);
    const kept = mine.filter((w) => (deps.leaveRooms?.(w.target, "节点已撤销") ?? 0) > 0);
    const left = mine.filter((w) => !kept.includes(w));
    for (const w of left) dropRemote(w);
    const uidsOf = (ws: typeof mine) => ws.map((w) => w.uid ?? w.target);
    if (left.length) deps.log.info({ nodeId, uids: uidsOf(left) }, "nodes: 节点撤销, 远端成员已离座");
    if (kept.length) deps.log.warn({ nodeId, uids: uidsOf(kept) }, "nodes: 节点撤销, 有 room 没写成, 远端记录留着等再 revoke / 启动对账补");
    return { left: uidsOf(left), kept: uidsOf(kept) };
  };
  /** 启动对账: 登记表里每个已撤销节点跑一遍 revoke (没有残留记录的是空操作)。回补上离座的 uid 数。 */
  const reconcile = (nodes: readonly { nodeId: string; revokedAt?: number }[]): number =>
    nodes.filter((n) => n.revokedAt !== undefined).reduce((k, n) => k + revoke(n.nodeId).left.length, 0);
  /** hello 的 seatable 预登记 (§8.9-1): 每个 uid 走与 seat 同一套 uid 归属 + 取名, 建 / 刷新远端记录但**不进任何 room**, 记录上落 seatable 标记;
   *  本节点这次没列的远端记录清标记 (记录本身不删 —— 已入座的照旧在座)。uid-taken 的跳过记日志。回 ack 的 seatable。 */
  const preregister = (entries: readonly SeatableEntry[], avoid: readonly string[], node: { nodeId: string; label: string; owner: string }): SeatableAnswer[] => {
    const { wizards } = deps;
    const reserved = [...(wizards.classes?.all().map((c) => c.name) ?? []), ME_ALIAS];
    const plans = planSeatable({
      entries, avoid, nodeId: node.nodeId,
      existing: (uid) => existingOf(uid, node.nodeId),
      hubNames: wizards.all().map((w) => w.name),
      pick: (want, taken) => pickName(want, taken, reserved),
    });
    const at = now();
    const answers = plans.flatMap((p): SeatableAnswer[] => {
      if (!p.ok) { deps.log.warn({ nodeId: node.nodeId, uid: p.uid, code: p.code, reason: p.reason }, "nodes: 预登记跳过"); return []; }
      const meta = { owner: node.owner, seatable: true, ...(p.entry.description ? { description: p.entry.description } : {}), ...(p.entry.tier ? { tier: p.entry.tier } : {}) };
      if (!p.fresh) {
        const t = wizards.byUid(p.uid)!.target;
        wizards.upsert(t, meta);
        if (!p.hubRename) return [{ uid: p.uid, name: p.name, renamed: p.renamed }];
        // 节点上改了名: 中枢记录跟着改 (rename 可能再让一次名, 以它落定的为准回给节点)。
        const name = wizards.rename(t, p.name);
        deps.log.info({ nodeId: node.nodeId, uid: p.uid, to: name, want: p.entry.name }, "nodes: 预登记跟节点改名");
        return [{ uid: p.uid, name, renamed: name !== p.entry.name }];
      }
      const target = nodeTargetOf(node.nodeId, p.uid);
      const rec = wizards.upsert(target, { uid: p.uid, name: p.name, node: node.nodeId, kind: "worker", identity: target, bornAt: at, memory: [], ...meta });
      if (rec.uid !== p.uid) { wizards.drop(target); deps.log.warn({ nodeId: node.nodeId, uid: p.uid }, "nodes: 预登记跳过 — 名册收不下这个 uid"); return []; }
      return [{ uid: p.uid, name: p.name, renamed: p.renamed }];
    });
    const listed = new Set(answers.map((x) => x.uid));
    const stale = wizards.all().filter((w) => w.node === node.nodeId && w.seatable && !listed.has(w.uid ?? ""));
    for (const w of stale) wizards.upsert(w.target, { seatable: undefined });
    deps.log.info({ nodeId: node.nodeId, listed: answers.length, skipped: plans.length - answers.length, cleared: stale.length }, "nodes: 预登记可入座成员");
    return answers;
  };
  /** 主人点名自动入座 (§8.9-2; 中枢 inbound 点名处在**落这行之前**调): 条件见 mentionSeatVerdict。成立 = 同步写 join{role:"remote", via:"mention"}
   *  + 一条系统行, 回 true —— 调用方随后按已入座走 (开账, 这行的 row.wake 由 judge 算时已带上它)。链路断着也照样入座 (账本单写者在中枢)。 */
  const mentionSeat = (a: { room: string; uid: string; author: Who; named?: boolean }): boolean => {
    const rec = deps.wizards.byUid(a.uid);
    if (!rec?.node || a.author.kind !== "human") return false;
    const who: Who = { kind: "wizard", id: a.uid };
    const s = deps.roomState(a.room);
    if (!s || s.members.has(whoKey(who))) return false;
    const node = deps.nodeOf?.(rec.node);
    const v = mentionSeatVerdict({
      named: a.named, replica: !!deps.isReplica?.(a.room), seatable: !!rec.seatable, author: a.author.id, owner: node?.owner,
      // 主人此刻正在这里说话 (这行随后就落): 算进人类成员 —— 第一次开口就点名的主人不该被「没在里面说过话」挡住。
      admission: () => seatAdmission({ room: a.room, owner: node!.owner, humans: [...humansOfRoom(s), a.author.id], operators: deps.operatorsOf(a.room) }),
    });
    if (!v.ok) { deps.log.info({ room: a.room, uid: a.uid, why: v.why }, "nodes: 点名远端成员, 不自动入座"); return false; }
    // 调用方在落人话之前同步调它: 这里抛错会把人话一起丢掉 —— join 写不成 = 当没入座 (照旧落提示); 系统行写不成只记日志, 座位已在。
    try { deps.write(a.room, [{ op: "join", at: now(), room: a.room, who, ord: s.nextOrd, via: "mention", by: a.author, role: "remote" }]); } catch (e) {
      deps.log.warn({ room: a.room, uid: a.uid, err: (e as Error).message }, "nodes: 主人点名, 入座 join 没写成 (按没入座处理)");
      return false;
    }
    try { deps.systemSay(a.room, { text: `${SYSTEM_HEAD}.${rec.name} 远端入座 @${node!.label} (主人 ${node!.owner} 点名)` }); } catch (e) {
      deps.log.warn({ room: a.room, uid: a.uid, err: (e as Error).message }, "nodes: 主人点名入座的系统行没写成 (座位已在)");
    }
    deps.log.info({ nodeId: rec.node, uid: a.uid, room: a.room, name: rec.name }, "nodes: 主人点名, 远端成员自动入座");
    return true;
  };
  /** seat.decline (§8.9-3 / s4): 节点拒掉 / 交回一个座位。uid 必须属于这个节点 (别的节点的 / 本地成员 = not-yours)。幂等靠数据:
   *  - local-room: 只退那一间 (leaveOps: 名下 duty 落 canceled 叫醒提问者 / 人问的转 host) + 一行系统提示; 已不在座 = already, 不再落行;
   *  - retired: 按成员结束各 room 离座 (leaveRooms), 删远端记录、清忙闲快照; 有 room 没写成 = retry (记录留着, 节点按同一幂等键重发补完);
   *    记录已没了 = already。 */
  const decline = (d: SeatDecline, node: { nodeId: string; label: string }): DeclineAnswer => {
    const rec = deps.wizards.byUid(d.uid);
    if (rec && rec.node !== node.nodeId) return { ok: false, uid: d.uid, code: "not-yours", reason: rec.node ? "这个 uid 属于另一个节点" : "这个 uid 是中枢本地成员", retry: false };
    if (!rec) return { ok: true, uid: d.uid, ...(d.room ? { room: d.room } : {}), left: 0, already: true };
    if (d.room) {
      const who: Who = { kind: "wizard", id: d.uid };
      let s: RoomState | undefined;
      try { s = deps.isReplica?.(d.room) ? undefined : deps.roomState(d.room); } catch { s = undefined; }
      if (!s?.members.has(whoKey(who))) return { ok: true, uid: d.uid, room: d.room, left: 0, already: true };
      try { deps.write(d.room, leaveOps(s, who, DAEMON, now(), "节点本地已有同 id 的 room, 远端离座")); } catch (e) {
        deps.log.warn({ nodeId: node.nodeId, uid: d.uid, room: d.room, err: (e as Error).message }, "nodes: seat.decline 离座没写成");
        return { ok: false, uid: d.uid, code: "write-failed", reason: (e as Error).message, retry: false };
      }
      deps.systemSay(d.room, { text: `${SYSTEM_HEAD}${LOCAL_ROOM_DECLINE_NOTE(rec.name, node.label)}` });
      deps.log.info({ nodeId: node.nodeId, uid: d.uid, room: d.room, reason: d.reason }, "nodes: seat.decline local-room, 已离座");
      return { ok: true, uid: d.uid, room: d.room, left: 1 };
    }
    const failed = deps.leaveRooms?.(rec.target, "远端成员已在节点上退役") ?? 0;
    if (failed) {
      deps.log.warn({ nodeId: node.nodeId, uid: d.uid, failed }, "nodes: seat.decline retired, 有 room 没写成, 记录留着等重发补完");
      return { ok: false, uid: d.uid, code: "write-failed", reason: `${failed} 个 room 离座没写成`, retry: false };
    }
    dropRemote(rec);
    deps.forgetBusy?.(node.nodeId, d.uid);
    deps.log.info({ nodeId: node.nodeId, uid: d.uid, name: rec.name, reason: d.reason }, "nodes: seat.decline retired, 远端成员已离座并删记录");
    return { ok: true, uid: d.uid, left: 0, dropped: true };
  };
  return { seat, seatsOf, revoke, reconcile, preregister, mentionSeat, decline };
};

// ── 节点侧 ─────────────────────────────────────────────────────────────

export const nodeSeatsFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-seats.json");
export const readNodeSeats = (stateDir: string): NodeSeats => {
  try { return parseNodeSeats(JSON.parse(readFileSync(nodeSeatsFileOf(stateDir), "utf8"))); } catch { return {}; }
};
/** 按 keepSeats 修剪 node-seats.json, 有变化才写; 回删掉的座位数 (detach / attach 调)。 */
export const pruneNodeSeats = (stateDir: string, keep: (hubId: string) => boolean): number => {
  const old = readNodeSeats(stateDir);
  const next = keepSeats(old, keep);
  const gone = Object.keys(old).length - Object.keys(next).length;
  if (gone) writeNodeSeats(stateDir, next);
  return gone;
};
const writeNodeSeats = (stateDir: string, t: NodeSeats): void => {
  const file = nodeSeatsFileOf(stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, seats: t }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
};

/** 节点链路客户端里入座要用的那一小块。 */
export interface SeatLink {
  status: () => { state: string; hubId?: string; label?: string };
  request: (f: Record<string, unknown>, timeoutMs: number) => Promise<{ ok: true; frame: Record<string, unknown> } | { ok: false; reason: string }>;
}
export interface NodeSeatDeps {
  wizards: () => WizardStore | undefined; link: SeatLink; stateDir: () => string; log: Logger; now?: () => number;
  /** 步骤 4 副本: 入座前问一句本地有没有同 id 的非副本 room (有 = 拒), 成功后告诉它 (解冻离座过的副本)。 */
  replica?: () => { seatRefusal: (room: string, hubId?: string) => string | undefined; seated: (room: string, hubId: string) => void } | undefined;
}
export type NodeSeatResult = { ok: true; name: string; room: string; uid: string; renamed: boolean; hubId: string; localName: string } | { ok: false; status: number; code: string; reason: string };

const SEAT_TIMEOUT_MS = 15_000;
const idemOf = (t: number): string => `${t.toString(36)}-${randomBytes(4).toString("hex")}`;

export const createNodeSeat = (deps: NodeSeatDeps) => {
  const now = deps.now ?? Date.now;
  const seat = async (ask: string, room: string): Promise<NodeSeatResult> => {
    const wizards = deps.wizards();
    const name = ask.trim().replace(/^\./, "");
    if (!wizards) return { ok: false, status: 503, code: "not-ready", reason: "名册还没就绪" };
    if (!name || !room.trim()) return { ok: false, status: 400, code: "bad-request", reason: "用法: corps seat <成员名> <中枢 room id>" };
    const rec = wizards.byName(name);
    const refusal = localSeatRefusal(rec, name);
    if (refusal) return { ok: false, status: rec ? 409 : 404, code: "not-seatable", reason: refusal };
    const st = deps.link.status();
    const conflict = deps.replica?.()?.seatRefusal(room.trim(), st.hubId);
    if (conflict) return { ok: false, status: 409, code: "room-refused", reason: conflict };
    if (st.state !== "up") return { ok: false, status: 409, code: "link-down", reason: `节点没连上中枢 (链路 ${st.state}) —— 先 corps attach, 用 corps status 看 nodeLink` };
    // avoid = 本机别的身份已占的名字: 中枢挑名时一并避开, 节点就地改名才不会再撞出第二个 -N。
    const avoid = [...new Set(wizards.all().filter((w) => w.target !== rec!.target && w.name && foldName(w.name) !== foldName(rec!.name)).map((w) => w.name))];
    const r = await deps.link.request({
      type: "seat.req", idem: idemOf(now()), uid: rec!.uid, name: rec!.name, room: room.trim(),
      ...(rec!.description ? { description: rec!.description } : {}), ...(rec!.tier ? { tier: rec!.tier } : {}), avoid,
    }, SEAT_TIMEOUT_MS);
    if (!r.ok) return { ok: false, status: 504, code: "link-error", reason: r.reason };
    const f = r.frame;
    if (f.type === "error") return { ok: false, status: 502, code: String(f.code ?? "error"), reason: String(f.reason ?? "中枢回了 error") };
    if (f.type !== "seat.res") return { ok: false, status: 502, code: "bad-reply", reason: `中枢回了 ${String(f.type)} 而不是 seat.res` };
    if (f.ok !== true) return { ok: false, status: 409, code: String(f.code ?? "refused"), reason: String(f.reason ?? "中枢拒绝入座") };
    const hubName = String(f.name ?? "");
    const hubId = st.hubId ?? "";
    // 中枢定名: 本地照改 (不换会话键); 落定的若仍与中枢不同 (本地刚好有人抢了这个名) 如实报出, 不静默。
    const localName = hubName && foldName(hubName) !== foldName(rec!.name) ? wizards.rename(rec!.target, hubName) : rec!.name;
    if (foldName(localName) !== foldName(hubName)) deps.log.warn({ uid: rec!.uid, hubName, localName }, "node seat: 本地改名没落到中枢定的名字");
    try { writeNodeSeats(deps.stateDir(), recordSeat(readNodeSeats(deps.stateDir()), { uid: rec!.uid!, hubId, name: hubName, room: String(f.room ?? room), at: now() })); }
    catch (e) { deps.log.warn({ err: (e as Error).message }, "node seat: node-seats.json 写不进去 (中枢已入座)"); }
    deps.replica?.()?.seated(String(f.room ?? room), hubId);
    deps.log.info({ uid: rec!.uid, room, hubName, localName, renamed: f.renamed === true }, "node seat: 已入座");
    return { ok: true, name: hubName, room: String(f.room ?? room), uid: rec!.uid!, renamed: f.renamed === true, hubId, localName };
  };
  /** hello 的预登记载荷 (§8.9-1): 按 autoSeat 列出自由成员; avoid = 本机其余身份 (分身 / .me …) 的名字, 中枢挑名时避开。
   *  false / 名册没就绪 = 不带 seatable (中枢照旧, 也不清它那边的标记 —— 老节点同形)。 */
  const helloSeatable = (autoSeat: AutoSeat): { seatable: SeatableEntry[]; avoid: string[] } | undefined => {
    const wizards = deps.wizards();
    if (!wizards) return undefined;
    // 关掉 = 报空表 (不是不带): 新中枢据此清掉以前报过的 seatable 标记, 主人点名不再自动入座; 老中枢忽略这个字段。
    if (autoSeat === false) return { seatable: [], avoid: [] };
    const seatable = seatableOf(wizards.all(), autoSeat, foldName);
    const listed = new Set(seatable.map((e) => e.uid));
    const avoid = [...new Set(wizards.all().filter((w) => w.name && !listed.has(w.uid ?? "")).map((w) => w.name))];
    return { seatable, avoid };
  };
  /** hello ack 的 seatable: 中枢定的名字与本地不同就就地改名 (不换会话键), 与 seat.res renamed 同效。回改了名的几个。 */
  const applySeatable = (ans: unknown): Array<{ uid: string; from: string; to: string }> => {
    const wizards = deps.wizards();
    if (!wizards || !Array.isArray(ans)) return [];
    return ans.flatMap((x): Array<{ uid: string; from: string; to: string }> => {
      const r = (x ?? {}) as Record<string, unknown>;
      const rec = typeof r.uid === "string" ? wizards.byUid(r.uid) : undefined;
      const hubName = typeof r.name === "string" ? r.name : "";
      if (!rec || rec.node || !hubName || foldName(hubName) === foldName(rec.name)) return [];
      try {
        const to = wizards.rename(rec.target, hubName);
        if (foldName(to) !== foldName(hubName)) deps.log.warn({ uid: rec.uid, hubName, localName: to }, "node seat: 预登记改名没落到中枢定的名字");
        return [{ uid: rec.uid!, from: rec.name, to }];
      } catch (e) { deps.log.warn({ uid: rec.uid, hubName, err: (e as Error).message }, "node seat: 预登记改名失败"); return []; }
    });
  };
  return { seat, helloSeatable, applySeatable };
};

// ── 节点侧: 在座表以中枢为准 + seat.decline (§8.9-3 / s4) ──────────────────

export interface SeatAuthorityDeps {
  stateDir: () => string;
  wizards: () => WizardStore | undefined;
  /** 副本表的入座判定 (seatRefusal: 本地同 id 非副本 / 属另一个中枢的副本 = 拒) 与解冻 (seated)。 */
  replica: () => { seatRefusal: (room: string, hubId?: string) => string | undefined; seated: (room: string, hubId: string) => void } | undefined;
  /** 上行队列 (node-outbox.ts): seat.decline 先落盘再发, 带 idem; 回答经 onAnswer 回来。 */
  uplink: {
    submit: (frame: Record<string, unknown>) => { idem: string };
    pending: () => readonly { idem: string; frame: Record<string, unknown> }[];
    onAnswer: (fn: (e: { idem: string; frame: Record<string, unknown> }, answer: Record<string, unknown>) => void) => void;
  };
  log: Logger;
  now?: () => number;
}

const DECLINE_COOLDOWN_MS = 60_000;

export const createSeatAuthority = (deps: SeatAuthorityDeps) => {
  const now = deps.now ?? Date.now;
  const keyOf = (uid: string, room?: string): string => `${uid}|${room ?? "*"}`;
  /** 已提交、还没结掉的 decline (含已 ack 但中枢的 seats 还没跟上的 local-room): 同一个不重复进队列。启动时从队列里未回答的重建。 */
  const open = new Set(deps.uplink.pending().filter((e) => e.frame.type === "seat.decline" && typeof e.frame.uid === "string")
    .map((e) => keyOf(e.frame.uid as string, typeof e.frame.room === "string" ? e.frame.room : undefined)));
  const read = (): NodeSeats => readNodeSeats(deps.stateDir());
  const save = (t: NodeSeats): void => {
    try { writeNodeSeats(deps.stateDir(), t); } catch (e) { deps.log.warn({ err: (e as Error).message }, "node seat: node-seats.json 写不进去"); }
  };

  /** 中枢写失败 (write-failed) 之后的冷却: 不当可重试错误留在队头 (那会堵住整条 write lane, 远端成员的 say / reply 全排在后面),
   *  结掉这一条, 冷却过后由下一次扫描 / 下一份 seats 重新提交。 */
  const cooldown = new Map<string, number>();
  const decline = (uid: string, room: string | undefined, why: DeclineWhy, reason: string): void => {
    const k = keyOf(uid, room);
    if (open.has(k) || (cooldown.get(k) ?? 0) > now()) return;
    cooldown.delete(k);
    try { deps.uplink.submit({ type: "seat.decline", uid, ...(room ? { room } : {}), why, reason }); } catch (e) {
      deps.log.warn({ uid, room, why, err: (e as Error).message }, "node seat: seat.decline 进不了上行队列");
      return;
    }
    open.add(k);
    deps.log.info({ uid, room, why, reason }, "node seat: 发 seat.decline");
  };

  deps.uplink.onAnswer((e, a) => {
    if (e.frame.type !== "seat.decline" || typeof e.frame.uid !== "string") return;
    const uid = e.frame.uid;
    const room = typeof e.frame.room === "string" ? e.frame.room : undefined;
    const settled = a.type === "ack" || (a.type === "error" && a.local !== true && a.retry !== true);
    if (!settled) { open.delete(keyOf(uid, room)); return; } // 本地放弃 / 换中枢 / detach: 下一次扫到照样再发
    if (a.type === "error" && a.code === "write-failed") { // 中枢那边没写成: 冷却后再发, 座位照留
      open.delete(keyOf(uid, room));
      cooldown.set(keyOf(uid, room), now() + DECLINE_COOLDOWN_MS);
      deps.log.warn({ uid, room, reason: a.reason }, "node seat: 中枢没写成 seat.decline, 冷却后再发");
      return;
    }
    if (a.type === "error") deps.log.warn({ uid, room, code: a.code, reason: a.reason }, "node seat: 中枢拒了 seat.decline");
    if (room) return; // local-room: 等下一份 seats 不再列它时才撤 (applySeats)
    open.delete(keyOf(uid));
    // retired: 中枢已离座删记录 (或根本不认这个 uid) —— 本地去掉它。期间又重新入座回来的 (不再退役) 不动。
    const w = deps.wizards();
    if (w && !retireReason(w.byUid(uid))) return;
    const t = read();
    if (!t[uid]) return;
    const { [uid]: _gone, ...rest } = t;
    save(rest);
    deps.log.info({ uid }, "node seat: 退役成员已从座位表去掉");
  });

  /** 一帧 rows 的 seats (since = 这次 pull 发出的时刻): 按中枢重写本中枢名下的座位; 新座位解冻副本 (下一轮游标带上, n=0 从头拉);
   *  本地有同 id 非副本 room 的座位发 seat.decline。帧里没有 seats (老中枢) = 不动。回有没有改表 (测试用)。 */
  const applySeats = (hubId: string, raw: unknown, since: number): boolean => {
    const seats = parseHubSeats(raw);
    if (!seats) return false;
    const rep = deps.replica();
    const t = read();
    const r = reconcileSeats(t, { hubId, seats, at: now(), since, refuse: (room) => rep?.seatRefusal(room, hubId) });
    const changed = !sameSeats(t, r.table);
    if (changed) save(r.table);
    for (const x of r.added) rep?.seated(x.room, hubId);
    for (const x of r.declines) decline(x.uid, x.room, "local-room", x.reason);
    // 中枢不再列的 local-room decline: 结掉了, 撤标记 (之后再列 = 又入座了, 再拒一次)。
    const queued = new Set(deps.uplink.pending().filter((e) => e.frame.type === "seat.decline" && typeof e.frame.room === "string").map((e) => keyOf(String(e.frame.uid), e.frame.room as string)));
    const still = new Set(r.declines.map((x) => keyOf(x.uid, x.room)));
    for (const k of [...open]) if (!k.endsWith("|*") && !still.has(k) && !queued.has(k)) open.delete(k);
    if (r.added.length || r.removed.length) deps.log.info({ hubId, added: r.added, removed: r.removed }, "node seat: 在座表按中枢改了");
    return changed;
  };

  /** 扫本中枢名下的座位: 已在本机退役的发 seat.decline (retired, 不带 room = 全部); 回还活着的 uid (busy 快照只报它们)。
   *  名册没就绪时不判 (否则把全部座位当退役)。断链时不扫 (busy 那一拍只在链路 up 时跑), 恢复后第一拍补发。 */
  const sweep = (hubId: string): string[] => {
    const uids = Object.entries(read()).filter(([, s]) => s.hubId === hubId).map(([uid]) => uid);
    const w = deps.wizards();
    if (!w) return uids;
    return uids.filter((uid) => {
      const why = retireReason(w.byUid(uid));
      if (why) decline(uid, undefined, "retired", why);
      return !why;
    });
  };

  return { applySeats, sweep, open: (): number => open.size };
};
export type SeatAuthority = ReturnType<typeof createSeatAuthority>;
