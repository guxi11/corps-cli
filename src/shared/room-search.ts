// rolepage 的搜索 (⌘K) —— room 账本时代的版本: 一次查三样: room 名、成员、消息正文。
// 纯函数, 无 IO; 名字由调用方注入 (与 room-view 同一口径)。
//
// 行为照 main 的 role-search: 空格分词、各词都要命中 (不分大小写); 名字以查询开头的排前;
// 消息新的在前, 只回前 MSG_MAX 条但报总数; 片段在第一处命中前后各留一截, 起点落在词/句边界上。
import { splitInline } from "./role-render.js";
import { stamp, type RoomFact } from "./room-view.js";
import { rowText, sameWho, whoKey, type MsgRow, type RenderNames, type RoomState, type Who } from "./room.js";

/** 有人参与的 room = 群聊 (绑定企微的群 / 单聊 / topic / 微信, 或账本里有人发过话); 其余 (wizard 之间的 dm / adhoc) = 会话。 */
export const isPeopleRoom = (r: Pick<RoomFact, "bound" | "kind" | "members">): boolean =>
  r.bound || (r.kind !== "dm" && r.kind !== "adhoc") || r.members.some((m) => m.who.kind === "human");

export interface RoomHit { id: string; kind: string; name: string; group: boolean; preview: string; lastAt: number; members: number }
export interface MemberHit { who: Who; name: string; rooms: number; lastAt: number }
export interface RowHit {
  id: string;
  room: string;
  roomName: string;
  roomKind: string;
  group: boolean;
  author: Who;
  authorName: string;
  toNames: string[];
  at: number;
  snippet: string;
  /** 这一句里命中的处数 (各词出现次数之和)。 */
  hits: number;
}
export interface RoomSearchResult { rooms: RoomHit[]; members: MemberHit[]; msgs: RowHit[]; msgTotal: number }

const ROOM_MAX = 8;
const MEMBER_MAX = 8;
const MSG_MAX = 40;
const SNIP_BEFORE = 24;
const SNIP_LEN = 90;
const SNAP = 12;

export const termsOf = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);
const matches = (terms: readonly string[]) => (s: string): boolean => {
  const low = s.toLowerCase();
  return terms.every((t) => low.includes(t));
};

/** markdown 记号读出来是噪音: 代码围栏、反引号、粗斜体、标题井号、表格竖线与分隔行、链接的 url。 */
const plain = (s: string): string =>
  s.replace(/```[^\n]*\n?/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-*:?\s*$/gm, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[`*_~|]+/g, " ")
    .replace(/\s+/g, " ").trim();

const countOf = (low: string, t: string): number => low.split(t).length - 1;

const BOUNDARY = /[\s,.;:!?，。；：！？、)\]）】」]/;
const snapAt = (text: string, i: number): number => {
  const j = text.slice(i, i + SNAP).search(BOUNDARY);
  return j < 0 ? i : i + j + 1;
};

const snippetOf = (text: string, terms: readonly string[], len = SNIP_LEN): string => {
  if (text.length <= len) return text;
  const low = text.toLowerCase();
  const at = terms.map((t) => low.indexOf(t)).filter((i) => i >= 0).reduce((a, b) => Math.min(a, b), Infinity);
  const raw = Number.isFinite(at) ? Math.max(0, at - SNIP_BEFORE) : 0;
  const from = raw > 0 ? Math.min(snapAt(text, raw), at) : 0;
  const end = from + len;
  return (from ? "…" : "") + text.slice(from, end).trim() + (end < text.length ? "…" : "");
};

export interface RowMatch { row: MsgRow; snippet: string; hits: number }

/** 消息正文命中 (各词都要命中): 正文剥掉 reminder / pasted_content 与 markdown 记号 —— 与气泡里看到的是同一段字。
 *  `keep` 先筛行 (作者 / 时间), 省掉不要的行的正文处理。照账本序, 不排序。 */
export const matchRows = (
  states: readonly RoomState[], terms: readonly string[], keep: (m: MsgRow) => boolean = () => true, len = SNIP_LEN,
): RowMatch[] => {
  if (!terms.length) return [];
  const hit = matches(terms);
  return states.flatMap((s) => s.msgs.filter(keep).flatMap((m): RowMatch[] => {
    const files = (m.files ?? []).map((x) => x.name).join(" ");
    const text = plain(splitInline(rowText({ text: m.text ?? "", origin: m.origin })).body + (files ? " 📎 " + files : ""));
    if (!text || !hit(text)) return [];
    const low = text.toLowerCase();
    return [{ row: m, snippet: snippetOf(text, terms, len), hits: terms.reduce((k, t) => k + countOf(low, t), 0) }];
  }));
};

/** 名字与查询全等的最前, 以查询开头的其次, 其余照原序。 */
const rank = (q: string, name: string): number => { const n = name.toLowerCase(); return n === q ? 2 : n.startsWith(q) ? 1 : 0; };
const prefixFirst = (q: string) => (a: { name: string }, b: { name: string }): number => rank(q, b.name) - rank(q, a.name);

/**
 * `facts` 决定搜哪些 room (调用方已按票据裁过); `roomName` = 显示名 (title > 聊天名 > 短代号)。
 * 消息正文剥掉 reminder / pasted_content 再搜 —— 与气泡里看到的是同一段字。
 */
export const searchRooms = (
  states: readonly RoomState[], facts: readonly RoomFact[], n: RenderNames, roomName: (id: string) => string, q: string,
): RoomSearchResult => {
  const terms = termsOf(q);
  if (!terms.length) return { rooms: [], members: [], msgs: [], msgTotal: 0 };
  const hit = matches(terms);
  const head = terms[0]!;
  const factBy = new Map(facts.map((f) => [f.id, f] as const));
  // roomName 已带上没起名 dm / adhoc 的成员名兜底 (shared/room-label.ts), 与列表 / 图同口径。
  const nameOf = roomName;

  const rooms = facts
    .map((f): RoomHit => ({
      id: f.id, kind: f.kind, name: nameOf(f.id), group: isPeopleRoom(f),
      preview: f.last ? (f.last.authorName ? f.last.authorName + ": " : "") + f.last.preview : "",
      lastAt: f.last?.at ?? 0, members: f.members.length,
    }))
    .filter((r) => hit(r.name))
    .sort((a, b) => prefixFirst(head)(a, b) || b.lastAt - a.lastAt)
    .slice(0, ROOM_MAX);

  const people = new Map<string, MemberHit>();
  for (const f of facts) for (const m of f.members) {
    const k = whoKey(m.who);
    const was = people.get(k);
    const at = f.last?.at ?? 0;
    people.set(k, was ? { ...was, rooms: was.rooms + 1, lastAt: Math.max(was.lastAt, at) } : { who: m.who, name: m.name, rooms: 1, lastAt: at });
  }
  const members = [...people.values()]
    .filter((m) => hit(m.name))
    .sort((a, b) => prefixFirst(head)(a, b) || b.lastAt - a.lastAt)
    .slice(0, MEMBER_MAX);

  const found: RowHit[] = matchRows(states.filter((s) => factBy.has(s.id)), terms).map(({ row: m, snippet, hits }) => {
    const f = factBy.get(m.room)!;
    return {
      id: m.id, room: m.room, roomName: nameOf(m.room), roomKind: f.kind, group: isPeopleRoom(f),
      author: m.author, authorName: n.nameOf(m.author), toNames: (m.to ?? []).map((w) => n.nameOf(w)),
      at: m.at, snippet, hits,
    };
  });
  found.sort((a, b) => b.at - a.at);
  return { rooms, members, msgs: found.slice(0, MSG_MAX), msgTotal: found.length };
};

export interface RowSearchQuery { query: string; author?: Who; since?: number; until?: number; limit?: number }
const SEARCH_LIMIT = 20;
export const SEARCH_LIMIT_MAX = 50;
const SEARCH_SNIP = 200;

const keepOf = (q: RowSearchQuery) => (m: MsgRow): boolean =>
  (!q.author || sameWho(m.author, q.author)) && (q.since === undefined || m.at >= q.since) && (q.until === undefined || m.at < q.until);

/** room_search 的命中收集 (纯): 一批 room 状态 → 命中行。分批调用 (活 room 一批、冷 room 逐个) 后拼起来交给 renderRowMatches。 */
export const matchRowSearch = (states: Iterable<RoomState>, q: RowSearchQuery): RowMatch[] =>
  matchRows([...states], termsOf(q.query), keepOf(q), SEARCH_SNIP);

/**
 * MCP room_search 的回包 (纯文本, 同 room_read 的行形): 新的在前, 一行一条
 * `[时刻 · room] [id] 作者 → 收件人 [status]: 片段`; 命中多于 limit 时末行给往前翻的 `until`。
 * `note` = 附在末尾的一行说明 (冷 room 没扫全时告诉调用方)。
 */
export const renderRowMatches = (
  matches: readonly RowMatch[], q: RowSearchQuery, n: RenderNames, now = Date.now(), note = "",
): { text: string; shown: number; total: number } => {
  const found = [...matches].sort((a, b) => b.row.at - a.row.at);
  const page = found.slice(0, Math.min(Math.max(1, Math.floor(q.limit ?? SEARCH_LIMIT)), SEARCH_LIMIT_MAX));
  const line = ({ row: m, snippet }: RowMatch): string =>
    "[" + stamp(m.at, now) + " · " + n.roomLabel(m.room) + "] [" + m.id + "] " + n.nameOf(m.author)
    + (m.to?.length ? " → " + m.to.map(n.nameOf).join(", ") : "") + (m.status ? " [" + m.status + "]" : "") + ": " + snippet;
  const more = found.length > page.length
    ? "\n…还有 " + (found.length - page.length) + " 条更早的命中: 收窄 query / name / room, 或 until=\"" + new Date(page.at(-1)!.row.at).toISOString() + "\" 往前翻"
    : "";
  const head = found.length ? "命中 " + found.length + " 条 (新的在前)\n" : "没有命中: " + q.query;
  return { text: head + page.map(line).join("\n") + more + (note ? "\n" + note : ""), shown: page.length, total: found.length };
};

/** `states` = 调用方圈定的搜索范围 (全部活 room 或单个)。 */
export const renderRowSearch = (
  states: readonly RoomState[], q: RowSearchQuery, n: RenderNames, now = Date.now(),
): { text: string; shown: number; total: number } => renderRowMatches(matchRowSearch(states, q), q, n, now);

// ── 冷 (已归档) room ─────────────────────────────────────────────────────
// 归档 room 的账本在 rooms-archive/<id>.jsonl.gz, 不在 ids() 里。搜它要一个一个解压、折成状态、取命中、
// 随即丢掉状态 (内存里同时只有一个 room 的账本); 不恢复它 (恢复会让唤醒泵 / 看门狗重新扫它)。
// 扫描有硬上限 (按原文件字节累计), 超出的不扫但如实报数。

/** 一次搜索最多解压多少原文件字节的冷账本 (≈ 内存里同时只有一个, 这里限的是 CPU / 时间)。 */
export const COLD_SCAN_MAX_BYTES = 128 * 1024 * 1024;
/** 一次搜索最多扫多少个冷 room。 */
export const COLD_SCAN_MAX_ROOMS = 1000;
/** 单个冷 room 原文件超过这么多字节就不扫 (同步折账本 + 正则会堵事件循环, 峰值内存约原文 × 3~4); 计入 oversize 并在末行报数。 */
export const COLD_ROOM_MAX_BYTES = 16 * 1024 * 1024;

/** 索引里一个冷 room 够做预筛的字段 (`ArchiveEntry` 的子集, shared 不依赖 daemon)。 */
export interface ColdEntry { id: string; size: number; lastWriteAt: number; openedAt?: number }

/**
 * 纯: 哪些冷 room 值得解压。时间窗外的 (最后写入早于 since / 开房晚于 until) 不扫也不算「没扫到」;
 * 其余新的在前, 累计超过字节 / 个数上限就停, 剩下的计入 skipped。
 */
export const planColdScan = (
  entries: readonly ColdEntry[], q: Pick<RowSearchQuery, "since" | "until">,
  caps: { bytes?: number; rooms?: number; room?: number } = {},
): { pick: ColdEntry[]; skipped: number; oversize: number } => {
  const maxBytes = caps.bytes ?? COLD_SCAN_MAX_BYTES, maxRooms = caps.rooms ?? COLD_SCAN_MAX_ROOMS, maxRoom = caps.room ?? COLD_ROOM_MAX_BYTES;
  const inWindow = entries
    .filter((e) => (q.since === undefined || e.lastWriteAt >= q.since) && (q.until === undefined || e.openedAt === undefined || e.openedAt < q.until))
    .sort((a, b) => b.lastWriteAt - a.lastWriteAt);
  const pick: ColdEntry[] = [];
  let bytes = 0, oversize = 0;
  for (const e of inWindow) {
    if (pick.length >= maxRooms) break;
    // 单个太大的不扫 (计 oversize), 后面的小 room 照常扫; 总字节放不下它也只是跳过它, 不拖累后面更小的。
    if (e.size > maxRoom) { oversize++; continue; }
    if (bytes + e.size > maxBytes) continue;
    pick.push(e); bytes += e.size;
  }
  return { pick, skipped: inWindow.length - pick.length - oversize, oversize };
};

export interface ColdScan { matches: RowMatch[]; scanned: number; unreadable: number; skipped: number; oversize: number }

/** 逐个读冷 room (read 读不出 = undefined, 计 unreadable) 取命中; `inScope` 先按成员等条件筛。 */
export const scanColdRooms = async (
  plan: { pick: readonly ColdEntry[]; skipped: number; oversize?: number }, q: RowSearchQuery,
  read: (id: string) => Promise<RoomState | undefined>, inScope: (s: RoomState) => boolean = () => true,
): Promise<ColdScan> => {
  const { pick, skipped, oversize = 0 } = plan;
  const out: ColdScan = { matches: [], scanned: 0, unreadable: 0, skipped, oversize };
  for (const e of pick) {
    const st = await read(e.id);
    if (!st) { out.unreadable++; continue; }
    out.scanned++;
    if (inScope(st)) out.matches.push(...matchRowSearch([st], q));
  }
  return out;
};

/** 回包末行: 冷 room 没扫全才说话 (扫全了就不多这一行)。 */
export const coldNote = (c: Pick<ColdScan, "skipped" | "unreadable"> & { oversize?: number }): string => {
  const parts = [
    c.oversize ? c.oversize + " 个归档 room 单个超过 " + COLD_ROOM_MAX_BYTES / 1048576 + "MB 没扫 (要看它用 room_read, 会先恢复)" : "",
    c.skipped ? c.skipped + " 个归档 room 超出单次扫描上限没扫 (收窄 room / since / until 再搜)" : "",
    c.unreadable ? c.unreadable + " 个归档 room 读不出 (账本损坏或刚被恢复)" : "",
  ].filter(Boolean);
  return parts.length ? "(" + parts.join("; ") + ")" : "";
};
