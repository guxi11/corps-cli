// 无头驱动 (headless) 的纯核心: 哪个成员该用它 (judgeDriver)、熔断判定、启动参数 / 环境、
// stream-json 一行的编解码。进程与注册表在 daemon/session/driver-headless.ts; 设计与实测见
// docs/design/headless-driver.md。

/** 无头会话占用的「pane id」前缀。绑定 / 存储 / 锁都按 pane 字符串走, 给无头进程一个
 *  同形的 id, 会话层几乎不用知道它不是 tmux; tmux 的 pane id 永远以 `%` 开头, 不会撞。 */
export const HEADLESS_PANE_PREFIX = "hl:";
export const isHeadlessPane = (pane: string | undefined): pane is string =>
  !!pane && pane.startsWith(HEADLESS_PANE_PREFIX);

export type DriverScope = "spawned" | "unattended" | "all";
export interface HeadlessKnobs {
  enabled: boolean;
  scope: DriverScope;
  backends: readonly string[];
  allow: readonly string[];
  deny: readonly string[];
  billing: "subscription" | "api";
}

/** 判一次所需的事实。都在 spawn / 重生 / clone 那一刻取, 中途不切。 */
export interface DriverFacts {
  target: string;
  /** 成员名 (不带点); 没名字给 "". allow / deny 按名或按 target 前缀匹配。 */
  name: string;
  backend: string;
  /** 群 / 频道的领主 (人最常 attach 的那个)。 */
  steward: boolean;
  /** 群的默认会话 (target 没有 #slot)。 */
  defaultSession: boolean;
  /** 由另一个成员派生 (spawn / clone / delegate): 身份上记着 parent。 */
  spawned: boolean;
  /** 这个目标的熔断 / 人接管钉住了 tmux。 */
  pinnedTmux: boolean;
}

export type Driver = "tmux" | "headless";
export interface DriverVerdict { driver: Driver; why: string }

const listed = (list: readonly string[], f: DriverFacts): boolean =>
  list.some((x) => {
    const k = x.trim().replace(/^\./, "");
    return !!k && (k === f.name || f.target === k || f.target.startsWith(k));
  });

/** 用哪种驱动。条件全满足才 headless; 任何一条不满足都回 tmux, why 说是哪一条。 */
export const judgeDriver = (k: HeadlessKnobs, f: DriverFacts): DriverVerdict => {
  const tmux = (why: string): DriverVerdict => ({ driver: "tmux", why });
  if (!k.enabled) return tmux("wrc.headless.enabled=false");
  if (!k.backends.includes(f.backend)) return tmux(`backend ${f.backend} 不在 wrc.headless.backends`);
  if (f.pinnedTmux) return tmux("该成员已钉在 tmux (熔断或人接管)");
  if (listed(k.deny, f)) return tmux("在 wrc.headless.deny 里");
  if (listed(k.allow, f)) return { driver: "headless", why: "在 wrc.headless.allow 里" };
  if (k.scope !== "all" && (f.steward || f.defaultSession)) return tmux(f.steward ? "领主 (人常看)" : "群默认会话 (人常看)");
  if (k.scope === "spawned" && !f.spawned) return tmux("不是派生成员 (scope=spawned)");
  return { driver: "headless", why: `scope=${k.scope}` };
};

/** 滑动窗口内的异常退出数到上限 = 熔断 (该目标钉回 tmux)。 */
export const judgeBreaker = (crashes: readonly number[], now: number, max: number, windowMs: number): { tripped: boolean; recent: number[] } => {
  const recent = crashes.filter((t) => now - t < windowMs);
  return { tripped: max > 0 && recent.length >= max, recent };
};

/** 子进程环境: billing=subscription 剥掉 API key (-p 下「有就必用」); 也剥掉 tmux 变量 ——
 *  继承到 TMUX_PANE 的 relay 会冒充 daemon 所在 pane 的身份。 */
export const headlessEnv = (base: Readonly<Record<string, string | undefined>>, extra: Readonly<Record<string, string>>, billing: HeadlessKnobs["billing"]): Record<string, string> => {
  const drop = new Set(["TMUX", "TMUX_PANE", ...(billing === "subscription" ? ["ANTHROPIC_API_KEY"] : [])]);
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(base)) if (v !== undefined && !drop.has(key)) out[key] = v;
  return { ...out, ...extra };
};

/** 依赖 TUI 画面的工具: 卡片流程要往 pane 里按键 (AskUserQuestion 选项 / plan 审批), 无头进程没有
 *  画面可按。阶段 1 直接禁用, 阶段 2 改走 can_use_tool 控制请求。 */
export const HEADLESS_DISALLOWED = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"] as const;

/** 常驻 stream-json 的固定尾巴。--replay-user-messages: 每条写进 stdin 的 user 消息带着我们给的
 *  uuid 回显一次 —— 那就是「已收下」的证据 (实测 claude 2.1.347)。 */
export const HEADLESS_IO_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"] as const;

export const userLine = (text: string, uuid: string): string =>
  JSON.stringify({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null }) + "\n";

/** 启动探测: SDK 宿主的 `initialize` 控制请求。CLI 应答版本 / 账号 / 权限模式 (实测 ~0.9s, 早于首条回显)。
 *  实测 claude 2.1.347 的 capabilities 里没有任何 interrupt 相关项 —— 中断是基础协议的一部分, 能应答 initialize 就够了。 */
export const initializeLine = (requestId: string): string =>
  JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } }) + "\n";

export interface InitFacts { version: string; permissionMode: string; apiProvider: string; subscription: string }
/** initialize 的应答 → 我们关心的几项; 认不出的字段一律给 ""。 */
export const initFactsOf = (payload: unknown): InitFacts => {
  const r = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const acct = (r.account && typeof r.account === "object" ? r.account : {}) as Record<string, unknown>;
  return { version: str(r.claude_code_version), permissionMode: str(r.current_permission_mode), apiProvider: str(acct.apiProvider), subscription: str(acct.subscriptionType) };
};
/** 订阅计费的自检: 账号不是 firstParty 订阅 (没有 subscriptionType / 走了 bedrock 之类) 就该说一声。不拦: 判错的代价是整个成员起不来。 */
export const billingWarning = (billing: HeadlessKnobs["billing"], f: InitFacts): string | undefined =>
  billing === "subscription" && (f.apiProvider !== "firstParty" || !f.subscription)
    ? `billing=subscription 但 CLI 报 apiProvider=${f.apiProvider || "?"} subscription=${f.subscription || "无"}`
    : undefined;

export const interruptLine = (requestId: string): string =>
  JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } }) + "\n";

export type HeadlessEvent =
  | { kind: "init"; sessionId: string; apiKeySource: string; model: string }
  | { kind: "ack"; uuid: string; sessionId: string }
  | { kind: "result"; sessionId: string; subtype: string; isError: boolean }
  | { kind: "control"; requestId: string; ok: boolean; payload?: unknown }
  | { kind: "other"; type: string }
  | { kind: "garbage" };

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** stdout 一行 → 事件。认不出的行不是错: 只有这几种影响驱动状态。 */
export const parseLine = (line: string): HeadlessEvent => {
  let d: Record<string, unknown>;
  try { d = JSON.parse(line) as Record<string, unknown>; } catch { return { kind: "garbage" }; }
  if (!d || typeof d !== "object") return { kind: "garbage" };
  const type = str(d.type);
  if (type === "system" && d.subtype === "init") return { kind: "init", sessionId: str(d.session_id), apiKeySource: str(d.apiKeySource), model: str(d.model) };
  if (type === "user" && d.isReplay === true && str(d.uuid)) return { kind: "ack", uuid: str(d.uuid), sessionId: str(d.session_id) };
  if (type === "result") return { kind: "result", sessionId: str(d.session_id), subtype: str(d.subtype), isError: d.is_error === true };
  if (type === "control_response") {
    const r = (d.response ?? {}) as Record<string, unknown>;
    return { kind: "control", requestId: str(r.request_id), ok: r.subtype === "success", ...(r.response !== undefined ? { payload: r.response } : {}) };
  }
  return { kind: "other", type };
};
