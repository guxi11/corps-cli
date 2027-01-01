// duty 逾期扫描: 把 shared/room-overdue 的判定落成账本行 (全经 hub.append, 过 judge)。
//   remind → trigger 行唤醒处理人 (hub 的 scanOwed 认 trigger 的 re, 它必须交代);
//   group  → 逾期 room 里记一行 system (去重用), 非绑定 room 再往处理人 (退到提问者) 的 home 群
//            写一行 system 让人看见。两条都不带 to: wakeTargets 对 system 行不唤醒任何人。
//   人名下的 duty (wizard 的 need / 点名人的 ask): 叫不醒人, 只有 group 一级 —— 话直接对人说「⏰ 第 k 次:
//   人 有一条 .wizard 的提问 N 分钟没回」; 到 groupMs 落第 1 行, 之后间隔按 backoff 翻倍再落, 最多
//   humanMaxReminds 次 (人 / 提问者一句新话即清零), 每行标第几次, 最后一次写明「之后不再提醒」。
//   处理人正忙 (跑着这一轮 / 停在审批框上) 就这一轮不催: 提醒要贴进它的会话, 忙时的提醒只会排队变味。
//   球在别处 (holder 最后一句是 need 且对方还没回 / 前置 after 未满足) 不发 remind, group 照旧;
//   催了 maxReminds 次只换来 progress → 不再唤醒, 落一次 group「球可能不在 .X 手里」, 间隔按 backoff 翻倍。
//   死叶子 (走到这里的叶子 duty, 处理人没在跑、没有待投递的唤醒、没有指向它的定时任务 —— 这笔账不会自己动):
//   不等 remindMin, 空闲满 deadLeafMin 就催它的处理人一次 (冷 pane 的 trigger 行粘贴即复活); 催后回常规退避。
//   下游还挂着未关的 duty 时先催下游 (递归式, 只催叶子), 下游都关了才催上游。
//   会话停在 CLI 报错上 (stallOf, shared/cli-stall.ts): 可重试的 → resumeMin 后一条 stall-resume trigger 叫它接着干 (有界: resumeMax);
//   额度 / 登录 / 认不出的 → 不催, 落一行「停住了」(这一段停顿一行)。报错行不计会话活动。
//   判忙但工具调用悬着、transcript 静默过 hungToolMin → 一行「疑似挂死」(不唤醒、不打断)。
// 不自动 canceled —— 完成只认显式关账。
import type { Logger } from "pino";
import { baseOfKey } from "../shared/session-label.js";
import { DAEMON, holderOf, isBoundRoom, openDuties, type Draft, type JudgeCtx, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { blockedSysOf, buildClosedDone, buildDependencyLeaf, buildDescendantActivity, buildHasChildren, buildOpenChildDuties, groupSysOf, hungOverdue, hungSysOf, overdueDue, parkedOverdue, zombieSysOf, type HolderDriven, type OverdueHit, type ParkKind, STATUS_GUIDE, SYS_OVERDUE_GROUP, SETTLED_REMIND_TEXT, DEAD_LEAF_REMIND_TEXT, SYS_OVERDUE_REMIND, SYS_STALL_RESUME } from "../shared/room-overdue.js";
import { stallHint, type SessionStall } from "../shared/cli-stall.js";
import { humanRemindText } from "../shared/human-ask.js";
import { overdueOwnerRoom } from "../shared/external.js";
import { SYSTEM_HEAD } from "../shared/brand-ids.js";

export interface OverdueDeps {
  log?: Logger;
  now: () => number;
  /** 分钟; 0 = 关该级。每次扫描现读 (hot)。 */
  thresholds: () => { remindMin: number; groupMin: number; backoff?: number; maxReminds?: number; humanMaxReminds?: number; humanCloseMin?: number; zombieMin?: number; resumeMin?: number; resumeMax?: number; hungToolMin?: number; deadLeafMin?: number };
  rooms: () => readonly string[];
  stateOf: (room: string) => RoomState | undefined;
  append: (room: string, d: Draft, extra?: Partial<JudgeCtx>) => Verdict;
  wizardOf: (uid: string) => { target: string; name: string } | undefined;
  nameOf: (w: Who) => string;
  roomLabel: (room: string) => string;
  /** 提问者是外部调用方 (ext:<名>) → 它的名字与 owner (归属 room id): 升级行改发 owner room,
   *  不发接待 wizard 的 home。缺省 = 没有外部调用方。 */
  externalOf?: (w: Who) => { name: string; owner: string } | undefined;
  /** 每轮扫描开头调一次, 返回「处理人有没有东西会让它动」的快照判定 (待投递的唤醒 / 指向它的定时任务; 忙不在此列, 由 isBusy 另判)。
   *  false 的叶子 duty 按 `deadLeafMin` 的短宽限即催, 不等 remindMin。缺省 = 不判死叶子 (单测 / 只读部署)。 */
  driven?: () => HolderDriven;
  /** 死叶子早催 (hit.dead) 落行前再问: 处理人是不是在等一个还活着的 CLI 后台任务 (daemon/bg-lost.ts `waiting`) ——
   *  是就这一拍不早催, CLI 的完成通知会叫醒它; 常规阈值的提醒不问它。缺省 = 不认后台任务。 */
  bgWaiting?: (uid: string) => Promise<boolean> | boolean;
  /** 处理人这一轮还在跑 / 停在审批框上 (isBusy 把 parked 也算忙): 忙就不催, 等它闲下来。
   *  缺省 = 都不忙 (单测 / 只读部署)。 */
  isBusy?: (uid: string) => Promise<boolean> | boolean;
  /** 处理人 session log 里最后一次活动的时刻 (epoch ms: transcript 最新记录; 在飞工具调用视为此刻)。
   *  账本上没新行不代表没在干活 —— 长 turn 里工具调用一直在写 transcript, 催办计时先看它。
   *  缺省 = 不看 session log, 退回账本口径。 */
  sessionActiveAt?: (uid: string) => Promise<number> | number;
  /** 处理人停在审批卡上 (等人点卡; true / "card") 或 CLI 自己的确认框上 ("prompt", 要去它的终端按): 它不是「在干活」, 却因为算忙而被逾期扫描整条跳过 ——
   *  一张卡挂一天也永远不会有任何提醒。这类 holder 由 parkedOverdue 补一次 group 行 (不唤醒)。 */
  isParked?: (uid: string) => Promise<ParkKind | boolean> | ParkKind | boolean;
  /** 处理人与提问者都没有 home 群时的回落 (= cfg.defaultChat): 非绑定 room 的升级行发这里,
   *  否则人永远看不见。缺省 = 只记账本。 */
  defaultChat?: () => string;
  /** 处理人会话停在 CLI 报错上 (transcript 最新对话记录是报错行)。缺省 = 都没停 (不续跑也不停催, 旧行为)。 */
  stallOf?: (uid: string) => Promise<SessionStall | undefined> | SessionStall | undefined;
  /** 判忙且工具调用悬着 (不在审批卡 / 确认框上) 时, transcript 最后一条记录的时刻; 0 = 不是这种状态。缺省 = 不查挂死。 */
  hungSince?: (uid: string) => Promise<number> | number;
  /** 引导化身 / 未绑定幽灵房里的 wizard: 不催、不收账 (收了会唤醒引导重问)。缺省 = 都不豁免。 */
  quietWizard?: (uid: string, room: string) => boolean;
}

const mins = (ms: number): number => Math.floor(ms / 60_000);
/** 报错原文进正文: 一行, 再截短 (人面只要认得出是哪种报错)。 */
const quoteErr = (st: SessionStall): string => "「" + (st.text.length > 80 ? st.text.slice(0, 80) + "…" : st.text) + "」";

export const createOverdueScan = (p: OverdueDeps): { scan: () => Promise<{ remind: number; group: number; mirrored: number }> } => {
  const homeOf = (w: Who): string | undefined => {
    if (w.kind !== "wizard") return undefined;
    const t = p.wizardOf(w.id)?.target;
    const base = t ? baseOfKey(t) : undefined;
    const s = base ? p.stateOf(base) : undefined;
    return base && s && isBoundRoom(base) ? base : undefined;
  };
  /** 兜底: 配置的默认聊天, 只在它确实是已有账本的绑定 room 时用。 */
  const defaultRoomOf = (): string | undefined => {
    const c = (p.defaultChat?.() ?? "").trim();
    if (!c || !isBoundRoom(c)) return undefined;
    return p.stateOf(c) ? c : undefined;
  };

  type Out = { remind: number; group: number; mirrored: number; closed?: number };
  const act = (room: string, s: RoomState, { duty, holder, level, idleMs, exhausted, final, reminds, parked, zombie, settled, stall, blocked, hung, dead }: OverdueHit, out: Out): void => {
    const holderName = p.nameOf(holder), askerName = p.nameOf(duty.asker), n = mins(idleMs);
    const humanText = (where?: string): string => humanRemindText({
      holder: holderName, asker: askerName, msg: duty.msg, text: s.byId.get(duty.msg)?.text ?? "", minutes: n, reminds: reminds ?? 1, final, where,
    });
    if (level === "remind") {
      // 不走唤醒预算 (照 room-hub reconcileAfter): 预算用尽时 trigger 照写但 wake=[], 去重又认它给过 —— 提醒就静默丢了。
      const v = p.append(room, {
        author: DAEMON, kind: "trigger", origin: "daemon", sys: SYS_OVERDUE_REMIND, to: [holder], re: [duty.msg],
        text: settled ? SETTLED_REMIND_TEXT(duty.msg) : dead ? DEAD_LEAF_REMIND_TEXT(duty.msg, n) : `${SYSTEM_HEAD}${duty.msg} 已 ${n} 分钟没有动静 (你的会话与账本都静默) —— ${STATUS_GUIDE}`,
      }, { budget: Number.MAX_SAFE_INTEGER });
      if (v.ok) out.remind++; else p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: remind 写入被拒");
      return;
    }
    // 停在可重试的 CLI 报错上: 叫它接着干 (trigger, 唤醒处理人; 同 remind 不走唤醒预算)。
    if (level === "resume" && stall) {
      const v = p.append(room, {
        author: DAEMON, kind: "trigger", origin: "daemon", sys: SYS_STALL_RESUME, to: [holder], re: [duty.msg],
        text: `${SYSTEM_HEAD}上一轮被 CLI 报错打断 (${quoteErr(stall)}), ${duty.msg} 还没交代 —— continue: 从中断处接着做完未完成的工作, 做完用 chat_reply 交代 (第 ${(reminds ?? 0) + 1} 次自动续跑)`,
      }, { budget: Number.MAX_SAFE_INTEGER });
      if (v.ok) out.remind++; else p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: stall-resume 写入被拒");
      return;
    }
    // 人名下的账提醒到顶、宽限也过完: 收账 (B1)。人一直不说话, 这条账不能永远开着 ——
    // daemon 写 canceled, **唤醒提问的 wizard** (球回到它手里: 改派 / 换人问 / 自己做完)。
    if (level === "close") {
      const v = p.append(room, {
        author: DAEMON, kind: "reply", re: [duty.msg], status: "canceled", statusGiven: true, origin: "daemon", sys: "human-timeout",
        text: `${SYSTEM_HEAD}收掉一条等人无果的账: ${askerName} 问 ${holderName} 的 ${duty.msg} 已提醒 ${reminds ?? 0} 次、${n} 分钟没有回应, 不再挂着; ${askerName} 请自行推进或重新确认。`,
      });
      if (v.ok) out.closed = (out.closed ?? 0) + 1; else p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: 人名下 duty 自动收账被拒");
      return;
    }
    // 人名下的账: 叫不醒人, 话直接对人说 (镜像进企微); 非绑定 room 的转 home 群见下。
    const human = holder.kind === "human";
    const stuckText = (where: string): string => stall
      ? `${SYSTEM_HEAD}⛔ ${holderName} 停在 CLI 报错上 (${duty.msg}, 来自 ${askerName}${where}): ${quoteErr(stall)} —— ${stallHint(stall.kind)}; daemon 不再催它`
      : "";
    const hungText = (where: string): string =>
      `${SYSTEM_HEAD}⏰ ${holderName} 的一个工具调用已 ${n} 分钟没有结果 (${duty.msg}, 来自 ${askerName}${where}) —— 疑似挂死; 确认它卡住了就 stop_wizard 打断, 或去它的终端看 (窗口名 ${holderName})`;
    const resumeSpentText = (where: string): string => stall
      ? `${SYSTEM_HEAD}⏰ ${holderName} 名下 ${duty.msg} (来自 ${askerName}${where}) 已自动续跑 / 提醒 ${reminds ?? 0} 次仍停在 CLI 报错上: ${quoteErr(stall)}, 不再唤醒它`
      : "";
    const zombieText = (where: string): string =>
      `${SYSTEM_HEAD}🧟 疑似僵尸账: ${holderName} 名下 ${duty.msg} (来自 ${askerName}${where}) 已 ${n} 分钟没有任何活动 —— 处理人一直没回, 提问方 / host 可对它 chat_reply canceled, 或 corps rooms gc 收掉`;
    const v = p.append(room, {
      author: DAEMON, kind: "system", origin: "daemon", sys: zombie ? zombieSysOf(holder.id) : blocked ? blockedSysOf(holder.id) : hung ? hungSysOf(holder.id) : groupSysOf(holder.id), re: [duty.msg],
      text: human ? humanText()
        : zombie ? zombieText("")
        : blocked ? stuckText("")
        : hung ? hungText("")
        : exhausted && stall ? resumeSpentText("")
        : parked === "prompt" ? `${SYSTEM_HEAD}⏰ ${holderName} 停在一个确认框上 (${duty.msg}, 来自 ${askerName}) 已 ${n} 分钟没有进展 —— 它的终端窗口 (窗口名 ${holderName}) 在等人选「是 / 否」, 没人选它就永远不动`
        : parked ? `${SYSTEM_HEAD}⏰ ${holderName} 停在审批卡上 (${duty.msg}, 来自 ${askerName}) 已 ${n} 分钟没有进展 —— 卡在等人点同意/拒绝, 没人点它就永远不动`
        : exhausted ? `${SYSTEM_HEAD}⏰ 球可能不在 ${holderName} 手里: ${duty.msg} (来自 ${askerName}) 已提醒 ${reminds ?? 0} 次, 每次只回了 progress, ${n} 分钟没有实质进展`
        : `${SYSTEM_HEAD}⏰ ${holderName} 名下 ${duty.msg} (来自 ${askerName}) 已 ${n} 分钟没有动静`,
    });
    if (!v.ok) { p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: group 记录被拒"); return; }
    out.group++;
    if (isBoundRoom(room)) return; // 本身就镜像进企微
    // 外部调用方问的活: 逾期升级发到它自己的 owner room, 不发接待 wizard 的 home —— 那边是
    // 它服务的人的群, 不该被外部请求的进度刷屏, 而且 owner 才是该决定「还做不做」的人。
    const ext = p.externalOf?.(duty.asker);
    if (ext) {
      const owner = overdueOwnerRoom(ext.owner, isBoundRoom);
      if (!owner) {
        p.log?.warn({ room, msg: duty.msg, principal: ext.name, owner: ext.owner }, "overdue: 外部调用方的 owner 不是绑定 room, 只记账本");
        return;
      }
      try {
        const m = p.append(owner, {
          author: DAEMON, kind: "system", origin: "daemon", sys: SYS_OVERDUE_GROUP,
          text: `${SYSTEM_HEAD}⏰ 外部调用方 ${ext.name} 的请求 ${duty.msg} 已 ${n} 分钟没回 (接待 ${holderName}, 在 ${p.roomLabel(room)})`,
        });
        if (m.ok) out.mirrored++; else p.log?.warn({ owner, msg: duty.msg, reason: m.reason }, "overdue: owner room 通知被拒");
      } catch (e) { p.log?.warn({ owner, msg: duty.msg, err: (e as Error).message }, "overdue: owner room 通知失败 (不补发)"); }
      return;
    }
    const home = homeOf(holder) ?? homeOf(duty.asker) ?? defaultRoomOf();
    if (!home) { p.log?.info({ room, msg: duty.msg }, "overdue: 处理人与提问者都没有绑定的 home 群, 只记账本"); return; }
    // 取舍: 上面的 room 内记录已落盘 (去重靠它), home 通知失败 / 抛错就不补发 —— 宁可漏一次通知, 也不重复刷群。
    try {
      const m = p.append(home, {
        author: DAEMON, kind: "system", origin: "daemon", sys: SYS_OVERDUE_GROUP,
        text: human ? humanText(p.roomLabel(room))
          : zombie ? zombieText(", 在 " + p.roomLabel(room))
          : blocked ? stuckText(", 在 " + p.roomLabel(room))
          : hung ? hungText(", 在 " + p.roomLabel(room))
          : exhausted && stall ? resumeSpentText(", 在 " + p.roomLabel(room))
          : parked === "prompt" ? `${SYSTEM_HEAD}⏰ ${holderName} 停在一个确认框上 (${duty.msg}, 来自 ${askerName}, 在 ${p.roomLabel(room)}) 已 ${n} 分钟没有进展 —— 它的终端窗口 (窗口名 ${holderName}) 在等人选「是 / 否」`
          : parked ? `${SYSTEM_HEAD}⏰ ${holderName} 停在审批卡上 (${duty.msg}, 来自 ${askerName}, 在 ${p.roomLabel(room)}) 已 ${n} 分钟没有进展 —— 卡在等人点卡`
          : exhausted ? `${SYSTEM_HEAD}⏰ 球可能不在 ${holderName} 手里: ${duty.msg} (来自 ${askerName}, 在 ${p.roomLabel(room)}) 已提醒 ${reminds ?? 0} 次, 每次只回了 progress, ${n} 分钟没有实质进展`
          : `${SYSTEM_HEAD}⏰ ${holderName} 名下 ${duty.msg} (来自 ${askerName}, 在 ${p.roomLabel(room)}) 已 ${n} 分钟没有动静`,
      });
      if (m.ok) out.mirrored++; else p.log?.warn({ home, msg: duty.msg, reason: m.reason }, "overdue: home 群通知被拒");
    } catch (e) { p.log?.warn({ home, msg: duty.msg, err: (e as Error).message }, "overdue: home 群通知失败 (不补发)"); }
  };

  let running = false; // 上一轮还没跑完 (探 pane 慢) 就跳过这一拍
  const scan = async (): Promise<Out> => {
    const c = p.thresholds();
    const msOf = (m: number | undefined): number | undefined => (m !== undefined ? m * 60_000 : undefined);
    const o = { remindMs: c.remindMin * 60_000, groupMs: c.groupMin * 60_000, backoff: c.backoff, maxReminds: c.maxReminds, humanMaxReminds: c.humanMaxReminds, humanCloseMs: msOf(c.humanCloseMin), zombieMs: msOf(c.zombieMin), resumeMs: msOf(c.resumeMin), resumeMax: c.resumeMax, hungMs: msOf(c.hungToolMin), deadLeafMs: msOf(c.deadLeafMin) };
    const out: Out = { remind: 0, group: 0, mirrored: 0 };
    if (o.remindMs <= 0 && o.groupMs <= 0 && !((o.deadLeafMs ?? 0) > 0)) return out;
    // 探忙要 await 探 pane, 一轮可能越过下个节拍: 串行化, 不并发写提醒。
    if (running) return out;
    running = true;
    try {
      const now = p.now();
      const states = p.rooms().flatMap((room): Array<[string, RoomState]> => {
        try { const s = p.stateOf(room); return s ? [[room, s]] : []; } catch { return []; } // 坏 room 跳过
      });
      // 血缘索引每轮跨所有 room 建一次: 子件常在另一个 room (dm / adhoc) 里干活。
      const all = states.map(([, s]) => s);
      const known = (uid: string): boolean => !!p.wizardOf(uid);
      const descendant = buildDescendantActivity(all);
      const openChild = buildOpenChildDuties(all, known);
      const closedDone = buildClosedDone(all);
      const depLeaf = buildDependencyLeaf(all, known, closedDone);
      const hasChild = buildHasChildren(all);
      const driven = (o.deadLeafMs ?? 0) > 0 ? p.driven?.() : undefined; // 关了 / 没接线就不判死叶子
      // 忙不忙按 uid 缓存一轮 (同一处理者的多条 duty 只探一次 pane)。
      const busyCache = new Map<string, boolean>();
      const busyOf = async (uid: string): Promise<boolean> => {
        if (!p.isBusy) return false;
        const hit = busyCache.get(uid);
        if (hit !== undefined) return hit;
        let busy = false;
        try { busy = await p.isBusy(uid); } catch { busy = true; } // 探不出来就当忙: 宁可这一轮不催
        busyCache.set(uid, busy);
        return busy;
      };
      const parkedCache = new Map<string, ParkKind | false>();
      const parkedOf = async (uid: string): Promise<ParkKind | false> => {
        if (!p.isParked) return false;
        const hit = parkedCache.get(uid);
        if (hit !== undefined) return hit;
        let parked: ParkKind | false = false;
        try { const v = await p.isParked(uid); parked = v === true ? "card" : v; } catch { parked = false; }
        parkedCache.set(uid, parked);
        return parked;
      };
      // session log 活动 (transcript 最新记录 / 在飞工具调用) 并入「最后活动」: 每个 wizard holder 一轮探一次,
      // 探不出来按 0 (退回账本口径); 时刻不晚于本轮 now。
      // 停在 CLI 报错上的会话: 活动改取报错前最后一次真活动 (stall.activeAt) —— 报错行 / 贴进去的提醒不算「在干活」。
      const activityCache = new Map<string, number>();
      const stallCache = new Map<string, SessionStall>();
      if (p.sessionActiveAt || p.stallOf) {
        const holders = new Set<string>();
        for (const [, s] of states) for (const d of openDuties(s)) { const h = holderOf(s, d); if (h?.kind === "wizard") holders.add(h.id); }
        await Promise.all([...holders].map(async (uid) => {
          let st: SessionStall | undefined;
          try { st = await p.stallOf?.(uid); } catch { st = undefined; } // 读不到 = 没停 (旧行为)
          if (st) stallCache.set(uid, st);
          try {
            const at = st ? st.activeAt : await p.sessionActiveAt?.(uid);
            if (typeof at === "number" && Number.isFinite(at) && at > 0) activityCache.set(uid, Math.min(at, now));
          } catch { /* 读不到 = 0 */ }
        }));
      }
      const sessionActivity = (uid: string): number => activityCache.get(uid) ?? 0;
      const stallOf = (uid: string): SessionStall | undefined => stallCache.get(uid);
      const bgWaitingOf = async (uid: string): Promise<boolean> => {
        try { return !!(await p.bgWaiting?.(uid)); } catch { return false; } // 判不出 = 不挡早催
      };
      for (const [room, s] of states) {
        for (const hit of overdueDue(s, now, o, known, descendant, openChild, closedDone, p.quietWizard, sessionActivity, depLeaf, stallOf, driven)) {
          // 忙 = 这一轮还在跑 / 停在审批框上: 不落提醒, 等它闲下来下一轮再判 (去重认账本, 不认内存)。
          if (await busyOf(hit.holder.id)) continue;
          if (hit.dead && await bgWaitingOf(hit.holder.id)) continue;
          // 一条 duty 一个 try: hub.append 遇损坏 room 的 state() 会直接抛, 一条坏的不饿死后面的。
          // 到这里 (remind) 它名下已没有开着的子件: 人话账而且派出过件 = 件都收齐了, 只差它自己 done。
          const settled = hit.level === "remind" && hit.duty.kind === "human" && hasChild(hit.duty.msg);
          try { act(room, s, settled ? { ...hit, settled } : hit, out); } catch (e) { p.log?.warn({ room, msg: hit.duty.msg, err: (e as Error).message }, "overdue: 单条处理失败, 跳过"); }
        }
      }
      // 停在审批卡上的 holder 不算「在干活」, 却因为忙被上面整条跳过 —— 一张卡挂一天也没人知道。
      // 这里补一次 group 行 (不唤醒; 去重与普通 group 行共用)。放在上面之后: 这一轮已经落过 group 的不重复。
      // 没有 isParked (单测 / 只读部署) 就整段跳过: 不为一段永远不触发的判定多付一轮 await。
      if (p.isParked) for (const [room, s] of states) {
        for (const hit of parkedOverdue(s, now, o, known, descendant, openChild, closedDone, depLeaf)) {
          const kind = await parkedOf(hit.holder.id);
          if (!kind) continue;
          try { act(room, s, { ...hit, parked: kind }, out); } catch (e) { p.log?.warn({ room, msg: hit.duty.msg, err: (e as Error).message }, "overdue: 停卡升级失败, 跳过"); }
        }
      }
      // 疑似挂死的工具调用: 判忙的 holder 上面整条跳过, 工具在飞时判忙 Esc / 长回合也不打断它 —— 这里只让人看见。
      if (p.hungSince) {
        const hungCache = new Map<string, number>();
        const hungOf = async (uid: string): Promise<number> => {
          const hit = hungCache.get(uid);
          if (hit !== undefined) return hit;
          let at = 0;
          try { at = await p.hungSince!(uid); } catch { at = 0; } // 探不出来 = 不报
          hungCache.set(uid, at);
          return at;
        };
        for (const [room, s] of states) {
          const holders = new Set(openDuties(s).flatMap((d) => { const h = holderOf(s, d); return h?.kind === "wizard" ? [h.id] : []; }));
          for (const uid of holders) await hungOf(uid);
          for (const hit of hungOverdue(s, now, o, (uid) => hungCache.get(uid) ?? 0, known, openChild, closedDone, depLeaf)) {
            try { act(room, s, hit, out); } catch (e) { p.log?.warn({ room, msg: hit.duty.msg, err: (e as Error).message }, "overdue: 挂死升级失败, 跳过"); }
          }
        }
      }
      if (out.remind || out.group || out.closed) p.log?.info(out, "overdue: 本轮逾期动作");
      return out;
    } finally { running = false; }
  };
  return { scan };
};
