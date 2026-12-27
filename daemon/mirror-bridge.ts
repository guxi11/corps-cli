import { envelopeFor, parseEnvelope, renderTail } from "../shared/reminder.js";
import { charterInContext, charterPreamble, charterToRearm } from "../shared/charter-rearm.js";
import { agentCli, agentCliNamed, charterRidesLaunch, forkKnownAtLaunch } from "./session/cli/index.js";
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
import { noticeCommitFor, noticeSuffixFor } from "./notices.js";
import { pickerPolicy } from "./picker-policy.js";
import { markManagedPane, renameWindow, runTmux, sparePoolFencedSids, spawnTmuxClaude as realSpawnTmuxClaude } from "./spawn-tmux.js";
import { createSpawnBreaker } from "./spawn-breaker.js";
import { selectEffort, selectModel } from "./model-select.js";
import { parseEffort, type Effort } from "../shared/effort.js";
import { hasRegistry, liveSessionPids, pidAlive, sessionBySid, sessionOnPane } from "./corps-session.js";
import { recordStatsLine, buildDetailUrl, buildChatUrl, publicBaseOf, roleUniq } from "./detail.js";
import type { TurnFrom } from "./detail.js";
import { errText } from "./last-response.js";
import { baseOfKey, displayName, createdAck, windowLabel, withTagHeader, withLinkedTagHeader, tagBadge, parseTagHeader } from "../shared/session-label.js";
import { splitMarkdown } from "../shared/md-chunk.js";
import { lastRecordMs, lastModel, lastUserTurn } from "./peers.js";

import { readCwdFromJsonl, findJsonlBySid, liveSessionForCwd, resolveSession, stripPrincipalPrefix, cleanUserText, type RenderItem, TAG_HEADER_BUDGET, startMirrorTail } from "./session/transcript.js";
import { type DispatchGuard, type PaneSnapshot, parsePaneList, toolUseSig, RECENT_SIGS_MAX, capturePaneTail, PANE_PREAMBLE_ROWS, extractPaneAssistantTail, detectModalPicker, readPaneInput, pressModalIndex, unattachedVerdict, paneLiveness, paneIdentityOf, registeredPidUnder, resumeTranscriptMissing, probePane as realProbePane, retireShellPane, codexPaneForTranscript, psSnap } from "./session/pane-io.js";
import { withImageRefs, inject as realInject, INJECT_JOB_TIMEOUT_MS, abortInjectQueue, enqueue } from "./session/inject.js";
import type { MirrorDeps, MirrorBridge, AttachArgs, AttachResult, ToolEntry, ActiveStream, AttachState } from "./session/types.js";
import { createSessionTable } from "./session/table.js";
import { createEnsurePane, type MirrorPorts } from "./session/ensure-pane.js";
import { createBirth } from "./session/birth.js";
import { createRebind } from "./session/rebind.js";
import { createStatus } from "./session/status.js";
import { createNativePrompts } from "./session/native-prompts.js";
import { createClear } from "./session/clear.js";
import { createReaper } from "./session/reap.js";
import { createBriefPresenter } from "./session/presenter/brief.js";
import { createTurns, cliOf, sealKeys } from "./session/turns.js";
import { createSessionEvents } from "./session/events.js";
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
  // 碰外界的三个口子 (tmux 探活 / 起 pane / 贴字): 缺省是真的, 测试经 deps.ports 换替身 —— 注入门的行为用例不必真有 tmux。
  const ports: MirrorPorts = { probePane: realProbePane, spawnTmuxClaude: realSpawnTmuxClaude, inject: realInject, ...deps.ports };
  const { probePane, spawnTmuxClaude, inject } = ports;
  const identity = deps.identity;
  const { hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow } = deps.approvalFlows;
  // ── 会话事件 + 轮归属 (步骤 4b) ───────────────────────────────────────
  // `turns` 先于 presenter 构造 (presenter 要问它), 它要对 presenter 做的几件事经 `host` 惰性取 (presenter 在后面才有)。
  const events = createSessionEvents(log);
  const turns = createTurns({
    cfg, identity, roomOfHash: deps.roomOfHash,
    host: {
      turnId: (a) => presenter.host.turnId(a),
      concluded: (a) => presenter.host.concluded(a),
      closeTurn: (a) => presenter.host.closeTurn(a),
      openTurn: (a, q) => presenter.host.openTurn(a, q),
      mergedAway: (a, q) => presenter.host.mergedAway(a, q),
    },
  });
  const { isPrivate, replyChatId, pushSeal } = turns;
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

  const newTurnId = (): string => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  // typewriter 流收口时随流带的卡 (replyStreamWithCard 的 templateCard): 流 + 卡一体的写法契约表达不了, 所以这里仍要企微形态 ——
  // 但卡的内容与 brief 外一样由 toolDetailCard 产出, 经适配器的 renderTemplateCard 渲染, 不再有第二份字面。
  const detailCardFor = (s: ActiveStream, target: string): ReturnType<typeof renderTemplateCard> | undefined =>
    s.tools.length === 0 ? undefined : renderTemplateCard(toolDetailCard(s.turnId, s.tools.length, tagBadge(target)), MIRROR_CARD_LIMITS);

  const flushStream = async (s: ActiveStream): Promise<void> => {
    s.flushTimer = undefined;
    // P7-S2 严格群: 流式帧不出站; lastSent 推进避免反复重试。
    if (s.closed || s.dead || s.acc === s.lastSent) return;
    const content = s.acc;
    s.lastSent = content;
    try {
      await (s.pending = (s.pending ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (s.closed || s.dead) return;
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
    if (!s.dead && body.trim()) {
      const card = detailCardFor(s, a.target);
      try {
        await s.pending?.catch(() => undefined);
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

  const openStream = (a: AttachState, frame: WsFrameHeaders, streamId: string, eventId = turns.activeEventId(a)): ActiveStream => {
    const s: ActiveStream = {
      eventId,
      turnId: newTurnId(),
      frame, streamId,
      target: a.target,
      ...(turns.channel(a) ? { dest: turns.channel(a) } : {}),
      acc: "", lastSent: "",
      capped: false, closed: false, dead: false, cardSent: false,
      tools: [], sawTool: false,
    };
    // 微信没有 stream 窗口: 到点收口只会多发一条「仍在处理中」, 白占它那几格出站额度 —— 窗口取传输的 caps (微信 24h ≈ 不收); 传输不认的 room 按企微口径 HARD_TIMEOUT_MS。
    s.hardTimer = setTimeout(() => void finalizeStream(a, s, true), placeholderWindowOf(roomOfPrincipal(turns.channel(a) || a.target)) || HARD_TIMEOUT_MS);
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
    withLinkedTagHeader(a.target, content, chatTurnUrl(a.target, turnId ?? presenter.turnIdOf(a)), seq,
      systemHeadRe("mirror").test(content.trim()) ? undefined : turns.replyTo(a));

  // 空正文一票否决 (近源拦截): 剥掉可能存在的路由头 (`.name:` / `[.name](url):`)
  // 后没有可见内容就不发。中央 chat-gate (last-response 的 SDK 包装) 是最后一道
  // 防线; 这里拦在源头 —— 空内容不进 standalonePending FIFO、不占防抖 buf、
  // 不重置计时器, 免得"空 part 入队 → flush 时 join 出空串"的死角。
  const hasVisibleBody = (content: string): boolean => parseTagHeader(content).body.length > 0;

  // 推到本轮的频道 (人从别的群叫它 → 回那个群)。私聊轮的正文 brief 下在上游
  // turnSilent 已被拦下; 非 brief 的逐条推送在这里兜一道 —— 只放 `[mirror]` /
  // `[corps]` 系统提示 (它们回 home)。
  const sendStandalone = (a: AttachState, content: string, stillWanted?: () => boolean): void => {
    const eventId = turns.activeEventId(a);
    if (!hasVisibleBody(content)) return;
    if (isPrivate(a) && !systemHeadRe("mirror").test(content.trim())) return;
    // P7-S2 严格群: 系统提示照放, 模型正文一律走 chat_reply / chat_say。
    const chatId = replyChatId(a);
    const room = roomOfPrincipal(turns.channel(a) || a.target);
    const turnId = presenter.turnIdOf(a) ?? a.liveStream?.turnId; // 推送是排队异步的, 到发出时 turn 早已收口
    const pieces = splitMarkdown(content, Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
    const chunks = pieces.map((p, i) =>
      withLinkedTag(a, p, pieces.length > 1 ? `${i + 1}/${pieces.length}` : undefined));
    a.standalonePending = a.standalonePending
      .then(async () => {
        for (const c of chunks) {
          if (stillWanted?.() === false) return;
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
    const eventId = turns.activeEventId(a);
    if (!hasVisibleBody(content)) return;
    const chatId = replyChatId(a);
    const room = roomOfPrincipal(turns.channel(a) || a.target);
    const turnId = presenter.turnIdOf(a) ?? a.liveStream?.turnId;
    a.standalonePending = a.standalonePending
      .then(async () => {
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
  const promoteToStandalone = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred") return;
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
    if (out?.kind !== "deferred") return;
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
        if (bubbleMd) await client.replyStream(out.frame, out.streamId, withLinkedTag(a, bubbleMd), true);
      } catch (e) {
        log.warn(
          { sessionId: a.sessionId, err: (e as Error).message },
          "exit-deferred finalize failed; falling back to standalone",
        );
        if (bubbleMd) sendStandalone(a, bubbleMd);
      }
      if (trailingMd) sendStandalone(a, trailingMd);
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
    if (out?.kind !== "deferred") return;
    const { buf, frame, streamId } = out;
    a.outbound = undefined;
    const s = openStream(a, frame, streamId, out.eventId);
    a.liveStream = s;
    if (buf.length === 0) {
      // Empty buffer — claude still thinking. Send the "…" ack so the user
      // sees the bubble; subsequent items grow it as today.
      void (async () => {
        try {
          if (s.closed) return;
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
    for (const item of buf) feedItem(a, item);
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
    a.outbound = { kind: "deferred", eventId: turns.activeEventId(a), buf: [], frame, streamId, timer };
    log.info({ sessionId: a.sessionId, safetyMs: SAFETY_MS }, "outbound: IDLE → DEFERRED (safety net)");
  };

  // Buffer / decide while in DEFERRED. user_text is CLI-side typing (not the
  // WeCom inbound), unrelated to this turn — drop. tool_use triggers Path A
  // when ANY parallel call needs approval. First item arms the short window;
  // subsequent items don't reset (bounded promote delay).
  const handleDeferredItem = (a: AttachState, item: RenderItem): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred") return;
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

  const presenter = createBriefPresenter({
    ...deps, inject, transportOf, cards, placeholderWindowOf, touch, STILL_WORKING, newTurnId, scheduleFlush, finalizeStream, openStream,
    chatTurnUrl, withLinkedTag, sendStandalone, sendRaw, enqueueStandalone, recordToolEntry, sendStandaloneNow, handleDeferredItem,
    // 晚于本处声明的读口: 经 thunk 取, 调用时才解引用 (构造时取值会撞 TDZ)
    tmuxPaneAlive: (p) => tmuxPaneAlive(p), idleVerdict: (t) => idleVerdict(t),
    turns, events,
    // a.standalonePending 会被重新赋值: 交访问器, 不交值。
    chainStandalone: (a, p) => { a.standalonePending = a.standalonePending.then(() => p).catch(() => undefined); },
  });
  const { clearCot, markCut, startBriefTurn, closeBriefTurn, closeSubagentTurns, startSubagentsFor, cancelSoftEnd, stopSubagentWatch } = presenter;

  // ── 订阅方 (派发顺序 = 注册顺序, 顺序是契约) ────────────────────────────
  // ① tool-sigs: tool_use 签名账 (flushBeforeCard 的 poll-drain 靠它判断「待审批的那个工具已落盘」), 归核心。排最前: 与旧 onItem 里它在软收口撤销
  //    之后、其余 tool_use 处理之前的位置在语义上等价 (它只写 a.recentToolSigs, 前后没有任何人读)。
  events.add({
    name: "tool-sigs",
    on: (e) => {
      if (e.kind !== "item" || e.item.kind !== "tool_use") return;
      const a = e.a;
      for (const c of e.item.calls) {
        const sig = toolUseSig(c.name, c.input);
        a.recentToolSigs.delete(sig); // re-insert at tail to keep recency order
        a.recentToolSigs.set(sig, Date.now());
        while (a.recentToolSigs.size > RECENT_SIGS_MAX) {
          const oldest = a.recentToolSigs.keys().next().value;
          if (oldest === undefined) break;
          a.recentToolSigs.delete(oldest);
        }
      }
    },
  });
  // ② turns (轮归属记账, 必须先于 presenter) ③ presenter (呈现)
  events.add(turns.observer);
  events.add(presenter.observer);
  // ④ hooks: 三个对外钩子 (onTurnEnd 来自 MirrorDeps, onSpawn / onContextCut 是事后 setter) —— 订阅方里排最后, 它们看到的是已经落完账的状态。
  //    `afterSpawn` / `afterCut` 是单槽 setter (后装的顶掉先装的), 所以这里读的是调用那一刻的值。
  events.add({
    name: "hooks",
    on: (e) => {
      if (e.kind === "turn-end") deps.onTurnEnd?.(e.target);
      else if (e.kind === "spawned") afterSpawn();
      else if (e.kind === "context-cut") {
        try { afterCut(e.target, e.cut); } catch (err) { log.warn({ target: e.target, cut: e.cut, err: (err as Error).message }, "onContextCut hook threw"); }
      }
    },
  });
  /** tail 吐出的一个条目进核心: 先 touch (idle-reap 的活跃戳), 新 pane 的静默期 (首次 inject 落地前的 greeting / system) 一律吞掉, 其余作为 `item` 事件派发。 */
  const feedItem = (a: AttachState, item: RenderItem): void => {
    touch(a.target);
    if (a.muteUntilInject) return;
    events.emit({ kind: "item", a, item });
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
    if (presenter.turnIdOf(a)) {
      closed++;
      closeBriefTurn(a);
    }
    clearCot(a); // 无 turn 也要撤: 它可能正挂在一个已被 finish 掉的气泡上
    cancelSoftEnd(a);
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
    cancelSoftEnd(a);
    if (presenter.turnIdOf(a)) closeBriefTurn(a); // 活跃 turn 收掉 (队列已随对话边界策略移除)
    if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
    if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
    stopSubagentWatch(a);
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
    // Tail starts at EOF after reload; recover ownership before its first item,
    // including non-brief output that never enters ensureBriefTurn.
    turns.init(a, lastUserTurn(jsonlPath, startOffset)?.env?.eventId, startOffset);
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
      onItem: (item) => feedItem(a, item),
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
    // 注册表认 sid; SessionStart 报身份的后端没有这条线索, 直接走下面的窗口名 / pid 判据。
    if (!agentCli(backend).sessionStartOnPane) {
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
        const boundCli = agentCli(backendForPath(jsonlAbs));
        const startedPane = boundCli.sessionStartOnPane?.(livePane);
        if (startedPane ? startedPane.sessionId !== rec.sessionId : !boundCli.sessionStartOnPane && !sameProjectDir(paneDir, dirname(jsonlAbs))) {
          const live = startedPane?.cwd === expandHome(paneCwd) ? startedPane : boundCli.sessionStartOnPane ? undefined : liveSessionForCwd(paneCwd, backendForPath(jsonlAbs), sidsClaimedByOthers(principal));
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
    ...deps, isOwnInject, isOwnAssistantSend, markCut, startSubagentsFor, onItem: feedItem, detailUrlFor, sidsClaimedByOthers,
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
    events.emit({ kind: "context-cut", target, cut });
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
    setCharterPending(a, charterRidesLaunch(cli) ? undefined : text);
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
      setCharterPending(spawned, charterRidesLaunch(effCli) ? undefined : charter);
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
    events.emit({ kind: "spawned" });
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
    const forkedAtLaunch = forkKnownAtLaunch(parentCli);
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
      const pre = !charterRidesLaunch(parentCli) && args.systemPrompt?.trim() ? charterPreamble(args.systemPrompt) : "";
      rememberInject(hello);
      const boot = await inject({
        text: pre + hello, images: [], cfg, log: lg,
        sessionId: forkedAtLaunch ? r.sessionId! : parent.sessionId, jsonlPath: forkedAtLaunch ? r.jsonlPath! : parent.jsonlPath,
        tmuxTarget: r.tmuxPane, freshSpawn: true, guard: args.guard,
      });
      if (!boot.ok) {
        await runTmux(["kill-pane", "-t", r.tmuxPane ?? ""]);
        return { ok: false, reason: `克隆开场白注入失败: ${boot.reason ?? "unknown"}`, inherited: false };
      }
      const forked = forkedAtLaunch ? { sessionId: r.sessionId!, jsonlPath: r.jsonlPath! } : await awaitFork(projectDir, baseline, sidsClaimedByOthers(args.target), parent.jsonlPath, {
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
      if (args.bootstrapFrom) turns.bootstrap(spawned, args.bootstrapFrom.from, args.bootstrapFrom.query);
      // 开场白不是谁在群里问的: 带活的是私聊派活, 不带的是守护进程让它自报家门 —— 都只进 rolepage。
      turns.stampChannel(spawned, "");
    }
    noticeExternalImports(spawned, args.target, r.blocked);
    lg.info({ parent: args.parent, sessionId: fork.sessionId }, "clone: forked");
    events.emit({ kind: "spawned" });
    return { ok: true, sessionId: fork.sessionId, cwd: r.cwd, inherited: true, model: r.model, modelWarning: r.modelWarning, effort: r.effort };
  };
  /** 分叉到 attach 之间同样是出生窗口 (store 里还没有这个 target 的绑定)。 */
  const cloneSession: typeof cloneSessionOnce = async (args) => {
    beginBirth(args.target);
    try { return await cloneSessionOnce(args); } finally { endBirth(args.target); }
  };

  const { sessionInfo, getCwd, knownCwd, setPendingCwd, downPane, allTargets, chatTargets, resolvePeerTag, chatRoster, paneOf, jsonlOf, paneSnapshot, putDownPane, inputSessionInfo, isBusy, idleVerdict, hanging, parkedNow, inFlightNow, idleNow, paneAliveFor, untilIdle, lastText, replySince, replyToPeerSince, paneLiveOf, paneState, isOpenBubbleQuote, peers, foreignPeers, worldPeers, peekTurns } = createStatus(table, { ...deps, detach, tmuxPaneAlive, paneUsable, expandedDefaultCwd, chatCwdFallback, openBubbleProgress: presenter.openBubbleProgress });

  const { onHookReviewAction, shutdown: shutdownNativePrompts } = createNativePrompts(table, {
    ...deps,
    transportOf, cards, roomOfPrincipal, sendMd, withLinkedTag, sendStandalone, cliOf, channelOf: turns.channel, tmuxPaneAlive,
  });

  const { verifyClearContext, verifyClearInput, nativeClearSupport, processIdentity, clearContext } = createClear(table, {
    ...deps, attach, tmuxPaneAlive, sidsClaimedByOthers, migrateAttachment, chatCwdFallback, newSession, isBusy, idleNow,
  });
  // 注入门 ① (探活 → 熔断 → 重生 → 重绑 → 挂宪章): injectText 与 dispatch 共用, 见 session/ensure-pane.ts。
  const ensurePane = createEnsurePane({
    cfg, log, store: deps.store, ports, runTmux, retireShellPane, codexPaneForTranscript, resumeTranscriptMissing, listJsonls,
    respawnRefusal, charterFor, respawnSpec, noticeExternalImports, refreshPaneIdentity, startMigrationWatcher, forkOf, setCharterPending, charterOwedOnResume,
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
      const modelCli = agentCli(backendForPath(a.jsonlPath));
      if (!modelCli.caps.liveModelSwitch) return { ok: false, reason: modelCli.liveSwitchRefusal?.model ?? "这个后端不支持运行中切换模型" };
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
      const effortCli = agentCli(backendForPath(a.jsonlPath));
      if (!effortCli.caps.liveModelSwitch) return { ok: false, reason: effortCli.liveSwitchRefusal?.effort ?? "这个后端不支持运行中切换推理强度" };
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
      const pane = await ensurePane(a, { permitted, noRespawn: opts?.noRespawn });
      if (!pane.ok) return { ok: false, retryable: pane.retryable, reason: pane.reason, ...(pane.uncertain ? { uncertain: true as const } : {}) };
      const fresh = pane.fresh;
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
        turns.markInjected(a);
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
      const interruptedEvent = turns.activeEventId(a);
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
        if (byTarget.get(target) !== a || a.tmuxPane !== interruptedPane || turns.activeEventId(a) !== interruptedEvent || (opts?.guard && !opts.guard()))
          return { ok: false, reason: "turn changed during interrupt probe; Escape withheld" };
        const r = await withPaneInput(interruptedPane, async (live) => {
          if (!live() || turns.activeEventId(a) !== interruptedEvent || a.tmuxPane !== interruptedPane || (opts?.guard && !opts.guard()))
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
      const independent = a ? agentCliNamed(cliOf(a)) : undefined;
      if (independent?.caps.nativeConfirm === "independent") return { status: "no_modal", reason: independent.independentConfirm?.modal ?? "native approval is independent" };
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
    currentAsker: (target) => turns.currentAsker(byTarget.get(target), target),
    currentChannel: (target) => turns.currentChannel(byTarget.get(target), target),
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
      if (!cfg.wrc.mirror.brief || isClearCommand(text)) turns.stampChannel(a, channel ?? baseOfKey(principal), speaker);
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
      const refsFirst = agentCli(backendForPath(a.jsonlPath)).caps.imageInput === "path-ref" && (images?.length ?? 0) > 0;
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
      cancelSoftEnd(a);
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
          if (s.closed) return;
          await (s.pending = client.replyStream(frame, streamId, withTagHeader(a.target, "…"), false));
        } catch (e) {
          log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "stream initial ack failed");
        }
      }
      if (!brief) turns.setActiveEventId(a, eventId);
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
        // 与 injectText 同一道门 (ensurePane): 探活 → 熔断 → 重生 → 重绑 → 挂宪章。这里只管把它的失败
        // 翻成 dispatch 自己的出口 (onSubmitted + 收气泡); 重生失败且没有 event 重投时, 退化成本轮 spawn 模式注入,
        // 但不抹 tmuxSession —— 下一条入站会再试, 系统自愈而不是一次失败永久锁死。
        const permitted = (): boolean => byTarget.get(a.target) === a && (a.injectGen ?? 0) === myGen && (!guard || guard());
        let probedFresh = false;
        const pane = await ensurePane(a, { permitted, skipForkWatch: armMigration, recheckAfterProbe: false, afterProbe: () => { probedFresh = a.justSpawned === true; a.justSpawned = false; } });
        if (!pane.ok && pane.kind === "withdrawn") {
          // A stop or replacement during startup revokes this birth before binding (ensurePane 已清掉新 pane)。
          onSubmitted?.(pane.stage === "spawn"
            ? { ok: false, retryable: false, reason: "respawn permission withdrawn; binding withheld" }
            : { ok: false, retryable: true, reason: "pane recovery permission withdrawn" });
          return;
        }
        // tmux 没给出定论: 不重生 (同 injectText)。turn 已经开了头 (气泡可能已挂), 所以
        // 报一个可重试的失败让调用方收口 —— 比换掉整个会话温和得多。
        if (!pane.ok && pane.kind === "unknown") {
          onSubmitted?.({ ok: false, retryable: true, reason: pane.reason });
          return;
        }
        if (!pane.ok) {
          // Drop only the stale pane id; keep tmuxSession (if any) so the
          // store still reflects "user wanted tmux" — next turn retries.
          if (eventId) {
            onSubmitted?.({ ok: false, retryable: pane.retryable, reason: pane.reason });
            if (s) await finalizeStream(a, s);
            if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
            a.outbound = undefined;
            return;
          }
          a.tmuxPane = "";
        }
        const freshSpawn = pane.ok ? pane.fresh : probedFresh;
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
        if (!brief) pushSeal(a, { eventId: turns.activeEventId(a), keys: sealKeys(effText), at: Date.now(), query: effText, channel: channel ?? baseOfKey(principal), speaker, fresh: true });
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
