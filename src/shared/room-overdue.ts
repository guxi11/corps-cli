// duty 逾期 (纯函数): 未关的 duty 距「最后一次活动」多久了, 该给哪一级提醒。
// 计时与去重都按 **holder** 算 (`ask to:[B,C]` 是 msg@B / msg@C 两条 duty): 活动 = 该 holder 自己写的行
// + 提问者对这条 msg 的补充 + 一次转交 (move) + (host 槽位) 当前 host 入座; daemon 自己的提醒不算,
// 否则一次提醒就把后面的升级压没了。处理人 chat_reply progress 一句就重新计时。
// remind 去重: 最后活动之后已有 `sys:overdue-remind` 且 `to` 含这个 holder 的行。
// group 去重: 最后活动之后已有 `sys:overdue-group@<holderUid>` 的行; 且必须等 remind 真的送到
// (holder 的 seen 游标越过那条 trigger) —— 否则处理人在跑长 turn、提醒还没投递, 群里就先说「没有动静」了。
// 无主的 duty (holder 已不是成员 / 名册上查无此人) 直接跳过: 它归 watchdog 的 canceled 路径收尾。
// 人名下的 duty (wizard 的 need / 点名人的 ask) 叫不醒人: 不发 remind, 到 groupMs 在群里让人看见一行, 之后按
// `backoff` 把间隔翻倍 (groupMs, groupMs×backoff, groupMs×backoff² …) 再提醒, 每次的间隔按距**上一条提醒行**
// 计时 (久无活动不会几轮扫描内连发), 最多 `humanMaxReminds` 次 (缺省 3, 0 = 不设上限), 每行标「第 k 次」;
// 只落 system 行, 不带 to、不唤醒谁。
// 计数按「自最后一次活动以来已落了几行」算, 人自己 / 提问者的一句新话 (lastActivity 前移) 就把它清零 ——
// 不按「给过就不再给」判, 否则人不说话就永远只提醒一次。
// 提问的 wizard 已不在 room 里就不催了。反过来, wizard 名下那条若它最后一句是 need、而它那句 need
// 在人名下开的账还开着 —— 球在人那边, 不对这个 wizard 计逾期。
// 派出去的子件也算 holder 的活动: duty 的 msg id 被别的 task / ask 行当作 `for` (血缘) 时, 那些子行自身的时刻、
/** 跨 room 建「这条消息派出过件吗」索引: msg id → 挂在它 `for` 名下的行 (含已关的) 至少一条。 */
export const buildHasChildren = (states: Iterable<RoomState>): ((msgId: string) => boolean) => {
  const parents = new Set<string>();
  for (const s of states) for (const r of s.msgs) if (r.for) parents.add(r.for);
  return (id) => parents.has(id);
};

/** 「该 done 了」的人话账: 开着、holder 已回过 progress、派出去的件没有一个还开着 (有过的话都已交代)。
 *  Stop hook 在轮末据此提醒一次 —— progress 交代过的账平时不算欠账 (dutyAnswered), 但派出的件都收齐了还不关,
 *  就是 z 在页面上看到的「做完了却一直开着」。 */
export const settledHumanDuty = (d: Duty, openChild: (msgId: string) => boolean): boolean =>
  d.kind === "human" && !d.closed && d.last?.status === "progress" && !openChild(d.msg);

/** 死叶子提醒的措辞: 点明「没人在跑这笔账」, 它自己不会动, 所以现在就催。 */
export const DEAD_LEAF_REMIND_TEXT = (msg: string, minutes: number): string =>
  `${SYSTEM_HEAD}${msg} 已 ${minutes} 分钟没有动静, 而你的会话此刻没在跑、也没有排队的唤醒或定时任务指向它 —— 这笔账不会自己动: 还要做就继续 (有新事实 chat_reply progress), 做完 done, 不做了 canceled; ${STATUS_GUIDE}`;

/** 逾期提醒的「收齐了」措辞: 人话账、派出过件、而 (到这一步) 没有一个还开着 —— 该收口了, 别再 progress。 */
export const SETTLED_REMIND_TEXT = (msg: string): string =>
  `${SYSTEM_HEAD}${msg} 派出的件都交代了, 这条还没关: 该 done 就 chat_reply done (写清做成了什么), 别再只回 progress; 确实还有没做完的, 正文里写清差什么`;

// 它们 room 里非 daemon 行对它们的回应 (含子件 done 关账那一刻) 以及孙辈的同类活动, 都并入 lastActivity
// (`descendantActivityOf`, 跨 room 由调用方建一次索引传进来); 子件也静止超时才照常提醒。
// **递归式催促, 只催叶子**: `for` 名下还挂着一个未关、处理人仍在册的 wizard duty 时, 这条 duty 不催 ——
// 先催下游的处理人 (`buildOpenChildDuties`, 跨 room 建一次); 下游都关掉了, 上游才按自己的空闲时长收提醒。
// 这正是「执行者已 done、上游没转告人」的收口: 子件关账那一刻是活动, 计时从那里重来, remindMin 后催上游。
// progress duty 与普通未答 duty 同一套阈值: progress 只把 lastActivity 推到那一行 (重新计时), 不豁免、不单独计时。
// **球在别处不催 (ballElsewhere)**: holder 最后一句是 need (对人或对 wizard) 且球还在对方手里 —— 对人: 那句 need 在人名下开的账还开着;
// 对 wizard: 提问者没有在那句 need 之后再说过话; 或这条 duty 自己还有未满足的 after (holder 根本没被唤醒) —— 只抑制 remind,
// group 级照旧按 groupMs 走 (两个 wizard 互相 need 的静默死锁要让人看见)。对人 (人名下那条 need 账还开着) 两级都不计, 如旧:
// 人那条自己会按 humanMaxReminds 到群里报几行, holder 再报一行只是重复刷群。
// **退避 + 上限**: 同一条 duty 自「最后一次非 progress 的实质行」(anchor) 以来, 每催一次只换来 progress, 下一次提醒的间隔就乘
// `backoff` (30→60→120); 连续催了 `maxReminds` 次后不再唤醒 holder, 改落**一次** group 行 (hit.exhausted: 「球可能不在 .X 手里」)。
// 第 1 次 remind 照旧 remindMs。backoff ≤ 1 = 不退避, maxReminds 0 = 不设上限。
import { DAEMON, HOST_SLOT, MAX_LINEAGE_DEPTH, afterSatisfied, holderOf, openDuties, sameWho, whoKey, type Duty, type MsgRow, type OpenChildDuty, type RoomState, type Who } from "./room.js";
import { SYSTEM_HEAD } from "./brand-ids.js";
import type { SessionStall } from "./cli-stall.js";
import type { TaskRecord, TaskState } from "./task-file.js";

/** resume = 会话停在可重试的 CLI 报错上, 叫它接着干 (trigger, 唤醒处理人; 比 remind 早、措辞是「继续」)。 */
export type OverdueLevel = "remind" | "resume" | "group" | "close";
/** resumeMs: 停在可重试报错上多久后自动续跑 (0 = 不续跑, 也不单独停催); resumeMax: 自锚点起最多续跑几次 (0 = 不续跑);
 *  hungMs: 判忙且工具调用悬着、transcript 静默多久算「疑似挂死」(0 = 关)。 */
export interface OverdueThresholds { remindMs: number; groupMs: number; backoff?: number; maxReminds?: number; humanMaxReminds?: number; humanCloseMs?: number; zombieMs?: number; resumeMs?: number; resumeMax?: number; hungMs?: number; deadLeafMs?: number }
/** exhausted = 这是「连催 maxReminds 次只换来 progress」后落的那一行 group;
 *  final = 人名下这次是 `humanMaxReminds` 允许的最后一行 (之后 daemon 不再提醒, 如实写在正文里);
 *  zombie = 空闲超过 zombieMs 的 wizard duty 的僵尸升级行 (level=group, 独立 sys, 按 zombieMs 重复);
 *  level=close 时 final 恒 true (提醒用尽、宽限也过完, 该收账了)。 */
/** 停靠的两种来源: card = 等 IM 审批卡; prompt = CLI 自己的确认框 (得去它的终端按)。 */
export type ParkKind = "card" | "prompt";
/** stall = 处理人会话停在 CLI 报错上 (resume / blocked / 续跑到上限后的 exhausted 都带); blocked = 停在额度 / 登录 / 认不出的报错上,
 *  落一行「停住了」代替 remind + group; hung = 判忙但工具调用悬着、transcript 静默超过 hungMs (不唤醒、不打断)。 */
export interface OverdueHit { duty: Duty; holder: Who; level: OverdueLevel; idleMs: number; exhausted?: boolean; final?: boolean; reminds?: number; parked?: ParkKind | boolean; zombie?: boolean; settled?: boolean; stall?: SessionStall; blocked?: boolean; hung?: boolean; dead?: boolean }
/** 处理人会话此刻是否停在 CLI 报错上 (调用方每轮探一次, 见 shared/cli-stall.ts)。 */
export type StallOf = (uid: string) => SessionStall | undefined;
/** 不该被自动催 / 自动收账的 wizard (引导化身, 或未绑定群 / 误生幽灵房里的成员): 催它只会让它把同一个问题再问一遍。 */
export type QuietWizard = (uid: string, room: string) => boolean;

/** 提醒 / Stop hook 共用的「该写哪个 status」口径: 中途/等子件用 progress, need 只留给反问提问方, 做完 done。
 *  旧文案「在等人或同伴就 need 点名对方」把「等派出去的执行者 / 等同伴」说成了 need —— 模型照写后
 *  need 在提问人命下开了反问账, 人被叫去问「需要等我做啥」。 */
export const STATUS_GUIDE =
  "有新事实 (commit / 产物 / 结论) 或还在等派出去的子件 / 别的成员时用 status:\"progress\" (不关账, 不叫醒提问方); need 只用于向提问方反问 / 要它补信息或做决定 (提问方是人时会在它名下开一条反问账、叫它回话 —— 等别人不是 need); 在等你派出去的子件就检查子件的 `for` 是否挂在这条上; 做完 done (子件未关时 done 会被拒, 等子件交代或显式 canceled); 不做 canceled";

export const DEFAULT_BACKOFF = 2;
export const DEFAULT_MAX_REMINDS = 2;
/** 人名下的 duty 最多提醒几次 (人一说话就清零; 人那条不唤醒谁, 所以可以比 wizard 的 maxReminds 多一次)。 */
export const DEFAULT_HUMAN_MAX_REMINDS = 3;
/** wizard 名下 duty 空闲超过这么久仍没任何活动: 除了原有 group 之外再落僵尸升级行 (按同间隔重复, 不再永久静默)。 */
export const DEFAULT_ZOMBIE_MS = 1440 * 60_000;

/** 叶子 duty 的处理人「有没有东西会让它动」(不含 busy: 忙的由扫描另判并整条跳过)。
 *  true = 有待投递的唤醒 (冷 pane 粘贴即复活, 算在跑) 或有定时任务指向它; false = 会话闲着、没人排队叫它、没有日程 ——
 *  这笔账不会自己动, 等 remindMin / zombieMin 只是空等 (`deadLeafMs` 短宽限即催)。 */
export type HolderDriven = (uid: string) => boolean;

/** 定时任务是否还会放枪: 启用 ∧ 不是已放过的一次性 (与 renderTask 的「(已结束)」同口径)。 */
export const taskStillFires = (t: Pick<TaskRecord, "enabled" | "trigger">, st: Pick<TaskState, "lastFired">): boolean =>
  t.enabled && !(t.trigger.clock.kind === "once" && (st.lastFired ?? 0) >= t.trigger.clock.at);

/** 组合出 HolderDriven: pending = 此刻有待唤醒投递的 uid; scheduled = 仍会放枪的任务的 target / owner 集合 (target key);
 *  targetOf = uid → 它的 target key (查无此人 = 只看 pending)。 */
export const holderDrivenOf = (pending: ReadonlySet<string>, scheduled: ReadonlySet<string>, targetOf: (uid: string) => string | undefined): HolderDriven =>
  (uid) => pending.has(uid) || scheduled.has(targetOf(uid) ?? "\0");

/** 仍会放枪的任务指向的 target key 集合 (target 与 owner 都算: 日程归谁就是谁在盯这笔活)。 */
export const scheduledTargetsOf = (tasks: readonly TaskRecord[], stateOf: (id: string) => Pick<TaskState, "lastFired">): Set<string> =>
  new Set(tasks.filter((t) => taskStillFires(t, stateOf(t.id))).flatMap((t) => [t.target, t.owner]).filter(Boolean));

export const SYS_OVERDUE_REMIND = "overdue-remind";
export const SYS_OVERDUE_GROUP = "overdue-group";
export const SYS_OVERDUE_ZOMBIE = "overdue-zombie";
/** 自动续跑的 trigger (to = holder): 也算一次提醒 —— 与 overdue-remind 共用去重 / 退避 / maxReminds 的计数。 */
export const SYS_STALL_RESUME = "stall-resume";
export const SYS_OVERDUE_BLOCKED = "overdue-blocked";
export const SYS_OVERDUE_HUNG = "overdue-hung";
export const DEFAULT_RESUME_MS = 2 * 60_000;
export const DEFAULT_RESUME_MAX = 2;
export const DEFAULT_HUNG_MS = 60 * 60_000;
/** group 行的 sys 带 holder uid: 同一条 msg 的多个 holder 各自去重 (group 行不能带 to, 否则会唤醒)。 */
export const groupSysOf = (holderUid: string): string => SYS_OVERDUE_GROUP + "@" + holderUid;
export const zombieSysOf = (holderUid: string): string => SYS_OVERDUE_ZOMBIE + "@" + holderUid;
export const blockedSysOf = (holderUid: string): string => SYS_OVERDUE_BLOCKED + "@" + holderUid;
export const hungSysOf = (holderUid: string): string => SYS_OVERDUE_HUNG + "@" + holderUid;

const touches = (r: MsgRow, d: Duty): boolean => r.id === d.msg || (r.re ?? []).includes(d.msg);

/** 子件活动查询: msg id → 它名下派出去的子件 (含孙辈) 最近一次活动的时刻, 没有 = 0。 */
export type DescendantActivity = (msgId: string) => number;

/** session log 里处理人最后一次活动的时刻 (epoch ms: transcript 最新记录 / 在飞工具调用视为此刻)。
 *  账本上没有新行不代表没在干活 —— 长 turn 里工具调用一直在写 transcript, 计时把它并入「最后活动」。 */
export type SessionActivity = (uid: string) => number;

/** 跨 room 建 `for` 血缘索引: 每条带 `for` 的 msg 行挂到 children[for]; 子件活动 = 子行自身 at 与其 room 里
 *  `re` 含子行 id 的非 daemon 行的最大 at, 递归并入孙辈 (visited 防环, 深度 ≤ 5)。
 *  `for` 写的是名字而非消息 id 时, 没有任何 msg id 会命中它 —— 自然被忽略。 */
export const buildDescendantActivity = (states: Iterable<RoomState>): DescendantActivity => {
  const children = new Map<string, MsgRow[]>();
  const touched = new Map<string, number>(); // msg id → 非 daemon 行对它的最近一次回应
  for (const s of states) for (const r of s.msgs) {
    if (r.for) children.set(r.for, [...(children.get(r.for) ?? []), r]);
    if (r.author.kind !== DAEMON.kind) for (const id of r.re ?? []) touched.set(id, Math.max(touched.get(id) ?? 0, r.at));
  }
  const walk = (id: string, depth: number, seen: Set<string>): number =>
    (children.get(id) ?? []).reduce((acc, c) => {
      if (seen.has(c.id)) return acc;
      seen.add(c.id);
      const own = Math.max(c.at, touched.get(c.id) ?? 0);
      return Math.max(acc, own, depth < MAX_LINEAGE_DEPTH ? walk(c.id, depth + 1, seen) : 0);
    }, 0);
  return (id) => walk(id, 1, new Set([id]));
};

/** 下游未关的 duty 查询: msg id → 它 `for` 名下是否还挂着一个**可催的**未关 duty。 */
export type OpenChildDuties = (msgId: string) => boolean;

/** 跨 room 建「下游还开着」索引 (递归式催促的抑制条件)。一条子 bound duty 算数 (会拦住上游) 的条件:
 *  未关, 处理人是 wizard, 仍是那个 room 的成员, 且名册上认得 —— 与 `overdueDue` 会去催的条件一致。
 *  查无此人 / 已离开的孤儿 duty 不算数: 催不动它, 再拦住上游就整条链静默了 (它会走 watchdog 的
 *  canceled 路径收尾, 上游照常收提醒)。只看直接子件: 每一层自己都会被 `overdueDue` 逐条判定, 逐层
 *  抑制自然就是递归的, 不必在这里做深度遍历。 */
/** 跨 room 建「下游未关的子件」列表索引 (与 `buildOpenChildDuties` 同一口径: 未关的 wizard duty, 处理人仍是那个 room 的成员
 *  且名册上认得 —— 孤儿 / 已离开的 holder 不拦)。msg id → 挂在它 `for` 血缘下的子件 (开账行 id / room / 处理人)。
 *  上游要 done 关账时据此拦下并列出子件 (`judge` 的 `openChildren` 注入)。 */
export const buildOpenChildren = (states: Iterable<RoomState>, known: (uid: string) => boolean = () => true): ((msgId: string) => OpenChildDuty[]) => {
  const open = new Map<string, OpenChildDuty>(); // 可催的未关子 duty: msg id → 子件
  const parents = new Map<string, string[]>(); // for → 子行 id
  for (const s of states) {
    for (const d of openDuties(s)) {
      const h = holderOf(s, d);
      if (h?.kind === "wizard" && s.members.has(whoKey(h)) && known(h.id)) open.set(d.msg, { id: d.msg, room: s.id, holder: h });
    }
    for (const r of s.msgs) if (r.for) parents.set(r.for, [...(parents.get(r.for) ?? []), r.id]);
  }
  return (id) => [...new Set(parents.get(id) ?? [])].flatMap((c) => { const x = open.get(c); return x ? [x] : []; });
};

export const buildOpenChildDuties = (states: Iterable<RoomState>, known: (uid: string) => boolean = () => true): OpenChildDuties => {
  const kids = buildOpenChildren(states, known);
  return (id) => kids(id).length > 0;
};

/** 依赖链叶子判定: 一条 duty 还挂着未结依赖 (for 子件仍开着 / after 前置未 done) 时, 沿依赖链向下找
 *  有没有一个「可催的叶子」duty (自己没有未结依赖, 处理人是可催的人 / 在册成员)。
 *  有 → 该催叶子, 这条上游两级都不催 (不是没人动, 是还没轮到它); 无 (孤儿 / 无主 / 环 / 悬空的 after) →
 *  返回 false, 上游走原有回退 (至少还能落 group 让人看见, 不会整条链静默)。
 *  环用递归栈标记切断: 环上的节点不算叶子, 不会死循环。 */
export type DependencyLeaf = (msgId: string) => boolean;

export const buildDependencyLeaf = (states: Iterable<RoomState>, known: (uid: string) => boolean = () => true, closedDoneIn?: (msg: string) => boolean): DependencyLeaf => {
  const all = [...states];
  const closedDone = closedDoneIn ?? buildClosedDone(all);
  const openByMsg = new Map<string, number>(); // msg → 未关 duty 数 (含催不动的)
  const promptable = new Set<string>(); // 至少一条未关 duty 的处理人可催 (人 / 在册且在座的 wizard)
  const children = new Map<string, string[]>();
  const afterOf = new Map<string, string[]>();
  for (const s of all) {
    for (const d of openDuties(s)) {
      if (d.kind === "join-req") continue;
      openByMsg.set(d.msg, (openByMsg.get(d.msg) ?? 0) + 1);
      const h = holderOf(s, d);
      if (!h) continue;
      if (h.kind === "human" || (h.kind === "wizard" && s.members.has(whoKey(h)) && known(h.id))) promptable.add(d.msg);
    }
    for (const r of s.msgs) if (r.for) children.set(r.for, [...(children.get(r.for) ?? []), r.id]);
    for (const d of s.duties.values()) if (d.after?.length) afterOf.set(d.msg, d.after);
  }
  // 未结依赖: 仍开着的子件 (for 血缘), 以及没以 done 关账的 after 前置。
  const depsOf = (msg: string): string[] => {
    const out: string[] = [];
    for (const c of children.get(msg) ?? []) if (openByMsg.has(c)) out.push(c);
    for (const a of afterOf.get(msg) ?? []) if (a !== "undefined" && !closedDone(a)) out.push(a);
    return out;
  };
  const memo = new Map<string, boolean>();
  const stack = new Set<string>();
  const leafReachable = (msg: string): boolean => {
    const hit = memo.get(msg);
    if (hit !== undefined) return hit;
    if (stack.has(msg)) return false; // 环: 这条分支没有叶子
    if (!promptable.has(msg)) return false;
    stack.add(msg);
    const deps = depsOf(msg);
    const ok = deps.length === 0 || deps.some((d) => leafReachable(d));
    stack.delete(msg);
    memo.set(msg, ok);
    return ok;
  };
  return (msg) => {
    const deps = depsOf(msg);
    return deps.length > 0 && deps.some((d) => leafReachable(d));
  };
};

const lastActivity = (s: RoomState, d: Duty, holder: Who, descendant: DescendantActivity, sessionActivity?: SessionActivity): number => Math.max(
    d.at,
    descendant(d.msg),
    d.movedAt ?? 0,
    d.slot === HOST_SLOT ? (s.members.get(whoKey(holder))?.since ?? 0) : 0,
    sessionActivity?.(holder.id) ?? 0,
    ...s.msgs.filter((r) => touches(r, d) && (sameWho(r.author, holder) || sameWho(r.author, d.asker))).map((r) => r.at),
  );

/** 这条 duty 距「最后一次活动」过了多久 (无 holder 时从开账算)。陈旧 GC 与逾期扫描共用同一口径。 */
export const dutyIdleMs = (s: RoomState, d: Duty, now: number, descendant: DescendantActivity = () => 0, sessionActivity?: SessionActivity): number => {
  const holder = holderOf(s, d);
  return now - (holder ? lastActivity(s, d, holder, descendant, sessionActivity) : d.at);
};

/** 跨 room 建「这条消息是否已以 done 关账」索引 (带 after 的 duty 判前置用; 与 room-hub 的 closedDoneAnywhere 同义)。 */
export const buildClosedDone = (states: Iterable<RoomState>): ((msg: string) => boolean) => {
  const ds = new Map<string, Duty[]>();
  for (const s of states) for (const d of s.duties.values()) ds.set(d.msg, [...(ds.get(d.msg) ?? []), d]);
  return (msg) => { const x = ds.get(msg) ?? []; return x.length > 0 && x.every((d) => d.closed?.status === "done"); };
};

/** need 之后又把话递回给 holder 的行: 触到这条 duty / 回应那句 need 行 / 新点名 holder 的 ask·task。 */
const ballBackToHolder = (r: MsgRow, d: Duty, holder: Who, needRow: MsgRow): boolean =>
  touches(r, d) || (r.re ?? []).includes(needRow.id)
  || ((r.kind === "ask" || r.kind === "task") && (r.to ?? []).some((t) => sameWho(t, holder)));

/** 球在别处: 催 holder 没有意义 (它在等别人)。"human" = 那句 need 在人名下开的账还开着 (人那条自己会到 groupMs 在群里报一行,
 *  holder 不再重复报); "wizard" = 在等同伴 (need 对 wizard 提问者 / 前置 after 未满足) —— 这一类只抑制 remind, group 照旧。 */
export const ballElsewhere = (s: RoomState, d: Duty, holder: Who, closedDone: (msg: string) => boolean): "human" | "wizard" | false => {
  if (d.after?.length && !afterSatisfied(d.after, closedDone)) return "wizard"; // 前置没满足: holder 还没轮到
  if (d.last?.status !== "need") return false;
  const row = s.msgs.find((r) => r.seq === d.last!.seq);
  if (!row) return false;
  if (openDuties(s).some((x) => x.msg === row.id && x.kind === "need")) return "human";
  // 对 wizard: need 行不开账 (球传给提问者); 提问者 (或任何非 holder 的人) 在那句之后没再说过话就算球在对方。
  // 递回 holder 的不只 re 原账: 提问者用新 ask/task 点名 holder 续派 (不 re 旧账) 或回应那句 need 行, 都算已回应。
  return d.asker.kind === "wizard" && s.members.has(whoKey(d.asker))
    && !s.msgs.some((r) => r.seq > row.seq && r.author.kind !== DAEMON.kind && !sameWho(r.author, holder) && ballBackToHolder(r, d, holder, row))
    ? "wizard" : false;
};

/** 自派步骤还在排队 (holder 即 asker ∧ 前置未满足): 没人在等它, 也没人该被催 —— 逾期 / 看板都不当停滞。 */
export const queuedSelf = (d: Duty, holder: Who, closedDone: (msg: string) => boolean): boolean =>
  sameWho(holder, d.asker) && !!d.after?.length && !afterSatisfied(d.after, closedDone);

/** 退避的锚点: 最后一条非 progress 的实质行 (holder 的 need / error / 提问者的补充 ...); progress 与 daemon 行不算。 */
const anchorOf = (s: RoomState, d: Duty, holder: Who): number => Math.max(
  d.at, d.movedAt ?? 0,
  ...s.msgs.filter((r) => touches(r, d) && r.id !== d.msg && r.author.kind !== DAEMON.kind && r.status !== "progress"
    && (sameWho(r.author, holder) || sameWho(r.author, d.asker))).map((r) => r.at),
);

/** 自 `since` 起给这个 holder 的唤醒式提醒 (overdue-remind 与 stall-resume 都算)。 */
const nudgesTo = (s: RoomState, d: Duty, holder: Who, since: number, sys: readonly string[]): MsgRow[] =>
  s.msgs.filter((r) => !!r.sys && sys.includes(r.sys) && (r.re ?? []).includes(d.msg) && r.at > since && (r.to ?? []).some((t) => sameWho(t, holder)));
const NUDGE_SYS = [SYS_OVERDUE_REMIND, SYS_STALL_RESUME] as const;
const remindsTo = (s: RoomState, d: Duty, holder: Who, since: number): MsgRow[] => nudgesTo(s, d, holder, since, NUDGE_SYS);
const resumesTo = (s: RoomState, d: Duty, holder: Who, since: number): MsgRow[] => nudgesTo(s, d, holder, since, [SYS_STALL_RESUME]);
/** 这一段停顿 (自最后一次真活动起) 已落过「停住了」行。 */
const blockedGiven = (s: RoomState, d: Duty, holder: Who, since: number): boolean =>
  s.msgs.some((r) => r.sys === blockedSysOf(holder.id) && (r.re ?? []).includes(d.msg) && r.at > since);

/** 自 `since` 起, 这条 duty 在人名下已落的 group 提醒行 (按 holder 分开; 重新计时后从 0 数)。 */
const groupRowsTo = (s: RoomState, d: Duty, holder: Who, since: number): MsgRow[] =>
  s.msgs.filter((r) => r.sys === groupSysOf(holder.id) && (r.re ?? []).includes(d.msg) && r.at > since);

const groupGiven = (s: RoomState, d: Duty, holder: Who, since: number): boolean => groupRowsTo(s, d, holder, since).length > 0;

/** 僵尸升级行: 按 holder + duty 去重, 空闲每满 zombieMs 最多落一行 (不永久静默也不刷屏)。 */
const zombieDue = (s: RoomState, d: Duty, holder: Who, now: number, idleMs: number, zombieMs: number): boolean => {
  if (zombieMs <= 0 || idleMs < zombieMs) return false;
  const last = s.msgs.filter((r) => r.sys === zombieSysOf(holder.id) && (r.re ?? []).includes(d.msg)).reduce((a, r) => Math.max(a, r.at), 0);
  return !last || now - last >= zombieMs;
};

export const overdueDue = (
  s: RoomState, now: number, o: OverdueThresholds, known: (uid: string) => boolean = () => true,
  descendantActivity: DescendantActivity = () => 0, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true, quietWizard: QuietWizard = () => false,
  sessionActivity?: SessionActivity, dependencyLeaf?: DependencyLeaf, stallOf?: StallOf, driven?: HolderDriven,
): OverdueHit[] =>
  openDuties(s).flatMap((duty): OverdueHit[] => {
    const holder = holderOf(s, duty);
    // 人不受成员表限制 (频道帖子 room 里人话按 author 落行, 人不进成员表), 照 staleGc 同口径。
    if (duty.kind === "join-req" || !holder || (holder.kind !== "human" && !s.members.has(whoKey(holder)))) return [];
    if (holder.kind === "human") {
      if (duty.asker.kind === "wizard" && !s.members.has(whoKey(duty.asker))) return [];
      // 引导化身开的账: 可以催人, 但到顶不收账 —— 收了会唤醒引导重问, 24h 循环。
      const quietAsk = duty.asker.kind === "wizard" && quietWizard(duty.asker.id, s.id);
      const last = lastActivity(s, duty, holder, descendantActivity, sessionActivity);
      // 人名下可重复: 第 k 次 (k ≥ 1) 的间隔 = groupMs × backoff^(k-1); 计数按「自 last 起已落了几行」,
      // 人 / 提问者的一句新话把 last 前移即清零。到达 humanMaxReminds 后不再落 (0 = 不设上限)。
      const rows = groupRowsTo(s, duty, holder, last);
      const given = rows.length;
      const max = o.humanMaxReminds ?? DEFAULT_HUMAN_MAX_REMINDS;
      // 提醒到顶了: 人一直不说话, 这条账不能永远开着 (它是「问了一个不理的人」的典型卡死路径)。
      // 最后一行之后再过 humanCloseMs 仍没有任何新活动 → 收账 (level=close): daemon 写 canceled,
      // 唤醒提问的 wizard 让它重新决策 (改派 / 换人问 / 自己做完)。0 = 不自动收, 保持旧行为。
      if (max > 0 && given >= max) {
        if (quietAsk) return [];
        const lastRow = rows.at(-1);
        const closeAfter = o.humanCloseMs ?? 0;
        return closeAfter > 0 && lastRow && now - lastRow.at >= closeAfter
          ? [{ duty, holder, level: "close", idleMs: now - last, final: true, reminds: given }] : [];
      }
      if (o.groupMs <= 0) return [];
      const factor = Math.max(1, o.backoff ?? DEFAULT_BACKOFF);
      const nextMs = o.groupMs * Math.pow(factor, Math.min(given, 10));
      // 退避按「距上一条提醒行」计时 (第 1 条仍按距最后一次活动): 久无活动时不会几轮扫描内连发好几条。
      const sinceLast = rows.at(-1)?.at ?? last;
      return now - sinceLast >= nextMs
        ? [{ duty, holder, level: "group", idleMs: now - last, reminds: given + 1, ...(max > 0 && given + 1 >= max ? { final: true } : {}) }] : [];
    }
    if (holder.kind !== "wizard" || !known(holder.id)) return [];
    // 引导化身 / 未绑定幽灵房: 不催 (催它只会把同一个问题再问一遍)。
    if (quietWizard(holder.id, s.id) || (duty.asker.kind === "wizard" && quietWizard(duty.asker.id, s.id))) return [];
    // 下游还开着 / 还有未满足的前置且链上能走到可催的叶子: 先催叶子 (它自己也在这一轮被逐条判定), 上游两级都不催。
    // 环 / 找不到叶子 (dependencyLeaf 判 false) 时退回原有 openChild 口径: 至少不静默, 也不死循环。
    if (queuedSelf(duty, holder, closedDone) || (dependencyLeaf ? dependencyLeaf(duty.msg) : openChild(duty.msg))) return [];
    const last = lastActivity(s, duty, holder, descendantActivity, sessionActivity);
    const idleMs = now - last;
    const ball = ballElsewhere(s, duty, holder, closedDone);
    if (ball === "human") return [];
    const elsewhere = ball === "wizard";
    const anchor = anchorOf(s, duty, holder);
    // 会话停在 CLI 报错上 (只看叶子: 上面的子件 / 前置判定已放行)。调用方传进来的 sessionActivity 对停住的会话应是
    // 报错前最后一次真活动 (stall.activeAt) —— 报错行与贴进去的提醒不推活动, 一段停顿的计时与去重都锚在那里。
    const st = stallOf?.(holder.id);
    const resumeMs = o.resumeMs ?? DEFAULT_RESUME_MS;
    if (st && st.kind !== "transient" && resumeMs > 0) {
      // 额度 / 登录 / 认不出: 不 remind (贴一次就再撞一次报错, 额度态还会打断 CLI 自己的到点续跑), 普通 group 让位给
      // 一行「停住了」(这一段停顿只落一行); 僵尸行照旧 (非唤醒, 每 zombieMs 一行)。
      if (now - st.at >= resumeMs && !blockedGiven(s, duty, holder, last)) return [{ duty, holder, level: "group", idleMs, blocked: true, stall: st }];
      return zombieDue(s, duty, holder, now, idleMs, o.zombieMs ?? DEFAULT_ZOMBIE_MS) ? [{ duty, holder, level: "group", idleMs, zombie: true }] : [];
    }
    if (st && !elsewhere && resumeMs > 0) {
      // 可重试的报错: 报错后 resumeMs 叫它接着干, 每次报错至多一次, 自锚点起至多 resumeMax 次; 用完 (或这次报错已催过)
      // 就落回下面的常规 remind / group —— stall-resume 也计入 remindsTo, 所以不会紧跟着再补一条 remind。
      const max = o.resumeMax ?? DEFAULT_RESUME_MAX;
      const resumed = resumesTo(s, duty, holder, anchor).length;
      if (resumed < max && !remindsTo(s, duty, holder, st.at - 1).length) {
        return now - st.at >= resumeMs ? [{ duty, holder, level: "resume", idleMs, reminds: resumed, stall: st }] : [];
      }
    }
    const n = remindsTo(s, duty, holder, anchor).length; // 自锚点起催过几次 (期间 holder 只回了 progress; 含自动续跑)
    const exhausted = !elsewhere && (o.maxReminds ?? DEFAULT_MAX_REMINDS) > 0 && n >= (o.maxReminds ?? DEFAULT_MAX_REMINDS);
    const factor = Math.max(1, o.backoff ?? DEFAULT_BACKOFF);
    const nextRemindMs = o.remindMs * Math.pow(factor, Math.min(n, 10));
    // 死叶子: 走到这里的 duty 已无可催的下游 (本身就是叶子), 而它的处理人没有任何东西会让它动 (没在跑也没排队 / 日程) ——
    // 第一次催不等 remindMs, 空闲满 deadLeafMs 即催; 催过之后 (n ≥ 1) 回到常规退避, 不会每 5 分钟一催。
    const dead = (o.deadLeafMs ?? 0) > 0 && !!driven && !driven(holder.id) && n === 0;
    const remindAt = dead ? (o.remindMs > 0 ? Math.min(o.remindMs, o.deadLeafMs!) : o.deadLeafMs!) : nextRemindMs;
    const reminds = remindsTo(s, duty, holder, last);
    // 文案只在「若不是死叶子本轮还轮不到催」时点明死叶子 (常规阈值已到的照常措辞)。
    const early = dead && !(o.remindMs > 0 && idleMs >= nextRemindMs);
    const hits: OverdueHit[] = [];
    if ((o.remindMs > 0 || dead) && !elsewhere && !exhausted && idleMs >= remindAt && !reminds.length) hits.push({ duty, holder, level: "remind", idleMs, reminds: n, ...(early ? { dead: true } : {}) });
    const seen = s.members.get(whoKey(holder))?.seen ?? 0;
    // 已落的 remind 必须先被读到; remind 关了 / 球在别处 / 已到上限时不会再有 remind, 就只看自己的阈值。
    const delivered = !reminds.some((r) => seen < r.seq)
      && ((o.remindMs <= 0 && !dead) || elsewhere || exhausted || reminds.length > 0);
    // 到上限后「落一次」: group 去重改按锚点算 (progress 把 last 往后推, 按 last 去重会每次 progress 都再落一行)。
    const given = exhausted ? groupGiven(s, duty, holder, anchor) : groupGiven(s, duty, holder, last);
    const groupAt = exhausted && o.groupMs > 0 ? Math.min(o.groupMs, nextRemindMs) : o.groupMs;
    if (o.groupMs > 0 && idleMs >= groupAt && delivered && !given) hits.push({ duty, holder, level: "group", idleMs, ...(exhausted ? { exhausted: true, reminds: n } : {}), ...(exhausted && st ? { stall: st } : {}) });
    // 僵尸账升级: group 之后空闲满 zombieMs 再落一行 (按 zombieMs 重复), 不再永久静默 ——
    // 本轮的普通 group 已命中时不叠两行 (僵尸行下一轮 / 下一间隔照落)。
    if (!hits.length && zombieDue(s, duty, holder, now, idleMs, o.zombieMs ?? DEFAULT_ZOMBIE_MS)) hits.push({ duty, holder, level: "group", idleMs, zombie: true });
    return hits;
  });

/** 看板的「已超时」口径: 与 `overdueDue` 同一套 holder / 子件 / 球在别处判定, 但不看已落的提醒行 ——
 *  `overdueDue` 是「这一刻该不该落一行」(落过就不再命中), 看板要的是「这条账此刻是不是超时状态」, 所以单独一个稳定谓词。
 *  阈值: wizard 名下过 remindMs (球在同伴手里时只认 groupMs); 人名下过 groupMs; 子件还开着 / 球在人那边 / 没有可催的 holder = 不超时。
 *  人名下的 `humanMaxReminds` 上限不进来: 它只关「还催不催」, 人一直不回, 看板就该一直显示已超时。
 *  退避与连催上限不进来 (那是「要不要再催一次」, 不是「超没超时」)。idleMs = 距最后一次活动多久 (无 holder 时从开账算)。 */
export const overdueStateOf = (
  s: RoomState, duty: Duty, now: number, o: OverdueThresholds, known: (uid: string) => boolean = () => true,
  descendantActivity: DescendantActivity = () => 0, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true, sessionActivity?: SessionActivity,
  dependencyLeaf?: DependencyLeaf, driven?: HolderDriven,
): { overdue: boolean; idleMs: number } => {
  const holder = holderOf(s, duty);
  if (duty.kind === "join-req" || !holder || (holder.kind !== "human" && !s.members.has(whoKey(holder)))) return { overdue: false, idleMs: now - duty.at };
  const idleMs = now - lastActivity(s, duty, holder, descendantActivity, sessionActivity);
  const past = (ms: number): boolean => ms > 0 && idleMs >= ms;
  if (holder.kind === "human") {
    return { overdue: !(duty.asker.kind === "wizard" && !s.members.has(whoKey(duty.asker))) && past(o.groupMs), idleMs };
  }
  if (holder.kind !== "wizard" || !known(holder.id) || queuedSelf(duty, holder, closedDone)) return { overdue: false, idleMs };
  if (dependencyLeaf ? dependencyLeaf(duty.msg) : openChild(duty.msg)) return { overdue: false, idleMs };
  const ball = ballElsewhere(s, duty, holder, closedDone);
  if (ball === "human") return { overdue: false, idleMs };
  const dead = ball === false && !!driven && !driven(holder.id) && past(o.deadLeafMs ?? 0);
  return { overdue: past(o.groupMs) || (ball === false && past(o.remindMs)) || dead, idleMs };
};

/** 停卡 / 挂死两条补充升级共用的候选: 叶子 (没有可催的下游 / 前置)、处理人是在册成员、球不在人手里。 */
const leafWizardDuties = (
  s: RoomState, known: (uid: string) => boolean, openChild: OpenChildDuties,
  closedDone: (msg: string) => boolean, dependencyLeaf?: DependencyLeaf,
): Array<{ duty: Duty; holder: Who }> =>
  openDuties(s).flatMap((duty) => {
    const holder = holderOf(s, duty);
    if (duty.kind === "join-req" || !holder || holder.kind !== "wizard" || !s.members.has(whoKey(holder)) || !known(holder.id)) return [];
    if (queuedSelf(duty, holder, closedDone) || (dependencyLeaf ? dependencyLeaf(duty.msg) : openChild(duty.msg))) return [];
    if (ballElsewhere(s, duty, holder, closedDone) === "human") return [];
    return [{ duty, holder }];
  });

/** 停在审批卡上的 holder 的升级: 逾期扫描对「忙」的 holder 整条跳过 (提醒贴不进去), 但它不是在干活 ——
 *  一张卡挂了几小时没人点, 结果就是这条 duty 永远不动、看板上却只是一条普通逾期。调用方先判出
 *  holder 确实 parked (idleVerdict + 悬着的 tool_use), 再把这里给出的 hit 落成**一次 group 行**
 *  (不唤醒, 去重与普通 group 行共用 groupSysOf)。判据与 overdueDue 同源:
 *  子件还开着不落、球在人手里不落 (那是 need 的等待, 人名下那条自己会走 humanMaxReminds / close)。 */
export const parkedOverdue = (
  s: RoomState, now: number, o: OverdueThresholds, known: (uid: string) => boolean = () => true,
  descendantActivity: DescendantActivity = () => 0, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true, dependencyLeaf?: DependencyLeaf,
): OverdueHit[] =>
  o.groupMs <= 0 ? [] : leafWizardDuties(s, known, openChild, closedDone, dependencyLeaf).flatMap(({ duty, holder }): OverdueHit[] => {
    const last = lastActivity(s, duty, holder, descendantActivity);
    const idleMs = now - last;
    if (idleMs < o.groupMs) return [];
    if (groupGiven(s, duty, holder, last)) return [];
    return [{ duty, holder, level: "group", idleMs }];
  });

/** 疑似挂死的工具调用: 处理人判忙 (逾期扫描整条跳过它), 工具调用悬着, transcript 自 `hungAt(uid)` 起一直静默 ——
 *  判忙 Esc / 长回合都因为「工具在飞 = 真在干活」不打断它, 挂住的工具就永远没人知道。这里只让人看见:
 *  过 hungMs 落**一行** group (不唤醒、不打断; 按那段静默去重 —— 工具结果落盘后再挂住才会再落)。
 *  hungAt = 该 holder 悬着的工具调用之后 transcript 最后一条记录的时刻, 0 = 没悬着 / 不忙 / 停在审批卡上 (那归 parkedOverdue)。 */
export const hungOverdue = (
  s: RoomState, now: number, o: OverdueThresholds, hungAt: (uid: string) => number,
  known: (uid: string) => boolean = () => true, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true, dependencyLeaf?: DependencyLeaf,
): OverdueHit[] => {
  const hungMs = o.hungMs ?? DEFAULT_HUNG_MS;
  if (hungMs <= 0) return [];
  return leafWizardDuties(s, known, openChild, closedDone, dependencyLeaf).flatMap(({ duty, holder }): OverdueHit[] => {
    const at = hungAt(holder.id);
    if (!at || now - at < hungMs) return [];
    if (s.msgs.some((r) => r.sys === hungSysOf(holder.id) && (r.re ?? []).includes(duty.msg) && r.at > at)) return [];
    return [{ duty, holder, level: "group", idleMs: now - at, hung: true }];
  });
};
