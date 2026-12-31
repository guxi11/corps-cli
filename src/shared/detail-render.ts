// Pure HTML rendering for detail records — no IO, no state. Consumed by daemon's
// local /detail handler and the standalone svr binary. Any UI change here 自动
// 让两端保持同款外观。
import { redactRecord, redactText, redactView } from "./redact.js";
import { structuredPatch, parsePatch, type StructuredPatchHunk } from "diff";
import { highlightCode, langFromPath } from "./highlight.js";
import { ansiToHtml } from "./ansi.js";
import { staleAt, turnDone } from "./chat-view.js";
import { backendLabel } from "./cli-backends.js";
import { modelLabel } from "./pricing.js";
import type {
  ApprovalDecision,
  ApprovalDetailRecord,
  CtxCut,
  DetailRecord,
  ToolDetailRecord,
  TurnDetailRecord,
  TurnItem,
} from "./detail-store.js";
import { clipLine, escHtml, truncate } from "./std.js";
import { digestEvents, digestLine, type ToolEvent } from "./turn-digest.js";
import { briefOfTool, type ToolBrief } from "./tool-brief.js";
import { parseReminders, reminderLabel, stripReminders, type Reminder } from "./reminder.js";
import { stripMcpPrefix } from "./brand-ids.js";
import { stripNs } from "./account-ns.js";
import { stripSigil } from "./session-label.js";
import { HINT_TOOL, objectOf, toolReplies, execHintCalls, callsInExec } from "./tool-hints.js";

const fmtTs = (ms: number): string => {
  const d = new Date(ms);
  const pad = (n: number): string => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** 一行里的时刻: 只报 `HH:MM:SS`, 完整日期收进 title —— 日期由消息行自己交代。 */
const clock = (ms: number): string => {
  const ts = fmtTs(ms);
  return `<time class="ts" title="${ts}">${ts.slice(11)}</time>`;
};

const fmtDuration = (ms: number): string => {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 100) / 10;
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = Math.round(s - m * 60);
  return `${m}m${rs}s`;
};

// 42431 → "42.4k"; 999 → "999"; 12345678 → "12.35M"
const fmtTok = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 1e6) {
    const v = n / 1000;
    return (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "")) + "k";
  }
  return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
};

const decisionBadge = (d?: ApprovalDecision): { label: string; cls: string } => {
  if (!d) return { label: "待审批", cls: "pending" };
  if (d === "deny") return { label: "拒绝", cls: "deny" };
  if (d === "timeout") return { label: "超时", cls: "warn" };
  if (d === "allow_window") return { label: "通过 · 窗口", cls: "allow" };
  if (d === "allow_session") return { label: "通过 · 会话", cls: "allow" };
  if (d === "allow_always") return { label: "通过 · 已存规则", cls: "allow" };
  if (d === "swept") return { label: "通过 · 批量", cls: "allow" };
  if (d === "allow") return { label: "通过", cls: "allow" };
  return { label: String(d), cls: "pending" };
};

const highlightJson = (json: string): string => {
  const escaped = escHtml(json);
  return escaped.replace(
    /("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (_m, key, str, kw, num) => {
      if (key) return `<span class="jk">${key}</span>`;
      if (str) return `<span class="js">${str}</span>`;
      if (kw) return `<span class="jb">${kw}</span>`;
      if (num) return `<span class="jn">${num}</span>`;
      return _m;
    },
  );
};

const toJson = (v: unknown): string => {
  try { return JSON.stringify(v, null, 2) ?? "null"; } catch { return String(v); }
};

/** 整段结果是一个 JSON 容器 (对象 / 数组) → 重排缩进并高亮; 否则 ""。标量不算 ——
 *  `42` / `"ok"` 排了版也还是它自己。重排会抹平大整数与键的重复, 所以原文始终另留一份 raw。 */
const prettyJsonHtml = (raw: string): string => {
  const t = raw.trim();
  if (!/^[{[]/.test(t)) return "";
  try { return highlightJson(JSON.stringify(JSON.parse(t), null, 2)); } catch { return ""; }
};

// ── 递归值视图 (input / output 的人读形态) ────────────────────────────────
// 目的不是「把 JSON 打印出来」, 是让人一眼看清结构: object 一层一行, 数组下标当键,
// 嵌套缩进; 字符串里的换行照换, 形如 JSON 的字符串先拆开再渲 (REPL 壳的 result 字段
// 就是这种); 拆不开就按原文 —— 一个字都不丢。原文永远另有一份 raw。
const VT_MAX_DEPTH = 12;
const VT_MAX_ROWS = 300;
const VT_MAX_PARSE = 200_000;

/** 整段字符串是 JSON 容器时返回解析结果; 标量 / 解析失败 / 过大 → undefined。
 *  只认容器: `42` / `"ok"` 拆成结构没有任何信息。 */
const parseContainer = (raw: string): object | undefined => {
  const t = raw.trim();
  if (t.length > VT_MAX_PARSE || !/^[{[]/.test(t)) return undefined;
  try {
    const v: unknown = JSON.parse(t);
    return v !== null && typeof v === "object" ? v as object : undefined;
  } catch { return undefined; }
};

const VT_KEY = /^[A-Za-z_$][\w$.\-]*$/;
const vtKey = (k: string): string => escHtml(VT_KEY.test(k) ? k : JSON.stringify(k));

/** 一个值 (标量 / 嵌套容器) 的 HTML。容器自带 .vt-nest, 由外层 .vt-v 承载。 */
const vtValue = (v: unknown, depth: number): string => {
  if (v !== null && typeof v === "object") return `<div class="vt vt-nest">${vtContainer(v, depth + 1)}</div>`;
  if (typeof v === "string") {
    const parsed = parseContainer(v);
    return parsed !== undefined
      ? `<span class="vt-flag">json</span><div class="vt vt-nest">${vtContainer(parsed, depth + 1)}</div>`
      : `<span class="vt-str">${escHtml(v)}</span>`;
  }
  if (v === null || v === undefined) return `<span class="jb">${v === null ? "null" : "undefined"}</span>`;
  if (typeof v === "number") return `<span class="jn">${escHtml(String(v))}</span>`;
  if (typeof v === "boolean") return `<span class="jb">${String(v)}</span>`;
  return `<span class="jb">${escHtml(String(v))}</span>`;
};

/** 容器本体: 一行一个键 (数组用下标), 值可能是下一层容器。 */
const vtContainer = (v: object, depth: number): string => {
  if (depth > VT_MAX_DEPTH) return `<span class="vt-more">… 层级过深, 见 raw</span>`;
  const isArr = Array.isArray(v);
  const entries: [string, unknown][] = isArr
    ? (v as unknown[]).map((x, i) => [String(i), x])
    : Object.entries(v as Record<string, unknown>);
  if (!entries.length) return `<span class="vt-empty">${isArr ? "[]" : "{}"}</span>`;
  const rows = entries.slice(0, VT_MAX_ROWS)
    .map(([k, x]) => `<div class="vt-row"><div class="vt-k">${vtKey(k)}</div><div class="vt-v">${vtValue(x, depth)}</div></div>`)
    .join("");
  const more = entries.length > VT_MAX_ROWS
    ? `<div class="vt-more">… 共 ${entries.length} 项, 余下 ${entries.length - VT_MAX_ROWS} 项见 raw</div>`
    : "";
  return rows + more;
};

/** 一次调用的入参 / 结果 → 递归视图 (自带外层 .vt)。 */
const valueView = (v: unknown): string => {
  const body = v !== null && typeof v === "object"
    ? vtContainer(v as object, 0)
    : `<div class="vt-row"><div class="vt-v">${vtValue(v, 0)}</div></div>`;
  return `<div class="vt">${body}</div>`;
};

export const SHARED_CSS = `
  *{box-sizing:border-box}
  html,body{margin:0;padding:0;background:#f6f8fa;color:#1f2328;
    font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
  .wrap{max-width:980px;margin:0 auto;padding:24px 20px 60px}
  header{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:8px}
  h1{margin:0;font-size:18px;font-weight:600}
  h1 .accent{color:#0969da}
  .meta{color:#656d76;font-size:12px;margin-bottom:20px;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
  .meta .sep{margin:0 6px;opacity:.5}
  .badge{font-size:12px;padding:2px 8px;border-radius:4px;border:1px solid #d0d7de}
  .badge.allow{color:#1a7f37;border-color:#1a7f3733;background:#1a7f3714}
  .badge.deny{color:#cf222e;border-color:#cf222e33;background:#cf222e14}
  .badge.warn{color:#9a6700;border-color:#9a670033;background:#9a670014}
  .badge.pending{color:#8250df;border-color:#8250df33;background:#8250df14}
  section{background:#fff;border:1px solid #d0d7de;border-radius:6px;
    margin-bottom:12px;overflow:hidden}
  section>h2{margin:0;padding:6px 12px;font-size:11px;font-weight:600;
    color:#656d76;text-transform:uppercase;letter-spacing:.5px;
    background:#f1f3f6;border-bottom:1px solid #d0d7de}
  pre{margin:0;padding:12px;font-size:12.5px;line-height:1.5;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
  .jk{color:#953800}.js{color:#0a3069}.jb{color:#9a6700}.jn{color:#8250df}
  .hc{color:#6e7781;font-style:italic}.hs{color:#0a3069}.hk{color:#cf222e}
  .hl{color:#8250df}.hn{color:#0550ae}.hv{color:#953800}
  .codeview{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    font-size:12.5px;line-height:1.5;padding:8px 0}
  .codeview .row{display:grid;grid-template-columns:56px 1fr;min-width:0}
  .codeview .ln{color:#626c7b;text-align:right;padding:0 8px;
    user-select:none;font-variant-numeric:tabular-nums}
  .codeview .txt{padding:0 8px;white-space:pre-wrap;overflow-wrap:anywhere;min-width:0}
  .diff{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    font-size:12.5px;line-height:1.5}
  .diff .row{display:grid;grid-template-columns:44px 44px 14px 1fr;min-width:0}
  .diff .row.add{background:#dafbe1}
  .diff .row.del{background:#ffebe9}
  .diff .row.hunk{background:#ddf4ff;color:#0969da;
    grid-template-columns:1fr;padding:1px 12px}
  .diff .ln{color:#626c7b;text-align:right;padding:0 6px;
    user-select:none;font-variant-numeric:tabular-nums}
  .diff .sign{text-align:center;color:#656d76;user-select:none}
  .diff .row.add .sign{color:#1a7f37}
  .diff .row.del .sign{color:#cf222e}
  .diff .txt{padding:0 8px;white-space:pre-wrap;overflow-wrap:anywhere;min-width:0}
  details summary{cursor:pointer;color:#656d76;padding:6px 12px;font-size:11px;
    text-transform:uppercase;letter-spacing:.5px;font-weight:600;
    background:#f1f3f6;border-bottom:1px solid #d0d7de;
    list-style:none;user-select:none}
  details summary::-webkit-details-marker{display:none}
  details summary::before{content:"▶ ";font-size:9px}
  details[open] summary::before{content:"▼ "}
  /* 递归值视图 (input / output): 键列窄而灰, 值列吃满剩余宽度并自动换行 —— 长 URL / 长
     路径不该把区块撑出一条横向滚动条。嵌套一层一条左边线, 缩进只加左侧, 不叠内边距。 */
  .vt{padding:10px 12px;min-width:0;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.55}
  .vt.vt-nest{padding:1px 0 1px 10px;margin:2px 0;border-left:1px solid #d0d7de}
  .vt-row{display:grid;grid-template-columns:minmax(36px,max-content) minmax(0,1fr);
    gap:4px 10px;align-items:baseline;min-width:0}
  .vt-k{color:#656d76;max-width:38vw;white-space:pre-wrap;overflow-wrap:anywhere}
  .vt-k::after{content:":";color:#afb8c1}
  .vt-v{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;color:#1f2328}
  .vt-str{white-space:pre-wrap;overflow-wrap:anywhere}
  .vt-empty{color:#626c7b}
  .vt-more{color:#626c7b;font-style:italic;padding:2px 0}
  .vt-flag{display:inline-block;font-size:10px;line-height:14px;color:#8250df;
    border:1px solid #8250df33;border-radius:3px;padding:0 4px;margin-right:6px;
    letter-spacing:.3px;vertical-align:1px}
  /* rolepage: 注入原文的折叠块 —— 默认只露「注入原文」, 点开才是逐字的那段。 */
  .rv-rawbtn{margin-left:auto;border:1px solid var(--line);background:transparent;border-radius:6px;padding:0 5px;font-size:10.5px;line-height:16px;color:var(--faint);cursor:pointer;font-family:ui-monospace,Menlo,monospace}
  .rv-rawbtn.on{color:var(--accent);border-color:var(--accent)}
  @media (hover:hover){.rv-rawbtn:hover{color:var(--accent);border-color:var(--accent)}}
  .rv-rawpre{display:none;margin:0;padding:6px 8px;max-height:320px;overflow:auto;background:var(--card);border:1px dashed var(--line);border-radius:6px;color:var(--mute);font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
  .rv-msg.raw>.rv-bub{display:none}
  .rv-msg.raw>.rv-rawpre{display:block}
  .rv-msg.raw>.rv-mh{opacity:.75}
`;

interface DiffBlock { path: string; oldStr: string; newStr: string; label?: string }

const renderHunks = (hunks: readonly StructuredPatchHunk[], label: string | undefined, path: string, lang?: string): string => {
  let adds = 0, dels = 0;
  const renderText = (t: string): string =>
    t === "" ? "&nbsp;" : (lang ? highlightCode(t, lang) : escHtml(t));
  const rowsHtml = hunks.flatMap((h) => {
    const header = `<div class="row hunk">@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@</div>`;
    let oa = h.oldStart, nb = h.newStart;
    const body = h.lines
      .filter((ln) => !ln.startsWith("\\"))
      .map((ln) => {
        const sign = ln[0] ?? " ";
        const text = ln.slice(1);
        const tag = sign === "+" ? "add" : sign === "-" ? "del" : "eq";
        const oldLn = tag === "add" ? "" : oa++;
        const newLn = tag === "del" ? "" : nb++;
        if (tag === "add") adds++;
        else if (tag === "del") dels++;
        return `<div class="row ${tag}"><div class="ln">${oldLn}</div><div class="ln">${newLn}</div><div class="sign">${sign}</div><div class="txt">${renderText(text)}</div></div>`;
      })
      .join("");
    return [header, body];
  }).join("");
  const head = label ? `${escHtml(label)} · ` : "";
  return `<section>
    <h2>${head}<span style="color:#1a7f37">+${adds}</span> <span style="color:#cf222e">-${dels}</span>${path ? ` · <span style="color:#1f2328;text-transform:none;letter-spacing:0">${escHtml(path)}</span>` : ""}</h2>
    <div class="diff">${rowsHtml}</div>
  </section>`;
};

// 工具正文的纯数据形态 (GET /api/tool 的 data): 前端自己渲染 DOM/HTML, 服务端不再拼 HTML。
// diff 的 hunks 已在这里算好 (浏览器没有 diff 库); 语法高亮 / ANSI / 值视图由前端 (注入的同一份 shared 函数) 做。
export interface ToolHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }
export interface ToolDiff { label?: string; path: string; lang?: string; hunks: ToolHunk[] }
export interface ToolBodyData {
  toolName: string;
  input: unknown;
  /** 工具结果原文; 缺省 = 还没结果。 */
  result?: string;
  /** Edit / MultiEdit / Write 的入参 diff (已算好 hunks)。 */
  diffs?: ToolDiff[];
  /** 结果本身是一段 unified diff 时解析出的补丁。 */
  resultDiffs?: ToolDiff[];
  /** corps 工具 (room / chat_ask / spawn / chat_reply / chat_say) 的精简视图: room id 缩成 #hash8, 成功回包压成一行 (见 tool-brief.ts)。 */
  brief?: ToolBrief;
}

const hunksOf = (hs: readonly StructuredPatchHunk[]): ToolHunk[] =>
  hs.map((h) => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: [...h.lines] }));

const diffDataOf = (b: DiffBlock): ToolDiff => {
  const norm = (s: string): string => (s === "" || s.endsWith("\n") ? s : `${s}\n`);
  const patch = structuredPatch("a", "b", norm(b.oldStr), norm(b.newStr), "", "", { context: 3 });
  const lang = langFromPath(b.path);
  return { ...(b.label ? { label: b.label } : {}), path: b.path, ...(lang ? { lang } : {}), hunks: hunksOf(patch.hunks) };
};

const renderDiffBlock = (b: DiffBlock): string => {
  const d = diffDataOf(b);
  return renderHunks(d.hunks, d.label, d.path, d.lang);
};

const unifiedDiffData = (text: string): ToolDiff[] => {
  if (!/(^|\n)(diff --git |@@ -\d)/.test(text)) return [];
  let patches: ReturnType<typeof parsePatch>;
  try { patches = parsePatch(text); } catch { return []; }
  return patches
    .filter((p) => p.hunks && p.hunks.length > 0)
    .map((p, idx, arr) => {
      const path = p.newFileName || p.oldFileName || "";
      const label = arr.length > 1 ? `file ${idx + 1}/${arr.length}` : undefined;
      const lang = langFromPath(path);
      return { ...(label ? { label } : {}), path, ...(lang ? { lang } : {}), hunks: hunksOf(p.hunks) };
    });
};

const tryRenderUnifiedDiff = (text: string): string =>
  unifiedDiffData(text).map((d) => renderHunks(d.hunks, d.label, d.path, d.lang)).join("");

const extractDiffBlocks = (toolName: string, input: unknown): DiffBlock[] => {
  if (!input || typeof input !== "object") return [];
  const i = input as Record<string, unknown>;
  const path = typeof i.file_path === "string" ? i.file_path : "";
  if (toolName === "Edit") {
    const oldStr = typeof i.old_string === "string" ? i.old_string : "";
    const newStr = typeof i.new_string === "string" ? i.new_string : "";
    if (!oldStr && !newStr) return [];
    return [{ path, oldStr, newStr }];
  }
  if (toolName === "MultiEdit") {
    const edits = Array.isArray(i.edits) ? (i.edits as Array<Record<string, unknown>>) : [];
    return edits.flatMap((e, idx) => {
      const oldStr = typeof e.old_string === "string" ? e.old_string : "";
      const newStr = typeof e.new_string === "string" ? e.new_string : "";
      if (!oldStr && !newStr) return [];
      return [{ path, oldStr, newStr, label: `edit ${idx + 1}/${edits.length}` }];
    });
  }
  if (toolName === "Write") {
    const content = typeof i.content === "string" ? i.content : "";
    return [{ path, oldStr: "", newStr: content, label: "create / overwrite" }];
  }
  return [];
};

const renderBashCommand = (input: unknown): string => {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  const cmd = typeof i.command === "string" ? i.command : "";
  if (!cmd) return "";
  const desc = typeof i.description === "string" ? i.description : "";
  const subtitle = desc ? ` · <span style="color:#1f2328;text-transform:none;letter-spacing:0;font-weight:400">${escHtml(desc)}</span>` : "";
  return `<section><h2>command${subtitle}</h2><pre><code>${highlightCode(cmd, "bash")}</code></pre></section>`;
};

/** REPL / PTC 外壳的入参 (description + code): description 是人写的那句「这次调用在干嘛」, 优先摆出来;
 *  code 是大段脚本, 收进折叠块, 点开才看。没有 description / code 时返回空, 退回通用 input 视图。 */
const renderReplInput = (toolName: string, input: unknown): string => {
  if (!/^(?:functions[._])?(?:exec|REPL)$/.test(toolName)) return "";
  const i = objOf(input);
  const code = typeof i.code === "string" ? i.code : "";
  const desc = typeof i.description === "string" ? i.description.trim() : "";
  if (!code || !desc) return "";
  return `<section><h2><span style="color:#1f2328;text-transform:none;letter-spacing:0">${escHtml(desc)}</span></h2>` +
    `<details><summary>code</summary><pre><code>${highlightCode(code, "javascript")}</code></pre></details></section>`;
};

const CAT_N_RE = /^\s*(\d+)\t(.*)$/;
const renderReadContent = (text: string, filePath: string): string => {
  const lang = langFromPath(filePath);
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const rows = lines
    .map((line) => {
      const m = CAT_N_RE.exec(line);
      const num = m ? m[1]! : "";
      const content = m ? m[2]! : line;
      const txt = content === "" ? "&nbsp;" : highlightCode(content, lang);
      return `<div class="row"><div class="ln">${num}</div><div class="txt">${txt}</div></div>`;
    })
    .join("");
  const langLabel = lang ? ` · <span style="color:#1f2328;text-transform:none;letter-spacing:0;font-weight:400">${escHtml(lang)}</span>` : "";
  const head = filePath ? `<span style="color:#1f2328;text-transform:none;letter-spacing:0;font-weight:400">${escHtml(filePath)}</span>${langLabel}` : `content${langLabel}`;
  return `<section><h2>${head}</h2><div class="codeview">${rows}</div></section>`;
};

const renderToolPage = (r: ToolDetailRecord): string => {
  const inputJson = highlightJson(toJson(r.toolInput));
  const hasResult = typeof r.toolResult === "string" && r.toolResult.length > 0;
  const isBash = r.toolName === "Bash";
  const isRead = r.toolName === "Read";
  const diffResultHtml = hasResult && !isRead ? tryRenderUnifiedDiff(r.toolResult!) : "";
  const filePath = isRead && r.toolInput && typeof r.toolInput === "object"
    ? String((r.toolInput as Record<string, unknown>).file_path ?? "")
    : "";
  const readResultHtml = isRead && hasResult ? renderReadContent(r.toolResult!, filePath) : "";
  const jsonResultHtml = hasResult && !isRead && !diffResultHtml ? prettyJsonHtml(r.toolResult!) : "";
  const resultBlock = jsonResultHtml
    ? `<section><h2>result</h2><pre><code>${jsonResultHtml}</code></pre></section><section><details><summary>result (raw)</summary><pre><code>${ansiToHtml(r.toolResult!)}</code></pre></details></section>`
    : readResultHtml
    ? `${readResultHtml}<section><details><summary>result (raw)</summary><pre><code>${ansiToHtml(r.toolResult!)}</code></pre></details></section>`
    : hasResult
      ? (diffResultHtml
        ? `${diffResultHtml}<section><details><summary>result (raw)</summary><pre><code>${ansiToHtml(r.toolResult!)}</code></pre></details></section>`
        : `<section><h2>result</h2><pre><code>${ansiToHtml(r.toolResult!)}</code></pre></section>`)
    : `<section><h2>result</h2><pre style="color:#656d76;font-style:italic"><code>(尚未捕获)</code></pre></section>`;
  const status = hasResult
    ? `<span class="badge allow">完成${r.resultAt ? ` · ${fmtDuration(r.resultAt - r.createdAt)}` : ""}</span>`
    : `<span class="badge pending">运行中</span>`;
  const diffBlocks = extractDiffBlocks(r.toolName, r.toolInput);
  const diffSection = diffBlocks.map(renderDiffBlock).join("");
  const bashCommandHtml = isBash ? renderBashCommand(r.toolInput) : "";
  const replInputHtml = renderReplInput(r.toolName, r.toolInput);
  const hasPrimary = diffBlocks.length > 0 || bashCommandHtml || readResultHtml || replInputHtml;
  const inputSection = hasPrimary
    ? `<section><details><summary>input</summary><pre><code>${inputJson}</code></pre></details></section>`
    : `<section><h2>input</h2><pre><code>${inputJson}</code></pre></section>`;
  const metaParts = [
    fmtTs(r.createdAt),
    r.sessionId ? r.sessionId.slice(0, 8) : null,
    r.target || null,
  ].filter(Boolean) as string[];
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(r.toolName)}</title>
<style>${SHARED_CSS}</style></head><body><div class="wrap">
<header><h1><span class="accent">${escHtml(r.toolName)}</span></h1>${status}</header>
<div class="meta">${metaParts.map(escHtml).join('<span class="sep">·</span>')}</div>
${bashCommandHtml}
${replInputHtml}
${diffSection}
${inputSection}
${resultBlock}
</div></body></html>`;
};

const renderApprovalPage = (r: ApprovalDetailRecord): string => {
  const badge = decisionBadge(r.decision);
  const inputJson = highlightJson(toJson(r.toolInput));
  const ageMs = (r.decidedAt ?? Date.now()) - r.createdAt;
  const transcript = r.transcriptTail.trim();
  const metaParts = [
    fmtTs(r.createdAt),
    r.decidedAt ? `用时 ${fmtDuration(ageMs)}` : null,
    r.decidedBy || null,
    r.cwd || null,
  ].filter(Boolean) as string[];
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(r.toolName)}</title>
<style>${SHARED_CSS}</style></head><body><div class="wrap">
<header><h1><span class="accent">${escHtml(r.toolName)}</span></h1>
<span class="badge ${badge.cls}">${badge.label}</span></header>
<div class="meta">${metaParts.map(escHtml).join('<span class="sep">·</span>')}</div>
<section><h2>input</h2><pre><code>${inputJson}</code></pre></section>
${transcript
    ? `<section><details><summary>transcript (${transcript.split("\n").length} 行)</summary><pre><code>${ansiToHtml(transcript)}</code></pre></details></section>`
    : ""}
</div></body></html>`;
};

// ── Turn (brief-mode) 聚合页 ────────────────────────────────────────────
// 一个 turn 内的所有 item 按 ts 序渲染成 claude.ai 风格气泡时间线。
// tool_use 与其配对的 tool_result 合并为一个可折叠 section (按 toolUseId 匹配)。
// assistant text 用客户端 markdown-it + highlight.js 富文本渲染 —— 服务端只输出
// 转义后的原文放到 data-md, 页尾脚本一次性 render 到 .md-body。未 closed 时页面
// 每 2s meta-refresh, closed 后移除 refresh + 状态徽章切「已完成 · 用时Xs」。
const TURN_CSS = `
  .bubbles{display:flex;flex-direction:column;gap:8px}
  .bubbles>*{margin-bottom:0}
  .bubble{background:#fff;border:1px solid #d0d7de;border-radius:12px;overflow:hidden}
  /* ── 回复正文: 不带工具调用的那次应答才是一颗实线气泡, 贴着内容的宽度。
     它前面隔着过程框时头上带一行自己的时刻与本轮的账 (.say-cap)。 ── */
  .say{display:flex;flex-direction:column;align-items:flex-start;gap:4px;
    align-self:flex-start;max-width:100%}
  .say>.bubble{max-width:100%;border-radius:14px}
  .say-cap{display:flex;align-items:center;gap:4px 10px;flex-wrap:wrap;padding:0 2px}
  /* 带着工具调用的那次应答里的话: 是过程的一部分, 留在框里, 没有自己的框。 */
  .bubble.note{background:transparent;border:0;border-radius:0}
  .bubble.note .md-body{padding:2px 6px;font-size:13.5px}
  .tool-summary .ts{flex:none;color:#626c7b;font-size:11.5px;font-variant-numeric:tabular-nums;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  /* ── 过程框: 终句之前的那些 API 应答 —— 途中的话、工具调用、审批、子 agent ——
     连着的收进一个虚线框。框头与框内空白是开关 (chat.js), 框里的每一行照旧各管各的展开。 ── */
  .steps{min-width:0;padding:4px 6px 6px;border:1px dashed #d0d7de;border-radius:10px;cursor:pointer}
  .steps>.bubbles{gap:2px}
  .steps .bubble,.steps .turn-group{cursor:auto}
  .steps-head{display:flex;align-items:baseline;gap:8px;width:100%;padding:2px 6px;
    border:0;background:none;cursor:pointer;text-align:left;font-size:11.5px;color:#626c7b;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  @media (hover:hover){.steps-head:hover{color:#57606a}}
  .steps-head::after{content:"›";margin-left:auto;font-size:14px;color:#b1bac4;
    transform:rotate(90deg);transition:transform .12s}
  .steps.folded{padding-bottom:4px}
  .steps.folded>.bubbles{display:none}
  .steps.folded>.steps-head::after{transform:none}
  /* 触屏热区 (M-06): 过程框头 / 工具调用行直接加到 40px 高; 小钮 (注入原文 / handoff 三角) 用 ::after 把热区向外撑, 版面不动 */
  @media (max-width:760px), (max-height:500px) and (pointer:coarse){
    .steps-head{min-height:40px;align-items:center}
    .bubble .tool-call>summary{min-height:40px;align-items:center}
    .rv-rawbtn,.handoff .ho-chev{position:relative}
    .rv-rawbtn::after,.handoff .ho-chev::after{content:"";position:absolute;inset:-12px -8px}
  }
  .bubble.approval{background:transparent;border:0;border-radius:0}
  .bubble.approval .bubble-head{padding:3px 6px}
  .bubble-head{display:flex;align-items:center;gap:8px;padding:10px 14px;
    font-size:13px;color:#1f2328;flex-wrap:wrap}
  .bubble-head .role{font-weight:600}
  .bubble-head .ts{margin-left:auto;color:#626c7b;font-size:12px;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .bubble-head .compact{color:#656d76;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    font-size:12.5px;overflow:hidden;text-overflow:ellipsis;max-width:100%}
  .md-body{padding:10px 14px;color:#1f2328;line-height:1.65;font-size:14px}
  .md-body p{margin:.6em 0}
  .md-body>:first-child{margin-top:0}
  .md-body>:last-child{margin-bottom:0}
  .md-body h1,.md-body h2,.md-body h3{margin:1em 0 .4em;font-weight:600}
  .md-body h1{font-size:1.4em}.md-body h2{font-size:1.2em}.md-body h3{font-size:1.05em}
  .md-body ul,.md-body ol{margin:.6em 0;padding-left:1.6em}
  .md-body li{margin:.2em 0}
  .md-body code{background:#f6f8fa;border-radius:4px;padding:1px 5px;font-size:.9em;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .md-body pre{background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;
    margin:.7em 0;padding:12px;white-space:pre-wrap;overflow-wrap:anywhere}
  .md-body pre code{background:transparent;padding:0;font-size:12.5px;line-height:1.5}
  .md-body pre code.hljs{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
  /* 代码块 (M-10): 窄屏不折行 —— 折行把缩进打散、看不出哪是续行; 改成块自己横滑, 保缩进。
     长单行 URL / 日志只撑宽 pre 的内容盒, 由 pre 自己滚: max-width:100% + min-width:0 不让它顶宽气泡 / 页面。 */
  @media (max-width:760px), (max-height:500px) and (pointer:coarse){
    .md-body pre,.md-body pre code.hljs,.rv-bub .rv-tx pre{white-space:pre;overflow-wrap:normal;word-break:normal;
      max-width:100%;min-width:0;overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;tab-size:2}
    .md-body pre code.hljs{overflow-x:visible}
  }
  .md-body blockquote{margin:.6em 0;padding:.2em 1em;border-left:3px solid #d0d7de;color:#656d76}
  .md-body table{border-collapse:collapse;margin:.7em 0}
  .md-body th,.md-body td{border:1px solid #d0d7de;padding:6px 10px}
  /* 表格 (M-08): chat.js 的 markdown-it 把每张表包进 .tbl-w, 只有它自己横滑, 页面不横向溢出。
     气泡带 overflow-wrap:anywhere, min-content 会被压到一个字符宽 → 列逐字拆开; 这里把格内换行改回
     只在空格 / 标点处断 (整词放不下才撑宽表格、由 .tbl-w 横滑)。两个选择器多叠一层类, 压过 chat.css 里同名 .rv-tx table 规则。
     右缘 / 左缘的渐隐提示 (local 盖板 + scroll 阴影): 只有真的还能往那边滑时才露出来。 */
  .md-body .tbl-w,.rv-bub .rv-tx .tbl-w{--tbl-bg:#fff;max-width:100%;margin:.7em 0;overflow-x:auto;overflow-y:hidden;
    -webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;
    background:linear-gradient(to right,var(--tbl-bg) 30%,#fff0) left center/28px 100% no-repeat local,
      linear-gradient(to left,var(--tbl-bg) 30%,#fff0) right center/28px 100% no-repeat local,
      radial-gradient(farthest-side at 0 50%,#0000001a,#0000) left center/10px 100% no-repeat scroll,
      radial-gradient(farthest-side at 100% 50%,#0000001a,#0000) right center/10px 100% no-repeat scroll}
  .rv-bub .rv-tx .tbl-w{--tbl-bg:var(--them,#f4f4f4)}
  .md-body .tbl-w table,.rv-bub .rv-tx .tbl-w table{display:table;margin:0;max-width:none;overflow:visible;min-width:100%}
  .md-body .tbl-w :is(th,td),.rv-bub .rv-tx .tbl-w :is(th,td){overflow-wrap:normal;word-break:normal;min-width:3.5em;vertical-align:top}
  .md-body a{color:#0969da;text-decoration:none}
  @media (hover:hover){.md-body a:hover{text-decoration:underline}}
  .bubble details{border-top:1px solid #eaeef2}
  .bubble details summary{background:#f6f8fa;border-bottom:0}
  .typing{color:#626c7b;font-style:italic;font-size:12.5px;padding:0 2px}
  .typing::after{content:"";display:inline-block;width:6px;height:6px;
    background:#8c959f;border-radius:50%;margin-left:6px;
    animation:blink 1.2s infinite}
  @keyframes blink{0%,60%,100%{opacity:.2}30%{opacity:1}}
  .chip.model{font-size:12px;padding:3px 10px;border-radius:12px;color:#0969da;
    background:#0969da10;border:1px solid #0969da33;font-weight:600;
    font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
  .chip.model .alt{opacity:.6;font-weight:400}
  .chip.tier{font-size:11px;padding:2px 8px;border-radius:10px;color:#9a6700;
    background:#9a670010;border:1px solid #9a670033;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  /* ── 用户提问气泡 ── */
  .bubble.user{background:#0969da0a;border-color:#0969da33}
  .bubble.user .bubble-head{color:#0969da}
  .bubble.user .q-body{padding:2px 16px 14px;color:#1f2328;line-height:1.6;
    font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
  /* ── 工具调用 (Claude CLI 风): 去卡片, 默认折叠, ⎿ 结果预览 ── */
  .bubble.tool{background:transparent;border:0;border-radius:0;overflow:visible}
  .bubble .tool-call{border:0}
  .bubble .tool-call>summary{list-style:none;cursor:pointer;display:flex;
    align-items:baseline;gap:7px;padding:3px 6px;border-radius:6px;border:0;
    background:transparent;color:#1f2328;font-size:13.5px;font-weight:400;
    text-transform:none;letter-spacing:0}
  .bubble .tool-call>summary::-webkit-details-marker{display:none}
  .bubble .tool-call>summary::before{content:none}
  @media (hover:hover){.bubble .tool-call>summary:hover{background:#f0f3f6}}
  .tool-dot{color:#1a7f37;font-size:11px;align-self:center;flex:none}
  .tool-call[open]>summary .tool-dot{color:#0969da}
  .tool-name{font-weight:600;flex:none;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .tool-arg{color:#656d76;min-width:0;flex:0 1 auto;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .tool-dur{color:#626c7b;font-size:12px;flex:none;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .tool-summary .ts{margin-left:auto}
  .tool-body{padding:8px 0 4px 16px;margin:2px 0 0 9px;
    border-left:2px solid #eaeef2}
  .tool-body>section{margin-bottom:8px}
  .tool-body>section:last-child,.tool-body>details:last-child{margin-bottom:0}
  .tool-result-line{padding:1px 6px 2px 24px;color:#57606a;font-size:12.5px;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .tool-call[open] ~ .tool-result-line{display:none}
  .tool-result-line .corner{color:#b1bac4;margin-right:6px}
  .tool-result-line .add{color:#1a7f37;font-weight:600}
  .tool-result-line .del{color:#cf222e;font-weight:600}
  .tool-result-line .more{color:#626c7b}
  .tool-result-line .run{color:#9a6700}
  /* ── 移交提示: 系统行, 不是消息 —— 没有底色与边框, 小一号 ── */
  .handoff{font-size:11.5px;line-height:18px;color:#656d76}
  /* 一行到底不换行: 箭头 · 移交 · 对方 · 活号 · 标签 · 原文首行 (占剩下的宽, 省略号) · 展开钮。 */
  .handoff .ho-line{display:flex;align-items:center;gap:6px;padding:2px 6px 3px 24px;list-style:none;white-space:nowrap}
  .handoff .ho-line>*{flex:none}
  .handoff .ho-line:is([data-hto],[data-hrole]){cursor:pointer}
  .handoff .ho-line[data-hplan]{cursor:default}
  .handoff .ho-line[data-hplan] .ho-chev{cursor:pointer}
  details.handoff>.ho-line{background:none;border:0;font:inherit;color:inherit;
    text-transform:none;letter-spacing:0;user-select:auto}
  details.handoff>.ho-line::before{content:none}
  .handoff .ho-line::-webkit-details-marker{display:none}
  .handoff .ho-first{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;color:#626c7b}
  .handoff .ho-chev{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;
    border-radius:4px;color:#626c7b;cursor:pointer;transition:transform .12s}
  @media (hover:hover){.handoff .ho-chev:hover{color:#1f2328;background:#0000000d}}
  .handoff .ho-chev svg{width:10px;height:10px}
  .handoff[open] .ho-chev{transform:rotate(90deg)}
  /* 展开 = 交过去的那段原文 (chat_ask 的 text), 按 markdown 分行。 */
  .handoff .ho-text{margin:0 6px 4px 24px;padding:4px 10px;border-left:2px solid #8250df40;color:#1f2328}
  .handoff .ho-text .md-body{font-size:12.5px}
  .handoff.pub>.say{margin:2px 6px 6px 24px}
  /* 展开着的公开移交: 全文就在下面的气泡里, 行内的首行不再重复。 */
  .handoff.pub[open] .ho-first{visibility:hidden}
  /* 工具调用与挂在它下面的提示 (移交行 / 公开移交气泡) 之间一道分隔。 */
  .bubble.tool>.handoff{border-top:1px solid #d0d7de;margin-top:4px;padding-top:2px}
  /* 箭头的颜色就是这件活的回执状态 (title 写明): 进行中 · 已交 · 反问 · 报错 · 没有答案。 */
  .handoff .ho-arrow{font-weight:600;margin-right:-2px;color:#8250df}
  .handoff .ho-arrow.st-done{color:#1a7f37}
  .handoff .ho-arrow.st-need{color:#9a6700}
  .handoff .ho-arrow.st-error{color:#bc4c00}
  .handoff .ho-arrow.st-fail{color:#cf222e}
  .handoff .ho-arrow.st-plain{color:#626c7b}
  .handoff .ho-nm{color:#1f2328;font-weight:500}
  .handoff .ho-turn{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;color:#626c7b}
  .handoff .ho-tag{border-radius:4px;padding:0 5px;font-size:10.5px;line-height:16px;background:#f1f3f6;color:#656d76}
  .handoff .ho-tag.pub{color:#0969da;background:#0969da12}
  .handoff .ho-tag.xfer{color:#8250df;background:#8250df14}
  .handoff .ho-why{color:#9a6700;min-width:0;overflow:hidden;text-overflow:ellipsis}
  .handoff.fail .ho-why{color:#cf222e}
  /* ── 上下文断点条 ── */
  .tg-cut{display:flex;align-items:center;gap:8px;font-size:11px;color:#9a6700;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.3px}
  .tg-cut::before,.tg-cut::after{content:"";border-top:1px dashed #d4a72c99}
  .tg-cut::before{flex:0 0 14px}
  .tg-cut::after{flex:1}
  .tg-cut .s{opacity:.6}
  .tg-cut.switch{color:#626c7b}
  .tg-cut.switch::before,.tg-cut.switch::after{border-top-color:#d0d7de}
  /* ── subagent 归属条 ── 绿色贯穿线 (断点=黄/子 agent=绿); 卡片整体
     缩进+左边框, 让时间轴上"父 turn 内嵌套的子 turn"一眼可辨。 */
  .tg-agent{display:flex;align-items:center;gap:8px;font-size:11px;color:#1a7f37;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.3px}
  .tg-agent::after{content:"";flex:1;border-top:1px dashed #1a7f3766}
  .tg-agent .s{color:#57606a;opacity:.9;overflow:hidden;text-overflow:ellipsis;
    white-space:nowrap;max-width:60%}
  .turn-group.subagent{margin-left:20px;border-left:2px solid #1a7f3733;
    padding-left:10px}
  /* ── 独立断点行 ── 不依附卡片的那一道分隔 (/clear、/new、会话轮换)。 */
  .tg-mark{display:flex;align-items:center;gap:8px;font-size:11px;color:#9a6700;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.3px;
    padding:2px 0}
  .tg-mark::before,.tg-mark::after{content:"";flex:1;border-top:1px dashed #d4a72c99}
  .tg-mark .s{opacity:.55}
  .tg-mark.cut-switch{color:#626c7b}
  .tg-mark.cut-switch::before,.tg-mark.cut-switch::after{border-top-color:#d0d7de}
`;

/** 递归可读视图 (input / output)。没有主区块时是这一块的主角, 默认摊开。 */
const renderValueSection = (label: string, value: unknown, open: boolean): string =>
  `<details${open ? " open" : ""}><summary>${label}</summary>${valueView(value)}</details>`;

/** 原始入参 —— 结构化视图会重排, 这里留着调用时的原样。 */
const renderJsonSection = (input: unknown): string =>
  `<details><summary>input raw</summary><pre><code>${highlightJson(toJson(input))}</code></pre></details>`;

// 结果行数 (末尾换行不计)。
const countLines = (s: string): number => {
  if (!s) return 0;
  const n = s.split("\n").length;
  return s.endsWith("\n") ? n - 1 : n;
};

// Edit/Write/MultiEdit 的 +增 -删 汇总, 供折叠态 ⎿ 预览行用 (context:0 只数改动行)。
const diffStat = (blocks: readonly DiffBlock[]): { adds: number; dels: number } => {
  const norm = (s: string): string => (s === "" || s.endsWith("\n") ? s : `${s}\n`);
  return blocks.reduce(
    (acc, b) => {
      const p = structuredPatch("a", "b", norm(b.oldStr), norm(b.newStr), "", "", { context: 0 });
      for (const h of p.hunks)
        for (const ln of h.lines) {
          if (ln.startsWith("+")) acc.adds++;
          else if (ln.startsWith("-")) acc.dels++;
        }
      return acc;
    },
    { adds: 0, dels: 0 },
  );
};

// Claude CLI 的 ⎿ 结果摘要: diff 工具→增删数, Read→行数, 其余→首行 + 行数。
const toolResultPreview = (
  use: ToolUse,
  diffBlocks: readonly DiffBlock[],
  rawResult: string,
  hasResult: boolean,
  done: boolean,
): string => {
  // 轮已结束而结果没回来 = 被打断 (Esc / 新消息顶掉), 不会再有结果, 别一直挂着「运行中」。
  if (!hasResult)
    return done
      ? `<span class="corner">⎿</span><span class="more">已中断 · 无结果</span>`
      : `<span class="corner">⎿</span><span class="run">运行中…</span>`;
  if (diffBlocks.length > 0) {
    const { adds, dels } = diffStat(diffBlocks);
    return `<span class="corner">⎿</span>更新 <span class="add">+${adds}</span> <span class="del">-${dels}</span>`;
  }
  if (use.toolName === "Read")
    return `<span class="corner">⎿</span>读取 ${countLines(rawResult)} 行`;
  const lines = countLines(rawResult);
  const first = rawResult.split("\n").find((l) => l.trim() !== "") ?? "";
  const head = escHtml(clipLine(first, 88));
  const more = lines > 1 ? ` <span class="more">+${lines - 1} 行</span>` : "";
  return `<span class="corner">⎿</span>${head || "(空)"}${more}`;
};

type ToolUse = Extract<TurnItem, { t: "tool_use" }>;
type ToolResult = Extract<TurnItem, { t: "tool_result" }>;

// 展开后才看得见的那部分: 命令 / diff / 文件内容的高亮, input, 原始 result。
// 一张气泡的重量几乎全在这里 (语法高亮、ANSI、几十 KB 的结果) —— 所以单独成函数:
// 整页详情直接内联, rolepage 只在展开那一刻按需取 (见 renderToolBody)。
const toolBody = (use: ToolUse, result: ToolResult | undefined): string => {
  const isRead = use.toolName === "Read";
  const bashHtml = use.toolName === "Bash" ? renderBashCommand(use.toolInput) : "";
  const diffHtml = extractDiffBlocks(use.toolName, use.toolInput).map(renderDiffBlock).join("");
  const rawResult = result?.body ?? "";
  const readResultHtml = isRead && rawResult ? renderReadContent(rawResult, extractFilePath(use.toolInput)) : "";
  const diffResultHtml = rawResult && !isRead ? tryRenderUnifiedDiff(rawResult) : "";
  const replHtml = renderReplInput(use.toolName, use.toolInput);
  const primary = [replHtml, bashHtml, diffHtml, readResultHtml, diffResultHtml].filter(Boolean).join("");
  // input / output 各有两份: 人读的递归视图在前, 原文 (raw) 收在后面 —— 结构化会重排,
  // 键序 / 大整数 / ANSI 只有原文里还准。两块人读区块并排在前, 两份 raw 落在最末 ——
  // 不让 raw 夹在 input 与 output 中间打断阅读顺序。
  const inputSection = renderValueSection("input", use.toolInput, !primary);
  const inputRawSection = renderJsonSection(use.toolInput);
  // Read 的内容与 diff 结果已经由 primary 摊开了, 不再二次结构化。
  const structured = rawResult && !isRead && !diffResultHtml ? parseContainer(rawResult) : undefined;
  const outputSection = !rawResult
    ? `<details${primary ? "" : " open"}><summary>output</summary><pre style="color:#656d76;font-style:italic;margin:0;padding:12px"><code>(尚未捕获)</code></pre></details>`
    : structured !== undefined
      ? `<details open><summary>output</summary>${valueView(structured)}</details>`
      : `<details${primary && (isRead || diffResultHtml) ? "" : " open"}><summary>output</summary><pre><code>${ansiToHtml(rawResult)}</code></pre></details>`;
  const outputRawSection = structured !== undefined
    ? `<details><summary>output raw</summary><pre><code>${ansiToHtml(rawResult)}</code></pre></details>`
    : "";
  return `${primary}${inputSection}${outputSection}${inputRawSection}${outputRawSection}`;
};

// ── 移交: chat_ask 把一件活交给了谁 ──
// 它不是一次普通的工具调用 —— 这一刻起活在对方手里, 结论会作为回执回来。所以在调用框下面
// 另起一行系统提示, 事实全从这次调用自己的 input / result 读: 回包有就信回包 (落地的名字、
// 实际的投递方式), 没回来 (运行中 / 失败) 才退回 input。delegate 与带活的 clone / spawn
// 也是一次移交 (守护进程同样给活号、守回执), 只是动词不同。
export interface Handoff {
  /** 怎么交出去的: 直接 chat_ask / delegate 选人 / 克隆一个成员带活 / 白板新生一个带活。 */
  via: "tell" | "dispatch" | "clone" | "spawn";
  /** delegate 的决定: 交给已有的 / 新生一个; 理由在 why。 */
  decision?: { kind: "existing" | "spawn"; why: string };
  /** 对方的名字, 不带点。 */
  name: string;
  /** 活号; 投递失败 / 回包还没回来时没有。 */
  turn?: string;
  /** 落进绑定 room (企微群 / 单聊, 账本行镜像进企微) 了吗。room 模型下回包带落地的 `room`, 由它判
   *  (dm / adhoc 只在 rolepage); 老回包带 `public` 的照旧信它; 都没有 (还没回包) 只认调用参数的 public。 */
  public: boolean;
  /** 整件交出 (`return:"transfer"` 尾调用): 这一笔交出去就不回你了, 结论直接落你的上游。 */
  handed?: boolean;
  /** 实际的投递方式 —— urgent 被降级时回包写的是 normal。 */
  priority: "normal" | "urgent" | "now";
  /** 投的那一刻对方在忙 —— priority 只在这时才真起作用。undefined = 回包没说。 */
  busy?: boolean;
  kind?: "ask" | "fyi";
  /** 交过去的那段原文 (chat_ask 的 text / dispatch 与克隆的 task)。 */
  text: string;
  /** 带 `re` = 续问同一件活, 不是新活。 */
  re: boolean;
  /** 成功响应有非空 event 且非 transfer 时, 当前存在 receiver task 并等待回执。 */
  receipt: boolean;
  /** undefined = 回包还没回来; lost = 回来的不是回包 (调用被挪去后台等), 交没交出去不知道。 */
  state?: "ok" | "failed" | "lost";
  reason?: string;
}

/** 其余 corps 调用的提示行: 一句人看得懂的摘要, 能跳就跳 (以新 wizard 为 viewpoint 的往来 / 工单页 / 日程)。 */
export type Hint =
  | ({ k: "handoff" } & Handoff)
  /** 生了一个不带活的克隆: 名字 + 职责。 */
  | { k: "born"; via: "clone" | "spawn"; name: string; text: string; state?: Handoff["state"]; reason?: string }
  | { k: "stop"; name: string; end: boolean; forgotten: boolean; turn?: string; state?: Handoff["state"]; reason?: string }
  /** 排了一个定时任务: when / next 取回包里渲染好的那两句, text = prompt。 */
  | { k: "task"; id: string; when: string; next: string; note: string; text: string; state?: Handoff["state"]; reason?: string }
  /** 发进聊天给人看的一句 / 一个文件 (chat_reply / chat_say / notify / send_file): 发到哪 (chats: 回包里的
   *  群名或 base; 空 = 调用方所在的群) 与发了什么。re = 答的那条人话的 msg; delivered = chat_reply 回包的交付方式。 */
  | { k: "post"; via: "reply" | "say" | "notify" | "file"; chats: string[]; text: string; re?: string; delivered?: string; held?: string[]; file?: string; state?: Handoff["state"]; reason?: string };

const objOf = (v: unknown): Record<string, unknown> => objectOf(v) ?? {};
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const PRIORITIES = ["normal", "urgent", "now"] as const;
const priorityOf = (v: unknown): Handoff["priority"] | undefined => PRIORITIES.find((p) => p === v);

/** 一次调用的结局: 回包没回来 = undefined, ok:true = ok, ok:false / `xxx failed:` = failed, 其余 = lost。 */
const outcomeOf = (result: ToolResult | undefined, j: Record<string, unknown> | undefined): Pick<Handoff, "state" | "reason"> => {
  if (!result) return {};
  if (j?.ok === true) return { state: "ok" };
  const failed = j?.ok === false || /^\w+ failed: /.test(result.body);
  return { state: failed ? "failed" : "lost", reason: clipLine(str(j?.reason) ?? result.body.replace(/^\w+ failed: /, ""), 120) };
};

/** 绑定 room 的 id 就是 base principal (chat:… / user:… / 频道); 不绑定的是 dm: / adhoc:。 */
const boundRoom = (room: string): boolean => !/^(?:dm|adhoc):/.test(room);

const handoffFrom = (via: Handoff["via"], a: Record<string, unknown>, j: Record<string, unknown> | undefined, out: Pick<Handoff, "state" | "reason">): Hint => {
  const kind = str(j?.kind) ?? str(a.kind);
  const dec = str(j?.decision);
  const event = str(j?.event);
  return {
    k: "handoff", via, ...out,
    ...(dec === "existing" || dec === "spawn" ? { decision: { kind: dec, why: str(j?.reason) ?? "" } } : {}),
    name: stripSigil(str(j?.name) ?? str(a.name) ?? str(a.to) ?? ""),
    turn: event,
    public: typeof j?.public === "boolean" ? j.public : str(j?.room) ? boundRoom(str(j?.room)!) : a.public === true,
    // 交出的那一笔回包不带 `receipt` 而是带 `transfer` (一句交接口径); 还没回包就看 `return`。
    ...(str(a.return) === "transfer" || str(j?.transfer) ? { handed: true as const } : {}),
    priority: priorityOf(j?.priority) ?? priorityOf(a.priority) ?? (a.re ? "now" : "normal"),
    busy: typeof j?.wasBusy === "boolean" ? j.wasBusy : undefined,
    kind: kind === "ask" || kind === "fyi" ? kind : undefined,
    text: str(a.text) ?? str(a.task) ?? "",
    re: !!str(a.re),
    // 成功回包带当前 event 且不是 transfer, 表示确有 receiver task 要等回执。
    receipt: out.state === "ok" && !!event && str(a.return) !== "transfer" && !j?.transfer,
  };
};

/** 这次调用要不要挂一行提示; 要就读出它的事实。 */
export const hintOf = (use: ToolUse, result: ToolResult | undefined): Hint | undefined => {
  const tool = HINT_TOOL.exec(use.toolName)?.[1];
  if (!tool) return undefined;
  const a = objOf(use.toolInput);
  const replies = result ? toolReplies(result.body) : [];
  const j = replies.length === 1 ? replies[0] : undefined;
  const out = outcomeOf(result, j);
  switch (tool) {
    // 回包的 id 就是这条 ask 在账本里的行 id —— 提示行凭它挂上 duty 的交代 (rolepage 的 deco.status)。
    case "chat_ask": return handoffFrom("tell", { ...a, name: str(a.name) ?? (Array.isArray(a.to) ? a.to[0] : a.to) }, j && { ...j, event: str(j.event) ?? str(j.id) }, out);
    case "delegate": return a.dryRun ? undefined : handoffFrom("dispatch", a, j, out);
    case "spawn": case "clone_wizard": case "spawn_wizard": {
      const via = tool === "clone_wizard" || (tool === "spawn" && str(a.from)) ? "clone" : "spawn";
      return str(a.text) ?? str(a.task) ? handoffFrom(via, a, j, out)
        : { k: "born", via, ...out, name: stripSigil(str(j?.name) ?? str(a.name) ?? ""), text: str(a.description) ?? "" };
    }
    case "stop_wizard": return { k: "stop", ...out, name: stripSigil(str(j?.name) ?? str(a.name) ?? ""), end: (str(j?.mode) ?? str(a.mode) ?? "end") === "end", forgotten: j?.forgotten === true, turn: str(a.turn) };
    case "chat_reply": return { k: "post", via: "reply", ...out, chats: [str(j?.chat)].filter((c): c is string => !!c), text: str(a.text) ?? "", re: str(a.re), delivered: str(j?.delivered) };
    case "chat_say": return { k: "post", via: "say", ...out, chats: [str(j?.chat) ?? str(a.chat)].filter((c): c is string => !!c), text: str(a.text) ?? "", re: str(a.re) };
    case "notify": {
      const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : []);
      const held = names(j?.held);
      return { k: "post", via: "notify", ...out, chats: j ? [...names(j.sent), ...held] : names(a.to), text: str(a.markdown) ?? "", ...(held.length ? { held } : {}) };
    }
    case "send_file": {
      const path = str(a.path) ?? "";
      const name = str(j?.name) ?? path.split("/").pop() ?? "";
      const kind = str(j?.kind) ?? str(a.kind) ?? "file";
      return { k: "post", via: "file", ...out, chats: [str(j?.sent) ?? str(a.to)].filter((c): c is string => !!c), text: str(a.caption) ?? "", file: kind === "file" ? name : name + " · " + kind };
    }
    case "schedule_task": return { k: "task", ...out, id: str(j?.id) ?? str(a.id) ?? "", when: str(j?.when) ?? str(a.when) ?? "", next: str(j?.next) ?? "", note: str(a.note) ?? "", text: str(a.prompt) ?? "" };
    default: return undefined;
  }
};

/** A code-mode bubble can contain several actual calls. Preserve the original bubble and attach
 *  each unambiguously identified hint beneath it; direct MCP calls keep the same path. */
export const hintsOf = (use: ToolUse, result: ToolResult | undefined): Hint[] => {
  const direct = hintOf(use, result);
  if (direct) return [direct];
  // CodeBuddy 的 deferred MCP 调用: transcript 记的是外壳 (toolName/params 在 input 里),
  // 剥掉外壳按真身认一次 —— 否则这层壳下的 chat_ask / delegate 永远没有提示行。
  const wrap = objOf(use.toolInput);
  const inner = str(wrap.toolName);
  if (use.toolName === "DeferExecuteTool" && inner) {
    const h = hintOf({ ...use, toolName: inner, toolInput: objectOf(wrap.params) ?? {} }, result);
    if (h) return [h];
  }
  // REPL = CodeBuddy PTC 模式的外壳 (一切工具调用包进它的 code 参数)。
  if (!/^(?:functions[._])?(?:exec|REPL)$/.test(use.toolName) || !result) return [];
  const source = typeof use.toolInput === "string" ? use.toolInput : objOf(use.toolInput).code;
  if (typeof source !== "string") return [];
  return execHintCalls(source, result.body).flatMap((c) => {
    const h = hintOf({ ...use, ...c }, { ...result, body: JSON.stringify(c.reply) });
    return h ? [h] : [];
  });
};

/** 外壳里调的 corps 工具 (去掉 mcp__corps__ / 旧代 mcp__wezard__ 前缀); 不是外壳 = []。 */
const wrappedCalls = (use: ToolUse): string[] => {
  const wrap = objOf(use.toolInput);
  if (use.toolName === "DeferExecuteTool") return [str(wrap.toolName)].filter((n): n is string => !!n).map((n) => stripMcpPrefix(n));
  if (!/^(?:functions[._])?(?:exec|REPL)$/.test(use.toolName)) return [];
  const source = typeof use.toolInput === "string" ? use.toolInput : wrap.code;
  return typeof source === "string" ? callsInExec(source).map((c) => stripMcpPrefix(c.toolName)) : [];
};

/** 箭头的颜色: 这件活此刻的回执状态。 */
export interface HandoffStatus { key: "run" | "done" | "need" | "error" | "fail" | "plain"; tip: string }

/** rolepage 给提示行补的: 对方的头像 + 名字, 整行点了要开的那段往来 / 要站的 viewpoint / 日程 (挂在行上的属性),
 *  回执落定成什么。整页详情没有名录也不看别的轮次, 只写名字、不可点。 */
export interface HandoffDeco {
  who: (name: string) => string;
  attrs: (h: Handoff) => string;
  status: (h: Handoff) => HandoffStatus;
  /** 这一行的原文真落进公开频道了吗 —— 从对方接手的那一轮读回来的**事实** (回包不带 `public` 的
   *  老记录 / 顶层模式降级都靠它纠); 窗口里读不到那一轮 = undefined, 退回调用参数推的那份。 */
  pub: (h: Handoff) => boolean | undefined;
  /** 接手这件活的那一轮的账 (模型 / ctx / 耗时); 还没接手 = ""。 */
  acct: (h: Handoff) => string;
  /** 整行点了开这个 wizard (新生的 / 被收的) 的往来、viewpoint 站到它身上; 名录里没有 = ""。 */
  role: (name: string) => string;
  /** 发话方, 整行点了开它的日程 —— 只有它就是页面视角时才可点, 由客户端判 (片段不随视角)。 */
  plan: () => string;
  /** 发进聊天那一行的去处: 回包里的群名或 base → 人认得的群名; "" = 调用方这一轮所在的群。 */
  chat?: (chat: string) => string;
}

// 排队 / 插话 / 打断只在投的那一刻对方正忙时才真发生 —— 只标真发生的那一种, 闲着 (或回包没说) 就不标。
const PRIORITY_TAG: Readonly<Record<Handoff["priority"], [string, string]>> = {
  normal: ["排队", "等它这一轮结束再投"],
  now: ["插话", "落进它正在跑的这一轮"],
  urgent: ["打断", "先打断它这一轮再投"],
};

/** 各种交法的图标与动词; 图标的颜色是回执状态。 */
const VIA: Readonly<Record<Handoff["via"], [string, string]>> = {
  tell: ["↪", "移交"],
  dispatch: ["↪", "派活"],
  clone: ["⑂", "clone"],
  spawn: ["✦", "spawn"],
};

const hoTag = (cls: string, text: string, tip: string): string =>
  `<span class="ho-tag ${cls}" title="${escHtml(tip)}">${escHtml(text)}</span>`;

const CHEVRON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>`;

/** 交过去那段原文的首行 (行内跟着, 超长省略号)。 */
const firstLine = (text: string): string => text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/** 提示行: 整行是一个入口 (`attrs`), 原文只由行尾的 chevron 开合; 没有原文就只是一行。
 *  私聊的原文默认收起, 行内跟着首行。公开移交 (`say` = 气泡的 data-key) 那句人在群里看得见: 默认展开,
 *  行下是一颗与普通消息同一份渲染的气泡; chevron 照样能把它收成首行。`first` = 行内跟着的那句 (默认原文首行)。 */
const hoBox = (cls: string, attrs: string, line: string, text: string, say?: string, first = firstLine(text), lead = ""): string =>
  text
    ? `<details class="handoff${cls}${say ? " pub" : ""}"${say ? " open" : ""}><summary class="ho-line"${attrs}>${line}<span class="ho-first">${escHtml(first)}</span>` +
      `<span class="ho-chev" title="${say ? "收起 / 展开原文" : "展开原文"}">${CHEVRON}</span></summary>` +
      `${say ? renderSay({ t: "text", body: text, ts: 0 }, say, undefined, lead) : `<div class="ho-text">${mdBody(text, lead)}</div>`}</details>`
    : `<div class="handoff${cls}"><div class="ho-line"${attrs}>${line}${first ? `<span class="ho-first">${escHtml(first)}</span>` : ""}</div></div>`;

const hoArrow = (st: HandoffStatus, glyph = "↪"): string => `<span class="ho-arrow st-${st.key}" title="${escHtml(st.tip)}">${glyph}</span>`;

const plainWho = (name: string): string => `<span class="ho-nm">.${escHtml(name)}</span>`;

/** 回包没回来 / 调用失败 / 不知结局: 三种非 ok 的结局共用一种写法。ok 返回 undefined, 由各自去画。 */
const hoTrouble = (h: { state?: Handoff["state"]; reason?: string }, glyph: string, what: string, attrs: string, text: string): string | undefined =>
  h.state === "failed" ? hoBox(" fail", attrs, `${hoArrow({ key: "fail", tip: "没调成" }, glyph)}${what} 没成<span class="ho-why">${escHtml(h.reason ?? "")}</span>`, text, undefined, "")
    : h.state === "lost" ? hoBox("", attrs, `${hoArrow({ key: "need", tip: "没等到回包" }, glyph)}${what}<span class="ho-why" title="${escHtml(h.reason ?? "")}">成没成不确定</span>`, text)
      : undefined;

const renderHandoff = (h: Handoff, key: string, deco?: HandoffDeco): string => {
  const [glyph, verb] = VIA[h.via];
  const who = deco ? deco.who(h.name) : plainWho(h.name);
  const attrs = deco ? deco.attrs(h) : "";
  if (h.state === "failed")
    return hoBox(" fail", attrs, `${hoArrow({ key: "fail", tip: "没交出去" }, glyph)}没交出去 ${who}<span class="ho-why">${escHtml(h.reason ?? "")}</span>`, h.text);
  const [pt, tip] = PRIORITY_TAG[h.priority];
  // 进没进群以落地那一轮为准 (见 HandoffDeco.pub): 私下的那句原文默认收起、只跟一行摘要,
  // 进群的才当成一条气泡摊开。只标进群这一种 —— dm / adhoc 是派活的常态, 落在哪个 room 由账本气泡的头写着。
  const pub = deco?.pub(h) ?? h.public;
  const tags = [
    h.decision ? hoTag("pri", h.decision.kind === "existing" ? "选中" : "新生", h.decision.why) : "",
    h.handed ? hoTag("xfer", "整件交出", "尾调用: 这一笔交给它, 结论直接回你的上游, 不回你") : "",
    pub ? hoTag("pub", "进群", "落在绑定的群 / 单聊里 (IM 传输): 人看得见, 交代也进群") : "",
    h.busy === true ? hoTag("pri", pt, `${tip} —— 投的时候它正忙`) : "",
    h.kind === "ask" ? hoTag("kind", "只问", "只问一句") : h.kind === "fyi" ? hoTag("kind", "知会", "只是知会, 不要回话") : "",
  ].join("");
  const turn = h.turn ? `<span class="ho-turn">${escHtml(h.turn)}</span>` : "";
  const st: HandoffStatus = h.state === undefined ? { key: "run", tip: "投递中…" }
    : h.state === "lost" ? { key: "need", tip: "没等到回包, 交没交出去不确定" }
    : deco ? deco.status(h) : { key: "plain", tip: h.re ? "续问" : "已移交" };
  const lost = h.state === "lost" ? `<span class="ho-why" title="${escHtml(h.reason ?? "")}">交没交出去不确定</span>` : "";
  const acct = deco ? deco.acct(h) : "";
  // 移交体「发给谁」就是被移交的那个 wizard; 点它与移交行同一套跳转 (同一份 attrs)。
  const to = attrs ? `<span class="to-in" role="button" tabindex="0"${attrs}>${who}</span>` : "";
  return hoBox("", attrs, `${hoArrow(st, glyph)}${verb} ${who}${turn}${tags}${lost}${acct ? `<span class="ho-acct">${acct}</span>` : ""}`,
    // 公开的那句话在下面有自己的气泡, 这里只留摘要行; 私聊的才收起原文备查。
    pub ? "" : h.text, undefined, undefined, to);
};

/** 发进聊天的那一行: 「图标 动词 → 群名」+ 发了什么 (首行跟在行内, 全文收在 chevron 下)。
 *  群名由 deco 翻 (回包给的可能是 base); 交付细节 (覆盖占位 / 新消息) 是内部口径, 只进悬停说明。 */
const POST_VIA: Readonly<Record<Extract<Hint, { k: "post" }>["via"], [string, string]>> = {
  reply: ["↩", "回复"],
  say: ["💬", "发言"],
  notify: ["📣", "通知"],
  file: ["📎", "发文件"],
};
const DELIVERED_TIP: Readonly<Record<string, string>> = {
  placeholder: "已发进群 (替换了群里那条「处理中」的气泡)",
  message: "已发进群 (作为一条新消息)",
  channel: "评论在频道里那条消息下",
  passed: "判定无需答复, 群里没有发言",
};
const chatLabel = (c: string): string => (/^(?:chat|user):/.test(stripNs(c)) ? "未命名群" : c);
const renderPost = (h: Extract<Hint, { k: "post" }>, deco?: HandoffDeco): string => {
  const [glyph, verb0] = POST_VIA[h.via];
  const passed = h.via === "reply" && (h.delivered === "passed" || (!h.text && h.state !== "failed"));
  const verb = passed ? "不答" : verb0;
  const names = (h.chats.length ? h.chats : [""]).map((c) => (deco?.chat ? deco.chat(c) : chatLabel(c))).filter(Boolean);
  const to = names.length ? " → " + names.map((n) => `<span class="ho-nm">${escHtml(n)}</span>`).join("、") : "";
  const file = h.file ? `<span class="ho-turn">${escHtml(h.file)}</span>` : "";
  const tags = (passed ? hoTag("kind", "未发言", DELIVERED_TIP.passed!) : "") + (h.delivered === "channel" ? hoTag("pub", "频道评论", DELIVERED_TIP.channel!) : "") +
    (h.held?.length ? hoTag("pri", "待送达", h.held.join("、") + " 那头久未开口, 消息压着等对方下次说话时送达") : "");
  const tip = [h.delivered ? DELIVERED_TIP[h.delivered] : "", h.re ? "答的是消息 " + h.re : ""].filter(Boolean).join(" · ");
  const attrs = tip ? ` title="${escHtml(tip)}"` : "";
  const trouble = hoTrouble(h, glyph, verb0 + (names.length ? " → " + names.join("、") : ""), "", h.text);
  if (trouble !== undefined) return trouble;
  // 调成了的回复 / 发言: 「谁 → 群 → 谁」与正文都在下面那颗气泡的头上, 过程里不再重复一行 —— 只有
  // 状态不明 (调用中) / 不答 / 带额外交付说明 (待送达 · 频道评论) 的仍留摘要, 免得这些信息无处可看。
  if ((h.via === "reply" || h.via === "say") && h.state === "ok" && !passed && !tags) return "";
  return hoBox(" post", attrs, `${hoArrow(stOf(h.state), glyph)}${verb}${to}${file}${tags}`,
    h.via === "reply" || h.via === "say" ? "" : h.text);
};

const PLAIN: HandoffStatus = { key: "plain", tip: "" };
const RUN: HandoffStatus = { key: "run", tip: "调用中…" };
const stOf = (state: Handoff["state"]): HandoffStatus => (state === undefined ? RUN : PLAIN);
const renderHint = (h: Hint, key: string, deco?: HandoffDeco): string => {
  if (h.k === "handoff") return renderHandoff(h, key, deco);
  const who = (name: string) => (deco ? deco.who(name) : plainWho(name));
  const roleAt = (name: string) => (deco ? deco.role(name) : "");
  switch (h.k) {
    case "born": {
      const [glyph, verb] = VIA[h.via];
      const attrs = roleAt(h.name);
      return hoTrouble(h, glyph, verb, attrs, h.text) ??
        hoBox("", attrs, `${hoArrow(stOf(h.state), glyph)}${verb} ${who(h.name)}`, h.text);
    }
    case "stop": {
      const [glyph, what] = h.end ? ["⏹", "收掉"] : ["⏸", "打断"];
      const attrs = roleAt(h.name);
      const tags = (h.turn ? `<span class="ho-turn">${escHtml(h.turn)}</span>` : "") + (h.forgotten ? hoTag("kind", "抹掉记录", "身份记录一并删了, 名字腾出来") : "");
      return hoTrouble(h, glyph, `${what} .${h.name}`, attrs, "") ??
        hoBox("", attrs, `${hoArrow(stOf(h.state), glyph)}${what} ${who(h.name)}${tags}`, "");
    }
    case "post": return renderPost(h, deco);
    case "task": {
      const attrs = deco ? deco.plan() : "";
      const id = h.id ? `<span class="ho-turn">${escHtml(h.id)}</span>` : "";
      const when = h.when ? hoTag("kind", h.when, h.next ? `下一次 ${h.next}` : "定时") : "";
      return hoTrouble(h, "⏰", "定时", attrs, h.text) ??
        hoBox("", attrs, `${hoArrow(stOf(h.state), "⏰")}定时${id}${when}`, h.text, undefined, h.note || firstLine(h.text));
    }
  }
};

/** `lazyTurn`: 正文不随气泡下发, 只留一个指回 (turn, toolUseId) 的空壳, 客户端展开时再取。
 *  摘要行与 ⎿ 预览照常渲染 —— 折叠态看到的东西一样不少。 */
const renderToolBubble = (
  use: ToolUse,
  result: ToolResult | undefined,
  key: string,
  done: boolean,
  lazyTurn?: string,
  deco?: HandoffDeco,
): string => {
  const rawResult = result?.body ?? "";
  const hints = hintsOf(use, result);
  // 头部一行: ⏺ 工具名(参数) — 参数取命令/路径等主字段, 与 Claude CLI 同款。
  // 外壳 (REPL / DeferExecuteTool) 里认出了 corps 调用: 摆这次调用的说明 + 里面调了哪些工具, 不摆源码 ——
  // 这些调用各自的提示行已经把「交给谁 / 发到哪、说了什么」讲清楚了。
  const inner = hints.length ? wrappedCalls(use) : [];
  const arg = inner.length
    ? clipLine([str(objOf(use.toolInput).description) ?? "", [...new Set(inner)].join(", ")].filter(Boolean).join(" · "), 108)
    : oneLineCompact(use.toolInput, 72);
  const dur = result ? `<span class="tool-dur">${escHtml(fmtDuration(result.ts - use.ts))}</span>` : "";
  // 提示行都调成了: 它们就是结果的摘要, 不再摆一行转义过几层的回包 JSON (原文仍在展开后的 output 里)。
  const preview = hints.length && hints.every((h) => h.state === "ok")
    ? ""
    : toolResultPreview(use, extractDiffBlocks(use.toolName, use.toolInput), rawResult, Boolean(result), done);
  const body = lazyTurn === undefined
    ? `<div class="tool-body">${toolBody(use, result)}</div>`
    : `<div class="tool-body" data-lazy-turn="${escHtml(lazyTurn)}" data-lazy-use="${escHtml(use.toolUseId)}"></div>`;
  // 整个工具调用折叠进 <details> (默认收起); ⎿ 预览行是它的兄弟, 展开时 CSS 隐藏。
  // data-use: 关系图的 clone 徽标按它落到 origin 调 clone_wizard 的那一处。
  return `<section class="bubble tool" data-key="${key}" data-use="${escHtml(use.toolUseId)}">
    <details class="tool-call">
      <summary class="tool-summary"><span class="tool-dot">⏺</span><span class="tool-name">${escHtml(use.toolName)}</span>${arg ? `<span class="tool-arg">(${escHtml(arg)})</span>` : ""}${dur}${clock(use.ts)}</summary>
      ${body}
    </details>
    ${preview ? `<div class="tool-result-line">${preview}</div>` : ""}${hints.map((hint, i) => renderHint(hint, i ? `${key}:hint${i}` : key, deco)).join("")}
  </section>`;
};

// 取工具调用 / 结果的唯一入口, 出门前统一脱敏: html (renderToolBody) 与纯数据 (toolBodyData) 两路都从这里取,
// 不会有一路漏过 (/api/tool 的 input / result 原文里常带 env / token)。
const findUse = (r: TurnDetailRecord, id: string): ToolUse | undefined => {
  const it = r.items.find((x): x is ToolUse => x.t === "tool_use" && x.toolUseId === id);
  return it && { ...it, toolInput: redactView(it.toolInput) };
};
const findResult = (r: TurnDetailRecord, id: string): ToolResult | undefined => {
  const it = r.items.find((x): x is ToolResult => x.t === "tool_result" && x.toolUseId === id);
  return it && { ...it, body: redactText(it.body) };
};

/** 懒气泡的另一半: 一轮里某次工具调用的展开正文。不认识这次调用 → undefined。 */
export const renderToolBody = (r: TurnDetailRecord, toolUseId: string): string | undefined => {
  const use = findUse(r, toolUseId);
  return use && toolBody(use, findResult(r, toolUseId));
};

/** 同上, 但给 /api/tool 的纯数据结构 (前端渲染); 不认识这次调用 → undefined。 */
export const toolBodyData = (r: TurnDetailRecord, toolUseId: string): ToolBodyData | undefined => {
  const use = findUse(r, toolUseId);
  if (!use) return undefined;
  const result = findResult(r, toolUseId);
  const diffs = extractDiffBlocks(use.toolName, use.toolInput).map(diffDataOf);
  const rawResult = result?.body ?? "";
  const isRead = use.toolName === "Read";
  const resultDiffs = rawResult && !isRead ? unifiedDiffData(rawResult) : [];
  const brief = briefOfTool(use.toolName, use.toolInput, result?.body);
  return {
    toolName: use.toolName,
    input: use.toolInput,
    ...(result ? { result: result.body } : {}),
    ...(diffs.length ? { diffs } : {}),
    ...(resultDiffs.length ? { resultDiffs } : {}),
    ...(brief ? { brief } : {}),
  };
};

const oneLineCompact = (input: unknown, max = 100): string => {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    // REPL 一次调用的入参只有 description / code: 摘要行只摆那句人话 (这次调用在干嘛),
    // 大段 code 收进展开后的正文 —— 没有 description 才拿 code 顶一行。
    if (typeof o.code === "string" && o.code.trim() !== "") {
      const desc = typeof o.description === "string" ? o.description.trim() : "";
      return clipLine(desc || o.code, max);
    }
    const pick = o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.url ?? o.query ?? o.prompt;
    if (typeof pick === "string") return clipLine(pick, max);
  }
  try { return truncate(JSON.stringify(input) ?? "", max); } catch { return ""; }
};


const extractFilePath = (input: unknown): string => {
  if (!input || typeof input !== "object") return "";
  const v = (input as Record<string, unknown>).file_path;
  return typeof v === "string" ? v : "";
};

// 原文放进 <script type="application/json" class="md-src"> (JSON 字符串), 读侧 JSON.parse 还原。
// 不能用 escHtml: <script> 内容是原始文本、浏览器不做实体解码, 读回的 textContent 会带着字面
// `&gt;` `&#39;`, markdown-it 再转义一遍 = 双重转义 (M-09)。JSON 自己处理引号 / 换行 / 反斜杠,
// 只需把 `<` 写成 \u003c, 正文里的 `</script` / `<!--` 就不会提前收口或进入 script 双转义态。
// `lead` 预先挂在空 .md-body 里, 客户端填进 markdown 后把它塞进第一段 (「发给谁」.to-in)。
export const mdSrc = (body: string): string =>
  `<script type="application/json" class="md-src">${JSON.stringify(body).replace(/</g, "\\u003c")}</script>`;

const mdBody = (body: string, lead = ""): string => `<div class="md-body">${lead}</div>${mdSrc(body)}`;

type TextItem = Extract<TurnItem, { t: "text" }>;

/** 终句: 一颗实线气泡。没有标题行 —— 谁说的由消息行的 .mwho 交代。`cap` = 气泡头上
 *  那一行的账 (undefined = 不要这一行: 气泡紧跟在 .mwho 下面, 那里已经写过了)。 */
const renderSay = (item: TextItem, key: string, cap?: string, lead = ""): string => {
  const ts = fmtTs(item.ts);
  const head = cap === undefined
    ? ""
    : `<div class="say-cap"><time class="mt" title="${ts}">${ts.slice(11, 16)}</time>${cap}</div>`;
  return `<div class="say" data-key="${key}">${head}<div class="bubble">${mdBody(item.body, lead)}</div></div>`;
};

/** 途中的话: 和它带出来的工具调用同属一次应答, 留在过程框里。 */
const renderNote = (item: TextItem, key: string): string =>
  item.aside
    ? `<div class="bubble note aside" data-key="${key}" title="CLI 终句 · 未进群">${mdBody(item.body)}</div>`
    : `<div class="bubble note" data-key="${key}">${mdBody(item.body)}</div>`;

// 本轮的账 (结构化): 模型 / 上下文 / 耗时。前端自己拼 chips HTML (rolepage 不再下发服务端 HTML);
// 服务端渲染 (独立 turn 卡) 用同一份数据经 usageChipsHtml 画。
export interface TurnUsage {
  /** 原始 model id (title 用)。 */
  model?: string;
  /** 展示名 (modelLabel)。 */
  modelLabel?: string;
  /** 与 model 不同的后续行数, 渲染 "+N"。 */
  modelAlt?: number;
  /** 非 standard 的 serviceTier 才给。 */
  tier?: string;
  /** 上下文峰值 (token 数)。 */
  ctx?: number;
  done: boolean;
  /** 开始时刻 (进行中按它走表)。 */
  since: number;
  /** 收口后的耗时 ms (done 时给; 进行中不给, 保证 sig 稳定)。 */
  ms?: number;
}

export const turnUsage = (r: TurnDetailRecord, now = Date.now()): TurnUsage => {
  const done = turnDone(r, now);
  const u = r.usage;
  const ctxPeak = u ? (u.ctxPeak ?? u.input + u.cacheRead + u.cacheWrite) : 0;
  return {
    ...(r.model ? { model: r.model, modelLabel: modelLabel(r.model), ...(r.modelAlt ? { modelAlt: r.modelAlt } : {}) } : {}),
    ...(u?.serviceTier && u.serviceTier !== "standard" ? { tier: u.serviceTier } : {}),
    ...(ctxPeak ? { ctx: ctxPeak } : {}),
    done,
    since: r.createdAt,
    // 耗时只在收口后写死 —— 进行中的 turn 每次渲染都会得到不同的 ageMs, 会把 sig 打乱,
    // 让 SSE 的"内容没变就不重发"彻底失效。进行中只给开始时刻 (不变), rolepage 按它走表。
    ...(done ? { ms: (done ? r.updatedAt : now) - r.createdAt } : {}),
  };
};

/** 服务端渲染用的 chips HTML —— 与前端 metaHTML 同一份结构 (类名 / title 一字不差)。 */
export const usageChipsHtml = (u: TurnUsage): string => {
  return [
    u.model ? `<span class="chip model" title="${escHtml(u.model)}">${escHtml(u.modelLabel ?? u.model)}${u.modelAlt ? `<span class="alt"> +${u.modelAlt}</span>` : ""}</span>` : "",
    u.tier ? `<span class="chip tier">${escHtml(u.tier)}</span>` : "",
    u.ctx ? `<span class="tg-tok" title="上下文峰值">ctx ${fmtTok(u.ctx)}</span>` : "",
    // 单独一个 .tg-dur: rolepage 两人对话里藏模型 / ctx (.mrow.two), 时刻与耗时都留着。
    u.done
      ? `<span class="tg-dur">${escHtml(fmtDuration(u.ms ?? 0))}</span>`
      : `<span class="tg-dur live" data-since="${u.since}"></span>`,
  ].filter(Boolean).join("");
};

const renderApprovalItem = (item: Extract<TurnItem, { t: "approval" }>, key: string): string => {
  const b = decisionBadge(item.decision);
  return `<section class="bubble approval" data-key="${key}">
    <div class="bubble-head">🔐 <span class="role">${escHtml(item.toolName)}</span>
      <span class="badge ${b.cls}">${b.label}</span>
      ${clock(item.ts)}</div>
  </section>`;
};

const pairItems = (items: readonly TurnItem[]): Array<{ kind: "solo"; item: TurnItem } | { kind: "pair"; use: Extract<TurnItem, { t: "tool_use" }>; result?: Extract<TurnItem, { t: "tool_result" }> }> => {
  const results = new Map<string, Extract<TurnItem, { t: "tool_result" }>>();
  for (const it of items) if (it.t === "tool_result") results.set(it.toolUseId, it);
  const paired: ReturnType<typeof pairItems> = [];
  const consumed = new Set<string>();
  for (const it of items) {
    if (it.t === "tool_use") {
      const r = results.get(it.toolUseId);
      if (r) consumed.add(it.toolUseId);
      paired.push({ kind: "pair", use: it, result: r });
    } else if (it.t === "tool_result") {
      if (consumed.has(it.toolUseId)) continue; // 已附在 tool_use bubble 里
      paired.push({ kind: "solo", item: it });
    } else {
      paired.push({ kind: "solo", item: it });
    }
  }
  return paired;
};

// djb2 → base36. reconcile 用它做「气泡内容变没变」的判据 —— 不用 outerHTML, 因为客户端
// 会往 text 气泡的 .md-body 里填渲染结果, 污染 outerHTML; data-sig 是服务端算的纯内容指纹。
const hashStr = (s: string): string => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
};

// 在气泡根 tag 的 data-key 后补一个 data-sig=内容指纹 (指纹基于未含 sig 的原 html)。
const tagSig = (html: string): string =>
  html ? html.replace(/(data-key="[^"]*")/, `$1 data-sig="${hashStr(html)}"`) : "";

// 一个 turn 的切片: 渲染好的气泡、完成态与耗时。
// keyPrefix 让线程页里多个 turn 的 data-key 不互撞。`lazy`: 工具正文留空壳 (见 renderToolBubble)。
/** 气泡序列里的一段。`step` = 过程 (途中的话 / 工具 / 审批 / 子 agent) 而不是终句 ——
 *  连着的几段收进同一个虚线框; `call` = 这一段是一次工具调用, 给框头计数; `at` = 它自己的时刻
 *  (rolepage 的时间轴按它把过程段与消息行排进同一条流); `child` = 内联的子 agent 卡片;
 *  `text` = 一段文字 (不是工具 / 审批), rolepage 据此把末尾的 final text 并回前一个工具块。 */
interface Part { key: string; html: string; step: boolean; call?: boolean; at: number; child?: boolean; text?: boolean; ev?: ToolEvent }

/** `capped`: 隔着过程框的终句气泡头上带一行时刻 + 本轮的账 (rolepage 的消息要,
 *  自带 .tg-head 的独立片段不要)。 */
const turnParts = (r: TurnDetailRecord, keyPrefix = "", now = Date.now(), lazy = false, capped = false, deco?: HandoffDeco): {
  parts: Part[];
  /** parts[i] 对应的时刻 —— 子 agent 卡片按它插回父轮时间轴。 */
  stamps: number[];
  done: boolean;
  chips: string;
} => {
  const items = [...r.items].sort((a, b) => a.ts - b.ts);
  // 同一句话的草稿与终稿两条 (tail 先按软收口记下, 收口时 recoverEventFinal 再记 final
  //  —— 2026-10-13 前的记录都这样双写): 相邻同文的只留后面那条。终稿没到时草稿照画,
  //  终稿一到同索引顶替 (data-key 按位置, reconcile 复用节点)。
  const deduped = items.filter((it, i) => {
    const nx = items[i + 1];
    return !(it.t === "text" && nx?.t === "text" && nx.body === it.body);
  });
  const paired = pairItems(deduped);
  // data-key = 稳定项键 (items 只追加、按 ts 单调, 位置永不前移 → 索引稳定唯一)。
  // 客户端 reconcile 按此键复用未变气泡的 DOM 节点, 从而保住用户手动展开/折叠的 <details>。
  // 结束判定统一收在 chat-view.turnDone (closed / final text / 静默超时), 详情页
  // 与聊天视图必须给出同一个答案 —— 否则一个显示「进行中」另一个显示「已完成」。
  const done = turnDone(r, now);
  const chips = usageChipsHtml(turnUsage(r, now));
  // 终句 = 不带工具调用的那次应答 (end_turn → final)。说不清 final 的后端 (软收口)
  // 退一步: 一轮结束后, 最后一个动作之后的话就是终句。
  const lastAct = paired.reduce((n, p, i) => (p.kind === "solo" && p.item.t === "text" ? n : i), -1);
  const isSay = (p: (typeof paired)[number], i: number): boolean =>
    p.kind === "solo" && p.item.t === "text" && !p.item.aside && (p.item.final === true || p.item.posted === true || (done && i > lastAct));
  const body = (p: (typeof paired)[number], key: string, i: number): string => {
    if (p.kind === "pair") return renderToolBubble(p.use, p.result, key, done, lazy ? r.id : undefined, deco);
    const it = p.item;
    if (it.t === "text") return isSay(p, i) ? renderSay(it, key, capped && i > 0 ? chips : undefined) : renderNote(it, key);
    if (it.t === "approval") return renderApprovalItem(it, key);
    if (it.t === "tool_result") {
      return `<section class="bubble tool" data-key="${key}">
        <div class="bubble-head">↩ <span class="role">tool_result</span>
          <span class="compact">${escHtml(it.toolUseId)}</span>
          <span class="ts">${fmtTs(it.ts)}</span></div>
        <details open><summary>result</summary><pre><code>${prettyJsonHtml(it.body) || escHtml(it.body)}</code></pre></details>
      </section>`;
    }
    return "";
  };
  const stamps = paired.map((p) => (p.kind === "pair" ? p.use.ts : p.item.ts));
  const parts = paired.map((p, i): Part => {
    const key = `${keyPrefix}b${i}`;
    return {
      key, html: tagSig(body(p, key, i)),
      step: !isSay(p, i),
      call: p.kind === "pair",
      ...(p.kind === "pair" ? { ev: { name: p.use.toolName, input: p.use.toolInput, ts: p.use.ts, ...(p.result ? { result: p.result.body } : {}) } } : {}),
      at: stamps[i]!,
      text: p.kind === "solo" && p.item.t === "text",
    };
  });
  return { parts, stamps, done, chips };
};

const CUT_TEXT: Record<CtxCut, string> = {
  clear: "上下文已清空 · /clear",
  new: "新会话 · /new",
  switch: "会话已轮换",
};

// 断点条挂在 turn 卡片顶部而不是两卡之间 —— 片段必须始终只有一个根节点, chat.js 的
// upsertTurn/reconcile 是按 data-key 认领整个 turn-group 的, 多根会让它取错节点。
const renderCut = (r: TurnDetailRecord): string =>
  r.cut
    ? `<div class="tg-cut ${r.cut}"><span class="l">${escHtml(CUT_TEXT[r.cut])}</span>${
        r.sessionId ? `<span class="s">${escHtml(r.sessionId.slice(0, 8))}</span>` : ""
      }</div>`
    : "";

// subagent 归属条: 这一轮是 Task/Agent 工具派出的子 agent 跑的。与断点/归因条同一
// 视觉语法, 用绿色 —— 三种横条各讲一件事 (上下文断点/谁派的/谁执行的), 必须一眼分得开。
const renderAgent = (r: TurnDetailRecord): string => {
  const g = r.agent;
  if (!g) return "";
  const type = g.type ? ` · ${escHtml(g.type)}` : "";
  const desc = g.description ? `<span class="s">${escHtml(g.description.slice(0, 80))}</span>` : "";
  return `<div class="tg-agent"><span class="l">🤖 subagent${type}</span>${desc}</div>`;
};

// 一句话尾巴上的 `<system-reminder>`: 默认收成一个按种类命名的标签 (`<envelope · .x>` / `<roster>` …,
// 见 reminderLabel), 点一下展开原文。下发的是结构化列表 (label / machine / raw), 前端自己画;
// 服务端渲染 (独立 turn 卡等) 用 renderReminders 出同一份 HTML。
export interface ReminderWire {
  label: string;
  machine?: boolean;
  /** 原文 (已 trim)。 */
  raw: string;
}

const reminderWire = (r: Reminder): ReminderWire => {
  const { label, machine } = reminderLabel(r);
  return { label, ...(machine ? { machine: true } : {}), raw: r.raw.trim() };
};

export const renderReminder = (r: ReminderWire): string =>
  `<div class="rem${r.machine ? " rem-m" : ""}" title="点击展开 / 收起"><span class="rem-tag">&lt;${escHtml(r.label)}&gt;</span>` +
  `<pre class="rem-raw">${escHtml(r.raw)}</pre></div>`;

export const renderReminders = (list: readonly ReminderWire[]): string =>
  list.length ? `<div class="rems">${list.map(renderReminder).join("")}</div>` : "";

/** 把一句输入拆成正文与它挂着的 reminder 块 (结构化的, 没有就是空数组)。 */
export const splitReminders = (text: string): { body: string; rems: ReminderWire[] } => {
  const rs = parseReminders(text);
  return rs.length
    ? { body: stripReminders(text), rems: rs.map(reminderWire) }
    : { body: text, rems: [] };
};

// ── Chat 线程视图用的单 turn 片段 ──────────────────────────────────────
// 线程里一个 turn 只留一条分隔头 (时间 / model / 状态 / 本轮 token), 总账走页脚 status bar。
// 返回 html + sig, 让客户端按 sig 判断"这条 turn 变没变", 不用 diff 整段 DOM。
//
// 数据分两级下发: 片段里的工具调用只有摘要行 + ⎿ 预览, 展开正文由客户端在展开那一刻
// 向 /api/tool 取。窗口一次要上屏几十轮, 而正文占了片段体积的绝大部分却默认收着 ——
// 先给骨架, 上屏就不必等它们渲染和传输。
export interface TurnFragment {
  id: string;
  html: string;
  /** 本轮的账: 进行中的呼吸点 + 模型 / token / 耗时。独立片段把它画在自己头上,
   *  rolepage 的消息把它交给消息行 (见 renderTurnGroup 的 `standalone`)。 */
  meta: string;
  sig: string;
  createdAt: number;
  updatedAt: number;
  done: boolean;
  /** 见 chat-view.staleAt: 无新写入时本轮到点自动算结束。0 = 已结束。
   *  SSE 只在有写入时推送, 靠它客户端才能自行把「正在思考」熄掉。 */
  staleAt: number;
}

// 子 agent 卡片按 createdAt 插回父轮的气泡序列: 派发那一刻之后、下一条父轮动作
// 之前。子卡片挂在时间轴中间而不是整轮末尾 —— 否则父 agent 在 Task 返回后继续
// 调的工具会排在子卡片上面, 整段读起来就是倒序 (最新的反而不在最下面)。
const spliceChildren = (
  parts: readonly Part[],
  stamps: readonly number[],
  children: readonly TurnFragment[],
): Part[] => {
  const between = (lo: number, hi: number): Part[] =>
    children.filter((c) => c.createdAt >= lo && c.createdAt < hi)
      .map((c) => ({ key: `t:${escHtml(c.id)}`, html: c.html, step: true, at: c.createdAt, child: true }));
  return parts.reduce<Part[]>(
    (acc, p, i) => [...acc, p, ...between(stamps[i] ?? 0, stamps[i + 1] ?? Infinity)],
    // stamps 之前就开跑的子 agent (父轮第一条 item 尚未落盘) 排在最前。
    between(-Infinity, stamps[0] ?? Infinity),
  );
};

// 过程框。键取首段的键 —— items 只追加, 一段过程的开头不会变, 往里添调用时框还是
// 同一个节点 (客户端的收起态挂在它身上)。头 + .bubbles 的骨架与 turn-group 同构,
// reconcile 才能只换头、逐条对内层, 而不是整框重建。
//
// `settled`: 这段过程下面已经有东西了 (终句), 或这一轮已经结束 —— 只有最末尾、还在
// 进行中的那一段默认展开, 其余一律收起。`data-fold` 是给
// 客户端的一次性信号: 已在屏上的框在它出现的那一刻收起一次, 之后用户再点开就不再管。
const renderSteps = (run: readonly Part[], key: string, settled: boolean): string => {
  const calls = run.filter((p) => p.call).length;
  // 收起态就读得出做了什么: 「8 次工具调用 · 改 a.md b.md · commit 928a114 · 45s」(摘要见 turn-digest; 认不出的后端只剩调用数 + 耗时)。
  const head = calls ? digestLine(digestEvents(run.flatMap((p) => (p.ev ? [p.ev] : [])))) : "";
  return tagSig(`<div class="steps${settled ? " folded" : ""}" data-key="${key}:g"${settled ? " data-fold" : ""}><button type="button" class="steps-head">` +
    `${head ? escHtml(head) : "过程"}</button>` +
    `<div class="bubbles">${run.map((p) => p.html).join("")}</div></div>`);
};

/** 连着的过程段合成一个框, 终句一段一颗气泡。 */
const foldSteps = (parts: readonly Part[], done: boolean): string[] =>
  parts.reduce<Part[][]>((runs, p) => {
    const last = runs[runs.length - 1];
    return last?.[0]?.step && p.step ? [...runs.slice(0, -1), [...last, p]] : [...runs, [p]];
  }, []).flatMap((run, i, runs) => {
    const [head] = run;
    // 过程段之间必隔着终句, 所以「后面还有一段」= 后面跟了终句。
    return head ? [head.step ? renderSteps(run, head.key, done || i < runs.length - 1) : head.html] : [];
  });

/** 一轮按时间摊开的片段: step = 过程 (工具调用 / 审批 / 告示), say = 终句气泡, child = 子 agent 卡片。
 *  这里只给段与时刻, 不决定它们合成几个框 —— rolepage 的时间轴还要按「中间有没有消息插入」
 *  重新分组 (见 renderStepRun): 后到的消息不该被压在还在长的过程块下面。 */
export type TurnAtom =
  | { kind: "step"; key: string; at: number; html: string; call: boolean; text?: boolean; ev?: ToolEvent }
  | { kind: "say" | "child"; key: string; at: number; html: string };

export const turnAtoms = (r: TurnDetailRecord, now = Date.now(), children: readonly TurnFragment[] = [], deco?: HandoffDeco): TurnAtom[] => {
  const { parts, stamps } = turnParts(r, `${r.id}:`, now, true, true, deco);
  return spliceChildren(parts, stamps, children).map((p): TurnAtom =>
    !p.step ? { kind: "say", key: p.key, at: p.at, html: p.html }
      : p.child ? { kind: "child", key: p.key, at: p.at, html: p.html }
        : { kind: "step", key: p.key, at: p.at, html: p.html, call: !!p.call, ...(p.text ? { text: true } : {}), ...(p.ev ? { ev: p.ev } : {}) });
};

/** 把连续的一段过程段合成一个紧凑框 (键取首段, 往里添调用时还是同一个节点)。 */
export const renderStepRun = (atoms: readonly Extract<TurnAtom, { kind: "step" }>[], settled: boolean): string =>
  renderSteps(atoms.map((a): Part => ({ key: a.key, html: a.html, step: true, call: a.call, at: a.at, ...(a.ev ? { ev: a.ev } : {}) })), atoms[0]!.key, settled);

/** `standalone=false`: 这一轮是 rolepage 的一条消息, 不是自成一体的一段 —— 问的那句
 *  由发话方那条气泡承载, 本轮的账 (`meta`) 由消息行的 .mwho 承载, 片段里都不再带。 */
export const renderTurnGroup = (
  r: TurnDetailRecord,
  now = Date.now(),
  children: readonly TurnFragment[] = [],
  standalone = true,
  deco?: HandoffDeco,
): TurnFragment => {
  const { parts, stamps, done, chips } = turnParts(r, `${r.id}:`, now, true, !standalone, deco);
  const q = splitReminders(r.userQuery ?? "");
  const queryBubble = r.userQuery && standalone
    ? `<section class="bubble user" data-key="${r.id}:user">
        <div class="bubble-head">💬 <span class="role">User</span></div>
        <div class="q-body">${escHtml(q.body)}</div>${renderReminders(q.rems)}
      </section>`
    : "";
  const typing = done ? "" : `<div class="typing" data-key="${r.id}:typing">${escHtml(backendLabel(r.cli))} 正在思考</div>`;
  // 子卡片已是完整片段 (自带 data-key/data-sig), 不再过 tagSig。
  const inner = [tagSig(queryBubble), ...foldSteps(spliceChildren(parts, stamps, children), done), tagSig(typing)].join("");
  const meta = `<span class="tg-dot${done ? "" : " live"}"></span>${chips}`;
  const head = standalone ? `<div class="tg-head">${meta}</div>` : "";
  // staleAt 只走 JSON, 绝不进 HTML —— 它跟着 updatedAt 变, 一旦计入 sig, SSE 的
  // "内容没变就不重发" 会彻底失效 (一个 turn 的 HTML 可以是几十 KB)。
  const body = `<section class="turn-group${r.cut ? ` cut cut-${r.cut}` : ""}${r.agent ? " subagent" : ""}" data-key="t:${escHtml(r.id)}">${renderCut(r)}${renderAgent(r)}${head}<div class="bubbles">${inner}</div></section>`;
  return {
    id: r.id, html: tagSig(body), meta, sig: hashStr(body + meta),
    createdAt: r.createdAt, updatedAt: r.updatedAt,
    done, staleAt: done ? 0 : staleAt(r),
  };
};

export { escHtml, fmtTs, fmtDuration, fmtTok, hashStr, tagSig, TURN_CSS };

export const renderDetailPage = (rec: DetailRecord): string => {
  // 详情页 (/detail) 是出门口之一: 工具记录的入参 / 结果同样脱敏后才渲染 (审批记录的入参落库时已脱敏)。
  const r = redactRecord(rec);
  if (r.kind === "tool") return renderToolPage(r);
  // turn / 断点标记 / 聊天票据都没有自己的页面 —— 前两者只是 rolepage 线程里的
  // 一张卡片 / 一行, 票据只出现在 /role 的 `?id=` 上。
  if (r.kind === "turn" || r.kind === "mark" || r.kind === "post" || r.kind === "chat" || r.kind === "charter" || r.kind === "perceive") return renderNotFound(r.id);
  return renderApprovalPage(r);
};

export const renderNotFound = (id: string): string =>
  `<!doctype html><meta charset="utf-8"><body style="font:14px -apple-system,sans-serif;background:#f6f8fa;color:#1f2328;padding:60px 20px;text-align:center"><p style="color:#656d76">未找到 <code style="background:#fff;border:1px solid #d0d7de;border-radius:4px;padding:2px 6px;font-family:ui-monospace,monospace">${escHtml(id)}</code></p></body>`;
