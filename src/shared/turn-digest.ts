// 一轮的「过程摘要」—— 把一串工具调用折成一行人话: 几次调用 / 改了哪几个文件 / 提交了什么 / 花了多久,
// 以及「此刻正在做什么」(最后一次调用)。纯函数, 无 IO, 不落盘: rolepage 的过程条 (收起态) 和树节点的「做」一段都读它。
//
// 抓不全就是没有: 只认 Claude 系 CLI 的 Edit / Write / MultiEdit / NotebookEdit 与 Bash 的 git 输出;
// codex 等别的后端的工具名认不出来, 摘要里就只剩调用数与耗时, 不报错、不瞎猜。
import type { DetailRecord, TurnDetailRecord, TurnItem } from "./detail-store.js";
import { firstSentence } from "./duty-title.js";
import { clipLine, strOrEmpty, uniq } from "./std.js";

type Use = Extract<TurnItem, { t: "tool_use" }>;
type Result = Extract<TurnItem, { t: "tool_result" }>;

/** 一次调用 (配好对的 tool_use + tool_result), 摘要的输入单位。 */
export interface ToolEvent { name: string; input: unknown; result?: string; ts: number }

export interface TurnDigest {
  /** 工具调用次数 (含 ToolSearch / 写账本的 chat_* —— 与过程框头的计数同口径)。 */
  calls: number;
  /** 改过 (Edit / Write …) 的文件, 去重, 最多 FILES_MAX 个 (显示用短路径); 多出来的个数在 filesMore。 */
  files: string[];
  filesMore: number;
  /** 从 git 输出里认出的提交 (短 sha, 去重); 认不出 = 空 (`git commit -q` 什么都不打)。 */
  commits: string[];
  /** 跑过 `git commit` 且没报错, 但输出里认不出 sha (`-q`): 只能说「已提交」。 */
  committed: boolean;
  pushed: boolean;
  /** 首尾两条调用之间的毫秒; 只有一条 = 0。 */
  ms: number;
  /** 按动作类别计的步数 (读 / 改 / 跑 / 搜 / 派 / 其它); 不含 room 工具 —— 它们的产物就是下面的气泡。 */
  cats: Record<StepKind, number>;
  /** 进时间线的步数 = cats 之和 (calls 减去 room 工具)。 */
  steps: number;
}

/** 动作类别: 活动条收起态按它计数, 过程时间线按它配图标。 */
export type StepKind = "read" | "edit" | "run" | "search" | "dispatch" | "other";
/** 时间线上一步的种类: 工具调用 (StepKind) 或两次调用之间的 CLI 原话 (say = reasoning)。 */
export type TimelineKind = StepKind | "say";

/** 此刻在做什么: 最后一次调用。 */
export interface LiveLine { tool: string; target: string; at: number }

export const FILES_MAX = 3;

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);
const isBash = (name: string): boolean => name.toLowerCase() === "bash";

/** `/a/b/c/d.ts` → `c/d.ts`: 两段足够认出是哪个文件, 又不占地方。 */
export const shortPath = (p: string): string => p.replace(/\/+$/, "").split("/").slice(-2).join("/");

const editedPath = (e: ToolEvent): string => {
  if (!EDIT_TOOLS.has(e.name.toLowerCase())) return "";
  const i = asRecord(e.input);
  return strOrEmpty(i.file_path) || strOrEmpty(i.notebook_path) || strOrEmpty(i.path);
};

// `git commit` 的输出: `[main 928a114] subject` / `[wt/x (root-commit) abc1234] …`
const COMMIT_OUT = /^\[[^\]\n]*?\s([0-9a-f]{7,40})\]/gm;
// `git push` 的输出: `   791e18e..928a114  corps -> corps`
const PUSH_OUT = /\b[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}\s+\S+\s+->\s+\S+/;

// `git diff --stat` / `git commit` 的文件行: ` README.md | 4 +-` —— 用 Bash 改文件 (sed -i / python 脚本) 的执行者只有这里露得出改了哪些。
const STAT_LINE = /^\s*(\S+)\s+\|\s+\d+/gm;
const GIT_COMMIT = /\bgit\b[^\n&;|]*?\bcommit\b/;
const COMMIT_FAILED = /nothing (?:added )?to commit|^\s*(?:error|fatal):/m;

const shaIn = (re: RegExp, s: string): string[] => [...s.matchAll(re)].map((m) => m[1]!.slice(0, 7));

const toolLabel = (name: string): string => name.replace(/^mcp__.+?__/, "");

/** room 工具 (发话): 「正在」不把它当在干活 (activeLine); 时间线 / 步数照常收 —— 人要在「过程」里看到一轮的全部调用, 只发过一句话的轮也不该是「0 步」。 */
const ROOM_TOOLS = new Set(["chat_reply", "chat_say", "notify"]);
export const isRoomTool = (name: string): boolean => ROOM_TOOLS.has(toolLabel(name).toLowerCase());

const DISPATCH_TOOLS = new Set(["delegate", "spawn", "spawn_wizard", "clone_wizard", "chat_ask"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "websearch", "webfetch", "toolsearch"]);

export const kindOfTool = (name: string): StepKind => {
  const n = toolLabel(name).toLowerCase();
  if (DISPATCH_TOOLS.has(n)) return "dispatch";
  if (EDIT_TOOLS.has(n)) return "edit";
  if (n === "read" || n === "notebookread") return "read";
  if (n === "bash") return "run";
  if (SEARCH_TOOLS.has(n)) return "search";
  return "other";
};

const emptyCats = (): Record<StepKind, number> => ({ read: 0, edit: 0, run: 0, search: 0, dispatch: 0, other: 0 });

export const digestEvents = (events: readonly ToolEvent[]): TurnDigest => {
  const bash = events.filter((e) => isBash(e.name));
  const gitBash = bash.filter((e) => /\bgit\b/.test(strOrEmpty(asRecord(e.input).command)));
  const statted = gitBash.flatMap((e) => [...(e.result ?? "").matchAll(STAT_LINE)].map((m) => m[1]!));
  const paths = uniq([...events.map(editedPath).filter(Boolean), ...statted].map(shortPath));
  const commits = uniq(bash.flatMap((e) => shaIn(COMMIT_OUT, e.result ?? "")));
  const committed = bash.some((e) => GIT_COMMIT.test(strOrEmpty(asRecord(e.input).command)) && !COMMIT_FAILED.test(e.result ?? ""));
  const pushed = bash.some((e) => PUSH_OUT.test(e.result ?? ""));
  const ts = events.map((e) => e.ts);
  const cats = events.reduce((acc, e) => ({ ...acc, [kindOfTool(e.name)]: acc[kindOfTool(e.name)] + 1 }), emptyCats());
  return {
    calls: events.length, cats, steps: events.length,
    files: paths.slice(0, FILES_MAX), filesMore: Math.max(0, paths.length - FILES_MAX),
    commits, committed, pushed,
    ms: ts.length > 1 ? Math.max(...ts) - Math.min(...ts) : 0,
  };
};

/** 一轮的 items → 配好对的调用 (只认 tool_use; 没回包的 result 缺省)。 */
export const eventsOf = (items: readonly TurnItem[]): ToolEvent[] => {
  const results = new Map(items.filter((i): i is Result => i.t === "tool_result").map((r) => [r.toolUseId, r.body] as const));
  return items.filter((i): i is Use => i.t === "tool_use")
    .map((u) => ({ name: u.toolName, input: u.toolInput, ts: u.ts, ...(results.has(u.toolUseId) ? { result: results.get(u.toolUseId)! } : {}) }));
};

export const digestTurn = (items: readonly TurnItem[]): TurnDigest => digestEvents(eventsOf(items));

/** 命令开头的「铺垫」: 变量赋值 (`S=/a/b …;` / `B=$(cmd …) &&` / `X="a b" `) 与 `cd <dir> &&` —— 读不出在干什么, 摘要里先剥掉 (反复剥, 直到碰到正事)。 */
const LEAD = /^\s*(?:(?:export\s+)?[A-Za-z_]\w*=(?:\$\([^)]*\)|"[^"]*"|'[^']*'|\S*)\s*(?:;|&&)?|cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&))\s*/;
export const stripLead = (cmd: string): string => {
  let cur = cmd;
  for (let n = 0; n < 12; n++) { const next = cur.replace(LEAD, ""); if (next === cur) break; cur = next; }
  return cur.trim() ? cur : cmd;   // 剥光了 (整条都是赋值) = 保留原样, 总比空着强
};

/** Bash 的摘要: 优先工具入参里的 description (一句人话); 没有才用命令 (剥掉铺垫后取首行裁 56 字)。 */
export const bashSummary = (input: Record<string, unknown>): string => {
  const d = strOrEmpty(input.description);
  return d ? clipLine(d, 56) : clipLine(stripLead(strOrEmpty(input.command)), 56);
};

/** 调用的「对象」: 文件 → 短路径; 命令 → 首行截断; 搜索 → 关键词; MCP 工具 → 空 (名字本身就说明了)。 */
const targetOf = (e: ToolEvent): string => {
  const i = asRecord(e.input);
  const n = e.name.toLowerCase();
  if (isBash(e.name)) return bashSummary(i);
  if (n === "read" || EDIT_TOOLS.has(n)) { const p = strOrEmpty(i.file_path) || strOrEmpty(i.notebook_path) || strOrEmpty(i.path); return p ? shortPath(p) : ""; }
  if (n === "grep" || n === "glob") return clipLine(strOrEmpty(i.pattern), 40);
  if (n === "websearch") return clipLine(strOrEmpty(i.query), 40);
  if (n === "webfetch") return clipLine(strOrEmpty(i.url), 56);
  if (n === "toolsearch") return clipLine(strOrEmpty(i.query), 40);
  // room 工具: 答哪条 · 状态 · 说了什么 (首行), 发文件的退回文件名。
  if (isRoomTool(e.name)) {
    const re = Array.isArray(i.re) ? i.re.map(strOrEmpty).filter(Boolean).join(",") : strOrEmpty(i.re);
    const said = strOrEmpty(i.text).replace(/\s+/g, " ").trim() || base(strOrEmpty(i.file));
    return clipLine([re, strOrEmpty(i.status), said].filter(Boolean).join(" · "), 56);
  }
  // REPL / PTC 外壳: 优先人写的那句 description, 没有才退回脚本首行 (裁一行, 不铺开)。
  if (/^(?:functions[._])?(?:exec|repl)$/.test(n)) {
    return clipLine(strOrEmpty(i.description) || strOrEmpty(i.code), 56);
  }
  return "";
};

export const liveLineOf = (items: readonly TurnItem[]): LiveLine | undefined => {
  const last = eventsOf(items).sort((a, b) => a.ts - b.ts).at(-1);
  return last ? { tool: toolLabel(last.name), target: targetOf(last), at: last.ts } : undefined;
};

/** 「正在」指示的行: 只在这一轮还没收口时给; 取最近一次非 room 工具的调用 (chat_reply / chat_say 不是在「干活」),
 *  一件也没有 (刚开轮 / 只发过话) = 空 tool, 前端写「处理中」。轮已收口 = 不给 (成员空闲 / 休眠时那是旧账, 不是此刻在跑)。 */
export const activeLine = (items: readonly TurnItem[], closed: boolean): LiveLine | undefined =>
  closed ? undefined : (liveLineOf(items.filter((i) => i.t !== "tool_use" || !isRoomTool(i.toolName))) ?? { tool: "", target: "", at: 0 });


const fmtMs = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${s % 60 ? String(s % 60).padStart(2, "0") + "s" : ""}` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
};

/** 一行摘要: `8 次工具调用 · 改 a/b.md c/d.ts +2 · commit 928a114 · 已推 · 45s`。 */
export const digestLine = (d: TurnDigest): string => [
  d.calls ? `${d.calls} 次工具调用` : "",
  d.files.length ? `改 ${d.files.join(" ")}${d.filesMore ? ` +${d.filesMore}` : ""}` : "",
  d.commits.length ? `commit ${d.commits.join(" ")}` : d.committed ? "已提交" : "",
  d.pushed ? "已推" : "",
  d.ms >= 1000 ? fmtMs(d.ms) : "",
].filter(Boolean).join(" · ");

const base = (p: string): string => p.split("/").pop() ?? p;
const CAT_WORD: readonly (readonly [Exclude<StepKind, "other">, string])[] = [["read", "读"], ["search", "搜"], ["edit", "改"], ["run", "跑"], ["dispatch", "派"]];

/** 活动条收起态一行: `5 步 · 读 3 · 改 2 (approval.ts, chat.css) · commit a1b2c3 · 已推 · 48s` —— 按动作类别计数, 不是只报次数。
 *  没有任何工具调用 (0 步) = 空。 */
export const activityLine = (d: TurnDigest): string => {
  if (!d.steps) return "";
  const nFiles = d.files.length + d.filesMore;
  const fileTag = d.files.length ? ` (${d.files.map(base).join(", ")}${d.filesMore ? ` +${d.filesMore}` : ""})` : "";
  const cat = ([k, w]: readonly [StepKind, string]): string =>
    k === "edit" && nFiles ? `${w} ${nFiles}${fileTag}` : d.cats[k] ? `${w} ${d.cats[k]}` : "";
  return [
    `${d.steps} 步`,
    ...CAT_WORD.map(cat),
    d.commits.length ? `commit ${d.commits.join(" ")}` : d.committed ? "已提交" : "",
    d.pushed ? "已推" : "",
    d.ms >= 1000 ? fmtMs(d.ms) : "",
  ].filter(Boolean).join(" · ");
};

/** 时间线上的一步 (room 工具也进); 步骤正文不在这里 —— 点开才由 /api/tool 取。 */
export interface Step {
  id: string; kind: TimelineKind; name: string;
  /** 参数摘要: 文件短路径 / 命令首 56 字 / 关键词; 派活类 = 活的标题 (第一句)。 */
  target: string;
  /** hover 用的完整命令 (只有 Bash, 摘要用了 description 或剥过铺垫时才给; 裁到 600 字)。 */
  full?: string;
  /** 耗时 (有回包才有)。 */
  ms?: number;
  /** ok 完成 · fail 失败 (红) · run 还在跑 · wait 等审批 (琥珀, 置顶)。 */
  state: "ok" | "fail" | "run" | "wait";
  ts: number;
  /** 派活类: 派给谁 / 派到哪个 room 哪一行 (从工具回包里取, 取不到就缺省 —— 不猜)。 */
  to?: string; room?: string; msg?: string;
  /** say 全文 (markdown; 随 /api/steps 一起下发)。 */
  text?: string;
}

/** say 步骤正文的上限: 中间的话可以很长 (贴整段分析), 随 /api/steps 一起下发, 太长的截尾免得一轮几十 KB。 */
const SAY_MAX = 6000;

const FAIL_BODY = /^\s*(?:<tool_use_error>|Exit code [1-9]\d*\b|Error:)/;

const dispatchTarget = (e: Use, body: string | undefined): Pick<Step, "target" | "to" | "room" | "msg"> => {
  const i = asRecord(e.toolInput);
  const raw = i.to ?? i.name ?? i.names;
  const asked = Array.isArray(raw) ? raw.map(strOrEmpty).filter(Boolean).join(", ") : strOrEmpty(raw);
  const res = (() => { try { return asRecord(JSON.parse(body ?? "")); } catch { return {}; } })();
  const to = (asked || strOrEmpty(res.name)).replace(/^\./, "");
  const room = strOrEmpty(res.room), msg = strOrEmpty(res.id) || strOrEmpty(res.event);
  const title = firstSentence(strOrEmpty(i.text) || strOrEmpty(i.task) || strOrEmpty(i.description));
  return { target: title, ...(to ? { to } : {}), ...(room ? { room } : {}), ...(msg ? { msg } : {}) };
};

/** 一轮的 items → 时间线: 每个 tool_use 一步, 工具调用之间的 CLI 原话 (含收尾那句) 作为 say 步骤按发生先后穿插; 等审批的置顶 (人唯一需要立刻动手的过程信息)。
 *  收尾那句不再单列 —— chat detail 按消息切段 (segmentsOf), 它落在最后一条消息之后的那段里。
 *  live = 这一轮还没收口: 没回包的调用只有此时才是「还在跑」; 已收口的轮里它没等到回包 (被打断 / 会话重启), 照完成画, 不留一个永远转圈的步骤。 */
export const stepsOf = (items: readonly TurnItem[], live = true): Step[] => {
  const uses = items.filter((i): i is Use => i.t === "tool_use");
  const results = new Map(items.filter((i): i is Result => i.t === "tool_result").map((r) => [r.toolUseId, r] as const));
  // 审批项只记工具名: 还没有决定的那条 = 同名、还没回包的最后一次调用在等它。
  const waiting = new Set(items
    .filter((i): i is Extract<TurnItem, { t: "approval" }> => i.t === "approval" && !i.decision)
    .flatMap((a) => uses.filter((u) => u.toolName === a.toolName && !results.has(u.toolUseId)).slice(-1).map((u) => u.toolUseId)));
  const toStep = (u: Use): Step => {
    const r = results.get(u.toolUseId);
    const kind = kindOfTool(u.toolName);
    const ev: ToolEvent = { name: u.toolName, input: u.toolInput, ts: u.ts };
    return {
      id: u.toolUseId, kind, name: toolLabel(u.toolName), ts: u.ts,
      ...(kind === "dispatch" ? dispatchTarget(u, r?.body) : { target: targetOf(ev) }),
      ...(isBash(u.toolName) && strOrEmpty(asRecord(u.toolInput).command) ? { full: strOrEmpty(asRecord(u.toolInput).command).slice(0, 600) } : {}),
      ...(r ? { ms: Math.max(0, r.ts - u.ts) } : {}),
      state: waiting.has(u.toolUseId) ? "wait" : !r ? (live ? "run" : "ok") : FAIL_BODY.test(r.body) ? "fail" : "ok",
    };
  };
  const toSay = (it: Extract<TurnItem, { t: "text" }>, i: number): Step => ({
    id: `say:${it.ts}:${i}`, kind: "say", name: "", target: "", state: "ok", ts: it.ts,
    text: it.body.length > SAY_MAX ? `${it.body.slice(0, SAY_MAX)}\n\n…(+${it.body.length - SAY_MAX} 字)` : it.body,
  });
  const timeline = items.flatMap((it, i): Step[] =>
    it.t === "tool_use" ? [toStep(it)]
      : it.t === "text" && it.body.trim() ? [toSay(it, i)] : []);
  return [...timeline.filter((s) => s.state === "wait"), ...timeline.filter((s) => s.state !== "wait")];
};

/** 回包 JSON 里的账本行 id (`"id":"ef965dca.157"`, 可能被转义过几层)。 */
const ROW_ID_RE = /\bid\\*"\s*:\s*\\*"([0-9a-f]{8}\.\d+)\\*"/g;
export const rowIdsIn = (body: string): string[] => [...body.matchAll(ROW_ID_RE)].map((m) => m[1]!);

/** 写账本的调用 (room 工具 / 派活类) 且回包里认得出行 id → 它写下的行; 这次调用本身就是那颗气泡。 */
const rowWrites = (items: readonly TurnItem[]): Map<string, string[]> => {
  const bodies = new Map(items.filter((i): i is Result => i.t === "tool_result").map((r) => [r.toolUseId, r.body] as const));
  return new Map(items
    .filter((i): i is Use => i.t === "tool_use" && (isRoomTool(i.toolName) || kindOfTool(i.toolName) === "dispatch"))
    .map((u) => [u.toolUseId, rowIdsIn(bodies.get(u.toolUseId) ?? "")] as const)
    .filter(([, rows]) => rows.length > 0));
};

/** 写下某一行 (气泡) 的那次调用与它的回包 (`/api/steps?row=`; 前端的气泡工具标记已去掉, 留给还开着旧页面的标签页)。认不出 = 空。 */
export const rowItems = (items: readonly TurnItem[], rowId: string): TurnItem[] => {
  const use = [...rowWrites(items)].find(([, rows]) => rows.includes(rowId))?.[0];
  return use ? items.filter((i) => (i.t === "tool_use" || i.t === "tool_result") && i.toolUseId === use) : [];
};

/** 一轮按「说出去的话」切开的一段: rows / end / call = 结束这一段的那次发话调用写下的行、它的时刻与 toolUseId (最后一段 = 最后一句话之后的收尾, 没有)。 */
export interface Segment { rows: string[]; end?: number; call?: string; items: TurnItem[] }

/** 一轮的 items → 按消息切段: 切点 = 写账本的调用 (rowWrites), 它是它结束的那一段的最后一步 (气泡之前的过程块里看得到写下这颗气泡的调用);
 *  回包跟着它那次调用所在的段。认不出行 id 的发话调用 (失败 / 回包还没到) 照常算一步、不切段。 */
export const segmentsOf = (items: readonly TurnItem[]): Segment[] => {
  const writes = rowWrites(items);
  const segOfUse = new Map<string, number>();
  const segs: Segment[] = [{ rows: [], items: [] }];
  for (const it of items) {
    if (it.t === "tool_use") {
      const rows = writes.get(it.toolUseId);
      segOfUse.set(it.toolUseId, segs.length - 1);
      if (rows) { const cur = segs[segs.length - 1]!; cur.items.push(it); Object.assign(cur, { rows, end: it.ts, call: it.toolUseId }); segs.push({ rows: [], items: [] }); continue; }
    }
    const k = it.t === "tool_result" ? segOfUse.get(it.toolUseId) ?? segs.length - 1 : segs.length - 1;
    segs[k]!.items.push(it);
  }
  return segs;
};

/** 时间窗 [from, to) 里的过程 (to 缺省 = 到这一轮的最后): 调用按 tool_use 时刻进窗, 回包跟着调用走;
 *  另加恰好在 to 时刻、结束这一窗的那次发话调用 (procWindowsOf 的 to = 它的时刻) —— 它是这一段的最后一步。 */
export const windowItems = (items: readonly TurnItem[], from: number, to?: number): TurnItem[] => {
  const writes = rowWrites(items);
  const inWin = (ts: number): boolean => ts >= from && (to === undefined || ts < to);
  const closes = (u: Use): boolean => u.ts === to && writes.has(u.toolUseId);
  const uses = new Set(items.filter((i): i is Use => i.t === "tool_use" && (inWin(i.ts) || closes(i))).map((u) => u.toolUseId));
  return items.filter((i) => (i.t === "tool_use" || i.t === "tool_result" ? uses.has(i.toolUseId) : inWin(i.ts)));
};

/** 一段过程在消息流里的位置: [from, to] 与收起态一行 (to = 结束它的发话调用的时刻, 那一步也在段里)。
 *  空段 (除了发话调用什么都没做就说了话) 不给 —— 不为一次发话单开一个块。 */
export interface ProcWindow { from: number; to?: number; line: string }
const isCall = (i: TurnItem, id?: string): boolean => (i.t === "tool_use" || i.t === "tool_result") && i.toolUseId === id;
export const procWindowsOf = (items: readonly TurnItem[]): ProcWindow[] =>
  segmentsOf(items).flatMap((g): ProcWindow[] => {
    const own = g.items.filter((i) => !isCall(i, g.call));
    const line = segmentLine(g.items), ts = g.items.filter((i) => i.t !== "tool_result").map((i) => i.ts);
    return segmentLine(own) && ts.length ? [{ from: Math.min(...ts), ...(g.end !== undefined ? { to: g.end } : {}), line }] : [];
  });

/** 一段过程的收起态一行: 有工具调用 = activityLine; 只有话 = `N 段话`; 什么都没有 = 空 (不画入口)。 */
export const segmentLine = (items: readonly TurnItem[]): string => {
  const line = activityLine(digestTurn(items));
  if (line) return line;
  const says = items.filter((i) => i.t === "text" && i.body.trim()).length;
  return says ? `${says} 段话` : "";
};

/** 每个 target 此刻「当前这一轮」: 开着的 (不论 createdAt 先后) 优先于已收口的, 同档取 createdAt 最新; 子 agent 的轮不算。
 *  曾按纯 createdAt 取最新: 排队轮 / 回放轮的 createdAt 取自消息时刻, 一条更晚的已收口记录会压住仍开着的长轮, 「正在」于是拿不到 turn (面板永远「处理中…」)。 */
export const currentTurnByTarget = (records: readonly DetailRecord[]): Map<string, TurnDetailRecord> =>
  records.reduce((m, r) => {
    if (r.kind !== "turn" || !r.target || r.agent) return m;
    const cur = m.get(r.target);
    const better = !cur || (cur.closed && !r.closed) || (cur.closed === r.closed && cur.createdAt < r.createdAt);
    return better ? m.set(r.target, r) : m;
  }, new Map<string, TurnDetailRecord>());
