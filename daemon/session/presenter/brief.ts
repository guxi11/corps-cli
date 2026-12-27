import { turnOpening } from "../../turn-opening.js";
import type { WsFrameHeaders } from "@wecom/aibot-node-sdk";
import type { ReplyHandle, Transport } from "../../../shared/transport.js";
import { sleep } from "../../../shared/std.js";
import { backendForPath, type CliBackendName } from "../../../shared/cli-backends.js";
import { replAskqInput } from "../../../shared/repl-script.js";
import { runTmux } from "../../spawn-tmux.js";
import { startSubagentWatch, type SubagentItem } from "../../subagent-tail.js";
import { getDetail, recordTool, recordMark, recordTurnStart, recordTurnQuery, recordTurnInject, recordTurnItem, recordTurnUsage, recordTurnClose, recordCloseOpenTurns, lastChannelOf, openTurnsOf, markTurnTextFinal } from "../../detail.js";
import type { CtxCut, TurnFrom } from "../../detail.js";
import { baseOfKey, stripSigil, chatHead, headed } from "../../../shared/session-label.js";
import { lastUserTurn } from "../../peers.js";
import { stripPrincipalPrefix, cleanUserText, isBackgroundAgentCall, agentCallLabel, textSimilarity, type RenderItem, safeForMarkdown, renderToolInputCompact } from "../transcript.js";
import { toolUseSig, RECENT_SIGS_MAX, confirmAskqSubmit } from "../pane-io.js";
import type { MirrorDeps, BriefBubble, QueuedTurn, Seal, ActiveStream, AttachState } from "../types.js";
import type { InjectArgs, InjectResult } from "../pane-io.js";
import type { CardPort } from "../../card-port.js";

/** 门面交进来的口子: 非 brief 出站 (S2/S3, 归步骤 6) 与几个晚于本模块声明的读口 —— 本模块只调用, 不拥有。 */
export interface BriefDeps extends MirrorDeps {
  inject: (args: InjectArgs) => Promise<InjectResult>;
  transportOf: (room: string) => Transport | undefined;
  cards: CardPort;
  placeholderWindowOf: (room: string) => number;
  touch: (target: string) => void;
  STILL_WORKING: string;
  newTurnId: () => string;
  scheduleFlush: (s: ActiveStream) => void;
  finalizeStream: (a: AttachState, s: ActiveStream, timedOut?: boolean, stillWanted?: () => boolean) => Promise<void>;
  openStream: (a: AttachState, frame: WsFrameHeaders, streamId: string, eventId?: string) => ActiveStream;
  chatTurnUrl: (target: string, turnId: string | undefined) => string | undefined;
  withLinkedTag: (a: AttachState, content: string, seq?: string, turnId?: string) => string;
  sendStandalone: (a: AttachState, content: string, stillWanted?: () => boolean) => void;
  sendRaw: (a: AttachState, content: string) => void;
  enqueueStandalone: (a: AttachState, content: string) => void;
  recordToolEntry: (s: ActiveStream, item: RenderItem) => void;
  sendStandaloneNow: (a: AttachState, content: string) => void;
  handleDeferredItem: (a: AttachState, item: RenderItem) => void;
  tmuxPaneAlive: (paneId: string) => Promise<boolean>;
  idleVerdict: (target: string) => boolean | undefined;
}

/** brief 呈现 (S4–S7, E 段): 占位气泡 / CoT 进度 / turn 收口 / 印章认领 / 软收口 / 子 agent / goal, 以及 `onItem` 总分发。
 *  步骤 4a 是纯搬家: 函数体与原闭包逐字相同, 仍直接读写 `AttachState` (拆状态、换事件是 4b)。`onItem` 里的先后次序本身是语义, 不得重排。 */
export const createBriefPresenter = (deps: BriefDeps) => {
  const { cfg, log } = deps;
  const identity = deps.identity;
  const { hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow } = deps.approvalFlows;
  const { inject, transportOf, cards, placeholderWindowOf, touch, STILL_WORKING, newTurnId, scheduleFlush, finalizeStream, openStream, chatTurnUrl, withLinkedTag, sendStandalone, sendRaw, enqueueStandalone, recordToolEntry, sendStandaloneNow, handleDeferredItem, tmuxPaneAlive, idleVerdict } = deps;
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

  const briefMode = (_a: AttachState): boolean => cfg.wrc.mirror.brief;
  const armBriefBubble = (a: AttachState, b: BriefBubble, turnId: string, channel?: string): void => {
    clearTimeout(b.hardTimer);
    const owner = b.owner;
    // 没有占位窗口 (传输不开占位) = 没有要到点收的气泡。
    if (placeholderWindowOf(b.room) > 0) b.hardTimer = setTimeout(() => {
      if (b.owner !== owner) return;
      const live = a.briefBubble === b && !a.briefConcluded;
      const rest = live ? STILL_WORKING : "";
      void finishBubble(a, b, briefLine(a, turnId, rest), true);
    }, Math.max(0, (b.expires ?? Date.now()) - Date.now()));
  };

  const newMarkId = (): string => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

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
    if (!text || !b || b.done || !turnId || a.briefConcluded) return;
    a.cotLastSent = text;
    try {
      await (b.pending = (b.pending ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (b.done || a.briefBubble !== b || a.briefTurnId !== turnId) return;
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
    if (!b || b.done || a.briefConcluded) return;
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
    if (!b || b.done || a.briefConcluded) return;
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
    if (!b || b.done) return;
    const owner = b.owner;
    b.done = true;
    clearTimeout(b.hardTimer);
    if (a.briefBubble === b) a.briefBubble = undefined;
    // 气泡要定稿了 —— 排队中的 CoT 进度必须撤掉, 否则它会把 `链接 正文` 覆盖回进度行。
    clearCot(a);
    const p = (async () => {
      try {
        await b.pending?.catch(() => undefined);
        if (b.owner !== owner) return;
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
    return turnOpening(t, baseOfKey(a.target), (name) => identity.targetOfName(stripSigil(name)), deps.roomOfHash);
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
    if (!briefMode(a) && isPrivate(a)) return;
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
  return { clearCot, markCut, isPrivate, replyChatId, cliOf, sealKeys, pushSeal, startBriefTurn, closeBriefTurn, closeSubagentTurns, startSubagentsFor, onItem, concludeBriefTurn };
};
