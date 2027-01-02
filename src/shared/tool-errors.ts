// tool call 错误审计的纯核心 (`corps audit errors`, cli/audit-errors.ts 接 IO)。
// 数据源只有 transcript: daemon 拒绝 (`<tool> failed: …`)、hook 拒绝 (`PreToolUse:X hook error: …`)、
// CLI 自己的 `No such tool available` 都原样落在 is_error 的 tool_result 里, daemon 日志里没有更多信息。
// 分类只看 (工具名, 错误正文) 两样 —— 规则表是数据, 新的高频错误加一行就行, 不动聚合与渲染。
import { BRANDS, isOurMcpTool, mcpToolName, stripMcpPrefix } from "./brand-ids.js";
import { clipLine } from "./std.js";

/** 一次报错的工具调用: tool_use 与它 is_error 的 tool_result 配对后的结果。 */
export interface ToolErrorRow {
  sid: string;
  ts: number;
  tool: string;
  /** 调用参数的一行摘要 (截断)。 */
  input: string;
  /** 错误正文 (去掉 <tool_use_error> 壳, 压成一行, 截断)。 */
  text: string;
  /** 从 subagent transcript 来的。 */
  sub?: boolean;
}

export interface Verdict {
  /** 分类键: `corps.<类>[.<子类>]` 与 corps 有关, `other.<类>` 无关。 */
  kind: string;
  corps: boolean;
  /** corps 这边能确定性改掉时的一句建议 (渲染进报告)。 */
  hint?: string;
}

const flatText = (c: unknown): string =>
  typeof c === "string" ? c
    : Array.isArray(c) ? c.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join(" ")
      : "";

const cleanErr = (s: string): string => clipLine(s.replace(/<\/?tool_use_error>/g, ""), 300);

/** 一份 transcript (jsonl 行) → 报错的工具调用。只 JSON.parse 带 tool_use / is_error 的行, 大文件也快。 */
export const errorsOfTranscript = (raw: string, sid: string, sub = false): ToolErrorRow[] => {
  const calls = new Map<string, { name: string; input: string }>();
  const out: ToolErrorRow[] = [];
  for (const line of raw.split("\n")) {
    const hasUse = line.includes('"tool_use"');
    const hasErr = line.includes('"is_error":true');
    if (!hasUse && !hasErr) continue;
    let rec: { timestamp?: unknown; message?: { content?: unknown } };
    try { rec = JSON.parse(line); } catch { continue; }
    const content = rec.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content as Array<Record<string, unknown>>) {
      if (b?.type === "tool_use" && typeof b.id === "string") {
        calls.set(b.id, { name: String(b.name ?? ""), input: clipLine(JSON.stringify(b.input ?? {}), 160) });
      } else if (b?.type === "tool_result" && b.is_error === true) {
        const call = calls.get(String(b.tool_use_id ?? ""));
        out.push({
          sid, sub: sub || undefined,
          ts: Date.parse(String(rec.timestamp ?? "")) || 0,
          tool: call?.name ?? "?", input: call?.input ?? "",
          text: cleanErr(flatText(b.content)),
        });
      }
    }
  }
  return out;
};

const NO_SUCH = /No such tool available: ([^\s<.]*)/;
const BARE_SERVER = new RegExp(`^mcp__(?:${BRANDS.join("|")})$`);

/** daemon 拒绝 (`<tool> failed: …`) 的子类: 先命中先得。 */
const REJECT_RULES: ReadonlyArray<readonly [string, RegExp, string?]> = [
  ["not-handler", /只有 duty 的处理人能写/, "多是对 trigger / chat_say / 已由自己关过的行写 status: 可降级成普通线程回复 (回包 note 说明未关账), 重复 done 幂等放行"],
  ["short-id", /短 id .*(认不出|多个 room)|请用完整 id/, "多是 re:\"1\" 这类裸行号: 可按本轮唤醒的 room (或唯一欠着的 duty 所在 room) 就近解析"],
  ["read-first", /先读 seq/],
  ["not-member", /非成员|不是本 room 成员/],
  ["unknown-room", /认不出这个 room/, "多是 dm:<名字>|<名字> / dm:<名字> / adhoc:<hash8> 这类人写的 id: 可按名字 → uid、hash8 前缀解析, 认不出时回包列出调用方所在 room 的候选"],
  ["host-only", /只有 host/],
  ["unknown-member", /no member named|认不出.*(成员|名字)/],
  ["re-elsewhere", /re 不在这个 room/],
  ["children-open", /子件/],
  ["not-allowed", /不是分身|没有权限|无权|403/],
];

const DAEMON_DOWN = /daemon connection lost|no bytes from daemon|ECONNREFUSED|daemon\.sock|daemon 没起|daemon unreachable/i;
const SCHEMA = /Input validation error|-32602|Invalid arguments for tool/;
const HOOK = /^PreToolUse:\S+ hook (?:error|blocking error)/;
const OUR_HOOK = new RegExp(`hook (?:error|blocking error)[^:]*: (?:${BRANDS.join("|")})[:：]`);

/** 一条报错归哪一类。`corpsNames` = corps 工具短名全集 (现行 + 别名), 用来认出「短名调用」。 */
export const classify = (row: Pick<ToolErrorRow, "tool" | "text">, corpsNames: ReadonlySet<string>): Verdict => {
  const { tool, text } = row;
  const noSuch = NO_SUCH.exec(text);
  if (noSuch) {
    const name = noSuch[1] ?? "";
    if (corpsNames.has(name)) {
      return { kind: "corps.short-name", corps: true, hint: `短名调用 (应写全名 ${mcpToolName("<名字>")}): CLI 找工具时就拒了, 请求到不了 MCP, daemon 侧别名接不住; 只能在宪章 / 工具描述里把调用名写全` };
    }
    if (isOurMcpTool(name) || BARE_SERVER.test(name)) {
      return { kind: "corps.unknown-tool", corps: true, hint: "全名对但本 pane 没有这件工具 (退役 / 不在本面 / 拼错)" };
    }
    return { kind: "other.no-such-tool", corps: false };
  }
  if (HOOK.test(text)) return OUR_HOOK.test(text) ? { kind: "corps.hook", corps: true } : { kind: "other.hook", corps: false };
  if (!isOurMcpTool(tool)) {
    if (/^Exit code \d+/.test(text)) return { kind: "other.exit-code", corps: false };
    if (/doesn't want to proceed|rejected/.test(text)) return { kind: "other.user-rejected", corps: false };
    if (/interrupted/i.test(text)) return { kind: "other.interrupted", corps: false };
    return { kind: "other.tool-error", corps: false };
  }
  if (SCHEMA.test(text)) return { kind: "corps.schema", corps: true, hint: "参数不合 schema: 常见 re 写成数字 / 数字数组 —— zod 放宽成接受数字再转字符串 (只多收不少收, 老客户端不受影响)" };
  if (DAEMON_DOWN.test(text)) return { kind: "corps.daemon-down", corps: true };
  if (/^\S+ failed: /.test(text)) {
    const hit = REJECT_RULES.find(([, re]) => re.test(text));
    return hit ? { kind: `corps.reject.${hit[0]}`, corps: true, hint: hit[2] } : { kind: "corps.reject.other", corps: true };
  }
  return { kind: "corps.tool-error", corps: true };
};

export interface AuditRow extends ToolErrorRow { member: string; verdict: Verdict; }

export interface ErrorGroup {
  kind: string;
  corps: boolean;
  hint?: string;
  count: number;
  /** 出处: 成员 (或会话) → 次数, 多到少。 */
  members: Array<[string, number]>;
  sessions: number;
  /** 调用最多的工具 (短名) → 次数。 */
  tools: Array<[string, number]>;
  /** 最近一次的样例。 */
  sample: AuditRow;
}

const countBy = <T>(xs: readonly T[], key: (x: T) => string): Array<[string, number]> =>
  [...xs.reduce((m, x) => m.set(key(x), (m.get(key(x)) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

/** 报错行 → 按类聚合, 次数多的在前。 */
export const groupErrors = (rows: readonly AuditRow[]): ErrorGroup[] =>
  countBy(rows, (r) => r.verdict.kind).map(([kind, count]) => {
    const mine = rows.filter((r) => r.verdict.kind === kind);
    const sample = mine.reduce((a, b) => (b.ts > a.ts ? b : a));
    return {
      kind, count, corps: sample.verdict.corps, hint: mine.find((r) => r.verdict.hint)?.verdict.hint,
      members: countBy(mine, (r) => r.member),
      sessions: new Set(mine.map((r) => r.sid)).size,
      tools: countBy(mine, (r) => stripMcpPrefix(r.tool)),
      sample,
    };
  });

const cell = (s: string): string => s.replace(/\|/g, "\\|");
const top = (xs: Array<[string, number]>, n: number): string =>
  xs.slice(0, n).map(([k, v]) => `${k}×${v}`).join(" ") + (xs.length > n ? ` …+${xs.length - n}` : "");

export interface ReportMeta { window: string; files: number; scope: string; all: boolean; }

/** 聚合结果 → markdown 报告 (表 + 每类一条样例与建议)。 */
export const renderErrorReport = (groups: readonly ErrorGroup[], meta: ReportMeta): string => {
  const shown = meta.all ? groups : groups.filter((g) => g.corps);
  const corpsN = groups.filter((g) => g.corps).reduce((s, g) => s + g.count, 0);
  const allN = groups.reduce((s, g) => s + g.count, 0);
  const head = `🔎 tool call 错误审计 — ${meta.window} · ${meta.scope} · 扫 ${meta.files} 个 transcript · corps 相关 ${corpsN} / 全部 ${allN}`;
  if (shown.length === 0) return `${head}\n\n没有${meta.all ? "" : " corps 相关的"}报错。`;
  const table = [
    "| 类型 | 次数 | 会话 | 出处 (成员×次) | 工具 |",
    "|---|---:|---:|---|---|",
    ...shown.map((g) => `| \`${g.kind}\` | ${g.count} | ${g.sessions} | ${cell(top(g.members, 3))} | ${cell(top(g.tools, 3))} |`),
  ];
  const samples = shown.map((g) => {
    const s = g.sample;
    const when = s.ts ? new Date(s.ts).toISOString().slice(0, 16).replace("T", " ") : "?";
    return [
      `- \`${g.kind}\` — ${s.member} · ${s.sid.slice(0, 8)}${s.sub ? " (subagent)" : ""} · ${when}`,
      `  调用: \`${stripMcpPrefix(s.tool)}\` ${clipLine(s.input, 120)}`,
      `  报错: ${clipLine(s.text, 200)}`,
      ...(g.hint ? [`  建议: ${g.hint}`] : []),
    ].join("\n");
  });
  return [head, "", ...table, "", "典型样例 (每类最近一次):", ...samples].join("\n");
};
