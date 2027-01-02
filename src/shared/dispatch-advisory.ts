// 派活回包的 advisory: 给派活方做成本估算的一两句人话 —— 只提示, 不拒绝、不改派、不改落点。
// 三件事: ① 被派成员手上此刻还有几件未交代 (跨 room, 不含本次刚开的); ② 它所在的 git worktree
// 与其他在途成员 (手上有未关 duty 的) 的 worktree 改动文件相交 / 两人共用同一个 worktree;
// ③ 冷唤醒: 它的缓存已过 TTL 且 ctx 很大 —— 这一下要把整段上下文重写进缓存 (2027-01-02: 空闲 6.6h 的
// 236k 成员被 chat_ask 叫醒, 那一轮 cache_read=0 / cache_creation=236k), 提示改白板 spawn + room_read 搜记录。
// ③ 在缺省的 confirm 模式下不是提示而是门 (coldWakeRefusal → 409 cold-wake, 不落行不唤醒), 只在 advise 模式进这段。
// 纯函数: 输入是 daemon 边界已经收好的 duty 列表与文件集, 什么都没有时回 undefined (回包不出这个字段)。

import type { RoomState } from "./room.js";
import { dutyFacts } from "./room-view.js";
import { clipLine } from "./std.js";

export interface HeldDuty { msg: string; title: string }
/** 一个成员所在的 linked worktree 与它相对基线的改动文件 (已提交 merge-base..HEAD ∪ 未提交)。 */
export interface WorkSpot { name: string; tree: string; files: readonly string[] }
/** 唤醒它这一下的缓存事实, daemon 边界在落新行之前取 (之后 transcript 就被这次唤醒碰了):
 *  ctx = 上下文 token, idleMs = 缓存最近一次被碰到现在, ttlMs = 它的缓存 TTL。 */
export interface WakeFacts { ctx: number; idleMs: number; ttlMs: number }
export interface AdvisoryTarget { name: string; held: readonly HeldDuty[]; spot?: WorkSpot; wake?: WakeFacts }

/** 冷唤醒门槛的缺省 (rooms.coldWake.ctxMin): 100k ≈ 白板 spawn 起步 (~25k) 的 4 倍 —— 冷重写它已比新起一个贵得多 (人 z 2027-01-02 定)。 */
export const COLD_WAKE_CTX = 100_000;

/** 每个成员 (uid) 名下跨 room 未关的 duty —— 口径同 rolepage 的待交代 (dutyFacts): 不含自派步骤 (折在根 duty 下) 与 join-req (host 的门禁)。 */
export const heldByUid = (states: readonly RoomState[]): Map<string, HeldDuty[]> => {
  const m = new Map<string, HeldDuty[]>();
  const names = { nameOf: () => "", roomLabel: (r: string) => r };
  for (const s of states) for (const d of dutyFacts(s, names)) {
    if (d.holder?.kind !== "wizard" || d.self || d.kind === "join-req") continue;
    m.set(d.holder.id, [...(m.get(d.holder.id) ?? []), { msg: d.msg, title: d.title }]);
  }
  return m;
};

export const ADVISORY_TOPICS_MAX = 3;
export const ADVISORY_FILES_MAX = 4;
export const ADVISORY_PEERS_MAX = 3;
const TOPIC_CHARS = 24;

const more = (n: number, shown: number): string => (n > shown ? " 等 " + n + " 件" : "");

const heldLine = (t: AdvisoryTarget): string | undefined => {
  if (!t.held.length) return undefined;
  const topics = t.held.slice(0, ADVISORY_TOPICS_MAX).map((d) => d.msg + " " + clipLine(d.title, TOPIC_CHARS)).join("; ");
  return "." + t.name + " 手上还有 " + t.held.length + " 件未交代 (" + topics + more(t.held.length, ADVISORY_TOPICS_MAX) + ")";
};

export type Overlap = { name: string; shared: true } | { name: string; files: string[] };

/** spot 与其他在途成员的冲突: 同一个 worktree = shared; 不同 worktree 但改动文件相交 = files。 */
export const overlapsOf = (spot: WorkSpot, others: readonly WorkSpot[]): Overlap[] => {
  const mine = new Set(spot.files);
  return others
    .filter((o) => o.name !== spot.name)
    .map((o): Overlap | undefined => {
      if (o.tree === spot.tree) return { name: o.name, shared: true };
      const files = [...new Set(o.files)].filter((f) => mine.has(f)).sort();
      return files.length ? { name: o.name, files } : undefined;
    })
    .filter((x): x is Overlap => !!x);
};

const filesOf = (fs: readonly string[]): string =>
  fs.slice(0, ADVISORY_FILES_MAX).join(", ") + (fs.length > ADVISORY_FILES_MAX ? " (+" + (fs.length - ADVISORY_FILES_MAX) + ")" : "");

const overlapLine = (t: AdvisoryTarget, others: readonly WorkSpot[]): string | undefined => {
  if (!t.spot) return undefined;
  const all = overlapsOf(t.spot, others);
  if (!all.length) return undefined;
  const os = all.slice(0, ADVISORY_PEERS_MAX);
  const shared = os.filter((o) => "shared" in o).map((o) => "." + o.name);
  const crossed = os.flatMap((o) => ("files" in o ? ["." + o.name + " (" + filesOf(o.files) + ")"] : []));
  const parts = [
    ...(shared.length ? ["与 " + shared.join(", ") + " 共用"] : []),
    ...(crossed.length ? ["与 " + crossed.join("; ") + " 改动相交"] : []),
  ];
  return "." + t.name + " 所在 worktree " + parts.join("; ") + (all.length > os.length ? " 等 " + all.length + " 人" : "");
};

const kTok = (n: number): string => Math.round(n / 1000) + "k";
const span = (ms: number): string => (ms < 3_600_000 ? Math.max(1, Math.round(ms / 60_000)) + " 分钟" : Math.round(ms / 360_000) / 10 + "h");

/** 冷 (空闲超过 TTL) 且 ctx ≥ minCtx; minCtx ≤ 0 = 关。 */
export const isColdWake = (w: WakeFacts | undefined, minCtx: number): w is WakeFacts =>
  !!w && minCtx > 0 && w.ctx >= minCtx && w.idleMs > w.ttlMs;

/** 冷唤醒的事实半句: 「.x 缓存冷 (空闲 6.6h, TTL 60 分钟) · ctx 236k, 唤醒要整段重写 ~236k 缓存」; 不冷 / 不够大 = undefined。 */
export const coldWakeFact = (t: AdvisoryTarget, minCtx: number): string | undefined =>
  isColdWake(t.wake, minCtx)
    ? "." + t.name + " 缓存冷 (空闲 " + span(t.wake.idleMs) + ", TTL " + span(t.wake.ttlMs) + ") · ctx " + kTok(t.wake.ctx) + ", 唤醒要整段重写 ~" + kTok(t.wake.ctx) + " 缓存"
    : undefined;

/** 替代做法 (advisory 与 confirm 拒派共用一句): fork (`from`) 冷源同样要重写那段, 所以先推白板。 */
export const COLD_WAKE_ALT = "不是非它那段上下文不可, 就白板 `spawn` 新成员接着做, 先 `room_read({query})` 搜它留下的记录 (真要它读过的材料才 `from` 它 —— fork 冷源同样要重写这段)";

/** confirm 模式的拒派理由: 事实 + 替代做法 + 怎么确认重发。工具表是出生快照, 老客户端的 schema 里没有 `force`,
 *  所以确认参数的写法必须在这句里说全 —— 它是被挡方唯一的指引。 */
export const coldWakeRefusal = (facts: readonly string[]): string =>
  "未派出 (没落行, 没唤醒对方): " + facts.join("; ") + "。替代做法: " + COLD_WAKE_ALT
  + "。确认这件活离不开它那段上下文: 同一个调用原样加上参数 `force: true` 再发一次 (工具表里没列 force 也照写, daemon 认)。";

export interface ColdWakeCfg { ctxMin?: number; mode?: "confirm" | "advise" }

/** 冷唤醒门的判决 (rooms.coldWake, 缺省 confirm / 100k): confirm 且没带 force 且有人命中 → 拒派理由; 否则 undefined (放行)。 */
export const coldWakeVerdict = (targets: readonly AdvisoryTarget[], c: ColdWakeCfg | undefined, force: boolean): string | undefined => {
  if ((c?.mode ?? "confirm") !== "confirm" || force) return undefined;
  const facts = targets.flatMap((t) => coldWakeFact(t, c?.ctxMin ?? COLD_WAKE_CTX) ?? []);
  return facts.length ? coldWakeRefusal(facts) : undefined;
};

/** advise 模式才在回包 advisory 里提冷唤醒 (confirm 模式要么挡了, 要么已带 force 确认过): 回要传给 dispatchAdvisory 的门槛, 0 = 不提。 */
export const coldAdviseMin = (c: ColdWakeCfg | undefined): number => (c?.mode === "advise" ? c.ctxMin ?? COLD_WAKE_CTX : 0);

const coldLine = (t: AdvisoryTarget, minCtx: number): string | undefined =>
  ((f) => (f ? f + "; 下次派前先掂量: " + COLD_WAKE_ALT : undefined))(coldWakeFact(t, minCtx));

/** 每个被派成员各一两句, 拼成一段; 全空 = undefined。others = 其他在途成员的 worktree (自己那条会被名字滤掉);
 *  coldCtxMin = 冷唤醒门槛 (0 = 不提)。 */
export const dispatchAdvisory = (targets: readonly AdvisoryTarget[], others: readonly WorkSpot[], coldCtxMin = 0): string | undefined => {
  const lines = targets.flatMap((t) => [coldLine(t, coldCtxMin), heldLine(t), overlapLine(t, others)]).filter((x): x is string => !!x);
  return lines.length ? lines.join("。") + "。" : undefined;
};

// ── git 输出解析 (纯) ──

export interface WorktreeEntry { path: string; head?: string; branch?: string }

/** `git worktree list --porcelain`: 空行分隔的块, 第一块是主 worktree。 */
export const parseWorktreeList = (out: string): WorktreeEntry[] =>
  out.split(/\n\s*\n/).map((block) => block.split("\n").reduce<Partial<WorktreeEntry>>((acc, line) => {
    const sp = line.indexOf(" ");
    const k = sp < 0 ? line : line.slice(0, sp), v = sp < 0 ? "" : line.slice(sp + 1);
    if (k === "worktree") return { ...acc, path: v };
    if (k === "HEAD") return { ...acc, head: v };
    if (k === "branch") return { ...acc, branch: v };
    return acc;
  }, {})).filter((e): e is WorktreeEntry => !!e.path);

/** cwd 落在哪个 **linked** worktree 里 (最长前缀; 主 worktree 不算 —— 多数成员都坐在主仓, 算进去只剩噪声)。 */
export const linkedWorktreeOf = (list: readonly WorktreeEntry[], cwd: string): WorktreeEntry | undefined => {
  const hit = list
    .filter((e) => cwd === e.path || cwd.startsWith(e.path.endsWith("/") ? e.path : e.path + "/"))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return hit && hit !== list[0] ? hit : undefined;
};

/** `git status --porcelain -z`: `XY path\0`, 改名 / 复制多一段 `old\0` —— 新旧两个路径都算写集。 */
export const parseStatusZ = (out: string): string[] => {
  const parts = out.split("\0");
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.length < 4) continue;
    files.push(p.slice(3));
    if (p[0] === "R" || p[0] === "C") { const old = parts[++i]; if (old) files.push(old); }
  }
  return files;
};

/** `git diff --name-only -z`。 */
export const parseNamesZ = (out: string): string[] => out.split("\0").filter(Boolean);
