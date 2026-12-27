// 注入: tmux 贴入 / spawn --resume / 分发 + 每会话串行队列。mirror-bridge.ts 迁出的模块级代码, 逐字搬家 (docs/design/architecture-target.md §4 步 1)。
import { codexSessionForPane } from "../../shared/codex.js";
import { codexHookLaunchArgs, codexHookCommand } from "../../shared/codex-hooks.js";
import { fileURLToPath } from "node:url";
import { envFor, envOf } from "../../shared/home.js";
import { spawn } from "node:child_process";
import { pasteTmuxBuffer } from "../tmux-buffer.js";
import { openSync, readSync, closeSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import type { Logger } from "pino";
import { daemonSocketPath } from "../../shared/daemon-addr.js";
import { expandHome } from "../../shared/paths.js";
import { augmentedPath } from "../../shared/exec-path.js";
import { sleep } from "../../shared/std.js";
import { withImageClipboard, pasteVerifiedImage } from "../image-input.js";
import { withPaneInput } from "../pane-input.js";
import { backendForPath, type CliBackend } from "../../shared/cli-backends.js";
import { runTmux } from "../spawn-tmux.js";
import { prepareSessionHooks, sessionHookArgs } from "../../shared/session-hooks.js";
import { prepareSessionSkills, sessionSkillArgs } from "../../shared/session-skills.js";
import { hasRegistry, markTranscript, probeOf, sessionOfPid, sessionOnPane, submittedEventSince } from "../corps-session.js";
import { type InputIdentity, type DispatchGuard, type PhysicalInputGuard, type InjectResult, type InjectArgs, setMacClipboardImage, detectModalPicker, fingerprints, type InputBox, queuedCopies, captureUndimmed, readPaneInput, readInputBox, hostPidOnPane, SESSION_READY_TIMEOUT_MS, awaitSession, type SubmitWitness, NO_WITNESS, witnessFor } from "./pane-io.js";

// Self-verifying inject. The cold-spawn race we guard against: paste lands
// but the trailing Enter is eaten while the TUI is still initializing, so
// the prompt sits typed-but-unsent. 校验策略见 injectViaTmuxText —— 以输入框
// 整块为判据, 粘贴只在「确凿看见框仍是空的」时才重来。
const injectViaTmux = async (target: string, text: string, images: string[], log: Logger, freshSpawn: boolean, backend: CliBackend, jsonlPath: string, bypassModalGuard = false, guard?: DispatchGuard, eventId?: string, expectedSessionId?: string, physicalGuard?: PhysicalInputGuard): Promise<InjectResult> => {
  const backendName = backend.name;
  log.info({ target, eventId, len: text.length, images: images.length, freshSpawn, backendName }, "mirror inject (tmux)");

  // 就绪门: pane 里得真有一个进入了交互态的 AI 会话, 才轮得到贴。先于 modal guard ——
  // 这一步只读注册表, 会话都不在时也就不必去 capture pane 找对话框了。
  const gate = await awaitSession(target, backend.homeDir, freshSpawn, log);
  if (!gate.ok) return gate;
  const tmuxRegistry = hasRegistry(backend.homeDir);
  const eventNeedsIdentity = !!eventId && !text.trimStart().startsWith("/");
  // codebuddy 的注册行有 pid/sessionId 却没有 tmux, 而且 sessionId 在会话内换 sid
  // (handoff / 续接) 后不更新 —— 只能证明「pane 里住着一个活的 CLI 进程」, 收件的
  // 会话以 mirror 自己绑定的那份为准 (expectedSessionId / jsonlPath)。
  const hostPid = !tmuxRegistry && backendName !== "codex" && eventNeedsIdentity
    ? await hostPidOnPane(target, backend.homeDir, freshSpawn ? SESSION_READY_TIMEOUT_MS : 0)
    : undefined;
  const paneIdentity = (): InputIdentity | undefined => {
    // A readable live-session registry is the physical pane authority. Codex's
    // SessionStart map is the fallback on installations without that registry.
    if (tmuxRegistry) {
      const session = sessionOnPane(backend.homeDir, target);
      return session ? { sessionId: session.sessionId, transcript: join(dirname(jsonlPath), `${session.sessionId}.jsonl`) } : undefined;
    }
    if (backendName === "codex") {
      const session = codexSessionForPane(target);
      return session ? { sessionId: session.sessionId, transcript: session.jsonlPath } : undefined;
    }
    if (hostPid && sessionOfPid(backend.homeDir, hostPid)) {
      const sessionId = expectedSessionId || basename(jsonlPath, ".jsonl");
      return { sessionId, transcript: jsonlPath };
    }
    return undefined;
  };
  const observedIdentity = paneIdentity();
  if (eventNeedsIdentity && (!observedIdentity?.sessionId || !observedIdentity.transcript)) {
    const reason = backendName === "codebuddy"
      ? "CodeBuddy pane hosts no live registered CLI process; refusing event injection before input exposure"
      : backendName === "codex"
        ? "Codex SessionStart pane identity is unavailable; refusing event injection before input exposure"
        : "Claude pane session identity is unavailable; refusing event injection before input exposure because the receiving session/transcript cannot be verified";
    return { ok: false, retryable: true, reason };
  }
  const initialIdentity = observedIdentity ?? (gate.live
    ? { sessionId: gate.live.sessionId, transcript: join(dirname(jsonlPath), `${gate.live.sessionId}.jsonl`) }
    : { transcript: jsonlPath });
  const witness = witnessFor(target, backend.homeDir, jsonlPath, gate.live, initialIdentity.transcript);
  let guardFailureReason = "dispatch guard rejected input";
  let inputGuardRejected = false;
  const boundGuard: DispatchGuard = (phase) => {
    // Resolve again at each physical paste/submit boundary. The mapping can
    // change after awaitSession or while an image is being staged.
    const current = paneIdentity();
    if (eventNeedsIdentity && (!current?.sessionId || !current.transcript)) {
      guardFailureReason = "receiving pane session identity became unavailable before input";
      inputGuardRejected = true;
      return false;
    }
    if (!current) return !eventNeedsIdentity && (!guard || guard(phase, { transcript: jsonlPath }));
    if (current.sessionId !== initialIdentity.sessionId || current.transcript !== initialIdentity.transcript) {
      guardFailureReason = "receiving pane session changed before input; refusing to attach event to a different session";
      inputGuardRejected = true;
      return false;
    }
    if (expectedSessionId && current.sessionId && current.sessionId !== expectedSessionId) {
      guardFailureReason = "receiving pane session no longer matches the queued event target";
      inputGuardRejected = true;
      return false;
    }
    const allowed = !guard || guard(phase, current);
    if (!allowed) {
      guardFailureReason = "dispatch guard withdrew permission before input";
      inputGuardRejected = true;
    }
    return allowed;
  };

  // Never type into a modal picker (see detectModalPicker). Checked before the
  // image pump too — a C-v into a picker is just as destructive as a paste.
  // 必须在按后端分流之前: 每个后端都有自己的原生确认框, 往任何一个里打字都会
  // 替用户点掉框并吞掉这条消息。放到 codebuddy 早退之后就等于只保护了 claude。
  // Escape hatch: CORPS_MODAL_GUARD=0, in case a future TUI layout trips it.
  // askq「聊聊这个」的 text 动作带 bypassModalGuard —— 贴入目标就是这只面板。
  if (envOf("CORPS_MODAL_GUARD") !== "0" && !bypassModalGuard) {
    const modal = await detectModalPicker(target);
    if (modal.modal) {
      log.warn({ target, title: modal.title, backendName }, "mirror inject: modal picker on pane, refusing to inject");
      const what = modal.title ? `「${modal.title}」` : "原生确认框";
      return {
        ok: false, modal: true,
        reason: `目标会话停在 CLI ${what} 等待确认,消息未送达。`
          + `(强行注入会替你点掉确认框并吞掉这条消息)`
          + `请到 tmux 里处理该确认框,或发 /stop 取消当前操作后重发。`,
      };
    }
  }

  // 图片注入策略按后端分流：
  //   claude / claude-internal —— 走 macOS 剪贴板 + Ctrl+V，TUI 收到 \x16 后
  //     直接读系统剪贴板的 PNGf flavor，附加为 image content block。
  //   codebuddy —— 它的 TUI 在 TMUX 环境下收到 C-v 后会先调
  //     syncTmuxToSystemClipboard()（执行 `tmux save-buffer - | pbcopy`），
  //     这会用 tmux buffer 的文本内容覆盖系统剪贴板，把 daemon 刚写入的
  //     PNGf flavor 冲掉（pbcopy 只写 public.utf8-plain-text，NSImage 读不到）。
  //     所以 codebuddy 走 C-v 必然失败 —— 改走 @<path> 文本提及，让 LLM
  //     调 Read 工具读图（Read 支持图片，见 codebuddy tools-reference.md）。
  //     v2.52.4 之后 @<path> 不自动转 image block，但 LLM 看到路径会 Read。
  // dispatch 已对 codebuddy 把 refs 合进 text (images 传空), 这里的
  // withImageRefs 是其它调用方直传 images 时的兜底 —— 幂等, 不会贴两份。
  if (backendName === "codebuddy") {
    return injectViaTmuxText(target, withImageRefs(text, images), log, freshSpawn, witness, boundGuard, eventId, bypassModalGuard, physicalGuard);
  }

  // Pump images first via clipboard+C-v so each one is attached as a separate
  // image content block. Each C-v needs a brief settle for Claude Code's TUI
  // to read the clipboard before the next overwrite. Fresh spawn extends.
  const IMG_SETTLE_MS = freshSpawn ? 700 : 350;
  let imagePasteMayHaveExposed = false;
  const pumped = images.length ? await withImageClipboard(async () => {
    for (const imgPath of images) {
      const paste = async (): Promise<{ ok: boolean; reason?: string }> => {
        const cb = await setMacClipboardImage(imgPath);
        if (!cb.ok) return cb;
        if (!boundGuard("paste")) return { ok: false, reason: guardFailureReason };
        // Once send-keys starts, a failed client result cannot prove C-v was
        // not delivered; preserve uncertainty to prevent duplicate attachments.
        imagePasteMayHaveExposed = true;
        const cv = await runTmux(["send-keys", "-t", target, "C-v"]);
        return cv.ok ? { ok: true } : { ok: false, reason: `tmux send-keys C-v failed: ${cv.stderr.slice(-200)}` };
      };
      // Cold Codex can ignore C-v before its composer exists. Do not submit
      // the text until the composer proves this attachment has landed.
      const result = backendName === "codex"
        ? await pasteVerifiedImage({ read: () => readInputBox(target), paste, valid: () => boundGuard("paste") })
        : await paste();
      if (!result.ok) {
        log.warn({ target, imgPath, reason: result.reason }, "mirror inject: image not confirmed, refusing text submission");
        return result;
      }
      // Attachment rendering can precede the TUI finishing its paste handler.
      // Preserve the key settle interval before another C-v or text paste.
      await sleep(IMG_SETTLE_MS);
      log.info({ target, imgPath, verified: backendName === "codex" }, "mirror inject: image attached");
    }
    return { ok: true };
  }) : { ok: true };
  if (!pumped.ok) return imagePasteMayHaveExposed
    ? { ...pumped, ...(inputGuardRejected ? { reason: guardFailureReason } : {}), uncertain: true, retryable: false }
    : { ...pumped, ...(inputGuardRejected ? { reason: guardFailureReason } : {}), uncertain: false, retryable: true };

  // Image-only message: TUI input box now holds the attached images; press
  // Enter and we're done. No fingerprint to verify (the input itself is binary
  // image refs, not text).
  if (!text) {
    if (images.length === 0) return { ok: true };
    if (!boundGuard("submit")) return { ok: false, reason: "submit canceled by dispatch guard" };
    const e = await runTmux(["send-keys", "-t", target, "Enter"]);
    return e.ok ? { ok: true } : { ok: false, reason: `tmux send-keys Enter failed: ${e.stderr.slice(-200)}` };
  }

  return injectViaTmuxText(target, text, log, freshSpawn, witness, boundGuard, eventId, bypassModalGuard, physicalGuard);
};

// 图片以 @<path> 文本提及的形式进会话 (codebuddy 的 tmux 路径、一切 spawn 路径)。
// 提升为共享 helper: dispatch 侧的印章 / 回显去重 / turn 记录必须拿到与 inject
// 完全相同的字符串, 否则落盘行认不出是自己注入的。
export const withImageRefs = (text: string, images: readonly string[]): string => {
  const refs = images.map((p) => `@${p}`).join("\n");
  return refs ? (text ? `${refs}\n${text}` : refs) : text;
};

// 文本 paste + Enter 提交 + 自校验。从 injectViaTmux 抽出来，让 codebuddy
// 后端的 @<path> 回退路径也能复用同样的 paste-verify 逻辑。
//
// 贴 —— 只有 pane 知道 (未提交的输入不落任何盘), 以**输入框整块**为准 (parseInputBox),
// 指纹只是认不出布局时的退路:
//   1. 框里已经躺着这段文本 (上一次注入回车被吞 / 被 watchdog 掐断) → 不再贴第二份, 直接提交。
//   2. 贴完轮询「框变了」→ 粘贴已被 TUI 消化 (折叠成占位符也算)。这是个**正**信号,
//      只有确凿看见框仍是贴之前的样子、且会话也没收到这段话, 才重贴 —— 存疑一律不重贴,
//      多贴一次的代价 (两份提示叠进同一个输入框) 远高于少贴一次。
// 交 —— 先问会话证人 (注册表 busy 翻转 / jsonl 新落的提交行), 确认了就完事, 不碰 pane;
// 证人不作声 (忙时排队、slash 命令、无注册表的后端) 才看框回没回到贴之前的样子。
// 框认得出来时这条判据可信, 于是允许多补回车 (空框上的回车在 CLI 里是 no-op);
// 每次补之前再问一遍证人, 已提交就不补。
const injectViaTmuxText = async (target: string, text: string, log: Logger, freshSpawn: boolean, witness: SubmitWitness = NO_WITNESS, guard?: DispatchGuard, eventId?: string, bypassModalGuard = false, physicalGuard?: PhysicalInputGuard): Promise<InjectResult> => {
  // Warm pane: tight timings, low latency. Fresh spawn (claude --resume just
  // started, transcript still loading): extended timings — bracketed-paste
  // end can take 4-7s to be honored on a cold TUI. Only the fresh-spawn path
  // pays the latency cost.
  const PASTE_VERIFY_MS = freshSpawn ? 6000 : 2500;
  // 粘贴落定的等待**上限**, 不是固定 sleep: 框认得出来时按 SETTLE_POLL_MS 轮询
  // 「内容已落进输入框且不再变」, 一满足就回车 (见 pasteSettled)。
  const POST_PASTE_SETTLE_MS = freshSpawn ? 1500 : 400;
  const SETTLE_POLL_MS = 50;
  const POST_PASTE_SETTLE_FALLBACK_MS = freshSpawn ? 2500 : 700;
  const CLEARED_TIMEOUT_MS = freshSpawn ? 4000 : 1500;
  const RETRY_SETTLE_MS = freshSpawn ? 1500 : 800;
  // 回车后先只问证人这么久: CC 提交即落盘, 通常 <200ms。证人注定不作声的场合
  // (会话正忙 → 只是排队; slash 命令 → 不一定落 user 行) 不空等, 直接看框。
  const witnessQuiet = witness.status === "" || witness.status === "busy" || text.trimStart().startsWith("/");
  const WITNESS_ONLY_MS = witnessQuiet ? 0 : freshSpawn ? 2500 : 1000;
  const requireEventEvidence = !!eventId && !text.trimStart().startsWith("/");
  // 粘贴迟到的追加观察窗: 只走在「本来就要判 uncertain」的那条路上, 正常注入不付这笔。
  const LATE_LAND_MS = 15_000;
  const LATE_POLL_MS = 250;

  const { headFp, tailFp } = fingerprints(text);
  const probe = probeOf(text);
  const POLL_MS = 100;
  const stripWs = (s: string): string => s.replace(/\s+/gu, "");
  // 时间门往前放 1s: jsonl 的 timestamp 与本机时钟同源, 只差写盘的毫秒。
  const since = Date.now() - 1000;
  let enterAt = Number.POSITIVE_INFINITY;
  let confirmed = false;
  const submitted = (): boolean => {
    const yes = requireEventEvidence
      ? witness.submittedEvent(eventId!, since) : witness.submitted(probe, since, enterAt);
    if (yes && !confirmed) {
      confirmed = true;
      log.info({ target, eventId, enterToEvidenceMs: Number.isFinite(enterAt) ? Date.now() - enterAt : undefined }, "mirror inject: submission confirmed");
    }
    return yes;
  };

  // 贴之前框里是什么: 空框、幽灵提示 (`Try "how do I log an error?"`)、甚至用户
  // 自己敲了一半的字 —— 一律作为基线, 免得去维护一张「哪些文案算空」的清单。
  const pre = await readPaneInput(target);
  const preBox = pre.box;
  // 贴之前队列里已有几份同样开头的 (同一段文本上次排进去了 / 兄弟回执同开头): 只认新增的。
  const preQueued = queuedCopies(pre.cap, text);
  // 基线读不出来 (框被模态顶掉 / 正在重绘) 就整条退回指纹法: 没有基线,「框变了」
  // 无从谈起, 而把幽灵提示 (`Try "…"`) 误当成「贴进去了」会让这条消息静静消失。
  const boxVerify = preBox.known;
  // 去重: 框里已经是这段文本 —— 上一次注入贴上了却没交出去。再贴就是两份。
  const alreadyTyped = boxVerify && Boolean(probe) && stripWs(preBox.body).includes(probe);
  // 提交后框该回到的样子: 正常是贴之前的基线; 文本本就在框里时基线就是它, 只能以「空」为准。
  const baseBody = alreadyTyped ? "" : preBox.body;
  let landedBody: string | undefined = alreadyTyped ? preBox.body : undefined;
  /** 框里还是贴之前那样 (或彻底空了) = 我们的文本不在框里。 */
  const boxIntact = (b: InputBox): boolean => boxVerify && b.known && (b.body === "" || b.body === baseBody);

  const loadAndPaste = async (): Promise<InjectResult> => {
    const start = Date.now();
    const result = await pasteTmuxBuffer(target, text, async () => (!physicalGuard || await physicalGuard("paste")) && (!guard || guard("paste")));
    log.info({ target, eventId, tmuxPasteMs: Date.now() - start, boxVerify, ok: result.ok }, "mirror inject: paste completed");
    return result;
  };
  const landed = (cap: string, box: InputBox): boolean => {
    const seen = box.known ? (boxVerify ? !boxIntact(box) : box.body !== "") : Boolean(headFp) && stripWs(cap).includes(headFp);
    // Bind recovery to the first observed paste, not arbitrary contents found
    // after settling: another writer may have replaced the draft meanwhile.
    if (seen && box.known && landedBody === undefined) landedBody = box.body;
    return seen;
  };

  // 框认得出来 → 看它变没变; 认不出来 → 退回宽窗口找 headFp (长文本会换行,
  // 头部可能在框顶, 所以窗口要宽)。
  const sawLanded = async (timeoutMs: number): Promise<boolean> => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const { cap, box } = await readPaneInput(target);
      // A redraw can hide the baseline. Once the composer reappears, its
      // nonempty body also proves landing of a collapsed paste.
      if (landed(cap, box)) return true;
      await sleep(POLL_MS);
    }
    return false;
  };

  /** 粘贴过了 PASTE_VERIFY_MS 还没露面, 再盯一阵, 直到四者之一: 会话已收下 / 框变了 (迟到落地) /
   *  到点时框认得出且原样 (确实没进框) / 到点时框仍认不出 (无从判断)。 */
  const lateLanding = async (timeoutMs: number, t0 = Date.now()): Promise<"submitted" | "landed" | "intact" | "unknown"> => {
    if (submitted()) return "submitted";
    const { cap, box } = await readPaneInput(target);
    if (landed(cap, box)) return "landed";
    if (Date.now() - t0 >= timeoutMs) return box.known ? "intact" : "unknown";
    await sleep(LATE_POLL_MS);
    return lateLanding(timeoutMs, t0);
  };

  /** 回车后它进了 CodeBuddy 的待发队列 (见 queuedCopies) —— 提交已确凿, 只是还没落盘。 */
  const queued = async (): Promise<boolean> => queuedCopies((await readPaneInput(target)).cap, text) > preQueued;

  // 窄窗口 = 只有输入框本身。tailFp 紧挨光标, 提交前必在窗内、提交后消失。
  // 仅用于 parseInputBox 认不出布局的后端。
  const inputBoxStillHasTail = async (): Promise<boolean> => {
    const pane = await captureUndimmed(target, 5);
    return Boolean(tailFp) && stripWs(pane).includes(tailFp);
  };

  let pasteSeen = alreadyTyped;
  let pastedAt = Date.now();
  if (alreadyTyped) {
    // Existing text is already exposed, even if permission was just withdrawn.
    if (physicalGuard && !(await physicalGuard("submit"))) return { ok: false, uncertain: true, reason: "original handoff CLI identity changed before existing input submission" };
    if (guard && !guard("paste")) return { ok: false, uncertain: true, reason: "existing input submission canceled by dispatch guard" };
    log.warn({ target, headFp }, "mirror inject: 输入框里已有这段文本 (上次未提交) — 不重贴, 直接提交");
  } else {
    const r = await loadAndPaste();
    if (!r.ok) return r;
    pastedAt = Date.now();
    // An unknown layout cannot verify collapsed text by fingerprint. Bound
    // that inconclusive probe by the catch-up budget instead of waiting 6s
    // and then sleeping another 2.5s before the first Enter.
    pasteSeen = await sawLanded(boxVerify ? PASTE_VERIFY_MS : POST_PASTE_SETTLE_FALLBACK_MS);
  }
  if (!pasteSeen && requireEventEvidence) {
    // 事件注入不重贴, 但也绝不能把一份可能已进框的粘贴撂下不交: CodeBuddy 在轮次交接 (提交 /
    // 收尾的 hook、摘要) 时会把粘贴的渲染拖过 PASTE_VERIFY_MS, 撂下的那份等 TUI 缓过来才冒出,
    // 被下一次注入接在后面一起回车 —— 两件事并成一行提交 (2026-10-14 两起: 人话 + 回执)。
    // 所以先多等它一阵; 认不出框 ≠ 框是空的, 那种情况照样回车, 交给证人判。
    const late = await lateLanding(LATE_LAND_MS);
    if (late === "submitted") return { ok: true };
    if (late === "intact") {
      log.warn({ target, headFp, waitedMs: Date.now() - pastedAt }, "mirror inject: 粘贴始终没进框, 事件不重贴");
      return { ok: false, uncertain: true, reason: "composer is empty but this event is absent from the transcript; delivery remains uncertain and will not be pasted again" };
    }
    pasteSeen = late === "landed";
    log.warn({ target, headFp, late, waitedMs: Date.now() - pastedAt }, "mirror inject: 粘贴迟到, 按迟到结果继续提交");
  } else if (!pasteSeen) {
    const box = await readInputBox(target);
    const empty = boxVerify && box.known ? boxIntact(box) : !(await inputBoxStillHasTail());
    if (submitted()) {
      // 框看着空, 是因为粘贴连同某次回车一起被收下了 —— 再贴就是第二份。
      log.info({ target }, "mirror inject: 会话已收到这段文本, 不重贴");
      return { ok: true };
    }
    if (!empty) {
      log.warn({ target, headFp, boxKnown: box.known }, "mirror inject: 粘贴未验证但输入框非空 — 首次粘贴已落地, 不重贴");
      pasteSeen = true;
    } else if (boxVerify && box.known) {
      log.warn({ target, headFp, boxKnown: box.known }, "mirror inject: 输入框确认为空, 重贴一次");
      await sleep(RETRY_SETTLE_MS);
      if (submitted()) return { ok: true };
      const r = await loadAndPaste();
      if (!r.ok) return r;
      pastedAt = Date.now();
      pasteSeen = await sawLanded(PASTE_VERIFY_MS);
    } else {
      // Missing fingerprints are not proof of an empty composer: other TUIs
      // may collapse pasted text. Never duplicate a paste on that evidence.
      log.warn({ target, headFp }, "mirror inject: 输入框布局未知, 不重贴未确认的粘贴");
    }
  }

  // 粘贴落定 = 框里是我们的内容, 且连续两次读到同一个样子 —— TUI 已把整段粘贴
  // (bracketed-paste end 在内) 消化完, 紧跟的回车不会被并进粘贴。实测冷启动的
  // pane 上粘贴 40–210ms 即落定, 此前这里固定睡 1500ms。到上限仍没等到就照旧
  // 回车 (与原先睡满等价), 回车被吞由下面的证人 + 补回车兜底。
  const pasteSettled = async (maxMs: number, prev?: string, t0 = Date.now()): Promise<boolean> => {
    if (Date.now() - t0 >= maxMs) return false;
    const box = await readInputBox(target);
    const body = box.known && !boxIntact(box) ? box.body : undefined;
    if (body !== undefined && body === prev) return true;
    await sleep(SETTLE_POLL_MS);
    return pasteSettled(maxMs, body, t0);
  };

  // Bracketed-paste end + TUI catch-up. 框认不出来 / 粘贴没被看见时没有条件可查,
  // 维持固定等待 (fresh respawn: claude --resume is still loading the transcript)。
  if (!alreadyTyped) {
    if (pasteSeen) await pasteSettled(POST_PASTE_SETTLE_MS);
    else await sleep(Math.max(0, POST_PASTE_SETTLE_FALLBACK_MS - (Date.now() - pastedAt)));
  }

  const sendEnter = async (): Promise<{ ok: boolean; reason?: string; transport?: boolean }> => {
    // A picker can open after the pre-paste gate, especially during a delayed
    // render. Check again before every Enter; askq text entry keeps its bypass.
    if (envOf("CORPS_MODAL_GUARD") !== "0" && !bypassModalGuard) {
      const modal = await detectModalPicker(target);
      if (modal.modal || !modal.screen.trim())
        return { ok: false, reason: "native picker or unreadable pane before submission; refusing Enter" };
    }
    if (submitted()) return { ok: true };
    if (landedBody !== undefined) {
      const box = await readInputBox(target);
      if (!box.known || box.body !== landedBody)
        return { ok: false, reason: "composer changed after paste verification; refusing Enter" };
    }
    if (physicalGuard && !(await physicalGuard("submit"))) return { ok: false, reason: "original handoff CLI identity changed before submit" };
    if (guard && !guard("submit")) return { ok: false, reason: "submit canceled by dispatch guard" };
    if (tailFp && !Number.isFinite(enterAt)) {
      enterAt = Date.now();
      log.info({ target, eventId, pasteToEnterMs: enterAt - pastedAt, pasteSeen, boxTrusted, freshSpawn }, "mirror inject: first Enter");
    }
    const e = await runTmux(["send-keys", "-t", target, "Enter"]);
    if (e.ok) return { ok: true };
    // tmux 卡住 (timeout) 时这记回车可能已被服务端收下、只是迟到落地 —— 与「提交未证实」
    // 同路处理 (证人/框核验决定补不补), 不能立刻判不确定把整条注入打成 ✗ (2026-11-12:
    // wedged server 一口气打死了 /new 和一批注入)。其他失败 (pane 没了等) 维持立即返回。
    return e.timedOut
      ? { ok: false, transport: true, reason: `tmux send-keys timed out: ${e.stderr.slice(-200)}` }
      : { ok: false, reason: `tmux send-keys failed: ${e.stderr.slice(-200)}` };
  };
  const cleared = async (): Promise<boolean> => {
    const box = await readInputBox(target);
    return box.known ? (boxVerify ? boxIntact(box) : box.body === "") : !(await inputBoxStillHasTail());
  };
  /** 证人先答; 它的窗口过了还不作声, 才每轮加看一眼框。 */
  const waitForSubmit = async (timeoutMs: number): Promise<boolean> => {
    const t0 = Date.now();
    const budget = Math.max(timeoutMs, WITNESS_ONLY_MS + 500);
    while (Date.now() - t0 < budget) {
      await sleep(POLL_MS);
      if (submitted()) return true;
      if (Date.now() - t0 < WITNESS_ONLY_MS) continue;
      if (await queued()) return true;
      // An unchanged empty composer proves submission only after we actually
      // saw this paste land. Otherwise a swallowed paste produces a false ACK.
      if (!requireEventEvidence && pasteSeen && (await cleared())) return true;
    }
    return false;
  };
  /** 回车后的证据也是会迟到的 —— 粘贴有迟到窗, 提交同样要有。
   *  CodeBuddy 的 user 行按「接受输入的时刻」打时间戳、却要等 TUI 把这一轮消化完才落盘: 忙时
   *  能晚好几秒 (2026-10-14 h687c3a5 实测: 标记 23:06:50.834 写进转录, 但 CLEARED_TIMEOUT_MS 的
   *  1.5s 窗内读不到, 于是判成「框空了却没有这一笔」, 往群里发了一条 ✗ —— 消息其实到了, 还被并进
   *  同一秒另一条注入的提交里)。判据是「宽限到 LATE_LAND_MS 仍没有」, 不是「1.5s 内还没看到」。 */
  const lateEvidence = async (timeoutMs: number, t0 = Date.now()): Promise<boolean> => {
    if (submitted()) return true;
    if (await queued()) return true;
    if (Date.now() - t0 >= timeoutMs) return false;
    await sleep(LATE_POLL_MS);
    return lateEvidence(timeoutMs, t0);
  };

  if (!pasteSeen) log.warn({ target }, "mirror inject: paste unverified, requiring session submission evidence");
  if (!tailFp) {
    // empty/whitespace text — nothing to verify, fire once and go.
    const e = await sendEnter();
    return e.ok ? { ok: true } : e;
  }

  // 回车可能被冷启动中的 TUI 吞掉 (框里躺着没提交的提示)。框认得出来时判据可信,
  // 多补一次; 认不出来时维持原来的「只补一次」, 免得判据出错往真实对话里灌回车。
  const pendingBox = await readInputBox(target);
  const boxTrusted = boxVerify && pendingBox.known;
  // An event may retry Enter only while the very same landed composer remains.
  // Empty/unknown/changed boxes need transcript evidence, never another paste
  // or a blind Enter that could confirm a newly opened native picker.
  const pendingBody = pasteSeen && pendingBox.known && pendingBox.body === landedBody
    ? landedBody : undefined;
  const attempts = requireEventEvidence ? pendingBody ? 3 : 1 : boxTrusted ? 3 : 2;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await sleep(RETRY_SETTLE_MS);
      if (submitted()) return { ok: true }; // 迟到的确认 —— 补的这一下会落在空框上, 省了
      if (requireEventEvidence) {
        const box = await readInputBox(target);
        if (!box.known || box.body !== pendingBody) break;
      }
      log.warn({ target, tailFp, attempt: i + 1 }, "mirror inject: 回车后输入框未清空, 再补一次");
    }
    const e = await sendEnter();
    if (!e.ok) {
      if (!e.transport) return e;
      // Enter 超时 (tmux wedged): 可能迟到落地。迟到窗口内只认证据; 没证据就继续循环 ——
      // 下一轮先核实框里仍是同一段文本再补回车 (与未证实提交同一条防重复约束)。
      log.warn({ target, tailFp, attempt: i + 1, reason: e.reason }, "mirror inject: Enter 超时, 先等迟到证据再决定补不补");
      if (await lateEvidence(LATE_LAND_MS)) return { ok: true };
      continue;
    }
    if (await waitForSubmit(CLEARED_TIMEOUT_MS)) return { ok: true };
    if (requireEventEvidence && await cleared()) {
      if (await lateEvidence(LATE_LAND_MS)) return { ok: true };
      // 宽限用完仍没有这一笔的证据才是真不确定 —— 这条会以 `[mirror] ✗` 的面目出现在
      // 问话的那个群里, 所以留一行日志, 免得事后只剩群里那句话可查。
      log.warn({ target, eventId, freshSpawn, boxTrusted, witness: witness.status }, "mirror inject: 框空了且转录里始终没有这一笔, 判不确定并停止重贴");
      return { ok: false, uncertain: true, reason: "composer cleared without this event's transcript marker; delivery remains uncertain and will not be resubmitted" };
    }
  }
  if (submitted() || await queued()) return { ok: true };

  if (requireEventEvidence && await cleared()) {
    if (await lateEvidence(LATE_LAND_MS)) return { ok: true };
    log.warn({ target, eventId, freshSpawn, boxTrusted, witness: witness.status }, "mirror inject: 框空了且转录里始终没有这一笔, 判不确定并停止重贴");
    return { ok: false, uncertain: true, reason: "composer cleared without this event's transcript marker; delivery remains uncertain and will not be resubmitted" };
  }

  // 补到头仍没证据: 可能只是渲染/落盘迟到, 也可能根本没提交。
  // 保留 uncertain 阻止重贴, 但不能让只看 ok 的调用方把它当成已送达。
  // 冷 TUI 的框布局未知时也可能已经提交；同样等原生事件见证，期间不再输入。
  if (requireEventEvidence && await lateEvidence(LATE_LAND_MS)) return { ok: true };
  log.warn({ target, tailFp, freshSpawn, boxTrusted, witness: witness.status }, "mirror inject: submission unconfirmed, stopping input");
  return { ok: false, uncertain: true, reason: "暂时无法确认目标会话是否收到消息，已停止继续输入；为避免重复执行，不会自动重发" };
};

const injectViaSpawn = async (args: InjectArgs): Promise<InjectResult> => {
  const { text, images = [], cfg, log, sessionId, jsonlPath } = args;
  const backend = backendForPath(jsonlPath);
  const bin = backend.bin;
  let cwd = expandHome(cfg.wrc.cwd);
  let codexArgs: string[] = [];
  if (backend.name === "codex") {
    try {
      const fd = openSync(jsonlPath, "r");
      let head: string;
      try { const buf = Buffer.alloc(256 * 1024); head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8"); }
      finally { closeSync(fd); }
      const meta = JSON.parse(head.split("\n", 1)[0]!).payload;
      if (typeof meta?.cwd === "string") cwd = meta.cwd;
      const hookEntry = fileURLToPath(new URL("../../cli/codex-hook.js", import.meta.url));
      const { loadConfig } = await import("../../shared/config.js");
      const command = codexHookCommand(loadConfig().sourcePath, daemonSocketPath(cfg), hookEntry);
      codexArgs = await codexHookLaunchArgs(bin, cwd, command, cfg.approval.hookTimeoutSec + 10, cfg.approval.enabled);
    } catch (e) { return { ok: false, reason: `Codex resume setup failed: ${(e as Error).message}` }; }
  }
  // Spawn-mode (no live TTY) can't do clipboard+C-v — fall back to `@<path>`,
  // which Claude parses at submit time and inlines as image content blocks
  // without a model-decided Read tool turn.
  const finalText = withImageRefs(text, images);
  const eventMark = args.eventId && !text.trimStart().startsWith("/") ? markTranscript(jsonlPath) : undefined;
  const eventSince = Date.now() - 1000;
  // 没有活 pane 的会话按会话注入 hook (不再靠全机注册): 这里的工具调用同样要出卡。
  const hookArgs = (() => {
    if (backend.name === "codex") return [];
    try { return sessionHookArgs(backend.name, prepareSessionHooks(expandHome(cfg.daemon.stateDir), cfg.approval.hookTimeoutSec)); }
    catch (e) { log.warn({ err: (e as Error).message }, "mirror inject: session hook injection failed — falls back to the CLI's own permission flow"); return []; }
  })();
  // 没有活 pane 的一次性注入也是 corps 的会话: skill 同样按会话挂上, 不留全局痕迹。
  const skillArgs = (() => {
    if (backend.name === "codex") return [];
    try {
      const spec = prepareSessionSkills(expandHome(cfg.daemon.stateDir));
      return spec ? sessionSkillArgs(backend.name, spec) : [];
    } catch (e) {
      log.warn({ err: (e as Error).message }, "mirror inject: session skill injection failed");
      return [];
    }
  })();
  const cliArgs = backend.name === "codex" ? ["exec", "resume", "--json", ...codexArgs,
    ...cfg.wrc.extraArgs.filter((arg) => !arg.startsWith("--disallowedTools")),
    ...images.flatMap((path) => ["--image", path]), sessionId, text] : [
    "-p",
    finalText,
    ...hookArgs,
    ...skillArgs,
    "--resume",
    sessionId,
    "--output-format",
    "stream-json",
    "--verbose",
    ...cfg.wrc.extraArgs,
  ];
  log.info({ sessionId, bin, len: text.length }, "mirror inject");
  if (args.guard && !args.guard("submit", { sessionId, transcript: jsonlPath })) return { ok: false, reason: "spawn canceled by dispatch guard" };
  return new Promise((resolve) => {
    const proc = spawn(bin, cliArgs, {
      cwd,
      // headless 这条也是 corps 发起的会话: 带上归属标记, 它的工具调用才走 IM
      // 审批 (缺了它 hook 会当成别人的会话交回本地 CLI —— 而这里根本没有 TTY 可点)。
      env: {
        ...process.env, PATH: augmentedPath(process.env.PATH),
        ...envFor("CORPS_MANAGED", "1"),
        ...envFor("CORPS_DAEMON_SOCK", daemonSocketPath(cfg)),
        ...envFor("CORPS_STATE_DIR", expandHome(cfg.daemon.stateDir)),
        ...envFor("CORPS_HOOK_TIMEOUT", String(cfg.approval.hookTimeoutSec)),
        // tclaude 的更新检查 / 提示只属于人手交互会话, corps 的一次性注入不参与。
        ...(backend.name === "tclaude" ? { TCLAUDE_SKIP_UPDATE: "1" } : {}),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderrTail = "";
    let spawnError: Error | undefined;
    proc.on("error", (err) => {
      spawnError = err;
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1500);
    });
    proc.on("close", (code) => {
      if (spawnError) {
        log.error({ err: spawnError.message }, "mirror spawn error");
        resolve({ ok: false, reason: `spawn ${bin}: ${spawnError.message}` });
        return;
      }
      if (code !== 0) {
        log.error({ code, stderrTail: stderrTail.slice(-400) }, "mirror inject non-zero");
        resolve({ ok: false, reason: `${bin} exited ${code}: ${stderrTail.slice(-300)}` });
        return;
      }
      if (eventMark && args.eventId && !submittedEventSince([eventMark], args.eventId, eventSince)) {
        resolve({ ok: false, uncertain: true, reason: "CLI exited successfully but this event's transcript marker is absent; delivery remains uncertain" });
        return;
      }
      resolve({ ok: true });
    });
  });
};

export const inject = async (args: InjectArgs): Promise<InjectResult> => {
  const target = (args.tmuxTarget ?? "").trim();
  if (!target) {
    if (args.requireIdle) return { ok: false, retryable: true, reason: "idle delivery requires a live pane" };
    try {
      if (args.guard && !args.guard()) return { ok: false, retryable: true, reason: "spawn permission withdrawn" };
      const text = args.prepareText?.() ?? args.text;
      let activated = false;
      const result = await injectViaSpawn({ ...args, text, guard: (phase, identity) => {
        if (args.guard && !args.guard(phase, identity)) return false;
        if (phase && !activated) { activated = true; args.beforeInput?.(); }
        return true;
      } });
      return result.ok ? result : { ...result, uncertain: true };
    } catch (error) { return { ok: false, uncertain: true, reason: String(error) }; }
  }
  let exposed = false;
  const classify = (result: InjectResult): InjectResult => result.ok ? result
    : result.uncertain || exposed ? { ...result, uncertain: true, retryable: false }
      : { ...result, retryable: true };
  try {
    return classify(await withPaneInput(target, async (live) => {
      // Busy and unknown are both a deferred delivery. Never hold the input
      // lock while waiting for a model's whole turn to finish.
      const idleApproved = !args.requireIdle || await args.requireIdle();
      if (!idleApproved) return { ok: false, reason: "target has no confirmed idle evidence" };
      const text = args.prepareText?.() ?? args.text;
      const guard: DispatchGuard = (phase, identity) => {
        if (!live() || (!exposed && !idleApproved) || (args.guard && !args.guard(phase, identity))) return false;
        if (phase && !exposed) { exposed = true; args.beforeInput?.(); }
        return true;
      };
      const physicalGuard: PhysicalInputGuard = async (phase) =>
        (!args.requireIdle || phase !== "paste" || await args.requireIdle())
        && (!args.physicalGuard || await args.physicalGuard(phase));
      return injectViaTmux(target, text, args.images ?? [], args.log, args.freshSpawn ?? false, backendForPath(args.jsonlPath), args.jsonlPath, args.bypassModalGuard ?? false, guard, args.eventId, args.sessionId, physicalGuard);
    }, { guard: args.guard }));
  } catch (error) {
    return classify({ ok: false, reason: String(error) });
  }
};

// ── Per-session injection queue ───────────────────────────────────────
type Job = () => Promise<void>;
export const queues = new Map<string, Promise<void>>();
/** Ceiling for one whole inject job (respawn + paste + submit verification).
 *  Worst legitimate case is a cold `--resume` respawn (~8s) plus a fresh-spawn
 *  inject with both paste re-try and both cleared-polls (~30s), so 90s is ~2.5x
 *  headroom. Past that the job is wedged, and holding the queue is strictly
 *  worse than dropping the turn: every later message in that chat would queue
 *  behind it forever. Well under brief's 350s bubble ceiling so the user still
 *  gets an error bubble rather than a silent stream timeout. */
export const INJECT_JOB_TIMEOUT_MS = 90_000;
/** 没有绑定的 pane 静默多久才算孤儿。刚 spawn、还没 attach 的 pane (并发 fan-out 时
 *  别人的 sweep 会撞见它) 在这段时间里一直有输出, 远大于一次 spawn → attach 的耗时。 */
export const ORPHAN_GRACE_MS = 10 * 60_000;
/** pane 上限回收里「最近有人说过话」的口径: transcript 一天内动过的 target 只 detach
 *  不 kill —— pane 和 CLI 留着 (绑定也没动), 下一条消息 / 下次 reload 按 %N 或窗口名+pid
 *  直接认回; 为省内存把活会话整个换代码, 代价是 --resume fork 一代新 jsonl。 */
export const RECENT_TALK_MS = 24 * 3600_000;
// 投递等一个出生落定的上限 (boundOrRestored): 盖住 spawnTmux 等 TUI 就绪的那段, 卡死的出生不挂住投递。
export const BIRTH_WAIT_MS = 90_000;
/** Drop a session's queue chain. A hung job can't be cancelled (it's parked in a
 *  tmux read), but detaching the chain means the NEXT message doesn't inherit
 *  its deadlock. Pair with an injectGen bump so the zombie can't act when it
 *  eventually returns. */
export const abortInjectQueue = (key: string): void => {
  queues.delete(key);
};
export const enqueue = (key: string, job: Job): Promise<void> => {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(job, job).catch(() => undefined);
  queues.set(
    key,
    next.finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    }),
  );
  return next;
};
