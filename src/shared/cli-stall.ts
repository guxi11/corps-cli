// 会话停在 CLI 报错上 (纯函数): 一轮以 CLI 合成的报错收尾 (Claude Code `isApiErrorMessage: true` 的 assistant 行:
// 「You've hit your 5-hour limit · resets 3pm」/「Login expired · Please run /login」/「API Error: …」), 之后没有新的模型输出。
// 只读 transcript 结构, 不读屏幕 (members.md: pane 只用来判忙)。
//
// 为什么要分类: 逾期扫描对「空闲不交代」的处理人会贴提醒, 可对额度用完 / 登录失效的会话, 贴一次就是再撞一次报错 ——
// 还会打断 CLI 自己的「额度重置后自动续跑」(本机实测: 368 条报错行里 338 条是额度, 29 条 Login expired, 报错后
// 「Automatic continue cancelled」64 次)。可恢复的 (连接断 / 过载 / 5xx) 反过来该尽快续跑, 不该等 30 分钟的常规提醒。
//
// 实测 (2027-01-02, 本机 94 个含报错的 transcript): 报错行之后 0/368 有 `stop_hook_summary` (正常 end_turn 1143/1375 有)
// —— **以报错收尾的轮不走 Stop hook**; 只有 4/368 跟 `turn_duration`。所以这里不依赖轮终记录, 只看「最新一条对话记录是不是报错」。

/** transient = 可续跑 (连接断 / 过载 / 5xx / 超时); quota = 额度 / 限流用完; auth = 登录失效 / key 无效;
 *  fatal = 其它认不出的 CLI 报错 (模型不可用 / 上下文超长 …) —— 续跑无益, 与 quota / auth 同样停催。 */
export type StallKind = "transient" | "quota" | "auth" | "fatal";

/** 会话停在报错上。at = 报错行时刻; activeAt = 报错之前最后一次真活动 (非报错的模型输出 / 工具结果; 0 = 窗口里没有);
 *  text = 报错原文 (一行, 已截断)。 */
export interface SessionStall { kind: StallKind; at: number; activeAt: number; text: string }

// 顺序即优先级: 额度 / 登录的原文常带「API Error」前缀 (`API Error: 429 … rate_limit_error`), 要先认它们。
const QUOTA_RE = [
  /hit your [\w\s-]*limit/i, /\busage limit\b/i, /\bsession limit\b/i, /\bweekly limit\b/i, /\brate[ _-]?limit/i,
  /\btoo many requests\b/i, /\b429\b/, /\bquota\b/i, /credit balance/i, /out of (?:extra )?usage/i,
];
const AUTH_RE = [
  /login expired/i, /please run \/login/i, /\bnot logged in\b/i, /invalid api key/i, /authentication[_ ]error/i,
  /oauth token (?:has )?(?:expired|been revoked)/i, /\b401\b/, /\b403\b.*(?:forbidden|permission)/i,
];
const TRANSIENT_RE = [
  /overloaded/i, /\b5\d\d\b/, /connection (?:closed|reset|error|refused)/i, /\bECONN(?:RESET|REFUSED|ABORTED)\b/, /\bETIMEDOUT\b/,
  /socket hang up/i, /mid-(?:response|stream)/i, /request timed out/i, /\btimeout\b/i, /\bstalled\b/i, /network error/i,
  /fetch failed/i, /internal server error/i, /service unavailable/i, /bad gateway/i,
];

/** CLI 报错原文 → 类别。认不出的一律 fatal (宁可不续跑, 也不对一个坏掉的会话反复贴话)。 */
export const classifyCliError = (text: string): StallKind =>
  QUOTA_RE.some((re) => re.test(text)) ? "quota"
    : AUTH_RE.some((re) => re.test(text)) ? "auth"
    : TRANSIENT_RE.some((re) => re.test(text)) ? "transient"
    : "fatal";

/** 停住了且续跑无益 (额度 / 登录 / 认不出): 不该再催。 */
export const blockedStall = (s: SessionStall | undefined): boolean => !!s && s.kind !== "transient";

/** 判停用到的 transcript 行形状 (Claude Code 原样; 其它后端没有 isApiErrorMessage, 永远判不出停 = 旧行为)。 */
export interface StallRow {
  type?: string;
  timestamp?: string | number;
  isApiErrorMessage?: boolean;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: { content?: unknown };
}

const stampOf = (ts: unknown): number => {
  const ms = typeof ts === "number" ? ts : Date.parse(String(ts ?? ""));
  return Number.isNaN(ms) ? 0 : ms;
};

const textOf = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join(" ")
    : "";

const hasToolResult = (content: unknown): boolean =>
  Array.isArray(content) && content.some((b) => !!b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result");

/** 对话记录 (user / assistant, 非 sidechain / meta)。 */
const conversational = (r: StallRow): boolean => (r.type === "user" || r.type === "assistant") && !r.isSidechain && !r.isMeta;

/** 真活动: 非报错的模型输出, 或工具结果。报错行与贴进去的 user 话 (提醒 / 人敲的 continue) 都不算 ——
 *  否则「贴提醒 → 再撞额度」的循环会让一个停住的会话看起来一直在动, 逾期计时永远被推后。 */
const realActivity = (r: StallRow): boolean =>
  conversational(r) && (r.type === "assistant" ? r.isApiErrorMessage !== true : hasToolResult(r.message?.content));

const ERROR_TEXT_MAX = 160;

/** transcript 尾部 (按时间顺序的行) → 会话是否停在报错上。最新一条对话记录是报错的 assistant 行才算; 否则 undefined。 */
export const stallOfRows = (rows: readonly StallRow[]): SessionStall | undefined => {
  const last = rows.filter(conversational).at(-1);
  if (!last || last.type !== "assistant" || last.isApiErrorMessage !== true) return undefined;
  const text = textOf(last.message?.content).replace(/\s+/g, " ").trim().slice(0, ERROR_TEXT_MAX);
  const activeAt = rows.filter(realActivity).reduce((acc, r) => Math.max(acc, stampOf(r.timestamp)), 0);
  return { kind: classifyCliError(text), at: stampOf(last.timestamp), activeAt, text };
};

/** 人面的一句话: 这类停顿该谁、怎么解。 */
export const stallHint = (k: StallKind): string =>
  k === "quota" ? "额度 / 限流用完, 等额度恢复 (CLI 多半会自己续跑), 别往它的会话里贴话 —— 贴一次就打断一次它的自动续跑"
    : k === "auth" ? "登录失效, 要人在它的终端里 /login"
    : k === "fatal" ? "CLI 报错且认不出是可重试的, 续跑无益; 看它的终端或换模型 / 重生它"
    : "可重试的接口报错";
