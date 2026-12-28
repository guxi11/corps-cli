// 成员「完整上下文历史」的读模型 (GET /api/transcript): 一个会话 transcript (jsonl) → 连续时间线项, 可翻页。
// 纯函数 + 一个字节读口 (ByteSource): 不碰 daemon 全局, 测试里拿 Buffer 就能跑。
//
// 与 turn store 的分工: turn store 是「某条回答是怎么做出来的」(24h、按轮切), 这里是「整个会话它读到过什么」
// (全量、盘上 transcript 是唯一来源, /clear · /new 之前的旧会话也读得到)。
//
// 翻页: 游标 = 行首字节偏移。默认读最新一页 (before = 文件尾), 每页返回 `prev` (更早一页的 before; 0 = 已到头);
// 一页里按行取整 (一行里的块不拆), 凑够 `limit` 个时间线项为止。大文件不整读: 从尾往前按 256KB 一块读。
// 截断: 长文本 / 工具结果默认只给前 N 字 + `more` (全文长度), `itemAt` 凭 (行偏移, 块序号) 取回全文。
import { parseReminders, reminderLabel } from "./reminder.js";

/** 字节读口: 同步随机读 (daemon 用 fs.readSync; 测试用 Buffer)。 */
export interface ByteSource {
  size: number;
  read: (start: number, end: number) => Buffer;
  /** 后端自己的 jsonl 行适配 (codebuddy / codex → claude 形状); 缺省 = 本来就是 claude 形状。返回 null = 丢这一行。 */
  normalize?: (raw: unknown) => unknown;
}

export type TlKind = "user" | "text" | "think" | "tool" | "result" | "cut" | "note";

export interface TlItem {
  /** 所在行的行首字节偏移 + 行内块序号: (at, i) 唯一定位一项, 取全文就凭它。 */
  at: number;
  i: number;
  ts: number;
  k: TlKind;
  text: string;
  /** 被截断时的全文长度 (字符数)。 */
  more?: number;
  /** tool / result: 工具名; result 的名字靠同页里配对的 tool_use 补, 配不上留空。 */
  name?: string;
  /** tool_use id (tool / result 配对用)。 */
  id?: string;
  err?: true;
  /** user: 被折叠掉的 reminder 块的种类标签 (charter / roster / hint …), 原文不铺开。 */
  tags?: string[];
}

export interface TlPage {
  items: TlItem[];
  /** 更早一页的游标 (传回 before); 0 = 已经到头。 */
  prev: number;
  /** 文件此刻的字节数 (前端据此判断「有新内容」)。 */
  size: number;
}

export const PAGE_ITEMS = 60;
const CHUNK = 256 * 1024;
/** 一次请求最多往回扫这么多字节 (噪声行很多的文件里一页可能扫很久; 扫够了就带着游标先回, 前端接着翻)。 */
const SCAN_MAX = 16 * 1024 * 1024;
/** 单行大到这个程度还没找到行首: 放弃往回读 (当作到头)。 */
const LINE_HARD_MAX = 64 * 1024 * 1024;

export const TEXT_MAX = 1500;
const THINK_MAX = 400;
const TOOL_MAX = 240;
const RESULT_MAX = 600;

const clip = (s: string, max: number): { text: string; more?: number } =>
  s.length > max ? { text: s.slice(0, max), more: s.length } : { text: s };

// ── 文本折叠 ───────────────────────────────────────────────────────

const PASTED_TAG_RE = /<pasted_content id="[^"]*">\n?|\n?<\/pasted_content(?:\s+id="[^"]*")?>/g;
const SLASH_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const SLASH_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const SLASH_MSG_RE = /<command-message>[\s\S]*?<\/command-message>\s*/g;
const LOCAL_OUT_RE = /<local-command-(?:stdout|caveat)>([\s\S]*?)<\/local-command-(?:stdout|caveat)>/g;
const TASK_NOTE_RE = /<task-notification>[\s\S]*?<\/task-notification>/g;

/** 一段用户输入 → 正文 + reminder 种类标签。不认的标签原样留在正文里 (宁可多露一点, 不吞话)。 */
export const foldUserText = (raw: string): { text: string; tags: string[] } => {
  const unwrapped = raw.replace(PASTED_TAG_RE, "");
  const tags = parseReminders(unwrapped).map((r) => reminderLabel(r).label);
  const noReminder = parseReminders(unwrapped).reduce((s, r) => s.replace(r.raw, ""), unwrapped);
  const slash = SLASH_NAME_RE.exec(noReminder)?.[1]?.trim() ?? "";
  const args = SLASH_ARGS_RE.exec(noReminder)?.[1]?.trim() ?? "";
  const notes = [...noReminder.matchAll(TASK_NOTE_RE)].map((m) => (/<summary>([\s\S]*?)<\/summary>/.exec(m[0])?.[1] ?? "后台任务通知").trim());
  const body = noReminder
    .replace(SLASH_NAME_RE, "").replace(SLASH_ARGS_RE, "").replace(SLASH_MSG_RE, "")
    .replace(LOCAL_OUT_RE, (_, o: string) => o).replace(TASK_NOTE_RE, "")
    .trim();
  return { text: [slash ? slash + (args ? " " + args : "") : "", ...notes, body].filter(Boolean).join("\n"), tags };
};

/** 工具入参一行摘要: 挑最能说明「它在干什么」的那个字段, 没有就压缩的 JSON。 */
const PRIMARY_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt", "text", "to", "name", "skill"] as const;
export const toolSummary = (input: unknown): string => {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return input === undefined ? "" : String(input);
  const o = input as Record<string, unknown>;
  const key = PRIMARY_KEYS.find((k) => typeof o[k] === "string" && (o[k] as string).trim());
  const rest = Object.keys(o).length;
  return key ? String(o[key]).replace(/\s+/g, " ") + (rest > 1 ? "  +" + (rest - 1) : "") : JSON.stringify(o);
};

const prettyInput = (input: unknown): string => {
  if (typeof input === "string") return input;
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
};

const resultText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content.map((b) => {
    const x = b as { type?: string; text?: string };
    return x?.type === "text" ? x.text ?? "" : x?.type === "image" ? "[图片]" : "";
  }).filter(Boolean).join("\n");
};

// ── 一行 → 时间线项 ─────────────────────────────────────────────────

interface Block { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }
interface Row { type?: string; subtype?: string; timestamp?: string; isMeta?: boolean; isSidechain?: boolean; content?: unknown; message?: { role?: string; content?: unknown } }

const MAX_FULL = Number.POSITIVE_INFINITY;
const KEEP_TYPES = new Set(["user", "assistant", "system"]);
/** 行首 `{"type":"xxx"` 一眼就是 claude 系的簿记行 (api-request-blob 一行动辄几百 KB): 不 parse。
 *  别家后端的行 (codebuddy 的 message / function_call …) 不在名单里, 照常 parse 再交 normalize。 */
const NOISE_HEAD_RE = /^\{"type":"(?:api-request[a-z-]*|file-history-snapshot|data-flow-records|attachment|last-prompt|mode|permission-mode|session-owner|atis-latch|ai-title|tools-used|queue-operation|summary)"/;

/** 一行 jsonl → 时间线项。`full` = 不截断 (itemAt 用)。parse 失败 / 非对话行 = []。 */
export const itemsOfLine = (line: string, at: number, normalize?: ByteSource["normalize"], full = false): TlItem[] => {
  if (NOISE_HEAD_RE.test(line)) return [];
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return []; }
  const row = (normalize ? normalize(raw) : raw) as Row | null;
  if (!row || !row.type || !KEEP_TYPES.has(row.type) || row.isSidechain) return [];
  const ts = row.timestamp ? Date.parse(row.timestamp) || 0 : 0;
  const lim = (s: string, max: number) => (full ? { text: s } : clip(s, max));

  if (row.type === "system") {
    return row.subtype === "compact_boundary" ? [{ at, i: 0, ts, k: "cut", text: "上下文已压缩 (compact)" }] : [];
  }
  if (row.isMeta) return [];
  const content = row.message?.content;
  const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Block[]) : [];

  return blocks.flatMap((b, i): TlItem[] => {
    if (!b) return [];
    if (row.type === "user") {
      if (b.type === "tool_result") {
        const err = b.is_error ? { err: true as const } : {};
        return [{ at, i, ts, k: "result", id: b.tool_use_id ?? "", ...lim(resultText(b.content), RESULT_MAX), ...err }];
      }
      if (b.type === "text" && typeof b.text === "string") {
        const f = foldUserText(b.text);
        if (!f.text && !f.tags.length) return [];
        return [{ at, i, ts, k: "user", ...lim(f.text, TEXT_MAX), ...(f.tags.length ? { tags: f.tags } : {}) }];
      }
      return b.type === "image" ? [{ at, i, ts, k: "note", text: "[图片]" }] : [];
    }
    if (b.type === "text" && b.text?.trim()) return [{ at, i, ts, k: "text", ...lim(b.text, TEXT_MAX) }];
    if (b.type === "thinking" && b.thinking?.trim()) return [{ at, i, ts, k: "think", ...lim(b.thinking, THINK_MAX) }];
    if (b.type === "tool_use") {
      return [{ at, i, ts, k: "tool", name: b.name ?? "", id: b.id ?? "", ...(full ? { text: prettyInput(b.input) } : clip(toolSummary(b.input), TOOL_MAX)) }];
    }
    return [];
  });
};

/** result 项补工具名: 同页里找得到配对的 tool_use 就用它的名字。 */
const withToolNames = (items: TlItem[]): TlItem[] => {
  const names = new Map(items.filter((x) => x.k === "tool" && x.id).map((x) => [x.id!, x.name ?? ""] as const));
  return items.map((x) => (x.k === "result" && x.id && names.has(x.id) ? { ...x, name: names.get(x.id)! } : x));
};

// ── 翻页 ───────────────────────────────────────────────────────────

const NL = 0x0a;

/** 往回读一页: 以 `before` (行首偏移; 缺省 = 文件尾) 为界, 取它之前最近的 `limit` 个项 (按行取整), 时间正序。 */
export const pageBefore = (src: ByteSource, before?: number, limit = PAGE_ITEMS): TlPage => {
  const end = Math.max(0, Math.min(before ?? src.size, src.size));
  const groups: TlItem[][] = [];   // 新 → 旧, 每行一组
  let count = 0;
  let oldestAt = end;              // 已处理的最旧一行的行首
  let buf: Buffer = Buffer.alloc(0);   // 覆盖 [bufStart, end) 里还没处理的那一段 (只剩最前面那个可能不完整的片段)
  let bufStart = end;
  let scanned = 0;
  let reachedStart = end === 0;

  while (!reachedStart && count < limit) {
    if (groups.length > 0 && scanned >= SCAN_MAX) break;
    if (end - bufStart >= LINE_HARD_MAX) { reachedStart = true; break; }
    const newStart = Math.max(0, bufStart - CHUNK);
    buf = Buffer.concat([src.read(newStart, bufStart), buf]);
    scanned += bufStart - newStart;
    bufStart = newStart;
    // 本块里的完整行: 从最后一个换行往前切; 最前面一段在 bufStart>0 时可能不完整, 留到下一块。
    const complete = bufStart === 0;
    let segEnd = buf.length;
    while (segEnd > 0 && count < limit) {
      const nl = buf.lastIndexOf(NL, segEnd - 1);
      if (nl < 0 && !complete) break;
      const s = nl + 1;
      if (s < segEnd) {
        const at = bufStart + s;
        const line = buf.toString("utf8", s, segEnd);
        const its = itemsOfLine(line, at, src.normalize);
        oldestAt = at;
        if (its.length) { groups.push(its); count += its.length; }
      }
      segEnd = nl < 0 ? 0 : nl;
      if (nl < 0) break;
    }
    buf = buf.subarray(0, segEnd);
    if (complete && segEnd === 0) reachedStart = true;
    if (count >= limit) break;
  }
  const prev = reachedStart && count < limit ? 0 : oldestAt;
  return { items: withToolNames(groups.reverse().flat()), prev: prev > 0 ? prev : 0, size: src.size };
};

/** 取回一项的全文 (行偏移 + 块序号): 读那一行 (往后读到换行), 不截断地再折一遍。找不到 = undefined。 */
export const itemAt = (src: ByteSource, at: number, i: number): TlItem | undefined => {
  if (at < 0 || at >= src.size) return undefined;
  let buf: Buffer = Buffer.alloc(0);
  let pos = at;
  while (pos < src.size) {
    const next = Math.min(src.size, pos + CHUNK);
    buf = Buffer.concat([buf, src.read(pos, next)]);
    pos = next;
    if (buf.includes(NL) || buf.length >= LINE_HARD_MAX) break;
  }
  const nl = buf.indexOf(NL);
  const line = buf.toString("utf8", 0, nl < 0 ? buf.length : nl);
  return itemsOfLine(line, at, src.normalize, true).find((x) => x.i === i);
};

// ── 会话选择 ───────────────────────────────────────────────────────

export interface SessionPick {
  sid: string;
  /** 往前数第几个: 0 = 最近 / 当前。fork 来源不计入序号 (-1)。 */
  age: number;
  /** 活绑定上的当前会话 (只有 age 0 且成员此刻有绑定才算)。 */
  current: boolean;
  /** 克隆的 fork 来源会话 (克隆自它; 它的历史在克隆的 transcript 里也复制了一份, 但这里仍可单独读)。 */
  fork?: true;
}

/** target 用过的 sid (旧 → 新) → 新 → 旧的可选列表; fork 来源排最后。 */
export const pickSessions = (sids: readonly string[], opts: { bound: boolean; ancestor?: string }): SessionPick[] => {
  const uniq = [...new Set(sids)];
  const list: SessionPick[] = [...uniq].reverse().map((sid, age) => ({ sid, age, current: age === 0 && opts.bound }));
  return opts.ancestor && !uniq.includes(opts.ancestor) ? [...list, { sid: opts.ancestor, age: -1, current: false, fork: true }] : list;
};

/** 请求里的 sid (全 id 或唯一前缀 ≥ 6 位; 缺省 = 最新) → 只在候选里选。选不中 = undefined (不是「读任意文件」的口子)。 */
export const resolveSid = (picks: readonly SessionPick[], ref: string): SessionPick | undefined => {
  const r = ref.trim().toLowerCase();
  if (!r) return picks[0];
  if (!/^[0-9a-f-]{6,}$/.test(r)) return undefined;
  const hit = picks.filter((p) => p.sid.toLowerCase().startsWith(r));
  return hit.length === 1 ? hit[0] : undefined;
};
