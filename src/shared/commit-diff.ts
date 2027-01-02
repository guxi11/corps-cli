// 一轮的「提交 diff」(chat detail 的 commit chip / 过程块「diff」→ GET /api/diff): 以 git 为准。
// 只靠工具调用重建不了 diff —— 多数成员用 Bash (python heredoc / sed -i) 改文件, 那些改动在调用里看不见;
// 但交付都 commit, 所以这里只认 sha, 真正的内容由 git show 给。
//
// 本文件: sha 候选 / 仓库目录 / git show 参数 / git show 输出解析都是纯函数; 跑 git 的 IO 在 git-show.ts,
// 由路由以 CommitReader 注入 (同 TranscriptReader), 没注入 = available:false。
import { isAbsolute, resolve } from "node:path";
import type { TurnDetailRecord, TurnItem } from "./detail-store.js";
import { digestTurn } from "./turn-digest.js";
import { strOrEmpty, uniq } from "./std.js";

/** git 读口: 在 dir 里 `git show` 一个 commit (patch = 带补丁; 否则只有 --stat)。认不出 / 跑不了 = undefined。 */
export interface CommitReader {
  show: (dir: string, sha: string, patch: boolean) => Promise<GitShowOut | undefined>;
}
/** truncated = 输出超了上限 (或超时前只读到一部分), out 是前面那一截。 */
export interface GitShowOut { out: string; truncated: boolean }

export const SHA_RE = /^[0-9a-f]{7,40}$/;
/** 正文里的 hex 词: 前后不贴字母数字 (`791e18e..928a114` 两段都认)。 */
const HEX_WORD = /(?<![0-9A-Za-z_])[0-9a-f]{7,40}(?![0-9A-Za-z_])/g;
/** 一轮正文里收的候选上限: 日志类回包可能满屏 hex, 只用来判「提没提过」, 不必收全。 */
export const CAND_MAX = 2000;

/** 结构化入参里的所有字符串 (不走 JSON.stringify: `\n` 转义后会把行首的 sha 粘到 `n` 上)。 */
const stringsOf = (v: unknown): string[] =>
  typeof v === "string" ? [v]
    : Array.isArray(v) ? v.flatMap(stringsOf)
      : v && typeof v === "object" ? Object.values(v as Record<string, unknown>).flatMap(stringsOf) : [];

const textsOf = (i: TurnItem): string[] =>
  i.t === "tool_use" ? stringsOf(i.toolInput) : i.t === "tool_result" || i.t === "text" ? [i.body] : [];

/** 一轮正文 (tool_use 入参 / tool_result / text) 里出现过的 7–40 位 hex, 去重、小写。 */
export const shaCandidates = (items: readonly TurnItem[]): string[] =>
  uniq(items.flatMap(textsOf).flatMap((s) => s.match(HEX_WORD) ?? [])).slice(0, CAND_MAX);

/** 这一轮可看的 sha: digest 从 git 输出认出的提交 ∪ 正文里提过的 hex (交代那一轮只写 `commit <sha>`, 提交可能在更早一轮)。
 *  是不是 commit 由 git 判 (`<sha>^{commit}`), 这里只管「这一轮提没提过」。 */
export const turnShas = (items: readonly TurnItem[]): string[] => uniq([...digestTurn(items).commits, ...shaCandidates(items)]);

/** 请求的 sha 在不在集合里: 前缀互认 (digest 记 7 位, chip 给 9 位, 正文可能写全 40 位)。 */
export const shaAllowed = (allowed: readonly string[], sha: string): boolean =>
  SHA_RE.test(sha) && allowed.some((c) => c.startsWith(sha) || sha.startsWith(c));

const CD_LEAD = /^\s*cd\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)/;
const GIT_C = /\bgit\s+-C\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g;
const unquote = (s: string): string => s.replace(/^(["'])(.*)\1$/, "$2");
export const DIRS_MAX = 6;

/** git 在哪儿跑: 轮记录的 cwd 在前, 再是这一轮 Bash 命令开头 `cd <dir> &&` / `git -C <dir>` 的目录 (按出现先后)。
 *  `~` 按 home 展开, 相对路径按 cwd 解析 (没有 cwd 就丢掉); 只留绝对路径。 */
export const repoDirs = (cwd: string | undefined, items: readonly TurnItem[], home = ""): string[] => {
  const abs = (raw: string): string => {
    const p = unquote(raw);
    const h = p === "~" || p.startsWith("~/") ? (home ? home + p.slice(1) : "") : p;
    return !h ? "" : isAbsolute(h) ? resolve(h) : cwd && isAbsolute(cwd) ? resolve(cwd, h) : "";
  };
  const cmds = items.flatMap((i) => (i.t === "tool_use" && i.toolName.toLowerCase() === "bash" ? [strOrEmpty((i.toolInput as { command?: unknown } | null)?.command)] : []));
  const found = cmds.flatMap((c) => [CD_LEAD.exec(c)?.[1] ?? "", ...[...c.matchAll(GIT_C)].map((m) => m[1]!)]);
  return uniq([cwd && isAbsolute(cwd) ? resolve(cwd) : "", ...found.filter(Boolean).map(abs)].filter(Boolean)).slice(0, DIRS_MAX);
};

// ── git show ──
/** 头: RS 包起来的 7 个字段 (US 分隔), 之后是 --stat, 再之后 (patch) 是 diff。 */
export const SHOW_FORMAT = "%x1e%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%b%x1e";

/** git show 的参数: 只认 commit (`^{commit}`, blob / tree sha 报错); 合并提交按第一父画; 外部 diff / textconv 不跑。 */
export const showArgs = (dir: string, sha: string, patch: boolean): string[] => [
  "-C", dir, "-c", "core.quotePath=false", "show", "--no-color", "--no-ext-diff", "--no-textconv", "--diff-merges=first-parent", "-M", "--stat=200",
  ...(patch ? ["--patch"] : []), `--format=${SHOW_FORMAT}`, `${sha}^{commit}`, "--",
];

export interface CommitInfo {
  sha: string; short: string; author: string;
  /** 提交时刻 (ms)。 */
  at: number;
  subject: string; body: string;
  /** --stat 的末行: `3 files changed, 10 insertions(+), 2 deletions(-)`; 空提交 = 空。 */
  summary: string;
}
export interface DiffHunk { head: string; oldStart: number; newStart: number; lines: string[] }
export interface DiffFile {
  path: string;
  /** 改名 / 复制的原路径。 */
  from?: string;
  /** A 新增 · D 删除 · R 改名 · C 复制 · M 修改。 */
  status: "A" | "D" | "R" | "C" | "M";
  binary?: boolean;
  add: number; del: number;
  hunks: DiffHunk[];
}
export interface CommitDiff extends CommitInfo {
  /** --stat 的文件行 (截断时用它告诉人后面还有哪些文件没显示)。 */
  stat: string[];
  files: DiffFile[];
  /** 原始 unified patch (前端 diff2html 吃它); 截断时只留完整的文件 / hunk (见 wholePatch)。 */
  patch: string;
  truncated: boolean;
}

const BODY_MAX = 4000;
const STAT_MAX = 500;

/** 头 + 余下部分; 头不完整 (输出截在头里 / 不是 git show 的输出) = undefined。 */
export const parseHead = (raw: string): { info: Omit<CommitInfo, "summary">; rest: string } | undefined => {
  const a = raw.indexOf("\x1e"), b = a < 0 ? -1 : raw.indexOf("\x1e", a + 1);
  if (b < 0) return undefined;
  const [sha = "", short = "", author = "", at = "", subject = "", body = ""] = raw.slice(a + 1, b).split("\x1f");
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return undefined;
  const bd = body.trim();
  return { info: { sha, short, author, at: Number(at) * 1000 || 0, subject, body: bd.length > BODY_MAX ? `${bd.slice(0, BODY_MAX)}…` : bd }, rest: raw.slice(b + 1) };
};

const DIFF_START = /^diff --(?:git|cc) /m;
const SUMMARY = /^\s*\d+ files? changed\b.*$/m;

/** 头之后、第一个 `diff --git` 之前 = --stat (patch 模式 git 先打一行 `---`)。 */
export const parseStat = (rest: string): { stat: string[]; summary: string; patch: string } => {
  const m = DIFF_START.exec(rest), head = m ? rest.slice(0, m.index) : rest;
  const lines = head.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() && l.trim() !== "---");
  const summary = (SUMMARY.exec(head)?.[0] ?? "").trim();
  return { stat: lines.filter((l) => l.trim() !== summary).map((l) => l.trim()).slice(0, STAT_MAX), summary, patch: m ? rest.slice(m.index) : "" };
};

const HUNK = /^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@+/;
const unq = (p: string): string => (p.startsWith("\"") && p.endsWith("\"") ? p.slice(1, -1) : p);
const stripAB = (p: string): string => unq(p).replace(/^[ab]\//, "");
/** `diff --git a/X b/X` 里的路径 (没有 ---/+++ 行的纯改名 / 二进制 / 模式变更才用它): 两半等长时对半切。 */
const pathOfGitLine = (line: string): string => {
  const s = line.replace(/^diff --(?:git|cc) /, "");
  const half = (s.length - 1) / 2;
  return Number.isInteger(half) && s[half] === " " ? stripAB(s.slice(half + 1)) : stripAB(s.split(" ").pop() ?? s);
};

/** 一个文件的那一段 (`diff --git` 起到下一个之前) → DiffFile。 */
const parseFile = (chunk: string): DiffFile => {
  const lines = chunk.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const h0 = lines.findIndex((l) => HUNK.test(l));
  const meta = h0 < 0 ? lines : lines.slice(0, h0);
  const val = (pre: string): string | undefined => { const l = meta.find((x) => x.startsWith(pre)); return l === undefined ? undefined : l.slice(pre.length); };
  const minus = val("--- "), plus = val("+++ ");
  const renameTo = val("rename to ") ?? val("copy to "), renameFrom = val("rename from ") ?? val("copy from ");
  const status: DiffFile["status"] = val("new file mode") !== undefined ? "A" : val("deleted file mode") !== undefined ? "D"
    : val("rename to ") !== undefined ? "R" : val("copy to ") !== undefined ? "C" : "M";
  const path = plus && plus !== "/dev/null" ? stripAB(plus) : minus && minus !== "/dev/null" ? stripAB(minus) : renameTo ? unq(renameTo) : pathOfGitLine(lines[0] ?? "");
  const hunks = (h0 < 0 ? [] : lines.slice(h0)).reduce<DiffHunk[]>((acc, l) => {
    const m = HUNK.exec(l);
    if (m) return [...acc, { head: l, oldStart: Number(m[1]), newStart: Number(m[2]), lines: [] }];
    acc[acc.length - 1]?.lines.push(l);
    return acc;
  }, []);
  const count = (c: string): number => hunks.reduce((n, h) => n + h.lines.filter((l) => l[0] === c).length, 0);
  return {
    path, ...(renameFrom && (status === "R" || status === "C") ? { from: unq(renameFrom) } : {}), status,
    ...(meta.some((l) => /^Binary files .* differ$|^GIT binary patch$/.test(l)) ? { binary: true } : {}),
    add: count("+"), del: count("-"), hunks,
  };
};

/** patch 部分 → 按文件切。 */
export const parsePatch = (patch: string): DiffFile[] =>
  patch ? patch.split(/^(?=diff --(?:git|cc) )/m).filter((c) => DIFF_START.test(c)).map(parseFile) : [];

const HUNK_LEN = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** 一个文件段里完整 hunk 的末尾 (行下标, 不含); 按 @@ 头写的新旧行数核, 缺行的那个 hunk 及其后都不算。没有完整 hunk = -1。 */
const wholeHunksEnd = (lines: readonly string[]): number => {
  let end = -1, i = lines.findIndex((l) => HUNK_LEN.test(l));
  while (i >= 0 && i < lines.length) {
    const m = HUNK_LEN.exec(lines[i]!);
    if (!m) break;
    let old = Number(m[1] ?? 1), neu = Number(m[2] ?? 1), j = i + 1;
    for (; j < lines.length && (old > 0 || neu > 0); j++) {
      const c = lines[j]![0];
      if (c === " ") { old--; neu--; } else if (c === "-") old--; else if (c === "+") neu--; else if (c !== "\\") break;
    }
    if (old > 0 || neu > 0) break;
    while (j < lines.length && lines[j]![0] === "\\") j++;   // 「\ No newline at end of file」随前一行
    end = i = j;
  }
  return end;
};

/** 截断的 patch 只留完整的文件与 hunk (diff2html 吃半个 hunk 会错位): 半截的末行丢掉; 只有末个文件可能不完整 ——
 *  留到它最后一个行数核得上的 hunk, 一个都没有 (含只有头、没有 hunk 的: 看不出头是否完整) 就整个丢。没截断 = 原样。 */
export const wholePatch = (patch: string, truncated: boolean): string => {
  if (!truncated || !patch) return patch;
  const files = patch.slice(0, patch.lastIndexOf("\n") + 1).split(/^(?=diff --(?:git|cc) )/m).filter((c) => DIFF_START.test(c));
  const lines = (files.pop() ?? "").split("\n").slice(0, -1);
  const end = wholeHunksEnd(lines);
  return files.join("") + (end < 0 ? "" : `${lines.slice(0, end).join("\n")}\n`);
};

/** 整段 git show 输出 → CommitDiff; 不是 git show 的输出 = undefined。 */
export const parseShow = (raw: string, truncated = false): CommitDiff | undefined => {
  const h = parseHead(raw);
  if (!h) return undefined;
  const s = parseStat(h.rest);
  return { ...h.info, summary: s.summary, stat: s.stat, files: parsePatch(s.patch), patch: wholePatch(s.patch, truncated), truncated };
};

// ── /api/diff 的判定 (reader 注入, 可用临时仓库测) ──
export interface DiffAnswer { status: number; body: Record<string, unknown> }

/** 依次在 dirs 里试, 第一个认得这个 sha 的仓库的输出。 */
const firstShow = async (reader: CommitReader, dirs: readonly string[], sha: string, patch: boolean): Promise<GitShowOut | undefined> => {
  for (const d of dirs) {
    const out = await reader.show(d, sha, patch).catch(() => undefined);
    if (out && parseHead(out.out)) return out;
  }
  return undefined;
};

const infoOf = (d: CommitDiff): CommitInfo => ({ sha: d.sha, short: d.short, author: d.author, at: d.at, subject: d.subject, body: d.body, summary: d.summary });

/** 一轮 + 请求的 sha → 回包。轮的可见性由路由先判 (不可见 = 404, 不会走到这里)。
 *  不给 sha = 列出这一轮 digest 认出的提交 (sha + subject + --stat 摘要; 仓库里找不到的标 missing);
 *  给 sha: 格式不对 = 400, 不在这一轮提过的集合里 = 403, 哪个仓库都不认得 = 404。 */
export const answerDiff = async (reader: CommitReader, r: TurnDetailRecord, sha: string, home = ""): Promise<DiffAnswer> => {
  const dirs = repoDirs(r.cwd, r.items, home);
  if (!sha) {
    const shas = digestTurn(r.items).commits;
    const commits = await Promise.all(shas.map(async (s) => {
      const out = await firstShow(reader, dirs, s, false);
      const d = out && parseShow(out.out);
      return d ? infoOf(d) : { short: s, missing: true };
    }));
    return { status: 200, body: { ok: true, available: true, turn: r.id, commits } };
  }
  if (!SHA_RE.test(sha)) return { status: 400, body: { ok: false, error: "sha 要 7–40 位十六进制" } };
  if (!shaAllowed(turnShas(r.items), sha)) return { status: 403, body: { ok: false, error: "这一轮没有提到这个 commit" } };
  const out = await firstShow(reader, dirs, sha, true);
  const d = out && parseShow(out.out, out.truncated);
  if (!d) return { status: 404, body: { ok: false, error: dirs.length ? "在这一轮的仓库里找不到这个 commit (可能已被改写 / 仓库已删)" : "这一轮没有记录工作目录, 不知道在哪个仓库找" } };
  return { status: 200, body: { ok: true, available: true, turn: r.id, commit: d, truncated: d.truncated } };
};
