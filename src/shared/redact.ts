// Sensitive value redaction for tool_input before it leaves the machine (IM card / rolepage).
// Keep it boring: regex on JSON keys/values that look like credentials.
import type { DetailRecord, DetailStore, TurnItem } from "./detail-store.js";
// 住在 shared/ 因为 rolepage 的 /api/tool (shared/chat-http.ts) 也要用, shared/ 不能反向依赖 daemon/。
const KEY_SRC = "password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie";
const KEY_RE = new RegExp("(" + KEY_SRC + ")", "i");
// 已知前缀的凭据 (整串或夹在文本里都认): JWT · sk- · GitHub (ghp/gho/ghu/ghs/ghr · github_pat_) · Slack xox* · AWS 访问键 AKIA/ASIA。
const TOKEN_SRC = "eyJ[A-Za-z0-9_-]{10,}(?:\\.[A-Za-z0-9_-]+){0,2}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}";
const VALUE_RE = new RegExp("^(?:" + TOKEN_SRC + "|[A-Fa-f0-9]{32,})$");

const redactString = (s: string): string => (VALUE_RE.test(s) ? "***" : s);

const redactWith = (str: (s: string) => string) => {
  const go = (input: unknown): unknown => {
    if (input === null || input === undefined) return input;
    if (typeof input === "string") return str(input);
    if (Array.isArray(input)) return input.map(go);
    if (typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        out[k] = KEY_RE.test(k) && typeof v === "string" ? "***" : go(v);
      }
      return out;
    }
    return input;
  };
  return go;
};

/** 结构化入参: 敏感键的字符串值 → ***, 整串像凭据的值 → ***。(审批卡用) */
export const redact: (input: unknown) => unknown = redactWith(redactString);

// 自由文本 (命令行 / env 输出 / 工具结果) 里的凭据: `KEY=value` / `KEY: value` / `Authorization: Bearer x`, 以及夹在文本里的裸 token。
const ASSIGN_RE = new RegExp("(\\b[\\w.-]*(?:" + KEY_SRC + ")[\\w.-]*[\"']?\\s*[=:]\\s*)(?:(?:Bearer|Basic|Token)\\s+)?(?:\"[^\"\\n]*\"|'[^'\\n]*'|[^\\s\"';&|]+)", "gi");
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const BARE_RE = new RegExp("\\b(?:" + TOKEN_SRC + ")\\b", "g");
// 命令行形态 (无 `=` 的): 都只遮值, 留下旗标 / 用户名让人看得出是哪条命令。宁可多遮 (`--token-file x` 也会遮 x), 不要漏。
const PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;   // 整块; 被截断没有 END 就遮到结尾
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:)[^\s/'"]*@/gi;                            // scheme://user:pw@host (pw 里允许 @, 取到 host 前最后一个)
const FLAG_RE = new RegExp("(?<![\\w-])(--?[\\w-]*(?:password|passwd|pwd|passphrase|secret|token|api-?key|access-?key)[\\w-]*\\s+)(?!-)(?:\"[^\"\\n]*\"|'[^'\\n]*'|[^\\s\"';&|]+)", "gi"); // --password x
const USER_PW_RE = /(?<![\w-])((?:-u|--user|--proxy-user)(?:\s+|=)["']?[^\s:"']+:)[^\s"']+/g;           // curl -u user:pw
const SHORT_P_RE = /(?<![\w-])-p(?![\d\s])\S+/g;                                                           // mysql -pSECRET (数字开头留着: ssh -p22 / docker -p80:80)
const PASSWD_RE = /(?<![\w-])(passwd\s+)(?!-)[^\s;&|]+/g;                                                 // passwd x

/** 自由文本脱敏: PEM 私钥块 · URL 内凭据 · 命令行旗标 · 赋值式 (含 Bearer) · 裸 token; 整串像凭据同样 ***。 */
export const redactText = (s: string): string =>
  redactString(s)
    .replace(PEM_RE, "***")
    .replace(URL_CRED_RE, "$1***@")
    .replace(FLAG_RE, "$1***")
    .replace(USER_PW_RE, "$1***")
    .replace(SHORT_P_RE, "-p***")
    .replace(PASSWD_RE, "$1***")
    .replace(ASSIGN_RE, "$1***").replace(BEARER_RE, "$1 ***").replace(BARE_RE, "***");

/** 给 rolepage 的工具入参: 键级脱敏 + 每个字符串值按自由文本再过一遍 (command / code 里常带 `TOKEN=…`)。 */
export const redactView: (input: unknown) => unknown = redactWith(redactText);

// ── 出门副本: 一轮记录 (turn store) / transcript 项 ──
// 只脱敏副本, store 里的原记录不动 (审计 / 回放要原文)。chat-http 在入口把 store 包一层, 之后 /api/steps · /api/turn ·
// 过程摘要 · 实时「正在」· /detail 都从包过的口子读, 不必在每个调用点各加一遍。

const redactItem = (it: TurnItem): TurnItem =>
  it.t === "tool_use" ? { ...it, toolInput: redactView(it.toolInput) }
    : it.t === "tool_result" ? { ...it, body: redactText(it.body) }
      : it;

/** 一轮 / 一次工具 / 一张审批卡记录的入参与结果脱敏后的副本 (其余字段原样; 其它记录原样返回)。 */
export const redactRecord = (r: DetailRecord): DetailRecord =>
  r.kind === "turn" ? { ...r, items: r.items.map(redactItem) }
    : r.kind === "tool" ? { ...r, toolInput: redactView(r.toolInput), ...(r.toolResult !== undefined ? { toolResult: redactText(r.toolResult) } : {}) }
      : r.kind === "approval" ? { ...r, toolInput: redactView(r.toolInput), transcriptTail: redactText(r.transcriptTail) }
        : r;

/** get / list 都返回脱敏副本的 store 视图。按 (原记录对象, updatedAt, items 数) 记忆, 轮询不为没变的轮重算。 */
export const redactedStore = (store: DetailStore): DetailStore => {
  const memo = new WeakMap<object, { at: number; n: number; out: DetailRecord }>();
  const view = (r: DetailRecord): DetailRecord => {
    if (r.kind === "approval") return redactRecord(r);   // 卡片内联展开读它; 不可变 (decision 另写新对象), 不必记忆
    if (r.kind !== "turn") return r;
    const hit = memo.get(r);
    if (hit && hit.at === r.updatedAt && hit.n === r.items.length) return hit.out;
    const out = redactRecord(r);
    memo.set(r, { at: r.updatedAt, n: r.items.length, out });
    return out;
  };
  return new Proxy(store, {
    get: (t, p, rx) => {
      if (p === "get") return (id: string) => { const r = t.get(id); return r && view(r); };
      if (p === "list") return () => t.list().map(view);
      const v = Reflect.get(t, p, rx);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
};

/** /api/transcript 的一项: 工具调用 / 结果的文本过自由文本脱敏 (`more` 是原文长度, 不动)。 */
export const redactTl = <T extends { k: string; text: string }>(it: T): T =>
  it.k === "tool" || it.k === "result" ? { ...it, text: redactText(it.text) } : it;
