// pane IO: tmux 抓屏 / 输入框 / modal 解析与按键 / 探活 / 提交证人 / ps 快照。mirror-bridge.ts 迁出的模块级代码, 逐字搬家 (docs/design/architecture-target.md §4 步 1)。
import { codexSessionForPane } from "../../shared/codex.js";
import { PANE_MARK_FORMAT } from "../../shared/brand-ids.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import type { Logger } from "pino";
import type { Config } from "../../shared/config.js";
import { augmentedPath } from "../../shared/exec-path.js";
import { sleep } from "../../shared/std.js";
import { backendForPath } from "../../shared/cli-backends.js";
import { isModalPane, isAskqSubmitPage, parseModalOptions, modalFingerprint, modalCallFingerprint, type ModalPaneVerdict } from "../../shared/modal-pane.js";
import { runTmux } from "../spawn-tmux.js";
import { hasRegistry, liveSessionPids, markTranscript, sessionOfPid, sessionOnPane, submittedSince, submittedEventSince, type LiveSession, type TranscriptMark } from "../corps-session.js";

// ── Inject (WeCom → claude) ───────────────────────────────────────────
// Two strategies:
//  • spawn  — `claude --resume <sid> -p <text>`. Writes a turn into the jsonl,
//             but the live interactive TTY claude (a different process) won't
//             observe it. Outbound tail still picks it up → user sees response
//             in WeCom only.
//  • tmux   — paste into the live TTY via tmux. Indistinguishable from the
//             user typing; claude processes normally → response visible in BOTH
//             the CLI and (via outbound tail) WeCom. Required for true mirror.
// No phase is a read-only permission check; physical phases mark exposure.
export type InputIdentity = { sessionId?: string; transcript?: string };
export type DispatchGuard = (phase?: "paste" | "submit", identity?: InputIdentity) => boolean;
export type PhysicalInputGuard = (phase: "paste" | "submit") => Promise<boolean>;
export type InjectResult = { ok: boolean; reason?: string; uncertain?: boolean; retryable?: boolean; gone?: boolean; modal?: boolean };
export interface InjectArgs {
  guard?: DispatchGuard;
  physicalGuard?: PhysicalInputGuard;
  /** Called under the pane lock and again before its first physical input. */
  requireIdle?: () => boolean | Promise<boolean>;
  /** Defer destructive notice rendering until the lane grants delivery. */
  prepareText?: () => string;
  /** Attribution must exist before input can appear in the transcript. */
  beforeInput?: () => void;
  text: string;
  /** Image absolute paths. injectViaTmux pumps each via clipboard+Ctrl+V before
   *  the text paste; injectViaSpawn prepends `@<path>` to text. */
  images?: string[];
  cfg: Config;
  log: Logger;
  sessionId: string;
  eventId?: string;
  /** Bound transcript path. Identifies which CLI owns the session, so the
   *  spawn-mode inject resumes it with THAT binary — resuming a codebuddy
   *  session with `claude` (or vice versa) just errors "session not found". */
  jsonlPath: string;
  /** tmux pane (e.g. `%5`) auto-discovered from caller's $TMUX_PANE at attach time. Empty → spawn-mode inject (writes to jsonl only, not the live TTY). */
  tmuxTarget?: string;
  /** Set when this inject runs immediately after a `claude --resume` respawn:
   *  the TUI is still loading the transcript and bracketed-paste end can take
   *  several extra seconds to be processed, so the verifier uses extended
   *  timeouts. False (default) keeps warm-pane behavior untouched. */
  freshSpawn?: boolean;
  /** 有意往 modal 面板里贴文本时置 true —— askq「聊聊这个」要把引导语贴进
   *  AskUserQuestion 面板的自定义文本行, 面板本身就是 modal, 不豁免会被
   *  injectViaTmux 的 modal guard 拒掉 (talk-about-this 卡死根因)。 */
  bypassModalGuard?: boolean;
}

// Run a tmux subcommand, capturing stdout/stderr. Delegates to spawn-tmux's
// runTmux so there is exactly ONE tmux exec path in the daemon — and therefore
// exactly one place where the hard timeout lives. (Two hand-rolled copies used
// to exist here; both could hang forever, which is how a wedged tmux server
// silently killed a whole chat. See TMUX_TIMEOUT_MS.)

// 一次 tmux 往返描述所有活着的 pane: paneId → {cwd, 窗口名, pane pid}。boot 恢复要对
// 几百个绑定各问两次 (还活着吗 / cwd 在哪), 那是 2N 个 client 排在同一台 server
// 上; 换成一张快照, N 再大也只是一次。窗口名/pid 是绑定核对用的 (pane id 在 server
// 重启后会重编号、可能指到别人身上 —— 见 mirror-store 的 paneIdentityMatches)。
interface PaneMeta { cwd: string; window: string; pid: string }
export type PaneSnapshot = ReadonlyMap<string, PaneMeta>;

export const parsePaneList = (out: string): PaneSnapshot =>
  new Map(
    out.split("\n").flatMap((line) => {
      const [id, cwd = "", window = "", pid = ""] = line.trim().split("\t");
      return id?.startsWith("%") ? ([[id, { cwd, window, pid }]] as Array<[string, PaneMeta]>) : [];
    }),
  );

// Stable JSON: sort object keys recursively. Used to fingerprint a tool_use's
// `input` so the hook-side and the jsonl-side compute the same signature even
// when the model emits keys in arbitrary order.
const stableStringify = (v: unknown): string => {
  if (v === null || v === undefined) return JSON.stringify(v);
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
};
export const toolUseSig = (name: string, input: unknown): string => `${name}|${stableStringify(input)}`;
export const RECENT_SIGS_MAX = 64;

// macOS clipboard image inject. Claude Code's TUI handles Ctrl+V by reading the
// system clipboard for image data and attaching it as an image content block in
// the next user turn — no Read tool call, no permission prompt. To trigger that
// path we (a) put image bytes onto the clipboard with the right AppleScript
// pasteboard class, (b) send a literal C-v keystroke to the live tmux pane.
//
// Pasteboard class per source format:
//   .png         → «class PNGf»
//   .jpg/.jpeg   → JPEG picture
//   .gif         → «class GIFf»
//   .tiff/.tif   → «class TIFF»
// Anything else (webp/heic/...) we transcode to PNG via `sips` first; sips ships
// with macOS so no extra dep. Files are cached next to the original; cleanup is
// left to the inbox dir's regular eviction.
//
// 注入策略 —— JXA 主路径 + AppleScript 兜底：
//   codebuddy v2.72.0 的 release note 明确说"macOS 图片粘贴新增 JXA NSPasteboard
//   后备方案，兼容企业微信等第三方截图工具"——说明 codebuddy 的 TUI 在主路径
//   (AppleScript «class PNGf») 读不到图时，会走 JXA `$.NSPasteboard.generalPasteboard`
//   后备。我们显式用 JXA 写一份 `NSPasteboardTypePNG` flavor，保证 codebuddy 的
//   后备路径一定能读到；同时 `NSPasteboardTypePNG` 和 `«class PNGf»` 在系统层是
//   同一个 UTI (public.png)，Claude Code 的主路径读 JXA 写入的 flavor 也没问题。
//   JXA 失败（极少见，比如 AppKit 框架加载失败）才回退到纯 AppleScript。
const PB_CLASS_BY_EXT: Record<string, string> = {
  png: "«class PNGf»",
  jpg: "JPEG picture",
  jpeg: "JPEG picture",
  gif: "«class GIFf»",
  tif: "«class TIFF»",
  tiff: "«class TIFF»",
};

// Same no-unbounded-await rule as runTmux: this sits on the inject path (image
// pump), and `osascript` in particular can block indefinitely if macOS decides
// to raise an automation-permission prompt nobody is there to answer. 30s is
// generous for a sips transcode of a large screenshot.
const PROC_TIMEOUT_MS = 30_000;

const runProc = (cmd: string, args: string[]): Promise<{ ok: boolean; stderr: string }> =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    let settled = false;
    const finish = (r: { ok: boolean; stderr: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      finish({ ok: false, stderr: `${cmd} timeout after ${PROC_TIMEOUT_MS}ms` });
    }, PROC_TIMEOUT_MS);
    p.stderr?.on("data", (c: Buffer) => (err += c.toString("utf8")));
    p.on("error", (e) => finish({ ok: false, stderr: e.message }));
    p.on("close", (code) => finish({ ok: code === 0, stderr: err }));
  });

export const setMacClipboardImage = async (imgPath: string): Promise<{ ok: boolean; reason?: string }> => {
  const ext = (imgPath.split(".").pop() ?? "").toLowerCase();
  let pbClass = PB_CLASS_BY_EXT[ext];
  let pathToUse = imgPath;
  if (!pbClass) {
    // Transcode to PNG so AppleScript can pull it onto the pasteboard.
    const tmp = `${imgPath}.cb.png`;
    const r = await runProc("sips", ["-s", "format", "png", imgPath, "--out", tmp]);
    if (!r.ok) return { ok: false, reason: `sips ${ext}→png failed: ${r.stderr.slice(-200)}` };
    pathToUse = tmp;
    pbClass = "«class PNGf»";
  }
  // POSIX path quoting: backslash-escape `\` and `"` for both AppleScript and
  // JXA string literals (二者转义规则一致)。
  const escaped = pathToUse.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  // 主路径：JXA 直接写 NSPasteboardTypePNG。clearContents 后单 flavor 写入，
  // 同时覆盖 codebuddy v2.72.0 JXA 后备读路径和 Claude Code 主路径。
  // (public.png UTI 与 «class PNGf» 同一，Claude Code 读这份不会回归。)
  const jxa = [
    "ObjC.import('AppKit');",
    "const pb = $.NSPasteboard.generalPasteboard;",
    "pb.clearContents();",
    `const data = $.NSData.dataWithContentsOfFile("${escaped}");`,
    "if (data.isNil()) $.abort('read failed');",
    "pb.setData(data, forType: $.NSPasteboardTypePNG);",
  ].join(" ");
  const rJxa = await runProc("osascript", ["-l", "JavaScript", "-e", jxa]);
  if (rJxa.ok) return { ok: true };

  // 兜底：JXA 失败才回退纯 AppleScript（用原 pbClass，可能是 JPEG/GIF/TIFF，
  // 不强转 PNG —— 这条路径本来就是 Claude Code 历史验证过的）。
  const script = `set the clipboard to (read POSIX file "${escaped}" as ${pbClass})`;
  const rApple = await runProc("osascript", ["-e", script]);
  if (!rApple.ok) {
    return {
      ok: false,
      reason: `clipboard set failed: jxa=${rJxa.stderr.slice(-120)}; applescript=${rApple.stderr.slice(-120)}`,
    };
  }
  return { ok: true };
};

// Pane fingerprint for verifying paste/submit. `rows` controls how far back
// from the bottom to capture: a wide window (12) for paste-landed (lenient,
// catches wrapped content / hint lines), a narrow window (5) for input-box-
// cleared. The narrow window matters after `/clear`: the buffer is almost
// empty, so claude's echo of the just-submitted message sits directly above
// the input box and would otherwise re-trigger the fingerprint, falsely
// flagging "Enter not honored".
export const capturePaneTail = async (target: string, rows = 12): Promise<string> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-S", `-${rows}`]);
  return r.ok ? r.stdout : "";
};

// Trim slash-command stdout to the useful section. TUI panels prepend a run
// of leading whitespace / bar-chart glyph rows before the human-readable
// title; we anchor at the first title line and drop everything above. The
// anchors here are the known /context titles — extend when new commands
// route through this branch.
const SKILL_ANCHORS = ["Context Usage"];
export const anchorSkillOutput = (raw: string): string => {
  const lines = raw.split("\n");
  const idx = lines.findIndex((l) => SKILL_ANCHORS.some((a) => l.includes(a)));
  const sliced = idx >= 0 ? lines.slice(idx) : lines;
  return sliced.join("\n").replace(/^\s+|\s+$/g, "");
};

// How far back to capture when recovering a pre-card preamble. Preambles before
// AskUserQuestion/ExitPlanMode are short; 40 rows covers wrap + the pending
// tool/picker below it without dragging in the previous turn.
export const PANE_PREAMBLE_ROWS = 40;
const BULLET = "⏺"; // ⏺ — Claude Code's assistant/tool bullet
// Indented lines that are tool-execution summaries, not prose wrap. Filtered out
// when they sandwich between prose and the pending tool.
const TOOL_SUMMARY_RE =
  /^(⎿|… ?\+?\d|Ran |Read |Wrote |Edited |Listed |Searched |Found |Fetched |Called |Committed |Pushed |Pulled |Rebased |Staged |Updated )/u;
// After `⏺ `: a tool call (`Bash(…`) or a collapsed summary → not prose.
const isToolBullet = (afterBullet: string): boolean =>
  /^[A-Za-z_][\w.-]*\(/u.test(afterBullet) || TOOL_SUMMARY_RE.test(afterBullet);

// Pull the most recent assistant PROSE block out of a Claude Code TUI capture —
// the "why" that precedes a pending approval tool. CC renders prose as
// `⏺ <text>` + 2-space-indented wrapped lines; tool calls as `⏺ Name(…)` and
// summaries as indented `Ran…/Read…/⎿…`. Walk up from the bottom past the
// pending tool region to the last prose bullet, then collect its block.
// Best-effort: returns "" when nothing confident is found (caller sends the
// card alone — status-quo, no regression).
export const extractPaneAssistantTail = (pane: string): string => {
  const lines = pane.replace(/[\s﻿]+$/u, "").split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i]!;
    if (/^❯\s+\S/u.test(ln)) return ""; // a user-message echo above → no preamble between it and here
    // note: the empty input-box prompt (`❯ ` + NBSP, nothing after) is NOT a boundary — skip it
    if (ln.startsWith(BULLET + " ")) {
      if (!isToolBullet(ln.slice(2).trimStart())) { start = i; break; }
      // tool bullet (the gating tool) — keep scanning up for the prose above it
    }
  }
  if (start === -1) return "";
  const out: string[] = [lines[start]!.slice(2).trimStart()];
  for (let i = start + 1; i < lines.length; i++) {
    const ln = lines[i]!;
    if (ln.trim() === "") { out.push(""); continue; }
    if (ln.startsWith(BULLET)) break;        // next block starts
    if (!/^\s{2}\S/u.test(ln)) break;        // not a 2-space continuation
    if (/[│┌┐└┘├┤┬┴┼◯○●☐☑▪▸▹]/u.test(ln)) break; // picker/table chrome
    const body = ln.trimStart();
    if (TOOL_SUMMARY_RE.test(body)) continue; // sandwiched tool summary
    out.push(body);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  const text = out.join("\n").trim();
  return text.length >= 12 ? text : "";
};

// Is the pane sitting on a modal picker that would eat an injection?
//
// Deliberately NOT capturePaneTail: that one passes `-S -N`, which reaches
// into the scrollback. A confirm the user already answered lives in the
// scrollback forever, so a scrollback-inclusive capture would keep matching it
// long after the pane went back to accepting input — wedging the mirror shut
// permanently. Bare `-p` captures only what is currently on screen.
//
// Trim trailing blank rows so the bottom 15 rows locate the active picker.
// Keep the full current screen from that same capture for operation context;
// a second capture might already be a different invocation. -J joins terminal
// wraps without reading scrollback or dropping long command arguments.
export const detectModalPicker = async (target: string): Promise<ModalPaneVerdict & { screen: string }> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-J"]);
  if (!r.ok) return { modal: false, screen: "" };
  const lines = r.stdout.replace(/\s+$/u, "").split("\n");
  const screen = lines.join("\n");
  // Only the bottom picker may block input. Earlier completed pickers on the
  // current screen remain useful context, but must not look like a live modal.
  return { ...isModalPane(lines.slice(-15).join("\n")), screen };
};

// 按下确认框的第 index 号选项。Claude Code 的 picker 数字键即选即确认; CodeBuddy
// 的框数字键不一定生效, 且高亮可能停在别的选项上 (实测见过默认高亮在 "Yes, and
// don't ask again…" 上) —— 盲补 Enter 会把**高亮项**确认下去, 可能恰是那条放宽
// 权限的选项。所以补 Enter 前必须核对高亮就在目标项; 不在就用方向键挪过去、复核
// 后再按; 高亮读不出 / 挪不动 / 标题变了 (已是另一个框) 一律罢手, 交调用方兜底。
// 返回按完后的屏面 verdict, 由调用方裁决成败。
export const MODAL_PRESS_SETTLE_MS = 400;
export const MODAL_ARROW_SETTLE_MS = 150;
const highlightedIndex = (screen: string): number | undefined =>
  parseModalOptions(screen).find((o) => o.selected)?.index;
export const pressModalIndex = async (
  pane: string,
  before: ModalPaneVerdict & { screen: string },
  index: number,
  live: () => boolean = () => true,
): Promise<ModalPaneVerdict & { screen: string }> => {
  // 比的是「还是同一只框里的同一个调用」, 不是整屏原文: 屏上的进度行/计时/spinner
  // 每拍都在变, 拿原文比会让每一次多拍等待都判成「换了框」而停手 —— 按数字键本来
  // 就是在这同一只框里选的 (身份认不出时才退回整屏, 保持原来的保守口径)。
  const identityOf = (screen: string): string => modalCallFingerprint(screen) ?? modalFingerprint(screen);
  const fingerprint = identityOf(before.screen);
  const current = await detectModalPicker(pane);
  if (!live() || !current.modal || identityOf(current.screen) !== fingerprint) return current;
  await runTmux(["send-keys", "-t", pane, String(index)]);
  await sleep(MODAL_PRESS_SETTLE_MS);
  let after = await detectModalPicker(pane);
  if (!after.modal || identityOf(after.screen) !== fingerprint) return after;
  // 数字键没关掉框: 把高亮挪到目标项。guard 上限盖过任何确认框的选项数。
  for (let guard = 0; guard < 8; guard++) {
    if (!live()) return after;
    const cur = highlightedIndex(after.screen);
    if (cur === undefined || cur === index) break;
    await runTmux(["send-keys", "-t", pane, cur < index ? "Down" : "Up"]);
    await sleep(MODAL_ARROW_SETTLE_MS);
    after = await detectModalPicker(pane);
    if (!after.modal || identityOf(after.screen) !== fingerprint) return after;
  }
  if (!live() || highlightedIndex(after.screen) !== index) return after; // 核不准, 绝不盲按
  await runTmux(["send-keys", "-t", pane, "Enter"]);
  await sleep(MODAL_PRESS_SETTLE_MS);
  return detectModalPicker(pane);
};

// 「聊聊这个」收尾: 文本 inject 已把引导语贴进自定义文本行 (❯ N. <text>)。codebuddy
// 的 AskUserQuestion 面板把自定义行和 Submit 行做成两个独立行, 光标此刻停在自定义
// 行, 直接 Enter 只是在文本里换行, 提交不了。这里读屏确认 Submit 行已渲染
// (isAskqSubmitPage) → Down 落到 Submit 行 → Enter 收工 → 确认面板关闭 (!isModalPane)。
// 全程 bare `-p` (仅当前屏, 不碰 scrollback 里的旧面板残影)。最多重试
// ASKQ_CONFIRM_ENTERS 次, 仍在面板里则判失败, 交回上层告警兜底。
const ASKQ_CONFIRM_ENTERS = 3;
const ASKQ_CONFIRM_POLL_MS = 150;
const ASKQ_CONFIRM_STAGE_MS = 2500; // 每阶段 (到提交页 / 面板关闭) 的轮询上限
// 二次确认: 提交 Enter 后 codebuddy 还会立一个复核框 (自定义文本答案的确认),
// 需要再按 Enter。复核框布局未知、读屏解析不可靠, 采取「盲按一次 → 轮询面板
// 关闭 → 没关再按」的有界循环, 上限 ASKQ_SECONDARY_ENTERS 防失控。
const ASKQ_SECONDARY_ENTERS = 3;
export const confirmAskqSubmit = async (
  target: string,
  paneAlive: () => Promise<boolean>,
): Promise<{ ok: boolean; reason?: string }> => {
  const capture = async (): Promise<string> => {
    const r = await runTmux(["capture-pane", "-t", target, "-p"]);
    return r.ok ? r.stdout.replace(/\s+$/u, "") : "";
  };
  // 轮询到 pred 为真; 期间 pane 死了立即失败。
  const pollUntil = async (pred: (pane: string) => boolean, timeoutMs: number): Promise<boolean> => {
    const t0 = Date.now();
    for (;;) {
      if (!(await paneAlive())) return false;
      if (pred(await capture())) return true;
      if (Date.now() - t0 >= timeoutMs) return false;
      await sleep(ASKQ_CONFIRM_POLL_MS);
    }
  };
  const sendKey = (key: string) => runTmux(["send-keys", "-t", target, key]);

  for (let attempt = 0; attempt < ASKQ_CONFIRM_ENTERS; attempt++) {
    if (!(await paneAlive())) return { ok: false, reason: "pane_dead" };
    const cur = await capture();
    // 面板已经不在了 = 已成功收工。
    if (!isModalPane(cur).modal) return { ok: true };
    // 还没出现 Submit 行则等它渲染 (文本刚落下 / TUI 重绘)。
    if (!isAskqSubmitPage(cur) && !(await pollUntil(isAskqSubmitPage, ASKQ_CONFIRM_STAGE_MS))) {
      // 连 Submit 行都没有 —— 可能文本没落下, 兜底按一次 Enter 试推进。
      const e = await sendKey("Enter");
      if (!e.ok) return { ok: false, reason: `send-keys Enter: ${e.stderr.slice(-200) || e.code}` };
      continue;
    }
    // Submit 行已出现, 但光标停在自定义文本行 (❯ N. <text>) —— 面板结构是
    // 「自定义行 + 独立 Submit 行」, 直接 Enter 只会在自定义行换行。先 Down 落到
    // Submit 行, 再 Enter 收工。
    const d = await sendKey("Down");
    if (!d.ok) return { ok: false, reason: `send-keys Down: ${d.stderr.slice(-200) || d.code}` };
    await sleep(ASKQ_CONFIRM_POLL_MS); // 等光标移动重绘
    const e = await sendKey("Enter");
    if (!e.ok) return { ok: false, reason: `send-keys Enter: ${e.stderr.slice(-200) || e.code}` };
    if (await pollUntil((p) => !isModalPane(p).modal, ASKQ_CONFIRM_STAGE_MS)) return { ok: true };
    // 面板没关 → 多半是二次确认框立起来了: 补 Enter 直到关闭 (用户实测需要)。
    for (let s = 0; s < ASKQ_SECONDARY_ENTERS; s++) {
      const se = await sendKey("Enter");
      if (!se.ok) return { ok: false, reason: `send-keys Enter: ${se.stderr.slice(-200) || se.code}` };
      if (await pollUntil((p) => !isModalPane(p).modal, ASKQ_CONFIRM_STAGE_MS)) return { ok: true };
    }
  }
  return { ok: false, reason: "面板未在确认后关闭 (可能停在提交页/自定义行)" };
};

// Two fingerprints, derived from different ends of `text`:
//   headFp — first 8 non-ws chars; used for "did paste land" against a wide
//     window because long pastes wrap and the head sits near the top of the
//     input box, possibly outside a tight tail capture.
//   tailFp — last 8 non-ws chars; sits right above the cursor (bottom of the
//     input box). Used for "did input box clear" against a narrow window:
//     after Enter, claude echoes the user message ABOVE the input box, so a
//     wide capture stays "dirty" forever; a tight 5-row capture sees only
//     the input box itself, which DOES clear.
export const fingerprints = (text: string): { headFp: string; tailFp: string } => {
  const stripped = text.replace(/\s+/gu, "").trim();
  return { headFp: stripped.slice(0, 8), tailFp: stripped.slice(-8) };
};

// 输入框本体 = 两条 ruler 之间那几行, 首行以 `❯ `/`> ` 打头:
//
//   ────────────────────────
//   ❯ [Pasted text #1 +5 lines]
//   ────────────────────────
//     <cwd>            <status>
//
// 读整块、跟「贴之前」的快照比对, 判据就与文本内容无关了 —— 这恰恰是指纹法的
// 盲区: Claude Code 把多行粘贴折叠成 `[Pasted text #N +M lines]`, headFp/tailFp
// 双双不在屏上, 于是「没贴进去」被误判 → 盲目重贴 → 两份提示叠在一个输入框里
// (实测第三次粘贴渲染成 `…OMEGATAIL[Pasted text #2 +5 lines]`)。同一个盲区也让
// 回车后的「框清空了吗」永远立刻为真, 等于根本没校验过提交。
const BOX_RULER_RE = /^[\u2500-\u257F\u2014-]{8,}\s*$/u;
const BOX_PROMPT_RE = /^\s*[❯>]\s?/u;
/** 底 ruler 之下只该剩 cwd/模式两行状态; 多于此说明框到的不是输入框。 */
const BOX_FOOTER_ROWS = 6;

export interface InputBox {
  /** 布局没认出来 (非 Claude Code 系 TUI / 被模态框顶掉) —— 调用方须退回指纹法。 */
  known: boolean;
  body: string;
}
const UNKNOWN_BOX: InputBox = { known: false, body: "" };

export const parseInputBox = (cap: string, styledLayout = cap): InputBox => {
  // Codex has no rulers. Anchor the composer to its bottom shortcuts footer,
  // then use the LAST › prompt: earlier prompts belong to the transcript.
  // Requiring a status row and a blank separator avoids treating arbitrary
  // output containing › as editable input. Collapsed pastes remain visible
  // as a body change even though the original text fingerprints disappear.
  const styledLines = styledLayout.split("\n");
  const layout = styledLines.map((line) => line.replace(/\x1b\[[0-9;:]*m/gu, "").replace(OTHER_ESC_RE, ""));
  while (layout.length && !layout[layout.length - 1]!.trim()) layout.pop();
  const footer = layout.length - 1;
  // A populated Codex composer replaces shortcuts with "tab to queue message"
  // and may have no background SGR. Its footer still anchors the editable box;
  // missing it sends collapsed pastes through the 15s late-landing window.
  const inputHint = /(?:^|\s)(?:\? for shortcuts|tab to queue message)(?:\s|$)/u.test(layout[footer] ?? "");
  // Idle Codex hides the left hint after a paste but keeps a right-aligned
  // warnings footer. Its middle dot is not the status row's separator.
  const warnings = /^\s*⚠\s*\d+\s+warnings?\s*·\s*f2 to view\s*$/u.test(layout[footer] ?? "");
  // --no-alt-screen 的 composer 没有背景 SGR; warnings footer 在原生 status 下方,
  // 所以先按底部 footer 定位 status, 再校验 Context + cwd。warning 自身的 · 不可信。
  let status = inputHint || warnings ? footer - 1 : footer;
  while (status >= 0 && !layout[status]!.trim()) status--;
  const inlineStatus = status >= 0
    && /\bContext\s+\d+%\s+used\b/u.test(layout[status] ?? "")
    && /·\s+(?:\/|~\/)/u.test(layout[status] ?? "");
  if (inputHint || warnings || (layout[footer] ?? "").includes("·")) {
    if (status >= 0 && footer - status <= BOX_FOOTER_ROWS && layout[status]!.includes("·") && status > 0 && !layout[status - 1]!.trim()) {
      let prompt = status - 2;
      // Only contiguous, indented continuation rows belong to this composer.
      // Crossing a blank/output row can otherwise select a historical user
      // prompt (which may carry the same background SGR as the live box).
      while (prompt >= 0 && /^\s{2,}\S/u.test(layout[prompt]!)) prompt--;
      if (prompt >= 0 && /^›(?:\s|$)/u.test(layout[prompt]!)
        && (prompt === 0 || !layout[prompt - 1]!.trim())
        && (inputHint || inlineStatus || /\x1b\[[0-9;:]*48[;:]/u.test(styledLines[prompt]!))) {
        const body = dropDim(styledLines.slice(prompt, status).join("\n"))
          .replace(/^\s*›\s?/u, "").replace(/[\s\u200b\ufeff]+/gu, " ").trim();
        return { known: true, body };
      }
    }
  }
  // Dim is presentation, not layout: removing it before locating rulers also
  // removes dim borders/prompts, leaving collapsed pastes unverifiable.
  const rulers = layout.reduce<number[]>((acc, l, i) => (BOX_RULER_RE.test(l) ? [...acc, i] : acc), []);
  const bottom = rulers[rulers.length - 1];
  const top = rulers[rulers.length - 2];
  if (top === undefined || bottom === undefined || bottom - top < 1) return UNKNOWN_BOX;
  if (layout.length - bottom > BOX_FOOTER_ROWS) return UNKNOWN_BOX;
  const rows = layout.slice(top + 1, bottom);
  if (!rows.length || !BOX_PROMPT_RE.test(rows[0]!)) return UNKNOWN_BOX;
  const body = dropDim(styledLines.slice(top + 1, bottom).join("\n"))
    .replace(BOX_PROMPT_RE, "").replace(/[\s\u200b\ufeff]+/gu, " ").trim();
  return { known: true, body };
};

// CodeBuddy 忙时回车不落盘: 那句挂进输入框上方的待发队列, 一条一行
//   Messages to be submitted after next tool call (…)
//    ↳ <整段压成一行, 过长以 … 截断>
// 直到出队才写进 transcript —— 这期间「框清空了、transcript 里没有」是正常的排队态, 不是丢了。
const QUEUED_ROW_RE = /^\s*↳\s?(.+)$/u;
const QUEUED_HEAD_CHARS = 24;
/** 队列里有几行是这段文本 (按去空白后的开头比对; 截断的行只比它露出的那截)。 */
export const queuedCopies = (cap: string, text: string): number => {
  const head = text.replace(/\s+/gu, "").slice(0, QUEUED_HEAD_CHARS);
  if (!head) return 0;
  return cap.split("\n")
    .map((l) => QUEUED_ROW_RE.exec(l)?.[1]?.replace(/\s+/gu, "").replace(/…$/u, "") ?? "")
    .filter((row) => row.length >= Math.min(8, head.length) && (row.startsWith(head) || head.startsWith(row)))
    .length;
};

// 空框里的灰字不是输入: 幽灵提示 (`Try "…"`) 和 CC 预测的下一句 (prompt suggestion,
// 回车不采纳) 都以 SGR 2 (dim) 渲染。纯文本 capture 看不出区别 —— 预测句
// `commit 这次改动…` 曾让一条 `commit` 被判成「已在框里」, 于是没贴, 只按了三下
// 空回车, 消息就此消失。所以框一律带样式读, dim 段整段丢掉, 其余转义剥净。
const SGR_SPLIT_RE = /\x1b\[([0-9;:]*)m/u;
const OTHER_ESC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/gu;

/** 一段 SGR 参数走完后 dim 的开关; 38/48/58 的颜色参数整段跳过, 免得 `38;5;2` 里的 2 被当成 dim。 */
const dimAfter = (dim: boolean, ps: readonly string[]): boolean => {
  if (!ps.length) return dim;
  const [p, ...rest] = ps;
  if (p === "38" || p === "48" || p === "58") return dimAfter(dim, rest[0] === "5" ? rest.slice(2) : rest[0] === "2" ? rest.slice(4) : rest);
  return dimAfter(p === "" || p === "0" || p === "22" ? false : p === "2" ? true : dim, rest);
};

export const dropDim = (styled: string): string => {
  // split 带捕获组: 偶数位是正文, 奇数位是 SGR 参数。
  const parts = styled.split(new RegExp(SGR_SPLIT_RE, "gu"));
  return parts
    .reduce<{ dim: boolean; out: string }>(
      (acc, part, i) => (i % 2 ? { ...acc, dim: dimAfter(acc.dim, part.split(/[;:]/u)) } : acc.dim ? acc : { ...acc, out: acc.out + part }),
      { dim: false, out: "" },
    )
    .out.replace(OTHER_ESC_RE, "");
};

export const captureUndimmed = async (target: string, rows: number): Promise<string> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-e", "-S", `-${rows}`]);
  // Negative -S includes scrollback plus the entire visible pane, not its
  // last N rows. Crop before removing dim text so row boundaries survive.
  return r.ok ? dropDim(r.stdout.replace(/\n$/u, "").split("\n").slice(-rows).join("\n")) : "";
};

// 24 行足够容纳展开后的多行粘贴 (折叠态只占一行)。
export const readPaneInput = async (target: string): Promise<{ cap: string; box: InputBox }> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-e", "-S", "-24"]);
  const raw = r.ok ? r.stdout : "";
  const cap = dropDim(raw);
  return { cap, box: parseInputBox(cap, raw) };
};
export const readInputBox = async (target: string): Promise<InputBox> => (await readPaneInput(target)).box;

// ── 注入门控的会话证人 (corps-session) ──────────────────────────────
// 能从会话自己写的 json 读到的判据, 就不读 pane: 就绪看注册表的 status, 提交看
// 注册表的 busy 翻转或 jsonl 里新落的那一行。输入框里「贴进去没有」是唯一只有
// pane 知道的事 (未提交的输入不落任何盘), 那一段仍旧 capture。

const SHELL_RE = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh)$/;
/** pane 前台是个 shell = 里面的 AI 会话已经退出 (或从没起来)。只读 tmux 元数据, 不读屏。 */
export const paneRunsShell = async (target: string): Promise<boolean> => {
  const r = await runTmux(["display-message", "-p", "-t", target, "#{pane_current_command}"]);
  return r.ok && SHELL_RE.test(r.stdout.trim());
};

/** 没有绑定时 injectText 的判词。gone = 「重试也贴不进去」(会话真没了): 只有既没有绑定、
 *  也不在出生窗口时才算。出生窗口 (newSession / cloneSession 还没 attach) 里稍后就有绑定,
 *  报 gone 会让 room 泵给提问者写一条假的「没有会话 (已被结束)」—— 新群引导现场踩过。 */
export const unattachedVerdict = (hasBinding: boolean, birthing: boolean): { ok: false; retryable: true; reason: string; gone?: true } =>
  ({ ok: false, retryable: true, reason: "no mirror attached for target", ...(hasBinding || birthing ? {} : { gone: true as const }) });

/** pane 还在吗 —— 三态。tmux 明确报「没有这个 pane / 没有 server」才算 `gone`; 超时
 *  (server 卡住) 和「问不出来」一律 `unknown`。把后者当 `gone` 就会凭空重生一个 pane ——
 *  而重生要换掉整个会话, 代价远大于「这一条晚一点到」: 2026-10-14 实测 7 分钟内重生 3 次,
 *  每次都是 display-message 超时被当成 pane 死了。 */
type PaneLiveness = "alive" | "gone" | "unknown";
export const paneLiveness = async (paneId: string): Promise<PaneLiveness> => {
  if (!paneId) return "gone";
  const r = await runTmux(["display-message", "-p", "-t", paneId, "#{pane_id}"]);
  if (r.timedOut || r.code === null) return "unknown";
  if (r.code === 0) {
    const out = r.stdout.trim();
    if (out === paneId) return "alive";
    // tmux 3.6a 实测 (2026-11-19): 解析不到的目标仍退 0, 只把格式串展开成空, 而旧版报
    // "can't find pane" 退 1。活着的 pane 上 #{pane_id} 永远有值 —— 空回答 = 没这个
    // pane, 回了别的 id 才是「问不出定论」。判成 unknown 会让死 pane 永远不重生。
    return out ? "unknown" : "gone";
  }
  return "gone"; // "can't find pane: %N" / "no server running" —— 两条都等于它没了
};

/** 现查一块 pane 的窗口名 + shell pid (restore 的懒路径; boot 走 list-panes 快照)。
 *  空输出 = 问不出来 (死 pane / 解析不到) → undefined, 调用方按「对不上」处理。 */
export const paneIdentityOf = async (paneId: string): Promise<{ window: string; pid: string } | undefined> => {
  const r = await runTmux(["display-message", "-p", "-t", paneId, "#{window_name}\t#{pane_pid}"]);
  if (!r.ok) return undefined;
  const [window = "", pid = ""] = r.stdout.trim().split("\t");
  return window && pid ? { window, pid } : undefined;
};

/** 沿 ps 快照从某个 pid 往下找「会话注册表登记过、进程还活着」的那个 pid。注册表没有
 *  `tmux` 字段的后端 (codebuddy) 只能这样把 pane 和进程对上: pane_pid 是 shell, CLI 是
 *  它的子孙。认不出返回 undefined。 */
export const registeredPidUnder = (root: number, livePids: ReadonlySet<number>, kids: ReadonlyMap<number, number[]>): number | undefined => {
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const p = stack.pop() ?? 0;
    if (!p || seen.has(p)) continue;
    if (livePids.has(p)) return p;
    seen.add(p);
    for (const k of kids.get(p) ?? []) stack.push(k);
  }
  return undefined;
};

/** codebuddy 交互进程的 remote-control 端口 (注册表 `sessions/<pid>.json` 里的 url)。
 *  注册行没有 tmux/status, 但它带每个进程自己的 HTTP 服务地址 —— 端口按 pid 一份,
 *  所以从端口问出来的答案能落到具体 pane 上。 */
export const codebuddyEndpointOf = (homeDir: string, pid: number): string | undefined => {
  const row = sessionOfPid(homeDir, pid);
  return row?.endpoint ? row.endpoint.replace(/\/+$/u, "") : undefined;
};

/** 这个 codebuddy 进程此刻在写哪份转录 —— 只有它自己说得准。
 *  注册表的 sessionId 是进程启动时那一个, /clear 之后**不更新** (2026-10-28 实测 2.172.1:
 *  连清两次仍报最初那个 id), 所以一切拿注册表比对会话的做法对 codebuddy 都是错的。
 *  `GET /api/v1/sessions/live` (头 x-codebuddy-request 必须存在, 值随意) 才是每进程的真话:
 *  /clear 提交后约 1.2s 翻成新 sid, 同时同目录多出一份 `<newSid>.jsonl`。
 *  端点不答 / 这个版本没有这条路由 → undefined; 调用方据此拒绝清空, 绝不猜。 */
export const codebuddyLiveSid = async (endpoint: string): Promise<string | undefined> => {
  try {
    const res = await fetch(`${endpoint}/api/v1/sessions/live`, {
      headers: { "x-codebuddy-request": "corps" },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    const body = await res.json() as { data?: { sessionId?: unknown } };
    const sid = body.data?.sessionId;
    return typeof sid === "string" && sid ? sid : undefined;
  } catch { return undefined; }
};

export const panePidOf = async (paneId: string): Promise<number> => {
  const r = await runTmux(["display-message", "-p", "-t", paneId, "#{pane_pid}"]);
  return r.ok ? Number(r.stdout.trim()) || 0 : 0;
};

/** pane 里有没有活着的 CLI 会话进程。注册表带 `tmux` 字段的后端按 pane 直接认; codebuddy
 *  不写那个字段, 只能沿 pane 的进程树找到注册表登记过的 pid。
 *  **它只证明「里面有活的 CLI」, 不证明「里面是哪份转录」** —— codebuddy 的注册行里
 *  sessionId 是续接链的根, 会话换过 sid 之后不更新 (2026-10-14 实测: pid 84679 报
 *  3d51b76b, 而那个进程实际在写 01a13ae5)。要认会话得另找权威来源, 别拿这个 sid 用。 */
const paneHasLiveSession = async (paneId: string, homeDir: string, panePid?: number, ps?: PsSnap): Promise<boolean> => {
  if (sessionOnPane(homeDir, paneId)) return true;
  const root = panePid ?? (await panePidOf(paneId));
  if (!root) return false;
  const snapshot = ps ?? (await psSnap());
  // Codex runs under a foreground bash wrapper and has no Claude registry.
  const codexPids = codexSessionForPane(paneId)
    ? [...snapshot.commands].filter(([, command]) => basename(command) === "codex").map(([pid]) => pid)
    : [];
  return registeredPidUnder(root, new Set([...liveSessionPids(homeDir), ...codexPids]), snapshot.kids) !== undefined;
};

type PaneProbe = { state: PaneLiveness | "shell" | "session" };
/** 注入前问 pane 一句话: 还在吗 / 里面还有 AI 会话吗。
 *  `unknown` 必须由调用方按「不知道」处理 —— 不许当 pane 死了去重生。 */
/** A resume respawn whose transcript is gone can only die at the CLI's
 *  "No conversation found" — after opening a pane, which, as the shared
 *  session's lone window, takes the whole `corps` session down with it. The
 *  binding is kept on purpose (f113e25: only a human /new replaces a session),
 *  so every retry would replay that; answer it here instead, non-retryable.
 *  Codex rollouts are prepared by its own app-server, not resumed by path. */
export const resumeTranscriptMissing = (jsonlPath: string, cli: string): string | undefined =>
  cli !== "codex" && jsonlPath && !existsSync(jsonlPath)
    ? `会话转录已不存在 (${basename(jsonlPath)}), 无法 resume; 发 /new 开新会话`
    : undefined;

export const probePane = async (paneId: string, jsonlPath: string): Promise<PaneProbe> => {
  const live = await paneLiveness(paneId);
  if (live !== "alive") return { state: live };
  if (await paneHasLiveSession(paneId, backendForPath(jsonlPath).homeDir)) return { state: "session" };
  // 认不出会话进程 (注册表缺席 / 进程不在 tmux 里记的行) 不能被当成会话不在: 只有前台确实
  // 退回 shell 才判否。而这一次探问自己也可能是超时 —— 那仍旧只能算 unknown。
  const cmd = await runTmux(["display-message", "-p", "-t", paneId, "#{pane_current_command}"]);
  if (cmd.timedOut || !cmd.ok) return { state: "unknown" };
  return SHELL_RE.test(cmd.stdout.trim()) ? { state: "shell" } : { state: "session" };
};

/** respawn 起来新 pane 之后收掉旧的: 旧 pane 的 CLI 已退回 shell (probe `shell`) 而绑定已改指
 *  新 pane, 没人再认领这具空壳 —— 不收的话每次重生泄漏一个 pty, 崩退循环里很快占满本机
 *  (僵尸回收要等 6h 空闲)。只收带 `@corps_managed` (或旧代 `@wezard_managed`) 且前台仍是 shell 的: 用户手开的 pane、
 *  又被人用起来的 pane 都不碰。 */
export const retireShellPane = async (pane: string): Promise<void> => {
  if (!pane) return;
  const r = await runTmux(["display-message", "-p", "-t", pane, `${PANE_MARK_FORMAT}\t#{pane_current_command}`]);
  const [managed = "", cmd = ""] = r.ok ? r.stdout.trim().split("\t") : [];
  if (managed === "1" && SHELL_RE.test(cmd)) await runTmux(["kill-pane", "-t", pane]);
};

// Recover only an exact SessionStart transcript match; a shared cwd is not identity.
export const codexPaneForTranscript = async (jsonlPath: string): Promise<string> => {
  if (backendForPath(jsonlPath).name !== "codex") return "";
  const panes = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
  if (!panes.ok) return "";
  for (const pane of panes.stdout.trim().split("\n")) {
    if (codexSessionForPane(pane)?.jsonlPath === jsonlPath && (await probePane(pane, jsonlPath)).state === "session") return pane;
  }
  return "";
};

/** 注册表没有 tmux 字段的后端 (codebuddy): pane 里住着谁只能沿 pane 的进程树往下找
 *  注册表登记过、还活着的 pid。冷 pane 的注册行晚于进程出生, `waitMs` 内轮询。 */
export const hostPidOnPane = async (target: string, homeDir: string, waitMs: number): Promise<number | undefined> => {
  const deadline = Date.now() + waitMs;
  const probe = async (): Promise<number | undefined> => {
    const r = await runTmux(["display-message", "-p", "-t", target, "#{pane_pid}"]);
    const root = r.ok ? Number(r.stdout.trim()) : 0;
    if (!root) return undefined;
    const reg = liveSessionPids(homeDir);
    const { kids } = await psSnap();
    return registeredPidUnder(root, reg, kids);
  };
  const poll = async (): Promise<number | undefined> => {
    const pid = await probe();
    if (pid || Date.now() >= deadline) return pid;
    await sleep(300);
    return poll();
  };
  return poll();
};

export const SESSION_READY_TIMEOUT_MS = 15_000;
/** 冷 pane 等注册表报 idle (会话建好、输入框等人); 热 pane 只核一次会话还在 —— 忙也照贴,
 *  CC 会把它排进队列。等不到 idle 不算失败 (贴后校验会兜), 前台退回 shell 才算:
 *  往 shell 里贴 = 把用户的话当命令执行。 */
export const awaitSession = async (target: string, homeDir: string, fresh: boolean, log: Logger): Promise<{ ok: true; live?: LiveSession } | { ok: false; reason: string }> => {
  if (!hasRegistry(homeDir)) return { ok: true };
  const deadline = Date.now() + (fresh ? SESSION_READY_TIMEOUT_MS : 0);
  const poll = async (): Promise<LiveSession | undefined> => {
    const s = sessionOnPane(homeDir, target);
    if ((s && (!fresh || s.status === "idle")) || Date.now() >= deadline) return s;
    await sleep(200);
    return poll();
  };
  const live = await poll();
  if (live) {
    if (fresh && live.status !== "idle") log.warn({ target, status: live.status }, "mirror inject: 会话未报 idle, 按贴后校验兜底继续");
    return { ok: true, live };
  }
  if (await paneRunsShell(target)) {
    log.warn({ target }, "mirror inject: pane 前台是 shell, AI 会话不在, 拒绝注入");
    return { ok: false, reason: "目标 pane 里的 AI 会话已退出 (前台是 shell), 消息未送达。重发即会在新 pane 里恢复该会话。" };
  }
  return { ok: true };
};

export interface SubmitWitness {
  /** 贴之前会话的 status; "" = 注册表不认识 (此时 submitted 恒为 false, 全靠 pane)。 */
  status: string;
  /** 这段文本已被会话收下: 注册表 idle→busy 翻转在 `enterAt` 之后, 或 jsonl 落了带探针的提交。 */
  submitted: (probe: string, since: number, enterAt: number) => boolean;
  submittedEvent: (eventId: string, since: number) => boolean;
}
export const NO_WITNESS: SubmitWitness = { status: "", submitted: () => false, submittedEvent: () => false };

/** 贴之前给会话可能落盘的 jsonl 打书签: 绑定的那份, 加上注册表报的当前 sid 那份
 *  (resume / fork 会换 sid)。提交后 sid 若又变了, 新文件从 0 读 —— 时间门挡掉 fork 里的旧话。 */
export const witnessFor = (target: string, homeDir: string, jsonlPath: string, live: LiveSession | undefined, actualTranscript?: string): SubmitWitness => {
  const dir = dirname(jsonlPath);
  const marks = new Map<string, TranscriptMark>(
    [...new Set([jsonlPath, actualTranscript, ...(live ? [join(dir, `${live.sessionId}.jsonl`)] : [])].filter((p): p is string => !!p))]
      .map((p) => [p, markTranscript(p)] as const),
  );
  return {
    status: live?.status ?? "",
    submitted: (probe, since, enterAt) => {
      const now = sessionOnPane(homeDir, target);
      if (live && now && live.status !== "busy" && now.status === "busy" && now.statusUpdatedAt >= enterAt) return true;
      const p = now && join(dir, `${now.sessionId}.jsonl`);
      if (p && !marks.has(p)) marks.set(p, { path: p, offset: 0 });
      return submittedSince([...marks.values()], probe, since);
    },
    submittedEvent: (eventId, since) => submittedEventSince([...marks.values()], eventId, since),
  };
};

/** ps 的 `etime` ([[dd-]hh:]mm:ss) → 秒; 认不出 = NaN。 */
const etimeSec = (s: string): number => {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  if (!m) return Number.NaN;
  const [d = 0, h = 0, mi = 0, se = 0] = m.slice(1).map((x) => Number(x ?? 0));
  return ((d * 24 + h) * 60 + mi) * 60 + se;
};
/** `ps -axo pid,ppid,etime` 快照: parent→children 表 + 每个进程的已运行秒数。
 *  pane_pid 是 shell, CLI 是它的子孙, 「pane 里住着活会话吗」要沿进程树往下认;
 *  etimes 给孤儿宽限用 —— codebuddy 的 TUI 空闲也持续重绘, window_activity 永远是
 *  「刚动过」, 只有进程年龄分得清「刚 spawn 还没 attach」和「攒了几周的尸体」。
 *  用 `etime` 不用 `etimes`: macOS 的 BSD ps 没有 etimes (`keyword not found`, 整表空,
 *  宽限随之失效、新生 pane 生出就被当孤儿杀), etime 是 BSD/GNU 都认的。
 *  ps 失败 = 空表, 孤儿判定随之全 miss: 认不出就不收, 永远朝不杀的方向失败。 */
interface PsSnap { kids: Map<number, number[]>; etimes: Map<number, number>; commands: Map<number, string> }
export const psSnap = (): Promise<PsSnap> =>
  new Promise((resolve) => {
    const p = spawn("ps", ["-axo", "pid=,ppid=,etime=,comm="], { env: { ...process.env, PATH: augmentedPath(process.env.PATH) }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const done = (): void => {
      const kids = new Map<number, number[]>();
      const etimes = new Map<number, number>();
      const commands = new Map<number, string>();
      for (const line of out.split("\n")) {
        const [pidS = "", ppidS = "", etS = "", ...command] = line.trim().split(/\s+/);
        const pid = Number(pidS), ppid = Number(ppidS), et = etimeSec(etS);
        if (!pid || !ppid) continue;
        commands.set(pid, command.join(" "));
        const arr = kids.get(ppid);
        if (arr) arr.push(pid); else kids.set(ppid, [pid]);
        if (!Number.isNaN(et)) etimes.set(pid, et);
      }
      resolve({ kids, etimes, commands });
    };
    p.on("close", done);
    p.on("error", () => resolve({ kids: new Map(), etimes: new Map(), commands: new Map() }));
  });