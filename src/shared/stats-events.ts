// 账本落行 → 统计事件行 (r) 的纯翻译。daemon 在 hub 的存储口子上挂一个只读旁路, 把每次 append 的 ops 交给它:
// 停滞类 sys 行 (overdue-remind / overdue-group / undelivered / pane-revive) 记一条, 批量 seen (一次叫醒投成功)
// 记一条带延迟的 wake; 分派度量: 派出 duty 线程里处理人的第一行 (first-reply) / amend / 带 redo 的派活各记一条。
// 不复制正文; 失败 / 认不得的行都不产出, 绝不影响账本写入。
import { CLOSING, holderOf, openDuties, sameWho, SYS_PARENT_CANCELED, threadRoot, whoKey, type Duty, type MsgRow, type RoomOp, type RoomState, type Who } from "./room.js";
import { SYS_OVERDUE_BLOCKED, SYS_OVERDUE_GROUP, SYS_OVERDUE_HUNG, SYS_OVERDUE_REMIND, SYS_OVERDUE_ZOMBIE, SYS_STALL_RESUME } from "./room-overdue.js";

/** 带 holder uid 的「让人看见」类 sys (group / 僵尸 / 停住了 / 疑似挂死): stats 都记作 overdue-group。 */
const GROUP_LIKE = [SYS_OVERDUE_GROUP, SYS_OVERDUE_ZOMBIE, SYS_OVERDUE_BLOCKED, SYS_OVERDUE_HUNG] as const;
const groupLikeUid = (sys: string): string | undefined => {
  const base = GROUP_LIKE.find((b) => sys.startsWith(b + "@"));
  return base ? sys.slice(base.length + 1) : undefined;
};
import type { EventRow } from "./stats.js";

const wizardId = (w: Who | undefined): string | undefined => (w?.kind === "wizard" ? w.id : undefined);

/** 这条 sys 行说的是谁: remind / revive 看 to[0]; group / zombie 的 sys 里带 holder uid; undelivered 看它引用的那条 duty 现在的处理人。 */
const subjectOf = (prev: RoomState, row: MsgRow): string | undefined => {
  const sys = row.sys ?? "";
  const grouped = groupLikeUid(sys);
  if (grouped) return grouped;
  if (sys === SYS_OVERDUE_REMIND || sys === SYS_STALL_RESUME || sys === "pane-revive") return wizardId(row.to?.[0]);
  if (sys === "undelivered") {
    const duty = [...prev.duties.values()].find((d) => (row.re ?? []).includes(d.msg) && !d.closed);
    return duty ? wizardId(holderOf(prev, duty)) : undefined;
  }
  return undefined;
};

const STALL_SYS = new Set([SYS_OVERDUE_REMIND, SYS_OVERDUE_GROUP, "undelivered", "pane-revive"]);

/** 行 m 是否落在 duty d 的线程里: 关了它, 或 re 直指 / 沿 re 链上溯到它 (与 judge 认关账同一条 threadRoot)。 */
const inThread = (s: RoomState, m: MsgRow, d: Duty): boolean =>
  (m.closes ?? []).includes(d.key) || (m.re ?? []).some((id) => id === d.msg || threadRoot(s, id, m.author) === d.msg);

/** 这行回复是处理人在哪些派出的 duty (ask / task, 不含自派步骤) 线程里写的**第一行** (progress / need / 任何 status 都算):
 *  每条一个 first-reply 事件, ms = 开账 → 这一行 (带 after 的也从开账算, 等前置的时间算在内)。 */
const firstReplies = (prev: RoomState, row: MsgRow): Duty[] => {
  if (row.kind !== "reply" || row.author.kind !== "wizard") return [];
  return openDuties(prev).filter((d) => (d.kind === "ask" || d.kind === "task") && !prev.byId.get(d.msg)?.self
    && sameWho(holderOf(prev, d), row.author) && inThread(prev, row, d)
    && !prev.msgs.some((m) => m.seq > d.seq && m.kind === "reply" && sameWho(m.author, row.author) && inThread(prev, m, d)));
};

/** 分派度量的事件 (first-reply / amend / redo); merge 不从账本来, 由集成脚本直接写日文件。 */
const dispatchEventsOf = (prev: RoomState, op: RoomOp, targetOf: (uid: string) => string | undefined): EventRow[] => {
  const who = (w: Who | undefined): { w?: string } => { const t = wizardId(w) ? targetOf(w!.id) : undefined; return t ? { w: t } : {}; };
  if (op.op === "amend") return [{ k: "r", t: op.at, e: "amend", ...who(op.by), room: prev.id, src: op.duty }];
  if (op.op !== "msg") return [];
  if ((op.kind === "ask" || op.kind === "task") && op.redo) return [{ k: "r", t: op.at, e: "redo", ...who(op.author), room: prev.id, src: op.redo }];
  return firstReplies(prev, op).map((d): EventRow => ({ k: "r", t: op.at, e: "first-reply", ...who(op.author), room: prev.id, src: d.msg, ms: Math.max(0, op.at - d.at) }));
};

/** prev = 这批 ops 落账之前的 room 状态 (没有 = 新建 room, 只可能是 open 行, 不产出)。 */
export const statEventsOfOps = (prev: RoomState | undefined, ops: readonly RoomOp[], targetOf: (uid: string) => string | undefined): EventRow[] => {
  if (!prev) return [];
  return [...stallEventsOf(prev, ops, targetOf), ...ops.flatMap((op) => dispatchEventsOf(prev, op, targetOf))];
};

const stallEventsOf = (prev: RoomState, ops: readonly RoomOp[], targetOf: (uid: string) => string | undefined): EventRow[] =>
  ops.flatMap((op): EventRow[] => {
    if (op.op === "msg" && op.sys) {
      // 自动续跑也是一次唤醒式提醒, 记作 overdue-remind; 停住了 / 疑似挂死与僵尸行一样记作 overdue-group。
      const base = groupLikeUid(op.sys) ? SYS_OVERDUE_GROUP
        : op.sys === SYS_STALL_RESUME ? SYS_OVERDUE_REMIND
        : op.sys;
      if (!STALL_SYS.has(base)) return [];
      const uid = subjectOf(prev, op);
      const w = uid ? targetOf(uid) : undefined;
      return [{ k: "r", t: op.at, e: base as EventRow["e"], ...(w ? { w } : {}), room: prev.id }];
    }
    if (op.op === "seen" && op.batch && op.who.kind === "wizard") {
      // 这一批里最早的那行 (游标之后、wake 里有它、seq ≤ 本次推到的位置) 落账 → 贴进输入框确认, 就是叫醒延迟。
      const cursor = prev.members.get(whoKey(op.who))?.seen ?? 0;
      const first = prev.msgs.filter((m) => m.seq > cursor && m.seq <= op.seq && m.wake.includes(op.who.id)).reduce<number | undefined>((a, m) => (a === undefined || m.at < a ? m.at : a), undefined);
      if (first === undefined || op.at < first) return [];
      const w = targetOf(op.who.id);
      return [{ k: "r", t: op.at, e: "wake", ...(w ? { w } : {}), room: prev.id, ms: op.at - first }];
    }
    return [];
  });

// ── 诊断埋点 (duty 评审 P0-④) ─────────────────────────────────────────

/** 一条唤醒了某成员的行属于哪一类 (只看行本身 + 它 re 的那一行, 不看正文): 把「被叫醒却什么也没写」的轮按触发来源分得开。
 *  trigger:<sys> / system:<sys> = daemon 行 (overdue-remind / after-wake / amended …); child-<status> = 它派出去的子件有了交代 (被答的行带 `for`);
 *  reply-<status> = 其余回复; ask / task = 派活; self-step = 自派步骤; human = 人话; parent-canceled = 上游取消的级联。 */
export const wakeSourceOf = (s: RoomState, row: MsgRow): string => {
  const sys = (row.sys ?? "").split("@")[0]!;
  switch (row.kind) {
    case "trigger": return sys ? "trigger:" + sys : "trigger";
    case "system": return sys ? "system:" + sys : "system";
    case "reply": {
      if (row.sys === SYS_PARENT_CANCELED) return "parent-canceled";
      const st = row.status ?? "reply";
      const child = !!(row.re ?? []).map((id) => s.byId.get(id)).find((r) => r?.for);
      return CLOSING.has(st as never) && child ? "child-" + st : st === "reply" ? "reply" : "reply-" + st;
    }
    case "ask": case "task": return row.self ? "self-step" : row.kind;
    default: return row.author.kind === "human" ? "human" : row.kind;
  }
};

/** 一个被唤醒的轮收口时的事件行: src = 触发行来源类 (去重排序, 最多 4 类), n = 这一轮它写了几行账本 (0 = 被叫醒却没落任何行)。 */
export const wakeTurnEvent = (at: number, target: string | undefined, room: string | undefined, sources: readonly string[], wrote: number): EventRow => {
  const uniq = [...new Set(sources)].sort();
  return { k: "r", t: at, e: "wake-turn", ...(target ? { w: target } : {}), ...(room ? { room } : {}),
    src: uniq.length > 4 ? uniq.slice(0, 4).join("+") + "+…" : uniq.join("+") || "unknown", n: wrote };
};
