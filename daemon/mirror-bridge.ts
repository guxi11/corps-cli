import { envelopeFor, parseEnvelope, renderTail } from "../shared/reminder.js";
import { turnOpening } from "./turn-opening.js";
import { charterInContext, charterPreamble, charterToRearm } from "../shared/charter-rearm.js";
import { codexSessionForPane } from "../shared/codex.js";
import { systemHeadRe } from "../shared/brand-ids.js";
import { envOf } from "../shared/home.js";
// Mirror-mode bridge.
//
// Strategy: a running interactive `claude` exposes no local IPC. Its only
// shared surface is the append-only transcript at
//   ~/.claude/projects/<encoded(cwd)>/<session-id>.jsonl
// So:
//   • Inbound (WeCom → claude): spawn `claude --resume <sid> -p <text>` —
//     writes a new user/assistant turn into the SAME jsonl. Serialized per
//     session to avoid concurrent writers stomping each other.
//   • Outbound (claude → WeCom): tail that jsonl from the current EOF; every
//     new `assistant` line gets pushed to a configured WeCom chat.
//
// Caveat: the user shouldn't be hammering the same session in their local TTY
// while a `--resume` injection is in flight; Claude Code locks aren't strict.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import type { WsFrameHeaders } from "@wecom/aibot-node-sdk";
import type { Card, CardAction, ReplyHandle, SendResult, Transport } from "../shared/transport.js";
import { renderTemplateCard, type RenderLimits } from "./transport/wecom/index.js";
import { newStewardSpec, resumedStewardSpec } from "./steward-model.js";
import { expandHome, sanitizeId } from "../shared/paths.js";
import { sleep, truncateWithCount, mapLimit } from "../shared/std.js";
import { withPaneInput } from "./pane-input.js";
import { readUsagePanel } from "./quota.js";
import { resolveCliBackend, backendForPath, type CliBackendName, projectDirFor, sameProjectDir } from "../shared/cli-backends.js";
import { parseModalOptions, pickModalAnswer, parseConfirmContext } from "../shared/modal-pane.js";
import { loadJsonMap } from "../shared/json-map-store.js";
import { tmuxSessionOf } from "../shared/tmux-session.js";
import { paneIdentityMatches, paneReclaimMatches, type MirrorAttachment } from "./mirror-store.js";
import { cardPortOfRegistry } from "./card-port.js";
import { hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow, hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow } from "./approval.js";
import { replAskqInput } from "../shared/repl-script.js";
import { noticeCommitFor, noticeSuffixFor } from "./notices.js";
import { pickerPolicy } from "./picker-policy.js";
import { markManagedPane, renameWindow, runTmux, sparePoolFencedSids, spawnTmuxClaude } from "./spawn-tmux.js";
import { createSpawnBreaker } from "./spawn-breaker.js";
import { selectEffort, selectModel } from "./model-select.js";
import { parseEffort, type Effort } from "../shared/effort.js";
import { hasRegistry, liveSessionPids, pidAlive, sessionBySid, sessionOnPane } from "./corps-session.js";
import { wizardStore } from "./wizard.js";
import { startSubagentWatch, type SubagentItem } from "./subagent-tail.js";
import { getDetail, recordTool, recordMark, recordTurnStart, recordTurnQuery, recordTurnInject, recordTurnItem, recordTurnUsage, recordTurnClose, recordCloseOpenTurns, recordStatsLine, lastChannelOf, openTurnsOf, buildDetailUrl, buildChatUrl, publicBaseOf, roleUniq, markTurnTextFinal } from "./detail.js";
import type { CtxCut, TurnFrom } from "./detail.js";
import { errText } from "./last-response.js";
import { baseOfKey, stripSigil, displayName, createdAck, windowLabel, withTagHeader, withLinkedTagHeader, chatHead, headed, tagBadge, parseTagHeader } from "../shared/session-label.js";
import { splitMarkdown } from "../shared/md-chunk.js";
import { lastRecordMs, lastModel, lastUserTurn } from "./peers.js";

import { readCwdFromJsonl, findJsonlBySid, liveSessionForCwd, resolveSession, stripPrincipalPrefix, cleanUserText, isBackgroundAgentCall, agentCallLabel, textSimilarity, type RenderItem, safeForMarkdown, renderToolInputCompact, TAG_HEADER_BUDGET, startMirrorTail } from "./session/transcript.js";
import { type DispatchGuard, type PaneSnapshot, parsePaneList, toolUseSig, RECENT_SIGS_MAX, capturePaneTail, PANE_PREAMBLE_ROWS, extractPaneAssistantTail, detectModalPicker, readPaneInput, pressModalIndex, confirmAskqSubmit, unattachedVerdict, paneLiveness, paneIdentityOf, registeredPidUnder, resumeTranscriptMissing, probePane, retireShellPane, codexPaneForTranscript, psSnap } from "./session/pane-io.js";
import { withImageRefs, inject, INJECT_JOB_TIMEOUT_MS, abortInjectQueue, enqueue } from "./session/inject.js";
import type { MirrorDeps, MirrorBridge, AttachArgs, AttachResult, ToolEntry, BriefBubble, QueuedTurn, Seal, ActiveStream, AttachState, OutboundState } from "./session/types.js";
import { createSessionTable } from "./session/table.js";
import { createBirth } from "./session/birth.js";
import { createRebind } from "./session/rebind.js";
import { createStatus } from "./session/status.js";
import { createNativePrompts } from "./session/native-prompts.js";
import { createClear } from "./session/clear.js";
import { createReaper } from "./session/reap.js";
export { startMirrorTail } from "./session/transcript.js";
export { parseInputBox, queuedCopies, dropDim, unattachedVerdict } from "./session/pane-io.js";
export type { InputBox } from "./session/pane-io.js";
// PATH augmentation: launchd / systemd start the daemon
// with a stripped PATH that often lacks nvm / homebrew, breaking spawn(claudeBin).

// Backend resolution is per-transcript, not global: `backendForPath` recovers
// which CLI wrote a jsonl from its projects root, so claude / claude-internal /
// codebuddy sessions can be mirrored side by side. `projectDirFor` re-encodes a
// cwd under that same backend's dialect (Claude: leading `-`, CodeBuddy: none)
// so pane-drift comparisons stay apples-to-apples.

// ── 中立卡片 builder (纯函数, 无 IO): 产出 shared/transport.ts 的 Card, 渲染成企微 template_card / 微信编号菜单等
// 是传输适配器的事。字面与迁出前 MirrorBridge 闭包里的私有 builder 逐字一致 (tests/transport-wecom.test.ts 用真调用比对)。
// 截断: 这几张卡今天都不自己截断 (标题 / 副标题天然很短, 唯独 tool 详情卡的标题带 `👮 .name` 徽标), 所以 builder 不截;
// 企微适配器的 RenderLimits 默认 titleMax=26 会截, 本文件自建的企微传输 (MIRROR_CARD_LIMITS) 放宽到不截以保持线上形态。

/** 「查看详情」按钮的 key 前缀: `TOOL_DETAIL|<turnId>`。 */
export const TOOL_DETAIL_PREFIX = "TOOL_DETAIL|";
/** 本文件自建的企微传输的卡片截断口径: 这几张卡今天都不截断 (见上)。 */
const MIRROR_CARD_LIMITS: Partial<RenderLimits> = { titleMax: Infinity, subtitleMax: Infinity, buttonMax: Infinity };

/** 本轮工具调用卡: 一个「查看详情」按钮 (点击只回 markdown, 不改卡)。badge = tagBadge(target) (可空)。 */
export const toolDetailCard = (turnId: string, toolCount: number, badge: string): Card => {
  const b = badge.trim();
  return {
    id: turnId,
    title: `${b ? `${b} · ` : ""}本轮工具调用`,
    subtitle: `共 ${toolCount} 次调用，点击查看详情`,
    buttons: [{ key: `${TOOL_DETAIL_PREFIX}${turnId}`, label: "查看详情", tone: "primary" }],
  };
};

export { hookReviewCard, hookReviewProgressCard } from "./session/hook-review-cards.js";

export type { MirrorDeps, MirrorDispatchArgs, AttachArgs, AttachResult, MirrorBridge } from "./session/types.js";
export type { NativeModalAnswer } from "../shared/native-modal.js";

export const startMirror = (deps: MirrorDeps): MirrorBridge => {
  const { cfg, log, client } = deps;
  // ── 传输入口 ──────────────────────────────────────────────────────────
  const transportOf = (room: string): Transport | undefined => deps.transports.of(room);
  /** 计划 / askq / picker 这几条流发的卡: 经 registry 选传输 (飞书 / Slack 绑定的 wizard 的卡进它们自己的会话, 微信的编号菜单进传输自己的账本), 不回落到企微 client。 */
  const cards = cardPortOfRegistry(deps.transports);
  /** 一个 target / 频道 principal 对应的 room id (剥掉 `#slot`)。 */
  const roomOfPrincipal = (p: string): string => baseOfKey(p);
  /** 发一段中立 md 到 room: 经 registry (chat-gate 中间件做 footer / 分页 / 空消息 gate / 记账 / 等重连); 没有传输认这个 room = ok:false (no transport)。 */
  const sendMd = (room: string, md: string): Promise<SendResult> => deps.transports.send(room, { md });
  /** 在入站那条消息的气泡上答一句 (终态): open 再 cover; 传输没有占位 / 开不了 (频道帖 / 过窗口) 就当普通消息发到原 room。永不抛。 */
  const replyOnInbound = async (inbound: ReplyHandle, room: string, md: string): Promise<void> => {
    try {
      const ph = transportOf(room)?.placeholder;
      const h = await ph?.open(inbound, md);
      if (h && ph && await ph.cover(h, md)) return;
      const r = await sendMd(room, md);
      if (!r.ok) log.warn({ room, reason: r.reason }, "reply on inbound failed");
    } catch (e) {
      log.warn({ room, err: errText(e) }, "reply on inbound failed");
    }
  };
  /** 占位气泡窗口 (毫秒): 取传输的 caps (企微 350s, 微信 24h); 没有占位能力 / 传输不认 = 0 (不开气泡, 不挂收口计时器)。 */
  const placeholderWindowOf = (room: string): number => transportOf(room)?.caps.placeholder?.windowMs ?? 0;
  // Multi-mirror: each (sessionId, target) pair is one Attachment. Same
  // sessionId reattaches → replace. Same target with different sessionId →
  // replace too (one WeCom chat can only show one mirror at a time).
  const table = createSessionTable(deps.store);
  const { bySessionId, byTarget } = table;
  // 本进程亲眼见到的最后一次活动 (注入落进 pane / tail 读到任何条目, 含轮结束) —— 空闲回收
  // 的时钟。不单靠 transcript mtime: 长工具调用期间它一直安静, 而注入在落盘之前就发生了。
  // 只在内存里: reload 后空着, 回落到 mtime (那时真在跑的 pane 还有截屏判忙兜着)。
  const seenAt = new Map<string, number>();
  const touch = (target: string): void => { seenAt.set(target, Date.now()); };
  /** transcript 里最后一条真记录的时刻; 没有 (刚起) 才回落 mtime; 0 = 认不出。mtime 不可信:
   *  闲置会话的 jsonl 会被外部碰新, 见 `lastRecordMs`。 */
  const transcriptActiveAt = (target: string): number => {
    const jsonl = jsonlOf(target);
    if (!jsonl) return 0;
    return lastRecordMs(jsonl) || ((): number => { try { return statSync(jsonl).mtimeMs; } catch { return 0; } })();
  };

  // Ring buffer of recently-injected user texts to suppress WeCom→CLI echo.
  const INJECT_TTL_MS = 60_000;
  const recentInjects: Array<{ text: string; ts: number }> = [];
  const rememberInject = (text: string): void => {
    // 与 tail 侧同一个规范形 (cleanUserText): 注入时挂在尾巴上的 system-reminder
    // (信封 / 名册增量 / mention hint) 在那边是被剥掉之后才来比对的。
    const t = cleanUserText(text);
    if (!t) return;
    recentInjects.push({ text: t, ts: Date.now() });
    // Slash commands land in the jsonl wrapped in <command-name>...</command-name>
    // tags; cleanUserText renders that as `/cmd args` (backticked). Push that
    // form too so the dedupe filter catches the tail's emission — without this,
    // /clear (and any other slash inject) echoes back as a quoted bubble.
    if (t.startsWith("/")) {
      const head = t.split(/\s+/, 1)[0] ?? t;
      const args = t.slice(head.length).trim();
      recentInjects.push({ text: `\`${head}${args ? ` ${args}` : ""}\``, ts: Date.now() });
    }
    if (recentInjects.length > 64) recentInjects.shift();
  };
  const isOwnInject = (text: string): boolean => {
    const now = Date.now();
    const t = text.trim();
    for (let i = recentInjects.length - 1; i >= 0; i--) {
      const e = recentInjects[i]!;
      if (now - e.ts > INJECT_TTL_MS) continue;
      if (e.text === t) return true;
    }
    return false;
  };

  // Assistant prose pushed EARLY from a pane capture (pre-card preamble). The
  // same text lands in the jsonl later — CC flushes a tool-terminated turn only
  // when the tool resolves, i.e. after the card is answered — so the tail would
  // re-send it. Match normalized (ws-stripped) so a wrapped/dedented pane copy
  // equals the clean jsonl text; boundary match covers a pane that only caught
  // part of a long preamble. findAssistantSend peeks (dup-guard for the per-
  // question flushBeforeCard re-calls); isOwnAssistantSend consumes one-shot.
  const recentAssistantSends: Array<{ sig: string; ts: number }> = [];
  const normAssistant = (s: string): string => s.replace(/\s+/gu, "");
  const findAssistantSend = (text: string): number => {
    const sig = normAssistant(text);
    if (sig.length < 12) return -1;
    const cutoff = Date.now() - INJECT_TTL_MS;
    for (let i = recentAssistantSends.length - 1; i >= 0; i--) {
      const e = recentAssistantSends[i]!;
      if (e.ts < cutoff) continue;
      if (sig === e.sig || sig.startsWith(e.sig) || e.sig.startsWith(sig) || sig.endsWith(e.sig) || e.sig.endsWith(sig)) return i;
    }
    return -1;
  };
  const rememberAssistantSend = (text: string): void => {
    const sig = normAssistant(text);
    if (sig.length < 12) return;
    recentAssistantSends.push({ sig, ts: Date.now() });
    if (recentAssistantSends.length > 32) recentAssistantSends.shift();
  };
  const isOwnAssistantSend = (text: string): boolean => {
    const i = findAssistantSend(text);
    if (i === -1) return false;
    recentAssistantSends.splice(i, 1); // one-shot: a genuine later re-say still streams
    return true;
  };

  // ── Typewriter stream lifecycle ────────────────────────────────────
  // WeCom spec: server polls us for stream refreshes for up to 6 min from the
  // original inbound. SDK queues replyStream calls per req_id, sends serially
  // (5s ack timeout each). After 6 min the server stops accepting refreshes.
  // We keep the stream open until either (a) the next inbound supersedes it,
  // (b) the hard cap fires (just under 6 min), (c) server rejects (s.dead),
  // or (d) we hit the byte cap. No idle-based close — claude can sit thinking
  // for >60s mid-turn and we don't want to drop the bubble while it's chewing.
  const FLUSH_MS = 250;
  const HARD_TIMEOUT_MS = 350_000;
  /** hard cap 到点时的中间结束语: 气泡必须 finish=true, 但 turn 还在跑 —— 明说
   *  「没完, 去链接看」, 而不是让气泡停在一句看似说完的话 / 一行过期的进度上。 */
  const STILL_WORKING = "⏳ 仍在处理中, 点击链接查看详情…";
  /** 软收口静默期。后端只能说"这条消息写完了"(codebuddy) 时, 等这么久没有新 item
   *  才认定一轮结束。取值只需盖住"叙述消息落盘 → 紧随其后的 function_call 落盘"
   *  这一段, 与模型思考/工具执行时长无关。
   *  codebuddy 默认 1s (实测叙述→function_call 间隔 4-8ms, 1s 已含 fs.watch
   *  抖动 / 落盘延迟余量; 派发子 agent 期间父 turn 本无文本产出, 若确有残留软收口
   *  会挂在 openAgents guard 上, 见 fireSoftTurnEnd);
   *  claude 默认 4s (硬信号兜底, 软收口极少触发)。可由 config 覆盖。 */
  const SOFT_TURN_END_DEFAULT_CLAUDE = 4_000;
  const SOFT_TURN_END_DEFAULT_CB = 1_000;
  const softTurnEndMsFor = (a: AttachState): number =>
    cfg.wrc.mirror.softTurnEndMs ?? (backendForPath(a.jsonlPath).name === "codebuddy" ? SOFT_TURN_END_DEFAULT_CB : SOFT_TURN_END_DEFAULT_CLAUDE);
  /** 未返回派发的挂账上限。到点即销账 —— 结束信号可能永远不来 (后台 agent 挂了 /
   *  平台没发通知 / 前台 result 因中断丢失), 而 CLI 侧起的 turn 没有 hardTimer,
   *  没有这个上限就是永久静默。 */
  const OPEN_AGENT_TTL_MS = 15 * 60_000;
  /** 子agent 刚返回后的宽限窗口。此刻立刻收口投出去的还是派发前那句独白 —— 父侧
   *  正要写真正的答复。宽限期内父侧一有产出就撤销重排, 真的没有下文才以独白兜底。 */
  const AGENT_RETURN_GRACE_MS = 15_000;
  /** 同一 query 轮次内, 与上一份终稿的近似度超过此值即判为重复投递。 */
  const DUP_CONCLUSION_RATIO = 0.8;
  /** 重复终稿抑制的时间上限 —— 轮次相同但隔了很久的答复仍算新答复。 */
  const DUP_CONCLUSION_WINDOW_MS = 10 * 60_000;
  const STREAM_SOFT_CAP = 18_000;
  const TOOL_DETAIL_TTL_MS = 24 * 60 * 60 * 1000;


  // turnId → { tools, target, expiresAt } registry for click-to-detail lookups.
  interface TurnRecord {
    tools: ToolEntry[];
    target: string;
    expiresAt: number;
  }
  const turnRegistry = new Map<string, TurnRecord>();
  const evictTurns = (): void => {
    const now = Date.now();
    for (const [k, v] of turnRegistry) if (v.expiresAt < now) turnRegistry.delete(k);
  };

  // ── 事件表已退役 (room 模型, wiring C): 这些判定只剩恒真桩, 保留调用点形状不动。 ──
  const eventOwned = (_id: string | undefined): boolean => true;
  const briefMode = (_a: AttachState): boolean => cfg.wrc.mirror.brief;
  const bubbleOwned = (_a: AttachState, _b: BriefBubble): boolean => true;
  const armBriefBubble = (a: AttachState, b: BriefBubble, turnId: string, channel?: string): void => {
    clearTimeout(b.hardTimer);
    const owner = b.owner;
    // 没有占位窗口 (传输不开占位) = 没有要到点收的气泡。
    if (placeholderWindowOf(b.room) > 0) b.hardTimer = setTimeout(() => {
      if (b.owner !== owner || !bubbleOwned(a, b)) return;
      const live = a.briefBubble === b && !a.briefConcluded;
      const rest = live ? STILL_WORKING : "";
      void finishBubble(a, b, briefLine(a, turnId, rest), true);
    }, Math.max(0, (b.expires ?? Date.now()) - Date.now()));
  };
  const newTurnId = (): string => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const newMarkId = (): string => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  // typewriter 流收口时随流带的卡 (replyStreamWithCard 的 templateCard): 流 + 卡一体的写法契约表达不了, 所以这里仍要企微形态 ——
  // 但卡的内容与 brief 外一样由 toolDetailCard 产出, 经适配器的 renderTemplateCard 渲染, 不再有第二份字面。
  const detailCardFor = (s: ActiveStream, target: string): ReturnType<typeof renderTemplateCard> | undefined =>
    s.tools.length === 0 ? undefined : renderTemplateCard(toolDetailCard(s.turnId, s.tools.length, tagBadge(target)), MIRROR_CARD_LIMITS);

  const flushStream = async (s: ActiveStream): Promise<void> => {
    s.flushTimer = undefined;
    // P7-S2 严格群: 流式帧不出站; lastSent 推进避免反复重试。
    if (s.closed || s.dead || s.acc === s.lastSent || !eventOwned(s.eventId)) return;
    const content = s.acc;
    s.lastSent = content;
    try {
      await (s.pending = (s.pending ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (s.closed || s.dead || !eventOwned(s.eventId)) return;
        await client.replyStream(s.frame, s.streamId, withLinkedTagHeader(s.target, content || "…", chatTurnUrl(s.target, s.turnId)), false);
      }));
      log.debug({ turnId: s.turnId, len: content.length }, "stream flush ok");
    } catch (e) {
      log.warn({ turnId: s.turnId, err: (e as Error).message }, "stream flush failed; marking dead");
      s.dead = true;
    }
  };
  const scheduleFlush = (s: ActiveStream): void => {
    if (s.flushTimer || s.closed || s.dead) return;
    s.flushTimer = setTimeout(() => void flushStream(s), FLUSH_MS);
  };
  const finalizeStream = async (a: AttachState, s: ActiveStream, timedOut = false, stillWanted?: () => boolean): Promise<void> => {
    if (s.closed) return;
    s.closed = true;
    // 非 brief 路径的父 turn 收口 — subagent turns 一并关 (brief 路径在
    // closeBriefTurn 关, 双关幂等)。
    closeSubagentTurns(a);
    if (s.flushTimer) { clearTimeout(s.flushTimer); s.flushTimer = undefined; }
    if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = undefined; }
    if (s.hardTimer) { clearTimeout(s.hardTimer); s.hardTimer = undefined; }
    // 没正文不写: finish=true 是整条覆盖, 空正文只会把 "…" ack 覆盖成光秃秃的
    // 链接头, 结束处理自己制造错发。气泡保持现有内容, 由 WeCom 6min 窗口自然
    // 到期。dead 流同理只做本地清理。
    // 例外是 hard cap 超时: turn 还在跑, 收口时缀上中间结束语 —— 这时即使没正文
    // 也有话可说, 不算空覆盖。
    const body = timedOut ? [s.acc, STILL_WORKING].filter((x) => x.trim()).join("\n\n") : s.acc;
    if (!s.dead && body.trim() && eventOwned(s.eventId)) {
      const card = detailCardFor(s, a.target);
      try {
        await s.pending?.catch(() => undefined);
        if (!eventOwned(s.eventId)) return;
        if (stillWanted?.() !== false) {
          if (card) {
            s.cardSent = true;
            await client.replyStreamWithCard(s.frame, s.streamId, withLinkedTag(a, body, undefined, s.turnId), true, { templateCard: card });
          } else {
            await client.replyStream(s.frame, s.streamId, withLinkedTag(a, body, undefined, s.turnId), true);
          }
          log.info({ sessionId: a.sessionId, turnId: s.turnId, accLen: s.acc.length, tools: s.tools.length, withCard: !!card, timedOut }, "stream finalize");
        }
      } catch (e) {
        log.warn({ sessionId: a.sessionId, turnId: s.turnId, err: (e as Error).message }, "stream finalize failed");
        s.dead = true;
      }
    } else {
      log.info({ sessionId: a.sessionId, turnId: s.turnId, accLen: s.acc.length, tools: s.tools.length, dead: s.dead }, "stream finalize (no body — not overwriting)");
    }
    if (s.tools.length > 0) {
      turnRegistry.set(s.turnId, {
        tools: s.tools,
        target: a.target,
        expiresAt: Date.now() + TOOL_DETAIL_TTL_MS,
      });
      evictTurns();
    }
    if (a.liveStream === s) a.liveStream = undefined;
  };

  const openStream = (a: AttachState, frame: WsFrameHeaders, streamId: string, eventId = a.activeEventId): ActiveStream => {
    const s: ActiveStream = {
      eventId,
      turnId: newTurnId(),
      frame, streamId,
      target: a.target,
      ...(a.channel ? { dest: a.channel } : {}),
      acc: "", lastSent: "",
      capped: false, closed: false, dead: false, cardSent: false,
      tools: [], sawTool: false,
    };
    // 微信没有 stream 窗口: 到点收口只会多发一条「仍在处理中」, 白占它那几格出站额度 —— 窗口取传输的 caps (微信 24h ≈ 不收); 传输不认的 room 按企微口径 HARD_TIMEOUT_MS。
    s.hardTimer = setTimeout(() => void finalizeStream(a, s, true), placeholderWindowOf(roomOfPrincipal(a.channel || a.target)) || HARD_TIMEOUT_MS);
    log.info({ sessionId: a.sessionId, turnId: s.turnId, streamId }, "stream open");
    return s;
  };

  // Standalone fallback (no live stream / stream dead). Per-attachment FIFO so
  // pushes from a single mirror stay ordered; different mirrors run in parallel.
  // 头挂 chat 详情页的票据: 本轮那条 turn。没有活 turn 可挂 → undefined, 头退回裸
  // `emoji #tag` (withLinkedTagHeader 自己兜)。
  const chatTurnUrl = (target: string, turnId: string | undefined): string | undefined =>
    turnId
      ? buildChatUrl(publicBaseOf(cfg.daemon), cfg.daemon.host, cfg.daemon.port, turnId, roleUniq(target), target)
      : undefined;

  // `[mirror]` / `[corps]` (旧代 `[wezard]`) 系统提示不是答给谁的话, 不标方向。
  const withLinkedTag = (a: AttachState, content: string, seq?: string, turnId?: string): string =>
    withLinkedTagHeader(a.target, content, chatTurnUrl(a.target, turnId ?? a.briefTurnId), seq,
      systemHeadRe("mirror").test(content.trim()) ? undefined : a.replyTo);

  // 空正文一票否决 (近源拦截): 剥掉可能存在的路由头 (`.name:` / `[.name](url):`)
  // 后没有可见内容就不发。中央 chat-gate (last-response 的 SDK 包装) 是最后一道
  // 防线; 这里拦在源头 —— 空内容不进 standalonePending FIFO、不占防抖 buf、
  // 不重置计时器, 免得"空 part 入队 → flush 时 join 出空串"的死角。
  const hasVisibleBody = (content: string): boolean => parseTagHeader(content).body.length > 0;

  // 推到本轮的频道 (人从别的群叫它 → 回那个群)。私聊轮的正文 brief 下在上游
  // turnSilent 已被拦下; 非 brief 的逐条推送在这里兜一道 —— 只放 `[mirror]` /
  // `[corps]` 系统提示 (它们回 home)。
  const sendStandalone = (a: AttachState, content: string, stillWanted?: () => boolean): void => {
    const eventId = a.activeEventId;
    if (!hasVisibleBody(content) || !eventOwned(eventId)) return;
    if (isPrivate(a) && !systemHeadRe("mirror").test(content.trim())) return;
    // P7-S2 严格群: 系统提示照放, 模型正文一律走 chat_reply / chat_say。
    const chatId = replyChatId(a);
    const room = roomOfPrincipal(a.channel || a.target);
    const turnId = a.briefTurnId ?? a.liveStream?.turnId; // 推送是排队异步的, 到发出时 turn 早已收口
    const pieces = splitMarkdown(content, Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
    const chunks = pieces.map((p, i) =>
      withLinkedTag(a, p, pieces.length > 1 ? `${i + 1}/${pieces.length}` : undefined));
    a.standalonePending = a.standalonePending
      .then(async () => {
        for (const c of chunks) {
          if (!eventOwned(eventId) || stillWanted?.() === false) return;
          try {
            const r = await sendMd(room, c);
            if (r.ok) log.info({ sessionId: a.sessionId, turnId, chatId, len: c.length }, "standalone pushed");
            else log.warn({ sessionId: a.sessionId, chatId, err: r.reason }, "standalone push failed");
          } catch (e) {
            log.warn({ sessionId: a.sessionId, chatId, err: errText(e) }, "standalone push failed");
          }
        }
      })
      .catch(() => undefined);
  };

  // Claude Code 启动期的外部 CLAUDE.md 导入确认框停在屏上、而 spawn 按授权口径没有代按
  // (该 cwd 的导入没全部落进 wrc.externalImports.allow): 一条 [mirror] 通知让人回 pane
  // 点 Yes —— 不点的话粘贴会被模态吞掉。同一个 pane 只发一次; 重生会换 pane, 那是新的
  // 一次出生, 该再说一遍。
  const externalImportNoticed = new Set<string>();
  const noticeExternalImports = (a: AttachState | undefined, target: string, blocked: "external-imports" | undefined): void => {
    if (blocked !== "external-imports") return;
    const pane = a?.tmuxPane ?? "";
    const key = `${target}\u0000${pane}`;
    if (externalImportNoticed.has(key)) return;
    externalImportNoticed.add(key);
    const text = "[mirror] ⚠ pane 停在「Allow external CLAUDE.md file imports?」确认框, 需要回 CLI 手动点 Yes 才会继续"
      + " —— corps 未代按: 该 cwd 的外部导入没有全部落进 wrc.externalImports.allow。";
    if (a) sendStandalone(a, text);
    else log.warn({ target, blocked }, "external imports prompt waiting for a human (无附着, 只落日志)");
  };

  // Like sendStandalone but skips withTagHeader — content already contains the tag header (e.g. as a link).
  const sendRaw = (a: AttachState, content: string): void => {
    const eventId = a.activeEventId;
    if (!hasVisibleBody(content) || !eventOwned(eventId)) return;
    const chatId = replyChatId(a);
    const room = roomOfPrincipal(a.channel || a.target);
    const turnId = a.briefTurnId ?? a.liveStream?.turnId;
    a.standalonePending = a.standalonePending
      .then(async () => {
        if (!eventOwned(eventId)) return;
        try {
          const r = await sendMd(room, content);
          if (r.ok) log.info({ sessionId: a.sessionId, turnId, chatId, len: content.length }, "raw pushed");
          else log.warn({ sessionId: a.sessionId, chatId, err: r.reason }, "raw push failed");
        } catch (e) {
          log.warn({ sessionId: a.sessionId, chatId, err: errText(e) }, "raw push failed");
        }
      })
      .catch(() => undefined);
  };

  // Pre-card preamble recovery. Called right before an approval card when the
  // gating tool_use is NOT yet in the jsonl (mirror mode: CC defers the whole
  // tool-terminated turn's flush until the tool resolves — after the card is
  // answered). The "why" text is therefore only in the live pane; capture it,
  // push it ahead of the card, and remember it so the later jsonl-tailed copy
  // is dropped as a dup. Enqueues on standalonePending, which flushBeforeCard
  // awaits — so the card lands after. Fail-safe: any miss → just the card.
  const sendPanePreamble = async (a: AttachState): Promise<void> => {
    if (!cfg.wrc.mirror.panePreamble || !a.tmuxPane) return;
    try {
      const pane = await capturePaneTail(a.tmuxPane, PANE_PREAMBLE_ROWS);
      const text = extractPaneAssistantTail(pane);
      if (!text || findAssistantSend(text) !== -1) return; // nothing new / already queued
      rememberAssistantSend(text);
      sendStandalone(a, text);
      log.info({ sessionId: a.sessionId, len: text.length }, "flushBeforeCard: pushed pane preamble before card");
    } catch (e) {
      log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "pane preamble capture failed");
    }
  };

  // Debounce 聚合: 仅 standalone 路径用。窗口内 onItem 多次落入 → 合并成单条 markdown。
  // 0 关闭时退化为透传。flushStandalone 也用于 detach / teardown 时的 drain。
  // parts 在 enqueue 时已过 hasVisibleBody, flush 端再过滤一遍是纵深防御 ——
  // 防的是绕过 enqueue 直写 buf 的未来代码路径。
  const flushStandalone = (a: AttachState): void => {
    const buf = a.standaloneBuf;
    if (!buf) return;
    a.standaloneBuf = undefined;
    const merged = buf.parts.filter((p) => hasVisibleBody(p)).join("\n\n");
    if (merged) sendStandalone(a, merged);
  };

  const enqueueStandalone = (a: AttachState, content: string): void => {
    if (!hasVisibleBody(content)) return;
    const ms = cfg.wrc.mirror.standaloneDebounceMs;
    if (ms <= 0) {
      sendStandalone(a, content);
      return;
    }
    if (a.standaloneBuf) {
      clearTimeout(a.standaloneBuf.timer);
      a.standaloneBuf.parts.push(content);
      a.standaloneBuf.timer = setTimeout(() => flushStandalone(a), ms);
      return;
    }
    a.standaloneBuf = {
      parts: [content],
      timer: setTimeout(() => flushStandalone(a), ms),
    };
  };

  const recordToolEntry = (s: ActiveStream, item: RenderItem): void => {
    if (item.kind === "tool_use") {
      for (const c of item.calls) {
        s.tools.push({ toolUseId: c.toolUseId, name: c.name, input: c.input });
      }
    } else if (item.kind === "tool_result") {
      // Match by toolUseId; if not found, append a standalone result entry.
      const existing = item.toolUseId
        ? s.tools.find((t) => t.toolUseId === item.toolUseId && t.result === undefined)
        : undefined;
      if (existing) existing.result = item.full;
      else s.tools.push({ toolUseId: item.toolUseId, name: "(result)", input: undefined, result: item.full });
    }
  };

  // ── Outbound deferral (DEFERRED / AWAITING_APPR state machine) ────────
  // 进入 AWAITING_APPR 的唯一触发口是 daemon 真要发卡前调的 flushBeforeCard。
  // 历史上 mirror 这边还做过一次本地 needsApproval 预判直接早闪 standalone, 但那
  // 条路无法预知 hook 会不会被 auto / bypass / 自定义 self-call 放行 — 预判错时
  // 就会出现 standalone 已经发出、随即又新开 stream 的"气泡分裂"。现在去掉,
  // 让 flushBeforeCard 作为单一信号: 发卡的真实路径 → flush as standalone,
  // 不发卡的所有路径 (auto mode、cache、bypass) → deferMs 计时器原地促进到 STREAMING。

  const renderBuf = (buf: RenderItem[]): string =>
    buf.map((i) => ("body" in i ? i.body : "")).filter(Boolean).join("\n\n");

  // Drain any pending standalone debounce so the prior turn's tail content
  // doesn't sandwich into our pre-card flush. Caller already ensured `outbound`
  // points at a deferred slot.
  const flushPendingStandalone = (a: AttachState): void => {
    if (!a.standaloneBuf) return;
    clearTimeout(a.standaloneBuf.timer);
    flushStandalone(a);
  };

  // Skill 反馈 (/model 的 "Switch model to …" 等) 是用户敲完命令正在等的回执 ——
  // 不进 standaloneDebounceMs 防抖窗 (默认 30s, 对交互回执就是纯延迟)。先清掉
  // 在途 debounce 缓冲保序 (同批 drain 里先到的 user 回显不能被反超), 再立即发。
  const sendStandaloneNow = (a: AttachState, content: string): void => {
    flushPendingStandalone(a);
    sendStandalone(a, content);
  };

  // Path A: a needs-approval tool_use just landed. Aggregate the buffer as one
  // standalone, send it BEFORE the approval card race, transition to AWAITING_APPR.
  const discardUnownedOutbound = (a: AttachState, out: OutboundState): boolean => {
    if (eventOwned(out.eventId)) return false;
    if (out.kind === "deferred") clearTimeout(out.timer);
    if (a.outbound === out) a.outbound = undefined;
    return true;
  };
  const promoteToStandalone = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    clearTimeout(out.timer);
    const md = renderBuf(out.buf);
    a.outbound = { kind: "awaiting_appr", eventId: out.eventId, frame: out.frame, streamId: out.streamId };
    flushPendingStandalone(a);
    if (md) sendStandalone(a, md);
    log.info(
      { sessionId: a.sessionId, items: out.buf.length, mdLen: md.length },
      "outbound: DEFERRED → AWAITING_APPR (needs-approval flush)",
    );
  };

  // Path C: turn ended inside the deferral window (fast pure-text reply, or
  // an end-to-end tool turn that happened to fit in the window). The inbound's
  // streamId is already showing a "loading" bubble in WeCom (server polls us
  // for every msg.msgid; we haven't replied to this one) — sending a separate
  // standalone leaves that loading bubble dangling until WeCom's ~6-min
  // server-side timeout. Push the buffered content into the held streamId
  // with finish=true so the bubble fills + closes in one shot.
  //
  // Split mirrors the STREAMING tool→FINAL_text rule: if buf saw a tool AND
  // ends with a run of final-text items, peel that run out into a standalone
  // so the answer gets its own bubble (preview = real answer, not tool noise).
  // Pure-text turn or no trailing final text → no split, all into streamId.
  const exitDeferredAsFinalStream = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    clearTimeout(out.timer);
    const buf = out.buf;
    const sawTool = buf.some((i) => i.kind === "tool_use" || i.kind === "tool_result");
    let bubbleEnd = buf.length;
    if (sawTool) {
      while (bubbleEnd > 0) {
        const it = buf[bubbleEnd - 1]!;
        if (it.kind === "text" && it.final === true) bubbleEnd--;
        else break;
      }
    }
    const bubbleItems = buf.slice(0, bubbleEnd);
    const trailingFinal = buf.slice(bubbleEnd);
    const bubbleMd = renderBuf(bubbleItems);
    const trailingMd = renderBuf(trailingFinal);
    a.outbound = undefined;
    flushPendingStandalone(a);
    void (async () => {
      try {
        // 有正文才写旧 streamId (收入 stream); 空缓冲一个字都不写 —— 否则
        // loading 气泡被 " " 覆盖, 结束处理自己凭空制造一条空消息。
        // P7-S2 严格群: 终句不写流 (占位保持, 交付走 chat_reply)。
        if (bubbleMd && eventOwned(out.eventId)) await client.replyStream(out.frame, out.streamId, withLinkedTag(a, bubbleMd), true);
      } catch (e) {
        log.warn(
          { sessionId: a.sessionId, err: (e as Error).message },
          "exit-deferred finalize failed; falling back to standalone",
        );
        if (bubbleMd && eventOwned(out.eventId)) sendStandalone(a, bubbleMd);
      }
      if (trailingMd && eventOwned(out.eventId)) sendStandalone(a, trailingMd);
    })();
    log.info(
      { sessionId: a.sessionId, items: buf.length, bubbleLen: bubbleMd.length, trailingLen: trailingMd.length, sawTool },
      "outbound: DEFERRED → IDLE (turn_end, finalized to streamId)",
    );
  };

  // Path B: deferral timer fired without a needs-approval tool. Open a normal
  // stream and replay the buffer through onItem — it'll flow through the
  // STREAMING branch since outbound is now undefined.
  const promoteToStream = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    const { buf, frame, streamId } = out;
    a.outbound = undefined;
    const s = openStream(a, frame, streamId, out.eventId);
    a.liveStream = s;
    if (buf.length === 0) {
      // Empty buffer — claude still thinking. Send the "…" ack so the user
      // sees the bubble; subsequent items grow it as today.
      void (async () => {
        try {
          if (!eventOwned(s.eventId) || s.closed) return;
          await (s.pending = client.replyStream(frame, streamId, withTagHeader(a.target, "…"), false));
        } catch (e) {
          log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "stream initial ack failed");
        }
      })();
    }
    log.info(
      { sessionId: a.sessionId, items: buf.length, turnId: s.turnId },
      "outbound: DEFERRED → STREAMING (timer)",
    );
    for (const item of buf) onItem(a, item);
  };

  const enterDeferred = (a: AttachState, frame: WsFrameHeaders, streamId: string): void => {
    // Safety net: if nothing ever arrives (inject stuck, claude crashed, or
    // claude went silent forever), promote-to-stream after 5 min to clean up.
    // The REAL deferral window (cfg.wrc.mirror.outboundDeferMs) is armed by
    // handleDeferredItem when the first tail item lands — measuring from "claude
    // starts producing" not from "dispatch starts", which would otherwise fire
    // during inject latency (typical 1-4s for tmux paste verify) + post-inject
    // thinking gap (often 5-15s for non-trivial prompts) and falsely promote
    // an empty buffer before any tool_use can be evaluated for approval-needs.
    const SAFETY_MS = 5 * 60_000;
    const timer = setTimeout(() => promoteToStream(a), SAFETY_MS);
    a.outbound = { kind: "deferred", eventId: a.activeEventId, buf: [], frame, streamId, timer };
    log.info({ sessionId: a.sessionId, safetyMs: SAFETY_MS }, "outbound: IDLE → DEFERRED (safety net)");
  };

  // Buffer / decide while in DEFERRED. user_text is CLI-side typing (not the
  // WeCom inbound), unrelated to this turn — drop. tool_use triggers Path A
  // when ANY parallel call needs approval. First item arms the short window;
  // subsequent items don't reset (bounded promote delay).
  const handleDeferredItem = (a: AttachState, item: RenderItem): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    if (item.kind === "turn_end") {
      exitDeferredAsFinalStream(a);
      return;
    }
    if (item.kind === "user_text") return;
    // Skill outputs (e.g. /model) bypass deferred filtering — emit directly
    // as a standalone bubble so the user sees the result immediately.
    if (item.kind === "skill_output") {
      if (!item.quiet) sendStandaloneNow(a, item.body);
      return;
    }
    const wasEmpty = out.buf.length === 0;
    out.buf.push(item);
    if (wasEmpty) {
      // First activity from claude — swap the safety net for the short defer
      // window. flushBeforeCard 会在真要发卡前把 buf 转 AWAITING_APPR; 没卡可发
      // 时这个计时器到点就 promoteToStream, 让 bypass/auto 场景也只走一条 stream。
      clearTimeout(out.timer);
      const deferMs = cfg.wrc.mirror.outboundDeferMs;
      out.timer = setTimeout(() => promoteToStream(a), deferMs);
      log.info({ sessionId: a.sessionId, deferMs, kind: item.kind }, "outbound: first item → short defer armed");
    }
  };

  // ── Brief mode ────────────────────────────────────────────────────────
  // 每个 turn 挂一条气泡: ack 时就写进 `tag 详情链接 …` (finish=false, 不立刻关掉),
  // 让群里从收到消息那一刻起就有详情页入口。收口时:
  //   • 正文到位 → 以 `链接 正文` 覆盖这条气泡。
  //   • 始终没正文 / 过 6min 窗口 → 以最新 CoT 进度行 (没有则纯 `链接`) 收口。
  //   • 气泡已收口或无气泡 turn (CLI 侧发起) → 正文另发一条 standalone。
  // 其它所有 item 只写入 turn detail store。
  // 能证明"assistant 已经在产出"的 item —— 见到它们才补开无气泡 turn。
  const BRIEF_TURN_OPENERS = new Set<RenderItem["kind"]>(["text", "tool_use", "tool_result", "skill_output"]);
  // 父 agent 自己的发言 —— 只有这些能推翻"上一条消息说完了"的收口意图。其余 item
  // (tool_result / 完成通知 / 平台注入的 user 行) 都不是父侧产出, 只把欠着的那次
  // 软收口往后顺延, 不销欠账。见 onItem 的 softOwed 分支。
  // turn_end / goal_start 同样销欠账 —— 一个是权威收口 (软形态会在紧随其后的分支里
  // 重新记上欠账), 一个是整个 turn 交给 goal 模式接管。
  const SOFT_END_CANCELLERS = new Set<RenderItem["kind"]>(["text", "thinking", "tool_use", "turn_end", "goal_start"]);

  // ── CoT 进度行 (brief 气泡) ─────────────────────────────────────────
  // 一轮里正文要等 final text 才落地, 中间几十秒到几分钟气泡只有一个 "…"。这里把最新的
  // thinking / 工具调用覆盖进这条还没收口的气泡, 让群里看得到进展。三条硬约束:
  //   • 只写"还没收口的气泡" —— 结论一到 finishBubble 就用 `链接 正文` 整条替换, 进度
  //     不会留在最终气泡里 (这是它与已下线的 thinkStyle 的分界线: 那次是把整轮 reasoning
  //     拼进正文, 单条体积翻几倍被 md-chunk 切成多页刷屏);
  //   • 单行定长 (COT_MAX_CHARS), 无论 thinking 多长恒定一行, 不存在刷屏可能;
  //   • 节流 —— 气泡刷新是整条内容重发, 高频 thinking 不能 1:1 打到 stream 上。
  const COT_MAX_CHARS = 100;
  const COT_FLUSH_MS = 1500;

  // 压成一行的进度片段, 纯文本上气泡 (不包代码段)。safeForMarkdown 必须先于截断:
  // 进度行与链接头同行, thinking 里的 `[]`<>` 会戳破链接与排版。尾随的省略号 =
  // "还在进行中"; 截断与进行中共用同一个 …, 不叠加两个。
  const cotLine = (s: string): string => {
    const flat = safeForMarkdown(s.replace(/\s+/g, " ").trim());
    return flat ? `${flat.slice(0, COT_MAX_CHARS)}…` : "";
  };

  const cotToolLabel = (calls: Array<{ name: string; input: unknown }>): string =>
    calls.map((c) => `${c.name} ${renderToolInputCompact(c.input, 60)}`.trim()).join(" / ");

  const clearCot = (a: AttachState): void => {
    if (a.cotTimer) { clearTimeout(a.cotTimer); a.cotTimer = undefined; }
    a.cotText = undefined;
    a.cotTool = undefined;
  };

  /** 回执轮的 CoT 静默判定已随事件表退役 (room 模型): CoT 进度一律允许推进。 */
  const receiptProgress = (_a: AttachState, _text?: string): boolean => true;
  const flushCot = async (a: AttachState): Promise<void> => {
    a.cotTimer = undefined;
    // P7-S2 严格群: CoT 进度行不出站, 占位保持「…」。
    // 展示选取: assistant text (含 thinking) 优先; 没有新 text 时才落最新 tool_use。
    const text = a.cotText ?? a.cotTool;
    a.cotText = undefined;
    a.cotTool = undefined;
    const b = a.briefBubble;
    const turnId = a.briefTurnId;
    // 收口后这一路全部失效: 气泡要么已 done, 要么 turn 已经换人/清空。
    if (!text || !b || b.done || !turnId || a.briefConcluded || !bubbleOwned(a, b) || !receiptProgress(a, text)) return;
    a.cotLastSent = text;
    try {
      await (b.pending = (b.pending ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (b.done || a.briefBubble !== b || a.briefTurnId !== turnId || !bubbleOwned(a, b) || !receiptProgress(a, text)) return;
        // 非终态刷新 (进度行): 传输没有 update / 气泡没开成 = 静默跳过, 不影响收口。
        if (b.handle) await transportOf(b.room)?.placeholder?.update?.(b.handle, briefLine(a, turnId, text));
      }));
    } catch (e) {
      log.debug({ sessionId: a.sessionId, turnId, err: (e as Error).message }, "brief: cot refresh failed");
    }
  };

  /** 推进气泡里的 CoT 进度。节流窗口内到达的多条只留最后一条 —— 进度永远只展示"最新"。 */
  const updateBriefProgress = (a: AttachState, raw: string): void => {
    const b = a.briefBubble;
    if (!b || b.done || a.briefConcluded || !bubbleOwned(a, b) || !receiptProgress(a, raw)) return;
    const line = cotLine(raw);
    if (!line) return;
    a.cotText = line;
    if (a.cotTimer) return;
    a.cotTimer = setTimeout(() => void flushCot(a), COT_FLUSH_MS);
  };

  /** tool_use 进度进 tool 槽 (不顶掉待发的 assistant text): flush 时 text 优先,
   *  只有没有新 text 的窗口才把最新 tool 行刷上气泡。节流与 text 共用一个计时器。 */
  const updateBriefToolProgress = (a: AttachState, raw: string): void => {
    const b = a.briefBubble;
    if (!b || b.done || a.briefConcluded || !bubbleOwned(a, b) || !receiptProgress(a, raw)) return;
    const line = cotLine(raw);
    if (!line) return;
    a.cotTool = line;
    if (a.cotTimer) return;
    a.cotTimer = setTimeout(() => void flushCot(a), COT_FLUSH_MS);
  };

  // 链接落到 chat 视图: 默认选中本 turn 所属的 #tag, 贴底显示整条会话。turnId 依旧
  // 是凭据 (不可枚举), 只是页面从"一个 turn"扩成"这个 chat 的全部会话"。
  // wizard 名字作为 ww_uniq 传下去, 让同一个 wizard 的所有 turn 详情都复用一个 WeCom 窗口。
  // 头怎么写归 chatHead (默认 wizard 在 home 群: 企微只留名字链接, 微信不写头); 头与正文都空时留 `…`, 不发空气泡。
  const briefLine = (a: AttachState, turnId: string, rest: string): string =>
    headed(chatHead(a.target, chatTurnUrl(a.target, turnId)), rest) || "…";

  // WeCom 客户端收到 finish=true 后仍有打字机动画要播放, standalone 排队前留一小段渲染时间。
  const BUBBLE_FINISH_SETTLE_MS = 600;
  const finishBubble = async (a: AttachState, b: BriefBubble | undefined, content: string, raw = false): Promise<void> => {
    if (!b || b.done || !bubbleOwned(a, b)) return;
    const owner = b.owner;
    b.done = true;
    clearTimeout(b.hardTimer);
    if (a.briefBubble === b) a.briefBubble = undefined;
    // 气泡要定稿了 —— 排队中的 CoT 进度必须撤掉, 否则它会把 `链接 正文` 覆盖回进度行。
    clearCot(a);
    const p = (async () => {
      try {
        await b.pending?.catch(() => undefined);
        if (b.owner !== owner || !bubbleOwned(a, b)) return;
        // cover = finish=true 整条覆盖; 没成 (没句柄 / 过窗口 / 频道帖不做 stream / 被拒) 同样走下面的 standalone 兜底。
        const ph = transportOf(b.room)?.placeholder;
        if (!b.handle || !ph || !(await ph.cover(b.handle, raw ? (content || " ") : withLinkedTag(a, content || " ")))) throw new Error("placeholder cover refused");
        // 给 WeCom 客户端留一点时间完成打字机动画, 再放行 standalone 队列。
        await new Promise<void>((r) => setTimeout(r, BUBBLE_FINISH_SETTLE_MS));
      } catch (e) {
        log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "brief: bubble finish failed; standalone fallback");
        if (content.trim()) raw ? sendRaw(a, content) : sendStandalone(a, content);
      }
    })();
    // 链入 standalonePending, 后续 sendStandalone/sendRaw 自然等 finish 完成。
    a.standalonePending = a.standalonePending.then(() => p).catch(() => undefined);
    return p;
  };

  const finishBriefBubble = (a: AttachState, content: string, raw = false): Promise<void> => finishBubble(a, a.briefBubble, content, raw);

  // 让一个已建好记录的 turn 成为活跃 turn。turn 级状态在这里统一归零 —— 唯一入口。
  const openBriefTurn = (a: AttachState, q: QueuedTurn): void => {
    a.briefTurnId = q.turnId;
    a.briefBubble = q.bubble;
    a.briefIsSlash = q.isSlash;
    a.briefHadTool = false;
    a.briefConcluded = false;
    a.briefLastText = undefined;
    a.cotLastSent = undefined;
    clearCot(a); // turn 级状态 —— 进度行跟着气泡走, 不能跨 turn 残留
    log.info({ sessionId: a.sessionId, turnId: q.turnId, isSlash: q.isSlash }, "brief: turn started");
  };

  // 上下文断点落一条独立记录 —— 清空/轮换发生在两轮之间, 分隔线就画在两轮之间。
  // 挂在"下一轮"上等于要等人再开口才显形, 而那一轮还可能被当成空壳 turn 丢掉。
  // sessionId 记断点之后的那个: detail-store 的轮换判定以它为基准, 免得紧随其后的
  // 第一轮又被判成一次轮换、多画一条线。
  const markCut = (target: string, sessionId: string, cut: CtxCut): void => {
    recordMark({ id: newMarkId(), target, sessionId, cut });
    log.info({ target, sessionId, cut }, "detail: context cut marked");
  };

  const PENDING_FROM_TTL_MS = 5 * 60_000;
  /** 同上, 出处那一枚印章。 */
  const consumeFrom = (a: AttachState): TurnFrom | undefined => {
    const p = a.pendingFrom;
    a.pendingFrom = undefined;
    return p && Date.now() - p.at <= PENDING_FROM_TTL_MS ? p.from : undefined;
  };

  /** 公开派活的那个同伴 —— 回复的头要标给它 (见 AttachState.replyTo)。 */
  const publicPeer = (from: TurnFrom | undefined): string | undefined =>
    from?.kind === "peer" && from.public ? from.from : undefined;

  /** reload 后 tail 从 EOF 接上: 正在跑的这一轮的开头那句已在身后, 它的印章随旧进程没了。
   *  那句话自己带着出处 —— 信封 (定时任务 / 老转录), 或 room 唤醒头 + 触发行 (见 turn-opening.ts); 都读不出 = undefined。 */
  const openingOf = (a: AttachState): { channel: string; speaker?: string; from?: TurnFrom; query: string } | undefined => {
    const t = a.jsonlPath ? lastUserTurn(a.jsonlPath, a.openingOffset) : undefined;
    a.activeEventId = t?.env?.eventId;
    return turnOpening(t, baseOfKey(a.target), (name) => wizardStore()?.byName(stripSigil(name))?.target, deps.roomOfHash);
  };

  /** 频道印章: 有新印章就换频道; 没有则 `reset` (CLI 手敲 / 人从聊天发起) 回到
   *  home, 其余续写 (收口后的补写) 沿用上一轮。`from` = 本轮的出处, 答给谁跟着频道走。
   *  返回 reload 后从 transcript 读回的开头那句 (见 openingOf), 没读到 = undefined。 */
  const consumeChannel = (a: AttachState, reset: boolean, from: TurnFrom | undefined): string | undefined => {
    const p = a.pendingChannel;
    a.pendingChannel = undefined;
    const seeded = a.channelSeeded;
    a.channelSeeded = true;
    if (p && Date.now() - p.at <= PENDING_FROM_TTL_MS) {
      a.channel = p.channel === baseOfKey(a.target) ? undefined : p.channel;
      a.speaker = p.speaker;
      a.replyTo = publicPeer(from);
      a.convFrom = from;
    } else if (reset) {
      a.channel = undefined;
      a.speaker = undefined;
      a.replyTo = undefined;
      a.convFrom = undefined;
    } else if (from) {
      a.convFrom = from;
    } else if (!seeded) {
      // reload 后的第一轮续写: 内存里的频道随进程没了, 缺省 = home 会把一段私聊的
      // 后续记成群里公开说的 (rolepage 上私聊窗口从此不再更新), 私聊的终句还会推进群。
      // 先信这一轮开头那句自带的信封; 没有 (人在 home / CLI 里说的) 才接回最近一轮的印章 ——
      // 刚出生的克隆没有「最近一轮」, 只能靠信封。
      const opening = openingOf(a);
      const last = opening ?? lastChannelOf(a.target);
      if (last) {
        a.channel = last.channel === baseOfKey(a.target) ? undefined : last.channel;
        a.speaker = last.speaker;
        a.replyTo = publicPeer(last.from);
        a.convFrom = last.from;
      }
      return opening?.query;
    }
    // 私聊派来的活 (不是回执) 这一轮必是私聊, 不论印章带没带频道: 进群的只能是人问的事的
    // 交代与显式公开。带 task 的 fork 克隆就只有出处、没有频道印章, 退回 home 就把私聊派的活答进了群。
    if (from?.kind === "peer" && !from.public && !from.receipt && !from.transferred) {
      a.channel = "";
      a.speaker = undefined;
      a.replyTo = undefined;
    }
    return undefined;
  };
  /** 本轮落 turn 记录的频道字段。 */
  const channelFields = (a: AttachState): { channel: string; speaker?: string; eventId?: string } =>
    ({ channel: a.channel ?? baseOfKey(a.target), speaker: a.speaker, eventId: a.activeEventId });
  /** 私聊轮: 回复只落 turn 记录。 */
  const isPrivate = (a: AttachState): boolean => a.channel === "";
  /** 本轮回复该推去的 chatId。 */
  const replyChatId = (a: AttachState): string => stripPrincipalPrefix(a.channel || a.target);


  // 详情页要按后端的名字称呼它 ("Claude 正在思考" / "CodeBuddy 正在思考") —— 后端
  // 由 transcript 落盘路径唯一确定, 所以每次开 turn 时现算, 不必额外记在 AttachState 上。
  const cliOf = (a: AttachState): CliBackendName | undefined =>
    a.jsonlPath ? backendForPath(a.jsonlPath).name : undefined;

  // ── 印章 (见 Seal) ──────────────────────────────────────────────
  // 盖在行上而不是格子里: 注入时记下, 行在 transcript 里露面时认领。比回显去重的 60s 活得久 ——
  // 排在长轮后面的那一行露面时早过了 60s, 认不出就会被当成人在 CLI 里敲的。
  const SEAL_TTL_MS = 2 * 3600_000;
  const sealKeys = (text: string): string[] => {
    const t = cleanUserText(text);
    if (!t.startsWith("/")) return t ? [t] : [];
    const head = t.split(/\s+/, 1)[0] ?? t;
    const args = t.slice(head.length).trim();
    return [t, `\`${head}${args ? ` ${args}` : ""}\``];
  };
  const pushSeal = (a: AttachState, s: Seal): void => {
    const now = Date.now();
    a.seals = [...(a.seals ?? []).filter((x) => now - x.at <= SEAL_TTL_MS), s];
  };
  /** 露面的这一行认领它的印章, 先注入的先认。CLI 把排队的几句并成一行时, 包含在里面的都算
   *  露过面, 出处取第一枚。认不出 = undefined。 */
  const takeSeal = (a: AttachState, said: string, pick: (x: Seal) => boolean = () => true, eventId?: string): Seal | undefined => {
    const t = said.trim();
    const hit = (x: Seal): boolean => pick(x) && (eventId ? x.eventId === eventId : !x.eventId && x.keys.some((k) => k === t || (k.length >= 8 && t.includes(k))));
    const seals = a.seals ?? [];
    const hits = seals.filter(hit);
    // CLI 把排队的几句并成一行, 这一轮只能有一个去向: 里面有私聊的那句就是私聊 —— 它的答复不能
    // 跟着人的话进群; 没有才轮到人从聊天说的那句 (它的轮次与气泡早已建好)。
    const first = hits.find((x) => x.channel === "") ?? hits.find((x) => !!x.turn) ?? hits[0];
    if (!first) return undefined;
    a.seals = seals.filter((x) => !hit(x));
    hits.filter((x) => x !== first && x.turn && !x.activated).forEach((x) => mergedAway(a, x.turn!));
    return first;
  };
  /** 人那句被并进了一轮私聊: 它预建的气泡与轮次收口成一个链接 —— 答复不进群, 也不让气泡挂到超时。 */
  const mergedAway = (a: AttachState, q: QueuedTurn): void => {
    void finishBubble(a, q.bubble, briefLine(a, q.turnId, "（这句和一段私聊并成了一轮, 答复只在 rolepage）"), true);
    recordTurnClose(q.turnId);
  };
  /** 人在聊天里说的那一句接成活跃 turn: 收掉在跑的那一轮, 频道与发话人取它自己的印章。
   *  `at` = 那一行落盘的时刻: 排队的那句从这一刻才开始被处理, 轮次的起点以它为准; 闲时当场接上就是投递那一刻。 */
  const activateDispatch = (a: AttachState, s: Seal, at = s.at): void => {
    const q = s.turn!;
    if (a.briefTurnId && a.briefTurnId !== q.turnId) closeBriefTurn(a);
    a.activeEventId = s.eventId;
    s.activated = true;
    a.queryEpoch = (a.queryEpoch ?? 0) + 1; // WeCom 侧的新一轮同样是 query 边界
    a.turnFromChat = true;                  // 出处确凿: 这一轮有 frame, 群里就是它的主场
    a.pendingFromCli = false;               // 人改从聊天里说话了, 之前那条 CLI 输入不再是出处
    // 人说的这一轮没有同伴出处: 别的行认领了、还没开出轮的印章被这一句接管, 一并作废。
    a.pendingFrom = undefined;
    a.pendingBriefQuery = undefined;
    a.pendingChannel = { channel: s.channel ?? baseOfKey(a.target), speaker: s.speaker, at: Date.now() };
    consumeChannel(a, true, undefined);
    recordTurnStart({ id: q.turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: s.query.trim() || undefined, createdAt: at, ...channelFields(a), ...(s.rawQuery?.trim() ? { rawQuery: s.rawQuery } : {}) });
    openBriefTurn(a, q);
  };
  /** 一句插话记进它插进的那一轮: 出处、频道、发话人都取它自己的印章 (没写频道 = 在 home 里开口)。 */
  const injectInto = (turnId: string, a: AttachState, s: Seal, ts: number): void =>
    recordTurnInject(turnId, { ts, body: s.query.trim(), ...(s.from ? { from: s.from } : {}), channel: s.channel ?? baseOfKey(a.target), ...(s.speaker ? { speaker: s.speaker } : {}) });
  /** `attachment.queued_command` 露面: 那句被正在跑的这一轮中途吃进去了。认领它的印章记成插话。
   *  人从聊天里说的那句 (印章带预建的轮) 不在这里认: 它已有自己的轮次记录。认不出 (人在 CLI 里
   *  忙时敲的) 不记 —— 说不清是谁、在哪个频道说的。 */
  const interject = (a: AttachState, said: string, ts: number, eventId?: string): void => {
    if (!a.briefTurnId) return;
    const s = takeSeal(a, said, (x) => !x.turn, eventId);
    if (s) injectInto(a.briefTurnId, a, s, ts);
  };
  /** 一行注入露面了: 把它的印章落成下一轮的出处 / 频道。返回认领到的印章。`ts` = 那一行落盘的时刻。 */
  const bindLine = (a: AttachState, said: string, ts?: number, eventId?: string): Seal | undefined => {
    const s = takeSeal(a, said, undefined, eventId);
    if (!s) return undefined;
    if (s.turn) {
      if (!s.activated) activateDispatch(a, s, ts);
      return s;
    }
    // 忙时贴进去、正在跑的那一轮还没出终句: 它是插进那一轮的话 (priority now), 那一轮的
    // 回复仍归原来那一方, 这句记成那一轮的一条插话。闲时贴进去的、或上一轮已经说完的, 才是新一轮的开头。
    if (a.briefTurnId && !a.briefConcluded && !s.fresh) { injectInto(a.briefTurnId, a, s, Date.now()); return s; }
    if (a.briefTurnId) closeBriefTurn(a);
    a.activeEventId = s.eventId;
    const now = Date.now();
    a.pendingFrom = s.from ? { from: s.from, at: now } : undefined;
    // 没写频道的注入等同在 home 里开口: 印章就是全部出处, 不沿用上一轮的。
    a.pendingChannel = { channel: s.channel ?? baseOfKey(a.target), speaker: s.speaker, at: now };
    a.pendingBriefQuery = s.query;
    a.pendingBriefAt = ts;
    if (!briefMode(a)) {
      consumeChannel(a, false, consumeFrom(a));
      if (a.liveStream && !a.liveStream.closed) a.liveStream.dest = s.channel ?? baseOfKey(a.target);
    }
    return s;
  };

  const startBriefTurn = async (a: AttachState, inbound: ReplyHandle, room: string, isSlash = false, userQuery = "", channel?: string, speaker?: string, eventId?: string): Promise<void> => {
    const turnId = newTurnId();
    // hardTimer 兜底: turn 若无终句 / turn_end 收口 (卡死/漏收), 到点仍收气泡。
    const bubble: BriefBubble = { room, done: false, owner: eventId, expires: Date.now() + placeholderWindowOf(room) };
    const q: QueuedTurn = { turnId, bubble, isSlash };
    armBriefBubble(a, bubble, turnId, channel);
    const seal: Seal = { eventId, keys: sealKeys(userQuery), at: Date.now(), query: userQuery, channel, speaker, fresh: true, turn: q };
    // 对方闲着 → 这一句就是下一轮, 当场接上。正忙 (在跑别人的回执 / 派活 / 上一句) 就先排着:
    // 那一轮的回复不能流进这一句的气泡, 等它在 transcript 里露面再接 (bindLine)。turn 记录
    // 先建好, ack 里的链接点得开。斜杠命令的行未必露面, 当场接。
    const queued = !isSlash && idleVerdict(a.target) === false;
    pushSeal(a, seal);
    if (queued) recordTurnStart({ id: turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: userQuery.trim() || undefined, eventId, channel: channel ?? baseOfKey(a.target), speaker });
    else activateDispatch(a, seal);
    // Durable normal inputs arrive only after the preceding full turn; expired bubbles use the final outbox standalone path.
    // ack 即详情链接。URL 的三个入参 (turnId / target / host) 在收消息这一刻全部已知 ——
    // turnId 是本地生成的, 详情页记录也已在 recordTurnStart 建好, 所以不必等 CLI 产出,
    // 也不必猜后端: codebuddy 那种几十秒后才落盘的轮, 入口从第一秒就在。
    // 尾随 `…` 表示"正文还没到", 正文到位时整条内容被 `链接 正文` 覆盖。
    try {
      // 句柄在 pending 链里就位: 后面的刷新 / 收口都先等 pending, 看到的一定是 open 之后的 handle。
      const ph = transportOf(room)?.placeholder;
      await (bubble.pending = (ph?.open(inbound, briefLine(a, turnId, "…")) ?? Promise.resolve(undefined)).then((h) => { bubble.handle = h; return h; }));
    } catch (e) {
      log.warn({ sessionId: a.sessionId, turnId, err: (e as Error).message }, "brief: turn ack failed");
    }
  };

  /** reload 后的第一笔产出: 那一轮多半还是旧进程开的那条记录 (内存里的 briefTurnId 随进程没了) ——
   *  另开一轮就把一件活切成几段、每段都带着开头那句。只在 transcript 最后那句问话正是它的问话时接回,
   *  频道与出处取它自己记下的; 对不上 (旧进程收口前就有了新问话) 照常开新的。 */
  const resumeOpenTurn = (a: AttachState): boolean => {
    if (a.channelSeeded) return false;
    const head = (t: string | undefined): string => (t ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const opening = a.jsonlPath ? lastUserTurn(a.jsonlPath, a.openingOffset) : undefined;
    const said = head(opening?.text);
    const eventId = opening?.env?.eventId;
    const r = openTurnsOf(a.target, a.sessionId).find((t) => eventId ? t.eventId === eventId : !!said && head(t.userQuery) === said);
    a.activeEventId = eventId;
    if (!r) return false;
    a.channelSeeded = true;
    a.pendingFrom = undefined;
    a.pendingChannel = undefined;
    a.channel = r.channel === undefined || r.channel === baseOfKey(a.target) ? undefined : r.channel;
    a.speaker = r.speaker;
    a.convFrom = r.from;
    a.replyTo = publicPeer(r.from);
    a.turnFromChat = a.turnFromChat ?? true;
    a.briefTurnId = r.id;
    a.briefBubble = undefined; // replyBubbles 已随事件表退役; 占位覆盖走 daemon 的 bubble-frames 表
    a.briefIsSlash = false;
    a.briefHadTool = r.items.some((it) => it.t === "tool_use");
    a.briefConcluded = false;
    a.briefLastText = undefined;
    log.info({ sessionId: a.sessionId, turnId: r.id }, "brief: turn resumed after reload");
    return true;
  };

  // 无气泡 turn。CLI 侧自己开的一轮 (WeCom 从没发过消息, 拿不到 frame/streamId), 以及
  // 收口后仍有 item 补写进来的情况, 都要有一个 turn 承接 —— 否则每条 tool/text 都掉进
  // fallback standalone, 一轮工具密集的对话能在群里刷出几十条散装气泡。这里只推一条
  // 详情链接当入口, 其余全部收进 turn 页, 与 WeCom 侧发起的 turn 表现一致。
  const ensureBriefTurn = (a: AttachState): void => {
    if (a.briefTurnId) return;
    const query = a.pendingBriefQuery?.replace(/^> ?/gm, "").trim();
    const at = a.pendingBriefAt;
    a.pendingBriefQuery = undefined;
    a.pendingBriefAt = undefined;
    if (!query && a.pendingFromCli !== true && resumeOpenTurn(a)) return;
    const turnId = newTurnId();
    // 出处继承: 有真人 CLI 输入行开头 → CLI 轮; 否则 (收口后的补写、peer 注入
    // 开出的轮) 沿用上一轮 —— 那些续写属于同一场对话, 不该改变可见性。
    const fromCli = a.pendingFromCli === true;
    a.pendingFromCli = false;
    a.turnFromChat = fromCli ? false : a.turnFromChat ?? true;
    const fresh = consumeFrom(a);
    const opened = consumeChannel(a, fromCli, fresh);
    const from = fresh ?? a.convFrom;
    recordTurnStart({ id: turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: query || opened || undefined, from, ...channelFields(a), ...(query && at ? { createdAt: at } : {}) });
    a.briefTurnId = turnId;
    a.briefBubble = undefined;
    a.briefIsSlash = false;
    a.briefHadTool = false;
    a.briefConcluded = false;
    a.briefLastText = undefined;
    clearCot(a);
    // 详情链接不在这里单独发 — 本轮的每条 standalone 都由 withLinkedTag 自带
    // (chatTurnUrl 读的正是 a.briefTurnId)。静默轮没有 standalone 可搭车, 那就
    // 一条都不发: 群里只该出现有正文的消息, 纯入口提示是噪音。
    log.info({ sessionId: a.sessionId, turnId, fromCli }, "brief: turn started (CLI-side, no bubble)");
  };

  // 本轮出现过工具调用 / tool_result / 非 final 文本 —— 只记状态: 详情链接从 ack 起
  // 就挂在气泡里, 无需再推一次。气泡仍然不关, 等正文到来后以 `链接 正文` 覆盖收口。
  const markBriefTool = (a: AttachState): void => {
    if (!a.briefTurnId) return;
    a.briefHadTool = true;
  };

  // 本轮结论落地, 只生效一次:
  //   • 气泡仍开 (ack 时的 `链接 …` 还在) → 以 `链接 正文` 覆盖收口; ensureBriefTurn
  //     暂存的 header 跟着 bubble 收口一并丢 (气泡内已自带链接)。
  //   • 气泡已收 (过 6min 窗口 / 已收口) 或无气泡 turn (CLI 侧发起) → 把暂存 header
  //     拼到 body 前缀一并 standalone, 一条消息含详情入口 + 正文。
  //   • body 为空 → 一个字不发, 顺手清掉 header, 不留"只有链接"的空消息。
  //   • 同一 query 轮次内的第二份近似终稿 → 只记进 turn/detail, 不再投递 (见下)。
  //
  // 重复终稿: 平台把"一个后台子agent 完成"展开成结果 + 完成通知两条独立 user 注入,
  // 模型被唤醒两次、各写一遍完整终稿。briefConcluded 只在 turn 内幂等 —— turn 一收,
  // 下一条 text 就是 BRIEF_TURN_OPENER, 补开新 turn 再投一次。判据只能跨 turn:
  // 同一 query 轮次 (queryEpoch 未推进 = 中间没有真实用户输入) + 与上一份终稿高度
  // 近似 = 重复。气泡仍开的 turn 不在此列 —— 那是 WeCom 自己发起的一轮, 必须收口。
  const isDuplicateConclusion = (a: AttachState, body: string): boolean =>
    a.lastConcludedBody !== undefined
    && a.lastConcludedEpoch === (a.queryEpoch ?? 0)
    && Date.now() - (a.lastConcludedAt ?? 0) < DUP_CONCLUSION_WINDOW_MS
    && (!a.briefBubble || a.briefBubble.done)
    && textSimilarity(a.lastConcludedBody, body) >= DUP_CONCLUSION_RATIO;

  /** 终句落地 (契约 §5 F-1: 终句零语义)。只做三件事: 防重复终稿、记 turn store、
   *  推进收口标记。不出站、不关账、不写任何投递账 —— 群里的交付只有 room 的镜像
   *  (chat_reply / chat_say 触发), 终句本身谁也送不到。 */
  const concludeBriefTurn = (a: AttachState, body: string): void => {
    const turnId = a.briefTurnId;
    if (!turnId || a.briefConcluded) return;
    if (!body.trim()) return;
    if (!a.activeEventId && isDuplicateConclusion(a, body)) {
      a.briefConcluded = true; // 本轮已"定稿"
      log.info({ sessionId: a.sessionId, turnId, epoch: a.queryEpoch ?? 0 }, "brief: duplicate conclusion suppressed");
      return;
    }
    a.briefConcluded = true;
    a.lastConcludedBody = body;
    a.lastConcludedEpoch = a.queryEpoch ?? 0;
    a.lastConcludedAt = Date.now();
    clearCot(a);
    // 只保留当前 turn: 其余仍开着的 turn 记录是漏收的 close, 一并扫掉。
    recordCloseOpenTurns({ target: a.target, sessionId: a.sessionId, exceptIds: [turnId] });
  };

  /** 收口一个 turn (软/硬/对话边界统一语义):
   *  有正文 (briefLastText) → 收入本 turn 自己的气泡 (`链接 正文`) 收口, 不另发消息;
   *  气泡已收/不在 → 正文走 standalone (有内容才有资格发)。
   *  没有正文 → 一个字都不写: finish=true 是整条覆盖, 空收口只会把 `链接 …`/CoT
   *  进度行覆盖成光秃秃的链接。气泡保持现有内容, 由 WeCom 6min 窗口自然到期。 */
  const closeBriefTurn = (a: AttachState): void => {
    if (!a.briefTurnId) return;
    concludeBriefTurn(a, a.briefLastText ?? "");
    // recoverEventFinal 的补写搬到这里 (wiring C): 终句没记进 turn store 的场合
    // (软收口竞态把 final 标记漏了 / 落盘顺序) 就地补上 —— rolepage 的正文只有这一份,
    // 不依赖任何投递账。
    {
      const rec = getDetail(a.briefTurnId);
      if (rec?.kind === "turn" && (a.briefLastText ?? "").trim()
        && !(markTurnTextFinal(a.briefTurnId, a.briefLastText!) || rec.items.some((x) => x.t === "text" && x.final)))
        recordTurnItem(a.briefTurnId, { t: "text", final: true, body: a.briefLastText!, ts: Date.now() });
    }
    recordTurnClose(a.briefTurnId);
    log.info({ sessionId: a.sessionId, turnId: a.briefTurnId }, "brief: turn closed");
    a.briefTurnId = undefined;
    a.briefBubble = undefined;
    a.briefHadTool = false;
    a.briefIsSlash = false;
    a.briefConcluded = false;
    a.briefLastText = undefined;
    // 收口 = 欠账两清。前台派发的 result 不会再落回这一轮; 后台派发跨轮存活, 由完成
    // 通知 / TTL 销账 (voidTurnAgents)。挂着的软收口计时器一并撤掉 —— 它到点会去收
    // 「当前 turn」, 那时的当前 turn 已经是下一轮了。
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    a.softOwed = false;
    a.softDeferred = false;
    voidTurnAgents(a);
    closeSubagentTurns(a); // 父 turn 收口 = 它派出的 subagent 都已结束
    clearCot(a);
    // 它闲下来了: 收件箱里等它闲的回执 / 派活此刻就该贴, 不等下一拍定时泵。
  };

  // ── Subagent turns ─────────────────────────────────────────────────
  // Task/Agent 工具派出的子 agent 在自己的转录文件里跑 (主 jsonl 只有派发与最终
  // 总结)。subagent-tail 把过程流式吐到这里: 记成带 agent 标记的 turn (chat
  // detail 时间轴内联展示), 并在 brief 气泡里以 `🤖 label · 最新活动` 驱动 CoT
  // 进度行 —— 父 agent 阻塞在 Agent 调用上时, 子 agent 就是唯一的进度来源,
  // last-writer-wins 让"最后的消息是 agent 调用"期间气泡展示的正是 agent 内状态。

  // agent 类型归属: claude 的 meta.json 优先; codebuddy 没有 meta — 用父侧捕获的
  // Task/Agent 入参按 prompt 原文对上 (子文件首行 user 内容 == input.prompt,
  // codebuddy 实测逐字一致), 对不上再退到最近一次调用。
  // 返回值同喂两条消费方: detail 记录的 agent.type/description 与 brief 进度行的
  // label —— 二者必须同源, 否则"支持 codebuddy"时页面上叫 `🤖 subagent`、气泡里却
  // 叫解析出的类型, 自相矛盾。undefined = 无从归属 (老文件无 meta 且父侧无调用)。
  const resolveSubagentMeta = (
    a: AttachState,
    task: string,
    meta: { type?: string; description?: string },
  ): { type?: string; description?: string; label: string } | undefined => {
    if (meta.type || meta.description) return { ...meta, label: meta.type ?? meta.description!.slice(0, 24) };
    const calls = a.agentCalls ?? [];
    const hit = calls.find((c) => c.prompt && (c.prompt === task || task.startsWith(c.prompt) || c.prompt.startsWith(task)));
    const m = hit ?? [...calls].reverse().find((c) => Date.now() - c.at < 10 * 60_000);
    if (!m) return undefined;
    const { type, description } = m;
    return { type, description, label: type ?? description?.slice(0, 24) ?? "subagent" };
  };

  const closeSubagentRun = (a: AttachState, agentId: string): void => {
    const run = a.subagents?.get(agentId);
    if (!run || run.closed) return;
    run.closed = true;
    recordTurnClose(run.turnId);
  };

  // 关掉该 attachment 所有开着的 subagent turn。父 turn 收口 (closeBriefTurn /
  // finalizeStream / detach / migrate) 时调用 — subagent 必然先于父 turn 结束,
  // 父都收了, 子的开着只会让页面永远「运行中」。
  const closeSubagentTurns = (a: AttachState): void => {
    for (const id of a.subagents?.keys() ?? []) closeSubagentRun(a, id);
  };

  const handleSubagentItem = (a: AttachState, agentId: string, item: SubagentItem): void => {
    if (!a.subagents) a.subagents = new Map();
    let run = a.subagents.get(agentId);
    const now = Date.now();
    // 首个 item 懒建 turn — task 行建在开头 (userQuery=任务原文), EOF 起步的存量
    // agent 任何 item 都能建 (userQuery 缺省), 不丢过程。
    if (!run && item.kind !== "end") {
      const task = item.kind === "task" ? item.body : undefined;
      const meta = item.kind === "task" ? item.meta : {};
      const resolved = resolveSubagentMeta(a, task ?? "", meta);
      const turnId = newTurnId();
      run = { turnId, label: resolved?.label ?? "subagent", closed: false };
      a.subagents.set(agentId, run);
      recordTurnStart({
        id: turnId,
        target: a.target,
        sessionId: a.sessionId,
        cli: cliOf(a),
        cwd: a.runningCwd || undefined,
        userQuery: task,
        agent: { id: agentId, type: resolved?.type, description: resolved?.description, parentTurnId: a.briefTurnId },
      });
      log.info({ agentId, turnId, label: run.label }, "subagent: turn started");
      if (item.kind === "task") return;
    }
    if (!run || run.closed) return;
    switch (item.kind) {
      case "task":
        return; // 已在建 turn 时消费
      case "text":
        recordTurnItem(run.turnId, { t: "text", body: item.body, ts: now, final: item.final });
        break;
      case "tool_use":
        for (const c of item.calls) {
          recordTurnItem(run.turnId, { t: "tool_use", toolUseId: c.toolUseId, toolName: c.name, toolInput: c.input, ts: now });
        }
        break;
      case "tool_result":
        recordTurnItem(run.turnId, { t: "tool_result", toolUseId: item.toolUseId, body: item.full, ts: now });
        break;
      case "usage":
        recordTurnUsage(run.turnId, { model: item.model, messageId: item.messageId, usage: item.usage });
        break;
      case "end":
        closeSubagentRun(a, agentId);
        return;
    }
    // brief 气泡的实时进度: 静默窗 (新 pane 未注入) 不推;
    // updateBriefProgress 自身会检查气泡是否仍开。final text 之后的 end 会很快
    // 收口气泡, 进度行不会残留。
    if (a.muteUntilInject) return;
    const activity = item.kind === "tool_use"
      ? cotToolLabel(item.calls)
      : item.kind === "thinking" || item.kind === "text"
        ? item.body
        : "";
    // A prompt (even an exact match) is not a child/parent-call identity. Late
    // children can reuse prompts after history eviction, so their content must
    // never enter a transferred answer bubble without a verifiable ID binding.
    if (activity) updateBriefProgress(a, `🤖 ${run.label} · ${activity}`);
  };

  // (重新) 挂上 subagent watch — attach 与 migrateAttachment 共用; 会话轮换后
  // sessionId 变了, 旧 watch 的目录定位随之作废, 必须重建。
  const startSubagentsFor = (a: AttachState): void => {
    a.subagentWatch?.stop();
    closeSubagentTurns(a);
    a.subagents = new Map();
    a.openAgents = new Map(); // 新会话 (轮换/迁移) 从头跟踪未返回的 Agent/Task 派发
    a.subagentWatch = startSubagentWatch({
      log: log.child({ sub: "subagents", sessionId: a.sessionId }),
      sessionId: a.sessionId,
      liveJsonlPath: () => a.tail.livePath(),
      normalizeLine: backendForPath(a.jsonlPath).normalizeTranscriptLine,
      onAgentItem: (agentId, item) => handleSubagentItem(a, agentId, item),
    });
  };

  // 强制收口一个 attachment 的全部出站通道, 并返回收掉的气泡/流条数。
  //
  // 关键约束: **一个 tmux 调用都不许有**。它的两个调用方 (`/stop` 和 inject
  // watchdog) 恰恰是在 tmux 已经卡死时才最需要生效 —— 历史故障里 tmux 无响应
  // 导致 dispatch 静默挂死, 用户在手机上看到一条永不结束的 "…" 气泡, 发 /stop
  // 也没用 (旧 /stop 第一件事就是 tmuxPaneAlive, 一起卡死)。所以这里只做纯内存
  // 状态的清算, Esc 之类要碰 pane 的动作留给调用方在这之后自己尽力去做。
  const teardownOutbound = (a: AttachState, note?: string): number => {
    let closed = 0;
    if (a.briefTurnId) {
      closed++;
      closeBriefTurn(a);
    }
    clearCot(a); // 无 turn 也要撤: 它可能正挂在一个已被 finish 掉的气泡上
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    closeSubagentTurns(a); // brief/liveStream 都不在的收口路径也把 subagent 关掉
    if (a.outbound) {
      if (a.outbound.kind === "deferred") clearTimeout(a.outbound.timer);
      a.outbound = undefined;
    }
    if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
    if (a.liveStream && !a.liveStream.closed) {
      closed++;
      void finalizeStream(a, a.liveStream);
    }
    if (note) sendStandalone(a, note);
    return closed;
  };

  // Watchdog around one inject job. The failure this exists for: every await in
  // the job chain used to be unbounded, so a wedged tmux server parked the job
  // forever — no log line, no error bubble, and the per-session queue stayed
  // locked behind it, muting that chat until the daemon restarted. Now the queue
  // is released on a deadline and the user gets told.
  const withInjectWatchdog = async (a: AttachState, gen: number, job: () => Promise<void>): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), INJECT_JOB_TIMEOUT_MS);
    });
    const outcome = await Promise.race([
      job().then(
        () => "done" as const,
        (e: unknown) => {
          log.error({ target: a.target, sessionId: a.sessionId, err: (e as Error)?.message }, "inject job threw");
          return "done" as const;
        },
      ),
      timedOut,
    ]);
    if (timer) clearTimeout(timer);
    if (outcome !== "timeout") return;
    // Racing already released the queue for the next message. The zombie is
    // still parked in tmux, so bump the generation to disarm its paste, and
    // detach the queue chain it thinks it owns.
    if ((a.injectGen ?? 0) === gen) a.injectGen = gen + 1;
    abortInjectQueue(a.sessionId);
    log.error(
      { target: a.target, sessionId: a.sessionId, gen: a.injectGen, timeoutMs: INJECT_JOB_TIMEOUT_MS },
      "inject job watchdog fired — queue released, turn abandoned",
    );
    teardownOutbound(
      a,
      `[mirror] ✗ 注入超时 ${Math.round(INJECT_JOB_TIMEOUT_MS / 1000)}s — tmux 无响应, 本轮已放弃。再发一条消息即可重试, 或 \`/new\` 换个 pane。`,
    );
  };

  // Route one RenderItem into the turn store. final text 会额外作为 standalone 发群。
  const handleBriefItem = (a: AttachState, item: RenderItem): void => {
    const turnId = a.briefTurnId;
    if (!turnId) return;
    const now = Date.now();
    if (item.kind === "tool_use") {
      markBriefTool(a);
      updateBriefToolProgress(a, cotToolLabel(item.calls));
      for (const c of item.calls) {
        // 也走单卡 detail record — turn 页里 tool_use 段可点开链到独立详情 (以后有需要时)。
        if (c.toolUseId) {
          recordTool({
            id: c.toolUseId,
            toolName: c.name,
            toolInput: c.input,
            sessionId: a.sessionId,
            target: a.target,
          });
        }
        recordTurnItem(turnId, {
          t: "tool_use",
          toolUseId: c.toolUseId,
          toolName: c.name,
          toolInput: c.input,
          ts: now,
        });
      }
      return;
    }
    if (item.kind === "tool_result") {
      markBriefTool(a);
      recordTurnItem(turnId, { t: "tool_result", toolUseId: item.toolUseId, body: item.full, ts: now });
      return;
    }
    if (item.kind === "text") {
      recordTurnItem(turnId, { t: "text", body: item.body, ts: now, final: item.final === true });
      a.briefLastText = item.body;
      if (item.final === false) markBriefTool(a);
      if (item.final === true) concludeBriefTurn(a, item.body);
      // 非终句文本 (中途叙述, 软后端含最终答案本身) 也是 CoT —— 推进进度行。
      // 终句走 conclude 直接定稿气泡, clearCot 会撤掉可能挂着的进度刷新。
      else updateBriefProgress(a, item.body);
      return;
    }
    if (item.kind === "turn_end") {
      if (!item.soft) deps.onTurnEnd?.(a.target);
      closeBriefTurn(a);
      return;
    }
    if (item.kind === "turn_usage") {
      recordTurnUsage(turnId, { model: item.model, effort: item.effort, messageId: item.messageId, usage: item.usage });
      return;
    }
    if (item.kind === "skill_output") {
      recordTurnItem(turnId, { t: "text", body: item.body, ts: now });
      // quiet (subagent 回执): 只留在 turn/detail 页, 不占一条聊天消息。
      if (item.quiet) return;
      // slash 命令 (/context…) 的 skill_output 即本轮答案 (无 final text 收口) —— 写进
      // loading 气泡。非 slash 场景的 skill_output 是用户可见的中间反馈, 走 standalone。
      if (a.briefIsSlash && !a.briefHadTool && a.briefBubble && !a.briefBubble.done) {
        void finishBriefBubble(a, item.body);
      } else {
        sendStandalone(a, item.body); // 链接前缀同上, 走 withLinkedTag
      }
      return;
    }
    // user_text (CLI 侧输入) 在 brief 下丢弃 — turn 视角不需要展示。
  };

  const goalBanner = (cond: string): string =>
    cond
      ? `🎯 目标已设置，进入自主执行：${cond}\n进度将实时推送。`
      : "🎯 进入目标自主执行模式，进度将实时推送。";

  // Enter goal-progress mode. The /goal was (usually) sent from WeCom, so a brief
  // loading bubble is open — finalize it to the goal banner and close the brief
  // turn so its turn_end-gated state doesn't dangle for the whole (never-ending)
  // run. When goal was set from the CLI there's no brief turn — just announce.
  const enterGoalMode = (a: AttachState, condition: string): void => {
    if (a.goalActive) return; // 幂等: 重放/重复 marker 不再重发 banner
    const banner = goalBanner(condition);
    if (a.briefBubble && !a.briefBubble.done) void finishBriefBubble(a, banner);
    else enqueueStandalone(a, banner);
    // 活跃 brief turn 也收掉: goal 期间所有 item 走 handleGoalItem, 它永远等不到
    // 自己的 turn_end。气泡已 done → closeBriefTurn 不会重复收口。
    if (a.briefTurnId) closeBriefTurn(a);
    a.goalActive = true;
    log.info({ sessionId: a.sessionId, target: a.target, condition }, "goal: entered progress mode");
  };

  // Route items while a goal is active. Text (the model's inter-tool narration and
  // the final answer) streams as standalone progress; tools/results stay in the
  // detail store only (renderLine already recorded them) to avoid flooding the
  // chat with hundreds of tool bubbles. turn_end = the goal auto-cleared and the
  // model finally stopped → leave goal mode; normal brief resumes next turn.
  const handleGoalItem = (a: AttachState, item: RenderItem): void => {
    if (item.kind === "text") {
      enqueueStandalone(a, item.body);
      return;
    }
    if (item.kind === "skill_output") {
      if (!item.quiet) sendStandaloneNow(a, item.body);
      return;
    }
    if (item.kind === "turn_end") {
      a.goalActive = false;
      log.info({ sessionId: a.sessionId, target: a.target }, "goal: cleared (turn ended)");
      return;
    }
    // tool_use / tool_result / user_text / turn_usage: recorded to detail store; no bubble.
  };

  // ── 未返回派发的账本 (openAgents) ───────────────────────────────────
  // 记账/销账/挂账上限。软收口的"独白 vs 正文"判据全靠它 —— 判据本身只是一个静默
  // 计时器, 分不出"我在等子agent"和"我说完了"。

  // TTL 到期的挂账作废。结束信号可能永远不来, 上限是唯一的兜底。
  const pruneOpenAgents = (a: AttachState): void => {
    const now = Date.now();
    for (const [id, v] of a.openAgents ?? []) {
      if (now - v.at < OPEN_AGENT_TTL_MS) continue;
      a.openAgents!.delete(id);
      log.info({ sessionId: a.sessionId, callId: id, label: v.label }, "open agent expired — TTL reached");
    }
  };

  // 轮次作废: 已经过去的那一轮派发的前台 Agent/Task, result 不可能再落回, 直接销账。
  // 两条边界都要按 turnId 认人 —— 平台注入的 user 行 (子agent 结果回灌) 与本轮的完成
  // 通知都会走到这里, 一刀切会把**本轮正在跑**的前台派发也销掉, guard 当场失效。
  // 后台派发与轮次无关: 只有完成通知 / TTL 有资格销它。
  const voidTurnAgents = (a: AttachState): void => {
    for (const [id, v] of a.openAgents ?? []) {
      if (!v.background && v.turnId !== a.briefTurnId) a.openAgents!.delete(id);
    }
  };

  // 后台派发销账。通知里没有 callId, 只有 agent 名/摘要: 先按派发时留的 label 命中,
  // 命中不了就销最早的一笔 —— N 次派发对 N 条通知, 账本终会归零。
  const clearBackgroundAgent = (a: AttachState, notice: string): void => {
    const open = [...(a.openAgents ?? [])].filter(([, v]) => v.background);
    if (open.length === 0) return;
    const hit = open.find(([, v]) => v.label && notice.includes(v.label))
      ?? open.reduce((oldest, e) => (e[1].at < oldest[1].at ? e : oldest));
    a.openAgents!.delete(hit[0]);
    log.info(
      { sessionId: a.sessionId, callId: hit[0], label: hit[1].label, left: a.openAgents!.size },
      "background agent done — cleared by completion notice",
    );
  };

  // 下一次软收口尝试的等待时长: 账上还有未返回的派发 → 等到最早那笔 TTL 到期
  // (期间任何信号都会重排); 账已清零 → 宽限窗口 (子agent 刚回, 父侧马上要说话)。
  const deferredSoftDelay = (a: AttachState): number => {
    const oldest = [...(a.openAgents?.values() ?? [])]
      .reduce<number | undefined>((m, v) => (m === undefined || v.at < m ? v.at : m), undefined);
    return oldest === undefined
      ? Math.max(softTurnEndMsFor(a), AGENT_RETURN_GRACE_MS)
      : Math.max(1_000, OPEN_AGENT_TTL_MS - (Date.now() - oldest));
  };

  const armSoftEnd = (a: AttachState, ms: number): void => {
    if (a.softEnd) clearTimeout(a.softEnd);
    a.softEnd = setTimeout(() => fireSoftTurnEnd(a), ms);
  };

  // 软收口到点: 静默期内没有新 item, 确认这一轮真的结束了。
  const fireSoftTurnEnd = (a: AttachState): void => {
    a.softEnd = undefined;
    pruneOpenAgents(a);
    // 子agent 调用中 (已派发、结束信号未到): 上一条文本只是普通独白, 不能当 final
    // 正文收口 —— 静默期往往正是父 turn 阻塞在子agent 上的表象。
    // 必须重挂: 后台派发的结束信号是平台注入的 user 行/通知, 它们不会让父转录再写
    // 一段文本, 光靠"下一次软收口"等不来。重挂的到点时刻见 deferredSoftDelay。
    if (a.openAgents && a.openAgents.size > 0) {
      a.softDeferred = true;
      armSoftEnd(a, deferredSoftDelay(a));
      log.info(
        { sessionId: a.sessionId, turnId: a.briefTurnId, open: [...a.openAgents.keys()] },
        "soft turn_end deferred — subagent in flight, keeping monologue",
      );
      return;
    }
    a.softOwed = false;
    a.softDeferred = false;
    log.debug({ sessionId: a.sessionId, turnId: a.briefTurnId }, "soft turn_end confirmed");
    if (a.goalActive) { handleGoalItem(a, { kind: "turn_end" }); return; }
    if (briefMode(a) && a.briefTurnId) { closeBriefTurn(a); return; }
    if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
  };

  const onItem = (a: AttachState, item: RenderItem): void => {
    touch(a.target);
    // 新 spawn 的 pane 在首次 inject 落地前吞掉所有初始输出 (greeting/system)。
    if (a.muteUntilInject) return;
    if (item.kind === "user_text" || item.kind === "user_query" || item.kind === "user_inject") a.openingOffset = undefined;
    if (item.kind === "user_text") {
      // 回显去重只认 60s 内的注入: 排在长轮后面的那一行露面时已经过期, 会被当成人在 CLI 里敲的。
      // 印章认得出就仍是那次注入 —— 不回显, 也不算 CLI 轮。
      if (bindLine(a, item.body.replace(/^> ?/gm, ""), item.ts, item.eventId)) return;
      // 对话边界 = 旧 turn 清算。上一 turn 派发而未返回的前台 Agent/Task 到此作废,
      // 清掉防残留阻塞新 turn 的软收口 (guard 的 defer 判断依据)。
      voidTurnAgents(a);
      a.queryEpoch = (a.queryEpoch ?? 0) + 1;
      // 这一行是人在 CLI 里敲的 —— 它既是下一轮的 query, 也是下一轮的出处。
      // quiet (includeUser=false, 默认) 同样记: includeUser 只决定气泡渲不渲染,
      // 不决定详情页记不记 —— 聊天不再下发 CLI 轮之后, 详情页是唯一的落点。
      a.pendingBriefQuery = item.body;
      a.pendingBriefAt = item.ts;
      a.pendingFrom = undefined;
      a.pendingChannel = undefined;
      a.activeEventId = item.eventId;
      a.pendingFromCli = true;
      if (!briefMode(a)) consumeChannel(a, true, undefined);
    }
    if (item.kind === "user_inject") { interject(a, item.said, item.ts, item.eventId); return; }
    // 还有一轮等着懒建 (peer 注入先记了 pendingBriefQuery) 就换掉它; 否则这句话
    // 就是已开好的那一轮 (IM 侧说的, startBriefTurn 在注入前建好)。
    if (item.kind === "user_query") {
      // 同伴 / 定时注入的那一行: 问话就是印章里的原话 (不带信封)。
      const sealed = bindLine(a, item.said, item.ts, item.eventId);
      if (sealed && !sealed.turn) return;
      if (a.pendingBriefQuery !== undefined || !a.briefTurnId) { a.pendingBriefQuery = item.body; a.pendingBriefAt = item.ts; }
      // 只认同一句话: 轮次中途 CLI 里又粘了一张图, 不能改写正在跑的这一轮的问话。
      else recordTurnQuery(a.briefTurnId, item.body, (prev) => cleanUserText(prev ?? "") === item.said);
      return;
    }
    // 后台派发的结束信号 —— 它不是 function_call_result (那只是 spawn 句柄)。
    if (item.kind === "skill_output" && item.agentDone) clearBackgroundAgent(a, item.agentDone);
    // 父 agent 自己的新产出到达 = 上一条"消息写完了"并不代表这一轮结束 → 撤销待确认
    // 的软收口。硬信号 (end_turn / turn_duration) 的后端永远不会走到这里。
    //
    // 只有父侧发言 (SOFT_END_CANCELLERS) 才有资格推翻收口意图。tool_result / 后台完成
    // 通知 / 平台注入的 user 行都不是父侧发言 —— 它们只让欠着的那次收口往后顺延。
    // 一视同仁地抹掉欠账, 子agent 一返回独白就永远等不到收口 (CLI 侧 turn 没有
    // hardTimer 兜底 —— 那只挂在 WeCom 起的气泡上)。
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    if (SOFT_END_CANCELLERS.has(item.kind)) { a.softOwed = false; a.softDeferred = false; }
    else if (a.softOwed) armSoftEnd(a, a.softDeferred ? deferredSoftDelay(a) : softTurnEndMsFor(a));
    // user 行只作边界信号 (上面已清账/推进轮次), 不渲染。brief 下无条件丢:
    // 有活跃 turn 时 handleBriefItem 本就丢它, 没有 turn 时 (user_text 不是
    // BRIEF_TURN_OPENERS) 它会一路穿到底部的 standalone fallback —— includeUser=true
    // 的配置下, 人在 CLI 敲的那一行就这么原样回显进了群, 正好破了 出处门。
    if (item.kind === "user_text" && (item.quiet || briefMode(a))) return;
    // thinking 唯一的出口是 brief 气泡的 CoT 进度行。必须在这里就吃掉 —— 漏到下面任何
    // 一条通道 (deferred buf → renderBuf / standalone / stream append) 都会把它写进正文,
    // 那就变回已下线的 thinkStyle 了。
    if (item.kind === "thinking") {
      if (briefMode(a) && a.briefTurnId) updateBriefProgress(a, item.body);
      return;
    }
    if (item.kind === "turn_end" && item.soft === true) {
      a.softOwed = true;
      a.softDeferred = false;
      armSoftEnd(a, softTurnEndMsFor(a));
      return;
    }
    // codebuddy: ExitPlanMode 若被本地先答, result 落盘即作废挂着的计划审批卡
    // (卡 pending 期间 model 阻塞在本地对话框, 不可能有其它 tool_result)。
    if (item.kind === "tool_result") {
      mootMirrorPlan(a.sessionId);
      mootMirrorAskq(a.sessionId, item.toolUseId);
      // 前台 Agent/Task 的 result 落回主转录 = 子agent 会话结束、控制权返回主会话。
      // 任何结果 (含非 Agent/Task 工具) 都可能恰好顶着某 callId, 只删命中项即可。
      // 后台派发例外: 它的 result 是 300ms 就回的 spawn 句柄, 销账等于把 guard 关掉。
      const open = item.toolUseId ? a.openAgents?.get(item.toolUseId) : undefined;
      if (open && !open.background) a.openAgents!.delete(item.toolUseId);
    }
    // Record tool_use signatures unconditionally (before any state branching),
    // so flushBeforeCard's poll-drain can detect that the to-be-approved tool
    // is now persisted in the jsonl regardless of DEFERRED/STREAMING/IDLE.
    if (item.kind === "tool_use") {
      for (const c of item.calls) {
        const sig = toolUseSig(c.name, c.input);
        a.recentToolSigs.delete(sig); // re-insert at tail to keep recency order
        a.recentToolSigs.set(sig, Date.now());
        while (a.recentToolSigs.size > RECENT_SIGS_MAX) {
          const oldest = a.recentToolSigs.keys().next().value;
          if (oldest === undefined) break;
          a.recentToolSigs.delete(oldest);
        }
        // Task/Agent 派发入参留档 — subagent 文件本身不带类型信息 (codebuddy),
        // subagentLabel 拿它按 prompt 匹配出 agent 类型。
        if (c.name === "Task" || c.name === "Agent") {
          const inp = c.input as { subagent_type?: unknown; description?: unknown; prompt?: unknown } | undefined;
          a.agentCalls = [...(a.agentCalls ?? []).slice(-8), {
            prompt: typeof inp?.prompt === "string" ? inp.prompt : "",
            type: typeof inp?.subagent_type === "string" && inp.subagent_type ? inp.subagent_type : undefined,
            description: typeof inp?.description === "string" && inp.description ? inp.description : undefined,
            at: Date.now(),
          }];
          // 派发即记 in-flight (key=callId)。销账路径按前后台分流, 见 openAgents 注释。
          if (c.toolUseId) {
            (a.openAgents ??= new Map()).set(c.toolUseId, {
              at: Date.now(),
              background: isBackgroundAgentCall(c.input),
              label: agentCallLabel(c.input),
              turnId: a.briefTurnId,
            });
          }
        }
        // codebuddy 的 ExitPlanMode 完全不过 PreToolUse hook (实测: 由
        // interruption-service 本地对话框裁决, HookExecutor 零调用)。mirror 从
        // jsonl 看到 function_call → 发计划审批卡; 点选后 send-keys 裁决本地
        // 对话框 (Enter=同意, 默认高亮 Yes / Escape=选项 2 标注的快捷键)。
        // claude 系 hook 即时触发, 不走此路 (否则双重发卡)。
        if (
          c.name === "ExitPlanMode"
          && backendForPath(a.jsonlPath).name === "codebuddy"
          && !hasMirrorPlan(a.sessionId)
        ) {
          void runMirrorPlanFlow({
            cfg,
            log: log.child({ sessionId: a.sessionId }),
            cards,
            sessionId: a.sessionId,
            chatKey: a.target,
            cwd: a.runningCwd,
            jsonlPath: a.jsonlPath,
            voteTimeoutMs: cfg.approval.longPollSec * 1000,
            sendKey: async (key) => {
              if (!a.tmuxPane) return { ok: false, reason: "no_live_pane" };
              if (!(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "pane_dead" };
              const r = await runTmux(["send-keys", "-t", a.tmuxPane, key]);
              return r.code === 0 ? { ok: true } : { ok: false, reason: `send-keys ${key} failed: ${r.stdout.slice(-200) || r.code}` };
            },
          });
        }
        // codebuddy 对 AskUserQuestion 不在提问时触发 PreToolUse hook — 先弹本地
        // 面板, hook 只在面板被提交后才到达 (实测可延迟数小时)。这里从 jsonl 提前
        // 看到 function_call, 直接驱动 vote 卡让远端可答; 点选后注入一段触发文本
        // 提交本地面板, hook 到达时以 deny+reason 覆盖答案 (claude 路径改走 allow+updatedInput)。
        // claude 系 hook 即时触发, 不走此路 (否则双重发卡)。
        // PTC (REPL) 模式下问句在脚本里, 顶层工具名是 REPL —— 只认顶层就漏整张卡,
        // 本地面板成了唯一出口 (2026-10-28 实测: 人被迫回终端作答)。脚本里的入参只能
        // 从字面量读, 读不出就按原样不发卡 (不猜)。
        const askqInput = c.name === "AskUserQuestion"
          ? c.input
          : c.name === "REPL"
            ? replAskqInput((c.input as { code?: unknown } | undefined)?.code)
            : undefined;
        if (
          askqInput
          && backendForPath(a.jsonlPath).name === "codebuddy"
          && !hasMirrorAskq(a.sessionId)
        ) {
          void runMirrorAskqFlow({
            cfg,
            log: log.child({ sessionId: a.sessionId }),
            cards,
            sessionId: a.sessionId,
            chatKey: a.target,
            toolInput: askqInput,
            // 提问那次调用的 id: result 落盘 (本地作答) 时据此 moot 掉挂着的卡。
            callId: c.toolUseId,
            voteTimeoutMs: cfg.wrc.mirror.askqVoteTimeoutSec * 1000,
            drive: async (acts) => {
              // 面板只活在 TTY 里 — 无 pane 无法驱动 (spawn 注入会变成新 prompt)。
              if (!a.tmuxPane) return { ok: false, reason: "no_live_pane" };
              if (!(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "pane_dead" };
              for (const act of acts) {
                if (act.kind === "text") {
                  // 贴文本到自定义输入行: 复用 inject 的 bracketed-paste + Enter。
                  // bypassModalGuard: 目标就是这只 askq 面板, 不豁免会被守卫拒掉。
                  const r = await inject({
                    text: act.text,
                    cfg,
                    log: log.child({ principal: a.target, sessionId: a.sessionId }),
                    sessionId: a.sessionId,
                    jsonlPath: a.jsonlPath,
                    tmuxTarget: a.tmuxPane,
                    freshSpawn: false,
                    bypassModalGuard: true,
                  });
                  if (!r.ok) return r;
                } else if (act.kind === "confirm_submit") {
                  // 读屏确认收尾: 到提交页 → Enter → 面板关闭, 取代盲发 Enter。
                  const r = await confirmAskqSubmit(a.tmuxPane!, () => tmuxPaneAlive(a.tmuxPane!));
                  if (!r.ok) return r;
                } else {
                  for (const key of act.keys) {
                    const r = await runTmux(["send-keys", "-t", a.tmuxPane!, key]);
                    if (r.code !== 0) return { ok: false, reason: `send-keys ${key}: ${r.stdout.slice(-200) || r.code}` };
                    await sleep(120); // 键间距 — 等 TUI 重渲染, 防吞键
                  }
                }
                await sleep(300); // 题间/阶段间隔 — 等面板翻页
              }
              return { ok: true };
            },
          });
        }
      }
    }
    // 非 brief 终句的投递已随事件表退役 (F-1 终句零语义): 文本只进 turn store。
    if (!briefMode(a) && (isPrivate(a) || !eventOwned(a.activeEventId))) return;
    // /goal mode overrides everything below: the session-scoped Stop hook
    // self-drives the model with no terminal stop_reason, so turn_end never fires
    // and brief-mode would swallow the entire run into the turn store (silent
    // WeCom for the whole goal). Enter progress-streaming on the marker; while
    // active, stream text + drop tool bubbles until the completing turn's
    // turn_end. Placed before the brief short-circuit so goal wins over brief.
    if (item.kind === "goal_start") { enterGoalMode(a, item.condition); return; }
    if (a.goalActive) { handleGoalItem(a, item); return; }
    // Brief 模式下没有活跃 turn 时, 任何 assistant 侧产出都补开一个无气泡 turn ——
    // 覆盖 CLI 侧直接开的新一轮 (WeCom 没参与, 拿不到 frame) 与收口后的零星补写。
    // user 行不开 turn (CLI 敲字 ≠ 一定有回复), 它的 query/出处已在上面记下。
    if (briefMode(a) && !a.briefTurnId && BRIEF_TURN_OPENERS.has(item.kind)) ensureBriefTurn(a);
    // Usage snapshots never flow into WeCom bubbles — brief 分支下 handleBriefItem
    // 会把它写进 turn store, 非 brief 下直接吞掉, 保持 onItem 主流程只处理有渲染
    // 输出的 item 类型。
    if (item.kind === "turn_usage" && !(briefMode(a) && a.briefTurnId)) {
      return;
    }
    // Brief mode 短路: 所有正常流/deferral/awaiting 全跳过, 只写入 turn store,
    // 唯一发到群里的是 turn 结束时的 finish text (下文 handleBriefItem 处理)。
    if (briefMode(a) && a.briefTurnId) {
      handleBriefItem(a, item);
      return;
    }
    // 到这里已经过了 brief 分支; turn_usage 若还残留(brief=false 走上面早退,
    // brief && briefTurnId 走 handleBriefItem), 逻辑上不可能, 兜底再吞一次让 TS
    // 收窄类型 —— 下方 append/standalone 分支只处理带 body 的 item。
    if (item.kind === "turn_usage") return;
    // tool_result 气泡推送开关。parseLine 现在无条件发出 tool_result (供 detail/turn
    // 页消费); 非-brief 的所有气泡消费路径(deferred/awaiting/streaming/standalone)
    // 在此统一 gate: includeToolResults=false 时不把 result 推进气泡, 与旧行为一致。
    if (item.kind === "tool_result" && !cfg.wrc.mirror.includeToolResults) return;
    // Brief mode 短路: 所有正常流/deferral/awaiting 全跳过, 只写入 turn store,
    // 唯一发到群里的是 turn 结束时的 finish text (下文 handleBriefItem 处理)。
    if (briefMode(a) && a.briefTurnId) {
      handleBriefItem(a, item);
      return;
    }
    if (a.outbound?.kind === "deferred") {
      handleDeferredItem(a, item);
      return;
    }
    // AWAITING_APPR 兜底: needsApproval 是 mirror 这一侧的预判, hook (pre-tool-use.sh)
    // 那边在 permission_mode=auto/bypassPermissions/dontAsk 时直接放行, daemon 根本
    // 收不到 /approve, 也就永远不会有 card 点击 → onApproved 永远不触发 → AWAITING_APPR
    // 卡住, 后续 tool/text 全走 standalone fallback。这里只要看到任何新 item 到达就
    // 说明 claude 已继续执行 (hook 必然已返回 / 根本没拦), 把状态提升回 STREAMING,
    // 复用原 frame/streamId 让本轮回到打字机气泡。
    if (a.outbound?.kind === "awaiting_appr") {
      if (discardUnownedOutbound(a, a.outbound)) return;
      const { frame, streamId, eventId } = a.outbound;
      a.outbound = undefined;
      const s = openStream(a, frame, streamId, eventId);
      a.liveStream = s;
      log.info(
        { sessionId: a.sessionId, kind: item.kind, turnId: s.turnId },
        "outbound: AWAITING_APPR → STREAMING (hook bypassed, item arrived)",
      );
    }
    // Skill outputs (e.g. /model) always emit as standalone — never append to
    // an active stream so the result is independently visible.
    if (item.kind === "skill_output") {
      if (!item.quiet) sendStandaloneNow(a, item.body);
      return;
    }
    // Assistant turn truly ended (stop_reason terminal). Finalize the live
    // bubble synchronously so it becomes quotable in WeCom without waiting
    // for the next inbound or the 6-min hard timeout. No body to append.
    if (item.kind === "turn_end") {
      if (a.liveStream && !a.liveStream.closed) {
        log.debug({ sessionId: a.sessionId, turnId: a.liveStream.turnId }, "turn_end → finalize");
        void finalizeStream(a, a.liveStream);
      }
      return;
    }
    // CLI-side user line marks a turn boundary that did NOT come from WeCom.
    // Close any open WeCom liveStream first so the new conversation gets its
    // own bubble — otherwise the user's CLI exchange silently mutates the
    // previous WeCom bubble (still within its 6min update window) and is
    // invisible on the chat side.
    if (item.kind === "user_text" && a.liveStream && !a.liveStream.closed) {
      void finalizeStream(a, a.liveStream);
    }
    const s = a.liveStream;
    if (s && !s.closed && !s.dead && !s.capped) {
      // 规则 1: tool→FINAL_text 截断。仅当 text 是本 turn 的终态文本(line
      // stop_reason ∈ end_turn/stop_sequence/max_tokens)且本流已出现过 tool
      // 时, 把"最终答复"切到独立 standalone — WeCom 消息列表预览看到的就是答
      // 案而不是中间 tool 噪声。中间过程的 text(final=false)保持 append, 多
      // 轮 think→tool→think 不再被切碎。
      if (item.kind === "text" && s.sawTool && item.final === true) {
        void finalizeStream(a, s);
        enqueueStandalone(a, item.body);
        return;
      }
      const sep = s.acc ? "\n\n" : "";
      const next = s.acc + sep + item.body;
      if (next.length > STREAM_SOFT_CAP) {
        s.acc = `${s.acc}${sep}…(超出 stream 容量上限，详情见"查看详情")`;
        s.capped = true;
      } else {
        s.acc = next;
      }
      if (item.kind !== "text") {
        recordToolEntry(s, item);
        s.sawTool = true;
      }
      log.debug({ sessionId: a.sessionId, turnId: s.turnId, kind: item.kind, accLen: s.acc.length }, "stream append");
      scheduleFlush(s);
      return;
    }
    log.info({ sessionId: a.sessionId, kind: item.kind, hasLive: !!s, closed: s?.closed, dead: s?.dead, capped: s?.capped }, "fallback standalone");
    enqueueStandalone(a, item.body);
  };

  const resolveTarget = (override?: string): string =>
    sanitizeId(override?.trim() || cfg.wrc.mirror.pushChat.trim() || cfg.defaultChat.trim());

  // 身份提供者。newSession / 重生 / clone / attach 全都从这里取「这个 target 是谁」, 于是
  // 无论是群里手打的 /new、pane 死了的自愈重生, 还是编排生出来的克隆, 新进程一
  // 睁眼就知道自己是谁 —— 而不是只有走 wizard 路由那一条路才有身份。
  // 由 index.ts 在启动时装上 (注册表活在那边); 没装 = 退回无身份行为, 全链路无回归。
  // 声明在 attach 之前: 重启后按 pinned sessionId 直接 attach 的路径在 startMirror 的
  // 同步段里就会走到它 (const 有 TDZ, 放到后面整段初始化会直接抛)。
  let charterOf: ((target: string, ctx?: { cwd?: string; cli?: CliBackendName }) => string) | undefined;
  const setCharterProvider = (fn: (target: string, ctx?: { cwd?: string; cli?: CliBackendName }) => string): void => { charterOf = fn; };
  // `cwd` = 这个 pane 正要启动的目录。attach 在 spawn 之后才发生, 所以此刻 getCwd
  // 给的还是上一个 pane 的目录 —— 换目录重开时照它渲染, 新 wizard 会以为自己还在
  // 旧工作区里。
  const charterFor = (target: string, ctx?: { cwd?: string; cli?: CliBackendName }): string | undefined => {
    try { return charterOf?.(target, ctx); } catch { return undefined; }
  };

  // Detach an attachment: finalize any live stream, stop the tail, drop from indexes.
  const detach = (a: AttachState, reason: string): void => {
    if (a.migrationWatcher) { a.migrationWatcher.cancel(); a.migrationWatcher = undefined; }
    a.clearRebind = undefined;
    if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
    a.outbound = undefined;
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    if (a.briefTurnId) closeBriefTurn(a); // 活跃 turn 收掉 (队列已随对话边界策略移除)
    if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
    if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
    a.subagentWatch?.stop();
    a.subagentWatch = undefined;
    closeSubagentTurns(a);
    a.tail.stop();
    bySessionId.delete(a.sessionId);
    if (byTarget.get(a.target) === a) byTarget.delete(a.target);
    log.info({ sessionId: a.sessionId, target: a.target, reason }, "mirror detached");
  };

  // Click-to-detail URL for a tool_use id. Cached on the bridge so both
  // attach() and migrateAttachment() share the same closure. Returns ""
  // when disabled in config — renderLine then drops the markdown wrapping.
  // `principal` flows through to ww_uniq so all detail links from the same
  // chat reuse one WeCom inner-browser window.
  const detailUrlFor = (id: string, principal?: string): string =>
    cfg.daemon.detailLinksInMirror && id
      ? buildDetailUrl(publicBaseOf(cfg.daemon), cfg.daemon.host, cfg.daemon.port, id, principal ? stripPrincipalPrefix(principal) : undefined)
      : "";

  // 绑定补存窗口名 + pid (2026-11-19): restore 凭窗口名/shell pid 核对 pane id 有没有被
  // tmux 重新发号指到别人身上, %N 失效时再凭它们 (+注册表 sid / CLI pid) 把原 pane 认回来。
  // respawn / 重挂路径不经 attach, 各自的 store.set 会整条覆盖记录 —— 不补就丢认回凭据。
  // fire-and-forget: 结果回来时绑定已换人就丢弃; 三样都齐且 pane 没换就不重查 (boot 批量
  // 恢复靠 restore 预写快照, 不逐个 ps)。
  const refreshPaneIdentity = (target: string, pane: string, jsonlPath: string): void => {
    if (!pane) return;
    void paneIdentityOf(pane).then(async (id) => {
      if (!id) return;
      const cur = deps.store.get(target);
      if (!cur || (cur.tmuxPane ?? "") !== pane) return;
      if (cur.tmuxWindow === id.window && cur.tmuxPid === id.pid && cur.cliPid) return;
      let cliPid: number | undefined;
      try {
        const backend = backendForPath(jsonlPath);
        const { kids } = await psSnap();
        cliPid = registeredPidUnder(Number(id.pid), liveSessionPids(backend.homeDir), kids);
      } catch { /* ps 失败 = 认不出 CLI pid, 不写 */ }
      const nowRec = deps.store.get(target);
      if (!nowRec || (nowRec.tmuxPane ?? "") !== pane) return;
      deps.store.set(target, { ...nowRec, tmuxWindow: id.window, tmuxPid: id.pid, ...(cliPid ? { cliPid } : {}) });
    }).catch(() => undefined);
  };

  const attach = ({ sessionId, jsonlPath, target: targetOverride, tmuxPane, tmuxSession, cwd, model, effort, pendingCwd }: AttachArgs): AttachResult => {
    const target = resolveTarget(targetOverride);
    if (!target) return { ok: false, reason: "no target chat (set wrc.mirror.pushChat or defaultChat, or pass target)" };
    // Note: jsonlPath may not exist yet on the auto-spawn path — claude only
    // creates its transcript after the first user input. The tail tolerates a
    // missing file (existsSync gate at start, try/catch in drain) and the 1s
    // poll picks it up the moment claude writes the first line.
    // Replace any existing attach with the same sessionId or same target. The
    // sessionId clash is the "same session attached again" case; the target
    // clash is "different window steals my WeCom chat" — both end the previous.
    // Guard: if a DIFFERENT principal already owns this sessionId, refuse rather
    // than detaching it — prevents cross-wire when concurrent restoreFromStore
    // calls race or heal logic picks the same newest jsonl.
    const prevBySid = bySessionId.get(sessionId);
    if (prevBySid && prevBySid.target !== target) {
      log.warn({ sessionId, existingTarget: prevBySid.target, incomingTarget: target }, "mirror attach: sessionId already bound to another principal, refusing");
      return { ok: false, reason: `sessionId ${sessionId} already bound to ${prevBySid.target}` };
    }
    if (prevBySid) detach(prevBySid, "sessionId reattach");
    const prevByTarget = byTarget.get(target);
    // Carry over pending request only when caller didn't explicitly say
    // otherwise. `undefined` (omitted) → carry from prev (re-attach case);
    // `""` → explicit clear (newSession just consumed it); `"/foo"` → set.
    const carryPending = pendingCwd !== undefined ? pendingCwd : (prevByTarget?.pendingCwd ?? "");
    // Same carry rule as pendingCwd, and for the same reason: a spawn knows the
    // model it asked for (possibly "" = CLI default) and says so; a re-attach
    // onto an already-running pane doesn't, so it keeps what was recorded.
    const carryModel = model !== undefined ? model.trim() : (prevByTarget?.model ?? deps.store.get(target)?.model ?? "");
    const carryEffort = effort !== undefined ? effort.trim() : (prevByTarget?.effort ?? deps.store.get(target)?.effort ?? "");
    if (prevByTarget) detach(prevByTarget, "target reassigned");
    const startOffset = (() => { try { return statSync(jsonlPath).size; } catch { return 0; } })();
    // Build the attachment first so the tail's onItem closure can capture it.
    const a: AttachState = {
      sessionId,
      jsonlPath,
      target,
      // Tail starts at EOF after reload; recover ownership before its first item,
      // including non-brief output that never enters ensureBriefTurn.
      activeEventId: lastUserTurn(jsonlPath, startOffset)?.env?.eventId,
      openingOffset: startOffset,
      tmuxPane: (tmuxPane ?? "").trim(),
      tmuxSession: (tmuxSession ?? "").trim(),
      // Explicit cwd (spawn path) wins; otherwise derive from jsonl head so
      // cwd-less attaches inherit the bound session's real project dir instead of
      // collapsing to cfg.wrc.cwd (which would mislabel /pwd, /clear, /new).
      runningCwd: expandHome(((cwd ?? "").trim()) || readCwdFromJsonl(jsonlPath) || cfg.wrc.cwd),
      pendingCwd: carryPending,
      model: carryModel,
      effort: carryEffort,
      tail: { stop: () => undefined, drain: () => undefined, livePath: () => undefined }, // placeholder; replaced below
      standalonePending: Promise.resolve(),
      recentToolSigs: new Map(),
    };
    a.tail = startMirrorTail({
      jsonlPath,
      startOffset,
      log: log.child({ sub: "tail", sessionId }),
      includeUser: cfg.wrc.mirror.includeUser,
      includeTools: cfg.wrc.mirror.includeTools,
      includeToolResults: cfg.wrc.mirror.includeToolResults,
      toolResultMaxChars: cfg.wrc.mirror.toolResultMaxChars,
      toolUseInlineMaxChars: cfg.wrc.mirror.toolUseInlineMaxChars,
      isOwnInject,
      isOwnAssistantSend,
      onItem: (item) => onItem(a, item),
      onCompact: () => contextCut(a.target, "compact"),
      onStatsLine: (l) => recordStatsLine(sessionId, target, l),
      detailUrlFor,
      sessionId,
      target,
      // Dialect comes from the transcript's own root, not defaultCli — that is
      // what lets a claude session and a codebuddy session be mirrored at once.
      normalizeLine: backendForPath(jsonlPath).normalizeTranscriptLine,
    });
    startSubagentsFor(a);
    bySessionId.set(sessionId, a);
    byTarget.set(target, a);
    const cliName = backendForPath(jsonlPath).name;
    const prevRec = deps.store.get(target);
    // 宪章只在内存里 (charterPending), reload 之后就没了 —— 而所有建绑定的路径
    // (newSession / restoreFromStore / pinned / clone / 外部认领) 都汇聚在这里, 所以
    // 在这里统一按「落盘标记 + 转录里有没有 user 行」补一次。codex 的宪章在
    // developer_instructions 里, 判据对它恒 false。
    // 同一个会话在内存里还挂着就沿用它的 pending (重挂路径); 记录换过会话时那份落盘标记
    // 是上一个会话的账, 不认。
    const owedCharter =
      Boolean(prevBySid?.charterPending?.trim()) ||
      (prevRec?.sessionId === sessionId && Boolean(prevRec.charterOwed));
    a.charterPending = charterToRearm({
      cli: cliName,
      owed: owedCharter,
      jsonlPath,
      render: () => charterFor(target, { cwd: a.runningCwd, cli: cliName }),
    });
    // 同一块 pane 上重绑 (re-attach / 换 sid) 沿用已存的身份; 新 pane 为空 (死 pane 保留
    // 绑定 / spawn-mode) 也沿用 —— 那是认回原 pane 的凭据, 别在重挂时丢掉; 真换了 pane
    // 才清空, 由 refreshPaneIdentity 填新值, 绝不把上一块 pane 的窗口名/pid 记到新 pane 头上。
    const samePane = (prevRec?.tmuxPane ?? "") === (a.tmuxPane ?? "");
    const carryIdentity = samePane || !(a.tmuxPane ?? "").trim();
    deps.store.set(target, {
      sessionId,
      jsonlPath,
      tmuxSession: a.tmuxSession || undefined,
      tmuxPane: a.tmuxPane || undefined,
      ...(carryIdentity && prevRec?.tmuxWindow ? { tmuxWindow: prevRec.tmuxWindow } : {}),
      ...(carryIdentity && prevRec?.tmuxPid ? { tmuxPid: prevRec.tmuxPid } : {}),
      ...(carryIdentity && prevRec?.cliPid ? { cliPid: prevRec.cliPid } : {}),
      cwd: a.runningCwd || undefined,
      model: a.model || undefined,
      effort: a.effort || undefined,
      pendingCwd: a.pendingCwd || undefined,
      cwdConfirmed: prevRec?.cwdConfirmed,
      charterOwed: a.charterPending ? true : undefined,
    });
    // 绑定补存窗口名 + pid (2026-11-19): attach 是同步的, 异步补查一次 (见 refreshPaneIdentity)。
    if (a.tmuxPane) refreshPaneIdentity(target, a.tmuxPane, jsonlPath);
    // 这个 pane 现在归 corps 管 (spawn / reload 恢复 / switch 认下的人自己开的终端):
    // 打上归属标记, 它的 hook 才走 IM 审批。spawn 出来的进程本身带 CORPS_MANAGED,
    // 这一下是给「升级前就在跑的 pane」和「switch 绑进来的外部会话」补的。
    void markManagedPane(a.tmuxPane);
    log.info({ sessionId, jsonlPath, target, tmuxSession: a.tmuxSession, runningCwd: a.runningCwd, pendingCwd: a.pendingCwd, mirrors: bySessionId.size }, "mirror attached");
    return { ok: true, sessionId, jsonlPath, target };
  };

  // ── Persistence: restore-from-store (lazy + boot) ────────────────────
  // NOTE: this used to be a second hand-rolled `spawn("tmux", …)` that shadowed
  // the module-level helper — and had no timeout, so `/stop` itself could hang
  // on a wedged server. It now resolves to the same single exec path.

  // Verify a paneId still exists. `display-message -t <paneId>` succeeds iff
  // the pane is alive — and tmux pane ids monotonically increment within a
  // server lifetime, so a freed id will not be silently reused. We don't need
  // the session name, which matters because some attaches carry only a pane id.
  // 布尔形式留给只问「这个 pane 还在不在」的调用点 (submitPane / 忙闲判定): 三态里的
  // `unknown` 仍旧是 false —— 它们不动会话, 判错没有副作用。决定要不要重生 pane 的地方
  // 必须自己看 `probePane` 的三态, 见 injectText / inject job。
  const tmuxPaneAlive = async (paneId: string): Promise<boolean> => (await paneLiveness(paneId)) === "alive";
  // 注入前的存活判定要多问一句「里面还有 AI 会话吗」: pane 在、CLI 却退回了 shell,
  // 照旧往里贴就是把用户的话当 shell 命令跑。判否即走 respawn (旧 pane 不杀 —— 它可能是
  // 用户自己的终端, 经 switch 绑进来的)。
  const paneUsable = async (paneId: string, jsonlPath: string): Promise<boolean> =>
    (await probePane(paneId, jsonlPath)).state === "session";

  // Re-attach a stored binding for `principal`. Returns the resulting state, or
  // undefined if the on-disk transcript is gone (in which case the entry is
  // dropped so the next inbound flows through /new auto-spawn).
  // Every sessionId already bound to a DIFFERENT principal (live attachment or
  // persisted store). The cwd-newest heal must never hand one of these to
  // another peer: a chat's siblings all share one cwd, so "newest jsonl in cwd"
  // is a different peer's live transcript, not this one's rotation. Healing onto
  // it collapses N distinct peers onto one sessionId (attach() then dedupes by
  // sid and silently detaches all-but-one). Excluding claimed sids keeps each
  // peer on its own session.
  const { inFlightSids, spawningPanes, beginBirth, endBirth, birthing, birthSettled } = createBirth();
  const sidsClaimedByOthers = (principal: string): Set<string> => {
    const s = new Set<string>(inFlightSids);
    // 空白备用池里的会话 (以及刚被领走、attach 还没落定的那几秒) 同样不能认领:
    // 它们住在同一个 cwd 的 project dir 里, 却还没有任何绑定指着。
    for (const sid of sparePoolFencedSids()) s.add(sid);
    for (const [k, v] of Object.entries(deps.store.all())) if (k !== principal && v.sessionId) s.add(v.sessionId);
    for (const [k, a] of byTarget) if (k !== principal && a.sessionId) s.add(a.sessionId);
    return s;
  };

  // %N 失效 (server 重启重编号 / 陈年记录) 后, 把原来那块 pane 认回来 —— 认得回就不
  // respawn, 会话不用靠 --resume fork 换代。判据按强度排: ① 注册表里本绑定 sid 的活进程
  // 登记在哪个 pane (sid 是唯一键, 最强); ②③ 窗口名 + shell pid 等值 / CLI pid 在候选
  // pane 的进程树里 (paneReclaimMatches 钉死: 窗口名单独永远不认)。全部认不出返回 ""。
  const paneByIdentity = async (rec: MirrorAttachment, jsonlPath: string): Promise<string> => {
    const backend = backendForPath(jsonlPath);
    if (backend.name !== "codex") {
      const row = sessionBySid(backend.homeDir, rec.sessionId);
      if (row?.pane && (await probePane(row.pane, jsonlPath)).state === "session") return row.pane;
    }
    const win = (rec.tmuxWindow ?? "").trim();
    const pid = (rec.tmuxPid ?? "").trim();
    if (!win && !pid && !rec.cliPid) return "";
    const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{window_name}\t#{pane_pid}"]);
    if (!snap.ok) return "";
    const ps = await psSnap();
    const treeHas = (root: number, want: number): boolean => {
      const seen = new Set<number>();
      const stack = [root];
      while (stack.length) {
        const p = stack.pop() ?? 0;
        if (p === want) return true;
        if (seen.has(p)) continue;
        seen.add(p);
        for (const k of ps.kids.get(p) ?? []) stack.push(k);
      }
      return false;
    };
    for (const line of snap.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [pane = "", window = "", panePid = ""] = line.trim().split("\t");
      if (!pane.startsWith("%")) continue;
      if (paneReclaimMatches(rec, { window, pid: panePid }, treeHas)
        && (await probePane(pane, jsonlPath)).state === "session") return pane;
    }
    return "";
  };

  // 会话丢失的人可见提示 (去重): 同一 (target, sid) 只发一次 —— restore 每次都会重进丢失
  // 分支, 不去重就是每条消息一条告警。boot 批量恢复不发 (没人看着, WS 也未必就绪), 只在
  // 懒恢复 (下一条消息进来) 时发, 正好落在 --resume 报错旁边, 告诉人怎么办。
  const lostNoticeFile = (cfg.wrc.mirror.attachmentsFile || "").trim()
    ? join(dirname(expandHome(cfg.wrc.mirror.attachmentsFile)), "mirror-lost-notices.json") : "";
  const lostNotices = lostNoticeFile ? loadJsonMap<number>(lostNoticeFile) : undefined;
  if (lostNotices) {
    const cutoff = Date.now() - 30 * 24 * 3600_000;
    for (const [k, at] of Object.entries(lostNotices.all())) if (!at || at < cutoff) lostNotices.drop(k);
  }
  const notifySessionLost = (a: AttachState): void => {
    if (!lostNotices) return;
    const key = `${a.target}|${a.sessionId}`;
    if (lostNotices.get(key)) return;
    lostNotices.set(key, Date.now());
    sendStandalone(a, "[mirror] ⚠ 这场会话的记录已丢失 (pane 与 transcript 都不在了)。绑定原样保留: 下一条消息的 --resume 会报错, 需要发 /new 重开会话。");
  };

  /** 丢了会话的新群引导化身: 放掉绑定 (true), 其余一律不动 (false) —— 唯一允许 restore 路径丢绑定的口子。 */
  const releaseLostGuide = (principal: string, rec: { sessionId: string; jsonlPath: string }): boolean => {
    if (!deps.isGuide?.(principal)) return false;
    log.warn({ principal, sessionId: rec.sessionId, jsonlPath: rec.jsonlPath },
      "mirror restore: guide pane gone and transcript missing — dropping binding, a fresh guide will be spawned");
    deps.store.drop(principal);
    return true;
  };

  // respawn 熔断 (daemon/spawn-breaker.ts): 每条入站消息与 room pump 的 30s 重投都会走到
  // 「pane 不在 → --resume 重生」, CLI 起不来 / 一起来就退时这是个无限循环。窗口内超限就
  // 不再开 pane (retryable: 窗口滑出后 pump 的下一轮自然恢复), 封堵的第一次发群里一条提示。
  const respawnBreaker = createSpawnBreaker(() => ({ maxAttempts: cfg.wrc.spawnGuard.maxRespawns, windowMs: cfg.wrc.spawnGuard.windowMin * 60_000 }));
  const respawnRefusal = (a: AttachState): string | undefined => {
    const v = respawnBreaker.gate(a.target);
    if (v.allow) return undefined;
    const min = Math.max(1, Math.ceil((v.retryAt - Date.now()) / 60_000));
    const reason = `pane 在 ${cfg.wrc.spawnGuard.windowMin} 分钟内已重生 ${v.attempts} 次仍没稳住 (CLI 起不来或一起来就退出), 暂停自动重生约 ${min} 分钟`;
    log.warn({ target: a.target, sessionId: a.sessionId, attempts: v.attempts, retryAt: v.retryAt }, "mirror: respawn 熔断, 暂停重生");
    if (v.first) sendStandalone(a, `[mirror] ⛔ ${reason}。请在本机检查 CLI 能否正常启动 (登录 / 配额 / 网络); 想立刻换新会话发 \`/new\`。`);
    return reason;
  };

  // `panes` = boot 快照; 给了就不再为每个 principal 单独问 tmux。lazy 调用方
  // 不传, 维持原来的逐个探活。
  const restoreFromStore = async (principal: string, panes?: PaneSnapshot, permitted?: () => boolean): Promise<AttachState | undefined> => {
    if (permitted && !permitted()) return undefined;
    const stored = deps.store.get(principal);
    if (!stored) return undefined;
    // 拷一份再改: 直接改 store 里的同一对象, set() 的值比较会看到「没变」, 落盘被跳过
    // (2026-12-06: 幽灵 sid 就因此一直留在 mirror-attachments.json 里)。
    const rec = { ...stored };
    let jsonlAbs = expandHome(rec.jsonlPath);
    // Prefer the stored pane id and validate via display-message. Pane ids
    // (`%N`) are monotonic per tmux server lifetime, so they're stable across
    // daemon reloads as long as the tmux server didn't restart. With the
    // shared `corps` session hosting many chats, listing panes by session
    // name would mis-route to whichever window happens to be first — never
    // do that. If the stored pane is dead, leave tmuxPane empty and let
    // dispatch's respawn check reincarnate via `claude --resume <sid>`.
    // Resolved BEFORE the heal below: a live pane authoritatively owns
    // `rec.sessionId` (spawned as `--session-id <uuid>`), so a not-yet-written
    // jsonl means "no input yet", NOT "rotated away" — healing it onto some
    // unrelated newest-in-cwd file is exactly the cross-wire we must avoid.
    const storedPane = (rec.tmuxPane ?? "").trim();
    // 身份核对 (2026-11-19): pane id 只是 server 生命周期内的编号 —— server 重启后 %N 会
    // 重新发号, 存下来的 %N 可能落到别人的 pane 上。存过窗口名/pid 就必须对上, 对不上当它
    // 没了 (绝不按名字猜), 免得 restore 把这一群接去别人的 pane。
    const storedMeta = storedPane && panes ? panes.get(storedPane) : undefined;
    const aliveById = storedPane && (panes ? panes.has(storedPane) : await tmuxPaneAlive(storedPane));
    const identityOk = aliveById ? paneIdentityMatches(rec, storedMeta ?? (await paneIdentityOf(storedPane))) : false;
    if (aliveById && !identityOk)
      log.warn({ principal, pane: storedPane, boundWindow: rec.tmuxWindow, boundPid: rec.tmuxPid },
        "mirror restore: pane id 指向的已不是原来那块 pane (窗口名/pid 对不上), 按死 pane 处理");
    let livePane = aliveById && identityOk ? storedPane : "";
    if (!livePane) {
      // %N 认不到: 先按注册表 sid / 窗口名+pid 把原 pane 认回来 (免 respawn 换代),
      // 认不回再走原来的 codex 兜底。
      const reAdopted = await paneByIdentity(rec, jsonlAbs);
      if (permitted && !permitted()) return undefined;
      if (reAdopted) {
        log.info({ principal, sessionId: rec.sessionId, pane: reAdopted, window: rec.tmuxWindow, boundPid: rec.tmuxPid },
          "mirror restore: pane id 失效, 按注册表/窗口名+pid 认回原 pane (免 respawn 换代)");
        rec.tmuxPane = reAdopted;
        deps.store.set(principal, rec);
        livePane = reAdopted;
      }
    }
    if (!livePane) livePane = await codexPaneForTranscript(jsonlAbs);
    if (permitted && !permitted()) return undefined;
    // boot 快照里有窗口名/pid 而记录里还没有 (升级前的老记录): 先预写, attach 的沿用规则
    // 就能把它们带进新记录, refreshPaneIdentity 也不会为每个绑定各跑一次 ps。
    if (livePane && panes) {
      const meta = panes.get(livePane);
      if (meta && (!rec.tmuxWindow || !rec.tmuxPid)) {
        rec.tmuxWindow = meta.window;
        rec.tmuxPid = meta.pid;
        deps.store.set(principal, rec);
      }
    }
    let lostBinding = false;
    if (!existsSync(jsonlAbs)) {
      // First: the SAME-sid transcript may have merely relocated to a sibling
      // project dir (Claude Code EnterWorktree/ExitWorktree moved it while the
      // daemon was down). Re-home onto it WITHOUT changing the sessionId — the
      // tail then follows it natively. 仍然必须放在任何"按目录认领最新 jsonl"之前 ——
      // 那种认领会抓到原 cwd 目录里最新的会话 (通常是**另一个** chat) 并串线。restore
      // 现在不再 heal, 但先认 worktree 里的同 sid 依然是对的。
      const owner = backendForPath(expandHome(rec.jsonlPath));
      const relocated = findJsonlBySid(rec.sessionId, owner);
      if (relocated) {
        log.info({ principal, sessionId: rec.sessionId, from: rec.jsonlPath, to: relocated }, "mirror restore: sid relocated (worktree), re-homed");
        rec.jsonlPath = relocated;
        jsonlAbs = relocated;
        deps.store.set(principal, rec);
      } else if (livePane) {
        // Live pane, no transcript yet: a freshly-spawned peer that hasn't
        // received its first turn. The pane owns `rec.sessionId` and will write
        // `<sid>.jsonl` on first input; keep spawn-mode (the tail tolerates a
        // missing file). Do NOT heal — that is what made every idle sibling in a
        // shared cwd collapse onto the same newest jsonl.
        log.info({ principal, sessionId: rec.sessionId, pane: livePane }, "mirror restore: live pane, transcript not written yet — keeping spawn-mode binding");
      } else {
        // Pane dead AND transcript gone: 旧行为是"heal"到项目目录里最新、没人绑的 jsonl 上
        // (常常是别人的 sid, 2026-11-19 现场: 一秒内 5 条 heal 把镜像接到别人头上), 后来
        // 改成的「悄悄丢绑定」也只是把静默串线换成静默新开。现在 fail-visible: 绑定原样
        // 保留 (sessionId 一个字不动), 下一条消息走 --resume 由 CLI 报错 (人可见), 聊天里
        // 再补一条去重过的 [mirror] 提示 —— 换不换会话只由人 /new 说了算。
        //
        // 例外: 新群引导化身 (isGuideManifestation) 是一次性的 —— 没有值得保的上下文, 人要的只是
        // 「bind workspace」落地。它的 pane 被收 (或起来就丢) 后留一个必然 --resume 失败的绑定,
        // 等于让刚进群的人第一句就撞上「请发 /new」(2026-12-26 现场: 话题群 bind workspace 后
        // 收到会话丢失提示)。直接放掉这条绑定, 调用方 (guideGate) 见无绑定就起一个新引导。
        if (releaseLostGuide(principal, rec)) return undefined;
        log.warn({ principal, sessionId: rec.sessionId, jsonlPath: rec.jsonlPath },
          "mirror restore: pane gone and transcript missing — keeping binding, resume will fail visibly (no sid heal)");
        lostBinding = true;
      }
    }

    // Pane-cwd worktree re-home: the stored jsonl can EXIST yet be stale because
    // the live pane entered/selected a git worktree, switching it to a DIFFERENT
    // sessionId in a sibling project dir. Trust the pane's real cwd — if its
    // project dir differs and holds a live session under another sid, bind that.
    // Without this, two chats whose panes diverged into worktrees but still
    // carry the old shared sid collide in bySessionId (attach → replace) and one
    // is silently detached; that detached chat then never mirrors again. Runs at
    // boot; the 3s drift follower maintains it thereafter.
    if (livePane) {
      const paneCwd = panes
        ? (panes.get(livePane)?.cwd ?? "")
        : (await runTmux(["display-message", "-p", "-t", livePane, "#{pane_current_path}"])).stdout.trim();
      if (permitted && !permitted()) return undefined;
      if (paneCwd) {
        // Encode under the backend that owns the bound transcript — comparing
        // with the primary dialect would report a phantom drift for every
        // session belonging to a non-primary CLI.
        const paneDir = projectDirFor(jsonlAbs, expandHome(paneCwd));
        const codexPane = backendForPath(jsonlAbs).name === "codex" ? codexSessionForPane(livePane) : undefined;
        if (codexPane ? codexPane.sessionId !== rec.sessionId : backendForPath(jsonlAbs).name !== "codex" && !sameProjectDir(paneDir, dirname(jsonlAbs))) {
          const live = codexPane?.cwd === expandHome(paneCwd) ? codexPane : backendForPath(jsonlAbs).name === "codex" ? undefined : liveSessionForCwd(paneCwd, backendForPath(jsonlAbs), sidsClaimedByOthers(principal));
          if (live && live.sessionId !== rec.sessionId) {
            log.info({ principal, from: rec.sessionId, to: live.sessionId, paneCwd }, "mirror restore: pane in worktree, re-homed to live session");
            rec.sessionId = live.sessionId;
            rec.jsonlPath = live.jsonlPath;
            jsonlAbs = live.jsonlPath;
            rec.cwd = expandHome(paneCwd);
            deps.store.set(principal, rec);
          }
        }
      }
    }

    if (permitted && !permitted()) return undefined;
    const r = attach({
      sessionId: rec.sessionId,
      jsonlPath: jsonlAbs,
      target: principal,
      tmuxPane: livePane,
      tmuxSession: rec.tmuxSession ?? "",
      cwd: rec.cwd,
      model: rec.model,
      effort: rec.effort,
      pendingCwd: rec.pendingCwd,
    });
    if (!r.ok) {
      log.warn({ principal, reason: r.reason }, "mirror restore: re-attach failed");
      return undefined;
    }
    const restored = byTarget.get(principal);
    log.info({ principal, sessionId: rec.sessionId, livePane: livePane || "(spawn-mode)" }, "mirror restored from store");
    // 只在懒恢复 (下一条消息进来, panes 未传) 时发丢失提示: boot 批量恢复没人看着。
    if (lostBinding && restored && !panes) notifySessionLost(restored);
    return restored;
  };


  // 投递取绑定: 内存里有就用; 没有且这个 target 正在出生 (newSession / clone 起 pane 那几秒),
  // 先等它落定再取 —— 不许 restoreFromStore 把 store 里的旧 pane 认回来贴话: 新 pane 随后
  // attach 会把 target 抢走 (target reassigned), 话进了被换掉的会话, 它调工具 cannot resolve
  // (2026-11-28 现场)。serializeSpawn 只排 inbound 自己的 spawn, room 泵的投递不经过它, 所以
  // 互斥落在这里 —— injectText 与 dispatch 都经它。出生卡死不挂住投递: 等满 BIRTH_WAIT_MS 走老路。
  const boundOrRestored = async (target: string, permitted?: () => boolean): Promise<AttachState | undefined> => {
    if (!byTarget.has(target) && birthing(target)) await birthSettled(target);
    return byTarget.get(target) ?? (await restoreFromStore(target, undefined, permitted));
  };

  // We re-attach lazily on demand too (see restoreFromStore in dispatch /
  // hasMirrorTarget), but eager boot-restore makes outbound (tail → push) work
  // even before any inbound arrives — e.g. claude finishes a long-running
  // background task and writes assistant content to the jsonl while idle.
  const RESTORE_CONC = 8;
  const persisted = deps.store.all();
  const persistedKeys = Object.keys(persisted);
  let restored: Promise<void> = Promise.resolve();
  if (persistedKeys.length > 0) {
    // 裸 fan-out 会把 2N 次 tmux 同时压下去 —— 几百个绑定就是七百个 client 一起
    // 撞 10s 超时, spawn 风暴顺带把事件循环压住, 控制面 socket 要 25s 才 bind, 而 CLI 的
    // reload 探测早放弃了 (「reload issued but /status not responding」的真身)。
    // 一张快照 + 封顶并发; await 立刻让出, startHttp 先绑控制面 socket。
    restored = (async () => {
      const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_current_path}\t#{window_name}\t#{pane_pid}"]);
      const panes = snap.ok ? parsePaneList(snap.stdout) : undefined;
      // CPU (2026-11-27): 每条挂载 = 一条 1s drain 轮询; transcript 已不存在的死绑定更会
      // 每秒各触发一次 findJsonlBySid 全目录重搜 (readdir + stat × 项目目录数)。上千条
      // 全量 eager restore 曾把 daemon 打到 70~110% CPU。boot 只挂「近期写过 transcript
      // 的、或 pane 还活着的 (含 transcript 未落盘的新生 spawn)」; 其余绑定留在 store,
      // 按需 restore 照旧 (dispatch / injectText 的懒路径), hasMirrorTarget 本就把 store
      // 绑定算作 attached —— 闲置会话在下一条入站/唤醒时才重新起 tail, 连续性不变。
      const EAGER_MTIME_MS = 7 * 24 * 3600_000;
      const eagerKeys = persistedKeys.filter((principal) => {
        const rec = persisted[principal];
        if (!rec) return false;
        const st = statSync(expandHome(rec.jsonlPath), { throwIfNoEntry: false });
        if (st) return Date.now() - st.mtimeMs < EAGER_MTIME_MS;
        return !!(rec.tmuxPane && panes?.has(rec.tmuxPane));
      });
      await mapLimit(eagerKeys, RESTORE_CONC, (principal) => restoreFromStore(principal, panes));
      log.info({ restored: eagerKeys.length, dormant: persistedKeys.length - eagerKeys.length, panes: panes?.size ?? -1 }, "mirror: boot restore done");
    })().catch((e: unknown) => { log.warn({ err: (e as Error).message }, "mirror: boot restore failed"); });
  } else if (cfg.wrc.mirror.sessionId.trim()) {
    // Pinned-sessionId fallback: only honor when the store is empty (otherwise
    // the persisted bindings already cover the right sessions).
    const resolved = resolveSession(cfg, log);
    if (resolved) {
      const r = attach({ sessionId: resolved.sessionId, jsonlPath: resolved.jsonlPath });
      if (!r.ok) log.warn({ reason: r.reason }, "mirror: pinned auto-attach skipped");
    }
  } else {
    log.info("mirror: no persisted attachments and no pinned sessionId — waiting for the first inbound or /new");
  }

  // Render full tool details for a finalized turn into one-or-more markdown
  // chunks (split at chunkBytes boundaries).
  const renderToolDetails = (tools: ToolEntry[]): string[] => {
    const parts: string[] = [];
    let i = 0;
    for (const t of tools) {
      i += 1;
      const inputJson = t.input === undefined
        ? "(no input)"
        : (() => {
            try { return JSON.stringify(t.input, null, 2); } catch { return "(unrenderable)"; }
          })();
      const result = t.result ?? "(no result captured)";
      parts.push(
        `### ${i}. 🔧 ${t.name}\n\n**input**\n\`\`\`json\n${truncateWithCount(inputJson, 4000)}\n\`\`\`\n\n**result**\n\`\`\`\n${truncateWithCount(result, 4000)}\n\`\`\``,
      );
    }
    const merged = parts.join("\n\n---\n\n");
    return splitMarkdown(merged, Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
  };

  const resolveToolDetail = (turnId: string): { target: string; markdown: string[] } | undefined => {
    evictTurns();
    const r = turnRegistry.get(turnId);
    if (!r) return undefined;
    return { target: r.target, markdown: renderToolDetails(r.tools) };
  };

  // 「查看详情」: 把本轮工具调用的详情 markdown 逐条推回发起它的 chat (点击只回 markdown, 不改卡)。
  const pushToolDetail = async (turnId: string): Promise<void> => {
    const detail = resolveToolDetail(turnId);
    if (!detail) {
      log.warn({ turnId }, "tool detail expired or unknown");
      return;
    }
    const room = roomOfPrincipal(detail.target);
    const n = detail.markdown.length;
    for (const [i, md] of detail.markdown.entries()) {
      try {
        const r = await sendMd(room, withTagHeader(detail.target, md, n > 1 ? `${i + 1}/${n}` : undefined));
        if (!r.ok) log.warn({ err: r.reason, turnId }, "tool detail push failed");
      } catch (e) {
        log.warn({ err: (e as Error).message, turnId }, "tool detail push failed");
      }
    }
  };
  /** 卡片点击入口: 按 key 分发 (不认的忽略, 别家的卡也会经过这里)。 */
  const onCardAction = async (act: CardAction): Promise<void> => {
    if (act.key.startsWith(TOOL_DETAIL_PREFIX)) return pushToolDetail(act.key.slice(TOOL_DETAIL_PREFIX.length));
    return onHookReviewAction(act);
  };

  const { isClearCommand, mtimeOf, listJsonls, noteClearInject, jsonlIsPostClearChild, forkOf, migrateAttachment, startMigrationWatcher, armSilentForkRebind, paneDriftTimer } = createRebind(table, {
    ...deps, isOwnInject, isOwnAssistantSend, markCut, startSubagentsFor, onItem, detailUrlFor, sidsClaimedByOthers,
    contextCut: (target, cut) => contextCut(target, cut), // 定义在后面 (S12), 这里只能惰性取
  });

  // ── Cwd lifecycle ───────────────────────────────────────────────────
  // Per-chat project path. Stored on the attachment (live) and persisted to
  // mirror-attachments.json so /pwd survives reload. `pendingCwd` is the
  // user-requested next cwd — applied only on /new (or /clear when it differs
  // from the running cwd). Decoupling means /pwd can show truth even after
  // the AI sets a new path but the user hasn't /new'd yet.
  const expandedDefaultCwd = expandHome(cfg.wrc.cwd);

  // `header` folds the caller's ack ("created") into this same bubble — /new
  // must land as exactly ONE WeCom message, not card + separate reply.
  // 会话边界回执一律不携带 cwd 信息 (📂 项目行 / 下次切换), 需要时 `/pwd` 可查。
  const pushProjectInfo = (target: string, header?: string): void => {
    if (!header) return;
    const md = header;
    const a = byTarget.get(target);
    if (a) {
      sendStandalone(a, md);
      return;
    }
    // No attachment (rare — newSession always re-attaches before pushing).
    // Send via plain sendMessage so the user still gets the info.
    void sendMd(roomOfPrincipal(target), withTagHeader(target, md))
      .then((r) => { if (!r.ok) log.warn({ err: r.reason, target }, "pushProjectInfo (no attach) failed"); });
  };

  // Cwd is CHAT-SCOPED, not session-scoped: all sessions in the same chat
  // (default + any `#tag` siblings) share one cwd/pendingCwd, tracked on the
  // BASE principal's byTarget/store record. Tagged sessions still have their
  // own `runningCwd` (the tmux pane's actual working dir at spawn time), but
  // cwd fallbacks and `set_workspace` pendingCwd writes always resolve against the base.
  const chatCwdFallback = (target: string): { pending: string; running: string } => {
    const base = baseOfKey(target);
    const baseA = byTarget.get(base);
    const baseRec = deps.store.get(base);
    return {
      pending: (baseA?.pendingCwd?.trim()) || (baseRec?.pendingCwd?.trim()) || "",
      running: (baseA?.runningCwd?.trim()) || (baseRec?.cwd?.trim()) || "",
    };
  };

  // /new path: kill the old pane (so we don't leak orphan tmux windows) and
  // spawn a fresh claude in pendingCwd ?? runningCwd ?? default. Returns the
  // new sessionId/cwd so callers can render the user-facing reply.
  // 新 pane 落地后的钩子 —— pane 上限在这里数 (由 index.ts 装上; 没装 = 不数)。
  let afterSpawn: () => void = () => {};
  const onSpawn = (fn: () => void): void => { afterSpawn = fn; };
  let afterCut: (target: string, cut: "clear" | "compact") => void = () => {};
  const onContextCut = (fn: (target: string, cut: "clear" | "compact") => void): void => { afterCut = fn; };
  const contextCut = (target: string, cut: "clear" | "compact"): void => {
    log.info({ target, cut }, "context cut");
    try { afterCut(target, cut); } catch (e) { log.warn({ target, cut, err: (e as Error).message }, "onContextCut hook threw"); }
  };
  /** 这一条注入该带的前置宪章: 挂了 charterPending 且不是斜杠命令才有 —— preamble
   *  会把命令顶得不再是命令, 宪章留到下一条非命令消息。 */
  const charterPrefixOf = (a: AttachState, text: string): string =>
    a.charterPending?.trim() && !text.trimStart().startsWith("/") ? charterPreamble(a.charterPending) : "";
  /** 宪章 pending 的内存态写同步到绑定记录: reload 之后内存没了, 磁盘上的
   *  `charterOwed` 是 attach 重新武装它的唯一凭据。记录已被别的会话接管时不写 ——
   *  那是别人的账。 */
  const persistCharterOwed = (a: AttachState, owed: boolean): void => {
    const rec = deps.store.get(a.target);
    if (!rec || rec.sessionId !== a.sessionId) return;
    if (Boolean(rec.charterOwed) === owed) return;
    deps.store.set(a.target, { ...rec, charterOwed: owed || undefined });
  };
  /** --resume 重生后宪章该不该重挂: 已欠着就照挂; 否则上下文里已有 (最近切断之后) 就不挂。 */
  const charterOwedOnResume = (a: AttachState, charter: string | undefined): string | undefined =>
    a.charterPending?.trim() || deps.store.get(a.target)?.charterOwed || charterInContext({ cli: backendForPath(a.jsonlPath).name, jsonlPath: a.jsonlPath }) !== true
      ? charter
      : undefined;

  /** 挂/清这个 pane 的宪章 (内存 + 落盘): 除 attach 自己那次 (它紧接着整份重写记录,
   *  一并带上 charterOwed) 之外, 所有 `charterPending = …` 都走它 —— 否则 reload
   *  恢复出来的绑定分不清「欠着」与「已送达」。 */
  const setCharterPending = (a: AttachState, charter?: string): void => {
    a.charterPending = charter?.trim() || undefined;
    persistCharterOwed(a, Boolean(a.charterPending));
  };
  /** 把宪章挂到 target 的首条注入上 (见 AttachState.charterPending)。给了 `charter`
   *  就用它, 没给现渲染。codex 免: developer_instructions 已带, 不必重复。 */
  const armCharter = (target: string, charter?: string): boolean => {
    const a = byTarget.get(target);
    if (!a) return false;
    const cli = backendForPath(a.jsonlPath).name;
    const text = (charter ?? charterFor(target, { cwd: a.runningCwd, cli }) ?? "").trim();
    setCharterPending(a, cli === "codex" ? undefined : text);
    return true;
  };

  /** 死 pane 重生: 领主重新取 router 档位, 普通 wizard 沿用绑定模型。 */
  const respawnSpec = (a: { target: string; jsonlPath: string; model?: string; effort?: string }): { model?: string; effort?: Effort } => {
    return resumedStewardSpec(cfg, a.target, backendForPath(a.jsonlPath).name, a);
  };

  const newSessionOnce = async (
    target: string,
    windowName?: string,
    opts?: {
      model?: string;
      /** Omitted = carry this wizard's recorded effort (a `/new` keeps it). */
      effort?: Effort;
      cwd?: string;
      silent?: boolean;
      systemPrompt?: string;
      /** Retain the current pane until the replacement is attached successfully. */
      preservePrevious?: boolean;
      /** Stable session identity for a durable replacement transaction. */
      sessionId?: string;
      handoffId?: string;
      /** Withdraw agent-created births before replacing or binding a pane. */
      guard?: () => boolean;
    },
  ): Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; info?: string; model?: string; modelWarning?: string; effort?: Effort }> => {
    if (opts?.guard && !opts.guard()) return { ok: false, reason: "spawn guard withdrew permission" };
    const prev = byTarget.get(target);
    // Resolution precedence (all chat-scoped except the running-cwd fallback):
    //   base.pending > caller.pending > target.running > base.running > default
    // A fresh tagged session inherits the chat's current cwd; re-`/new`ing a
    // live tagged session keeps its pane cwd unless the base session queued a
    // cwd switch. This keeps siblings aligned by default without forcibly clobbering
    // an already-spawned tagged pane on every base-cwd change.
    const chat = chatCwdFallback(target);
    const rec = !prev ? deps.store.get(target) : undefined;
    // An explicit caller cwd outranks every chat-scoped fallback.
    // When no base session exists (tagged-only chats), setPendingCwd writes to
    // the caller's own record — include it here so the switch isn't lost.
    const eff =
      (opts?.cwd?.trim() ? expandHome(opts.cwd.trim()) : "") ||
      chat.pending ||
      (prev?.pendingCwd?.trim()) ||
      (prev?.runningCwd?.trim()) ||
      (rec?.cwd?.trim()) ||
      // 身份有工作区 (引导建的领主、它在别的群的化身) 而这个 target 还没起过会话: 落在身份的
      // 工作区, 不落聊天兜底 / 全局默认。排在 running 之后: 已在跑的会话 (含 set_workspace
      // 换过目录的) 重开仍跟自己的 cwd 走。
      (deps.identityWorkspace?.(target)?.trim() ? expandHome(deps.identityWorkspace(target).trim()) : "") ||
      chat.running ||
      expandedDefaultCwd;
    // Fresh panes always use the configured backend, regardless of old bindings
    // or per-call / tier CLI values. Keep the old path only for model/effort reset.
    const boundPath = prev?.jsonlPath ?? rec?.jsonlPath;
    const base = baseOfKey(target);
    const effCli = resolveCliBackend(cfg.wrc).name;
    // 领主 (群的默认会话) 固定按 models.router 起, 压过显式模型及绑定里记下的 effort;
    // `/new`、换目录、交接重开都是让改过的档位生效的那一下。
    // 已在跑的领主不动 (换模型会让缓存整份重读); 死 pane 重生见 respawnSpec。
    const backendChanged = Boolean(boundPath && effCli && backendForPath(expandHome(boundPath)).name !== effCli);
    const { model: effModel, effort: effEffort } = newStewardSpec(cfg, target, effCli, opts,
      backendChanged ? undefined : prev?.effort ?? deps.store.get(target)?.effort);
    if (prev?.tmuxPane && !opts?.preservePrevious) {
      // Best-effort kill; ignore errors (pane may already be dead).
      void runTmux(["kill-pane", "-t", prev.tmuxPane]);
    }
    if (prev && !opts?.preservePrevious) detach(prev, "/new respawn");
    respawnBreaker.reset(target); // 人主动 /new = 重新计数
    // sid 由这里先定, 出生到 attach 之间挂在 inFlightSids 上 (见那里)。
    const freshSid = opts?.sessionId ?? randomUUID();
    inFlightSids.add(freshSid);
    // 宪章只用来落盘 (spawn 侧 charters/<sid>.md) 与 codex 的 developer_instructions;
    // claude/codebuddy 的身份改由首条注入带 (下面挂到新附着上)。
    const charter = opts?.systemPrompt ?? charterFor(target, { cwd: eff, cli: effCli });
    const r = await spawnTmuxClaude({
      cfg,
      log: log.child({ sub: "new-session", target }),
      sessionId: freshSid,
      handoffId: opts?.handoffId,
      windowName: windowLabel(target, windowName),
      cwdOverride: eff,
      cli: effCli,
      model: effModel,
      effort: effEffort,
      systemPrompt: charter,
    }).catch((e: unknown) => { inFlightSids.delete(freshSid); throw e; });
    if (!r.ok) { inFlightSids.delete(freshSid); return { ok: false, reason: r.reason }; }
    if (opts?.guard && !opts.guard()) {
      inFlightSids.delete(freshSid);
      if (r.tmuxPane) await runTmux(["kill-pane", "-t", r.tmuxPane]);
      return { ok: false, reason: "spawn completed after permission withdrawal; binding withheld" };
    }
    const att = attach({
      sessionId: r.sessionId!,
      jsonlPath: r.jsonlPath!,
      target,
      tmuxPane: r.tmuxPane,
      tmuxSession: r.tmuxSession,
      cwd: r.cwd,
      // Explicit "" clears any carried-over pending — it has just been applied.
      pendingCwd: "",
      // Likewise explicit: `/new` starts a NEW session, so an unnamed model
      // means this CLI's default, not the dead pane's model. Store what
      // spawnTmuxClaude actually confirmed via `/model` (r.model), not the
      // raw request — a later respawn's fast path then matches on try one.
      model: r.model ?? effModel ?? "",
      effort: r.effort ?? "",
    });
    inFlightSids.delete(freshSid);
    if (!att.ok) return { ok: false, reason: att.reason };
    // 首条注入吃冷时序(injectText 走 /mirror/spawn 时已经硬编码 freshSpawn:true,
    // dispatch 这条隐式建会话的路径此前漏了)。
    const spawned = byTarget.get(target);
    if (spawned) {
      spawned.justSpawned = true;
      spawned.muteUntilInject = true;
      // 全新的会话 = 一份它还没读过的宪章; codex 的已在 developer_instructions。
      setCharterPending(spawned, effCli === "codex" ? undefined : charter);
      // 只有换过 pane 才是断点 —— 首次建会话时 prev 为空, 那不是"不连续", 是开局。
      if (prev) markCut(target, spawned.sessionId, "new");
    }
    noticeExternalImports(spawned, target, r.blocked);
    // Clear the chat's pendingCwd on the BASE record too — the queued switch
    // has just been consumed by this respawn. Without this, a subsequent /new
    // #other would re-apply the same cd and diverge from user intent.
    if (base !== target) {
      const baseA = byTarget.get(base);
      if (baseA?.pendingCwd) {
        baseA.pendingCwd = "";
        deps.store.set(base, {
          sessionId: baseA.sessionId,
          jsonlPath: baseA.jsonlPath,
          tmuxSession: baseA.tmuxSession || undefined,
          tmuxPane: baseA.tmuxPane || undefined,
          cwd: baseA.runningCwd || undefined,
          model: baseA.model || undefined,
          effort: baseA.effort || undefined,
          cwdConfirmed: deps.store.get(base)?.cwdConfirmed,
          charterOwed: deps.store.get(base)?.charterOwed,
          pendingCwd: undefined,
        });
      } else {
        const baseRec = deps.store.get(base);
        if (baseRec?.pendingCwd) deps.store.set(base, { ...baseRec, pendingCwd: undefined });
      }
    }
    if (!opts?.silent) pushProjectInfo(target, createdAck(target));
    afterSpawn();
    return { ok: true, sessionId: r.sessionId, cwd: r.cwd, model: r.model, modelWarning: r.modelWarning, effort: r.effort };
  };
  /** 整段出生都记在 birthInFlight 上: 期间没有绑定, 但这不等于 gone (见那里的注释)。 */
  const newSession: typeof newSessionOnce = async (target, windowName, opts) => {
    beginBirth(target);
    try { return await newSessionOnce(target, windowName, opts); } finally { endBirth(target); }
  };

  // ── Clone ───────────────────────────────────────────────────────────
  // 克隆 = `--resume <父 sid> --fork-session` 起的新 pane: CLI 把父亲的 transcript
  // 复制成一份新的再继续写, 于是子进程开局就带着父亲此刻读过的一切 (规范、目录、
  // 刚啃完的那份文档), 而父亲毫发无损。这正是「先把公共材料载进一个基座, 再从它
  // 身上分出 N 个干活的」所需要的语义: 材料只读一遍, 却进了 N 份上下文。
  //
  // 两件事非做不可:
  //   `--fork-session` —— 少了它, 这个 pane 会**续写父亲的 jsonl**。两个 pane 写
  //     同一个 transcript, 两个 target 指向同一个 sid, 群与群从此串线且无法回滚。
  //   先说话再 attach —— 分叉文件不是开机就有的, CLI 在收到第一条消息那一刻才写。
  //     所以 spawn 之后先注入开场白, 等分叉出现拿到它自己的 sid, 再 attach。等不到
  //     就把 pane 一起收掉: 那时唯一已知的 sid 是父亲的, 认下去就是上面那种串线
  //     (attach 也会正当地拒绝), 一个干净的失败远比一条错绑好收拾。
  const FORK_POLL_MS = 400;
  const FORK_WAIT_MS = 45_000;
  // 认下的分叉文件同样记进 inFlightSids: 同一个父亲并发克隆几次时, 每个分叉的首行
  // 都与父亲相同, 不预留的话两个 awaitFork 会认下同一个文件。
  const awaitFork = async (
    projectDir: string,
    baseline: Set<string>,
    claimed: Set<string>,
    origin: string,
    probe: { homeDir: string; pane: string; parentSid: string },
  ): Promise<{ sessionId: string; jsonlPath: string } | undefined> => {
    const ours = forkOf(origin);
    const take = (sessionId: string, jsonlPath: string) => (inFlightSids.add(sessionId), { sessionId, jsonlPath });
    const start = Date.now();
    const deadline = start + FORK_WAIT_MS;
    while (Date.now() < deadline) {
      // 首选会话注册表: 它按 pane 报这个进程此刻的 sid —— 并发分叉时唯一不靠猜的来源。
      const live = probe.pane ? sessionOnPane(probe.homeDir, probe.pane) : undefined;
      if (live && live.sessionId !== probe.parentSid && !claimed.has(live.sessionId)) {
        const path = join(projectDir, `${live.sessionId}.jsonl`);
        if (existsSync(path) && ours(path)) return take(live.sessionId, path);
      }
      const born = [...listJsonls(projectDir)]
        .filter((n) => !baseline.has(n) && !claimed.has(n.replace(/\.jsonl$/, "")) && !inFlightSids.has(n.replace(/\.jsonl$/, "")))
        .map((n) => ({ n, path: join(projectDir, n) }))
        // 种子化的 fork 一落地就带着父亲的 user 行 —— 空文件 (刚 touch 出来的)
        // 还不能认, 认早了 tail 会从一个还没写完的复制过程中间开始读; 别的 pane
        // 同时新开的会话也有 user 行, 只认首行 uuid 与父亲相同的那个。
        .filter((c) => ours(c.path))
        .sort((x, y) => mtimeOf(y.path) - mtimeOf(x.path));
      // 注册表报不出 (没有注册表的后端 / 这个 pane 没登记 / 一阵子了还报着父亲的 sid)
      // 才按「新出现、首行同父」去猜, 认下即预留。
      const guess = !hasRegistry(probe.homeDir) || !live || Date.now() - start > FORK_WAIT_MS / 3;
      const hit = guess ? born[0] : undefined;
      if (hit) return take(hit.n.replace(/\.jsonl$/, ""), hit.path);
      await sleep(FORK_POLL_MS);
    }
    return undefined;
  };

  const cloneSessionOnce = async (args: {
    parent: string;
    target: string;
    windowName?: string;
    cli?: CliBackendName;
    /** 省略 = 跟被克隆者跑同一个模型、同一档 effort (空白克隆则是 CLI 默认)。 */
    model?: string;
    effort?: Effort;
    cwd?: string;
    systemPrompt?: string;
    /** false = 空白克隆 (只继承身份, 不继承上下文)。 */
    inherit?: boolean;
    /** 克隆的第一句话。继承路径上它是**必需**的 (分叉文件要靠它才生成), 省略则用
     *  一句自我介绍兜底; 空白路径上它只是普通的首条消息。 */
    bootstrap?: string;
    /** 开场白其实是一件派下来的活时, 它的出处与原话 (不带信封) —— 同 injectText 的 from:
     *  第一轮记成「谁派的、哪件活、哪张工单」, rolepage 的工单窗口与回执跳转靠它。 */
    bootstrapFrom?: { from: TurnFrom; query: string };
    guard?: DispatchGuard;
  }): Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; inherited: boolean; model?: string; modelWarning?: string; effort?: Effort }> => {
    if (args.guard && !args.guard("paste")) return { ok: false, reason: "spawn guard withdrew permission", inherited: false };
    const p = byTarget.get(args.parent) ?? (await restoreFromStore(args.parent, undefined, () => !args.guard || args.guard()));
    // 继承上下文要求父亲有一个活着的 transcript, 且克隆必须待在同一个项目目录 ——
    // `--resume` 是按项目目录寻址 session 的。调用方点名换目录 = 明确放弃继承。
    const sameCwd = !args.cwd?.trim() || expandHome(args.cwd.trim()) === (p?.runningCwd ?? "");
    const canInherit = args.inherit !== false && !!p?.sessionId && !!p.jsonlPath && existsSync(p.jsonlPath) && sameCwd;
    if (!canInherit) {
      const r = await newSession(args.target, args.windowName, {
        model: args.model, effort: args.effort, cwd: args.cwd, systemPrompt: args.systemPrompt, silent: true, guard: args.guard ? () => args.guard!("paste") : undefined,
      });
      return { ...r, inherited: false };
    }
    const parent = p!;
    const projectDir = dirname(parent.jsonlPath);
    const baseline = listJsonls(projectDir);
    const lg = log.child({ sub: "clone", target: args.target });
    // 克隆默认跑被克隆者此刻真在跑的那个: 记下的模型, 没记 (CLI 默认) 就取它 transcript 里的 id。
    const parentCli = backendForPath(parent.jsonlPath).name;
    const model = args.model?.trim() || parent.model || lastModel(parent.jsonlPath);
    const effort = args.effort ?? parseEffort(parent.effort);
    if (args.guard && !args.guard("paste")) return { ok: false, reason: "spawn guard withdrew permission", inherited: false };
    const r = await spawnTmuxClaude({
      cfg,
      log: lg,
      resumeSessionId: parent.sessionId,
      forkSession: true,
      windowName: windowLabel(args.target, args.windowName),
      cwdOverride: parent.runningCwd,
      cli: parentCli,
      model,
      effort,
      systemPrompt: args.systemPrompt,
    });
    if (!r.ok) return { ok: false, reason: r.reason, inherited: false };
    // 开场白 + 等分叉期间 pane 活着却没绑定: 挂上 spawningPanes, 别被孤儿清扫当尸体收掉。
    const pane = r.tmuxPane ?? "";
    spawningPanes.add(pane);
    let att: ReturnType<typeof attach>;
    let fork: { sessionId: string; jsonlPath: string };
    try {
      // 分叉文件不是开机就有的: CLI 在这个 pane **收到第一条消息**的那一刻才把父亲的
      // transcript 复制成新文件。所以必须先说一句话, 克隆才会有自己的 sid —— 这句话
      // 顺便就是它的开场白 (「你是谁、继承了什么、准备接什么」)。
      const hello = args.bootstrap?.trim()
        || "（corps 克隆初始化）用一句话说明: 你是谁、从谁那里继承了哪些上下文、准备接什么活。不要复述这条指令。";
      // 子宪章随开场白一起进 pane (此刻还没有附着, 不走 charterPending): 分叉继承了
      // 父亲转录里父亲的 preamble, 子宪章必须声明取代那份继承来的身份。codex 例外 ——
      // 它的宪章仍在 developer_instructions 里。
      const pre = parentCli !== "codex" && args.systemPrompt?.trim() ? charterPreamble(args.systemPrompt) : "";
      rememberInject(hello);
      const boot = await inject({
        text: pre + hello, images: [], cfg, log: lg,
        sessionId: parentCli === "codex" ? r.sessionId! : parent.sessionId, jsonlPath: parentCli === "codex" ? r.jsonlPath! : parent.jsonlPath,
        tmuxTarget: r.tmuxPane, freshSpawn: true, guard: args.guard,
      });
      if (!boot.ok) {
        await runTmux(["kill-pane", "-t", r.tmuxPane ?? ""]);
        return { ok: false, reason: `克隆开场白注入失败: ${boot.reason ?? "unknown"}`, inherited: false };
      }
      const forked = parentCli === "codex" ? { sessionId: r.sessionId!, jsonlPath: r.jsonlPath! } : await awaitFork(projectDir, baseline, sidsClaimedByOthers(args.target), parent.jsonlPath, {
        homeDir: backendForPath(parent.jsonlPath).homeDir, pane: r.tmuxPane ?? "", parentSid: parent.sessionId,
      });
      // 等不到分叉就必须收手: 此刻唯一已知的 sid 是父亲的, 认下去两个 target 会指向
      // 同一个会话 (attach 也会正当地拒绝)。留一个孤儿 pane 比留一条错绑更好收拾 ——
      // 所以连 pane 一起杀掉, 调用方拿到的是一个干净的失败。
      if (!forked) {
        await runTmux(["kill-pane", "-t", r.tmuxPane ?? ""]);
        return { ok: false, reason: "克隆没能在超时内分叉出自己的会话 (CLI 可能不支持 --fork-session)", inherited: false };
      }
      fork = forked;
      if (args.guard && !args.guard("submit")) {
        inFlightSids.delete(fork.sessionId);
        // The bootstrap may already have executed; withhold binding, report the
        // unconfirmed birth to its caller instead of claiming cancellation success.
        return { ok: false, reason: "fork executed after permission withdrawal; reconcile pane manually", inherited: false };
      }
      att = attach({
        sessionId: fork.sessionId,
        jsonlPath: fork.jsonlPath,
        target: args.target,
        tmuxPane: r.tmuxPane,
        tmuxSession: r.tmuxSession,
        cwd: r.cwd,
        pendingCwd: "",
        model: r.model ?? model,
        effort: r.effort ?? "",
      });
      // 绑上 (或没绑上) 之后预留就没用了: 绑上的 sid 由 sidsClaimedByOthers 挡住别人。
      inFlightSids.delete(fork.sessionId);
    } finally {
      spawningPanes.delete(pane);
    }
    if (!att.ok) return { ok: false, reason: att.reason, inherited: false };
    const spawned = byTarget.get(args.target);
    if (spawned) {
      // muteUntilInject 是给"全新 pane 的 greeting 噪音"准备的; 克隆的开场白是正经
      // 内容 (rolepage 上它的第一轮), 所以这里不静音 —— 进不进群由下面的频道印章定。
      spawned.justSpawned = true;
      // 开场白早在 attach 之前就落进分叉文件了 (tail 从 EOF 起, 读不到那一行): 第一轮懒建时
      // 才认得出它是谁派的活。印章赶在 tail 第一次 drain 之前盖上。
      if (args.bootstrapFrom) {
        spawned.pendingFrom = { from: args.bootstrapFrom.from, at: Date.now() };
        spawned.pendingBriefQuery = args.bootstrapFrom.query;
      }
      // 开场白不是谁在群里问的: 带活的是私聊派活, 不带的是守护进程让它自报家门 —— 都只进 rolepage。
      spawned.pendingChannel = { channel: "", at: Date.now() };
    }
    noticeExternalImports(spawned, args.target, r.blocked);
    lg.info({ parent: args.parent, sessionId: fork.sessionId }, "clone: forked");
    afterSpawn();
    return { ok: true, sessionId: fork.sessionId, cwd: r.cwd, inherited: true, model: r.model, modelWarning: r.modelWarning, effort: r.effort };
  };
  /** 分叉到 attach 之间同样是出生窗口 (store 里还没有这个 target 的绑定)。 */
  const cloneSession: typeof cloneSessionOnce = async (args) => {
    beginBirth(args.target);
    try { return await cloneSessionOnce(args); } finally { endBirth(args.target); }
  };

  const { sessionInfo, getCwd, knownCwd, setPendingCwd, downPane, allTargets, chatTargets, resolvePeerTag, chatRoster, paneOf, jsonlOf, paneSnapshot, putDownPane, inputSessionInfo, isBusy, idleVerdict, hanging, parkedNow, inFlightNow, idleNow, paneAliveFor, untilIdle, lastText, replySince, replyToPeerSince, paneLiveOf, paneState, isOpenBubbleQuote, peers, foreignPeers, worldPeers, peekTurns } = createStatus(table, { ...deps, detach, tmuxPaneAlive, paneUsable, expandedDefaultCwd, chatCwdFallback });

  const { onHookReviewAction, shutdown: shutdownNativePrompts } = createNativePrompts(table, {
    ...deps, approvalFlows: { hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow },
    transportOf, cards, roomOfPrincipal, sendMd, withLinkedTag, sendStandalone, cliOf, tmuxPaneAlive,
  });

  const { verifyClearContext, verifyClearInput, nativeClearSupport, processIdentity, clearContext } = createClear(table, {
    ...deps, attach, tmuxPaneAlive, sidsClaimedByOthers, migrateAttachment, chatCwdFallback, newSession, isBusy, idleNow,
  });
  return {
    attach,
    processIdentity,
    clearContext,
    nativeClearSupport,
    verifyClearContext,
    chatTargets,
    peers,
    foreignPeers,
    worldPeers,
    resolvePeerTag,
    chatRoster,
    peekTurns,
    isBusy,
    idleNow,
    paneAliveFor,
    parkedNow,
    inFlight: inFlightNow,
    idleVerdict,
    untilIdle,
    setModel: async (target, wanted, scope) => {
      const a = byTarget.get(target);
      if (!a?.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "它没有活着的 pane —— 模型是在 pane 里切的, 先叫醒它" };
      if (backendForPath(a.jsonlPath).name === "codex") return { ok: false, reason: "Codex 运行中的模型请在终端 /model 切换；新开会话可指定 model" };
      const r = await selectModel(a.tmuxPane, wanted, log.child({ sub: "set-model", target }), scope);
      if (r.ok && r.applied) {
        a.model = r.applied;
        const rec = deps.store.get(target);
        if (rec) deps.store.set(target, { ...rec, model: r.applied });
      }
      return r;
    },
    setEffort: async (target, effort) => {
      const a = byTarget.get(target);
      if (!a?.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "它没有活着的 pane —— 档位是在 pane 里切的, 先叫醒它" };
      if (backendForPath(a.jsonlPath).name === "codex") return { ok: false, reason: "Codex 运行中的推理强度请在终端 /model 切换；新开会话可指定 effort" };
      const r = await selectEffort(a.tmuxPane, effort, log.child({ sub: "set-effort", target }));
      if (r.ok && r.applied) {
        a.effort = r.applied;
        const rec = deps.store.get(target);
        if (rec) deps.store.set(target, { ...rec, effort: r.applied });
      }
      return r;
    },
    transcripts: () =>
      allTargets().flatMap((target) => {
        const jsonlPath = jsonlOf(target);
        if (!jsonlPath) return [];
        let mtime = 0;
        try { mtime = statSync(jsonlPath).mtimeMs; } catch { /* not written yet */ }
        return [{ target, jsonlPath, mtime }];
      }),
    lastText,
    lastReply: replySince,
    replyToPeer: replyToPeerSince,
    paneLive: paneLiveOf,
    paneState,
    restored,
    isOpenBubbleQuote,
    status: () => {
      const list = Array.from(bySessionId.values()).map((a) => ({
        sessionId: a.sessionId,
        jsonlPath: a.jsonlPath,
        target: a.target,
      }));
      return { attached: list.length > 0, mirrors: list };
    },
    resolveToolDetail,
    onCardAction,
    hasMirrorTarget: (principal) => {
      if (byTarget.has(principal)) return true;
      // 出生中 (newSession / clone 还没 attach): 已经有一个在路上了, 问的人别再起第二个 ——
      // 投递经 boundOrRestored 等它落定。
      if (birthing(principal)) return true;
      // Lazy: a persisted binding counts as "attached" if its transcript is
      // still on disk. The actual re-attach happens on dispatch (async).
      const rec = deps.store.get(principal);
      if (!rec) return false;
      if (existsSync(expandHome(rec.jsonlPath))) return true;
      // 还没写 transcript (刚起、没收到第一句话) 但 pane 还活着: 那块 pane 拥有 rec.sessionId,
      // 下一条消息由 restore 认回 ("live pane, transcript not written yet")。只看 transcript
      // 会判无 → 门再起一个 pane, 旧会话被换掉 (2026-11-28 现场)。同步问不了 tmux, 用绑定时
      // 补存的 shell pid / CLI pid 探活; pid 复用的误判由 restore 的窗口名+pid 核对兜住。
      if (!(rec.tmuxPane ?? "").trim()) return false;
      return [Number(rec.tmuxPid), Number(rec.cliPid)].some((pid) => Number.isInteger(pid) && pid > 1 && pidAlive(pid));
    },
    targetForSession: (sessionId) => {
      // Live attach is the fast path. Fall back to scanning persisted store:
      // an MCP tool (e.g. `set_workspace`) called from a claude that isn't mirror-attached
      // would otherwise miss here and silently retarget to defaultChat — that
      // bug stranded pendingCwd on the wrong principal. Store keeps each
      // target's sessionId in sync via migrate/attach/setPendingCwd writes.
      const live = bySessionId.get(sessionId)?.target;
      if (live) return live;
      const all = deps.store.all();
      for (const [target, rec] of Object.entries(all)) {
        if (rec.sessionId === sessionId) return target;
      }
      return undefined;
    },
    targetForPane: (tmuxPane) => {
      const pane = (tmuxPane ?? "").trim();
      if (!pane) return undefined;
      for (const a of bySessionId.values()) {
        if (a.tmuxPane === pane) return a.target;
      }
      for (const [target, rec] of Object.entries(deps.store.all())) {
        if ((rec.tmuxPane ?? "") === pane) return target;
      }
      return undefined;
    },
    terminateLiveStream: (sessionId) => {
      const a = bySessionId.get(sessionId);
      if (!a) return;
      if (a.liveStream && !a.liveStream.closed) {
        log.info({ sessionId, turnId: a.liveStream.turnId }, "approval click — terminating liveStream");
        void finalizeStream(a, a.liveStream);
      }
      // Promote AWAITING_APPR → STREAMING on any approval click (allow / deny /
      // allow_window — claude resumes after each, producing tool_result + text
      // that need a stream destination). If frame is stale (>~6min from inbound),
      // the first flushStream will reject, mark s.dead=true, and subsequent items
      // route to standalone via the existing :1206 fall-through. Self-healing.
      if (a.outbound?.kind === "awaiting_appr") {
        if (discardUnownedOutbound(a, a.outbound)) return;
        const { frame, streamId, eventId } = a.outbound;
        a.outbound = undefined;
        const s = openStream(a, frame, streamId, eventId);
        a.liveStream = s;
        log.info({ sessionId, turnId: s.turnId }, "outbound: AWAITING_APPR → STREAMING (approved)");
      }
    },
    // 解决"卡片先于思考过程到达 WeCom"的赛跑: hook 触发的 /approve 直接走
    // client.sendMessage 发卡, 而 mirror 这条管道里同一 turn 的 text/tool_use 还
    // 可能卡在三处 — DEFERRED 的 buf、standaloneBuf 的 3s 防抖、liveStream 的
    // 250ms flush。逐一强制 drain, 再 await standalonePending FIFO, 让发卡前 mirror
    // 已经把"为什么发这张卡"推完。
    flushBeforeCard: async (sessionId, expect) => {
      const a = bySessionId.get(sessionId);
      if (!a) return;
      // 1) fs.watch 通常即时, 但本调用是发卡前最后一道屏障 — 主动拽一次 tail,
      //    把刚落盘的 assistant 行(可能含 text + tool_use)立刻喂给 onItem。
      //    若 caller 给了 expect, 进一步轮询 drain 直到对应 tool_use 落盘 —
      //    Claude Code 的 jsonl 写入相对 hook fire 有 tens-to-hundreds ms 的
      //    异步抖动, 单次 drain 经常抓空, 最终用户先看到卡再看到为什么。
      const expectSig = expect ? toolUseSig(expect.toolName, expect.toolInput) : "";
      if (expectSig) {
        const deadline = Date.now() + cfg.wrc.mirror.flushBeforeCardWaitMs;
        let polls = 0;
        while (Date.now() < deadline) {
          try { a.tail.drain(); } catch (e) { log.warn({ sessionId, err: (e as Error).message }, "flushBeforeCard tail drain failed"); }
          if (a.recentToolSigs.has(expectSig)) break;
          polls++;
          await sleep(50);
        }
        if (!a.recentToolSigs.has(expectSig)) {
          log.warn({ sessionId, polls, toolName: expect?.toolName }, "flushBeforeCard wait timed out — sending card without sig confirm");
        } else if (polls > 0) {
          log.info({ sessionId, polls, toolName: expect?.toolName }, "flushBeforeCard waited for tool_use to materialize");
        }
      } else {
        try { a.tail.drain(); } catch (e) { log.warn({ sessionId, err: (e as Error).message }, "flushBeforeCard tail drain failed"); }
      }
      // 1.5) 门控 tool_use 始终没在 jsonl 落盘 → CC 把整条 tool-terminated turn 攒着
      //     等工具 resolve 才 flush(而工具正卡在这张卡上), 前言此刻既不在 jsonl 也
      //     不在 hook 的 transcript_tail 里, 只剩活着的 pane 有。抠出来先推, 稍后
      //     jsonl 落盘 tail 出来的同一条由 isOwnAssistantSend 抑制。
      const sigConfirmed = expectSig !== "" && a.recentToolSigs.has(expectSig);
      if (expect && !sigConfirmed) {
        await sendPanePreamble(a);
      }
      // 2) DEFERRED 状态如果还在 buffering(needsApproval 因任何原因没触发就走到这),
      //    这里手动提升 → 立刻把 buf 当 standalone 推出, 进入 AWAITING_APPR。
      if (a.outbound?.kind === "deferred" && a.outbound.buf.length > 0) {
        promoteToStandalone(a);
      }
      // 3) standalone 防抖里 (3s 默认) 还压着的合并文案 — 强制立刻发。
      if (a.standaloneBuf) {
        clearTimeout(a.standaloneBuf.timer);
        flushStandalone(a);
      }
      // 4) liveStream 半成品: 当前 acc 里有内容但还没 flush 出去 — 同步刷一刀,
      //    保留 stream 不 finalize (后续 tool_result 还要继续 append 同一气泡)。
      const ls = a.liveStream;
      if (ls && !ls.closed && !ls.dead && ls.acc && ls.acc !== ls.lastSent) {
        if (ls.flushTimer) {
          clearTimeout(ls.flushTimer);
          ls.flushTimer = undefined;
        }
        await flushStream(ls);
      }
      // 5) 上面的 sendStandalone 都串在 standalonePending FIFO 上, 等它把 WeCom
      //    投递落地, 才算前奏到位 — 这步是关键, 确保返回时卡片可以安心发。
      try {
        await a.standalonePending;
      } catch {
        // 队列内单条失败已在 sendStandalone 里 warn 过, 这里吞掉, 不阻塞发卡。
      }
    },
    injectText: async (target, text, opts) => {
      // Lazy restore, same as dispatch: a peer session that hasn't been talked
      // to in this process lifetime (or any session after a reload) has an empty
      // in-memory slot but a perfectly good persisted binding. Without this, an
      // agent driving a cold sibling gets "not attached" for a live pane.
      const permission = (): boolean => !opts?.guard || opts.guard();
      const denied = { ok: false as const, retryable: true, reason: "inject permission withdrawn before respawn/binding" };
      if (!text.trim()) return { ok: false, retryable: true, reason: "empty text" };
      if (!permission()) return denied;
      const a = await boundOrRestored(target, permission);
      if (!permission()) return denied;
      // A missing binding cannot recover on retry; let receipts escalate. 出生窗口例外 (unattachedVerdict)。
      if (!a) return unattachedVerdict(!!deps.store.get(target), birthing(target));
      if (opts?.handoff && !(await verifyClearContext(target, opts.handoff))) return { ok: false, retryable: false, reason: "original cleared CLI process/session changed; handoff carry withheld" };
      const sid = a.sessionId;
      const generation = a.injectGen ?? 0;
      const permitted = (): boolean => permission() && byTarget.get(target) === a && a.sessionId === sid && (a.injectGen ?? 0) === generation;
      if (!a.tmuxPane) {
        const recovered = await codexPaneForTranscript(a.jsonlPath);
        if (!permitted()) return denied;
        if (!a.tmuxPane) a.tmuxPane = recovered;
      }
      const probedPane = a.tmuxPane;
      const probe = a.tmuxPane ? await probePane(a.tmuxPane, a.jsonlPath) : ({ state: "gone" } as const);
      if (!permitted() || a.tmuxPane !== probedPane) return denied;
      // tmux 没给出定论 (server 卡住时 display-message 会超时): 既不能贴 (不知道往哪贴),
      // 也不能重生 —— pane 很可能好端端的。按「稍后重发」交回去: 超时是分钟级的偶发, 重发
      // 几乎总能落地, 而重生的代价是这个会话被整个换掉。
      if (probe.state === "unknown") {
        log.warn({ target, sessionId: sid, pane: a.tmuxPane }, "injectText: pane 探活无定论 (tmux 无响应), 不重生");
        return { ok: false, retryable: true, reason: "tmux 探活无定论 (server 可能卡住), 未重生 pane, 稍后重发即可" };
      }
      // 同 dispatch: 只有刚生 / 刚重生的 pane 才要冷启动的宽限 —— 对一个热着、正忙的 pane 贴 `now`
      // 也按冷启动等 idle 至多 15s, 「不等不打断」就成了「晚 15–20s 才进」(handoff-owe 的竞态即此)。
      let fresh = a.justSpawned === true;
      if (probe.state !== "session") {
        if (opts?.noRespawn) return { ok: false, retryable: false, reason: "original CLI is unavailable; handoff never respawns" };
        const respawnCli = backendForPath(a.jsonlPath).name;
        // Checked before the warn: callers like the room pump retry every 30s,
        // and a "respawning" line per round for a pane that will never be born
        // reads as churn that isn't happening.
        const missing = resumeTranscriptMissing(a.jsonlPath, respawnCli);
        if (missing) return { ok: false, retryable: false, reason: `respawn skipped: ${missing}` };
        const refusal = respawnRefusal(a);
        if (refusal) return { ok: false, retryable: true, reason: `respawn 已熔断: ${refusal}` };
        log.warn({ target, sessionId: sid, oldPane: a.tmuxPane, why: probe.state }, "injectText: pane not alive, respawning");
        // Same resume-fork hazard as dispatch: snapshot before spawn, re-bind
        // onto the forked jsonl once it appears (EOF offset — fork is seeded).
        const resumeBaseline = listJsonls(dirname(a.jsonlPath));
        const charter = charterFor(target, { cwd: a.runningCwd, cli: respawnCli });
        const r = await spawnTmuxClaude({ cfg, log: log.child({ sub: "respawn-init", sessionId: sid }), resumeSessionId: sid, windowName: displayName(target) || target, cwdOverride: a.runningCwd, cli: respawnCli, ...respawnSpec(a), systemPrompt: charter });
        if (!r.ok || !r.tmuxPane) return { ok: false, retryable: r.retryable !== false, reason: `respawn failed: ${r.reason ?? "unknown"}` };
        if (!permitted() || a.tmuxPane !== probedPane) {
          // This pane was born for an unsubmitted injection. Never kill the old
          // executor or bind the withdrawn birth. A failed cleanup is explicitly
          // uncertain and must be reconciled; it is not proof execution stopped.
          const cleanup = await runTmux(["kill-pane", "-t", r.tmuxPane]).catch(() => undefined);
          return { ...denied, ...(cleanup?.ok ? {} : { uncertain: true, retryable: false }), reason: cleanup?.ok
            ? "respawn permission withdrawn; new pane removed before injection, binding withheld"
            : `respawn permission withdrawn; binding withheld, reconcile new pane ${r.tmuxPane}` };
        }
        const deadPane = probe.state === "shell" ? probedPane : "";
        a.tmuxPane = r.tmuxPane;
        a.tmuxSession = r.tmuxSession ?? a.tmuxSession;
        noticeExternalImports(a, target, r.blocked);
        if (r.cwd) a.runningCwd = r.cwd;
        void retireShellPane(deadPane);
        // What the pane really landed on: a recorded string the CLI refused was
        // relaunched past, and must not cost the same extra launch next time.
        if (r.model !== undefined) a.model = r.model;
        deps.store.set(target, { sessionId: sid, jsonlPath: a.jsonlPath, tmuxSession: a.tmuxSession, tmuxPane: a.tmuxPane, cwd: a.runningCwd || undefined, model: a.model || undefined, effort: a.effort || undefined, pendingCwd: a.pendingCwd || undefined });
        refreshPaneIdentity(target, a.tmuxPane, a.jsonlPath);
        startMigrationWatcher(a, resumeBaseline, forkOf(a.jsonlPath));
        // 重生出的 pane 里是同一份会话, 但宪章要重挂: --resume 读的是 CLI 自己的
        // 系统提示, 我们的宪章只跟着消息走。下面的注入 (本函数尾部) 会带上它。
        // 同一个会话 --resume 回来, 上下文里已有宪章 (最近一次切断之后) 就不再挂;
        // 欠着 / 读不到转录 / 被压缩压掉了才挂。
        setCharterPending(a, respawnCli === "codex" ? undefined : charterOwedOnResume(a, charter));
        fresh = true;
      }
      if (!permitted()) return denied;
      // Busy/queued retries must not consume notices or stamp a future turn.
      // Render only after the pane lane grants delivery, then stamp exactly at
      // the first permitted input.
      const envelope = envelopeFor(text, opts?.envelope, opts?.eventId);
      // 首条注入带上宪章 preamble (newSession/重生/清空后挂上的那份)。印章与回显
      // 去重都记纯正文 —— cleanUserText 两侧都会剥掉 preamble, 认出的仍是同一句。
      const pre = charterPrefixOf(a, text);
      let full = pre + text + renderTail(envelope);
      const beforeInput = (): void => {
        a.pendingFromCli = false;
        a.turnFromChat = true;
        touch(target);
        rememberInject(full);
        pushSeal(a, { eventId: parseEnvelope(full)?.eventId, keys: sealKeys(full), at: Date.now(), query: text, from: opts?.from, speaker: opts?.speaker, channel: opts?.channel, fresh: idleVerdict(target) === true });
        a.muteUntilInject = false;
        a.justSpawned = false;
      };
      // 同 dispatch 的 /clear 与静默分叉跟随: self-handoff / 同伴 / 定时任务也走这里注入,
      // 漏了它 tail 就钉在旧 jsonl 上, 直到下一条人话经 dispatch 才把它拽回来。
      const clearing = isClearCommand(text);
      const preClearBaseline = clearing ? listJsonls(dirname(a.jsonlPath)) : undefined;
      const injectPane = a.tmuxPane;
      let pinRejected = false;
      const r = await inject({
        text: full, images: [], cfg, guard: (phase, identity) => permitted() && a.tmuxPane === injectPane && (!opts?.guard || opts.guard(phase, identity)), log: log.child({ principal: target, sessionId: sid, sub: "init-demo" }),
        sessionId: sid, eventId: opts?.eventId, jsonlPath: a.jsonlPath, tmuxTarget: a.tmuxPane, freshSpawn: fresh,
        physicalGuard: opts?.handoff ? async (phase) => { const ok = permission() && await verifyClearInput(target, opts.handoff!, phase, permission) && permission(); if (!ok) pinRejected = true; return ok; } : undefined,
        requireIdle: opts?.requireIdle ? () => idleNow(target) : undefined,
        // 交给尾巴的是 pre + text: 领主公告据此跳过宪章 preamble 里已带的行 (斜杠判定不变, 见 noticeSuffixFor)。
        prepareText: () => (full = pre + text + renderTail(envelope, noticeSuffixFor(target, pre + text, opts?.tail?.via, opts?.tail?.lead))),
        beforeInput,
      });
      if (pinRejected) return { ...r, ok: false, retryable: false, reason: "handoff process/session or continuation authority changed at physical input; carry withheld" };
      // 带进去的宪章随这一条落定; 失败可重试 (r.ok=false) 的不清 —— 重投的下一条接着带。
      if (r.ok) setCharterPending(a, undefined);
      // 要确认才推进的提示 (领主公告游标) 按真正贴进去的整段推进; 失败的这一次下次照挂。
      if (r.ok) noticeCommitFor(target, full);
      if (r.ok && a.tmuxPane && permitted()) {
        if (preClearBaseline) {
          a.clearRebind = { baseline: preClearBaseline };
          startMigrationWatcher(a, preClearBaseline, jsonlIsPostClearChild, 0, true);
        } else armSilentForkRebind(a, full);
      }
      return r;
    },
    interruptPane: async (target, opts) => {
      if (opts?.guard && !opts.guard()) return { ok: false, reason: "interrupt authority changed" };
      const a = byTarget.get(target);
      if (!a) return { ok: false, reason: "no mirror attached for target" };
      const interruptedEvent = a.activeEventId;
      const interruptedPane = a.tmuxPane;
      // `/stop` (teardown: true) must work when tmux itself is the problem, so
      // the order is: local state first, pane second. The old implementation
      // probed the pane FIRST and returned early on failure — meaning a wedged
      // tmux server left the user with a "…" bubble that /stop could not close
      // and an inject queue no message could get past. Callers that only want
      // an Esc (the `.claude/**` guard's cancel) pass no opts and keep the old
      // pane-only behavior, bubbles untouched.
      let torndown = 0;
      if (opts?.teardown) {
        a.injectGen = (a.injectGen ?? 0) + 1; // disarm a zombie inject's paste
        abortInjectQueue(a.sessionId);        // unblock the next message
        torndown = teardownOutbound(a);       // close every hanging bubble/stream
      } else if (!a.tmuxPane) {
        return { ok: false, reason: "no live tmux pane (spawn-mode attachment)" };
      }
      // Best-effort Esc. Every failure mode here is reported, never fatal: the
      // teardown above already gave the user their chat back.
      let escOk = false;
      let escReason = "";
      if (!a.tmuxPane) {
        escReason = "spawn-mode attachment (no live tmux pane)";
      } else if (!(await tmuxPaneAlive(a.tmuxPane))) {
        escReason = "tmux pane no longer alive";
      } else {
        if (byTarget.get(target) !== a || a.tmuxPane !== interruptedPane || a.activeEventId !== interruptedEvent || (opts?.guard && !opts.guard()))
          return { ok: false, reason: "turn changed during interrupt probe; Escape withheld" };
        const r = await withPaneInput(interruptedPane, async (live) => {
          if (!live() || a.activeEventId !== interruptedEvent || a.tmuxPane !== interruptedPane || (opts?.guard && !opts.guard()))
            return { ok: false, stderr: "turn changed before Escape", stdout: "", code: 1 };
          return runTmux(["send-keys", "-t", interruptedPane, "Escape"]);
        });
        escOk = r.ok;
        if (!r.ok) escReason = `send-keys Escape failed: ${(r.stderr || r.stdout).slice(-200) || r.code}`;
      }
      // Any in-flight ping's quiet window + detail turn are left to close on their
      // own turn_end (or the 60s fail-safe), so the interrupted pong stays out of chat.
      log.info({ target, sessionId: a.sessionId, pane: a.tmuxPane, torndown, escOk, escReason, gen: a.injectGen }, "mirror /stop — teardown + Esc");
      // Esc failure is not an overall failure when we tore down: the user asked
      // for quiet and got it. Without teardown there's nothing else to report,
      // so keep the old strict contract.
      if (!opts?.teardown && !escOk) return { ok: false, reason: escReason };
      return { ok: true, torndown, escOk, escReason: escReason || undefined };
    },
    killPane: async (target) => {
      const r = await downPane(target, true);
      return r;
    },
    sleepPane: (target) => downPane(target, false),
    lastActivity: (target) => transcriptActiveAt(target),
    lastRecordAt: (target) => {
      const jsonl = jsonlOf(target);
      if (!jsonl) return 0;
      try { return lastRecordMs(jsonl); } catch { return 0; }
    },
    ...createReaper(table, { ...deps, seenAt, transcriptActiveAt, spawningPanes, detach, paneSnapshot, putDownPane, allTargets, paneOf }),
    usageOnPane: async (target) => {
      const a = byTarget.get(target);
      const pane = a?.tmuxPane;
      if (!a || !pane) return { ok: false, reason: "当前聊天没有绑定会话" };
      if (backendForPath(a.jsonlPath).name !== "claude") return { ok: false, reason: "当前会话不是 claude 后端" };
      if (!(await tmuxPaneAlive(pane))) return { ok: false, reason: "当前会话的 pane 已不在" };
      const busy = { ok: false as const, reason: "当前会话正忙" };
      if (!(await idleNow(target))) return busy;
      try {
        return await withPaneInput(pane, async (live) => {
          // 排队等锁期间别人可能已占了输入框: 锁内复核闲 + 输入框是空的 (别吞掉人没发出的草稿)。
          if (!live() || !(await idleNow(target))) return busy;
          const { box } = await readPaneInput(pane);
          if (!box.known || box.body) return { ok: false as const, reason: "当前会话输入框里有未提交的内容" };
          try {
            return { ok: true as const, report: await readUsagePanel(pane) };
          } finally {
            // 面板没出来时 "/usage" 可能还躺在输入框里, 会糊进这个会话的下一条注入。
            if ((await readPaneInput(pane)).box.body) await runTmux(["send-keys", "-t", pane, "C-u"]);
          }
        }, { guard: () => byTarget.get(target) === a && a.tmuxPane === pane, timeoutMs: 60_000 });
      } catch (e) {
        return { ok: false, reason: `当前会话里没读到面板 (${(e as Error).message})` };
      }
    },
    submitPane: async (target) => {
      const a = byTarget.get(target);
      if (!a) return { ok: false, reason: "no mirror attached for target" };
      if (!a.tmuxPane) return { ok: false, reason: "no live tmux pane (spawn-mode attachment)" };
      const alive = await tmuxPaneAlive(a.tmuxPane);
      if (!alive) return { ok: false, reason: "tmux pane no longer alive" };
      const r = await runTmux(["send-keys", "-t", a.tmuxPane, "Enter"]);
      if (r.code !== 0) return { ok: false, reason: `send-keys Enter failed: ${r.stdout.slice(-200) || r.code}` };
      log.info({ target, sessionId: a.sessionId, pane: a.tmuxPane }, "mirror /n — Enter sent to pane");
      return { ok: true };
    },
    retitlePane: async (target) => {
      const pane = paneOf(target);
      if (!pane) return { ok: false, reason: "no tmux pane bound for target" };
      const r = await renameWindow(pane, displayName(target) || target);
      return r.code === 0 ? { ok: true } : { ok: false, reason: `rename-window failed: ${r.stderr.trim() || r.code}` };
    },
    revealPane: async (target) => {
      // paneOf (not byTarget.get) so a cold binding surviving only in the
      // persisted store can still be revealed after a daemon reload.
      const pane = paneOf(target);
      if (!pane) {
        log.warn({ target, attached: byTarget.has(target), stored: !!deps.store.get(target) }, "mirror /reveal — no pane bound for target");
        return { ok: false, reason: "no tmux pane bound for target" };
      }
      if (!(await tmuxPaneAlive(pane))) return { ok: false, reason: "tmux pane no longer alive — the session needs /new or a respawn" };
      // Only clients already attached to the pane's OWN session are candidates:
      // switching a client that sits on an unrelated session would yank the
      // user's other terminal window into corps. Most-recently-active wins —
      // switch-client with no -c is ambiguous under multiple clients.
      const s = await runTmux(["display-message", "-p", "-t", pane, "#{session_name}"]);
      const sess = s.stdout.trim() || tmuxSessionOf(cfg);
      const clients = await runTmux(["list-clients", "-t", sess, "-F", "#{client_activity} #{client_name}"]);
      const best = clients.stdout.split("\n").filter(Boolean)
        .map((l) => { const i = l.indexOf(" "); return { act: Number(l.slice(0, i)), name: l.slice(i + 1) }; })
        .sort((x, y) => y.act - x.act)[0]?.name;
      if (!best) {
        // Nothing to switch; tell the user how to get a client onto the session.
        return { ok: false, reason: `没有 attach 到 \`${sess}\` 的 tmux 客户端。先在终端执行: \`tmux attach -t ${sess}\`` };
      }
      // A pane target pulls session + window selection along with it.
      const r = await runTmux(["switch-client", "-c", best, "-t", pane]);
      if (r.code !== 0) return { ok: false, reason: `switch-client failed: ${r.stdout.slice(-200) || r.code}` };
      log.info({ target, pane, client: best }, "mirror /reveal — tmux client switched");
      return { ok: true };
    },
    hasLivePane: (sessionId) => Boolean(bySessionId.get(sessionId)?.tmuxPane),
    answerNativeModal: async (sessionId, opts) => {
      const a = bySessionId.get(sessionId);
      if (a && cliOf(a) === "codex") return { status: "no_modal", reason: "Codex native approval is independent" };
      if (!a?.tmuxPane) return { status: "no_pane", reason: "no live tmux pane for session" };
      if (!(await tmuxPaneAlive(a.tmuxPane))) return { status: "no_pane", reason: "tmux pane no longer alive" };
      const pane = a.tmuxPane;
      const lg = log.child({ sessionId, pane, sub: "native-modal" });

      // CC 在 hook 返回**之后**才渲染这个框, 所以进来时它通常还没出现 —— 轮询等它。
      const POLL_MS = 200;
      const deadline = Date.now() + Math.max(0, opts.waitMs);
      let v = await detectModalPicker(pane);
      while (!v.modal && Date.now() < deadline) {
        await sleep(POLL_MS);
        v = await detectModalPicker(pane);
      }
      // 没等到: 这次 CC 没弹框(会话内已授权过 / 命中盲点判断失误)。无事可做。
      if (!v.modal) return { status: "no_modal" };
      if (pickerPolicy(cfg, cliOf(a), parseConfirmContext(v.screen), false).decision === "leave") {
        return { status: "no_modal", reason: "independent native approval left on CLI" };
      }

      const pick = pickModalAnswer(parseModalOptions(v.screen), v.title);
      if (!pick) {
        lg.warn({ title: v.title }, "native modal: no trustworthy one-shot option, not pressing");
        return { status: "unparsable", title: v.title, screen: v.screen };
      }

      // 数字键在 CC 的 picker 里即选即确认; 补 Enter 与"标题没变才按"的守卫在
      // pressModalIndex 里 —— 按不掉交给兜底路径, 免得替用户确认了他没看过的东西。
      const after = await pressModalIndex(pane, v, pick.index);
      if (after.modal) {
        lg.warn({ title: after.title, pressed: pick.index }, "native modal: still on pane after answer");
        return { status: "still_modal", title: after.title, index: pick.index, label: pick.label };
      }
      lg.info({ title: v.title, pressed: `${pick.index}. ${pick.label}` }, "native modal answered");
      return { status: "answered", title: v.title, index: pick.index, label: pick.label };
    },
    getCwd,
    knownCwd,
    setPendingCwd,
    newSession,
    cloneSession,
    sessionInfo,
    hasAttach: (target) => byTarget.has(target),
    inputSessionInfo,
    setCharterProvider,
    armCharter,
    onSpawn,
    onContextCut,
    shutdown: () => {
      shutdownNativePrompts();
      clearInterval(paneDriftTimer);
      for (const a of bySessionId.values()) {
        if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
        a.outbound = undefined;
        if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
        a.tail.stop();
      }
      bySessionId.clear();
      byTarget.clear();
    },
    currentAsker: (target) => {
      const a = byTarget.get(target);
      if (a?.convFrom) return a.convFrom.asker;
      return a?.speaker ? { who: a.speaker, chat: a.channel ?? baseOfKey(target) } : undefined;
    },
    currentChannel: (target) => {
      const a = byTarget.get(target);
      return a?.channel ?? baseOfKey(target);
    },
    dispatch: async ({ principal, text, images, frame, streamId, handle, channel, speaker, eventId, guard, onSubmitted }) => {
      // 这句人话说在哪个 room、用哪个入站句柄开占位 / 回话 (句柄缺省由帧现推)。
      const inRoom = roomOfPrincipal(channel ?? principal);
      const inbound = handle;
      // Route by inbound principal — the WeCom chat the user just messaged us
      // from is the same string we registered as `target` on attach. After a
      // daemon reload the in-memory map is empty; restore from the persisted
      // store before giving up so the conversation continues in the prior
      // claude session instead of getting "not attached".
      const a = await boundOrRestored(principal);
      if (!a) {
        await replyOnInbound(inbound, inRoom, withTagHeader(principal, "[corps] 本聊天还没有会话 — 发 `/new` 开一个"));
        return;
      }
      // 人说的普通消息不再问「你现在忙不忙」: 忙就贴进去, 顺序交给 CLI 自己的输入队列 ——
      // 贴进运行中的一轮会由 startBriefTurn 记成 queued 轮, 等它在 transcript 里露面再 bindLine,
      // 终句照样归到这条 event。只有 slash 命令仍旧等它闲: /clear、/model 这些要改会话状态,
      // 落在运行中的一轮上会跟 armMigration / 原生 picker 抢 pane。(modal 那一层守卫在
      // injectViaTmux 里照旧管着: 停在确认框上时既不贴也不吞。)
      const slashCmd = /^\/[a-z]/i.test(text.trim());
      if (eventId && slashCmd && a.tmuxPane && await tmuxPaneAlive(a.tmuxPane) && !(await idleNow(principal))) {
        onSubmitted?.({ ok: false, retryable: true, reason: "target became busy before opening the slash command turn" });
        return;
      }
      // 频道印章要早于任何开 turn 的路径 (startBriefTurn 同步消费)。
      // brief 模式下频道随这一句的印章走 (startBriefTurn); 其余路径仍是开 turn 时消费的格子。
      if (!cfg.wrc.mirror.brief || isClearCommand(text)) a.pendingChannel = { channel: channel ?? baseOfKey(principal), speaker, at: Date.now() };
      // Finalize prior live stream (if any) so this new turn renders into its
      // own message bubble. Then open a fresh stream tied to the new frame and
      // ack immediately so WeCom doesn't time out while inject queues.
      const armMigration = isClearCommand(text);
      // `/model <arg>` opens the TUI picker preselected on the match — the
      // switch only lands after a confirm Enter. Bare `/model` is excluded:
      // auto-confirming it would just re-pick the current model.
      const isModelSwitch = /^\/model\s+\S/.test(text.trim());
      // 任意 slash 命令 (/context, /cost, /status…): 产物走 skill_output standalone,
      // 详情链接是纯噪声 —— brief 起 turn 时不推链接。
      const isSlash = slashCmd;
      // codebuddy 没有可用的剪贴板图片通道 (tmux 里 C-v 会被它自己的
      // syncTmuxToSystemClipboard 冲掉, 见 injectViaTmux 分流注释) —— 图片只能以
      // @<path> 文本进会话。既然如此, 问话 / 印章 / 回显去重 / 静默分叉跟随都按这个
      // 最终落盘形态记 (与 inject 拿到的同一个字符串); 否则落盘的 `@<path>` 行认不出
      // 是自己注入的: 被当成 CLI 手敲另开幽灵轮、触发 出处门 吞回复, 而 IM 侧
      // 预建的 turn 永远等不到问话改写, rolepage 的入消息丢了图 (rolepage 一律按 CLI
      // 最终展示的那条消息渲染)。slash / /clear 判定仍用原始 text —— 命令不带图。
      const refsFirst = backendForPath(a.jsonlPath).name === "codebuddy" && (images?.length ?? 0) > 0;
      const effText = refsFirst ? withImageRefs(text, images ?? []) : text;
      const effImages = refsFirst ? [] : images;
      // Auto-upgrade /clear → /new when the user has queued a project switch:
      // a plain /clear would only rotate sessionId in the same pane, which sits
      // in the OLD cwd. Killing+respawning is the only way to honor the switch.
      // pendingCwd is chat-scoped on the base principal; fall back to the
      // caller's own record when no base exists (tagged-only chats).
      const pending = chatCwdFallback(a.target).pending || a.pendingCwd;
      if (armMigration && pending && pending !== a.runningCwd) {
        if (a.liveStream && !a.liveStream.closed) await finalizeStream(a, a.liveStream);
        log.info({ target: a.target, runningCwd: a.runningCwd, pendingCwd: pending }, "/clear upgraded to /new (cwd switch)");
        // The wizard's global name is the tmux window name (matches /new).
        const r = await newSession(a.target, displayName(a.target) || a.target);
        if (!r.ok) {
          await replyOnInbound(inbound, inRoom, withTagHeader(a.target, `[mirror] 切换失败: ${r.reason ?? "unknown"}`));
        }
        return;
      }
      // Snapshot the project dir BEFORE inject runs. Claude rotates the session
      // synchronously while processing /clear and writes the rotated jsonl
      // immediately — capturing baseline post-inject would already include it,
      // and the watcher would never see a "new" candidate (the bug this fixes).
      const preClearBaseline = armMigration ? listJsonls(dirname(a.jsonlPath)) : undefined;
      // Registered here, not after the inject: the inject's paste verification
      // can take ~10s, and a sibling chat's watcher armed earlier must already
      // see this clear as an overlap by the time it evaluates a candidate.
      if (armMigration) noteClearInject(a);
      // 新消息 = 对话边界: 上一 turn 的出站状态在此清算。softEnd 是旧 turn 的
      // 静默期收口判决, 残留到新 turn 会在中途开火、提前收掉新气泡/新流;
      // deferred 缓冲里是已从 tail 消费但还没下发的 item, 收入旧 streamId 收口
      // (exitDeferredAsFinalStream): 正文进流关掉 loading 气泡, 只有 trailing 终句
      // 才走 standalone, 空缓冲一个字都不写 —— 不再整体另发 standalone。旧 frame
      // 就此作废; 用户之后点旧审批卡, terminateLiveStream 找不到 outbound 槽位会
      // 优雅 no-op。
      if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
      if (a.outbound) {
        if (a.outbound.kind === "deferred") {
          exitDeferredAsFinalStream(a);
        } else {
          a.outbound = undefined;
        }
      }
      // Drain any pending standalone debounce so a prior turn's tail tail
      // doesn't get sandwiched into this turn's pre-card flush (Path A) or
      // race against the new stream's first content (Path B).
      if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
      // /clear produces no assistant output; opening a stream would leave a
      // stale "…" + quoted-user bubble in WeCom. Skip the stream entirely on
      // success path; only surface a terse "clean" if inject fails.
      if (a.liveStream && !a.liveStream.closed) {
        await finalizeStream(a, a.liveStream);
      }
      // Three paths from here:
      //  • armMigration → s undefined, no defer (existing /clear behavior)
      //  • outboundDeferMs > 0 → DEFERRED slot; stream opens later via promote
      //  • outboundDeferMs === 0 → eager openStream + "…" ack (legacy behavior)
      const brief = cfg.wrc.mirror.brief && !armMigration;
      const eagerOpen = !armMigration && !brief && cfg.wrc.mirror.outboundDeferMs <= 0;
      const s = eagerOpen ? openStream(a, frame, streamId, eventId) : undefined;
      if (s) {
        a.liveStream = s;
        try {
          if (!eventOwned(s.eventId) || s.closed) return;
          await (s.pending = client.replyStream(frame, streamId, withTagHeader(a.target, "…"), false));
        } catch (e) {
          log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "stream initial ack failed");
        }
      }
      if (!brief) a.activeEventId = eventId;
      if (brief) {
        // 挂 loading 气泡并起新 turn —— 上一 turn 若还在跑, startBriefTurn 内部
        // 会立刻把它收掉 (对话边界策略), 本轮直接成为活跃 turn。
        // 后续 onItem 走 handleBriefItem, 不再走 stream / defer 路径。
        await startBriefTurn(a, inbound, inRoom, isSlash, effText, channel ?? baseOfKey(principal), speaker, eventId);
      } else if (!armMigration && !eagerOpen) {
        enterDeferred(a, frame, streamId);
      }
      const sid = a.sessionId;
      const myGen = a.injectGen ?? 0;
      await enqueue(sid, () => withInjectWatchdog(a, myGen, async () => {
        if (s && s.closed) return; // (eager path) superseded by a newer dispatch
        // Always reincarnate when no live pane: covers (a) pane closed between
        // turns, (b) daemon reload restored a binding without a live pane, AND
        // (c) a binding made from a non-tmux context (no tmuxSession ever stored) —
        // that last case used to permanently lock the chat into spawn-mode.
        // If respawn fails, fall through to spawn-mode inject for THIS turn
        // but DON'T erase tmuxSession from store — next inbound will retry,
        // making the system self-healing instead of one-failure-permanent.
        // First step of the job and the historical hang point — log BEFORE the
        // probe so a stall is attributable to it next time, not invisible.
        log.info({ target: a.target, sessionId: sid, pane: a.tmuxPane, gen: myGen }, "inject job start");
        if (!a.tmuxPane) {
          const recovered = await codexPaneForTranscript(a.jsonlPath);
          if (byTarget.get(a.target) !== a || (a.injectGen ?? 0) !== myGen || (guard && !guard())) {
            onSubmitted?.({ ok: false, retryable: true, reason: "pane recovery permission withdrawn" });
            return;
          }
          if (!a.tmuxPane) a.tmuxPane = recovered;
        }
        const probe = a.tmuxPane ? await probePane(a.tmuxPane, a.jsonlPath) : ({ state: "gone" } as const);
        let freshSpawn = a.justSpawned === true;
        a.justSpawned = false;
        // tmux 没给出定论: 不重生 (同 injectText)。turn 已经开了头 (气泡可能已挂), 所以
        // 报一个可重试的失败让调用方收口 —— 比换掉整个会话温和得多。
        if (probe.state === "unknown") {
          log.warn({ target: a.target, sessionId: sid, pane: a.tmuxPane }, "mirror: pane 探活无定论 (tmux 无响应), 不重生");
          onSubmitted?.({ ok: false, retryable: true, reason: "tmux 探活无定论 (server 可能卡住), 未重生 pane" });
          return;
        }
        if (probe.state !== "session") {
          log.warn({ target: a.target, sessionId: sid, oldPane: a.tmuxPane, oldSession: a.tmuxSession, why: probe.state }, "mirror: no live tmux pane, respawning");
          // Interactive `claude --resume <sid>` does NOT keep appending to the
          // same <sid>.jsonl — it FORKS to a fresh <newSid>.jsonl seeded with a
          // copy of the transcript. Our tail stays bound to the OLD, now-frozen
          // jsonl, so the chat would go silent after respawn. Snapshot the
          // project dir BEFORE spawn so the fork surfaces as a new file the
          // watcher can re-bind onto. Skip when /clear already owns a watcher
          // for this turn (its migration supersedes the fork).
          const resumeBaseline = !armMigration ? listJsonls(dirname(a.jsonlPath)) : undefined;
          // Respawn in the binding's runningCwd (pendingCwd doesn't apply to a
          // mid-turn reincarnation — only /new and /clear-with-pending swap cwd).
          const respawnCli = backendForPath(a.jsonlPath).name;
          const charter = charterFor(a.target, { cwd: a.runningCwd, cli: respawnCli });
          const missing = resumeTranscriptMissing(a.jsonlPath, respawnCli);
          const refusal = missing ? undefined : respawnRefusal(a);
          const r = missing || refusal
            ? { ok: false as const, retryable: !missing, reason: missing ?? `respawn 已熔断: ${refusal}`, tmuxPane: undefined, tmuxSession: undefined, cwd: undefined, model: undefined }
            : await spawnTmuxClaude({ cfg, log: log.child({ sub: "respawn", sessionId: sid }), resumeSessionId: sid, windowName: displayName(a.target) || a.target, cwdOverride: a.runningCwd, cli: respawnCli, ...respawnSpec(a), systemPrompt: charter });
          if (byTarget.get(a.target) !== a || a.sessionId !== sid || (a.injectGen ?? 0) !== myGen || (guard && !guard())) {
            // A stop or replacement during startup revokes this birth before binding.
            if (r.tmuxPane) await runTmux(["kill-pane", "-t", r.tmuxPane]);
            onSubmitted?.({ ok: false, retryable: false, reason: "respawn permission withdrawn; binding withheld" });
            return;
          }
          if (r.ok && r.tmuxPane && r.tmuxSession) {
            const deadPane = probe.state === "shell" ? a.tmuxPane : "";
            a.tmuxPane = r.tmuxPane;
            a.tmuxSession = r.tmuxSession;
            noticeExternalImports(a, a.target, r.blocked);
            void retireShellPane(deadPane);
            if (r.cwd) a.runningCwd = r.cwd;
            freshSpawn = true;
            if (r.model !== undefined) a.model = r.model; // 同 respawn-init: 记真落地的模型
            deps.store.set(a.target, {
              sessionId: sid,
              jsonlPath: a.jsonlPath,
              tmuxSession: a.tmuxSession,
              tmuxPane: a.tmuxPane,
              cwd: a.runningCwd || undefined,
              model: a.model || undefined,
              effort: a.effort || undefined,
              pendingCwd: a.pendingCwd || undefined,
            });
            refreshPaneIdentity(a.target, a.tmuxPane, a.jsonlPath);
            log.info({ target: a.target, sessionId: sid, newPane: a.tmuxPane, newSession: a.tmuxSession }, "mirror: tmux respawned");
            // 重挂宪章 (同 injectText 的 respawn-init): --resume 只带回对话内容,
            // 我们的宪章跟着消息走。本条注入 (下面) 会带上它。
            setCharterPending(a, respawnCli === "codex" ? undefined : charterOwedOnResume(a, charter));
            // Re-bind onto the resume fork once it appears (EOF offset: the fork
            // already holds the full prior transcript — replaying from 0 would
            // re-dump it). If --resume happens to keep the same jsonl, no new
            // file appears, the watcher times out harmlessly, and the existing
            // tail keeps working — safe under either behavior.
            if (resumeBaseline) startMigrationWatcher(a, resumeBaseline, forkOf(a.jsonlPath));
          } else {
            // Drop only the stale pane id; keep tmuxSession (if any) so the
            // store still reflects "user wanted tmux" — next turn retries.
            log.error({ reason: r.reason }, "mirror: tmux respawn failed");
            if (eventId) {
              onSubmitted?.({ ok: false, retryable: r.retryable !== false, reason: `respawn failed: ${r.reason ?? "unknown"}` });
              if (s) await finalizeStream(a, s);
              if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
              a.outbound = undefined;
              return;
            }
            a.tmuxPane = "";
          }
        }
        // Remember BEFORE inject (not after success): a fresh-spawn paste can
        // submit late, after our verifier reports failure. The tail still
        // surfaces the user's text, and without a pre-recorded entry the
        // dedupe filter wouldn't suppress it — user's chat msg gets echoed
        // back as a quoted bubble. Recording up front fixes that.
        // Last checkpoint before we touch the pane: a `/stop` (or a watchdog
        // fire) during the respawn above means this text is no longer wanted.
        // Without this, a tmux server that unwedges after the user gave up would
        // paste a minutes-old message into a session that has moved on.
        if ((a.injectGen ?? 0) !== myGen) {
          // Lift the spawn mute here too: this inject will never land, so the
          // pane's output (including whatever /stop interrupted) would otherwise
          // stay swallowed by onItem until some later message injects cleanly.
          a.muteUntilInject = false;
          log.warn({ target: a.target, sessionId: sid, myGen, gen: a.injectGen }, "inject aborted — superseded by /stop or watchdog");
          return;
        }
        if (!brief) pushSeal(a, { eventId: a.activeEventId, keys: sealKeys(effText), at: Date.now(), query: effText, channel: channel ?? baseOfKey(principal), speaker, fresh: true });
        touch(a.target);
        rememberInject(effText);
        // 首条注入带上宪章 preamble (印章/去重/轮次问话都记纯正文 —— cleanUserText
        // 在两侧剥掉 preamble, 认出的仍是同一句, 回执链的认领不受影响)。
        // 解除静默必须在 inject 之前: inject 内部的 freshSpawn 验证循环可达 10+s
        // (paste-verify + settle + waitForCleared + retry), 而 LLM 的回复可能在 Enter
        // 发出后 2-3s 就落盘 —— tail 在 mute 期间读到的 item 会被 onItem 永久丢弃,
        // 导致 turn_end 丢失, brief turn 无法收口, 后续消息全部错位 (off-by-one)。
        // 安全性: newSession 的 fresh pane 在 inject 前只写过 system/init (→ 无 item),
        // 用户行有 isOwnInject 过滤 —— 提前解除不会泄漏脏数据。
        a.muteUntilInject = false;
        const injectPane = a.tmuxPane;
        // 人话不再等 pane 闲 (§人话直入): `requireIdle` 在这一层只剩一个作用 —— 必须有 pane,
        // 不许退化成 spawn-mode (`--resume -p`) 的无窗口注入。忙闲交给 CLI 自己的输入队列:
        // 贴进运行中的一轮会被记成 queued 轮, 等它在 transcript 露面再接上这条 event。
        // slash 命令要等闲, 那一道在上面 (dispatch 开头) 已经拦过了。
        let r = await inject({
          text: charterPrefixOf(a, effText) + effText, images: effImages, cfg, log: log.child({ principal, sessionId: sid }),
          sessionId: sid, eventId, jsonlPath: a.jsonlPath, tmuxTarget: a.tmuxPane, freshSpawn,
          requireIdle: eventId ? () => true : undefined,
          guard: (phase, identity) => byTarget.get(a.target) === a && a.tmuxPane === injectPane && (a.injectGen ?? 0) === myGen && (!guard || guard(phase, identity)),
        });
        // 注入失败可以迟于转录消费；只认这一笔在原绑定转录里的标记，不用别轮产出猜 ACK。
        // 宪章已随这一条进了 pane; 失败可重试的 (消息事件层会重投) 不清 —— 重投接着带。
        // /clear 例外: 它自己不带 preamble, 而 tail 认出会话轮换 → contextCut → armCharter
        // 可能先于这里的返回发生, 清了就会把刚挂上的下一份宪章抹掉。
        if (r.ok && !armMigration) setCharterPending(a, undefined);
        onSubmitted?.(r);
        if (!r.ok) {
          // retryable = 一个字都没进输入框, 消息事件层会稍后重投 —— 不是失败, 别报 ✗
          // (每次退避重试都会走到这里, 报 ✗ 就是一串假警报)。
          if (r.retryable && eventId) {
            if (s) await finalizeStream(a, s);
            if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
            a.outbound = undefined;
            return;
          }
          const note = r.uncertain
            ? "[mirror] ⚠ 暂时无法确认目标会话是否收到消息，已停止继续输入；为避免重复执行，不会自动重发"
            : `[mirror] ✗ ${r.reason ?? "failed"}`;
          const stillWanted = (): boolean => true;
          if (s) {
            s.acc = s.acc ? `${s.acc}\n\n${note}` : note;
            await finalizeStream(a, s, false, stillWanted);
          } else if (armMigration) {
            // /clear path has no live stream — surface failure as a one-shot
            // terse reply ("clean" per project convention).
            await replyOnInbound(inbound, inRoom, withTagHeader(a.target, "clean"));
          } else {
            // Deferred path: tear down outbound, surface error as standalone.
            // promote* may have already cleared the slot if a tail item raced
            // ahead of inject completion — in that case just send the error.
            if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
            a.outbound = undefined;
            sendStandalone(a, note, stillWanted);
          }
          return;
        }
        // Inject "succeeded" but the input box never cleared — the target
        // session may be busy / not consuming input (long task, full context).
        // Hint the user once so a silently-dropped message isn't mistaken for a
        // corps bug. Skip on the /clear path (armMigration), which has its
        // own "cleared" feedback below.
        //
        // OFF by default: the clear-check has a structural false-positive (the
        // tailFp can match the message's own echo line just above the input box
        // when it falls in the 5-row capture window), so in the common mirror
        // case this fires on essentially every message even though it landed
        // fine — pure noise. A genuinely dropped message still surfaces as the
        // `[mirror] ✗` hard failure above. Opt back in with
        // CORPS_WARN_UNCERTAIN_INJECT=1 if you want the (noisy) heads-up.
        if (r.uncertain && !armMigration && envOf("CORPS_WARN_UNCERTAIN_INJECT") === "1") {
          sendStandalone(a, `[mirror] ⚠️ 消息已发送,但目标会话似乎正忙或未响应(输入框未清空),可能未被处理。可稍后重试,或用 \`/sessions\` 切到其它会话。`);
        }
        // Follow a user-initiated same-dir fork (/clear or manual restart in the
        // live TUI) that would otherwise leave the tail — and the "…" bubble —
        // stuck on the dead old jsonl. /clear via WeCom (armMigration) has its
        // own watcher; skip spawn-mode (no shared pane to fork under us).
        if (!armMigration && a.tmuxPane) armSilentForkRebind(a, effText);
        // Confirm the /model picker. Early Enter (before the picker renders)
        // would leave it unconfirmed, so settle first; a late Enter is a
        // harmless no-op in the empty input box. On confirm, claude writes
        // "Set model to …" as <local-command-stdout> — that receipt is CLI-local
        // state and stays out of the chat (shared/cli-local-status.ts); the caller
        // reads it off the pane through model-select, not from WeCom.
        if (isModelSwitch && a.tmuxPane) {
          await sleep(1000);
          const e = await runTmux(["send-keys", "-t", a.tmuxPane, "Enter"]);
          if (e.code !== 0) log.warn({ pane: a.tmuxPane, reason: e.stdout.slice(-200) || e.code }, "/model confirm Enter failed — user can send /n manually");
        }
        // /clear was just injected — claude rotates sessionId on the next user
        // input. Arm a watcher to migrate the attachment onto the new jsonl,
        // and surface a standalone "cleared" so the user gets explicit
        // feedback (the skip-stream path otherwise leaves WeCom silent).
        if (armMigration) {
          // room 口径: 出站门已废, 确认就是一条普通 standalone (裸 "cleared"),
          // 不再加 [corps] 前缀 —— 系统行前缀的写法只留 daemon 系统行那一处。
          sendStandalone(a, "cleared");
          a.clearRebind = { baseline: preClearBaseline! };
          startMigrationWatcher(a, preClearBaseline!, jsonlIsPostClearChild, 0, true);
        }
        // Don't await the stream's lifetime — it stays open until next inbound
        // or hard timeout. Releasing the inject queue here lets the next
        // dispatch start its inject promptly while tail content keeps flowing
        // into the (still-open) stream until superseded.
      }));
    },
  };
};
