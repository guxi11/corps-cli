// 派活回包的 advisory: 给派活方做成本估算的一两句人话 —— 只提示, 不拒绝、不改派、不改落点。
// 两件事: ① 被派成员手上此刻还有几件未交代 (跨 room, 不含本次刚开的); ② 它所在的 git worktree
// 与其他在途成员 (手上有未关 duty 的) 的 worktree 改动文件相交 / 两人共用同一个 worktree。
// 纯函数: 输入是 daemon 边界已经收好的 duty 列表与文件集, 什么都没有时回 undefined (回包不出这个字段)。

import type { RoomState } from "./room.js";
import { dutyFacts } from "./room-view.js";
import { clipLine } from "./std.js";

export interface HeldDuty { msg: string; title: string }
/** 一个成员所在的 linked worktree 与它相对基线的改动文件 (已提交 merge-base..HEAD ∪ 未提交)。 */
export interface WorkSpot { name: string; tree: string; files: readonly string[] }
export interface AdvisoryTarget { name: string; held: readonly HeldDuty[]; spot?: WorkSpot }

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

/** 每个被派成员各一两句, 拼成一段; 全空 = undefined。others = 其他在途成员的 worktree (自己那条会被名字滤掉)。 */
export const dispatchAdvisory = (targets: readonly AdvisoryTarget[], others: readonly WorkSpot[]): string | undefined => {
  const lines = targets.flatMap((t) => [heldLine(t), overlapLine(t, others)]).filter((x): x is string => !!x);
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
