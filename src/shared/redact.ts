// Sensitive value redaction for tool_input before it leaves the machine (IM card / rolepage).
// Keep it boring: regex on JSON keys/values that look like credentials.
import type { DetailRecord, DetailStore, TurnItem } from "./detail-store.js";
// 住在 shared/ 因为 rolepage 的 /api/tool (shared/chat-http.ts) 也要用, shared/ 不能反向依赖 daemon/。
const KEY_SRC = "password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie";
// 短缩写 pass / pw 只在「独立成段」时算 (DB_PASS · db-pass · pw · MYSQL_PW), 免得 bypass / compass / passthrough / passenger 被误遮。
const KEY_RE = new RegExp("(" + KEY_SRC + ")|(?:^|[_.-])(?:pass|pw)(?:$|[_.-])", "i");
// 计数类键 (max_tokens · input_tokens · token_count · token_limit …): 值是用量不是凭据, 不遮。
const COUNT_KEY_RE = /(?:^|[_.-])(?:max|min|num|n|total|input|output|prompt|completion|cached?|reasoning|context|remaining|used)[_.-]?tokens?$|^tokens?[_.-](?:count|limit|usage|budget|len|length|size|num|total|used|remaining)$/i;
const isCountKey = (k: string): boolean => COUNT_KEY_RE.test(k.replace(/^-+/, "").replace(/["'\s=:]+$/, ""));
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
        out[k] = KEY_RE.test(k) && !isCountKey(k) && typeof v === "string" ? "***" : go(v);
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
const ASSIGN_RE = new RegExp("(\\b(?:[\\w.-]*(?:" + KEY_SRC + ")[\\w.-]*|(?:[\\w.-]*[_.-])?(?:pass|pw)(?:[_.-][\\w.-]*)?)[\"']?\\s*[=:]\\s*)((?:(?:Bearer|Basic|Token)\\s+)?(?:\"[^\"\\n]*\"|'[^'\\n]*'|[^\\s\"';&|]+))", "gi");
// 只有 `tokens: 1200` 这种「复数 + 纯数字」是用量; `access_tokens=abc` 仍遮。
const maskAssign = (m: string, pre: string, val: string): string =>
  isCountKey(pre) || (/(?:^|[^\w])tokens["']?\s*[=:]\s*$/i.test(pre) && /^["']?\d+["']?$/.test(val)) ? m : pre + "***";
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const BARE_RE = new RegExp("\\b(?:" + TOKEN_SRC + ")\\b", "g");
// 命令行形态 (无 `=` 的): 都只遮值, 留下旗标 / 用户名让人看得出是哪条命令。宁可多遮 (`--token-file x` 也会遮 x), 不要漏。
const PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;   // 整块; 被截断没有 END 就遮到结尾
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]*:)[^\s/'"]*@/gi;                                // scheme://user:pw@host · redis://:pw@host (空用户名) (pw 里允许 @, 取到 host 前最后一个)
const VAL_SRC = "(?:\"[^\"\\n]+\"|'[^'\\n]+'|[^\\s\"';&|]+)";   // 引号里至少一个字符: 空串 (ssh-keygen -N "") 不遮
const FLAG_RE = new RegExp("(?<![\\w-])((?:--|-(?=(?:password|passwd|passphrase|pass|pwd|pw|secret|token)\\s))(?:[\\w-]*(?:password|passwd|pwd|passphrase|secret|token|api-?key|access-?key)[\\w-]*|(?:[\\w-]*-)?(?:pass|pw)(?:-[\\w-]*)?)\\s+)(?!-)(" + VAL_SRC + ")", "gi"); // --password x
const USER_PW_RE = /(?<![\w-])((?:-u|--user|--proxy-user)(?:\s+|=)["']?[^\s:"']+:)[^\s"']+/g;           // curl -u user:pw
// 「吃口令的短旗标」按命令名上下文判: 同一个字母在别处是端口 / 建目录 / 插件 (`ssh -p 22` · `docker run -p 80:80` · `mkdir -p` · `pytest -p x` · `redis-cli -p 6379`), 只有在认得的命令之后、同一条命令内 (到 ; & | 换行为止) 才当口令。
//   spaced = `-X secret`; attached = `-Xsecret`; skipNumeric = 紧贴值是纯数字时当端口放过 (psql -p5432)。旗标区分大小写 (-P ≠ -p)。
// ── 锚点法: 正则的每个命中都从某类位置开始时, 只在这些位置用粘连 (y) 版本试, 结果与全局扫描逐字相同 ──
// 全局 replace 的语义 = 从游标起找最左命中、替换、游标跳到命中末尾; 命中只可能落在锚点上, 所以按升序逐个锚点试 (跳过游标之前的) 就是同一串命中。
// 锚点集必须是「所有可能命中起点」的超集 —— 多给只是白试, 少给就漏遮; 每处用法旁写明为什么是超集。命中长度都 > 0。
const litPositions = (s: string, lits: readonly string[]): number[] => {
  const out: number[] = [];
  for (const l of lits) for (let i = s.indexOf(l); i >= 0; i = s.indexOf(l, i + 1)) out.push(i);
  return out.sort((a, b) => a - b);
};
const someAt = (s: string, sticky: RegExp, starts: readonly number[]): boolean =>
  starts.some((i) => { sticky.lastIndex = i; return sticky.test(s); });
const replaceAt = (s: string, sticky: RegExp, starts: readonly number[], fn: (m: RegExpExecArray) => string): string => {
  let out = "", cur = 0;
  for (const i of starts) {
    if (i < cur) continue;
    sticky.lastIndex = i;
    const m = sticky.exec(s);
    if (!m) continue;
    out += s.slice(cur, i) + fn(m);
    cur = i + m[0].length;
  }
  return cur === 0 ? s : out + s.slice(cur);
};
type PwFlag = { cmd: string; flag: string; spaced?: boolean; attached?: boolean; skipNumeric?: boolean };
const PW_FLAGS: readonly PwFlag[] = [
  { cmd: "sshpass|mysql\\w*|mariadb[\\w-]*|mongo\\w*|xtrabackup|mydumper|myloader|(?:docker|podman|nerdctl)\\s+login", flag: "p", spaced: true, attached: true },
  { cmd: "7z[a-z]?|unrar|rar", flag: "p", attached: true },                                   // 压缩包工具: 只认紧贴
  { cmd: "psql|pg_dump\\w*|pg_restore", flag: "p", attached: true, skipNumeric: true },       // 它们的 -p 是端口: 只遮紧贴且非纯数字的 (psql -p 5432 / -p5432 不动)
  { cmd: "redis-cli", flag: "a", spaced: true },
  { cmd: "ldap\\w+", flag: "w", spaced: true, attached: true },                                // ldapsearch / ldapadd / ldapmodify … -w
  { cmd: "zip|unzip|zipcloak", flag: "P", spaced: true, attached: true },
  { cmd: "openssl", flag: "k", spaced: true },                                                 // openssl enc -k
  { cmd: "mosquitto_(?:pub|sub|rr)", flag: "P", spaced: true, attached: true },
  { cmd: "ssh-keygen", flag: "[NP]", spaced: true },                                           // -N 新口令 / -P 旧口令
];
// 实现 = 先整体判一次文本里有没有这些命令名 (没有就整体跳过), 有则按命令名定位一次、只在命令后面 ≤2000 字符的片段 (到 ; & | 真换行为止, 反斜杠续行算空白) 里处理旗标。
// 不用后顾: 后顾会在每个 ` -a` 位置都回扫整段上限, 大输出 (数 MB 的 env / 日志) 里同步跑会堵住 svr 事件循环。一条命令里几个口令旗标各自命中 (ssh-keygen -P old -N new)。
// 命令片段: 命令名之后最多 SEG_MAX 个单位, 到 ; & | 或真换行为止; 「反斜杠 + 换行」(含 \r\n) 是续行 = 空白, 不结束命令 (无反斜杠的换行仍结束)。
// 上限只是线性扫描的界 (片段首尾相接地切文本, 总成本仍线性): 命令名到旗标隔超长内联参数 (base64 / JSON) 超过它的口令旗标不遮。
const SEG_MAX = 2000;
const CONT_SRC = "\\\\\\r?\\n";
const SEG_SRC = "(?:" + CONT_SRC + "|[^\\n;&|]){0," + SEG_MAX + "}[^\\s;&|]*";   // 末尾补齐被上限切断的那个词, 免得口令只遮前半
const CMD_PRESENT_RE = new RegExp("(?<![\\w-])(?:" + PW_FLAGS.map((f) => f.cmd).join("|") + ")(?![\\w-])");
const PW_RULES: ReadonlyArray<(s: string) => string> = PW_FLAGS.map((f) => {
  const head = new RegExp("(?<![\\w-])(?:" + f.cmd + ")(?![\\w-])" + SEG_SRC, "g");
  const flag = "(\\s-" + f.flag + ")";
  const tails: Array<readonly [RegExp, string]> = [
    ...(f.attached ? [[new RegExp(flag + "(?=[^\\s-])" + (f.skipNumeric ? "(?!\\d+(?:[\\s;&|]|$))" : "") + "\\S+", "g"), "$1***"] as const] : []),
    ...(f.spaced ? [[new RegExp(flag + "((?:\\s|" + CONT_SRC + ")+)(?!-)" + VAL_SRC, "g"), "$1$2***"] as const] : []),
  ];
  return (s: string) => s.replace(head, (seg) => tails.reduce((acc, [re, to]) => acc.replace(re, to), seg));
});
// CMD_PRESENT_RE 带后顾 + 长分支, 不能走字面量快扫, 直接跑要逐位置试一遍 (实测 17MB 正文 ~150ms; 只用字面量筛也不够 —— gzip / library 里就有 zip / rar)。
// 它的命中一定以 CMD_STARTS 之一开头 (区分大小写, 同 PW_FLAGS 的 cmd; zipcloak / unzip 以 zip / un… 开头已列): 只在这些位置试 (锚点法, 见 litPositions)。
// 给 PW_FLAGS 加命令要同步加这里 (tests/redact-large.test.ts 逐条核对)。
const CMD_STARTS = ["sshpass", "mysql", "mariadb", "mongo", "xtrabackup", "mydumper", "myloader", "docker", "podman", "nerdctl", "7z", "unrar", "rar", "psql", "pg_dump", "pg_restore", "redis-cli", "ldap", "zip", "openssl", "mosquitto_", "ssh-keygen"];
const CMD_AT_RE = new RegExp(CMD_PRESENT_RE.source, "y");
const redactPwFlags = (s: string): string => (someAt(s, CMD_AT_RE, litPositions(s, CMD_STARTS)) ? PW_RULES.reduce((acc, rule) => rule(acc), s) : s);

// passwd 是命令时才认 (一条命令的开头 / sudo 之后), 不遮「the passwd file」这样的行文。
const PASSWD_RE = /((?:^|[;&|(\n])\s*(?:sudo\s+(?:-\S+\s+)*)?passwd\s+)(?!-)[^\s;&|]+/g;

// 每一遍之前的「必要条件」: 正则要命中, 文本里一定有这段字面量 (按各正则自己的大小写口径); 没有就整遍跳过, 结果与跑一遍完全相同。
// 为什么要: 出门副本要把全部轮次的工具结果 (实测 ~13MB) 过一遍, 冷启动 (daemon 重启 / svr 热载) 的第一条请求同步跑 ~0.7s,
// 绝大多数正文根本不含这些字面量, 而 ASSIGN_RE 这类以 `[\w.-]*` 起头的正则要在每个词边界回扫一次。
// 判据对「上一遍改过的文本」求值 (不是原文): 各遍只把一段换成 `***` 或原样保留, 不会凭空拼出字面量, 但这样连这一点都不必依赖。
const KEY_HINT_RE = /pass|pw|secret|token|api[_-]?key|access[_-]?key|authorization|cookie/i;   // ⊇ KEY_SRC (password / passwd ⊃ pass, pwd ⊃ pw) ∪ pass|pw
const BARE_LITS = ["eyJ", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-", "AKIA", "ASIA"];   // = TOKEN_SRC 的各个前缀
// ASSIGN_RE 的锚点: 命中的第 1 组全由 [\w.-] 组成且含 KEY_HINT 里的一个词 (⊇ KEY_SRC ∪ pass|pw; 非 u 的 i 不把非 ASCII 折成 ASCII,
// 词一定是 ASCII), 所以命中起点落在「含这类词的 [\w.-] 连续段」里 —— 取这些段的每个位置 (不是 \b 的位置粘连版第一步就失败)。
const ASSIGN_AT_RE = new RegExp(ASSIGN_RE.source, "iy");
const KEY_HINT_G = new RegExp(KEY_HINT_RE.source, "gi");
const RUN_CH = /[\w.-]/;
const keyRunPositions = (s: string): number[] => {
  const out: number[] = [];
  let done = 0;   // 已收进 out 的段的末尾 (各段互不重叠, 按序)
  for (const m of s.matchAll(KEY_HINT_G)) {
    if (m.index! < done) continue;
    let a = m.index!, b = m.index! + m[0].length;
    while (a > done && RUN_CH.test(s[a - 1]!)) a--;
    while (b < s.length && RUN_CH.test(s[b]!)) b++;
    for (let i = a; i < b; i++) out.push(i);
    done = b;
  }
  return out;
};
// BARE_RE 的命中以 TOKEN_SRC 某个分支的字面前缀开头 (区分大小写)。
const BARE_AT_RE = new RegExp(BARE_RE.source, "y");
const gated = (when: (s: string) => boolean, step: (s: string) => string) => (s: string): string => (when(s) ? step(s) : s);
const TEXT_PASSES: ReadonlyArray<(s: string) => string> = [
  redactString,
  redactPwFlags,
  gated((s) => s.includes("PRIVATE KEY-----"), (s) => s.replace(PEM_RE, "***")),
  gated((s) => s.includes("://") && s.includes("@"), (s) => s.replace(URL_CRED_RE, "$1***@")),
  gated((s) => s.includes("-"), (s) => s.replace(FLAG_RE, (m, flag: string) => (isCountKey(flag) ? m : flag + "***"))),
  gated((s) => s.includes("-u") || s.includes("--user") || s.includes("--proxy-user"), (s) => s.replace(USER_PW_RE, "$1***")),
  gated((s) => s.includes("passwd"), (s) => s.replace(PASSWD_RE, "$1***")),
  gated((s) => s.includes("=") || s.includes(":"), (s) => replaceAt(s, ASSIGN_AT_RE, keyRunPositions(s), (m) => maskAssign(m[0], m[1]!, m[2]!))),
  gated((s) => s.includes("Bearer") || s.includes("Basic"), (s) => s.replace(BEARER_RE, "$1 ***")),
  (s) => replaceAt(s, BARE_AT_RE, litPositions(s, BARE_LITS), () => "***"),
];

/** 自由文本脱敏: PEM 私钥块 · URL 内凭据 · 命令行旗标 · 赋值式 (含 Bearer) · 裸 token; 整串像凭据同样 ***。 */
export const redactText = (s: string): string => TEXT_PASSES.reduce((acc, pass) => pass(acc), s);

/** 给 rolepage 的工具入参: 键级脱敏 + 每个字符串值按自由文本再过一遍 (command / code 里常带 `TOKEN=…`)。 */
export const redactView: (input: unknown) => unknown = redactWith(redactText);

// ── 出门副本: 一轮记录 (turn store) / transcript 项 ──
// 只脱敏副本, store 里的原记录不动 (审计 / 回放要原文)。chat-http 在入口把 store 包一层, 之后 /api/steps ·
// 过程摘要 · 实时「正在」· /detail 都从包过的口子读, 不必在每个调用点各加一遍。

const redactItemNow = (it: TurnItem): TurnItem =>
  it.t === "tool_use" ? { ...it, toolInput: redactView(it.toolInput) }
    : it.t === "tool_result" ? { ...it, body: redactText(it.body) }
      : it;
// 项按对象记忆: 轮次记录每追加一项 / 记一次用量就换一个新对象 (`{...r, items: [...r.items, item]}`), 旧项对象原样沿用 ——
// 整轮重算只为新来的那一项付钱。项从不就地改 (detail-store 只整条替换), 同一对象的脱敏结果不会变。模块级: 同进程各路由表共用。
const itemMemo = new WeakMap<TurnItem, TurnItem>();
const redactItem = (it: TurnItem): TurnItem => {
  if (it.t !== "tool_use" && it.t !== "tool_result") return it;
  const hit = itemMemo.get(it);
  if (hit) return hit;
  const out = redactItemNow(it);
  itemMemo.set(it, out);
  return out;
};

/** 一轮 / 一次工具 / 一张审批卡记录的入参与结果脱敏后的副本 (其余字段原样; 其它记录原样返回)。 */
export const redactRecord = (r: DetailRecord): DetailRecord =>
  r.kind === "turn" ? { ...r, items: r.items.map(redactItem) }
    : r.kind === "tool" ? { ...r, toolInput: redactView(r.toolInput), ...(r.toolResult !== undefined ? { toolResult: redactText(r.toolResult) } : {}) }
      : r.kind === "approval" ? { ...r, toolInput: redactView(r.toolInput), transcriptTail: redactText(r.transcriptTail) }
        : r;

const WARM_SLICE_MS = 8;
const WARM_DELAY_MS = 200;

/** 脱敏 store 视图: 同步的 get / list 照旧 (每条读到的都是脱敏副本), 另加 ready() —— 把还没算过的记录分片算完。 */
export type RedactedStore = DetailStore & { ready(): Promise<void> };

/** get / list 都返回脱敏副本的 store 视图。按 (原记录对象, updatedAt, items 数) 记忆, 轮询不为没变的轮重算。 */
export const redactedStore = (store: DetailStore, warm = true): RedactedStore => {
  const memo = new WeakMap<object, { at: number; n: number; out: DetailRecord }>();
  const approvals = new WeakMap<object, DetailRecord>();   // 审批记录不可变 (decision 另写新对象): 按对象记即可
  const hit = (r: DetailRecord): boolean => {
    if (r.kind === "approval") return approvals.has(r);
    if (r.kind !== "turn") return true;
    const h = memo.get(r);
    return !!h && h.at === r.updatedAt && h.n === r.items.length;
  };
  const view = (r: DetailRecord): DetailRecord => {
    if (r.kind === "approval") {   // 卡片内联展开读它
      const a = approvals.get(r);
      if (a) return a;
      const out = redactRecord(r);
      approvals.set(r, out);
      return out;
    }
    if (r.kind !== "turn") return r;
    const h = memo.get(r);
    if (h && h.at === r.updatedAt && h.n === r.items.length) return h.out;
    const out = redactRecord(r);
    memo.set(r, { at: r.updatedAt, n: r.items.length, out });
    return out;
  };
  // 冷启动 (daemon 重启 / svr 热载) 后第一条 list 要把全部轮次过一遍 (实测 ~900 轮 · 17MB 文本 0.4~0.8s), 同步跑就整段堵住事件循环。
  // ready(): 把没命中记忆的记录按 WARM_SLICE_MS 分片算掉, 片间 setImmediate 让出 (别的请求 / IO 照常进来); 并发调用共用一趟。
  // 路由入口 (chat-http withTicket / canView) 先 await 它再建视图, 之后的同步 list 只剩命中记忆; 建好后也在后台先跑一趟。
  // 只是预先算 —— 结果与同步现算的是同一个函数、同一份记忆, 期间新来的记录照样在 list 里现算。
  let inflight: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    if (inflight) return inflight;
    let queue: DetailRecord[];
    try { queue = store.list().filter((r) => !hit(r)); } catch { return Promise.resolve(); }
    if (!queue.length) return Promise.resolve();
    inflight = new Promise<void>((done) => {
      const slice = (): void => {
        const until = Date.now() + WARM_SLICE_MS;
        try { while (queue.length && Date.now() < until) view(queue.pop()!); } catch { queue = []; }
        if (queue.length) setImmediate(slice);
        else { inflight = undefined; done(); }
      };
      slice();
    });
    return inflight;
  };
  if (warm) setTimeout(() => void ready(), WARM_DELAY_MS).unref?.();
  return new Proxy(store, {
    get: (t, p, rx) => {
      if (p === "get") return (id: string) => { const r = t.get(id); return r && view(r); };
      if (p === "list") return () => t.list().map(view);
      if (p === "ready") return ready;
      const v = Reflect.get(t, p, rx);
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as RedactedStore;
};

/** /api/transcript 的一项: 工具调用 / 结果的文本过自由文本脱敏 (`more` 是原文长度, 不动)。 */
export const redactTl = <T extends { k: string; text: string }>(it: T): T =>
  it.k === "tool" || it.k === "result" ? { ...it, text: redactText(it.text) } : it;
