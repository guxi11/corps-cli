// 转录: 按 cwd / sid 找 jsonl · 行模型 · renderLine · tail。mirror-bridge.ts 迁出的模块级代码, 逐字搬家 (docs/design/architecture-target.md §4 步 1)。
import { parseEnvelope } from "../../shared/reminder.js";
import { isCliRetryNotice, isCliStateReceipt } from "../../shared/cli-local-status.js";
import { codexSessions } from "../../shared/codex.js";
import { existsSync, readdirSync, readFileSync, statSync, watch, openSync, readSync, closeSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import type { Config } from "../../shared/config.js";
import { expandHome } from "../../shared/paths.js";
import { truncateWithCount } from "../../shared/std.js";
import { activeBackends, backendForPath, type CliBackend, projectDirsFor, type NormalizedTranscriptLine } from "../../shared/cli-backends.js";
import { knowsToolUse, recordTool, recordToolResult } from "../detail.js";
import type { TurnUsage } from "../detail.js";
import { MAX_BODY_LINKS } from "../../shared/session-label.js";
import { stripAnsi, unwrapPasted, lastModel } from "../peers.js";
import { anchorSkillOutput } from "./pane-io.js";

// Pull the bound session's actual project cwd from its transcript head. Each
// jsonl line carries a `cwd` field; the encoded directory name is lossy (both
// `/` and `.` collapse to `-`) so it can't be reversed — reading the file is
// the only faithful path. Used as the middle tier in attach()'s cwd resolution
// so sessions attached without an explicit cwd (switch / restore) reflect their real project in /pwd, /clear, /new,
// instead of falling back to the global cfg.wrc.cwd.
export const readCwdFromJsonl = (path: string): string => {
  try {
    if (!existsSync(path)) return "";
    const size = statSync(path).size;
    if (size === 0) return "";
    const fd = openSync(path, "r");
    const cap = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(cap);
    readSync(fd, buf, 0, cap, 0);
    closeSync(fd);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as { cwd?: unknown };
        if (typeof j.cwd === "string" && j.cwd.trim()) return j.cwd.trim();
      } catch { /* partial / non-JSON line — skip */ }
    }
  } catch { /* unreadable — fall through */ }
  return "";
};

interface ResolvedSession {
  sessionId: string;
  jsonlPath: string;
}

// Every *.jsonl under `cwd`'s project dir, ranked newest-mtime first. A cwd can
// hold transcripts from more than one CLI (same project opened in claude and in
// codebuddy), so the default is the union across all active backends — that is
// what lets a fresh session be discovered regardless of which binary wrote it.
//
// `only` narrows to a single backend. Every path that RE-BINDS an existing
// attachment must pass it: healing a claude chat onto the codebuddy transcript
// that merely happens to be newer in the same directory would hand the chat to
// a session it can neither resume (`claude --resume` wouldn't find the sid) nor
// parse (wrong jsonl dialect). Only genuine discovery searches the union.
const rankedJsonlsForCwd = (
  cwd: string,
  only?: CliBackend,
  exclude?: Set<string>,
): Array<{ sessionId: string; jsonlPath: string; mtime: number }> =>
  projectDirsFor(expandHome(cwd))
    .filter(({ backend }) => !only || backend.name === only.name)
    .flatMap(({ backend, dir }) => {
      if (backend.name === "codex") return codexSessions(dir, expandHome(cwd)).filter((x) => !exclude?.has(x.sessionId)).map((x) => ({ ...x, mtime: statSync(x.jsonlPath).mtimeMs }));
      let names: string[];
      try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { return []; }
      return names.flatMap((n) => {
        const sid = n.replace(/\.jsonl$/, "");
        if (exclude?.has(sid)) return []; // already bound to another chat/peer — never steal it
        const p = join(dir, n);
        try { return [{ sessionId: sid, jsonlPath: p, mtime: statSync(p).mtimeMs }]; }
        catch { return []; }
      });
    })
    .sort((a, b) => b.mtime - a.mtime);

// Newest-mtime *.jsonl in the project dir(s) for `cwd`. A `/clear` (or a native
// `/new`) rotation always leaves a fresh jsonl here, so this is how the mirror
// re-finds the live session after a rotation it didn't itself record — used by
// resolveSession's auto-pick and by restoreFromStore's heal path.
const latestJsonlForCwd = (cwd: string, only?: CliBackend, exclude?: Set<string>): ResolvedSession | undefined => {
  const top = rankedJsonlsForCwd(cwd, only, exclude)[0];
  return top ? { sessionId: top.sessionId, jsonlPath: top.jsonlPath } : undefined;
};

// Locate a transcript by sessionId across every sibling project dir of every
// active backend. Claude Code's EnterWorktree/ExitWorktree relocate the SAME-sid
// jsonl between <cwd> and <cwd>/.claude/worktrees/<name> — each cwd encodes to
// its own project dir, so the path moves but the sid doesn't. It's a rename
// (byte prefix preserved), so a tail can follow it with a continuous offset.
// Newest-mtime wins if a stale sibling lingers.
export const findJsonlBySid = (sid: string, only?: CliBackend): string | undefined => {
  const sidFile = `${sid}.jsonl`;
  return (only ? [only] : activeBackends())
    .flatMap((b) => {
      const root = expandHome(b.projectsDir);
      if (b.name === "codex") return codexSessions(root).filter((x) => x.sessionId === sid).map((x) => x.jsonlPath);
      try { return readdirSync(root).map((d) => join(root, d, sidFile)); } catch { return []; }
    })
    .flatMap((p) => { const st = statSync(p, { throwIfNoEntry: false }); return st ? [{ p, m: st.mtimeMs }] : []; })
    .sort((a, b) => b.m - a.m)[0]?.p;
};

// Backend-agnostic line adapter for the raw-jsonl predicates below. They were
// written against Claude's schema (type:"user", isMeta, string content) —
// codebuddy persists message/function_call records instead, so route every
// parsed line through the owning backend's adapter first (identity for claude).
export const normalizeForPath = (path: string, raw: unknown): TranscriptLine | null =>
  backendForPath(path).normalizeTranscriptLine(raw) as TranscriptLine | null;

// /model、/effort、/login 的本地回执是 CLI 自己的操作痕迹, 不是聊天内容 —— 不镜像、
// 不进详情页。原文按后端/版本变 (见 shared/cli-local-status.ts), 判据在那里一处维护。

// Local-command noise on user lines: Claude marks the caveat / command-stdout
// records isMeta; codebuddy persists them as PLAIN user messages (no isMeta
// field at all). Predicates looking for the first REAL user line must skip
// both forms explicitly.
export const isLocalCommandNoise = (content: unknown): boolean =>
  typeof content === "string" &&
  (content.includes('data-role="command-caveat"') || content.includes("<local-command-stdout>"));

// True if `path` holds at least one real (non-meta, non-sidechain) user line —
// i.e. it's a live session, not an empty just-touched jsonl. Bounded head read.
const jsonlHasUserLine = (path: string): boolean => {
  try {
    const size = statSync(path).size;
    const cap = Math.min(size, 256 * 1024);
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(cap);
    readSync(fd, buf, 0, cap, 0);
    closeSync(fd);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = normalizeForPath(path, JSON.parse(line));
        if (j?.type === "user" && !j.isMeta && !j.isSidechain) return true;
      } catch { /* partial line */ }
    }
  } catch { /* unreadable */ }
  return false;
};

// Search a jsonl's tail for a just-injected message fingerprint; return the
// byte offset of the START of the line containing it, or undefined. Used to
// rebind onto a same-dir fork that swallowed our inject (see armSilentForkRebind)
// — matching the exact text is what makes cross-session rebind safe when many
// sessions share one project dir. Bounded tail read (the inject is near EOF).
export const findInjectOffset = (path: string, fp: string): number | undefined => {
  try {
    const size = statSync(path).size;
    const readLen = Math.min(size, 256 * 1024);
    const start = size - readLen;
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(readLen);
    try { readSync(fd, buf, 0, readLen, start); } finally { closeSync(fd); }
    const chunk = buf.toString("utf8");
    const idx = chunk.lastIndexOf(fp);
    if (idx === -1) return undefined;
    const lineStart = chunk.lastIndexOf("\n", idx) + 1; // -1 → 0 (chunk head)
    return start + Buffer.byteLength(chunk.slice(0, lineStart), "utf8");
  } catch { return undefined; }
};

// Newest-mtime *.jsonl WITH user content in cwd's project dir(s), across all
// active backends. The content gate skips an empty just-touched file so we bind
// the real session. Reliable for worktree dirs (one session lives there);
// restore + the drift follower only consult it on cross-dir moves, where that
// assumption holds.
export const liveSessionForCwd = (cwd: string, only?: CliBackend, exclude?: Set<string>): ResolvedSession | undefined => {
  for (const c of rankedJsonlsForCwd(cwd, only, exclude)) {
    if (jsonlHasUserLine(c.jsonlPath)) return { sessionId: c.sessionId, jsonlPath: c.jsonlPath };
  }
  return undefined;
};

export const resolveSession = (cfg: Config, log: Logger): ResolvedSession | undefined => {
  const cwd = expandHome(cfg.wrc.cwd);
  const dirs = projectDirsFor(cwd).map(({ dir }) => dir).filter((d) => existsSync(d));
  if (dirs.length === 0) {
    log.error({ probed: projectDirsFor(cwd).map(({ dir }) => dir) }, "mirror: project dir not found (no CLI session ever ran in cwd?)");
    return undefined;
  }
  const pinned = cfg.wrc.mirror.sessionId.trim();
  if (pinned) {
    const p = dirs.map((d) => join(d, `${pinned}.jsonl`)).find((x) => existsSync(x));
    if (!p) {
      log.error({ pinned, dirs }, "mirror: pinned sessionId jsonl missing");
      return undefined;
    }
    return { sessionId: pinned, jsonlPath: p };
  }
  const top = latestJsonlForCwd(cwd);
  if (!top) {
    log.error({ dirs }, "mirror: no .jsonl in project dir");
    return undefined;
  }
  return top;
};

// ── Tail logic ────────────────────────────────────────────────────────
interface TailDeps {
  jsonlPath: string;
  log: Logger;
  /** 读到一条 `compact_boundary` (/compact 或自动压缩)。 */
  onCompact?: () => void;
  includeUser: boolean;
  includeTools: boolean;
  includeToolResults: boolean;
  toolResultMaxChars: number;
  toolUseInlineMaxChars: number;
  isOwnInject: (text: string) => boolean;
  /** True when this assistant text was already pushed early from a pane capture
   *  (pre-card preamble). CC flushes a tool-terminated turn to the jsonl only
   *  after the tool resolves, so the tail re-emits text we already mirrored;
   *  suppress that one echo. One-shot — a genuine later re-say still streams. */
  isOwnAssistantSend?: (text: string) => boolean;
  onItem: (item: RenderItem) => void;
  /** 每条 user / assistant 行 (已解析 + 后端归一化) 原样喂给统计日志 —— 只读, 不影响渲染。 */
  onStatsLine?: (line: unknown) => void;
  /** Build a click-to-detail URL for a tool_use id; returns "" when disabled
   *  (cfg.daemon.detailLinksInMirror=false) so the tail can skip wrapping the
   *  bubble in a markdown link. `principal` is the originating chat key, used
   *  as ww_uniq so all detail links from one chat share one WeCom window. */
  detailUrlFor: (toolUseId: string, principal?: string) => string;
  /** Originating session/target for the detail page header. */
  sessionId: string;
  target: string;
  /** Backend-specific jsonl normalizer. Converts a parsed line from the
   *  active CLI's transcript schema into the Claude Code TranscriptLine shape
   *  that renderLine consumes. Returns null to drop the line. Claude backends
   *  are identity; codebuddy maps message/function_call/function_call_result
   *  records into the nested message.content shape. */
  normalizeLine?: (raw: unknown) => NormalizedTranscriptLine | null;
  /** Override the initial read offset. Default: current EOF (or 0 if missing).
   *  Used by /clear migration to replay the freshly-rotated jsonl from start —
   *  the user line dedupes via isOwnInject, assistant lines stream normally. */
  startOffset?: number;
}

interface ContentBlock {
  type?: string;
  text?: string;
  // thinking block ({type:"thinking", thinking:"..."})
  thinking?: string;
  // tool_use
  id?: string;
  name?: string;
  input?: unknown;
  // tool_result
  tool_use_id?: string;
  content?: string | Array<{ type?: string; text?: string; tool_name?: string }>;
}

// TUI 给粘进来的图留的指代; 落盘文本里有它, 注入时记下的原文里没有。
const IMAGE_REF_RE = /\[Image #\d+\]\s*/g;

const hasImages = (c: readonly ContentBlock[]): boolean => c.some((b) => b?.type === "image");

interface TranscriptLine {
  type?: string;
  /** `type:"attachment"` 行的载荷 —— 这里只读 `queued_command` (一轮中途被吃进去的排队输入)。 */
  attachment?: { type?: string; prompt?: unknown };
  timestamp?: string;
  /** Present on `type:"system"` lines — e.g. "local_command" for slash-command
   *  invocation records. */
  subtype?: string;
  /** Top-level content for `type:"system"` lines (distinct from message.content
   *  used on user/assistant lines). Slash-command invocation lands here as
   *  `<command-name>/foo</command-name>...`. */
  content?: string;
  uuid?: string;
  /** Reasoning effort the CLI ran this assistant line at (top-level, not in
   *  `message`) — what the session is really on, ahead of anything recorded. */
  effort?: string;
  message?: {
    role?: string;
    content?: string | ContentBlock[];
    /** Anthropic Messages API stop_reason — present on assistant turns. We
     *  treat `end_turn` / `stop_sequence` / `max_tokens` as "turn truly done"
     *  signals to immediately finalize the live WeCom bubble (so it's
     *  quotable without waiting for the next inbound or the 6-min hard
     *  timeout). `tool_use` is NOT terminal — more turns will follow. */
    stop_reason?: string;
    /** Anthropic message id — used to dedupe usage accounting: one API response
     *  can be split into multiple assistant lines (e.g. thinking + tool_use),
     *  each carrying the same usage snapshot. Same id ⇒ same API call. */
    id?: string;
    /** Model name (e.g. "claude-4.7-opus") on assistant lines. Extracted into
     *  turn store so the detail page can display it as a muted chip. */
    model?: string;
    /** Per-API-call usage snapshot on assistant lines. Each assistant line has
     *  its own independent counts; a multi-tool turn spans several lines and
     *  needs field-level accumulation in the turn store. */
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      service_tier?: string;
    };
  };
  isMeta?: boolean;
  isSidechain?: boolean;
  /** 见 NormalizedTranscriptLine.softTurnEnd —— 后端只能确认"这条消息写完了"。 */
  softTurnEnd?: boolean;
  awaitTurnEnd?: boolean;
  mid?: boolean;
}

// Target keys are `user:xxx[#tag]` / `chat:xxx[#tag]`. Strip the principal
// prefix AND the `#tag` suffix so WeCom's sendMessage receives just the bare
// chatid/userid. Tag survives only inside the daemon's byTarget/store keys.
export const stripPrincipalPrefix = (s: string): string => {
  const i = s.indexOf(":");
  const rest = i >= 0 ? s.slice(i + 1) : s;
  const h = rest.indexOf("#");
  return h >= 0 ? rest.slice(0, h) : rest;
};

// Claude Code wraps slash-command invocations into the user message as
//   <command-message>name</command-message>
//   <command-name>/name</command-name>
//   <command-args>...</command-args>
// plus assorted <local-command-stdout>, <local-command-caveat>,
// <system-reminder> blocks. Rendering those raw to WeCom is pure noise.
//
// Strategy: extract /cmd + args into a single styled line; strip the rest.
// Returns "" when the message is purely meta — caller filters.
// Opening tag tolerates attributes: codebuddy emits e.g.
// `<system-reminder data-role="command-caveat">` (verified 100+ on disk) —
// a bare `<tag>` match lets the whole caveat leak into the WeCom bubble.
const SLASH_TAG_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const SLASH_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const META_TAG_RE = /<(command-message|command-name|command-args|local-command-stdout|local-command-caveat|system-reminder|task-notification)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
const TASK_NOTIF_RE = /<task-notification>([\s\S]*?)<\/task-notification>/;

// Claude Code's `/goal` installs a session-scoped Stop hook and injects this
// marker (type:"user", plain string content) telling the model to self-drive
// toward the condition. Crucially the model then NEVER emits a terminal
// stop_reason — every assistant line stays stop_reason:"tool_use" until the goal
// auto-clears — so `turn_end` (and thus brief-mode's closeBriefTurn / any
// per-turn flush) never fires, and the entire run goes silent on WeCom. Detect
// the marker on a stable English substring so the mirror can enter a
// progress-streaming mode for the goal's duration.
const GOAL_START_RE = /session-scoped Stop hook is now active with condition:\s*"?([^"\n]*)"?/;

// Pure: goal marker → goal_start item. The marker line ships as `type:"user",
// isMeta:true, content:string` (verified against real /goal transcripts), so
// detection MUST run before renderLine's isMeta gate — behind it the signal is
// dropped and the whole goal adaptation never engages.
const goalStartOf = (c: unknown): RenderItem | undefined => {
  if (typeof c !== "string") return undefined;
  const m = c.match(GOAL_START_RE);
  return m ? { kind: "goal_start", condition: (m[1] ?? "").trim() } : undefined;
};

// Background task completion notification (Claude Code emits these into the
// user channel when a backgrounded Bash/Agent task finishes). Render the
// summary + status as a single styled line; drop the noisy tool-use-id /
// output-file fields.
const renderTaskNotification = (block: string): string => {
  const summary = block.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim() ?? "";
  const status = block.match(/<status>([\s\S]*?)<\/status>/)?.[1]?.trim() ?? "";
  const icon = status === "completed" ? "✅" : status === "failed" || status === "error" ? "❌" : "🏁";
  return `${icon} ${summary || `后台任务 ${status || "完成"}`}`;
};

export const cleanUserText = (wrapped: string): string => {
  // 多行注入落盘时被 CLI 包了一层 `<pasted_content>` (见 peers.unwrapPasted) —— 先剥,
  // 否则回显去重对不上, 我们自己注入的那一行会被认成「人在 CLI 里敲的」, 整轮回复
  // 因此被 出处门 挡在群外 (公开的 chat_ask / 定时任务的多行提示全中)。
  const raw = unwrapPasted(wrapped);
  const nameMatch = raw.match(SLASH_TAG_RE);
  const slashCmd = nameMatch?.[1]?.trim() ?? "";
  const argsMatch = raw.match(SLASH_ARGS_RE);
  const slashArgs = argsMatch?.[1]?.trim() ?? "";
  const stripped = raw.replace(META_TAG_RE, "").trim();
  if (slashCmd) {
    const head = `\`${slashCmd}${slashArgs ? ` ${slashArgs}` : ""}\``;
    return stripped ? `${head}\n${stripped}` : head;
  }
  return stripped;
};


// 后台子agent 完成通知的无标签形态 —— codebuddy 平台在子agent 跑完后注入
// `[Framework Auto-Notification] <agent> completed` 的纯文本 user 行 (不套
// <task-notification>)。只认"整条消息以它开头", 免得把正文里提到它的消息吞掉。
const AGENT_NOTICE_RE = /^\s*(\[(?:Framework )?Auto-Notification\][^\n]*)/;

// Agent/Task 派发是不是后台的。后台派发的 result 是 spawn 句柄 (300ms 就回),
// 不代表子agent 结束 —— in-flight 记账必须按这个标志分流。
export const isBackgroundAgentCall = (input: unknown): boolean => {
  const i = input as Record<string, unknown> | undefined;
  return i?.run_in_background === true || i?.runInBackground === true;
};

// 派发的可辨识名 —— 完成通知里没有 callId, 只有 agent 名/描述, 用它对账。
export const agentCallLabel = (input: unknown): string => {
  const i = input as { name?: unknown; subagent_type?: unknown; description?: unknown } | undefined;
  const v = [i?.name, i?.subagent_type, i?.description].find((x) => typeof x === "string" && x.trim());
  return typeof v === "string" ? v.trim() : "";
};

// 4-gram Jaccard。中文按字符切窗即可, 无需分词; 只服务一个判断: 这两份终稿是不是
// 同一份答案 (平台把"子agent 完成"展开成结果 + 通知两条注入时, 模型会被唤醒两次,
// 各写一遍内容几乎相同的终稿 —— 逐字相等的比较拦不住)。
const shinglesOf = (s: string): Set<string> => {
  const t = s.replace(/\s+/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 4 <= t.length; i += 1) out.add(t.slice(i, i + 4));
  return out;
};

export const textSimilarity = (x: string, y: string): number => {
  const a = shinglesOf(x);
  const b = shinglesOf(y);
  if (a.size === 0 || b.size === 0) return x.replace(/\s+/g, "") === y.replace(/\s+/g, "") ? 1 : 0;
  const ratio = a.size / b.size;
  if (ratio > 2 || ratio < 0.5) return 0; // 长度差一倍以上不可能是同一份答案
  const inter = [...a].reduce((n, g) => (b.has(g) ? n + 1 : n), 0);
  return inter / (a.size + b.size - inter);
};

const renderToolInput = (input: unknown): string => {
  try {
    const json = JSON.stringify(input ?? {}, null, 0);
    return truncateWithCount(json, 600);
  } catch {
    return "{}";
  }
};

const extractToolResultText = (block: ContentBlock): string => {
  const c = block.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) => (typeof b?.text === "string" ? b.text : b?.tool_name ? `→ ${b.tool_name}` : ""))
    .filter(Boolean)
    .join("\n");
};

// detail 页用的存储上限 — 远大于聊天气泡的 toolResultMaxChars(默认 400),
// 确保点开"详情"能看到工具调用的完整 result, 不再受气泡截断的影响。
const DETAIL_RESULT_MAX = 64 * 1024;

// Tagged render output: items append in-order into the live replyStream. Tool
// items render as plain body lines; the full input/result is carried out
// of band on the item so the caller can register them for click-to-detail.
export type RenderItem =
  | { kind: "text"; body: string; final?: boolean }
  // 只驱动 brief 气泡的 CoT 进度行 —— 正文/standalone/detail 所有通道都不收它。
  | { kind: "thinking"; body: string }
  // CLI-side user line (not a WeCom inject). Marks a turn boundary that did
  // NOT originate from the still-open WeCom liveStream — onItem uses this to
  // finalize the prior bubble so the new conversation gets its own bubble.
  // `quiet` = includeUser 关 (默认): 这一条只当边界信号用 (销前台派发的账 /
  // 推进 query 轮次), 不渲染。边界语义不能挂在一个显示开关上 ——
  // 以前 includeUser=false 时整条 user 行在 renderLine 就被丢掉, 于是"对话边界清账"
  // 那段在默认配置下是死代码。
  // `ts` = 这一行落盘的时刻 (CLI 真正开始处理这句话的那一刻), 读不出就没有。
  | { kind: "user_text"; body: string; quiet?: boolean; ts?: number; eventId?: string }
  // 我们自己注入的那一行真正落盘的样子 (带图时 TUI 会插进 `[Image #N]`)。onItem 拿它
  // 覆盖这一轮的问话 —— 详情页该给的是 session 真正收到的那句, 不是注入前的原文。
  // `said` = 去掉占位符与信封后的那句话, 用来确认它确实是这一轮的问话。
  | { kind: "user_query"; body: string; said: string; ts?: number; eventId?: string }
  // 一轮跑着时被 CLI 吃进去的排队输入 (`attachment.queued_command`, 不写 user 行): 插话。
  // `said` 同 user_query (去信封后的那句), `ts` = 那一行的时刻。
  | { kind: "user_inject"; said: string; ts: number; eventId?: string }
  // Claude Code's /goal command was activated (session-scoped Stop hook marker
  // detected in the transcript). Carries the goal condition. onItem switches the
  // attachment into goal-progress mode — see handleGoalItem. Emitted regardless
  // of includeUser, because a goal run never emits a terminal stop_reason and
  // brief-mode's turn_end-gated flush would otherwise swallow the whole run.
  | { kind: "goal_start"; condition: string }
  // Skill stdout (e.g. /model). Always emitted as a standalone bubble — bypasses
  // deferred-state filtering so the user sees /model output even when no
  // assistant turn is active. `quiet` 例外: subagent/后台任务完成通知 —— 主 agent
  // 随后自己会把结论说进本轮答复里, 单独再推一条只是重复噪声。只记进 turn/detail,
  // 不发气泡。
  // `agentDone` = 这条其实是"某个后台派发跑完了"的平台通知原文 (<task-notification>
  // 或无标签的 `[Framework Auto-Notification] …`)。后台 Agent 的 function_call_result
  // 只是 spawn 句柄, 真正的结束信号就是它 —— onItem 拿它给 openAgents 销账。
  | { kind: "skill_output"; body: string; quiet?: boolean; agentDone?: string }
  | {
      kind: "tool_use";
      body: string;
      // calls.length === 1 是普通工具调用; > 1 是同一 assistant 行里连续相同
      // tool name 的批量调用 (e.g. 并行 3 个 Bash) 聚合后的结果。
      calls: Array<{ toolUseId: string; name: string; input: unknown }>;
    }
  | { kind: "tool_result"; body: string; toolUseId: string; full: string }
  // Assistant turn ended. Emitted AFTER any text/tool_use items from the same
  // line so onItem can finalize the bubble once the content has been appended.
  // Pure signal — no body to render.
  //   • 硬信号 (soft 缺省): stop_reason==="end_turn" 的终态行, 或 system/turn_duration。
  //   • soft:true: 后端只能说"这条消息写完了" (codebuddy), 需静默期确认才作数。
  | { kind: "turn_end"; soft?: boolean }
  // Per-assistant-line usage snapshot (model + token counts). Consumed only in
  // brief mode where it's fed into the turn store for aggregate chip display.
  // Non-brief onItem drops it silently — no bubble, no stream side effect.
  | { kind: "turn_usage"; model?: string; effort?: string; messageId?: string; usage?: TurnUsage };

const oneLineSummary = (s: string, max = 40): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return truncateWithCount(flat, max);
};

// WeCom's markdown sanitizer strips HTML-like `<...>` runs even inside inline
// code spans — so a Bash command containing `<<'EOF'` (heredoc), `<file>`,
// `<noreply@x>` etc. silently swallows the rest of the line plus the closing
// backtick, eating subsequent items. A literal backtick inside `compact` also
// closes the surrounding inline-code prematurely; `[`/`]` break the
// enclosing `[text](url)` link by re-anchoring the text span.
// Replace with full-width / similar glyphs: visually close, harmless to the
// renderer. Applied to the user-controlled part only — surrounding markdown
// structure (the wrapping ``…``, `[…](…)` and `> ↩ ` prefix) stays literal.
export const safeForMarkdown = (s: string): string =>
  s
    .replace(/`/g, "ʼ")
    .replace(/</g, "＜")
    .replace(/>/g, "＞")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    // \( \) is LaTeX inline-math in WeCom desktop renderer → contents render
    // italic and the link span breaks. Keep the backslash for fidelity, swap
    // to full-width parens so the math tokenizer no longer recognizes it.
    // (\[ \] is already neutralized above by the [/] replacement.)
    .replace(/\\\(/g, "\\（")
    .replace(/\\\)/g, "\\）");

export const renderToolInputCompact = (input: unknown, max: number): string => {
  // Heuristic: prefer command/file_path/pattern-like keys for the inline summary.
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    const pick = o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.url ?? o.query ?? o.prompt;
    if (typeof pick === "string") return oneLineSummary(pick, max);
  }
  return oneLineSummary(renderToolInput(input), max);
};

// 渲染一组同名 tool_use:
//   • 单次  → `🔧 [Name compact](url)`            (与原行为一致)
//   • 多次  → 聚合为一个 markdown 块:
//       🔧 Name × N
//       [• compact1](url1)
//       [• compact2](url2)
// 多次的每条仍是独立 link, 各自指向自己的 detail URL。
const renderToolUseGroupBody = (
  calls: Array<{ toolUseId: string; name: string; input: unknown }>,
  deps: TailDeps,
): string => {
  const renderOne = (c: { toolUseId: string; input: unknown }): { compact: string; url: string } => ({
    compact: safeForMarkdown(renderToolInputCompact(c.input, deps.toolUseInlineMaxChars)),
    url: deps.detailUrlFor(c.toolUseId, deps.target),
  });
  if (calls.length === 1) {
    const c = calls[0]!;
    const { compact, url } = renderOne(c);
    return url ? `🔧 [${c.name} ${compact}](${url})` : `🔧 ${c.name} ${compact}`;
  }
  const header = `🔧 ${calls[0]!.name} × ${calls.length}`;
  const lines = calls.map((c) => {
    const { compact, url } = renderOne(c);
    return url ? `[• ${compact}](${url})` : `• ${compact}`;
  });
  return [header, ...lines].join("\n");
};



// 从尾往前, 逐个产出含 needle 的整行 —— 只切命中的那几行, 不把整份 transcript 拆成数组。
function* linesWithFromEnd(text: string, needle: string): Generator<string> {
  let at = text.lastIndexOf(needle);
  while (at >= 0) {
    const s = text.lastIndexOf("\n", at) + 1;
    const e = text.indexOf("\n", at);
    yield text.slice(s, e < 0 ? undefined : e);
    at = s > 0 ? text.lastIndexOf(needle, s - 1) : -1;
  }
}

type ToolCall = { toolUseId: string; name: string; input: unknown };

// tail 漏看了某次 tool_use (daemon 停机窗口里落盘的行 —— 恢复后的 tail 从 EOF 起读;
// 一个挂了几小时的审批最常撞上), 结果却到了: 回 transcript 按 id 把调用本身捞回来。
const recoverToolUse = (toolUseId: string, deps: TailDeps): ToolCall | undefined => {
  let text: string;
  try { text = readFileSync(deps.jsonlPath, "utf8"); } catch { return undefined; }
  for (const raw of linesWithFromEnd(text, toolUseId)) {
    let line: TranscriptLine | null;
    try { line = JSON.parse(raw) as TranscriptLine; } catch { continue; }
    if (deps.normalizeLine) line = deps.normalizeLine(line) as TranscriptLine | null;
    const blocks = line?.type === "assistant" ? line.message?.content : undefined;
    const b = Array.isArray(blocks) ? blocks.find((x) => x?.type === "tool_use" && x.id === toolUseId) : undefined;
    if (b) return { toolUseId, name: b.name ?? "tool", input: b.input };
  }
  return undefined;
};

const lineTs = (line: TranscriptLine): number | undefined => {
  const ts = Date.parse(line.timestamp ?? "");
  return Number.isNaN(ts) ? undefined : ts;
};

// 统计只读旁路: 解析 + 后端归一化后把行交给 onStatsLine; 任何一步出错都不许碰渲染。
const feedStats = (raw: string, deps: TailDeps): void => {
  try {
    const parsed: unknown = JSON.parse(raw);
    const line = deps.normalizeLine ? deps.normalizeLine(parsed) : parsed;
    if (line) deps.onStatsLine?.(line);
  } catch { /* 坏行: renderLine 自己会丢 */ }
};

// Render one transcript line into tagged items. Caller decides batching.
const renderLine = (raw: string, deps: TailDeps): RenderItem[] => {
  let line: TranscriptLine;
  try {
    line = JSON.parse(raw) as TranscriptLine;
  } catch {
    return [];
  }
  // Phase 3: normalize backend-specific jsonl (codebuddy splits tool_use /
  // tool_result into independent top-level records; Claude is identity). Done
  // AFTER JSON.parse so the adapter works on structured data, BEFORE the
  // isMeta/isSidechain gates so backend-mapped fields flow through.
  if (deps.normalizeLine) {
    const normalized = deps.normalizeLine(line);
    if (!normalized) return [];
    line = normalized as TranscriptLine;
  }
  if (line.isSidechain) return [];
  if (line.isMeta) {
    // isMeta 行整体丢弃, 唯一例外是 /goal 的激活 marker (isMeta:true 的 user
    // 行) — 它是 goal 模式的进入信号, 吞掉它 = 整个 goal run 在 WeCom 静默。
    const goal = line.type === "user" ? goalStartOf(line.message?.content) : undefined;
    return goal ? [goal] : [];
  }

  // 插话: 正在跑的这一轮中途吃进去的那句, CLI 只落这一行 attachment, 没有 user 行 ——
  // 不报到的话, 它的印章没人认领, 这句话在详情里就不存在。
  if (line.type === "attachment" && line.attachment?.type === "queued_command" && typeof line.attachment.prompt === "string") {
    const said = cleanUserText(line.attachment.prompt);
    const ts = Date.parse(line.timestamp ?? "");
    return said ? [{ kind: "user_inject", said, eventId: parseEnvelope(line.attachment.prompt)?.eventId, ts: Number.isNaN(ts) ? Date.now() : ts }] : [];
  }

  const out: RenderItem[] = [];

  if (line.type === "user") {
    const c = line.message?.content;
    if (typeof c === "string") {
      // Skill/system feedback (e.g. `/model`'s "Set model to …", background
      // task completions) is emitted REGARDLESS of includeUser — it's system
      // output, not the user's own chatter, so the includeUser=false default
      // (which suppresses echoing user lines) must not swallow it.
      // Match against raw content BEFORE cleanUserText strips the tag.
      const stdoutMatch = c.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (stdoutMatch && stdoutMatch[1]) {
        const skillOutput = stdoutMatch[1].replace(/\[[0-9;]*m/g, "").trim();
        if (isCliStateReceipt(skillOutput)) return out;
        if (skillOutput) {
          out.push({ kind: "skill_output", body: `⚙️ ${skillOutput}` });
        }
        return out;
      }

      // Background task completion — strip the raw tag soup and render
      // a single styled line. quiet: 这是 subagent 的回执, 不单独推给聊天。
      const taskMatch = c.match(TASK_NOTIF_RE);
      if (taskMatch && taskMatch[1]) {
        out.push({ kind: "skill_output", body: renderTaskNotification(taskMatch[1]), quiet: true, agentDone: taskMatch[1] });
        return out;
      }

      // 同一语义的无标签形态 (codebuddy 平台注入)。必须绕开下面的 includeUser 门 ——
      // 它是后台派发唯一的结束信号, 被丢掉 openAgents 就永远等不到销账。
      const notice = c.match(AGENT_NOTICE_RE)?.[1];
      if (notice) {
        out.push({ kind: "skill_output", body: `🏁 ${notice.trim()}`, quiet: true, agentDone: notice });
        return out;
      }

      // /goal activation — non-isMeta 形态兜底 (marker 格式漂移防御), emit
      // REGARDLESS of includeUser; isMeta 形态已在上方 isMeta 门截获。
      const goal = goalStartOf(c);
      if (goal) return [goal];

      const text = cleanUserText(c);
      if (!text) return []; // pure slash-command meta / stdout — drop
      // 自己注入的那一行不回显, 但要报个到: 它的印章 (谁说的、回复去哪) 在这一刻认领。
      // 注入事件 id 从信封 `msg` 读取; 无信封输入由 carriesMsg 单独识别。
      const eventId = parseEnvelope(c)?.eventId;
      if (eventId || deps.isOwnInject(text)) return [{ kind: "user_query", eventId, body: unwrapPasted(c).trim(), said: text, ts: lineTs(line) }];
      const quoted = text.split("\n").map((l) => `> ${l}`).join("\n");
      // includeUser 只决定"渲不渲染", 不决定"算不算边界" —— quiet 的这一条照样发出,
      // onItem 消费完边界语义后自己丢掉。
      out.push({ kind: "user_text", body: quoted, quiet: !deps.includeUser, ts: lineTs(line) });
    } else if (Array.isArray(c) && hasImages(c) && !c.some((b) => b?.type === "tool_result")) {
      // 带图的一句话: [text "[Image #1]…", image, …]。去掉占位符才与注入时记下的原文同形,
      // 回显去重对得上; 记进详情页的则是带占位符的原样文本, 图本身不画。
      const raw = c.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n");
      const text = cleanUserText(raw.replace(IMAGE_REF_RE, ""));
      if (text && !parseEnvelope(raw)?.eventId && !deps.isOwnInject(text)) {
        out.push({ kind: "user_text", body: cleanUserText(raw).split("\n").map((l) => `> ${l}`).join("\n"), quiet: !deps.includeUser, ts: lineTs(line) });
      } else {
        out.push({ kind: "user_query", eventId: parseEnvelope(raw)?.eventId, body: unwrapPasted(raw).trim(), said: text, ts: lineTs(line) });
      }
    } else if (Array.isArray(c)) {
      for (const b of c) {
        if (b?.type !== "tool_result") continue;
        const raw = extractToolResultText(b);
        if (!raw) continue;
        const toolUseId = b.tool_use_id ?? "";
        const full = truncateWithCount(raw, DETAIL_RESULT_MAX);
        // 孤儿 result: 先补发它的调用, 下游 (turn store / 气泡) 就和 tail 当场看到时一样配对。
        const lost = toolUseId && deps.includeTools && !knowsToolUse(toolUseId) ? recoverToolUse(toolUseId, deps) : undefined;
        if (lost) {
          recordTool({ id: lost.toolUseId, toolName: lost.name, toolInput: lost.input, sessionId: deps.sessionId, target: deps.target });
          out.push({ kind: "tool_use", calls: [lost], body: renderToolUseGroupBody([lost], deps) });
        }
        // 始终把完整 result 落 detail 库 + 作为 tool_result item 发出 — 与
        // includeToolResults(气泡推送开关)彻底解耦: 关掉气泡时 detail 页与 brief
        // turn 页(handleBriefItem 消费本 item 写 turn store)都仍要看到 result。
        // 气泡推送的 gate 挪到非-brief 消费端 (onItem), 见下方 includeToolResults 判断。
        if (toolUseId) recordToolResult(toolUseId, full);
        const compact = safeForMarkdown(oneLineSummary(full, 40));
        const url = deps.detailUrlFor(toolUseId, deps.target);
        out.push({
          kind: "tool_result",
          toolUseId,
          full,
          body: url ? `[↩ ${compact}](${url})` : `↩ ${compact}`,
        });
      }
    }
    return out;
  }

  if (line.type === "assistant") {
    const blocks = line.message?.content;
    if (!Array.isArray(blocks)) return [];
    // Mark text items emitted from a terminal-stop_reason line as `final`.
    // Per Anthropic protocol, an `end_turn` line contains only text blocks
    // (tool_use → stop_reason="tool_use"),
    // so these texts ARE the agent's final answer for the turn. Downstream uses
    // `final` to decide bubble splits — mid-turn text appends; only final text
    // after tools peels out into its own standalone (preview = real answer).
    // 只认 end_turn。另两个终态在 CC 落盘语义里都不是"这一轮说完了":
    //   • stop_sequence —— 实测 152 次里 ~150 次是 CC 合成的错误/限额行
    //     ("API Error: …" / "You've hit your session limit" / "No response
    //     requested."), 其中可重试的那种 (stalled mid-stream / ECONNRESET) CC 会
    //     自动续跑同一轮, 在它上面收口 = turn 中途断掉。真正终止的那些后面必跟
    //     system/turn_duration, 由下方权威信号兜住, 不会漏收。
    //   • max_tokens —— 语义是"消息被截断", CC 继续同一轮; 全量 transcript 0 命中。
    const sr = line.message?.stop_reason;
    const isFinal = sr === "end_turn";
    // final 是三态: true=终句, false=已知的中途输出, undefined=后端说不清 (软收口)。
    // 软后端不能填 false —— 那会让每句叙述都被当成中途输出标记上 briefHadTool, 一句
    // 话答完的 turn 也要被当成"有工具"处理。
    const textFinal = isFinal ? true : line.softTurnEnd ? undefined : false;
    let pending: Array<{ toolUseId: string; name: string; input: unknown }> = [];
    const flushPending = (): void => {
      if (pending.length === 0) return;
      const calls = pending;
      pending = [];
      // 每个 tool_use 都要单独 recordTool, 这样点击-查看-详情可以按 id 命中。
      for (const c of calls) {
        if (c.toolUseId) {
          recordTool({
            id: c.toolUseId,
            toolName: c.name,
            toolInput: c.input,
            sessionId: deps.sessionId,
            target: deps.target,
          });
        }
      }
      out.push({
        kind: "tool_use",
        calls,
        body: renderToolUseGroupBody(calls, deps),
      });
    };
    for (const b of blocks) {
      if (b?.type === "text" && typeof b.text === "string") {
        flushPending();
        const t = b.text.trim();
        // CLI 自己的自动重试提示不是模型发言: 重试成功时它是噪声, 失败时 CLI 会再写一句真失败。
        if (t && !isCliRetryNotice(t) && !deps.isOwnAssistantSend?.(t)) out.push({ kind: "text", body: t, final: textFinal });
      } else if (b?.type === "tool_use" && deps.includeTools) {
        const name = b.name ?? "tool";
        const toolUseId = b.id ?? "";
        // 同名扩展当前 group; 不同名先 flush 再起新组。
        if (pending.length > 0 && pending[0]!.name !== name) flushPending();
        pending.push({ toolUseId, name, input: b.input });
      } else if (b?.type === "thinking" && typeof b.thinking === "string") {
        // codebuddy 的 reasoning 记录已被 normalizeLine 归一成这个形状。
        // 只作为 CoT 进度源发出: onItem 里它唯一的下游是 brief 进度行, 不进正文。
        const thought = b.thinking.trim();
        if (thought) out.push({ kind: "thinking", body: thought });
      }
    }
    flushPending();
    // Emit per-line usage snapshot BEFORE turn_end so brief store gets the last
    // increment before the turn closes. Non-brief onItem drops it silently.
    const u = line.message?.usage;
    if (u) {
      const model = typeof line.message?.model === "string" ? line.message.model : undefined;
      const effort = typeof line.effort === "string" && line.effort ? line.effort : undefined;
      const messageId = typeof line.message?.id === "string" ? line.message.id : undefined;
      const rawIn = u.input_tokens ?? 0;
      const cr = u.cache_read_input_tokens ?? 0;
      const cw = u.cache_creation_input_tokens ?? 0;
      // 网关把 input_tokens 报成 cr+cw+fresh 的总和 (claude-4.7-opus, deepseek-v4-flash),
      // 而 Anthropic 官方 input_tokens 只含 fresh (与 cache_creation/cache_read disjoint)。
      // 判据用数据本身: input_tokens 是否已覆盖两个 cache 档 —— 覆盖即网关口径, 反推 fresh;
      // 否则按原生口径 (input 即 fresh) 原样保留。不按模型名风格猜, deepseek 无点号版本。
      const isTotalized = rawIn >= cr + cw;
      const input = isTotalized ? rawIn - cr - cw : rawIn;
      out.push({
        kind: "turn_usage",
        model,
        effort,
        messageId,
        usage: {
          input,
          output: u.output_tokens ?? 0,
          cacheRead: cr,
          cacheWrite: cw,
          serviceTier: u.service_tier,
          calls: 1,
        },
      });
    }
    // Codex turn_context reports the real tier before any token usage.
    // Forward metadata without inventing an API call or resetting context counts.
    if (!u && (line.message?.model || line.effort)) {
      out.push({ kind: "turn_usage", model: line.message?.model, effort: line.effort });
    }
    // Terminal stop_reason → emit turn_end so onItem closes the live bubble.
    // `tool_use` is intentionally excluded — more turns will follow once the
    // tool result lands; finalizing now would split a single logical reply.
    //
    // 但 stop_reason 是 **消息级** 字段, 而 CC 把同一个 message.id 拆成多行落盘
    // (thinking / text / tool_use 各占一行), 每行都原样带着这个 stop_reason ——
    // 终态消息的 thinking 行先落盘, 就已经是 end_turn 了。在它上面收口 = turn 提前
    // 结束: 紧随其后的真正答案(text 行)落在已关闭的 turn 之外, 只能走 standalone,
    // 且此后整轮的 tool/text 全部退化成散装气泡。终态消息里必然有 text 块 (含
    // tool_use 的消息 stop_reason 恒为 "tool_use"), 且实测终态消息从不拆出第二个
    // text 行 —— 所以"本行带 text 块"精确等价于"本消息的最后一行"。
    if (isFinal && !line.awaitTurnEnd && blocks.some((b) => b?.type === "text")) out.push({ kind: "turn_end" });
    // 软收口 (codebuddy): 这条消息写完了, 但说不出后面还有没有 function_call。
    else if (line.softTurnEnd) out.push({ kind: "turn_end", soft: true });
    return out;
  }

  // CC (≥2.1.198) 在一轮真正跑完后写一行 `system/turn_duration` —— 权威收口信号。
  // 补上 stop_reason 路径覆盖不到的场景: 被 esc 打断的 turn 只剩 thinking 行, 永远
  // 没有终态 text 行, 否则 brief turn 会一直挂到 hardTimer。与 stop_reason 收口重复
  // 时无害 —— closeBriefTurn / finalizeStream 都是幂等的。goal 模式下 Stop hook 拦住
  // 了收尾, CC 不写这一行, 所以不会把自主执行提前踢出 goal 模式。
  if (line.type === "system" && line.subtype === "turn_duration") return [{ kind: "turn_end" }];

  // Slash-command records for TUI-only commands land here as `type:"system"`,
  // `subtype:"local_command"` — the invocation itself and, if present, a
  // sibling `<local-command-stdout>` line carrying the rendered panel.
  //   • /context (2.1.139+): dumps the full panel as ANSI-decorated text.
  //   • /model on Claude Code 2.1.139 still lands under `type:"user"`, so this
  //     branch is currently /context-focused; other future TUI-only commands
  //     that follow the same shape will fall through the same anchoring.
  if (line.type === "system" && line.subtype === "local_command" && typeof line.content === "string") {
    const stdout = line.content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/)?.[1] ?? "";
    if (!stdout.trim()) return []; // pure invocation record or empty stdout
    const cleaned = stripAnsi(stdout);
    // 同一种回执也走这条记录 (别的 CLI 版本把 /model 落在 system/local_command 下)。
    if (isCliStateReceipt(cleaned)) return [];
    const anchored = anchorSkillOutput(cleaned);
    if (!anchored) return [];
    // Fenced code block so WeCom renders the aligned /context panel monospaced
    // (the bar-chart columns only line up in a fixed-width bubble).
    return [{ kind: "skill_output", body: "⚙️\n```\n" + anchored + "\n```" }];
  }

  return [];
};

// Block-wise packing (shared/md-chunk): never cuts mid-line, and never cuts a
// fenced block or table in a way that breaks rendering — see splitMarkdown.
// Room reserved in every chunk for the signed `👮 name` / `2/5` header line and
// the chat-detail links linkTags hangs on it and on up to MAX_BODY_LINKS body
// mentions — each `(url)` runs ~200-250 bytes. 头里最多两条: 自己的, 以及公开 peer 轮
// 的 `→ 👮 对方`。v3 起头从 `.name` 换成 `<emoji> name` (每条约 +13 字节; 最长的 🧑‍✈️ 是 ZWJ 序列, 13
// 字节 + 空格), 预算加 64 字帖余量; md-chunk 按行块切, 不会把序列切成两半。
export const TAG_HEADER_BUDGET = 256 * (2 + MAX_BODY_LINKS) + 64;

export interface TailHandle {
  stop: () => void;
  /** Synchronously pull and emit any newly-appended jsonl lines. fs.watch
   *  usually fires fast enough but the approval card path needs a hard barrier
   *  before sending: callers can force the tail to catch up so any pending
   *  assistant text is queued onto the mirror's outbound paths first. */
  drain: () => void;
  /** 主 jsonl 当前的实时路径 (worktree 迁移后随之变化)。subagent watch 用它
   *  定位 `<projectDir>/<sid>/subagents/` 目录。 */
  livePath: () => string | undefined;
}

export const startMirrorTail = (deps: TailDeps): TailHandle => {
  const { log } = deps;

  // Codex records model/effort separately from per-response usage. Keep that
  // context local to this tail (never share it between sessions/normalizers).
  if (backendForPath(deps.jsonlPath).name === "codex" && deps.normalizeLine) {
    const normalize = deps.normalizeLine;
    let model = deps.startOffset === 0 ? "" : lastModel(deps.jsonlPath);
    let effort: string | undefined;
    deps = { ...deps, normalizeLine: (raw) => {
      const line = normalize(raw);
      if (line?.message?.model) { model = line.message.model; effort = line.effort; }
      return line?.message?.usage
        ? { ...line, effort, message: { ...line.message, model } }
        : line;
    } };
  }

  // A single logical tail follows ONE sessionId whose transcript file may move
  // between sibling project dirs — Claude Code's EnterWorktree/ExitWorktree
  // rename <sid>.jsonl into/out of <cwd>/.claude/worktrees/<name>, each cwd
  // encoding to its own project dir. We keep a candidate path list (seeded with
  // the attach-time path, grown lazily by sid on first miss) and ONE shared
  // offset. Because the move is a rename (byte prefix preserved), the offset
  // stays continuous across enter→work→exit: no re-dump, no missed lines, and
  // switching back to the original path just resumes on the same offset.
  // The sid search is scoped to the backend owning this transcript — a sid from
  // another CLI is never ours, however recently it was written.
  const candidates: string[] = [deps.jsonlPath];

  // Newest-mtime candidate that currently exists (the move can briefly leave a
  // stale sibling behind under copy-then-delete semantics; the destination wins).
  const existing = (): string | undefined =>
    candidates
      .flatMap((p) => { const st = statSync(p, { throwIfNoEntry: false }); return st ? [{ p, m: st.mtimeMs }] : []; })
      .sort((a, b) => b.m - a.m)[0]?.p;

  // Live path: a known candidate if one exists; else the file relocated — find
  // it by sid and cache so subsequent round-trips are a pure stat pick (no rescan).
  // Sid 重搜退避 (2026-11-27): 整体 miss 时每秒全目录重扫 (readdir + stat × 项目目录数)
  // 曾是 daemon CPU 的大头 —— 退避到 SID_RESEARCH_BACKOFF_MS 一次。候选路径的 stat 照旧
  // 每秒 (drain 直调 existing), 文件回原路径 1s 内即发现; 搬去别的目录本发生在文件存在
  // 期间, 只是重定位的发现最多晚一个退避窗, 行不丢 (offset 连续)。
  const SID_RESEARCH_BACKOFF_MS = 30_000;
  let lastSidResearchAt = 0;
  const resolveLive = (): string | undefined => {
    const known = existing();
    if (known) return known;
    if (Date.now() - lastSidResearchAt < SID_RESEARCH_BACKOFF_MS) return undefined;
    lastSidResearchAt = Date.now();
    const found = findJsonlBySid(deps.sessionId, backendForPath(deps.jsonlPath));
    if (found && !candidates.includes(found)) candidates.push(found);
    return existing();
  };

  // Start at EOF — don't re-emit history. File may not exist yet (auto-spawn
  // path: claude doesn't create the jsonl until it processes the first input);
  // start at 0 in that case so we capture everything once it appears.
  // Caller-provided startOffset wins (used by /clear migration to replay the
  // already-written user line + any early assistant lines from offset 0).
  let offset = deps.startOffset !== undefined
    ? deps.startOffset
    : (() => { const p = resolveLive(); return p ? statSync(p).size : 0; })();
  let buffer = "";
  let stopped = false;

  // fs.watch binds one path; re-arm it on the live path whenever the file
  // relocates. The 1s poll is the correctness floor either way.
  let watcher: FSWatcher | undefined;
  let watchedPath = "";
  const armWatch = (path: string): void => {
    if (path === watchedPath) return;
    watcher?.close();
    watchedPath = path;
    try {
      watcher = watch(path, { persistent: false }, () => drain());
      const active = watcher;
      active.on("error", (err) => {
        active.close();
        log.warn({ err: err.message }, "fs.watch failed; relying on poll");
      });
    } catch (e) {
      watcher = undefined;
      log.warn({ err: (e as Error).message }, "fs.watch failed; relying on poll");
    }
  };

  const drain = (): void => {
    if (stopped) return;
    const jsonlPath = resolveLive();
    if (!jsonlPath) return;
    armWatch(jsonlPath);
    let size: number;
    try {
      size = statSync(jsonlPath).size;
    } catch {
      return;
    }
    if (size < offset) {
      // file truncated/rotated — reset to new EOF
      offset = size;
      buffer = "";
      return;
    }
    if (size === offset) return;
    const fd = openSync(jsonlPath, "r");
    try {
      const len = size - offset;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, offset);
      offset = size;
      buffer += buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      // 压缩边界: 对话被摘要替换, 系统提示 (宪章) 不变 —— 同 /clear 一样要补记忆。
      if (deps.onCompact && line.includes('"compact_boundary"')) deps.onCompact();
      if (deps.onStatsLine && (line.includes('"type":"assistant"') || line.includes('"type":"user"'))) feedStats(line, deps);
      for (const item of renderLine(line, deps)) deps.onItem(item);
    }
  };

  const live0 = resolveLive();
  if (live0) armWatch(live0);
  const poll = setInterval(drain, 1000);

  log.info({ jsonlPath: deps.jsonlPath, startOffset: offset }, "mirror tail started");

  return {
    stop: () => {
      stopped = true;
      watcher?.close();
      clearInterval(poll);
    },
    drain,
    livePath: resolveLive,
  };
};
