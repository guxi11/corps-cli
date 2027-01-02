import { wxMarkdown } from "../shared/wx-text.js";
// Daemon entry. Resident process — exits only on signal or fatal WS auth failure.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { timingSafeEqual, randomBytes, randomUUID } from "node:crypto";
import { loadOrCreateSvrToken } from "../shared/svr-token.js";
import { DAEMON_TOKEN_FILE, DAEMON_TOKEN_HEADER } from "../shared/daemon-token.js";
import { homedir } from "node:os";
import { TIERS, tiersForBackend, loadConfig, webCfgOf, type TierName } from "../shared/config.js";
import { ENV, envOf, migrateHome } from "../shared/home.js";
import { makeLogger } from "../shared/log.js";
import { memAvailableMb, memShortfall } from "../shared/mem-guard.js";
import { clipLine, createLimiter, createSerial, sleep, truncate } from "../shared/std.js";
import { patchJsonc } from "../shared/config-writer.js";
import { EFFORTS, parseEffort } from "../shared/effort.js";
import { bindCliBackends, isClaudeFamily, projectDirsFor, resolveCliBackend, type CliBackendName } from "../shared/cli-backends.js";
import { bindCodexStateDir } from "../shared/codex.js";
import { bindPiStateDir } from "../shared/pi.js";
import { isNamedWecom } from "../shared/account-ns.js";
import { startWs, type DaemonWs } from "./ws.js";
import { createNamedWecom, detachOnFatal, planNamedWecom, reconnectLive } from "./wecom-accounts.js";
import { startWeixin } from "./weixin.js";
import { installWeixinPort } from "./weixin-port.js";
import { bindWxCommands, makeOnBound, makeWxCommands, routeSendMedia, wecomBindSink, weixinSendMedia, wxAdmins, wxRoutes } from "./weixin-cmd.js";
import { bindChatReach } from "./reach.js";
import { kindOf, type SendMedia } from "./media.js";
import { aibotSendMedia, uploadMediaId } from "./aibot-media.js";
import { startNetWatch } from "./net-watch.js";
import { startHttp, json, readBody, inflightRoutes, type Handler } from "./http.js";
import { bindOwnerView, makeOwnerView } from "./owners.js";
import { driveRefusal, operatorsOf, stampOwner } from "../shared/owner-model.js";
import { principalOf } from "../shared/principal.js";
import { claimedTargetRefusal } from "../shared/self-identity.js";
import { startLoopLagMonitor } from "./loop-lag.js";
import { bg } from "./bg-tasks.js";
import { createPaneCensus, fdCount, memo, rssMb, startMetricsSampler, storeSizes } from "./store-metrics.js";
import { toolLatency } from "./tool-latency.js";
import { registerMcpHttp } from "./mcp-http.js";
import { parsePath } from "../shared/config-meta.js";
import { pickTier, tierOfModel, type TierProbe } from "../shared/model-tiers.js";
import { applyHot, chatKeyKnownOf, scopeConfig, scopePlan, chatKeyOfRef, makeRoomKeyResolver, patchedTop, pinChatKeys, unknownChatKeyWarning, configGet, planSet, renderPlan, tierEvidence, type ChatSees, type Plan, type RoomKeyResolver, type SetReq, type TierUsage, type UsageTotals } from "./config-api.js";
import { computeUsage, costOf, fmtCost, fmtTokens, sumTotal, type ModelTotals } from "./usage.js";
import { humanWakeTail, wakeInjectOpts, wakeTailPorts } from "./wake-tail.js";
import { newStewardSpec } from "./steward-model.js";
import { inboundLine, inboundViewOf, installInboundRouter, type GuideInbound, type InboundOpts } from "./inbound.js";
import { installChannelTransport, installChannelEvents, rawReplyStream, readChannel, isTopicChat, channelOutboundOf, sendTopicPost, sendTopicPostRaw, sendTopicReply, sendTopicReplyOrPost, dedupNativeChannelFrame, noteNativeRow, takeNativeRowForFallback, noteChannelFallbackRow, type ChannelHuman, type TopicMedia } from "./channel.js";
import { channelNewPost, createSelfPostLog, newPostSeatOps, newPostTopicOfRef } from "./channel-newpost.js";
import { createChannelTitles } from "./channel-title.js";
import { claudeOneShot, createRoomSummaries } from "./room-summary.js";
import { bindChannelTitles, channelNameOf, channelNameOfBase, channelOf, channelRefOf, knownChannels, learnChannel, markChannelPostGhost, postRefOf, postsOfChannel, threadRefOf, topicRoomOf, topicRoomsOf } from "./channel-posts.js";
import { POST_NAME_SYS, postNameDue, postNameMarkerText } from "./channel-post-name.js";
import { ROOM_NAME_SYS, roomNameDue, roomNameMarkerText } from "./room-name-hint.js";
import { ballInHandUids, owingUids } from "./idle-reap.js";
import { healGhostRoom } from "./ghost-room.js";
import { commitPlanSteps } from "./plan-steps.js";
import { TOPIC_ROOM_PREFIX, channelBaseOf, foreignThreadRoomId, isForeignId, isTopicRoomId, parseForeignThreadId, parseThreadRoomId, parseTopicRoomId, parseTopicRoomIdWith, topicOfChannelBase, topicRoomLabel } from "../shared/topic-room.js";
import { channelKeyOf, channelMonitorLeaveOps, channelMonitorWanted, channelGuideJoinOps, hostJoinOps, planChannelGuideTurn, topicRoomBirthOps, type ChannelGuideTurn } from "./channel-onboarding.js";
import { rebindChannel, reseatChannelHosts, reseatDmHost } from "./channel-rebind.js";
import { loadMirrorStore } from "./mirror-store.js";
import { withSidTrail } from "./sid-trail-store.js";
import { lookupRoom } from "./room-lookup.js";
import { createTranscriptReader } from "./transcript-reader.js";
import { isCurrentRef, peekSession, sessionPeekDenial } from "./peek-session.js";
import { parseSessionRef } from "../shared/sid-trail.js";
import { startMirror, type MirrorDispatchArgs } from "./mirror-bridge.js";
import { backendFor, prewarmShell, runTmux, setTmuxTimeoutReporter, spawnTmuxClaude } from "./spawn-tmux.js";
import { bindCardChannel, makeApprovalActionHandler, makeApproveHandler, releaseForSkipAll, requestConfirm, hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow, hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow } from "./approval.js";
import { tailnetIp } from "./tailscale.js";
import { initDetailPersistence, makeDetailHandler, chatHandlers, configureRemoteForward, chatUrlFor, chatUrlsFor, detailRoots, publicBaseOf, setViewPort, linksDead, setRoomReader, setTranscriptReader, setWorldFactsProvider, pushFactsNow, pushFactsSoon, recordCharter, recordPerceive, backfillCharter, lastChannelOf, setChannelRef, setViewAuthn, targetOfSession, lastTurnTsOf } from "./detail.js";
import { findJsonlBySid } from "./session/transcript.js";
import { EMPTY_FACTS, snapshotWizardCwd, type WorldFacts, type WorldFactWizard } from "../shared/world.js";
import { stabilize } from "../shared/facts-stable.js";
import { clearAutoWindow, initAutoWindowPersistence, setAutoWindow } from "./session-cache.js";
import { chatOutboundMiddleware, routeRegistryMedia, fileRouteOf, makeMessageHandler, mayCoverPlaceholder, planOutbound, registryRoomOf, topicOutboundSource } from "./outbound.js";
import { loginLinkMiddleware } from "./login-link.js";
import { chatOwnerIn } from "../shared/chat-owner.js";
import { createTransportRegistry, isDetached } from "./transports.js";
import { endpointLines, endpointViews } from "../shared/transport-view.js";
import { wecomConfigured } from "./ws.js";
import { createWecomTransport, type TopicRoomFacts } from "./transport/wecom/index.js";
import { createWeixinTransport } from "./transport/weixin/transport.js";
import { SHUTDOWN_INBOUND_DRAIN_MS } from "./inflight.js";
import { createFeishuTransport } from "./transport/feishu/index.js";
import { createSlackTransport } from "./transport/slack/index.js";
import { createWebTransport } from "./transport/web/index.js";
import { isWebRoom, parseWebRoom, webShownTitle } from "../shared/web-room.js";
import { createWebChat, receiptFor, type WebChat } from "./web-chat.js";
import { createNodeAttach } from "./node-attach.js";
import { createNodeLinkClient } from "./node-link-client.js";
import { captureCardPort, cardPortWithRelay, createHubCards, createNodeCards } from "./node-card.js";
import { hasOwnBot } from "../shared/node-card.js";
import { createHubSeat, createKnownUid, createNodeSeat, createSeatAuthority, pruneNodeSeats, readNodeSeats } from "./node-seat.js";
import { createHubFeed, type HubFeed } from "./node-feed.js";
import { liteState } from "./room-archive.js";
import { readNodeLink } from "../shared/node-local.js";
import { createNodeDownlink, openReplicaTable, type NodeDownlink } from "./node-replica.js";
import { createHubWrite, type HubWrite } from "./node-write.js";
import { FrameTooLarge, createUplink, openOutbox, triggerRoomOf, watchUplinkFailures } from "./node-outbox.js";
import { QUEUED_NOTE, REPLICA_WRITE_REFUSAL, UPLINK_WAIT_MS, hubToRefusal, replyOfAnswer, uplinkFailureNotice, type WriteKind } from "../shared/node-write.js";
import { dropUnseatedRemoteJoins, isNodeTarget, mentionRoute, REMOTE_INVITE_REFUSAL, REMOTE_MENTION_NOTE, REMOTE_OP_REFUSAL } from "../shared/node-seat.js";
import { accountOfRoomId, transportOfRoomId } from "../shared/room-kind.js";
import { packageVersion } from "../shared/skill-sync.js";
import { mayControlNamed, mayControlPane, runWebSlash } from "./web-slash.js";
import { viewScope } from "../shared/view-scope.js";
import { renameRoomAsSystem } from "./room-rename.js";
import { cardPortOfRegistry } from "./card-port.js";
import { openSilentPlaceholder, type Card, type CardAction, type InboundSink, type ReplyHandle, type SendResult } from "../shared/transport.js";
import { resolveInboundRoom } from "./inbound-room.js";
import { evidenceProbeIn } from "./evidence-probe.js";
import { createWorktreeProbe, within } from "./worktree-probe.js";
import { coldAdviseMin, coldWakeVerdict, dispatchAdvisory, heldByUid, type WakeFacts, type WorkSpot } from "../shared/dispatch-advisory.js";
import { evidenceRefusal, verifyEvidence, type EvidenceMode } from "../shared/evidence.js";
import { makeCardHandler, makeAskHandler, makeAskActionHandler } from "./ask.js";
import { drainForReload, getPending, listPending } from "./pending.js";
import {
  createClaimGuard,
  makeClaimStartHandler,
  makeClaimStatusHandler,
  makeClaimResetHandler,
} from "./claim.js";
import { errText, installResponseTracker } from "./last-response.js";
import { BindGateClosed, openRoomStore, resolveHashRef, type RoomStore } from "./rooms.js";
import { openShortIdLog } from "./short-id-log.js";
import { bindCandidates, planBind, planUnbind } from "./room-bind.js";
import { stewardRoute as resolveSteward } from "./steward.js";
import { driverFactsFrom } from "./headless-facts.js";
import { repairStewardInstances, unspawnedStewards } from "./steward-repair.js";
import { createRoomWatchdog, parsePaneIds, watchedPaneOf } from "./room-watchdog.js";
import { createBubbleTable, gcBubbles, isHandleBubble, rowOpenIn, type Bubble } from "./bubble-table.js";
import { recordStatRows } from "./stats-log.js";
import { owesSplitOf, readMem, sampledCandidatesOf, sampleOf } from "./stats-sampler.js";
import { statEventsOfOps } from "../shared/stats-events.js";
import { pruneLeaveOps, selectRoomPrune } from "./room-prune.js";
import { createOverdueScan } from "./room-overdue.js";
import { blockedStall } from "../shared/cli-stall.js";
import { createMonitorFallback } from "./monitor-fallback.js";
import { createOneShotPerceiver, runOneShot } from "./perceive-oneshot.js";
import { MONITOR_FALLBACK_DEFAULTS, SYS_MONITOR_RECHECK } from "../shared/monitor-fallback.js";
import { isolationActive, judgePerceiveMode, SETTINGS_HINT } from "../shared/perceive-oneshot.js";
import { servedListOf } from "./mcp-http.js";
import { createStaleGc, staleGcAutoDue } from "./room-stale-gc.js";
import { busyProbe, parkedProbe, type ReportOf } from "./remote-probe.js";
import { createBusyReporter } from "./node-busy.js";
import { busyEntryOf, freshReport, type BusyEntry } from "../shared/node-busy.js";
import { ballElsewhere, buildClosedDone, buildDescendantActivity, holderDrivenOf, overdueStateOf, scheduledTargetsOf } from "../shared/room-overdue.js";
import { judgeDutyCancel, replyDetour } from "./room-duty-cancel.js";
import { openDeliveryLog } from "./delivery-log.js";
import { makeNewSessionNoteHook, resolveReplyRe } from "./room-glue.js";
import { isStale } from "../shared/duty-tree.js";
import { selectTidy, tidyLeaveOps } from "./room-tidy.js";
import { createLeaveRooms } from "./room-leave.js";
import { createRoomHub, type RoomHub } from "./room-hub.js";
import { createExternal, type ExternalGateway } from "./external.js";
import { extLabel, extNameOf, extReceptionTagOf, extReceptionTargetOf, receptionDenial } from "../shared/external.js";
import { retireLegacyMe } from "./me-legacy.js";
import { canonMeTarget, legacyMeTargets } from "../shared/me-legacy.js";
import { dmRoomOfUser, draftText, ensureMeRoom, ensureMeWizard, isMeRoom, latestSaidOf, meChannelSay, meRoomId, meRowMirror, meScopeOf, proxyAddressee, proxyRow, meUserOf, meUserOfTarget, meWorkspaceOf, proxyBody, proxyVerdict, sentText, userInRoom } from "./me-room.js";
import { autoAdhocTarget } from "./room-auto-adhoc.js";
import { checkRoomTarget, seatThenAppend, type SeatResult } from "./room-spawn.js";
import {
  DAEMON, activateRefOf, monitorsOf, rowText, adhocRoomId, dutyKey, bubbleSourceOf, canRename, dmPeers, dmRoomId, expandMsgRefs as sharedExpandRefs, findPairAdhoc, hasHumanAudience, hasMonitor, holderOf, idList, isUid, judgeActivate, judgeNotice, leaveOps, dutiesHeldBy, judgeRedo, normalizeRoomName, outboundSourceOf, perceptronCandidates, planDm, quotedRowIds, seatSeenOps, openDuties, roomHost, roomsArchiveDirOf, roomsDirOf, sameWho, whoKey,
  type Duty, type MsgRow, type ReplyStatus, type RoomOp, type RoomState, type Verdict, type Who,
} from "../shared/room.js";
import { CLASS_NAME_MAX, loadClassMerges, loadClassStore, migrateClasses, parseInstanceName, planClasses, renderClassReport, validClassName, type ClassMigration } from "./classes.js";
import { humanAskHead } from "../shared/human-ask.js";
import { addressed, footerTarget, responseFormatPolicy, roomBubble, withBubbleFooter } from "./message-format.js";
import { procSnapshot as procSnapshotRaw, scanClaudeSessions as scanClaudeSessionsRaw } from "./session-scan.js";
import { createLegacyPaneReaper, parsePanePids } from "./legacy-panes.js";
import { createRelaylessPaneReaper, linuxProcAgeMs } from "./relayless-panes.js";
import { appendReclaimed, createZombiePaneReaper, PANE_FORMAT, parsePaneRows, procStartedAtMs, type BindingRef } from "./zombie-panes.js";
import { SIGIL_SRC, SYSTEM_AUTHOR, SYSTEM_HEAD, headerFrom, mcpToolName, systemHeadRe, webSayHead } from "../shared/brand-ids.js";
import { removeLegacyMcpFiles } from "../shared/session-mcp.js";
import {
  startScheduler,
  promptWantsFreshWizard,
  renderTask,
  sinceOf,
} from "./tasks.js";
import { openTaskRegistry } from "./task-registry.js";
import { type ScheduledDispatchOptions, type ScheduledResult } from "./scheduled-delivery.js";
import { describeTrigger, nextFire, parseTrigger, WHEN_HELP } from "../shared/trigger.js";
import { slugify, uniqueId } from "../shared/task-file.js";
import { forwardPlan, judgeDispatchForward, judgeForward, type Located } from "../shared/forward.js";
import { baseOfKey, bindTagLinker, headed, ownHead, isGroupBase, isInternalKey, keyOf, linkTags, normalizeTag, stripSigil, tagOfKey, uniqueTag, withTagHeader } from "../shared/session-label.js";
import { createBulletinBoard, type BulletinSeen } from "./class-bulletin.js";
import { appendEpisode, bulletinPath, clipForCharter, cwdOfMd, memoryOverflow, overflowNotice, episodePath, inboxPath, mdsOf, proposedCwds, memoryPath, memoryRoot, monitorNotePath, proposeMemory, readMemory, workspaceRootOf, type MemoryScope } from "./wizard-memory.js";
import { startSteward, stewardEnvelope, STEWARD_ID, STEWARD_RUN_MS, STEWARD_TARGET, type RefsOf } from "./memory-steward.js";
import { bareDefersToHost, liveHostOf, replierTargetOf } from "./bare-route.js";
import { chatBaseOf, chatNameOf, chatPolicyOf, listChatNames, peerAddress, type CharterChange, type CharterGuard } from "./chat-name.js";
import { appointedSteward, stewardBindingError, coldStartVerdict, isStewardTarget, localManifestation, markGlobalSteward, STEWARD_KINDS, stewardIdentityOf, stewardRoute, stewardsAt } from "./steward.js";
import { judgeHandoff, handoffNudgeText, type HandoffSeen } from "./handoff-nudge.js";
import { apprenticeOf, ensureApprentice, ensurePatrolTask, handoffLineOf, isApprentice } from "./apprentice.js";
import {
  anchorOf,
  bindWizardStore,
  loadWizardStore,
  migrateIdentities,
  pickName,
  ME_ALIAS,
  reconcileKin,
  wizardStore,
  manifestationOf,
  settleName,
  settleAll,
  backfillBorn,
  sweepUnborn,
  BOOT_ID,
  childrenOf,
  ancestorsOf,
  renderCharter,
  renderLead,
  renderLeadPlaybook,
  rosterL0,
  rosterL1,
  rosterL2,
  rosterLayerOf,
  rosterCensus,
  handoffAt,
  uidShort,
  memoryNudgeAt,
  MEMORY_NUDGE_FLOOR,
  MEMORY_MAX,
  NOTE_MAX,
  referencedTargets,
  slotInUse,
  identityOf as identityOfRec,
  identityWorkspaceOf,
  identityWorkspaceIndex,
  identityEditRefusal,
  instancesOf,
  newInstance,
  leadSettled,
  renameNotice,
  type WizardBrief,
  type WizardRecord,
} from "./wizard.js";
import { faceOf, faceRefusal, faceTargetOf } from "./tool-face.js";
import { activeRows, bindNoticeBox, createNoticeBox, createSeenRing, gcSeen, chatAudience, hears, type Notice, type Subject, type Part, type SeenRow, type TimedSnapRow, type Via } from "./notices.js";
import { cacheTouchMs, cacheTtlSec, contextMaterials, firstStamp, lastContextTokens, lastExchange, lastModel, recentAsks, transcriptTail } from "./peers.js";
import { createBgLostWatch } from "./bg-lost.js";
import { expandHome } from "../shared/paths.js";
import { linkLegacyProjects } from "../shared/project-links.js";
import { tmuxSessionsOurs } from "../shared/tmux-session.js";
import { expandTask, TemplateError, type ExpandedTask } from "../shared/task-template.js";
import { loadJsonMap } from "../shared/json-map-store.js";
import { registerPlanRetiredRoutes, retirePlanJournal } from "./plan-retire.js";
import { registerUserNameRoutes } from "./user-name-http.js";
import { renderReminder } from "../shared/reminder.js";
import { busyOf, createHandoffs, handedOff, handingOff, type Pending as PendingHandoff } from "./handoff.js";
import { coldGateOf, wakeCostOf, decide, occupies, rankCandidates, routeDiagnostics, renderCandidates, signalReasons, tierFor, type RouteRow } from "./route.js";
import { resolveSpawnCwd } from "./spawn-cwd.js";
import { planStepsOf } from "../shared/duty-steps.js";
import { firstSayOf, parseWhen, renderRoomRead, roomKindOf, whoRef, type RoomFact } from "../shared/room-view.js";
import { coldNote, matchRowSearch, planColdScan, renderRowMatches, scanColdRooms } from "../shared/room-search.js";
import { isSingleChatRoom, memberLabel } from "../shared/room-label.js";
import { roomFacts, nameTable } from "./room-facts.js";
import { waitForIdle } from "./wait-idle.js";
import { loadUserNames } from "./user-names.js";
import { createNameAsker } from "./user-name-ask.js";
import { displayUser, humanNamesOf, lastHumanOf, normUserName } from "../shared/user-names.js";
import { humanAliasNames, meDisplayMap, nickOf, scrubNames, withDisplayNames } from "../shared/display-names.js";
import { applyOnboarding, bindSteward, GUIDE_DESC, guideCandidatesOf, renderClassCatalog, guideHandoffOps, guideOf, guideTargetOf, isGuideManifestation, judgeOnboarding, loadOnboardingStore, needsOnboarding, planOnboardBind, renderGuideOpening, renderGuideRetry, renderOnboardingDone, rewriteStewardBindings, setChannelName, type OnboardingBound } from "./onboarding.js";



const retiredOrchestrationField = (body: unknown): string | undefined => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  return ["job", "node", "role", "workflow", "workflowId", "graph", "runId", "detached"]
    .find((key) => Object.prototype.hasOwnProperty.call(body, key));
};

const retiredFieldReason = (field: string): string => field === "detached"
  ? "unsupported field 'detached': collaborative members always belong to the caller's management tree"
  : `unsupported field '${field}': jobs/workflow/graph execution was removed`;

const unsupportedPeerAddressField = (body: unknown): string | undefined => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  if (Object.prototype.hasOwnProperty.call(body, "tag")) return "tag is unsupported; use name";
  if (Object.prototype.hasOwnProperty.call(body, "tags")) return "tags is unsupported; use names";
  return undefined;
};

// 周期 / 后台调用的计时包装 (bg-tasks.ts): session-scan 与 procSnapshot 是 pgrep/lsof/ps 一类的重活。
const scanClaudeSessions: typeof scanClaudeSessionsRaw = bg.wrap("session-scan", scanClaudeSessionsRaw);
const procSnapshot: typeof procSnapshotRaw = bg.wrap("proc-snapshot", procSnapshotRaw);

// pino's file transport is async; without flush, log.fatal before process.exit
// vanishes. Mirror anything fatal to stderr too so launchd's stderr.log captures it.
const fatalExit = (msg: string, extra?: Record<string, unknown>): never => {
  // eslint-disable-next-line no-console
  console.error(`[corps-daemon] FATAL: ${msg}`, extra ?? "");
  process.exit(1);
};

const main = async (): Promise<void> => {
  // 最早处、读配置之前: ~/.wezard → ~/.corps 原子迁移 (留软链; 失败不动数据, 只打一行)。
  { const m = migrateHome(); if (m.status !== "noop") console.warn(SYSTEM_HEAD + "state dir migration:", JSON.stringify(m)); }
  const { config: cfg, sourcePath } = loadConfig();
  // 契约 §7: 旧 chatPolicy 出站门键已废 —— 忽略不拒启动, 但 boot 时 warn 一次。
  // (键名拆开写, 免得代码里再留下这几个词的存量引用。)
  {
    const staleKeys = ["top" + "Only", "spe" + "ech"];
    const stale = Object.entries(cfg.chatPolicy ?? {}).flatMap(([base, p]) =>
      staleKeys.filter((k) => k in (p as object)).map((k) => base + "." + k));
    if (stale.length) console.warn(SYSTEM_HEAD + "配置里还有已废弃的 chatPolicy 旧键 (room 模型已移除, 忽略): " + stale.join(", "));
  }
  // 频道改造 (docs/design/channel-topic-rooms.md): rooms.binding.decideTimeoutMin 已随首触接待删除 —— 同样忽略不拒启动, warn 一次。
  if ("decideTimeoutMin" in ((cfg.rooms?.binding ?? {}) as object))
    console.warn(SYSTEM_HEAD + "配置里还有已废弃的 rooms.binding.decideTimeoutMin (频道帖子每帖一个 room, 没有首触判定, 忽略)");
  const log = makeLogger({
    logFile: cfg.daemon.logFile,
    logLevel: cfg.daemon.logLevel,
    name: "corps-daemon",
    rotate: { maxBytes: cfg.daemon.logMaxMb * 1048576, keep: cfg.daemon.logKeep },
  });
  log.info({ sourcePath, pid: process.pid }, "daemon start");

  // 定时调度器的 `inject` 真正实现, 赋值在 mirror-mode 的大块里 (要用到那里面的
  // wizards / m / notifyChat), 但 startScheduler 在那块外面接线 —— 见文件尾。
  // 记忆整理者的执行体, 同样只有 mirror 模式给得出 —— 赋值见 scheduledTaskInject 旁边。
  // 频道入站的两条接线 (room 块在下面才立起来, 先留引用): 人话落 room / (频道, 帖子, opk?) → 落哪个 topic room
  // (docs/design/channel-topic-rooms.md §3.1)。频道自己没有 room, 「首次见到」只记已知频道名单 (channel.ts)。
  let channelIngest: ((e: ChannelHuman) => void) | undefined;
  let channelRoomFor: ((topicId: string, postId: string, opk?: string) => string) | undefined;
  /** 频道帖子短名: 唤醒尾巴里问「这个 room 该不该请 target 起名」/ 提示渲染后落去重标记 (room 块里回填; 见 channel-post-name.ts)。 */
  let postNameDueFor: ((target: string, room: string) => boolean) | undefined;
  let postNameMark: ((room: string) => void) | undefined;
  /** 普通 room (单聊 / 群聊等) 起名提示: 同一条唤醒尾巴 / 标记接线的判据与落账 (见 room-name-hint.ts)。 */
  let roomNameDueFor: ((target: string, room: string) => boolean) | undefined;
  let roomNameMark: ((room: string) => void) | undefined;
  /** 频道帖子配对落定后的自愈口子 (room 块里回填; 清理配对超时误生的引导幽灵房)。 */
  let channelPairedHook: ((opk: string, topicId: string, postId: string) => void) | undefined;
  /** 自己刚发的新帖 post_id (最近 N 个): channel.ts 的 topic_event 命中就不当人话落行 (!asker 之外的双保险)。 */
  const selfPosts = createSelfPostLog();
  /** 入站源解析 (§4.1): 群源已绑 / 频道帖子 (原生 @ 帧) 这句话落哪本账、谁是接待人。恒等路径 = undefined。 */
  let sourceRouteHook: ((base: string, o?: { bare?: boolean }) => { room: string; target: string; src?: string; post?: string } | undefined) | undefined;
  let stewardRun: ((prompt: string) => Promise<{ ok: boolean; reason?: string }>) | undefined;
  let stewardWiring: { refsOf?: RefsOf; onMerged?: (mds: readonly string[]) => void } = {};
  let scheduledTaskInject:
    | ((target: string, text: string, opts: ScheduledDispatchOptions) => Promise<ScheduledResult>)
    | undefined;

  // Bind the CLI backend registry. `primary` (= defaultCli) drives new-session
  // spawns; `backends` is every installed CLI whose transcript root exists, so
  // sessions from all of them can be mirrored concurrently — each attachment
  // derives its dialect from its own jsonl path. Must run BEFORE any mirror
  // attach / tmux spawn.
  const { primary, backends } = bindCliBackends({ ...cfg.wrc, projectsDirOverride: cfg.wrc.mirror.projectsDir });
  bindCodexStateDir(cfg.daemon.stateDir);
  bindPiStateDir(cfg.daemon.stateDir);
  log.info({ primary: primary.name, bin: primary.bin, backends: backends.map((b) => b.name) }, "cli backends bound");
  // 状态目录迁到 ~/.corps 后, 放在里面的 workspace 真实路径变了, 各 CLI 按真实路径编码的转录目录名跟着变 —— 给旧目录补新名软链,
  // 否则 --resume 旧 sid 找不到转录。每次启动都跑 (cli/corps.sh 可能先迁过); 幂等, 失败只打一行, 不挡启动。codex 的转录不按 cwd 分目录, 不在此列。
  try {
    const r = linkLegacyProjects(backends.filter((b) => b.name !== "codex").map((b) => ({ root: expandHome(b.projectsDir), encode: b.encodeProjectDir })));
    if (r.status === "done" && r.linked.length) log.info({ linked: r.linked.length, sample: r.linked.slice(0, 3).map((l) => l.name) }, "legacy project dirs linked (state dir migration)");
    if (r.status === "done" && r.failed.length) log.warn({ failed: r.failed.length, first: r.failed[0] }, "legacy project dir links failed (旧 workspace 的会话可能 --resume 不到)");
  } catch (e) { log.warn({ err: (e as Error).message }, "legacy project dir links skipped"); }

  // A killed-on-timeout tmux call is the ONLY externally visible symptom of a
  // wedged tmux server, and the exec helper has no logger of its own. Wire it
  // up before anything can spawn a pane.
  setTmuxTimeoutReporter(({ args, timeoutMs }) =>
    log.warn({ args: args.slice(0, 4), timeoutMs }, "tmux command timed out — killed"),
  );

  // 旧版的按会话 MCP 产物: TCP 时代的 session-mcp.json / session-mcp-http.json 不再生成, 这里清掉
  // (http 那份里是口令原文, 留在盘上就是个泄露点)。新产物是 session-mcp-sock.json, 由 spawn 时写。
  const removedMcp = removeLegacyMcpFiles(expandHome(cfg.daemon.stateDir));
  if (removedMcp.length) log.info({ files: removedMcp }, "legacy per-session MCP configs removed");

  // Restore auto-approve windows persisted across daemon restarts —
  // otherwise a `corps reload` silently drops the user's "10min" choice.
  initAutoWindowPersistence(cfg.daemon.stateDir);
  // rolepage 的频道 / 帖子 kind 与归属读时算 (channel-posts), 不落账本; host = 频道绑的身份 (wrc.channel.steward → 领主)。
  // 各 room 现任 host 的身份 (账本里 ord 最小的 wizard → 它的领主); roomStore 在后面才建, 建好后接线。
  let roomHostsOfChannel: (topic: string) => Array<{ identity: string; name: string }> = () => [];
  const hostOfChannel = (topic: string): { identity: string; name: string } | undefined => {
    const store = wizardStore();
    const named = (identity: string, fallback: string): { identity: string; name: string } =>
      ({ identity, name: store?.classes?.get(identity)?.name ?? fallback });
    // ① 频道表绑定 (领主名 → 领主; 不是领主就是普通身份名)。
    const bound = ((cfg.wrc.channel.steward ?? {})[topic] ?? "").trim();
    if (bound) {
      const cls = store?.classes?.byName(bound);
      return { identity: cls?.id ?? bound, name: cls?.name ?? bound };
    }
    // ② 接待口径的有效身份 (chatPolicy 老绑定 / 频道键的默认会话) —— 与实际接待同一判据, 框上不再写「未绑」而 room 里明明有人接待。
    const eff = stewardIdentityOf(cfg, store, channelBaseOf(topic));
    if (eff) return named(eff, store?.all().find((w) => identityOfRec(w) === eff)?.name ?? eff);
    // ③ 表空、接待也没有: 看各 room 现任 host 的领主 (只在这里推断 —— 表一写上就以表为准, 不会随 host 换人闪烁); 取最多的那个。
    const tally = new Map<string, { identity: string; name: string; n: number }>();
    for (const h of roomHostsOfChannel(topic)) tally.set(h.identity, { ...h, n: (tally.get(h.identity)?.n ?? 0) + 1 });
    const top = [...tally.values()].sort((a, b) => b.n - a.n || a.identity.localeCompare(b.identity))[0];
    return top ? { identity: top.identity, name: top.name } : undefined;
  };
  const channelRefWithHost = (room: string): ReturnType<typeof channelRefOf> => {
    const r = channelRefOf(cfg, room);
    const host = r ? hostOfChannel(r.channel) : undefined;
    return r ? { ...r, ...(host ? { host } : {}) } : undefined;
  };
  setChannelRef(channelRefWithHost);
  // Replay tool/approval detail records so reload doesn't lose click-to-detail
  // links from messages already on the user's WeCom timeline.
  initDetailPersistence(cfg.daemon.stateDir, log.child({ mod: "detail" }));
  configureRemoteForward(cfg.daemon.detailRemoteBase, cfg.daemon.detailRemoteToken);
  if (cfg.daemon.tailscaleLink) tailnetIp(); // 预热探测缓存 (后台异步, 失败静默)
  // 必须先于 weixin-port / response-tracker 建好 —— 它们包在 ws.client 外层。
  const ws = startWs(cfg.bot, log);
  // 频道出站补丁必须先于 response-tracker：tracker 会把当时的 sendMessage /
  // replyStream 抓成 orig*，晚装就绕过了频道分支（终句会走成群消息）。
  installChannelTransport(ws.client, log.child({ mod: "channel" }), cfg);
  // 切网 (换 WiFi / VPN 起停) 后原地重建 WS, 等价于自动做了一次 reload 的
  // 联通性部分 — 但保留全部内存态 (pending 长轮询、镜像绑定),
  // 也不依赖 launchd/systemd 的 respawn 策略 (nohup fallback 没有 supervisor)。
  // 命名企微 bot 各有一条长连接, 切网后同样要原地重建 (下面起实例时登记进来)。
  const namedWs: DaemonWs[] = [];
  const netWatch = startNetWatch(log.child({ mod: "net" }), (from, to) => {
    ws.reconnect(`network changed: ${from || "<offline>"} → ${to}`);
    // 已被摘的命名实例不重连 (reconnectLive); 默认 bot 照旧。
    reconnectLive(namedWs, `network changed: ${from || "<offline>"} → ${to}`);
    wx.kick(`network changed → ${to}`);
  });
  // 微信 ClawBot: 每个扫码绑定的微信用户 = 一个群聊 `chat:wx_…`。分流层装在 tracker 里面 (先装) ——
  // tracker 的空消息 gate / last-response 记录照样覆盖微信; 其余模块照旧只认 ws.client。
  // 这里只建状态, 收发要等下面的入站监听全装好 (wx.start)。onBound 用到的 bridge 在下面
  // 才立起来, 绑定只会在开机很久之后发生, 闭包里取得到。
  const wxLog = log.child({ mod: "weixin" });
  // `/wx` 命令与续上的绑定共用的企微出口 (原生 aibot, 不经微信分流)。
  const wxPush = {
    log: wxLog,
    sendWecom: (p: string, md: string): void => void ws.client
      .sendMessage(baseOfKey(p).replace(/^(user|chat|group):/, ""), { msgtype: "markdown", markdown: { content: md } })
      .catch((e: unknown) => wxLog.warn({ to: p, err: errText(e) }, "wx cmd push failed")),
    sendWecomMedia: aibotSendMedia(ws.client, log.child({ mod: "media" })),
  };
  const wx = startWeixin({
    cfg,
    log: wxLog,
    sinkFor: (to) => wecomBindSink(wxPush, to),
    onBound: (acct, name) => makeOnBound({
      cfg, sourcePath, log: wxLog,
      hasSession: (t) => bridge.hasMirrorTarget(t),
      newSession: (t, win) => bridge.newSession(t, win, { silent: true }),
    })(acct, name),
    notifyWecom: (p, md) => void ws.client
      .sendMessage(baseOfKey(p).replace(/^(user|chat|group):/, ""), { msgtype: "markdown", markdown: { content: md } })
      .catch((e: unknown) => wxLog.warn({ to: p, err: errText(e) }, "weixin → wecom notice failed")),
  });
  installWeixinPort(ws.client, wx, wxLog);
  // 审批 / ask / outbound 的「送得到吗」: 微信 chat 看它自己的号, 不看企微长连接。
  bindChatReach((c) => (wx.owns(c) ? wx.live(c) : undefined));
  // Wrap replyStream / replyStreamWithCard before any module sends —
  // last-response tracker enables inbound's `quote` dedup of bot self-replies,
  // and its chat-gate drops header-only pushes (empty messages) daemon-wide.
  // 微信出站不走企微长连接, 不必等它连上。
  // registry 出站 (企微适配器) 不过 tracker: footer / 空消息 gate / 记账 / 等连接由 registry 的 chat-gate 中间件做 (见 outbound.ts),
  // 否则同一条消息会被两层各做一遍。所以在 tracker 包上去**之前**抓下 sendMessage (它已含微信 / 频道分流补丁)。
  const preTrackerSend = ws.client.sendMessage.bind(ws.client);
  const responseTracker = installResponseTracker(ws.client, log.child({ mod: "chat-gate" }), (c) => wx.owns(c),
    (context) => responseFormatPolicy(cfg, context, (target) => chatUrlFor(cfg.daemon, target)));
  // ── Transport registry (corps 阶段 2): 企微 + 微信 (常驻) + 飞书 / Slack (cfg.transports 里配了才注册) ──
  const registry = createTransportRegistry();
  // 飞书话题群容器的项目名 = 群标题: facts 同步拼, 标题异步查, 缓存在这, 见 channel-title.ts。
  const channelTitles = createChannelTitles((id) => registry.of(id)?.roomTitle?.(id) ?? Promise.resolve(undefined));
  bindChannelTitles(channelTitles.get);
  // 适配器要的账本事实 (帖子落哪个 room): room 块建好之后回填, 之前一律「都不存在」(新口径) —— 与 channelRoomFor 的启动竞态同口径。
  let topicFactsReady: Required<TopicRoomFacts> | undefined;
  const topicFacts: TopicRoomFacts = {
    roomOfSource: (src) => topicFactsReady?.roomOfSource(src),
    roomExists: (r) => topicFactsReady?.roomExists(r) ?? false,
    roomKind: (r) => topicFactsReady?.roomKind(r),
  };
  registry.register(createWecomTransport({
    // 只换 sendMessage: 其余 (replyStream / uploadMedia / updateTemplateCard / on / isConnected …) 原样透传给真 client。
    client: new Proxy(ws.client, { get: (t, k) => (k === "sendMessage" ? preTrackerSend : Reflect.get(t, k, t)) }),
    cfg, log: log.child({ mod: "wecom" }), ws,
    // 「已知频道」事实: 存量 `chat:<topic_id>` 与 topic_id 含 `/` 的帖子 room 靠它认出来 (不注入 = 当普通群 / 帖子 room 分家)。
    channels: () => knownChannels(cfg),
    topicFacts,
    // 卡片截断是调用方的事 (审批 / askq / ask 各自按场合先截, mirror 的 brief 卡不截): 适配器一律不截, 与 card-port 过渡期同口径。
    cardLimits: { titleMax: Infinity, subtitleMax: Infinity, buttonMax: Infinity },
  }));
  const inboxDir = expandHome(cfg.wrc.mirror.inboxDir);
  // 微信: 适配器是 wx 的宿主 (manageWx 缺省 true) —— wx.start() / wx.stop() 由 registry.start / stop 承担, 入站监听都装好之后才开收
  // (首轮 getupdates 会立刻带回 reload 期间人发的话, 游标随即前移 —— 早了就是永久丢)。pending: 卡在待决表里才算「还在等人回数字」。
  registry.register(createWeixinTransport({ wx, log: wxLog, pending: (id) => !!getPending(id), inboxDir }));
  // 飞书入站去重表落盘位置: 每个账号一份 (默认账号 feishu-seen.json), 重启后重投的 message_id 不会被当新话再处理。
  const feishuSeenFile = (account?: string): string => join(expandHome(cfg.daemon.stateDir), account ? `feishu-seen.${account}.json` : "feishu-seen.json");
  // 飞书 / Slack: 凭据节在 cfg.transports.* —— 没配就不注册 (of(room) 对它们的 id 前缀自然落空)。
  if (cfg.transports.feishu) registry.register(createFeishuTransport({ cfg: cfg.transports.feishu, log: log.child({ mod: "feishu" }), inboxDir, seenFile: feishuSeenFile() }));
  if (cfg.transports.slack) registry.register(createSlackTransport({ cfg: cfg.transports.slack, log: log.child({ mod: "slack" }), inboxDir }));
  // web: 无条件注册 (总开关关了也在) —— `web:` room 永远不会兜底到默认企微; 它没有入站流, 写入走 daemon/web-chat.ts 的路由。
  // 系统/镜像文本经 registry 发进 web room 时由 webSendHook 落回账本 (room 块建好后赋值)。
  let webSendHook: ((room: string, md: string) => void) | undefined;
  let webCardHook: ((room: string, card: Card) => boolean) | undefined;
  registry.register(createWebTransport({ onSend: (room, md) => webSendHook?.(room, md), onCard: (room, card) => webCardHook?.(room, card) ?? false }));
  // 命名企微 bot (kind:"wecom"): 各自一条长连接 + 一个适配器实例; 起不来 (认证失败 / botId 重复) 只摘该实例, 不 fatalExit。
  const namedWecomPlan = planNamedWecom(cfg);
  for (const [account, why] of namedWecomPlan.rejected) log.error({ account, reason: why }, "wecom account rejected — 不启动该实例");
  for (const [account, bot] of namedWecomPlan.accounts) {
    const n = createNamedWecom(account, bot, { cfg, log: log.child({ mod: "wecom" }), cardLimits: { titleMax: Infinity, subtitleMax: Infinity, buttonMax: Infinity } });
    namedWs.push(n.ws);
    registry.register(n.transport);
  }
  // 命名账号 (cfg.transports.accounts): 同一平台可多个 bot, 按 kind 起适配器实例, 日志 child 带 account。
  for (const [account, acct] of Object.entries(cfg.transports.accounts)) {
    if (acct.kind === "wecom") continue; // 上面已起
    // 日志的 account 字段由适配器自己 child 上 (单一处), 这里只带 mod
    const o = { log: log.child({ mod: acct.kind }), inboxDir, account };
    registry.register(acct.kind === "feishu" ? createFeishuTransport({ ...o, cfg: acct, seenFile: feishuSeenFile(account) }) : createSlackTransport({ ...o, cfg: acct }));
  }
  /** 本机 registry 的卡片出入口 (中枢转发节点的卡也用它)。approval / ask / mirror 用的 cardPort 在节点链路客户端建好之后才定 (见 nodeLink 处)。 */
  const registryCards = cardPortOfRegistry(registry);
  /** 入站句柄属于企微 (或没带句柄 = 老调用方, 按企微帧处理)。room 账本的「流式占位气泡」(frame 记表 + 第一条 re 它的 reply 覆盖) 是企微 stream 窗口的玩法,
   *  别的传输没有这套 —— 它们的人话不挂气泡行, 答复照常发; 只在传输有「正在输入」之类的占位能力时亮一下。 */
  const isWecomHandle = (h?: ReplyHandle): boolean => !h || (h.transport === "wecom" && !isNamedWecom(h));
  /** 只对「open 不落消息」的传输 (caps.placeholder.silent: 微信的正在输入) 亮; 会落一条真消息的 (Slack ⏳) 没人持句柄收口, 一律不开 (飞书的 reaction 记号走 heldWindowOf / bubble-table, 不在这条)。 */
  const typingOn = (h?: ReplyHandle): void => {
    if (h && !isWecomHandle(h)) void openSilentPlaceholder(registry.byId(h.transport, h.account), h);
  };
  /** 这条人话的「处理中」标记该由 daemon 持句柄收口吗? 传输有 `ack` (飞书 reaction: 不发消息) 或声明了 caps.placeholder.hold 且不是静默型 (占位卡)? 是 → 返回该传输的窗口 ms (expires = now + 它); 否 = undefined。
   *  都走 bubble-table.ts 的句柄项; 企微走 frame 表, 微信走 typingOn, Slack 没声明 hold / ack 仍不开。 */
  const heldWindowOf = (h?: ReplyHandle): number | undefined => {
    if (!h || isWecomHandle(h)) return undefined;
    const t = registry.byId(h.transport, h.account);
    if (t?.ack && t.caps.ack) return t.caps.ack.windowMs;
    const ph = t?.caps.placeholder;
    return t?.placeholder && ph?.hold && !ph.silent ? ph.windowMs : undefined;
  };
  registry.use(chatOutboundMiddleware({
    // 命名企微: 署名 / 链接以 room 为 principal (裸 chatid 在两个 bot 之间会撞)
    policy: (chatid, ctx) => ctx?.account && ctx.transport === "wecom"
      ? { url: chatUrlFor(cfg.daemon, baseOfKey(ctx.room)), principal: baseOfKey(ctx.room) }
      : responseFormatPolicy(cfg, { chatid }, (target) => chatUrlFor(cfg.daemon, target)),
    detached: (ctx) => !!ctx.account && ctx.transport === "wecom" && isDetached(registry.byId("wecom", ctx.account)),
    up: (ctx) => ctx?.account && ctx.transport === "wecom" ? (registry.byId("wecom", ctx.account)?.status().up ?? false) : ws.client.isConnected,
    log: log.child({ mod: "chat-gate" }),
    maxBytes: () => cfg.wrc.mirror.chunkBytes,
  }));
  // 包一层会话 sid 轨迹: 绑定只留当前 sid, peek_peer 读旧会话靠它认归属 (删绑定不删轨迹)。
  const mirrorStore = withSidTrail(loadMirrorStore(cfg.wrc.mirror.attachmentsFile), join(dirname(expandHome(cfg.wrc.mirror.attachmentsFile)), "sid-trail.json"), { uidOf: (t) => wizardStore()?.get(t)?.uid, warn: (m) => log.warn(m) });
  // 定时任务表 —— 每条任务是 ~/.corps/tasks/<id>.task.mjs 一份可注入代码的配置
  // (见 shared/task-file.ts)。目录是热加载的: wizard 改完文件不用 reload 守护进程。
  const tasks = await openTaskRegistry(
    log.child({ mod: "tasks" }),
    (added, removed) => log.info({ added, removed }, "task files changed"),
  );
  // Push a plain markdown bubble into a chat. `base` may carry a `#tag` —
  // a tagged key strips down to the same WeCom chatid as its base.
  // 头不走 withTagHeader 的那些 (relay / notify) 正文里的 tag 在这里挂链;
  // 已挂过的 linkTags 认得出, 不会再套一层。
  const chatIdOf = (t: string): string => baseOfKey(t).replace(/^(user|chat|group):/, "");
  /** 一段 markdown 发进 `base` 这个聊天, 返回送出与否。registry 认得出地址的 (企微群 / 单聊 / 帖子) 走 of(room).send ——
   *  footer / 空消息 gate / 记账 / 等连接都在它的 chat-gate 中间件里; 认不出的 (微信 chat:wx_…, 没有适配器) 退回 client (微信分流补丁在它里面)。 */
  /** 经 registry 发一段正文, 把传输的回包 (含发出消息的原生 id) 带回: 代发要拿 id 挂 ack / 当账本行的 ext。没有 registry 地址 → undefined。 */
  const sendViaRegistry = async (base: string, markdown: string): Promise<SendResult | undefined> => {
    const room = baseOfKey(base);
    if (!registry.of(room)?.addrOf(room)) return undefined;
    const r = await registry.send(room, { md: linkTags(base, markdown) });
    if (!r.ok) log.warn({ room, reason: r.reason }, "chat notify failed");
    return r;
  };
  const sendChatText = async (base: string, markdown: string): Promise<boolean> => {
    const room = baseOfKey(base);
    const md = linkTags(base, markdown);
    if (registry.of(room)?.addrOf(room)) return (await sendViaRegistry(base, markdown))?.ok ?? false;
    const chatId = chatIdOf(base);
    try { await ws.client.sendMessage(chatId, { msgtype: "markdown", markdown: { content: md } }); return true; }
    catch (e) { log.warn({ chatId, err: errText(e) }, "chat notify failed"); return false; }
  };
  const notifyChat = (base: string, markdown: string): void => { void sendChatText(base, markdown); };
  let handoffAllowed: (target: string) => boolean = () => false;
  // room 接线 (wiring A/B): mirror 块里建好后回填 —— 入站包装在更外层, 只能这样拿到。
  let roomHub: RoomHub | undefined;
  let roomStateOf: ((id: string) => RoomState | undefined) | undefined;
  /** chat (web 接入点) 的服务端: room 块装好后才有; inbound 的 `/chat` 经它签发 / 作废。 */
  let webChatPort: WebChat | undefined;
  // 中枢侧节点接入 (阶段 2): 入网码表 (与网页登录码是两张表) + nodes.json 登记; 只依赖配置, 不等 room 块。路由在 guarded 定义处注册。
  // 入座 (步骤 3) 要名册与 room 块: 建好后回填; 之前来的 seat.req 如实回「没就绪」。
  let hubSeat: { seat: NonNullable<Parameters<typeof createNodeAttach>[0]["seat"]>; seatsOf: (nodeId: string) => Array<{ uid: string; name: string; rooms: string[] }>; revoke: (nodeId: string) => { left: string[]; kept: string[] };
    preregister?: NonNullable<Parameters<typeof createNodeAttach>[0]["preregister"]>; mentionSeat?: ReturnType<typeof createHubSeat>["mentionSeat"]; decline: ReturnType<typeof createHubSeat>["decline"] } | undefined;
  // 下行 (步骤 4): 中枢的 pull / seen 处理 (room 块里建好回填; 之前来的 pull 回 unknown-type, 节点退避后再拉) 与节点的拉取循环。
  let hubFeed: HubFeed | undefined;
  let nodeDownlink: NodeDownlink | undefined;
  // 上行 (步骤 5): 中枢的 write 处理 ((nodeId, idem) 去重; room 块里回填, 之前来的 write 回 not-ready retry)。
  let hubWrite: HubWrite | undefined;
  // 远端成员忙闲 (中枢侧, 附录 A.7): nodeId → 最近一份 busy 快照 (只在内存; 重启 = 全部未知 = 忙, 等节点下一帧)。
  // remoteUidNode 在名册就绪后接上 (room 块), 之前收到的帧一个 uid 都不认。
  const busyBoard = new Map<string, BusyEntry>();
  let remoteUidNode: ((uid: string) => string | undefined) | undefined;
  // 链路起点取 svr 报的这条连接的 since: 重连前那份快照不算数 (freshReport)。
  const reportOf: ReportOf = (uid, r) => freshReport(busyBoard.get(r.node), uid, Date.now(), r.linkUp ? nodeAttach.statusView().links.find((l) => l.nodeId === r.node)?.since : undefined);
  const nodeAttach = createNodeAttach({
    cfg: () => cfg, log: log.child({ mod: "nodes" }),
    notify: (issuer, md) => {
      const room = dmRoomOfUser(issuer.human);
      void registry.send(room, { md })
        .then((r) => { if (!r.ok) log.warn({ mod: "nodes", room, reason: (r as { reason?: string }).reason }, "nodes: 单聊知会发不出"); })
        .catch((e: unknown) => log.warn({ mod: "nodes", room, err: errText(e) }, "nodes: 单聊知会发不出"));
    },
    seat: (req, node) => hubSeat ? hubSeat.seat(req, node) : { ok: false, uid: req.uid, room: req.room, code: "not-seatable", reason: "中枢的名册 / room 还没就绪, 稍后重试" },
    // hello ack 的 seats: 下行的入座缓存 (不全量扫) 就位后用它, 之前退回全量扫。节点只认 rows 里的 seats (以它判中枢新老)。
    seatsOf: (nodeId) => hubFeed?.seatTable(nodeId) ?? hubSeat?.seatsOf(nodeId) ?? [],
    decline: (d, node) => hubSeat?.decline(d, node),
    // §8.9-1 预登记: 名册没就绪时回空 (不动标记), 节点下次 hello 再报。
    preregister: (entries, avoid, node) => hubSeat?.preregister?.(entries, avoid, node) ?? [],
    feed: () => hubFeed,
    write: () => hubWrite?.write,
    cards: () => hubCards,
    busy: (nodeId, f) => {
      const e = busyEntryOf(f, nodeId, (u) => remoteUidNode?.(u), Date.now()); // 只收本节点的远端成员
      busyBoard.set(nodeId, e);
      return { type: "ack", n: Object.keys(e.uids).length }; // n 少于节点发的条数 = 节点下一拍重报
    },
    // 撤销 (步骤 8): 忙闲快照清掉; 远端成员离座 / 收 duty / 删记录 (room 块没就绪时只清快照, 再 revoke 一次补)。
    revoked: (nodeId) => { busyBoard.delete(nodeId); hubSeat?.revoke(nodeId); hubCards.forget(nodeId); },
  });
  // 节点侧链路客户端 (阶段 2): 有 <stateDir>/node-link.json (corps attach 写) 就外拨中枢 svr; 没有 = off, 什么都不做。
  // helloExtra / onHelloAck (§8.9-1 预登记): 每次 hello 现读 daemon.nodeLink.autoSeat; nodeSeat 在下面建好 (hello 总在 WS open 之后, 晚于它)。
  const nodeLink = createNodeLinkClient({ cfg: () => cfg, log: log.child({ mod: "node-link" }), version: packageVersion(), helloCursors: (hubId) => nodeDownlink?.cursors(hubId) ?? {},
    helloExtra: () => nodeSeat.helloSeatable(cfg.daemon.nodeLink.autoSeat),
    onHelloAck: (ack) => { const renamed = nodeSeat.applySeatable(ack.seatable); if (renamed.length) log.info({ mod: "node-link", renamed }, "node link: 按中枢定名就地改名 (预登记)"); } });
  // 节点上行队列 (步骤 5): write 与 seen 都先落 <stateDir>/node-outbox.jsonl 再发, 回答才删; 没有链路时只是空队列 + 2s 一看内存状态。
  const nodeUplink = createUplink({ link: nodeLink, outbox: openOutbox(cfg.daemon.stateDir, log.child({ mod: "node-link" })), log: log.child({ mod: "node-link" }),
    hubIdOf: () => readNodeLink(cfg.daemon.stateDir)?.conf.hubId });
  nodeUplink.start();
  // 审批中转 (步骤 7): 节点没配 bot 且接着中枢 = 卡经链路交中枢 bot 发到主人单聊, 点击经 card.pull 回来; 否则原样走本机 registry。
  // 点击处理器 (onCardAction) 在下面才建, 这里给取值函数。
  let onCardActionRef: ((a: CardAction) => Promise<void>) | undefined;
  const nodeCards = createNodeCards({ link: nodeLink, act: () => onCardActionRef, log: log.child({ mod: "node-link" }) });
  /** 卡片出入口 (发卡 / 改卡 / 回话 / 可达): approval / ask / mirror 共用。 */
  const cardPort = cardPortWithRelay(registryCards, nodeCards.port, () => !hasOwnBot(cfg) && nodeLink.status().state !== "off");
  // 中枢侧: 节点转来的卡发到节点主人的单聊 (主人按 nodes.json), 转发卡的点击由它截走、过闸、转给节点。
  // 同机实测 (临时中枢没有真 IM): 设了 DEV_CARD_CAPTURE 就把转发卡记进文件, 点击由 POST /node/dev/card-click 注入。线上不设。
  const devCardCapture = envOf(ENV.DEV_CARD_CAPTURE);
  const hubCards = createHubCards({
    cards: devCardCapture ? captureCardPort(devCardCapture) : registryCards, cfg, log: log.child({ mod: "nodes" }),
    nodeOf: (nodeId) => { const n = nodeAttach.nodes().find((x) => x.nodeId === nodeId && x.revokedAt === undefined); return n ? { owner: n.owner, label: n.label } : undefined; },
    linked: (nodeId) => nodeAttach.statusView().links.some((l) => l.nodeId === nodeId),
  });
  /** 上行 write 的 HTTP 调用方还在等回答的 idem (15s 内): 回答交给它; 不在这里 (已回 202 / 节点重启过) 的失败由 room 块里的监听叫醒作者。 */
  const uplinkAwaited = new Set<string>();
  /** 上行失败提醒没落下的次数 (作者没有可写的本地 room 等): 进 /status 的 nodeLink.uplink.noticeDropped。 */
  const uplinkNotice = { dropped: 0 };
  /** `/status` 的节点两段: nodeLink = 本机作为节点外拨的状态, nodes = 本机作为中枢的登记数与在线链路 (svr 报来的)。 */
  const nodeStatus = (): Record<string, unknown> => ({ nodeLink: { ...nodeLink.status(), ...(nodeDownlink ? { downlink: nodeDownlink.status() } : {}), uplink: { ...nodeUplink.status(), ...(uplinkNotice.dropped ? { noticeDropped: uplinkNotice.dropped } : {}) }, cards: nodeCards.status() }, nodes: { ...nodeAttach.statusView(), cards: hubCards.status(), ...(busyBoard.size ? { busy: Object.fromEntries([...busyBoard].map(([k, v]) => [k, v])) } : {}), ...(hubFeed ? { pulling: hubFeed.waiting(), ...(hubFeed.oversize() ? { oversizeOps: hubFeed.oversize() } : {}) } : {}) } });
  let roomIdsOf: (() => string[]) | undefined;
  let rememberBubble: ((msgid: string, frame: unknown, expires: number) => void) | undefined;
  /** 落行后给人话挂一张持句柄的占位卡 (room 块里回填; 见 heldWindowOf)。 */
  let hangBubble: ((a: { msgid: string; room: string; row: string; handle: ReplyHandle; principal: string; expires: number; ledger?: string }) => void) | undefined;
  let ensureRoom: ((room: string, routed: string) => string) | undefined;
  /** mirror 轮终回调 (bridge 创建早于 room 块, 这里先挂口)。 */
  let roomTurnEnd: (target: string) => void = () => undefined;
  /** 注入头 #hash8 → room 全 id (mirror 的 turn-opening 回读用; room 块里回填)。 */
  let roomOfHashHook: (hash: string) => string | undefined = () => undefined;
  /** 同群归属 (多账号契约 §4): 账本就绪后接上, 之前 = 没有主人 (放行)。 */
  let chatOwnerHook: (nativeKey: string, alive?: (account: string) => boolean) => string | undefined = () => undefined;
  /** room 泵注入成功的 touch (看门狗活动时钟; 同上, room 块里回填)。 */
  let roomActivityTouch: (target: string) => void = () => undefined;
  /** 这个源 (人话行的发生源) 的答复是否只能落进频道评论区。那些源上不开占位气泡 ——
   *  覆盖是它唯一的收口路径, 而帖子 / 频道 room 一律不许覆盖 (见 mayCoverPlaceholder)。
   *  缺省 false = room 块装上之前照旧挂 (竞态窗口里宁可多挂, 不挡人话)。 */
  let topicSourceHook: (source: string) => boolean = () => false;
  /** 泵投递拿到 gone 后的冷启动 (房间块里回填; 见 coldStartSession)。 */
  let coldStartSession: ((uid: string, target: string) => Promise<"started" | "birthing" | "declined">) | undefined;
  /** 新群引导在 room 模型里的两个接线点 (见 inbound.ts InboundOpts): room 块里回填 —— 只有它持有 hub。 */
  let guideInboundHook: InboundOpts["guideInbound"];
  let guideSettleHook: InboundOpts["guideSettle"];
  let setNoticeHook: InboundOpts["setNotice"];
  let newSessionNoteHook: InboundOpts["afterNew"];
  // 用户自设的名字 (id → name): /me 与引导的 onboard_bind userName 写, 房账本渲染 / rolepage 事实读。
  const userNames = loadUserNames(cfg.daemon.stateDir);
  // 没昵称的人头一次说话时, 往他与 bot 的私聊发一次性提示 (不进群、不唤醒成员; 问过落盘)。
  const nameAsker = createNameAsker({ stateDir: cfg.daemon.stateDir, names: userNames, registry, log });
  let getNoticeHook: InboundOpts["getNotice"];
  /** 引导在途状态 (onboarding.json): inbound 与 /onboarding/bind 共用这一份, 不各读各的盘。 */
  const onboarding = loadOnboardingStore(cfg);

  const bridge = startMirror({ cfg, log: log.child({ mod: "mirror" }), transports: registry, cards: cardPort, store: mirrorStore, identityWorkspace: (t) => identityWorkspaceOf(wizardStore(), t), isGuide: (t) => isGuideManifestation(wizardStore()?.get(t)),
    identity: { birthTokenOf: (t) => wizardStore()?.get(t)?.birthToken, manifestationOf: (name, base) => manifestationOf(wizardStore(), name, base), has: (t) => !!wizardStore()?.get(t), targets: () => wizardStore()?.all().map((w) => w.target) ?? [], targetOfName: (n) => wizardStore()?.byName(n)?.target },
    approvalFlows: { hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow, hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow },
    roomOfHash: (h) => roomOfHashHook(h),
    driverFacts: driverFactsFrom(cfg, wizardStore),
    // 轮终事件 (wiring C): mirror tail 的非 soft turn_end → room 的 F-1 轮界。
    onTurnEnd: (target) => { roomTurnEnd(target); } });
  // 群里每个 `.name` 都挂它的 rolepage (见 session-label 的 TagLinker)。正文提及
  // 只认真有其人的 —— 随手写的 `.gitignore` 不该变成一个开在空栏上的链接。
  const known = (t: string): boolean => bridge.chatTargets(t).includes(t);
  // 名册在下面的 mirror 块里才绑 (bindWizardStore) —— 这里全走 wizardStore() 惰性取。
  // 人面显示名 (me 分身 `me-<昵称>`): 现算 (昵称随时会改), me 分身很少, 全表扫一遍够便宜。
  const shownMeMap = (): ReadonlyMap<string, string> => meDisplayMap(wizardStore()?.all() ?? [], userNames.table());
  const shownMeOf = (t: string): string | undefined => shownMeMap().get(t);
  const shownTargetOf = (name: string): string | undefined => {
    const k = name.replace(/^\./, "").toLowerCase();
    return [...shownMeMap()].find(([, shown]) => shown.toLowerCase() === k)?.[0];
  };
  bindTagLinker({
    targetOfUrl: (url) => footerTarget(url, detailRoots(cfg.daemon), known),
    urlOf: (t) => chatUrlFor(cfg.daemon, t),
    urlsOf: (t) => chatUrlsFor(cfg.daemon, t),
    // 注册名优先; 认不出再按人面显示名 (me 分身 `me-<昵称>`) 找回 —— 头里写的是显示名, 反解 / 去重 / 引用路由都得回到同一个 target。
    resolve: (name, from) => {
      const t = wizardStore()?.byName(name)?.target ?? shownTargetOf(name);
      return t && known(t) ? t : undefined;
    },
    nameOf: (t) => settleName(wizardStore(), chatNameOf(cfg, t), t),
    shownOf: (t) => shownMeOf(t),
    voiceOf: (t) => wizardStore()?.get(t)?.voiceOf,
    tierOf: (t) => wizardStore()?.get(t)?.tier,
  });
  // 人话也过交接的闸 (见 handoff.ts): 交接期间说的话进新会话, 不被旧会话带走、也不在
  // 重开的空档里 resume 回旧 sid。
  // 宪章守卫 (见「改配置会不会动到宪章」): 要等下面宪章渲染那一块立起来才有; 之前 (启动时那次自动补名) 只写不比对。
  let guardCharter: CharterGuard = (write) => ({ r: write(), note: Promise.resolve("") });
  // 首次授权暗号 (docs/guides/claim.md): 每个接入层实例各一条 (web 不是 IM 接入层: 没有自己的名单, 不认领); 名单为空又没配暗号的实例 (企微 / 飞书 / Slack / 命名账号) 此刻各生成一条, 只在 secrets.json 与这行启动日志里出现一次。
  const claims = createClaimGuard(cfg);
  const claimLog = log.child({ mod: "claim" });
  const madeClaims = claims.ensurePhrases(registry.all().filter((t) => t.id !== "weixin" && t.id !== "web").map((t) => ({ transport: t.id, ...(t.account ? { account: t.account } : {}) })));
  for (const [key, phrase] of Object.entries(madeClaims)) claimLog.warn({ instance: key }, `首次授权暗号 (一次性, 已写入 secrets.json 的 claim.phrases.${key}): 在该接入层上 **单聊** 发给机器人: ${phrase}`);
  if (claims.armedKeys().length) claimLog.info({ instances: claims.armedKeys() }, "claim armed (暗号见 secrets.json / 配置的 claim.phrases)");
  // 两扇门 (见 inbound.ts InboundBridge): slash 是会话控制 (/new /clear ...), 不落账本, 照旧直接进 pane; 其余人话走 humanLine。
  const slash = async (a: MirrorDispatchArgs): Promise<void> => { await handedOff(a.principal); await bridge.dispatch(a); };
  const humanLine = async (a: MirrorDispatchArgs): Promise<void> => {
    // 人话进 room 账本 (wiring B): 绑定 room = 本聊天的 base principal, 原样作 room id (契约 §1)。
    // room 块还没装上 (启动竞态) 或落行被拒 → 退回老路径, 人话不能丢。
    const author: Who = { kind: "human", id: String(a.speaker ?? "").replace(/^user:/, "") };
    // 人点名远端成员 (`.foo` 解析到 `node:<nodeId>/<uid>`): 它已入座本 room = 照常开账, 经下行由节点 pump 唤醒 (步骤 5);
    // 没入座 = 点名不算数 —— 不拉它进 room (那会绕过 seat 的准入, 且 §8 决定 5: 群里点名拉远端成员推后)、不开账,
    // 这句按没点名处理 (交给本群 host / 领主), 再落一行系统提示告诉人为什么。两种都不让它当新 room 的 founder / 卡头 / 冷启动对象。
    const namedRec = wizardStore()?.get(a.principal);
    const seatedHere = !!namedRec?.node && !!namedRec.uid && !!roomStateOf?.(baseOfKey(a.channel!))?.members.has(whoKey({ kind: "wizard", id: namedRec.uid }));
    // 无感入座 (§8.9-2): 主人本人点名自己节点上 seatable 的成员 = 在**落这行之前**同步入座 (join + 系统行), 这行随后按已入座走 ——
    // row.wake 在 append 时由 judge 算, 先入座这行才叫得醒它。判定见 mentionSeatVerdict; 不成立照旧落 REMOTE_MENTION_NOTE。
    // 落点本来就退回 base (mentionRoute 对远端成员), 先 ensureRoom(base, base) 与下面那次等价 —— 第一次在单聊里点名时 room 还没开。
    const autoSeated = !!namedRec?.node && !!namedRec.uid && !seatedHere && !!hubSeat?.mentionSeat && (() => {
      const base = baseOfKey(a.channel!);
      try {
        ensureRoom?.(base, base);
        return hubSeat.mentionSeat({ room: base, uid: namedRec.uid!, author, ...(a.named !== undefined ? { named: a.named } : {}) });
      } catch (e) { log.warn({ mod: "nodes", room: base, err: errText(e) }, "nodes: 主人点名自动入座失败, 按没入座处理"); return false; } // 人话不能丢
    })();
    const { principal, routed, remote: remoteNamed } = mentionRoute(namedRec, a.principal, baseOfKey(a.channel!), seatedHere || autoSeated);
    // .me 分流 (人 2026-11-24 拍板): 路由到说话人自己的克隆 (kind "me") → 这句人话不落
    // 发生地 room, 落他的私有 me-room (幂等开房, me/人入座)。发生地零行: 不 ensureRoom、
    // monitor/host 看不见、不耗发生地预算; duty 开在 me 名下 (host 槽位 —— me 是唯一 wizard
    // 成员), 占位气泡照开在发生地 (回发由 roomMirror 的 me 分支覆盖它)。
    const meRoom = routed?.kind === "me" && author.id
      ? ensureMeRoom({ state: (r) => roomStateOf?.(r), write: (r, ops) => { roomHub?.write(r, ops); }, meUid: () => routed.uid }, author.id)
      : undefined;
    const room = meRoom ?? (ensureRoom ? ensureRoom(baseOfKey(a.channel!), principal) : baseOfKey(a.channel!));
    // .me 的「发生地」: 他说这句话的 room (所有平台都记在行的 src 上 —— 唤醒头带出, me 要上文先 room_read 它; 出站也按它选路)。
    // 频道 / 帖子自带的 a.src 优先; 占位卡开在发生地, 账 (rowOpen) 仍查 me-room (bubble-table 的 ledger)。
    const meSrc = meRoom ? (a.src ?? baseOfKey(a.channel!)) : undefined;
    // 点名 (.name 路由到别的 wizard): 先拉进 room (via mention), duty 开给它;
    // 领主接待轮 (routed 就是 host) 不点名 → duty 按 §2 落 host。
    let to: Who[] | undefined;
    if (routed?.uid && roomStateOf) {
      const w: Who = { kind: "wizard", id: routed.uid };
      let st = roomStateOf(room);
      // 人没点名且 room 已有 live host: 这句交给 host (wake 规则), 不把不在 room 的 routed (退群的接待人) 拉回来。
      const defer = bareDefersToHost({ named: a.named, state: st, routed: w,
        hostLive: !!liveHostOf(st, (uid) => { const r = wizardStore()?.byUid(uid); return r ? { target: r.target, guide: isGuideManifestation(r) } : undefined; }) });
      if (!defer) {
        if (st && !st.members.has(whoKey(w))) {
          roomHub?.write(room, [{ op: "join", at: Date.now(), room, who: w, ord: st.nextOrd, via: "mention", by: author }]);
          st = roomStateOf(room);
        }
        if (st && !sameWho(roomHost(st), w)) to = [w];
      }
    }
    // 图片以 @path 文本随行 (codebuddy 的唯一通道), 账本行同时记 files。
    // 账本行只存人的原话 (rawText): prompt 里为引用加的块不进正文 —— rolepage 与之后每次
    // room_read / wake 都按行正文复读, 引用 (尤其频道帖子摘要) 进正文等于反复抄整帖。
    const baseText = a.rawText ?? a.text;
    const text = baseText + (a.images?.length ? "\n" + a.images.map((p) => "@" + p).join(" ") : "");
    const streamId = String(a.streamId ?? "");
    // 频道 @ 的两路入站去重: 同一条人话的原生帧与 topic_at_bot 事件 msgid 不同, 可能一先一后到
    // (原生帧实测晚 3–11s)。另一路已经落了行 (兜底行/原生行) 就跳过这次落行, 只消费配对项;
    // 配对是 1:1 的, 连续两条同样的真话仍各落一行。
    const fromChannel = ((a.frame as { body?: { compat_info?: { source?: string } } } | undefined)?.body?.compat_info?.source ?? "") === "channel";
    if (fromChannel && dedupNativeChannelFrame({ room, author: author.id, text: baseText, msgid: streamId })) {
      log.info({ mod: "room", room, author: author.id, msgid: streamId }, "room: 频道两路去重 — 迟到的原生帧已有兜底行, 跳过重复落行");
      return;
    }
    const expires = Date.now() + 6 * 60_000;
    // 占位气泡: frame 记表 (reload 后也能收口), 先挂 loading; 第一条 re 它的 reply 覆盖 (§3a)。
    // 帖子 / 频道 room 不挂: 它们的答复只能落评论区 (send_reply), 覆盖路径被禁 —— 挂了就永远
    // 没人收口, 企微里留一条不消失的「…」(2026-12-05 人报)。
    const wecomBubble = !topicSourceHook(a.src ?? a.channel ?? room) && isWecomHandle(a.handle);
    // 飞书这类「卡」: 句柄由 bubble-table 持, 落行成功后才开 (没落进账本的话没人答, 不该挂一张永远转圈的卡)
    const heldMs = wecomBubble ? undefined : heldWindowOf(a.handle);
    const cardExpires = heldMs ? Date.now() + heldMs : expires;
    const placeholder = wecomBubble || heldMs !== undefined;
    if (wecomBubble) {
      rememberBubble?.(streamId, a.frame, expires);
      if (a.frame && streamId) void ws.client.replyStream(a.frame, streamId, withTagHeader(principal, "…"), false).catch(() => undefined);
    } else if (heldMs === undefined) typingOn(a.handle);
    // 引用了哪一行 → re: 人话关账只关被引用的那条 (对不上就不带 re, 关它在本 room 名下全部的账, 见 humanCloses)。
    // 帖子 room 的 quote 是整帖正文 (含全部历史评论), 不是被回复的那一条 —— quotedRowIds 对它直接返回 []。
    const st = roomStateOf?.(room);
    const re = st && a.quoted ? quotedRowIds(st, a.quoted, author) : [];
    const v = roomHub?.append(room, { author, kind: "say", text, origin: "inbound", ext: streamId,
      ...(placeholder ? { bubble: { stream: streamId, expires: cardExpires } } : {}), ...(re.length ? { re } : {}),
      ...(a.images?.length ? { files: a.images.map((p) => ({ path: p, kind: kindOf(p), name: basename(p) })) } : {}),
      ...(to?.length ? { to } : {}), ...(a.mentionBot ? { mention: "bot" as const } : {}), ...(a.atOthers?.length ? { atOthers: a.atOthers } : {}),
      ...(meSrc ? { src: meSrc } : a.src ? { src: a.src } : {}), ...(a.post ? { post: a.post } : {}) });
    if (!v || !v.ok) {
      // 被拒不回退旧路径 (wiring C): 按 verdict 原因回一行系统提示 —— 人话不能丢, 也不能绕过账本。
      const reason = v ? v.reason : "room 接线还没就绪 (启动竞态), 稍后再发一句";
      log.warn({ mod: "room", room, reason }, "room: 人话落行被拒");
      const refusal = withTagHeader(principal, SYSTEM_HEAD + "这句没能进账本: " + reason);
      // 提示回到人话的来源 room: 落账的 room 可能是没有传输的 (me-room 等), 那就退到发话的聊天 (a.channel)。
      if (!isWecomHandle(a.handle)) void registry.send(registry.of(room) ? room : (a.channel && registry.of(a.channel) ? a.channel : room), { md: refusal }).catch(() => undefined);
      else if (a.frame && a.streamId) void ws.client.replyStream(a.frame, a.streamId, refusal, true).catch(() => undefined);
      return;
    }
    // 卡头 / 冷启动的对象 = 真会回话的人 (点名者 > host > 接待人), 不是入站路由出的 a.principal:
    // 话题 room 里接待人可能是已退群的分身, 而 bareDefersToHost 已把这句交给 host。
    const replier = replierTargetOf({ to, host: (() => { const s = roomStateOf?.(room); return s ? roomHost(s) : undefined; })(),
      targetOf: (uid) => wizardStore()?.byUid(uid)?.target, fallback: principal });
    if (heldMs !== undefined && a.handle && !v.duplicate) hangBubble?.({ msgid: streamId, room: meSrc ?? room, row: v.row.id, handle: a.handle, principal: replier, expires: cardExpires, ...(meSrc ? { ledger: room } : {}) });
    if (remoteNamed && !v.duplicate) roomHub?.systemSay(room, { text: SYSTEM_HEAD + REMOTE_MENTION_NOTE(remoteNamed.name) });
    if (fromChannel) noteNativeRow({ room, author: author.id, text: baseText, msgid: streamId });
    // 冷目标 (会话还没起): pump 贴不进没有绑定的 pane, 先起一个; pump 30s 重 kick 会接上。
    // 远端成员 (node:<nodeId>/<uid>) 不在本机起: 它的 pane 在节点上, 唤醒经下行。
    if (!isNodeTarget(replier) && !bridge.hasMirrorTarget(replier)) {
      const store = wizardStore();
      if (store) void bridge.newSession(replier, settleName(store, chatNameOf(cfg, replier), replier) || replier, { silent: true })
        .catch(() => undefined);
    }
  };
  const inboundPort = installInboundRouter(ws.client, cfg, log, { ...inboundViewOf(bridge), humanLine, slash }, sourcePath, (w, c) => guardCharter(w, c), { claims, onboarding, viaSink: true, transports: registry, chatOwnerOf: (k, alive) => chatOwnerHook(k, alive),
    sourceRoute: (base, o) => sourceRouteHook?.(base, o),
    channelRoom: (base) => { const r = postRefOf(cfg, base); return r?.post ? channelRoomFor?.(r.channel, r.post, base) : undefined; },
    guideInbound: (a) => (guideInboundHook ? guideInboundHook(a) : Promise.resolve({ ok: false, reason: "room 接线还没就绪" })),
    guideSettle: (base, bound) => (guideSettleHook ? guideSettleHook(base, bound) : false),
    getNotice: (base) => (getNoticeHook ? getNoticeHook(base) : undefined),
    setNotice: (base, text, by) => (setNoticeHook ? setNoticeHook(base, text, by) : { ok: false, reason: "room 接线还没就绪, 稍后再试" }),
    userNames,
    nodeAttach: {
      allowed: (i) => nodeAttach.allowed(i),
      code: (i) => { const r = nodeAttach.issue(i); return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.reason }; },
    },
    webChat: {
      code: (i) => {
        const r = webChatPort?.issue(i) ?? ({ ok: false, status: 503, reason: "web 接入点还没就绪, 稍后再试" } as const);
        return r.ok ? { ok: true, text: receiptFor(r, webCfgOf(cfg).linkCode) } : { ok: false, reason: r.reason };
      },
      logout: (i) => webChatPort?.revokeAll(i) ?? 0,
    },
    askUserName: nameAsker.observe,
    afterNew: (who) => newSessionNoteHook?.(who),
  });
  // 频道（topic）事件层：接在 inbound 之后，让频道消息复用同一套 gate / route / mirror。
  installChannelEvents(ws.client, cfg, log.child({ mod: "channel" }), {
    selfPost: (p) => selfPosts.has(p),
    paired: (opk, topicId, postId) => channelPairedHook?.(opk, topicId, postId),
    ingest: (e) => (channelIngest ? channelIngest(e) : log.warn({ room: e.room, msgid: e.msgid }, "channel: room wiring not ready, 人话没落账本")),
    roomFor: (t, p, opk) => (channelRoomFor ? channelRoomFor(t, p, opk) : topicRoomOf({ cfg, topic: t, post: p, ...(opk ? { opk } : {}), roomOfSource: () => undefined, roomExists: () => false })),
  });
  // 入站: 企微帧经适配器 humanLineOf 归一成 HumanLine → sink → inbound 的各路 gate / route / 落 room。必须在 inbound / 频道事件都装好之后才订阅
  // (installInboundRouter 的 `message` 诊断监听先于适配器的订阅 → 「rx frame」日志与 noteNativeChannelFrame 仍先于分发)。
  // approval click → finalize 当前 liveStream, 后续 tool/text 落到 standalone。
  // 规则 2: 用户点击授权那一刻就是"上一段对话"的边界, 截断 stream 让授权后的
  // 工作单独成块, 比让 stream 一直长到下一个 inbound / hardTimer 更清晰。
  const onApproved = (sid: string): void => bridge.terminateLiveStream(sid);
  // 点击三路并列, 各自只认自己的 key (不认的直接 return): 审批 / ask / mirror (工具详情、codex hook 审查卡)。
  // 企微点击后改卡只有 5s 窗口: 这里不 await 任何慢操作 —— 三个处理器同步起跑, updateCard 在各自第一个 await 之内发出。
  // 三条用同一个 cfg 对象 (approvers 名单每次现读, 热配置改一处三处同时生效)。
  const approvalAction = makeApprovalActionHandler({ cards: cardPort, log: log.child({ mod: "approval" }), cfg, onApproved });
  const askAction = makeAskActionHandler({ cards: cardPort, log: log.child({ mod: "ask" }), cfg });
  // 返回 promise = 三路都收口 (失败已各自记日志, 不外抛): 飞书靠它判断「没人要改卡」好早点回空响应; 企微 / 微信 / Slack 忽略返回值, 行为不变。
  const onCardAction = (a: CardAction): Promise<void> => {
    log.info({ mod: "transport", transport: a.transport, ...(a.account ? { account: a.account } : {}), card: a.card, key: a.key, actor: a.actor }, "card action");
    // 中枢: 节点转来的卡 (id `nr-<nodeId>-…`) 的点击只归节点, 本机三路处理器不碰 (它们的 pending 里没有这张卡)。
    if (hubCards.owns(a)) return hubCards.click(a).catch((e: unknown) => log.warn({ mod: "nodes", err: errText(e) }, "relay card click failed"));
    return Promise.all([
      approvalAction(a).catch((e: unknown) => log.warn({ mod: "approval", err: errText(e) }, "card action handler failed")),
      askAction(a).catch((e: unknown) => log.warn({ mod: "ask", err: errText(e) }, "ask action handler failed")),
      bridge.onCardAction(a).catch((e: unknown) => log.warn({ mod: "mirror", err: errText(e), key: a.key }, "mirror card action failed")),
    ]).then(() => undefined);
  };
  onCardActionRef = onCardAction;
  nodeCards.start();
  const onWecomFatal = detachOnFatal(registry, log.child({ mod: "wecom" }));
  const inboundSink: InboundSink = {
    message: (l) => inboundPort.message(l),
    action: onCardAction,
    lifecycle: (e) => {
      log.info({ mod: "transport", transport: e.transport, ...(e.account ? { account: e.account } : {}), state: e.state, ...(e.reason ? { reason: e.reason } : {}) }, "transport lifecycle");
      onWecomFatal(e);
    },
  };
  // 两段起: 企微现在就订阅 (WS 事件没人听就丢, 不能晚); 微信 / 飞书 / Slack 等全部路由 + room 块都就绪后再开收 (见 `await ws.ready` 前那一处),
  // 且都不 await —— 飞书 botInfo + 长连接、Slack authTest + socket 要等网络, 不该挡住后面路由的注册。
  await registry.start(inboundSink, { only: ["wecom"] });
  // Route approval cards to the WeCom chat bound to the requesting session.
  // — the chat this session's pane is attached to. Falls back to
  // cfg.approval.approvers / cfg.defaultChat when nothing is bound.
  const getMirrorTarget = (sid: string): string | undefined => bridge.targetForSession(sid);
  // 卡片跟着本轮频道走 (只对 web 接入点生效, 其他传输保持原行为): 本轮发生在 web 1:1 room 时, 审批卡落到那个 web room
  // 由 web 传输写成账本 card op; 其余情况仍回 mirror target 的聊天 (roomOf 回落 key 原样)。
  bindCardChannel((key) => {
    const ch = bridge.currentChannel(key);
    return ch && isWebRoom(ch) ? ch : key;
  });
  // Pre-card barrier: drain pending mirror text/tool markdown for this session
  // and await its FIFO so vote/approval cards never overtake the "thinking" bubble.
  const flushBeforeCard = (sid: string, expect?: { toolName: string; toolInput: unknown }): Promise<void> =>
    bridge.flushBeforeCard(sid, expect);
  // `.claude/**` 写守卫要用的四个 pane 原语。cancel/tell 复用现成的 target 级方法
  // (先 sessionId → target 再调), 只有 hasPane / answerNativeModal 是 pane 级新增。
  const nativeModal = {
    hasPane: (sid: string): boolean => bridge.hasLivePane(sid),
    answer: (sid: string, opts: { waitMs: number }) => bridge.answerNativeModal(sid, opts),
    cancel: async (sid: string): Promise<{ ok: boolean; reason?: string }> => {
      const t = bridge.targetForSession(sid);
      return t ? await bridge.interruptPane(t) : { ok: false, reason: "no mirror target for session" };
    },
    // 告知那一句接着被取消的那一轮说: 频道照它的走 —— 不带频道就等于在 home 群里开口。
    tell: async (sid: string, text: string): Promise<{ ok: boolean; reason?: string }> => {
      const t = bridge.targetForSession(sid);
      return t ? await bridge.injectText(t, text, { channel: bridge.currentChannel(t) }) : { ok: false, reason: "no mirror target for session" };
    },
  };
  // room 模型的 /status 增量 (修复单 §4): startHttp 在 room 模块之前起, 用可改写的 holder 接。
  const roomStatusRef = { get: (): Record<string, unknown> => ({}) };
  // 视图口的结局定了才知道链接根: 实际口 (可能是配置口 +N) 给 detail.ts; 一个 base 都没有又没起来 = 链接全是死链,
  // 那就不发链接 (裸头), 在这里说一次为什么。
  const onView = (port: number | null): void => {
    setViewPort(port);
    if (linksDead(publicBaseOf(cfg.daemon))) log.warn({ port: cfg.daemon.port }, "no view listener and no detailPublicBase/detailRemoteBase: chat messages go out without rolepage / detail links");
  };
  // 主线程被同步重活堵住的证据: 超线 warn (带此刻在跑的路由) + /status.eventLoopLagMs。
  // background = 最近跑过的后台周期任务 (bg-tasks.ts): 11-28 之后的卡顿多半不在路由里, 要能指认到任务。
  bg.setLog(log);
  const loopLag = startLoopLagMonitor({ log, inflight: inflightRoutes, background: (ms) => ({ recent: bg.recent(ms).slice(0, 8), running: bg.running() }) });
  // /status 的 store 规模 / 进程资源 / 后台任务: room 块就绪后换成带账本的完整版 (见那里)。
  // 各端点 (企微 / 微信 / 飞书 / Slack, 含命名账号) 的连接状态: wsConnected 只反映企微, 多端点要看这个。
  const endpointsNow = () => endpointViews(registry.status(), { wecom: wecomConfigured(cfg.bot), weixin: cfg.weixin.enabled });
  const statusExtraRef = { get: (): Record<string, unknown> => ({ transports: endpointsNow(), process: { rssMb: rssMb(), fd: fdCount() ?? null }, backgroundTasks: bg.recent(300_000).slice(0, 10), ...nodeStatus() }) };
  const http = startHttp({ cfg, ws, log, sourcePath, roomStatus: roomStatusRef, onView, loopLag, statusExtra: statusExtraRef });
  // 控制面 socket 绑不上 (活 daemon 在听 / 目录不是自己的 / 路径超长) = 起不来: 报原因后 exit 1,
  // systemd / launchd 重试, 对方退出后自然接手。视图 TCP 监听失败不走这里 (只告警)。
  await http.ready.catch((e: Error) => fatalExit(`control socket: ${e.message}`));
  // 外部调用方的生效名单 (配置 ∪ 首连登记表): 审批判定 / 接待禁用表 / 逾期落点都读它。
  // 登记表在 gateway 里, gateway 稍后才建 —— 这里先给回落到配置的读法, 建好后换成合并版 (闭包绕开顺序)。
  let externalPrincipalsNow: () => readonly { name: string; reception: string; enabled: boolean }[] =
    () => cfg.external?.principals ?? [];
  http.register(
    "POST /approve",
    makeApproveHandler({ cfg, log: log.child({ mod: "approval" }), cards: cardPort, sourcePath, getMirrorTarget, flushBeforeCard, humanAtTerminal: (sid, withinSec) => bridge.humanAtTerminal(sid, withinSec), nativeModal,
      askerOf: (t) => bridge.currentAsker(t), externalPrincipals: () => externalPrincipalsNow() }),
  );
  http.register("POST /message", makeMessageHandler(ws.client, log.child({ mod: "outbound" }), registry));
  http.register("POST /card", makeCardHandler(ws.client, log.child({ mod: "outbound" })));
  http.register("POST /ask", makeAskHandler(cardPort, log.child({ mod: "ask" }), cfg));
  // 写敏感状态的路由只认出示口令的 —— corps 的 MCP server 与 CLI 读得到 0600 的口令文件
  // (见 shared/daemon-token.ts), 本机别的进程 curl 不进来: 写配置、改 allowFrom 的认领
  // 口令、落一份 daemon 会执行其 gate 的任务文件, 都不该是谁连上 127.0.0.1 就能做的。
  const daemonToken = loadOrCreateSvrToken(DAEMON_TOKEN_FILE);
  const tokenOk = (req: import("node:http").IncomingMessage): boolean => {
    const got = Buffer.from(headerFrom((n) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; }, "token") ?? "");
    const want = Buffer.from(daemonToken);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  // 进程内 MCP: 同一个工具面 (mcp/tools.ts) 挂到 loopback 上, 每个请求一个 server+transport,
  // 身份从 x-corps-pane / x-corps-session (旧代头同认) 进 ALS —— 不读 env, daemon 只有一份 env。
  // onToolsListMissing: initialize 后 30s 没见 tools/list → 在它会话的下一次注入挂一行提示
  // (实现挂在下面 notices 就绪之后, 这里只留钩子)。
  let mcpToolGap: ((ident: { sessionId?: string; tmuxPane?: string }) => void) | undefined;
  let mcpFace: ((ident: { sessionId?: string; tmuxPane?: string }) => ReadonlySet<string> | undefined) | undefined;
  registerMcpHttp(http, { tokenOk, log: log.child({ mod: "mcp-http" }), onToolsListMissing: (ident) => mcpToolGap?.(ident), faceOf: (ident) => mcpFace?.(ident) });
  const guarded = (h: Handler): Handler => async (req, res, url, ctx) => {
    if (tokenOk(req)) return h(req, res, url, ctx);
    json(res, 403, { ok: false, reason: `这条路由要出示 ${DAEMON_TOKEN_FILE} 里的口令 (header ${DAEMON_TOKEN_HEADER}); 正在跑的成员若是旧版 MCP 进程, 重开会话即可` });
  };
  http.register("POST /claim/start", guarded(makeClaimStartHandler({ guard: claims, log: claimLog })));
  http.register("GET /claim/status", makeClaimStatusHandler({ guard: claims }));
  http.register("POST /claim/reset", guarded(makeClaimResetHandler({ guard: claims })));
  // 节点接入 (/node/*): 只在控制面 socket (视图口不挂, 410), 一律要 daemon token —— svr / corps CLI 调。
  for (const [key, handler] of Object.entries(nodeAttach.routes)) http.register(key, guarded(handler));
  // 同机实测: 伪造一次 IM 点击 {card, key, actor, selections?}, 走与真点击同一条 onCardAction (转发卡 → 中枢点击闸)。只在设了 DEV_CARD_CAPTURE 时注册。
  if (devCardCapture) http.register("POST /node/dev/card-click", guarded(async (req, res) => {
    const b = (await readBody(req).catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b.card !== "string" || typeof b.key !== "string" || typeof b.actor !== "string") { json(res, 400, { ok: false, reason: "要 {card, key, actor}" }); return; }
    const a: CardAction = { transport: "wecom", card: b.card, key: b.key, actor: b.actor, selections: Array.isArray(b.selections) ? (b.selections as CardAction["selections"]) : [], at: Date.now(), addr: { kind: "direct", chat: b.actor }, handle: { transport: "wecom", data: {} } };
    // 只许点转发卡: 否则拿着口令就能以任意 actor 点中枢本地的审批卡。
    if (!hubCards.owns(a)) { json(res, 400, { ok: false, reason: "只认节点转发的卡 (id nr-<nodeId>-…)" }); return; }
    await onCardAction(a);
    json(res, 200, { ok: true });
  }));
  // 节点侧: `corps detach` 经这里先通知中枢 (链路通着时) 再删本地链接与钥匙; `corps attach` 写完配置后点一下 /node/link/poll 立即外拨。
  // detach 之后上行队列一并清掉 (换中枢 attach 后不该把旧队列发给新中枢); 清掉的 write 各叫醒作者一次 (room 块里的监听)。
  // 座位表里这个中枢的座位一并删 (下次 attach 是新 nodeId, 中枢不认旧座位); 没有链接配置 = 座位全是旧的, 全删。
  http.register("POST /node/detach", guarded(async (_req, res) => {
    const hubId = readNodeLink(cfg.daemon.stateDir)?.conf.hubId;
    const r = await nodeLink.detach();
    const cleared = nodeUplink.clear();
    let seatsCleared = 0;
    try { seatsCleared = pruneNodeSeats(cfg.daemon.stateDir, (h) => hubId !== undefined && h !== hubId); } catch (e) { log.warn({ mod: "node-link", err: errText(e) }, "node detach: node-seats.json 修剪失败"); }
    json(res, 200, { ok: true, ...r, ...(cleared ? { uplinkCleared: cleared } : {}), ...(seatsCleared ? { seatsCleared } : {}) });
  }));
  // `corps seat <成员> <room>` (节点侧): 本地自由成员经链路请中枢入座, 中枢定名后就地改名。
  const nodeSeat = createNodeSeat({ wizards: () => wizardStore(), link: nodeLink, stateDir: () => cfg.daemon.stateDir, log: log.child({ mod: "node-link" }), replica: () => nodeDownlink });
  http.register("POST /node/seat", guarded(async (req, res) => {
    const b = ((await readBody(req)) ?? {}) as { name?: unknown; room?: unknown };
    const r = await nodeSeat.seat(String(b.name ?? ""), String(b.room ?? ""));
    json(res, r.ok ? 200 : r.status, r);
  }));
  http.register("POST /node/link/poll", guarded((_req, res) => { nodeLink.poll(); json(res, 200, { ok: true, nodeLink: nodeLink.status() }); }));
  http.register("GET /detail", makeDetailHandler(log.child({ mod: "detail" })));
  for (const [key, handler] of Object.entries(chatHandlers())) http.register(key, handler);
  // 终端 / 持口令的进程发起绑定: 先推确认卡给审批人 (口令每个 wizard 都读得到), 点了才出二维码。
  const confirmBind = async (name: string): Promise<boolean> => {
    const to = wxAdmins(cfg)[0];
    if (!to) throw new Error("没有审批人 (approval.approvers / defaultChat / allowFrom 里都没有 user:)");
    const { decided } = await requestConfirm({
      cards: cardPort, cfg, principal: to, who: SYSTEM_AUTHOR,
      title: "微信绑定待确认",
      body: `本机有进程 (终端或持 daemon 口令的成员) 要绑定一个新微信${name ? ` (群名「${name}」)` : ""}: 同意才会出二维码, 扫码的那个微信将能驱动本机。`,
      timeoutMs: 180_000,
    });
    return decided;
  };
  for (const [key, handler] of Object.entries(wxRoutes({ cfg, wx, sourcePath, confirmBind }))) http.register(key, guarded(handler));
  bindWxCommands(makeWxCommands({ cfg, sourcePath, wx, ...wxPush }));

  // Mirror-mode: status + the spawn/switch routes the chat side drives.
  {
    const m = bridge;
    http.register("GET /mirror/status", (_req, res) => json(res, 200, m.status()));
    // Manual auto-spawn trigger — used by `corps init` to materialize a
    // tmux+claude pane immediately after claim, instead of waiting for the
    // first inbound. Body: { target?: "user:xxx" | "chat:xxx" }. Falls back
    // to cfg.defaultChat. Same code path as the inbound auto-spawn so any
    // future fix benefits both.
    // 人要看一个无头成员 (wrc.headless): 停掉无头进程, 同 sid 在 tmux 里 --resume。口令路由 (`corps takeover <name>`)。
    http.register("POST /mirror/takeover", guarded(async (req, res) => {
      const body = (await readBody(req)) as Partial<{ name: string; target: string; force: boolean }>;
      const name = (body.name ?? "").trim().replace(/^\./, "");
      const target = (body.target ?? "").trim() || (name ? wizardStore()?.byName(name)?.target ?? "" : "");
      if (!target) { json(res, 404, { ok: false, reason: `no member named ${name || "(empty)"}` }); return; }
      if (isNodeTarget(target)) { json(res, 409, { ok: false, target, reason: REMOTE_OP_REFUSAL(wizardStore()?.get(target)?.name ?? name) }); return; }
      const r = await m.takeover(target, { force: body.force === true });
      json(res, r.ok ? 200 : 409, { ...r, target });
    }));
    http.register("POST /mirror/spawn", async (req, res) => {
      const body = (await readBody(req)) as Partial<{ target: string }>;
      const target = (body.target ?? cfg.defaultChat ?? "").trim();
      if (!target) {
        json(res, 400, { ok: false, reason: "target required (and cfg.defaultChat empty)" });
        return;
      }
      if (isNodeTarget(target)) { json(res, 409, { ok: false, target, reason: REMOTE_OP_REFUSAL(wizardStore()?.get(target)?.name ?? target) }); return; }
      const spawnLog = log.child({ mod: "mirror", sub: "spawn-init", target });
      const backendName = backendFor(cfg).name;
      const charter = charterFor(target, { cli: backendName });
      // 手动 init 这条也不能把空 model 留给 CLI 默认 (tclaude 的默认会 400)。
      const spec = newStewardSpec(cfg, target, backendName);
      const r = await spawnTmuxClaude({ cfg, log: spawnLog, target, windowName: target, systemPrompt: charter, ...spec });
      if (!r.ok) { json(res, 500, { ok: false, reason: r.reason }); return; }
      if (r.sessionId && charter?.trim()) recordCharter(target, charter, undefined, r.sessionId);
      const att = m.attach({ sessionId: r.sessionId!, jsonlPath: r.jsonlPath!, target, tmuxPane: r.tmuxPane, tmuxSession: r.tmuxSession });
      // spawn 不再带宪章 (省冷启动), 身份改挂到这个 pane 的首条注入上。
      if (att.ok) m.armCharter(target, charter);
      json(res, att.ok ? 200 : 500, att.ok ? { ok: true, sessionId: r.sessionId, tmuxSession: r.tmuxSession, tmuxPane: r.tmuxPane, target } : { ok: false, reason: att.reason });
    });
    // 主人模型 (阶段 1): 视图每次现读配置与名册; 未生效 (单人部署 / enforce=off) 时下面所有判定都是 no-op。
    const owners = bindOwnerView(makeOwnerView(cfg, wizardStore));
    /** self 能不能驱动 target 这个别人的成员 (打断 / fork / set_model / handoff): "" = 放行, 否则是 403 的原话。 */
    const driveRefusalOf = (self: string, target: string): string => driveRefusal({
      enforced: owners.enforced(), self, target, selfOwner: owners.ownerOf(self), targetOwner: owners.ownerOf(target),
      upstream: owners.isUpstreamOf(self, target), targetName: owners.nameOf(target),
    });
    // A missing agent identity is an error, never an invitation to impersonate defaultChat.
    // Pane wins across native session switches; the MCP session id is a spawn-time snapshot.
    const resolveSelf = (b: Partial<{ target: string; sessionId: string; tmuxPane: string }>): string => {
      const explicit = (b.target ?? "").trim();
      if (explicit) return explicit;
      const pane = b.tmuxPane?.trim();
      if (pane) return m.targetForPane(pane) ?? "";
      return b.sessionId?.trim() ? m.targetForSession(b.sessionId.trim()) ?? "" : "";
    };
    // tools/list 按角色列: 受限会话 (引导 / perceptron) 只看得见自己的白名单 (tool-face.ts)。
    mcpFace = (ident) => {
      const t = faceTargetOf(ident, { byPane: (p) => m.targetForPane(p), bySession: (s) => m.targetForSession(s) });
      return t ? faceOf(wizardStore()?.get(t))?.tools : undefined;
    };
    // ── Session discovery / switching (conversational, via MCP tools) ───────
    // GET /sessions/list — enumerate live claude sessions in tmux + a one-line
    // "what is it doing" summary each, with a stable animal-emoji label. The
    // session currently mirrored to defaultChat (if any) is flagged `current`.
    http.register("GET /sessions/list", async (_req, res) => {
      try {
        const sessions = await scanClaudeSessions();
        const cur = m.status();
        const defaultTarget = cfg.defaultChat.trim();
        const currentSid = cur.mirrors.find((mirror) => mirror.target === defaultTarget)?.sessionId ?? "";
        json(res, 200, {
          ok: true,
          current: currentSid,
          sessions: sessions.map((s) => ({ ...s, current: s.sessionId === currentSid })),
          backends: backends.map((b) => b.name),
        });
      } catch (e) {
        json(res, 500, { ok: false, reason: (e as Error).message });
      }
    });
    // POST /sessions/switch { sessionId, target? } — re-point the WeCom mirror
    // at an already-running session. We re-scan to recover its live pane/jsonl
    // (the caller MCP tool only knows its OWN session), then attach — which
    // replaces any existing binding for the target.
    http.register("POST /sessions/switch", async (req, res) => {
      const body = (await readBody(req)) as Partial<{ sessionId: string; target: string }>;
      const sessionId = (body.sessionId ?? "").trim();
      if (!sessionId) {
        json(res, 400, { ok: false, reason: "sessionId required" });
        return;
      }
      const target = (body.target ?? cfg.defaultChat ?? "").trim();
      if (!target) {
        json(res, 400, { ok: false, reason: "target required (and cfg.defaultChat empty)" });
        return;
      }
      if (refuseGuide(res, target, "switch_session", false)) return;
      const sessions = await scanClaudeSessions();
      // 已绑在别的机器人聊天上的会话与不存在同形。
      const hit = sessions.find((s) => s.sessionId === sessionId);
      if (!hit) {
        json(res, 404, { ok: false, reason: `session ${sessionId} not found among live tmux sessions` });
        return;
      }
      const att = m.attach({ sessionId: hit.sessionId, jsonlPath: hit.jsonlPath, target, tmuxPane: hit.tmuxPane, tmuxSession: hit.tmuxSession, cwd: hit.cwd });
      json(res, att.ok ? 200 : 500, att.ok
        ? { ok: true, sessionId: hit.sessionId, label: hit.label, target, cwd: hit.cwd, tmuxSession: hit.tmuxSession }
        : { ok: false, reason: att.reason });
    });
    // Frame-less inject — used by `corps init` to fire a demo prompt right
    // after /mirror/spawn so first-time users see the full PreToolUse → card
    // → mirror loop without needing to type in WeCom.
    http.register("POST /mirror/inject", async (req, res) => {
      const body = (await readBody(req)) as Partial<{ target: string; text: string }>;
      const target = (body.target ?? cfg.defaultChat ?? "").trim();
      const text = (body.text ?? "").toString();
      if (!target) { json(res, 400, { ok: false, reason: "target required" }); return; }
      if (!text.trim()) { json(res, 400, { ok: false, reason: "text required" }); return; }
      if (isNodeTarget(target)) { json(res, 409, { ok: false, target, reason: REMOTE_OP_REFUSAL(wizardStore()?.get(target)?.name ?? target) }); return; }
      const r = await m.injectText(target, text);
      json(res, r.ok ? 200 : 500, r);
    });
    // 工作目录属于 CLI 进程; 活会话先记录 pending, 由调用方收尾后 self-handoff 应用。
    http.register("POST /mirror/workspace", async (req, res) => {
      const body = (await readBody(req)) as Partial<{ target: string; claimedTarget: string; sessionId: string; tmuxPane: string; cwd: string }>;
      const cwd = (body.cwd ?? "").toString();
      const target = resolveSelf(body);
      if (!target) { json(res, 400, { ok: false, reason: "target required (or pass sessionId of an attached chat)" }); return; }
      // set_workspace 别名带的 target 在有 relay 身份头时已被抹掉 (身份只来自头); 它点名的不是调用者自己 → 403 写明原因, 不悄悄改成改自己的工作区。
      const claimedRefusal = claimedTargetRefusal(body.claimedTarget, target, wizardStore()?.get(target)?.name, "set_workspace");
      if (claimedRefusal) { json(res, 403, { ok: false, target, reason: claimedRefusal }); return; }
      if (refuseReception(res, "POST /mirror/workspace", target)) return;
      const caller = resolveSelf({ sessionId: body.sessionId, tmuxPane: body.tmuxPane });
      if (refuseGuide(res, caller, "set_workspace") || refuseGuide(res, target, "set_workspace", false)) return;
      if (!cwd) { json(res, 400, { ok: false, reason: "cwd required" }); return; }
      // <role, workspace> 唯一确定身份: 同一个目录上不该有两个领主 —— 要共用就把本群绑给它,
      // 而不是让第二个领主也搬进去 (两份记忆、两个 pane, 人还以为是同一个)。
      const store = wizardStore();
      const rec = store?.get(target);
      const id = rec ? identityOfRec(rec) : "";
      const anchor = id && store ? anchorOf(store, id) : undefined;
      if (anchor && anchor.kind && STEWARD_KINDS.includes(anchor.kind)) {
        const taken = stewardsAt(store, baseOfKey(target), cwd, (t) => m.sessionInfo(t)?.cwd ?? "").filter((h) => identityOfRec(h) !== id);
        if (taken.length) {
          json(res, 409, { ok: false, target, reason: "目录 " + cwd + " 已有领主 ." + taken[0]!.name + " (<role, workspace> 唯一确定身份) — 要共用就把本群绑给它" });
          return;
        }
      }
      const set = m.setPendingCwd(target, cwd);
      if (!set.ok) { json(res, 400, { ...set, target }); return; }
      // 领主的工作区是身份级的: 记在锚点上, 该身份在别的新化身也从这里起。
      // 分身的真相在领主行 (identityWorkspaceOf 读它), 两处同写 —— 旧读者仍看锚点。
      if (anchor && store && set.pendingCwd) {
        store.upsert(anchor.target, { workspace: set.pendingCwd });
        if (id && store.classes?.get(id)) store.classes.upsert(id, { workspace: set.pendingCwd });
      }
      if ((await liveOf([target])).length) {
        json(res, 200, { ok: true, target, runningCwd: set.runningCwd, pendingCwd: set.pendingCwd,
          message: "工作区已记录 (pendingCwd)。此后该身份新开的会话/化身都在这个目录启动 (/new 或下一次 respawn 生效); 当前会话不迁移、不需要 handoff, 想立即换目录由人自己决定何时重开。" });
        return;
      }
      // Same shape as inbound's /new: windowName = tag for tagged sessions,
      // principal for the default one. No explicit cwd — newSession reads the
      // pendingCwd just queued and clears it once applied.
      const r = await m.newSession(target, tagOfKey(target) || target, { guard: () => true });
      json(res, r.ok ? 200 : 500, r.ok
        ? { ok: true, target, sessionId: r.sessionId, cwd: r.cwd }
        : { ok: false, reason: r.reason, target, runningCwd: set.runningCwd, pendingCwd: set.pendingCwd });
    });
    // 频道换绑 (人 2026-11-23: 「绑定工作区为 cc-wecom」): 频道 = 一条领主绑定; 换绑 = 建 / 复用
    // 该目录的领主 + 写 wrc.channel.steward + 该频道每个 topic room 坐上新领主的**本 room**
    // 分身 (旧 host 不离开: leave 会把它手上没交代的件全 canceled)。只动这一个频道。
    // 2026-11-27: 频道自己没有 room —— 不再要求频道账本存在, 也不再往频道里留一条系统行 (每帖一行
    // 会变成每个帖子下的评论); 谁换的、换成什么在 charterGuard 的通知与日志里。
    http.register("POST /mirror/channel/rebind", async (req, res) => {
      const body = (await readBody(req)) as Partial<{ sessionId: string; tmuxPane: string; topicId: string; workspace: string; name: string }>;
      const self = resolveSelf(body);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const topicId = (body.topicId ?? "").trim();
      // 权限: 频道领主表本来就对 wizard 可写 (config_set 那条), 这里不另设身份闸 —— rebindChannel
      // 自己要求这是个已认出的频道 (见过它的事件 / 领主表里有它)。
      const { r: out, note } = guardCharter(
        () => rebindChannel({
          cfg, sourcePath, store: wizards, stateOf: roomState, roomIds: localRoomIds, // 副本 room 的座位是中枢的, 改它会半途抛 ReplicaReadonly
          write: (room, ops) => { hub.write(room, ops); },
          topicId, workspace: (body.workspace ?? "").toString(), ...(body.name ? { name: body.name.toString() } : {}),
        }),
        (r) => r.ok ? { what: "频道 " + r.topicId + " 换绑到 ." + r.className, self, byHuman: true } : undefined,
      );
      if (!out.ok) { json(res, 400, out); return; }
      // 帖子 room 的分身只落记录、不预起 pane: 第一次被唤醒时泵会冷启动它 (每帖一个常驻 pane 会顶到上限);
      // 被 stop_wizard 显式结束过的记录 (endedAt) 不重生 —— 那是人的动作, 照旧报没有会话。
      roomLog.info({ ...out }, "channel: rebind");
      json(res, 200, { ...out, charter: await note });
    });
    // ── wizard ↔ wizard + 流水线 ───────────────────────────────────────
    // 这组路由让一个 pane 里的 wizard 作用到它的**同伴**身上。MCP 工具只看得见自己那个
    // 进程, 所以「另一个 wizard 在干嘛」「把这句话注入给它」只有守护进程答得了 ——
    // 它才持有全部 attachment。调用方靠上面的 `resolveSelf` 说明自己是谁。
    // 地址语义见 mirror-bridge.resolvePeerTag: "" = 本聊天的默认 wizard; 其它只接受
    // 全局 wizard 名或完整 canonical target key (含 `external_user:` principal 与 `#slot`),
    // 不再解析聊天名加 slot 的 friendly 地址。
    // 多机器人隔离: 别的机器人名下的 wizard 由 resolvePeerTag 当作查无此名 (同形、candidates 只列
    // 同机器人的) —— 点名寻址 (peek / tell / wait / stop / clone from / handoff / set_model / pending /
    // schedule) 全过这一道。
    const resolvePeer = (
      self: string,
      address: string,
    ): { ok: true; target: string; foreign: boolean } | { ok: false; status: number; reason: string; candidates?: string[]; remote?: true } => {
      // 远端成员 (target `node:…`): 中枢没有它的 pane / 绑定, 点名它做本机操作 (peek / handoff / stop / set_model / fork / 定时) 一律 409 说明。
      const raw = stripSigil(address);
      const remote = isNodeTarget(raw) ? wizardStore()?.get(raw) : (() => { const rec = raw ? wizardStore()?.byName(raw) : undefined; return rec && isNodeTarget(rec.target) ? rec : undefined; })();
      if (remote || isNodeTarget(raw)) return { ok: false, status: 409, reason: REMOTE_OP_REFUSAL(remote?.name ?? raw), remote: true };
      const r = m.resolvePeerTag(self, address);
      if (r.ok) return r;
      return { ok: false, status: 404, reason: r.reason, candidates: r.candidates };
    };
    /** 聊天名候选只列与调用方同机器人的 —— 别的机器人的聊天名也是它的存在。指名别的机器人的聊天,
     *  各路由一律走它们自己「认不出这个聊天」的分支 (同状态码同原话), 不说「那边有, 但归别人」。 */
    const chatNamesFor = (self: string): string[] => listChatNames(cfg).map((c) => c.name);

    // ── Chat naming ────────────────────────────────────────────────────
    // A WeCom chat's identity is a canonical principal such as `chat:wrkS…`.
    // 聊天命名已下线 (2026-11-16): 一律用 principal 标识; chats{} 里的存量名仅作显示标签,
    // 跨聊天参数直接收 principal (存量名仍能解析回来)。
    http.register("POST /chats/list", async (req, res) => {
      const { self } = await readPeerBody(req);
      const roster = self ? m.chatRoster(self) : listChatNames(cfg).map((c) => ({ ...c, self: false, targets: [] }));
      json(res, 200, {
        ok: true,
        self,
        chats: roster.map((c) => ({
          ...c,
          // 每一行带上"它是谁": 只有 target/tag/address 的话, 想知道哪个会话
          // 是干什么的就得再拉一次三百条的名册。名字/职责取注册表, 工作区取
          // store —— 都是内存里的, 不探 tmux。
          sessions: c.targets.map((t) => ({
            target: t,
            tag: tagOfKey(t),
            address: peerAddress(cfg, t),
            name: settleName(wizards, chatNameOf(cfg, t), t),
            description: wizards.get(t)?.description ?? "",
            cwd: m.getCwd(t).runningCwd || m.getCwd(t).defaultCwd,
          })),
        })),
      });
    });

    interface PeerBody { target?: string; sessionId?: string; tmuxPane?: string; name?: string }
    const readPeerBody = async (req: import("node:http").IncomingMessage): Promise<{ self: string; body: PeerBody }> => {
      const body = (await readBody(req)) as PeerBody;
      return { self: resolveSelf(body), body };
    };

    // 出站媒体只经这一个口子 (通道无关, 见 media.ts); 别的通道接进来时在这里按 principal 分流。
    // 绑定过的微信群聊走微信 (上限不同, 校验也跟着各通道走 —— planFor)。
    const media = routeRegistryMedia(registry, routeSendMedia(wx, weixinSendMedia(wx), aibotSendMedia(ws.client, log.child({ mod: "media" }))));
    const sendMedia: SendMedia = media.send;
    // 新群引导化身没有工具面 (onboarding.ts guideRefusal)。审批层已全拒, 但审批关掉或
    // corps use cli 时 hook 不问 daemon —— 改运行形态 / 另起会话 / 驱动别人的路由在这里再兜
    // 一道。撞上即按引导异常收尸: 拒掉这次调用, 杀 pane + drop 记录, 群里不留一个「等指令」
    // 的会话; 引导状态机不动, 人下一句话会重起一个干净的引导化身接着引导。别人冲着引导化身来的
    // (替它 handoff / 给它设工作区) 只拒不收 (reap=false): 越权的不是它。
    const refuseGuide = (res: import("node:http").ServerResponse, target: string, action: string, reap = true): boolean => {
      const reason = faceRefusal(wizardStore()?.get(target), action);
      if (!reason) return false;
      json(res, 403, { ok: false, reason });
      log.warn({ target, action, reap }, "onboarding: guide tool surface refused");
      if (!reap) return true;
      void m.killPane(target).then(() => wizardStore()?.drop(target));
      notifyChat(baseOfKey(target), SYSTEM_HEAD + "引导会话越权调用了 " + action + ", 已收掉; 请再发一次上一条, 引导会重新接上。");
      return true;
    };
    /** monitor 的工具面硬限 (wizard.ts monitorRefusal): 审批层已全拒, 审批关掉时在这里兜一道。 */
    const refuseMonitor = (res: import("node:http").ServerResponse, target: string, action: string): boolean => {
      const reason = faceRefusal(wizardStore()?.get(target), action);
      if (!reason) return false;
      json(res, 403, { ok: false, reason });
      log.warn({ target, action }, "monitor tool surface refused");
      return true;
    };
    // wizard 在群里的称呼, 只用在**正文**里。气泡的头照旧交给 withTagHeader ——
    // 那一段是路由信息 (`.name:` / 签名名 / role 链接头), parseTagHeader 靠它反解, 群里引用一条气泡
    // 就能直接跟那个 wizard 说话; 把它换成名字会把这条通路弄断。
    const displayName = (t: string): string => {
      const name = settleName(wizards, chatNameOf(cfg, t), t);
      return name ? `.${name}` : "默认成员";
    };

    /** 以 `self` 的名义往 `dest` 群发一条: 头独占一行; 头怎么写 (群默认 wizard 报不报名) 归 ownHead。 */
    const postAs = (self: string, dest: string, text: string): void => notifyChat(dest, headed(ownHead(self), text, "\n\n"));
    /** 同 postAs, 但去到的是存档频道 room (chat:<topic_id>) —— 一律发新帖 (send_post)。
     *  频道 / 帖子直连 send_post / send_reply, 绕过 tracker, 署名收尾 (withBubbleFooter) 得自己补。 */
    const postAsTopic = (self: string, dest: string, text: string, media?: TopicMedia): void => {
      const topicId = dest.replace(/^chat:/, "");
      void sendTopicPost(ws.client, log.child({ mod: "channel" }), topicId,
        linkTags(dest, withBubbleFooter(headed(ownHead(self), text, "\n\n"), self)), media)
        .catch((e: unknown) => log.warn({ topicId, err: errText(e) }, "channel tool send failed"));
    };
    /** 回话的引用标注: 评论被拒回退成新帖时, 让人知道这条在回谁的原话 (企微只允许评论 @ 过 bot 的帖子)。 */
    const replyQuote = (row: MsgRow): string => {
      const s = roomState(row.room);
      const src = (row.re ?? []).map((id) => s?.byId.get(id)).find((r) => r?.author.kind === "human");
      const text = src ? src.text.replace(/\s+/g, " ").trim() : "";
      if (!text) return "";
      return "> 回 " + roomNameOf(src!.author) + ": " + text.slice(0, 80) + (text.length > 80 ? "…" : "") + "\n\n";
    };
    /** 存档频道 room 的回话: 评论回原帖 (re 到带 post 的存量行); 被企微拒回退发新帖, 正文带引用标注。 */
    const postAsChannelReply = (self: string, dest: string, post: string, text: string, quote: string, media?: TopicMedia): void => {
      const topicId = dest.replace(/^chat:/, "");
      const full = linkTags(dest, withBubbleFooter(headed(ownHead(self), text, "\n\n"), self));
      void sendTopicReplyOrPost(ws.client, log.child({ mod: "channel" }), topicId, post, full, quote ? quote + full : full, media)
        .catch((e: unknown) => log.warn({ topicId, post, err: errText(e) }, "channel post reply failed"));
    };
    const retiringWizardTargets = new Set<string>();
    handoffAllowed = () => true;
    const handoffs = createHandoffs({
      // room 模型 (wiring C): 终句零语义, 交接只管会话层 —— 清空 + 简报 + carry。
      // 路由/事件表的那些钩子 (currentEvents/suppress/owed/resume/uncut) 全部退场。
      isBusy: busyOf(m.idleNow),
      sessionId: (t) => m.sessionInfo(t)?.sessionId ?? "",
      // 收口窗口用尽后打断在飞那一轮 (Esc, 无 teardown): 打断不产生欠账 —— 未结 duty
      // 在 room 账本上, 下次唤醒按游标重投。
      interrupt: (t) => m.interruptPane(t),
      paneIdle: (t) => m.idleNow(t),
      restart: (t, p, submitted) => clearForHandoff(t, p, submitted),
      // 简报是新会话的开场白, 但它不挂任何信封 (服务不着哪一笔) —— 交接前欠着的那几笔由
      // 「继续 <event>」逐笔续答 (见 resume), 别把简报那一轮的回复当成回执。
      inject: async (t, text, seal, id, timeoutMs, clear) => {
        // 交接不进 room 账本 (wiring B / cutmap G-3): 简报轮是会话层动作, 直接贴进目标会话。
        if (clear && !(await m.verifyClearContext(t, clear))) return { ok: false, reason: "original cleared CLI process/session changed before carry" };
        const info = clear ? { tmuxPane: clear.pane, sessionId: clear.nextSid } : m.sessionInfo(t);
        if (!info?.tmuxPane || !info.sessionId) return { ok: false, reason: "original handoff pane/session binding is unavailable" };
        const deadline = Date.now() + timeoutMs;
        const r = await m.injectText(t, text, {
          channel: seal.channel, eventId: id, requireIdle: true, noRespawn: true,
          ...(clear ? { handoff: clear } : {}),
          ...(seal.speaker ? { speaker: seal.speaker } : {}),
          ...(seal.from ? { from: seal.from } : {}),
          guard: () => Date.now() < deadline,
        });
        return r.ok ? { ok: true } : { ok: false, reason: r.reason ?? "handoff carry inject failed" };
      },
      sealOf: (t) => { const l = lastChannelOf(t); return l ? { channel: l.channel ?? "", ...(l.speaker ? { speaker: l.speaker } : {}), ...(l.from ? { from: l.from } : {}) } : { channel: m.currentChannel(t) }; },
      lastText: m.lastText,
      // other: 简报就是目标会话在「请它写简报」那句之后的最后一条 assistant 正文 (全文, 不截断)。
      summary: (_id, t, since) => m.lastReply(t, since) || undefined,
      process: (t) => m.processIdentity(t),
      owed: () => [],
      resume: async () => ({ ok: true }),
      // 交接是生命周期事件, 不进群; 失败只捎给它自己 (它调完 handoff_self 拿到的是
      // scheduled:true, 不说的话它不知道上下文其实没换)。
      notify: (t, text) => notices.post([t], text),
      uncut: () => {},
      log,
      store: loadJsonMap<PendingHandoff>(cfg.wrc.mirror.handoffsFile, undefined, { strict: true }),
      archive: (e) => {
        if (!e.brief.trim()) return;
        const name = wizards.get(e.target)?.name || tagOfKey(e.target) || "default";
        const ok = appendEpisode(episodePath(cfg.daemon.stateDir, name), { at: e.at, kind: "handoff", name, sid: e.sid, nextSid: e.nextSid, text: e.brief });
        if (!ok) log.warn({ target: e.target, name }, "handoff episode not archived");
      },
    });
    void m.restored.then(() => handoffs.resume());
    const addrOf = (value: object): string => String((value as { name?: unknown }).name ?? "");

    /** 给新 wizard 分配一个未使用的身份槽。已有身份一律先显式退役再复用。 */
    const namingClaims = new Set<string>();
    type BirthSlot = { target: string; name: string; token: string };
    const ownsSlot = (s: BirthSlot): boolean => wizards.get(s.target)?.birthToken === s.token;
    const releaseSlot = (s: BirthSlot): void => {
      if (!ownsSlot(s)) return;
      wizards.drop(s.target);
    };
    const finishSlot = (s: BirthSlot): void => { if (ownsSlot(s)) wizards.upsert(s.target, { spawning: undefined }); };
    /** 出生时的一次内存快照 (不读盘): 路由表、消息事件、定时任务、名册与绑定里出现过的 target。 */
    const targetsInUse = (base: string): Set<string> => referencedTargets({
      routes: [],
      events: [],
      tasks: tasks.list(),
      live: [...wizards.all().map((w) => w.target), ...m.chatTargets(base)],
    });
    const claimSlot = async (
      base: string,
      want: string,
      allowed: (target?: string, _name?: string) => boolean = () => true,
      internalName?: string,
      /** 出生口盖章的主人 (规范 principal); 无主 = 清掉复用的冷记录上可能留着的旧主人。 */
      owner?: string,
    ): Promise<({ ok: true } & BirthSlot) | { ok: false; status: number; body: Record<string, unknown> }> => {
      const asked = normalizeTag(want);
      const claimKey = asked.toLowerCase();
      // .me 是用户分身的保留名, 由 `.me` 点名惰性创建 (全局唯一): spawn 不许另起一个叫 me 的成员。
      if (asked.toLowerCase() === ME_ALIAS) return { ok: false, status: 409, body: { ok: false, reason: "名字 '.me' 保留给用户的分身 (全局唯一), 不能 spawn; 要找它直接说 .me / chat_ask 它" } };
      if (asked && namingClaims.has(claimKey)) return { ok: false, status: 409, body: { ok: false, reason: "member name is being claimed" } };
      if (asked) namingClaims.add(claimKey);
      try {
        const candidate = asked || (internalName ? pickName(internalName, wizards.all().map((w) => w.name)) : wizards.nextName(slotInUse(base, targetsInUse(base))));
        const reserve = (target: string): { ok: true } & BirthSlot => {
          // No await between uniqueness check and durable registration.
          const token = randomUUID();
          // 新生的记录一律是**自由 wizard** (临时 worker / 克隆): 明确清掉从复用的冷记录上
          // 可能带过来的领主归属 —— 克隆一个领主出来是独立的人, 不是那个领主的分身。
          // endedAt 清掉: 复用的冷记录可能被人结束过 —— 这一条重生是新的开始。
          wizards.upsert(target, { name: candidate, spawning: BOOT_ID, birthToken: token, identity: target, ordinal: undefined, endedAt: undefined, owner });
          return { ok: true, target, name: candidate, token };
        };
        const clash = asked ? wizards.byName(asked) : undefined;
        if (clash?.spawning) return { ok: false, status: 409, body: { ok: false, reason: "member is being spawned", name: clash.name } };
        if (clash && !allowed(clash.target, clash.name)) return { ok: false, status: 409, body: { ok: false, reason: "member identity changed during slot claim" } };
        const bound = !!clash && m.chatTargets(baseOfKey(clash.target)).includes(clash.target);
        if (clash) {
          const info = bound ? (await m.peers(clash.target)).find((p) => p.target === clash.target) : undefined;
          const alive = info?.paneAlive ?? false;
          const idleForMs = info?.lastActivity ? Date.now() - info.lastActivity : undefined;
          const idleDesc = idleForMs !== undefined ? `静默 ${Math.round(idleForMs / 60000)} 分钟` : "从没动过";
          const advice = alive
            ? "它的 pane 还活着 —— 除非这就是同一件事的延续, 否则换个名字重新生, 别把不相关的活塞给一个已经有职责的成员"
            : bound
              ? `pane 已经不在了 (${idleDesc}), 要结束这个成员请由它自己或直属 lead 显式退役身份; 身份不会因静默自动回收`
              : "这个名字属于现存成员; 只有它自己或直属 lead 显式退役后才能复用";
          return {
            ok: false,
            status: 409,
            body: {
              ok: false,
              reason: `名字 '.${clash.name}' 已经属于一个${alive ? "活着的" : "不再活跃的"}成员 (名字全局唯一) —— ${advice}`,
              name: clash.name,
              address: clash.name,
              alive,
              busy: info?.busy ?? false,
              idleForMs,
            },
          };
        }
        if (!allowed(keyOf(base, candidate), candidate)) return { ok: false, status: 409, body: { ok: false, reason: "member identity changed during slot claim" } };
        const taken = new Set([
          ...m.chatTargets(base).map(tagOfKey),
          ...wizards.all().filter((w) => baseOfKey(w.target) === base).map((w) => tagOfKey(w.target)),
        ].filter(Boolean));
        const slot = uniqueTag(candidate, taken);
        const target = keyOf(base, slot);
        // An identity rename may have claimed the address while stale eviction awaited IO.
        if (wizards.byName(candidate)) return { ok: false, status: 409, body: { ok: false, reason: "member name was claimed during spawn preparation" } };
        return allowed(target, candidate) ? reserve(target) : { ok: false, status: 409, body: { ok: false, reason: "member identity changed during slot claim" } };
      } finally {
        if (asked) namingClaims.delete(claimKey);
      }
    };

    // ── 给人看的消息 ──────────────────────────────────────────────────
    // chat_ask 把话塞进另一个 agent 的输入框 (驱动它干活); 这条把话贴进一个聊天
    // 给**人**看。收件人就是地址 —— 聊天名或裸 principal, 没有「先订阅才收得到」
    // 这一步。头沿用 relay 那一套: 本群退化成寻常的 `emoji #tag`, 外群写成带聊天
    // 名的全称, 于是那边的人一眼看得出是谁、从哪个群说过来的。
    // 顶层模式: 只有顶层 wizard 对人说话。拦的是「这一轮在为同伴干活」的: 同伴私聊派来的活, 或
    // 回执轮但那件活是为上游同伴派的 (k 是 peer)。人说的、定时任务放的、旁支 (chain:false, 无 k)
    // 的回执轮都不拦; 领主只在自己的群里豁免。notify 与 send_file 共用这一道闸。
    // 顶层模式: 只有顶层 wizard 对人说话。「这一轮在为同伴干活」的唯一判据 = 它服务的那一笔
    // 的定论收给谁 (§9.5): 收给同伴的 wizard = 它在链条下面, 不对人说话; 收给群的 = 它自己

    /** corps 认得的全部 sid → 所属 target: 轨迹表 + 克隆的 fork 来源 + spawn 落过宪章的 sid (charters/<sid>.md; 归属靠 24h 内的 turn 记录反查, 查不到 = "")。 */
    const knownSidOwners = (): Map<string, string> => {
      const out = mirrorStore.ownerOfSid();
      for (const w of wizards.all()) if (w.clonedFrom && !out.has(w.clonedFrom)) out.set(w.clonedFrom, w.forkOf ?? w.parent ?? "");
      try {
        for (const f of readdirSync(join(expandHome(cfg.daemon.stateDir), "charters"))) {
          const sid = f.endsWith(".md") ? f.slice(0, -3) : "";
          if (sid && !out.has(sid)) out.set(sid, targetOfSession(sid) ?? "");
        }
      } catch { /* 没有宪章目录 */ }
      return out;
    };

    http.register("POST /peers/peek", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      const turns = Math.min(Math.max(Number((body as { turns?: number }).turns ?? 6) || 6, 1), 40);
      const r = resolvePeer(self, addrOf(body));
      if (!r.ok && r.remote) { json(res, r.status, { ok: false, reason: r.reason }); return; }
      // `session` (可选): 读旧会话 / 按 sid 直读 / 列会话。没给 = 下面原来的「现役会话」路径, 一字不变。
      const sessionArg = String((body as { session?: unknown }).session ?? "").trim();
      if (sessionArg) {
        // 外部接待成员 / .me: 整个 session 分支不放行 (旧会话含各 room 的内容, 超出它们的读范围); 不带 session 的现役读不受影响。
        if (refuseReception(res, "POST /peers/peek#session", self)) return;
        const denied = sessionPeekDenial(wizards.get(self)?.kind);
        if (denied) { json(res, 403, { ok: false, reason: denied }); return; }
        const ref = parseSessionRef(sessionArg);
        let knownMemo: Map<string, string> | undefined;   // knownSidOwners 要 readdir + 反查 turn store, 一次请求只算一次
        // 成员已结束 / 已 forget (resolvePeer 找不到活会话) 时仍要认得它: 按名册、再按轨迹里的 target 键找。
        const addr = stripSigil(addrOf(body));
        const target = r.ok ? r.target : wizards.byName(addr)?.target ?? (addr && mirrorStore.targets().includes(addr) ? addr : undefined);
        if (ref.kind !== "sid" && !target) { json(res, r.ok ? 400 : r.status, { ok: false, reason: r.ok ? "cannot resolve member" : r.reason, candidates: r.ok ? undefined : r.candidates }); return; }
        if (!isCurrentRef(ref, !!target && !!mirrorStore.get(target))) {
          const out = peekSession({
            sidsOf: mirrorStore.sidsOf,
            bound: (t) => !!mirrorStore.get(t),
            ancestorOf: (t) => wizards.get(t)?.clonedFrom || undefined,
            knownSids: () => (knownMemo ??= knownSidOwners()),
            findJsonl: (sid) => findJsonlBySid(sid),
            label: displayName,
          }, ref.kind === "sid" && !r.ok ? undefined : target, sessionArg, turns);
          json(res, out.ok ? 200 : out.status, out.ok ? { ok: true, name: target ? peerAddress(cfg, target) : "", text: out.text } : { ok: false, reason: out.reason });
          return;
        }
      }
      if (!r.ok) { json(res, r.status, { ok: false, reason: r.reason, candidates: r.candidates }); return; }
      const { target, foreign } = r;
      // 对话只从 transcript 读 (正文轮次), 不刮终端: pane 是
      // 截断的视口加一层 TUI 装饰, 而「它卡在哪」transcript 答得更准 —— 不在转圈
      // 却悬着工具调用, 就是停在审批卡 / 本地弹窗上等人点。
      const peek = await m.peekTurns(target, turns);
      const waiting = peek.waiting ?? [];
      const state = peek.busy
        ? "正在生成"
        : waiting.length
          ? `停在 ${waiting.join(" / ")} 上 —— 工具调用发出去了还没结果, 多半在等人点审批卡或本地弹窗`
          : "空闲";
      json(res, 200, {
        ok: true,
        name: peerAddress(cfg, target),
        busy: peek.busy ?? false,
        ...(waiting.length ? { waiting } : {}),
        text: [`${displayName(target)} · ${state}${foreign ? ` · 住在群 ${chatNameOf(cfg, target) || "(未命名)"}` : ""}${((u) => (u ? ` · id ${uidShort(u)}` : ""))(wizards.get(target)?.uid)}`, peek.dialog ?? `(${peek.reason})`].join("\n"),
      });
    });

    // ── 聊天记录 (room_read) ─────────────────────────────────────────────
    // room 模型: 往来的唯一事实是 room 账本。这里读账本 (renderRoomRead), 不再从
    // transcript 现算 (chat-log.ts 已随 room-ui 退役)。chat = 绑定 room; with/role =
    // 只看那个人说的; 缺省 = 调用方所在全部 room 的 W-1 视图。
    http.register("POST /chats/read", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { role?: string; chat?: string; with?: string; since?: string; until?: string; limit?: number; per?: number; all?: boolean };
      const now = Date.now();
      const [chatRef, withRef, roleRef, sinceRef, untilRef] = [b.chat, b.with, b.role, b.since, b.until].map((x) => (x ?? "").toString().trim());
      const since = sinceRef ? parseWhen(sinceRef, now) : undefined;
      const until = untilRef ? parseWhen(untilRef, now) : undefined;
      if ((sinceRef && since === undefined) || (untilRef && until === undefined)) {
        json(res, 400, { ok: false, reason: "时间认不出 —— 写 `2h` / `30m` / `3d` (多久以前)、`14:30` (今天)、`09-30 14:30` 或 ISO 时间" });
        return;
      }
      const fromRef = withRef || roleRef;
      const from = fromRef ? whoRefOf(fromRef) : undefined;
      if (fromRef && !from) { json(res, 400, { ok: false, reason: "认不出这个地址: " + fromRef }); return; }
      const room = chatRef ? roomResolve(chatRef).room : undefined;
      if (chatRef && !room) { json(res, 404, { ok: false, reason: `认不出聊天 '${chatRef}' (wizard_roster 每行有 home 聊天名)` }); return; }
      const readScope = meReadScope(self, me);
      const states = (room ? [roomState(room)!] : roomStore.ids().map((id) => roomState(id)!).filter((s) => s && (readScope ? readScope(s) : s.members.has(whoKey(me))))).filter(Boolean);
      if (room && !states.length) { json(res, 404, { ok: false, reason: "没有这个 room 的账本: " + room }); return; }
      if (room && readScope && !readScope(states[0]!)) { json(res, 403, { ok: false, reason: ".me 只能读你的用户参与的 room; " + roomLabel(room) + " 不在其中" }); return; }
      const names = { nameOf: roomNameOf, roomLabel };
      const view = renderRoomRead(states, me, {
        ...(room ? { room } : {}),
        ...(from ? { from: fromRef } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(b.limit !== undefined ? { limit: Number(b.limit) } : {}),
        ...(b.per !== undefined ? { per: Number(b.per) } : {}),
        ...(b.all === true ? { all: true } : {}),
      }, names, now);
      const scope = [
        room ? (room.startsWith("user:") ? "单聊 " : "群 ") + (roomLabel(room) || room) : "你所在的全部 room",
        from ? roomNameOf(from) + " 说的" : "",
      ].filter(Boolean).join(" · ");
      json(res, 200, {
        ok: true,
        shown: view.shown,
        total: view.total,
        text: [
          `${scope} · ${view.shown} 条`,
          view.text || "(没有读到对话)",
          ...(view.earlier ? [`更早的: until="${view.earlier}"`] : []),
        ].join("\n"),
      });
    });

    // 频道历史 (read_channel): 注入的上下文不够时, wizard 自己按频道翻 / 搜。
    /** 频道历史 (企微 topic / 飞书 / Slack 话题群)。room_read 给频道 id 时也落到这里 (旧 read_channel 的路由保留)。 */
    const channelRead = async (res: import("node:http").ServerResponse, raw: { topic?: string; query?: string; limit?: number; since?: string; until?: string }): Promise<void> => {
      const topic = String(raw.topic ?? "").trim();
      if (!topic) { json(res, 400, { ok: false, reason: "给一个频道: `chat:<topic_id>` 或裸 topic_id (频道消息的上下文头里有 topic=)" }); return; }
      // .me 只读用户参与过的 room 所属的频道 (频道历史含他没出现过的帖子, 但频道本身他在里面; 他没出现过的频道一律不给)。
      const callerSelf = resolveSelf(raw as Partial<{ target: string; sessionId: string; tmuxPane: string }>);
      const callerMe = callerSelf ? roomSelfOf(callerSelf) : undefined;
      const chScope = callerSelf && callerMe ? meReadScope(callerSelf, callerMe) : undefined;
      if (chScope) {
        const base = channelKeyOf(cfg, topic) || (isForeignId(topic) ? topic : channelBaseOf(topic.replace(/^chat:/, "")));
        const ok = roomStore.ids().some((id) => { const st = roomState(id); return !!st && chScope(st) && channelKeyOf(cfg, id) === base; });
        if (!ok) { json(res, 403, { ok: false, reason: ".me 只能读你的用户参与的频道; " + topic + " 不在其中" }); return; }
      }
      const now = Date.now();
      const since = raw.since ? parseWhen(String(raw.since), now) : undefined;
      const until = raw.until ? parseWhen(String(raw.until), now) : undefined;
      if ((raw.since && since === undefined) || (raw.until && until === undefined)) {
        json(res, 400, { ok: false, reason: "时间认不出 —— 写 `2h` / `30m` / `3d` (多久以前)、`14:30` (今天)、`09-30 14:30` 或 ISO 时间" });
        return;
      }
      // 飞书 / Slack 话题群: 容器 id (整个群) 或话题 room id (只这个话题, 飞书走 container_id_type=thread) 交给对应传输读历史。
      if (isForeignId(topic)) {
        const t = registry.of(topic);
        if (!t?.history) { json(res, 400, { ok: false, reason: "这个传输读不了历史: " + topic }); return; }
        const text = await t.history(topic, {
          ...(raw.query ? { query: String(raw.query) } : {}),
          ...(raw.limit !== undefined ? { limit: Number(raw.limit) } : {}),
          ...(since !== undefined ? { since } : {}),
          ...(until !== undefined ? { until } : {}),
        });
        json(res, 200, { ok: true, text });
        return;
      }
      const r = await readChannel({ client: ws.client, cfg, log }, {
        topic,
        ...(raw.query ? { query: String(raw.query) } : {}),
        ...(raw.limit !== undefined ? { limit: Number(raw.limit) } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
      });
      json(res, r.ok ? 200 : 400, r);
    };
    http.register("POST /channel/read", async (req, res) => channelRead(res, (await readBody(req)) as Parameters<typeof channelRead>[1]));
    /** 一个 room 引用是不是**频道** (企微频道 id / 已认出的话题群, 或传输说它是容器): 频道本身没有 room,
     *  读它 = 读频道历史, 说它 = 开新帖。 */
    const channelReadRef = async (ref: string | undefined): Promise<string | undefined> => {
      const raw = (ref ?? "").trim();
      if (!raw) return undefined;
      const known = newPostTopicOfRef(raw, (x) => roomResolve(x).room, (base) => channelOf(cfg, base));
      if (known) return raw;
      return isForeignId(raw) && (await registry.of(raw)?.isContainer?.(raw).catch(() => false)) ? raw : undefined;
    };

    // 跟另一个 wizard 说一句话 (chat_ask): 「说」而不是「发送并等待」, 调用方写进 room 账本就返回,
    // 对方干完用 chat_reply 交代 (room 账本上的 duty 关账)。
    // 冷与否 = 缓存最近一次被碰 (最近一次真实请求的开始; 读不到退回 mtime) 距今多久 vs 它实际按多长 TTL 写的
    // (与 route_candidates 同一口径)。transcript 里没有分层写入记录时按 5min 兜底。
    const CACHE_TTL_FALLBACK_SEC = 300;
    const touchOf = (p: string): number => { try { return cacheTouchMs(p) || statSync(p).mtimeMs; } catch { return 0; } };
    const ttlOf = (p: string): number => (cacheTtlSec(p) || CACHE_TTL_FALLBACK_SEC) * 1000;
    type Reply = { status: number; body: Record<string, unknown> };
    // 交接队列的可观测性: 每个目标当前那场交接在哪个阶段、后面排了几场、在等什么 ——
    // 明确是排队 (已受理), 不是欠账。日志同口径 (handoff: 仍在队列 / 排队请求开工)。
    http.register("GET /handoff/status", (_req, res) => json(res, 200, { ok: true, handoffs: handoffs.status() }));

    // handoff 只清空原 pane 的原生上下文; 不更新 CLI 进程、工作目录或出生时的宪章。
    const clearForHandoff = (target: string, p: PendingHandoff, submitted: (attempt: NonNullable<PendingHandoff["clear"]>) => void) => {
      if (!handoffAllowed(target)) return Promise.resolve({ ok: false, reason: "handoff unavailable" });
      if (!p.clear && m.sessionInfo(target)?.sessionId !== p.sid) return Promise.resolve({ ok: false, reason: "native session changed before the clear attempt; refusing another clear" });
      return m.clearContext(target, p.clear, submitted, () => handoffAllowed(target));
    };

    /** 原地交接被拒的统一说法: 为什么不行 + 还能走的路。拒绝发生在写任何交接记录之前 ——
     *  一次按下去却认不出结果的 /clear, 只会换来一条假的 restarting 墓碑。 */
    const inPlaceClearRefusal = (why?: string): string =>
      `原地 handoff 已拒绝 (上下文未清空, 也没留交接记录): ${why ?? "这个后端没有可核验的原地 /clear 完成信号"}。还能走: ① 想换目录的话 handoff({brief, cwd}) —— daemon 在新 CLI 进程的新目录接简报; ② 让人在 CLI 里发 /new 另起会话, 再在该会话里接着干。`;

    /** 交接自己: 调用即受理 —— 简报由调用方给, daemon 排队等它这一轮说完后再动手; 已有一场在
     *  执行就排队到它之后 (不拒绝), 残余失败记录不参与 self 准入 (见 handoff.ts)。/handoff 点名
     *  点到自己与 /wizard/handoff-self 共用实现; 无端点核验的旧版 CLI 在这里明确拒绝 (能力缺失,
     *  不假装受理)。 */
    const handoffSelf = async (self: string, brief: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      if (!handoffAllowed(self)) return { status: 409, body: { ok: false, reason: "handoff unavailable" } };
      if (brief.length < 40) return { status: 400, body: { ok: false, reason: "brief 太短 —— 要写到零上下文也能接手: 目标 / 已完成 / 当前状态 / 下一步 / 关键文件与坑" } };
      const info = m.sessionInfo(self);
      const cwd = m.getCwd(self);
      const workspaceSwitch = !!cwd.pendingCwd && cwd.pendingCwd !== cwd.runningCwd;
      // 原地清空要先有可核验的完成信号才许按下去 —— 认不出来就不开工, 也别落一条交接
      // 记录 (那种记录只会在后面长成一条假的 restarting 墓碑)。换工作区走新进程, 不受此限。
      if (!workspaceSwitch) {
        const support = await m.nativeClearSupport(self);
        if (!support.ok) return { status: 409, body: { ok: false, reason: inPlaceClearRefusal(support.reason) } };
      }
      const r = handoffs.self(self, brief);
      return r.ok
        ? { status: 200, body: {
            ok: true,
            target: self,
            contextTokens: info?.contextTokens ?? 0,
            scheduled: true,
            ...(r.queuedBehind ? { queuedBehind: true, message: "已有一场交接正在执行；这次已受理排队，daemon 会在它结束后自动再执行一次。" } : {}),
            ...(workspaceSwitch ? {
              pendingCwd: cwd.pendingCwd,
              workspaceStatus: "queued_not_applied",
              message: `handoff 已受理；daemon 立即打断当前轮并启动新 CLI 在 ${cwd.pendingCwd} 中继续简报。旧进程不会原地切换目录。`,
            } : {}),
          } }
        : { status: 409, body: { ok: false, reason: r.reason } };
    };
    http.register("POST /handoff", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      if (!addrOf(body).trim()) { json(res, 400, { ok: false, reason: "要点名 (name) —— 交接你自己走 /wizard/handoff-self (MCP: handoff 不传 name, 带 brief)" }); return; }
      const resolved = resolvePeer(self, addrOf(body));
      if (!resolved.ok) { json(res, resolved.status, { ok: false, reason: resolved.reason, candidates: resolved.candidates }); return; }
      const target = resolved.target;
      if (refuseGuide(res, self, "handoff") || refuseGuide(res, target, "handoff", false)) return;
      const handoffRefusal = driveRefusalOf(self, target);
      if (handoffRefusal) { json(res, 403, { ok: false, target, reason: handoffRefusal }); return; }
      // 点名点到自己: 不能走「让它写简报」那条 (往正在生成的输入框里打字, 等自己等成
      // 死锁), 改走交接自己 —— 简报得由调用方自己给。
      if (target === self) {
        const brief = ((body as { brief?: string }).brief ?? "").toString().trim();
        if (!brief) { json(res, 400, { ok: false, reason: "这是交接你自己: 把简报写在 brief 里 (不传 name 即可)" }); return; }
        const r = await handoffSelf(self, brief);
        json(res, r.status, r.body);
        return;
      }
      const focus = ((body as { focus?: string }).focus ?? "").toString().trim();
      const timeoutMs = Math.min(Math.max(Number((body as { timeoutSec?: number }).timeoutSec ?? 600) || 600, 30), 7200) * 1000;
      // 与交接自己同一条准入: 原地清空要有可核验的完成信号, 没有就在写记录前拒绝。
      const targetCwd = m.getCwd(target);
      if (!(targetCwd.pendingCwd && targetCwd.pendingCwd !== targetCwd.runningCwd)) {
        const support = await m.nativeClearSupport(target);
        if (!support.ok) { json(res, 409, { ok: false, target, reason: inPlaceClearRefusal(support.reason) }); return; }
      }
      const r = await handoffs.other(target, focus, timeoutMs);
      json(res, r.ok ? 200 : r.status, r.ok ? { ok: true, target, brief: r.brief } : { ok: false, target, reason: r.reason, ...(r.brief ? { brief: r.brief } : {}) });
    });

    // ── Wizard: 会话的身份层 ────────────────────────────────────────────
    // 一个会话 (`chat:xxx#k`) 从此是一个 wizard: 一个全局唯一的名字 (默认会话出生时
    // 取聊天名, 克隆取自己的名字)、一句职责、一份跨会话的记忆、一条家谱。身份不靠"在对话里讲一遍"
    // 维持 —— spawn 时以 `--append-system-prompt` 压进那个进程, `/clear` 抹不掉、
    // 上下文窗口也挤不掉。
    // 这里只做三件事: 读身份、改身份、按身份生/收克隆。tmux 一概不碰, 动作全在
    // mirror-bridge。
    const bornOf = (t: string): number | undefined => firstStamp(m.sessionInfo(t)?.jsonlPath ?? "");
    // 领主表 (人 2026-11-18): <bot, role, workspace> 唯一的人物设定; wizard 记录是它的分身。
    const classes = loadClassStore(join(expandHome(cfg.daemon.stateDir), "classes.json"));
    // 名册 / room 表变了 (新成员出生、新 room 开出): 作废 world 快照并现推给 svr。world 快照在后面才建 (见 setWorldFactsProvider),
    // 先挂空实现 —— boot 早期的写 (迁移 / 回填) 不必推, 之后由那里换成真的。
    let factsChanged = (): void => {};
    const wizards = bindWizardStore(loadWizardStore(cfg.wrc.mirror.wizardsFile, bornOf, classes, () => factsChanged()));
    // v3 身份迁移必须先于任何别的写盘 (backfillBorn/settleAll 都会 upsert, 会把老记录
    // 顺手迁成「没备份」的形态)。幂等: 已迁完的 boot 这里是一次空跑。
    const ident = migrateIdentities(wizards, cfg.wrc.mirror.wizardsFile);
    if (ident.migrated) log.child({ mod: "wizard" }).info({ migrated: ident.migrated, backup: ident.backup }, "v3 identity migration applied");
    else if (ident.skipped) log.child({ mod: "wizard" }).warn({ reason: ident.skipped }, "v3 identity migration skipped");
    // 同身份的化身前一轮可能各写了一份身份级字段 (职责 / 记忆): 开机收敛一次, 幂等。
    const reconciled = reconcileKin(wizards);
    if (reconciled > 0) log.child({ mod: "wizard" }).info({ reconciled }, "identity kin reconciled");
    // 存量名册补 tier / 修掉过期的 tier (聪明度只认它): 按此刻记下的模型 + effort 反查档位表。
    // 只写反查得出的结果 —— 表外模型 (kimi 之类) 不覆盖原值, 原记录仍是唯一证据。幂等。
    {
      let fixed = 0;
      for (const rec of wizards.all()) {
        const info = m.sessionInfo(rec.target);
        if (!info?.model.trim()) continue;
        const probe = tierOfModel(cfg, info.cli, info.model, info.effort, rec.tier);
        if (probe.tier && probe.tier !== rec.tier) { wizards.upsert(rec.target, { tier: probe.tier }); fixed += 1; }
      }
      if (fixed) log.child({ mod: "wizard" }).info({ fixed }, "tier backfilled from model + tiers table");
    }
    // ── room 账本 (docs/archive/room/wiring.md A): hub 实例化 + /room/* HTTP ──────
    // room 是唯一的沟通对象: 人话 (inbound) 与 wizard 工具都 append 进同一份账本
    // (daemon/room-hub.ts), 唤醒按 seen 游标重算, 镜像按 §3a 一条规则。旧的路由 /
    // 事件表这一步还并行活着 (B/C 节再拆), 这里只把新面接上。
    const roomsDir = roomsDirOf(cfg.daemon.stateDir);
    // 节点副本表 (阶段 2 步骤 4): 表里的 id 是中枢 room 的只读副本 —— RoomStore 拒本地 append, 只有下行写口能写。
    const replicaTable = openReplicaTable(cfg.daemon.stateDir, log.child({ mod: "node-link" }));
    const roomStore = openRoomStore(roomsDir, {
      isReplica: replicaTable.is,
      // 任何落盘 (本地写 / 下行) 之后叫醒挂着的 pull (中枢侧; 没有节点在拉时是空操作)。
      onAppend: (id, ops) => hubFeed?.notify(id, ops),
      archiveDir: roomsArchiveDirOf(cfg.daemon.stateDir),
      log: (msg, extra) => log.info({ mod: "room", ...(extra ?? {}) }, "room-archive: " + msg),
    });
    roomOfHashHook = (h) => roomStore.roomByHash(h);
    /** 本机自己的 room (去掉节点副本): 会写系统行的扫描器 (看门狗 / 逾期 / stale-gc / tidy) 只扫这些 —— 副本 room 的系统行由中枢写。 */
    const localRoomIds = (): string[] => roomStore.ids().filter((id) => !replicaTable.is(id));
    chatOwnerHook = (k, alive) => chatOwnerIn(roomStore, k, alive);
    roomHostsOfChannel = (topic) => [...new Set([...topicRoomsOf(cfg, topic, roomStore.ids()), ...postsOfChannel(cfg, topic).filter((b) => roomStore.ids().includes(b))])]
      .flatMap((r) => {
        const s = roomState(r);
        const h = s ? roomHost(s) : undefined;
        const w = h?.kind === "wizard" ? wizards.byUid(h.id) : undefined;
        if (!w) return [];
        const identity = identityOfRec(w);
        return [{ identity, name: wizardStore()?.classes?.get(identity)?.name ?? w.name }];
      });
    /** 损坏的 room 文件 (RoomBroken) 不挡 boot, 也不参与任何判定 —— 只记一行。 */
    // 同一个坏账本每次判定都会被读到 (唤醒泵 / 看门狗 / 催办各一遍), 同一错误只记一次, 否则日志里一天几千行同一条。
    const brokenWarned = new Map<string, string>();
    const roomState = (id: string): RoomState | undefined => {
      try { return roomStore.get(id); } catch (e) {
        const err = errText(e);
        if (brokenWarned.get(id) !== err) { brokenWarned.set(id, err); log.warn({ mod: "room", room: id, err }, "room: 账本损坏, 跳过 (同一错误只记一次)"); }
        return undefined;
      }
    };
    /** 看一眼 room, 不恢复归档 (归档 room = 轻状态): 显示名 / 存在判断用。要读写一律 roomState (会先恢复)。 */
    const roomPeek = (id: string): RoomState | undefined => {
      try { return roomStore.peek(id); } catch { return undefined; }
    };
    /** 这个 wizard 此刻跨 room 手上未关的 duty (host 槽位读时求值)。 */
    const heldDuties = (who: Who): Duty[] =>
      roomStore.ids().flatMap((id) => { const s = roomState(id); return s ? dutiesHeldBy(s, who) : []; });
    const dutyLine = (d: Duty): string => d.msg + " " + (d.last?.status ?? "open");
    /** 摘 lead (方案 B, 见 leadSettled): 有 duty 关账后跑一遍, boot 再跑一遍带老记录。
     *  lead 全机就几个, 每个只查自己 leadOf 那几条, 不扫全表。 */
    const settleLeads = (boot = false): void => {
      for (const rec of wizards.all()) {
        if (!rec.lead || !rec.uid) continue;
        const who: Who = { kind: "wizard", id: rec.uid };
        const open = (msg: string): boolean => {
          const room = roomStore.roomOfMsg(msg);
          const s = room ? roomState(room) : undefined;
          return !!s && dutiesHeldBy(s, who).some((d) => d.msg === msg);
        };
        const facts = { open, boot, occupied: boot && heldDuties(who).some((d) => occupies(d, who)) };
        if (!leadSettled(rec, facts)) continue;
        wizards.upsert(rec.target, { lead: undefined, leadOf: undefined });
        log.info({ mod: "lead", target: rec.target, leadOf: rec.leadOf ?? [], boot }, "lead: 领的活都关账了, 摘 lead");
      }
    };
    /** 占位气泡表 (cutmap A-4; 实现与收口时机见 bubble-table.ts): 企微 msgid → {frame, expires} 与飞书这类 → {handle, room, row, expires} 共用一张。
     *  人话行 append 时写 (企微 B 节接 inbound, 飞书在落行后), 第一条 re 它的 reply 用它把占位收口 ——
     *  bridge 的 replyBubbles 只认自己 dispatch 过的 event id, room 的人话行不再走
     *  dispatch, frame / 句柄只能由 daemon 自己记。TTL = bubble.expires, 落盘扛 reload。 */
    const bubbleFrames = loadJsonMap<Bubble>(join(expandHome(cfg.daemon.stateDir), "bubble-frames.json"), (rows) => gcBubbles(rows, Date.now()), { strict: true });
    const bubbleLog = log.child({ mod: "room" });
    const bubbles = createBubbleTable({
      store: bubbleFrames,
      coverFrame: async (frame, msgid, md) => { await ws.client.replyStream(frame as Parameters<typeof ws.client.replyStream>[0], msgid, md, true); },
      openCard: (h, md) => registry.byId(h.transport, h.account)?.placeholder?.open(h, md) ?? Promise.resolve(undefined),
      // 与 sendChatText 同口径: 先挂 .name 链接, 页脚 / 分页 / 空消息 gate 由 registry 的出站中间件补
      coverCard: (room, h, md) => registry.coverPlaceholder(room, h, { md: linkTags(room, md) }),
      closeCard: async (h) => { await registry.byId(h.transport, h.account)?.placeholder?.close(h); },
      openAck: (h) => registry.byId(h.transport, h.account)?.ack?.open(h) ?? Promise.resolve(undefined),
      closeAck: async (h) => { await registry.byId(h.transport, h.account)?.ack?.close(h); },
      rowOpen: (room, row) => {
        try {
          return rowOpenIn(roomState(room), row);
        } catch { return undefined; }
      },
      log: bubbleLog,
    });
    const rememberBubbleFrame = bubbles.rememberFrame;
    const coverBubble = bubbles.cover;
    /** 频道帖里**已经开出去**的残留流 (3.0.11 及以前挂的「…」): 帖子原生 aibot 会话里的流气泡
     *  不会自己消失 —— 真机 2026-12-05: 3.0.11 挂的三个「…」在帖下挂了几十分钟, 人反复报。
     *  开机 (首次 WS 认证) 时把表里认得的频道流逐条 finish 掉再清表。必须走 installChannelTransport
     *  抓下的**原始** replyStream: 频道拦截层会把 finish 改判成评论, 收不了流。 */
    const reapStaleChannelStreams = (): void => {
      const raw = rawReplyStream(ws.client);
      if (!raw) return;
      for (const [msgid, hit] of Object.entries(bubbleFrames.all())) {
        if (isHandleBubble(hit)) continue;
        const from = (hit?.frame as { body?: { compat_info?: { source?: string } } })?.body?.compat_info?.source;
        if (from !== "channel") continue;
        void raw(hit.frame, msgid, " ", true)
          .then(() => log.info({ mod: "room", msgid }, "channel: 残留流已收口"))
          .catch((e: unknown) => log.warn({ mod: "room", msgid, err: errText(e) }, "channel: 残留流收口失败 (流可能已过期)"))
          .finally(() => { try { bubbleFrames.drop(msgid); } catch { /* 落盘失败下次再来 */ } });
      }
    };
    let reapedStaleStreams = false;
    const sweepStaleStreams = (): void => {
      if (reapedStaleStreams) return;
      reapedStaleStreams = true;
      reapStaleChannelStreams();
    };
    ws.client.on("authenticated", sweepStaleStreams);
    if ((ws.client as { isConnected?: boolean }).isConnected) sweepStaleStreams();
    // ── hub ports ────────────────────────────────────────────────────────
    /** uid → 现在的 target / 名字 / 直属 parent (投递与渲染那一刻现查, 改名跟着走)。 */
    /** 远端成员 (rec.node) 多带 remote: 中枢没有它的 pane, 泵 / 冷启动 / 判忙都按它分流 (链路 = svr 45s 内报过这个节点)。 */
    const roomWizardOf = (uid: string): { target: string; name: string; parentUid?: string; remote?: { node: string; linkUp: boolean } } | undefined => {
      const rec = wizards.byUid(uid);
      if (!rec) return undefined;
      const parent = rec.parent ? wizards.get(rec.parent) : undefined;
      return {
        target: rec.target,
        name: settleName(wizards, chatNameOf(cfg, rec.target), rec.target) || rec.target,
        ...(parent?.uid ? { parentUid: parent.uid } : {}),
        ...(rec.node ? { remote: { node: rec.node, linkUp: nodeAttach.statusView().links.some((l) => l.nodeId === rec.node) } } : {}),
      };
    };
    /** 本地成员停在审批卡 ("card") / CLI 确认框 ("prompt") 上没有 (overdue 的 isParked 与节点忙闲上报共用)。 */
    const localParked = async (target: string): Promise<"card" | "prompt" | false> =>
      m.parkedNow(target) ? "card" : (await m.parkedOnPrompt(target)) ? "prompt" : false;
    const roomNameOf = (w: Who): string =>
      // 节点上: 中枢成员不在本机名册, 名字取下行 rows.names 记在副本表里的 (步骤 5)。
      w.kind === "wizard" ? "." + (roomWizardOf(w.id)?.name ?? replicaTable.nameOf(w.id) ?? w.id)
        : w.kind === "human" ? displayUser(userNames.table(), w.id)
        : (extNameOf(w) ? extLabel(extNameOf(w)!) : SYSTEM_AUTHOR);
    /** 镜像进 IM 气泡的名字 (人面): wizard 走显示名 (me 分身 `me-<昵称>`); 系统面 / 寻址仍是 roomNameOf。 */
    const bubbleNameOf = (w: Who): string => {
      const shown = w.kind === "wizard" ? shownMeOf(roomWizardOf(w.id)?.target ?? "") : undefined;
      return shown ? "." + shown : roomNameOf(w);
    };
    /** 引导化身, 或未绑定群 / 幽灵房里的成员: 不逾期催、不走 stale-gc、不收账 ——
     *  收了 / 催了只会把引导唤起再把同一个问题问人一遍 (24h 循环)。 */
    const quietWizard = (uid: string, room: string): boolean => {
      if (isGuideManifestation(wizards.byUid(uid))) return true;
      const s = roomState(room);
      return !!s && roomKindOf(s) === "wecom-group" && needsOnboarding(cfg, wizards, room);
    };
    const roomLabel = (room: string): string => {
      // host 起的名字是显式别名, 优先于聊天名与成员拼名 (对 dm 也生效; 只影响显示, 寻址仍只认 id)。
      // 用 roomPeek: 给一个归档 room 起显示名不该把它恢复出来 (room_search 命中冷 room 就是这条路)。
      const s = roomPeek(room);
      if (s?.title) {
        const shown = webShownTitle(room, s.title);
        if (shown) return shown;
      }
      if (isMeRoom(room)) return (chatNameOf(cfg, dmRoomOfUser(meUserOf(room))) || meUserOf(room)) + " 的 me";
      // 单聊默认名 = 第一条发出的消息缩略 (谁发都行), 设置过 room 名才用 room 名 (上面 title 已优先)。
      if (s && isSingleChatRoom(room, s.kind)) {
        const ask = firstSayOf(s);
        if (ask) return ask;
      }
      if (room.startsWith("dm:")) {
        const pair = dmPeers(room);
        if (!pair) return room;
        // 空 dm (还没有任何消息) 才回落到成员名; 拉进第三人之后按当前全员列。
        const ms = s ? [...s.members.values()].map((m) => m.who) : [];
        const onlyPair = !ms.length || ms.every((w) => w.kind === "wizard" && pair.includes(w.id));
        return onlyPair ? memberLabel(pair.map((u) => roomWizardOf(u)?.name ?? u)) : memberLabel(ms.map(roomNameOf));
      }
      if (room.startsWith("adhoc:")) return memberLabel([...(s?.members.values() ?? [])].map((x) => roomNameOf(x.who))) || room;
      // topic room: 「频道名 · 帖 xxxxxx」(频道名沿用 chat-name 键 chat:<topic_id>; 没起名用 id 前 8 位)。
      const tr = parseThreadRoomId(room);
      if (tr) return topicRoomLabel(tr, channelNameOf(cfg, tr.channel));
      return chatNameOf(cfg, room) || room;
    };
    /** 频道 room 判据: 进程内见过的 topic (事件登记) **或** channel-posts 认识且没有根帖的频道。
     *  只看 isTopicChat 不够 —— reload 后 topics 是空的, 频道 room 会被当成帖子 room, 出站走
     *  send_reply(post_id="") 被企微 40058 拒掉 (2026-11-24 实测: send_file 进频道首条即此)。 */
    const isChannelRoom = (base: string): boolean => {
      if (isTopicChat(base)) return true;
      const ref = channelRefOf(cfg, base);
      return !!ref && !ref.post;
    };
    // 入站挂占位气泡前的判据 (见 topicSourceHook): 出站目标与 roomMirror 的 planOutbound 同一套 deps。
    topicSourceHook = (source) => topicOutboundSource(source, {
      isTopic: isChannelRoom,
      postRefOf: (base) => postRefOf(cfg, base),
      topicRefOf: (room) => parseTopicRoomIdWith(room, knownChannels(cfg)),
    });
    /** 绑定 room 的镜像出站 (§3a): 覆盖占位 > 媒体 > topic 评论 > wx > 群消息。
     * 返回 true = 已成功交给传输 (hub 拿它打 O3 的 room: mirrored; 内部失败各路径自己 warn)。 */
    /** 一条消息 id (全机唯一) 所在的 room + 那一行 (跨 room 的转发 / 引用用)。 */
    const locateMsg = (id: string): Located | undefined => {
      const room = roomStore.roomOfMsg(id);
      const state = room ? roomState(room) : undefined;
      const row = state?.byId.get(id);
      return room && state && row ? { room, state, row } : undefined;
    };
    const roomMirror = async (row: MsgRow, cover?: MsgRow): Promise<boolean> => {
      // me-room 出站: 占位气泡覆盖 (回发生地) > 文件/正文兜底发用户私聊; 带 .me 独立对话标注。
      if (isMeRoom(row.room)) {
        return meRowMirror(row, cover, {
          authorTargetOf: (u) => roomWizardOf(u)?.target,
          coverBubble,
          sendMedia: (principal, f) => sendMedia(principal, f),
          notify: (principal, md) => notifyChat(principal, md),
          rowById: (room, id) => roomState(room)?.byId.get(id),
          latestSaid: (room) => latestSaidOf(roomState(room)?.msgs),
          // 人被 .me 点名的位置是频道 / 帖子 (那行带 src): 评论回那条原帖, 被企微拒就回退
          // 发新帖并带引用标注 (人 2026-11-24 拍板) —— 不再把答案发去私聊。
          replyToSource: async (r, said, md) => {
            const base = said.src ?? "";
            if (isForeignId(base)) return false; // 飞书 / Slack 话题: 企微频道 API 够不着, 走普通回落
            const ref = channelRefOf(cfg, base);
            const topicId = ref ? ref.channel : isChannelRoom(base) ? base.slice("chat:".length) : "";
            if (!topicId) return false;
            const postId = said.post || ref?.post || "";
            let topicMedia: TopicMedia | undefined;
            if (r.files?.length) {
              const imageIds: string[] = [];
              const inline: Array<{ mediaId: string; name: string }> = [];
              for (const f of r.files) {
                const up = await uploadMediaId(ws.client, base, { path: f.path, kind: f.kind, name: f.name }, log);
                if (!up.ok) { log.warn({ mod: "room", room: r.room, file: f.path, reason: up.reason }, "me: 频道素材上传失败 (只影响传输, 不回滚)"); continue; }
                if (up.kind === "image") imageIds.push(up.mediaId);
                else inline.push({ mediaId: up.mediaId, name: up.name });
              }
              if (imageIds.length || inline.length) topicMedia = { ...(imageIds.length ? { imageIds } : {}), ...(inline.length ? { files: inline } : {}) };
            }
            const full = withBubbleFooter(linkTags(r.room, md), r.room);
            const quote = replyQuote(r);
            const child = log.child({ mod: "channel" });
            // 频道帖子的正文 (没有 post 可评论) / 帖子 room 认不出根帖: 直接发新帖。
            if (!postId) {
              void sendTopicPost(ws.client, child, topicId, quote ? quote + full : full, topicMedia)
                .catch((e: unknown) => log.warn({ mod: "room", room: r.room, topicId, err: errText(e) }, "me: 频道发帖失败"));
            } else {
              void sendTopicReplyOrPost(ws.client, child, topicId, postId, full, quote ? quote + full : full, topicMedia)
                .catch((e: unknown) => log.warn({ mod: "room", room: r.room, topicId, postId, err: errText(e) }, "me: 评论回原帖失败"));
            }
            return true;
          },
        });
      }
      // web 1:1 room: 账本本身就是通道 (网页靠轮询账本看到答复), 没有任何东西要推 (web 适配器的 send 也是 no-op ok)。
      if (isWebRoom(row.room)) return true;
      // 引用转发: 先发被转那几条 (原作者头, daemon 截取, 不经模型), 再发本行的增量 (同群已看过的改成引用块) —— 先转发, 再总结。
      // forwardPlan 去掉了 forward, 递归只走一层; 认不出的引用 (账本被清) 只丢引用, 增量照发。
      if (row.forward?.length) {
        const srcs = row.forward.flatMap((id) => { const l = locateMsg(id); return l ? [l] : []; });
        const plan = forwardPlan(row, srcs, { nameOf: roomNameOf, askOf: (l) => (l.row.re ?? []).map((id) => l.state.byId.get(id)).find((r) => r?.kind === "ask" || r?.kind === "task") });
        let ok = true, c = cover;
        for (const pre of plan.pre) { ok = (await roomMirror(pre, c)) && ok; c = undefined; }
        return plan.row.text.trim() || plan.row.files?.length ? (await roomMirror(plan.row, c)) && ok : ok;
      }
      const chat = row.room;
      // 出站目标源 (设计稿 §4.2): reply 跟所 re 那行的 src (缺省 = 主源), say / file / notify 回主源。
      // src 缺省路径 = out === chat = 现行为, 存量账本一比特不变。
      const { source: out, fellBack } = outboundSourceOf(row, (id) => roomState(chat)?.byId.get(id));
      if (fellBack) log.warn({ mod: "room", room: chat, re: row.re }, "room: reply 的 re 在本 room 账本里查不到, 出站回落主源");
      const authorTarget = row.author.kind === "wizard" ? roomWizardOf(row.author.id)?.target : undefined;
      const plain = row.text.trim() || (row.files?.length ? "📎 " + row.files.map((f) => f.name).join(", ") : "");
      // 收话人: 显式点名的 wizard (to) + 被答复那条消息的 wizard 作者 (re), 去掉自己与重复。
      const replied = (row.re ?? []).flatMap((id) => roomState(chat)?.msgs.find((r) => r.id === id)?.author ?? []);
      const addressees = authorTarget
        ? [...new Set([...(row.to ?? []), ...replied].filter((w) => w.kind === "wizard" && w.id !== row.author.id).map(bubbleNameOf))]
        : [];
      // 欠人的提问 (need / 点名人的 ask): 正文头加醒目前缀 + @ 被问的人, 账本里的正文不动。
      // web 来的人话 (via:"web", 只有这类 inbound 行会镜像出去): 由 bot 代发进 IM, 正文头 `[web] <显示名>：` (webSayHead; 记号在前, 名字不在行首) 标明是谁从网页说的 (显示名走 /me 用户名表)。
      const webSaid = row.via === "web" && row.author.kind === "human";
      const body = webSaid ? (plain ? `${webSayHead(displayUser(userNames.table(), row.author.id))}${plain}` : "")
        : plain ? humanAskHead(row, bubbleNameOf) + addressed(addressees, plain) : "";
      // 头像 / 尾部署名都由 tracker 从正文头反解 —— 覆盖占位气泡也必须带这个头,
      // 否则那条气泡既没有身份也没有 rolepage 链接 (它就是人点名的那个 wizard 的答复)。
      // web 人话是「人」在说话, 不是系统行: 不套系统头。
      const md = webSaid ? body : roomBubble(authorTarget, body);
      const plan = planOutbound(out, row, {
        wxOwns: (id) => wx.owns(id),
        isTopic: isChannelRoom,
        postRefOf: (base) => postRefOf(cfg, base),
        topicRefOf: (room) => parseTopicRoomIdWith(room, knownChannels(cfg)),
        channelAction: (r) => channelOutboundOf(r, (id) => roomState(chat)?.byId.get(id)?.post),
      });
      // 占位气泡盖在人话行的发生源上; 与这行的目标源不是同一个就不盖 (退回普通发送, 流由 hardTimer 收口)。
      // 帖子 / 频道 room 不盖: 它们的答复必须落进评论区 (send_reply), 盖到原生 aibot 会话里的那条
      // stream 回复帖子下看不到, 还会带上入站帧的整帖引用 → 企微渲染成「[不支持的内容]」。
      if (mayCoverPlaceholder(plan) && cover?.ext && body && bubbleSourceOf(cover) === out) {
        if (await coverBubble(cover.ext, md)) return true;
      }
      // 存档频道没有群 chatid: 素材先换 media_id, 随 send_post 的 image_list (图片) / inline_file_list (其余) 一起带 ——
      // 直接用 sendMediaMessage 发到那里只会被频道出站补丁当「不支持的 msgtype」丢掉 (channel.ts)。
      // 帖子 (post) 的素材由适配器自己上传 (随 registry.send 的 files 带), 群 / 微信照旧逐个 sendMedia。
      let topicMedia: TopicMedia | undefined;
      if (row.files?.length && fileRouteOf(plan) === "topic-media") {
        const imageIds: string[] = [];
        const inline: Array<{ mediaId: string; name: string }> = [];
        for (const f of row.files) {
          const up = await uploadMediaId(ws.client, out, { path: f.path, kind: f.kind, name: f.name }, log);
          if (!up.ok) { log.warn({ mod: "room", room: chat, file: f.path, reason: up.reason }, "room: 频道素材上传失败 (只影响传输, 不回滚)"); continue; }
          if (up.kind === "image") imageIds.push(up.mediaId);
          else inline.push({ mediaId: up.mediaId, name: up.name });
        }
        if (imageIds.length || inline.length) {
          topicMedia = { ...(imageIds.length ? { imageIds } : {}), ...(inline.length ? { files: inline } : {}) };
        }
        if (!body && !topicMedia) return false;
      } else if (row.files?.length && fileRouteOf(plan) === "send-media") {
        let filesOk = true;
        for (const f of row.files) {
          const r = await sendMedia(out, { path: f.path, kind: f.kind, name: f.name, ...(row.text.trim() ? { description: row.text } : {}) });
          if (!r.ok) { filesOk = false; log.warn({ mod: "room", room: chat, file: f.path, reason: r.reason }, "room: 镜像媒体发送失败 (只影响传输, 不回滚)"); }
        }
        if (!body) return filesOk;
      }
      if (plan.via === "wx") {
        const r = wx.sendFinal(plan.chatId, wxMarkdown(md), row.id);
        if (r.state === "failed") { log.warn({ mod: "room", room: chat, src: out, reason: r.reason }, "room: wx 镜像失败"); return false; }
        return true;
      }
      if (plan.via === "channel") {
        // 频道: 回话 (reply 且 re 到带 post 的评论行) = 评论回原帖; 主动说 = 新帖 (§2.3)。
        if (plan.action === "reply") {
          // 企微只允许评论 @ 过 bot 的帖子; 被拒就回退新帖 (带引用), 不让交代静默丢失。
          const quote = replyQuote(row);
          const post = plan.post ?? "";
          if (authorTarget) postAsChannelReply(authorTarget, out, post, body, quote, topicMedia);
          else {
            const full = withBubbleFooter(linkTags(out, md), out);
            void sendTopicReplyOrPost(ws.client, log.child({ mod: "room" }), plan.topicId, post, full, quote ? quote + full : full, topicMedia)
              .catch((e) => log.warn({ mod: "room", room: chat, src: out, post, err: errText(e) }, "room: topic 评论回帖失败"));
          }
          return true;
        }
        if (authorTarget) postAsTopic(authorTarget, out, body, topicMedia);
        else void sendTopicPost(ws.client, log.child({ mod: "room" }), plan.topicId, withBubbleFooter(linkTags(out, md), out), topicMedia)
          .catch((e) => log.warn({ mod: "room", room: chat, src: out, err: errText(e) }, "room: topic 镜像失败"));
        return true; // 已交给传输; 异步失败由上面的 catch 记 warn
      }
      // 帖子 / 群: 交给 registry (of(room).send)。帖子一律评论到根帖 (副源帖子 = 绑进本 room 的那条帖, 企微侧地址仍查 channel-posts:
      // registryRoomOf 把它换成 topic:<T>/<P> 这个适配器认得的 thread 房); 群 / 单聊照旧发源本身。正文怎么署名各路各有各的 principal
      // (作者头 / 房间 / 作者本人), 在这里排好; 中间件再按房间补一道 (已带尾部的幂等放过)。
      const dest = registryRoomOf(plan, out);
      if (plan.via === "post") {
        const text = authorTarget
          ? linkTags(out, withBubbleFooter(headed(ownHead(authorTarget), body, "\n\n"), authorTarget))
          : withBubbleFooter(linkTags(out, md), out);
        const r = await registry.send(dest!, { md: text, ...(row.files?.length ? { files: row.files } : {}) });
        if (!r.ok) log.warn({ mod: "room", room: chat, src: out, reason: r.reason }, "room: post 镜像失败");
        return r.ok;
      }
      return sendChatText(out, authorTarget ? headed(ownHead(authorTarget), body, "\n\n") : md);
    };
    const roomLog = log.child({ mod: "room" });
    let monitorPreflight: ((target: string) => Promise<void>) | undefined;
    let monitorFallbackScan: (() => Promise<unknown>) | undefined;
    let monitorPerceive: ((rooms: ReadonlyMap<string, readonly MsgRow[]>) => Promise<"ok">) | undefined;
    /** perceptron 走一次性判决 (wrc.channel.monitor.mode, 每次现读): 唤醒不贴 pane, 由 monitorPerceive 直接判。 */
    // 判一次 (auto: 后端有 -p 就 oneshot, 没有回 pane); 显式 oneshot 而后端不支持 = 告警一次 (同一条文案只记一回)。
    const warnedMode = new Set<string>();
    const perceiveMode = (): "oneshot" | "pane" => {
      const b = resolveCliBackend(cfg.wrc);
      const v = judgePerceiveMode(cfg.wrc.channel.monitor.mode, { name: b.name, hasOneShot: !!b.oneShotArgs });
      if (v.warn && !warnedMode.has(v.warn)) { warnedMode.add(v.warn); log.warn(v.warn); }
      return v.mode;
    };
    perceiveMode();   // 启动即判一次: 配置错位在启动日志里就能看到, 不等第一条人话
    const oneShotMonitor = (target: string): boolean =>
      wizards.get(target)?.kind === "monitor" && perceiveMode() === "oneshot";
    // 本 room 的 host 槽位 (读时求值): 频道帖子 room 还没有 host 时就地领号新开**本 room** 的分身 (绝不借用别的 room 的 host)。
    // room_activate 的 `to:host` 与 perceptron 判决兜底共用。
    const hostOfRoom = (roomId: string): Who | undefined => {
      const s0 = roomState(roomId);
      if (s0 && !roomHost(s0)) {
        const key = channelKeyOf(cfg, roomId);
        if (key) seatChannelRoom(roomId, key);
      }
      const s1 = roomState(roomId);
      return s1 ? roomHost(s1) : undefined;
    };
    // 统计事件的只读旁路: hub 的每次落账先交给 statEventsOfOps (停滞类 sys 行 / 叫醒延迟), 落账成功后才记; 任何一步出错都不影响账本写入。
    const hubStore: RoomStore = {
      ...roomStore,
      // 新 room 开出来 (IM 侧新建会话 / 帖子 / web 1:1): svr 的账本现读就有, 但 room 的频道指针 / 名字要随名册快照过去 —— 现推一次。
      ensure: (id, open) => {
        const had = !!roomStore.get(id);
        const s = roomStore.ensure(id, open);
        if (!had) factsChanged();
        return s;
      },
      append: (id, raw) => {
        // 兜底闸: 远端成员的 join 只认入座写的那种 (role remote, 过了 seat 准入) —— 任何别的入口 (点名 / 邀请 / dm / 开 room / 重入座)
        // 漏网拉它进来的那一行在落盘前丢掉并告警。各入口自己先拒并说明原因, 这里只防漏。
        const ops = dropUnseatedRemoteJoins(raw, (uid) => !!wizards.byUid(uid)?.node);
        if (ops.length !== raw.length) roomLog.warn({ room: id, dropped: raw.length - ops.length }, "room: 拦下远端成员的非入座 join (远端成员只经 corps seat 入座)");
        let events: ReturnType<typeof statEventsOfOps> = [];
        try { events = statEventsOfOps(roomStore.get(id), ops, (uid) => wizards.byUid(uid)?.target); } catch { /* 统计不拦账本 */ }
        const s = roomStore.append(id, ops);
        if (events.length) recordStatRows(events);
        if (ops.some((o) => o.op === "open")) factsChanged();
        return s;
      },
    };
    const hub = createRoomHub({
      store: hubStore, log: roomLog, stat: recordStatRows,
      // 短 id 补全的依据: 每一批成功投递过哪些行, 落 stateDir (轮终 / reload 后仍能反查)。
      deliveryLog: openShortIdLog(join(expandHome(cfg.daemon.stateDir), "short-id-deliveries.json")),
      // 结构化投递账 (P2-1): 每次投递尝试一行, 7 天后开机清掉; 「为什么没投进去」不再去 50MB 日志里捞。
      delivery: openDeliveryLog(expandHome(cfg.daemon.stateDir), roomLog),
      endedOf: (target) => !!wizards.get(target)?.endedAt,
      wizardOf: roomWizardOf, nameOf: roomNameOf, roomLabel,
      mirror: roomMirror,
      // 一次性判决的 perceptron 没有 pane 要等 (旧 pane 若还在, 它忙不忙都与判决无关)。
      live: (target) => (oneShotMonitor(target) ? Promise.resolve(false) : m.paneAliveFor(target)),
      idle: (target) => m.idleNow(target),
      perceive: (_uid, target, rooms) => (oneShotMonitor(target) && monitorPerceive ? monitorPerceive(rooms) : undefined),
      // 缺省 room / 本轮唤醒的消息 / defaultFor 在 reload 后回落读投递记录的依据。
      // 只答「确定闲/忙」, 判不出返 undefined —— 交给 room-hub 用落盘批次 + 会话活跃补判;
      // 不能写死 === false: codebuddy 的 idleVerdict 只能说 idle / undefined, reload 中派活会静默丢 for。
      inRound: (target) => {
        const v = m.idleVerdict(target);
        return v === undefined ? undefined : !v;
      },
      activeAt: (target) => m.lastRecordAt(target),
      // 判忙升级前的「真在干活」判据 (P0-1): 悬着 tool_use = 长工具调用在执行 (执行期间
      // transcript 不写行), 挂着审批卡 = 在等人点。两者都空才是真卡住, 才 Esc。
      inFlight: (target) => m.inFlight(target),
      refused: (target) => m.refused(target),
      blockedStall: (target) => blockedStall(m.stallOf(target)),
      inApproval: (target) => {
        const sid = m.sessionInfo(target)?.sessionId;
        return !!sid && listPending().some((p) => p.meta.sessionId === sid);
      },
      interrupt: async (target) => {
        const r = await m.interruptPane(target);
        if (!r.ok) roomLog.warn({ target, reason: r.reason }, "room: Esc 打断失败 (照常投递本条)");
      },
      onClosed: () => { settleLeads(); void bubbles.sweep(); },
      replyHintWindow: () => cfg.rooms?.replyHint?.window ?? 10,
      // 节点副本 room: 照行上的 wake 投递, seen 改上报中枢 (覆盖层挡重投), 系统行扫描跳过。
      replica: {
        is: replicaTable.is,
        seenFloor: (uid, room) => nodeDownlink?.seenFloor(uid, room),
        reportSeen: (uid, room, seq, at) => nodeDownlink?.reportSeen(uid, room, seq, at),
      },
      tailOf: (target, triggers) => humanWakeTail({ ...wakeTailPorts(cfg, m), postNameDue: (t, r) => postNameDueFor?.(t, r) === true, markPostNamed: (r) => postNameMark?.(r), roomNameDue: (t, r) => roomNameDueFor?.(t, r) === true, markRoomNamed: (r) => roomNameMark?.(r) }, target, triggers),
      // 感知懒建 (2026-11-24): 人话需要感知而本 room 还没有 perceptron 时, append 先建再判 (见 ensurePerceptron)。
      ensurePerceptron: (room: string) => { ensurePerceptron(room); },
      // dm / adhoc 里人看不见的系统行 (undelivered): 没有 home 群时回落默认聊天, 让人也能看见。
      defaultChat: () => cfg.defaultChat,
      paste: async (target, text, tail) => {
        // perceptron 的 pane 手里没有 room_activate 就先回收, 这次投递落到 --resume 起的新 pane 上 (monitor-fallback 的唤醒前自检)。
        if (wizards.get(target)?.kind === "monitor") await monitorPreflight?.(target);
        const r = await m.injectText(target, text, wakeInjectOpts(tail));
        if (r.ok) roomActivityTouch(target); // 注入成功 = 该 wizard 有新事件, 看门狗的 stale 窗口重置
        else roomLog.warn({ target, reason: r.reason, retryable: r.retryable, ...(r.uncertain ? { uncertain: true } : {}) }, "room: 唤醒注入未成功 (injectText 原因)");
        return r.ok ? "ok" : r.uncertain ? "uncertain" : r.gone ? "gone" : r.modal ? "modal" : "failed";
      },
      // 帖子 / 频道 room 的分身、perceptron 只落记录、不预起 pane: 泵第一次唤醒它时报 gone 时
      // 在这里冷启动 (该不该起由 coldStartSession 判 —— 被 stop_wizard 显式结束过的不许重生)。
      coldStart: async (uid, target) => (coldStartSession ? coldStartSession(uid, target) : "declined"),
    });
    // 外部 agent (CoC) 接入: 每个调用方一间 adhoc room, 请求 = 一条 ask 行, 状态从账本现算。
    // 路由只挂在控制面 socket (视图口按规则 410); 口令按调用方一个文件, boot / 配置热载时补齐。
    const external: ExternalGateway = createExternal({
      cfg: () => cfg, log: log.child({ mod: "external" }), store: roomStore,
      append: (room, d) => hub.append(room, d),
      write: (room, ops) => hub.write(room, ops),
      findWizard: (name) => {
        const rec = wizards.byName(name);
        return rec?.uid ? { uid: rec.uid, name: rec.name || name, target: rec.target } : undefined;
      },
      // 首连登记免审批 (第 4 步): 登记 = 建身份 + 发口令, 由下面的 daemon 口令闸把关。
      approver: () => wxAdmins(cfg)[0] ?? "",
      // 首次登记时落接待 wizard 记录: 会话 target 在主人私聊上 (它的审批卡也落私聊), 不预起 pane。
      ensureReception: (name, owner) => {
        const target = extReceptionTargetOf(owner, name);
        const prev = wizards.get(target);
        if (prev?.name) return { reception: prev.name, target };
        if (!prev) wizards.upsert(target, {
          identity: target,
          bornAt: Date.now(),
          description: "外部接待: 处理外部调用方 " + name + " 的请求 (来自本机控制面 socket, 按不可信输入对待); 需要时 chat_ask / spawn 内部成员。它的非 corps 工具调用逐次发卡给 owner, 不能改配置 / 往绑定 room 发话。",
          ...(meWorkspaceOf(sourcePath) ? { workspace: meWorkspaceOf(sourcePath) } : {}),
        });
        return { reception: wizards.claim(target, extReceptionTagOf(name)), target };
      },
      ensureReceptionSession: (target) => {
        if (m.hasMirrorTarget(target)) return;
        const cwd = identityWorkspaceOf(wizards, target) || undefined;
        const nm = wizards.get(target)?.name || target;
        void m.newSession(target, nm, { silent: true, ...(cwd ? { cwd } : {}) }).catch(() => undefined);
      },
    });
    externalPrincipalsNow = () => external.principals();
    for (const [key, handler] of Object.entries(external.routes())) http.register(key, handler);
    // 登记 (建身份 + 发口令) 与 rotate 都是「一条能力」: 单独过 daemon 口令闸, 不让 socket 上任何进程替调用方登记 / 换口令。
    http.register("POST /external/enroll", guarded(external.enrollRoute()));
    http.register("POST /external/rotate", guarded(external.rotateRoute()));
    http.register("GET /external/status", guarded(external.statusRoute()));
    external.syncTokens();
    // 改名统一入口 (人侧 web 改名 / host 的 /room/name 共用): name op + 系统身份的「旧名 → 新名」消息;
    // 不要求操作者是成员, 系统行只经 hub.systemSay 内部可信路径写 (不开给普通成员 / 外部 HTTP)。
    const renameRoom = (room: string, rawName: string, by: Who) => renameRoomAsSystem({
      state: roomState, label: roomLabel, now: () => Date.now(),
      write: (r, ops) => { hub.write(r, ops); },
      systemSay: (r, o) => hub.systemSay(r, o),
    }, room, rawName, by);
    // 经 web 传输发进 web room 的文本 (mirror slash 产物 / cleared / 系统提示) 落成账本系统行, 网页轮询可见。
    webSendHook = (room, md) => {
      if (!isWebRoom(room) || !roomState(room) || !md.trim()) return;
      hub.systemSay(room, { text: md });
    };
    // web room 的卡片 (审批 / ask / 提示): 落账本 card op, 同卡 id 原地覆盖 (改卡), 网页 /api/room 轮询看到并由 /api/web/card 回点击。
    webCardHook = (room, card) => {
      if (!isWebRoom(room) || !roomState(room)) return false;
      try { hub.write(room, [{ op: "card", at: Date.now(), room, card }]); return true; }
      catch (e) { log.warn({ err: errText(e), room, card: card.id }, "web: 卡片落账本失败"); return false; }
    };
    // chat (web 接入点) 的写入口 (契约 docs/design/web-transport.md): 五条页面路由控制面与视图口都挂 (视图口的白名单 = WEB_WRITE_ROUTES),
    // 签发 (`corps chat code`) 只在控制面且要 daemon 口令。落行走 hub.append (与 IM 人话同一扇 judge); 冷目标由唤醒泵的 coldStart 接。
    const webChat = createWebChat({
      cfg: () => cfg, log: log.child({ mod: "web" }),
      state: roomState, roomIds: roomStore.ids,
      write: (room, ops) => { hub.write(room, ops); },
      append: (room, d) => hub.append(room, d),
      renameRoom,
      wizardByUid: (uid) => { const r = wizards.byUid(uid); return r?.uid && r.name ? { uid: r.uid, name: r.name } : undefined; },
      wizardByNameOrUid: (q) => {
        const k = q.replace(/^\./, "");
        // 前端拿到的是显示名 (me-<昵称>): 真名认不出时按显示名回找, 寻址仍落到真记录。
        const shownMe = meDisplayMap(wizards.all(), userNames.table());
        const byShown = wizards.all().find((w) => shownMe.get(w.target)?.toLowerCase() === k.toLowerCase());
        const r = wizards.byUid(k) ?? wizards.byName(k) ?? byShown;
        return r?.uid && r.name ? { uid: r.uid, name: r.name } : undefined;
      },
      nameOf: (human) => displayUser(userNames.table(), human),
      isContainer: async (room) => !!(await registry.of(room)?.isContainer?.(room)),
      notify: (issuer, md) => { void registry.send(dmRoomOfUser(issuer.human), { md }).catch(() => undefined); },
      linkOf: (issuer) => chatUrlFor(cfg.daemon, dmRoomOfUser(issuer.human)),
      // 「创建 chat」选领主: 只列 role=steward 的领主 (不列已有分身)。lastActiveAt = 最后副本活跃时间
      // (该领主全部副本的 max(transcript lastActivity, 最近一轮 live turn updatedAt)),
      // 与 rolepage 关系图节点 lastTs 同一口径 (shared/world.ts); 没跑过 = 0, 前端排最后。
      stewards: () => {
        const lords = classes.all().filter((c) => c.role === "steward");
        const inst = lords.map((c) => {
          const ts = instancesOf(wizards, c.id).map((w) => w.target);
          return ts.length ? ts : wizards.get(c.id) ? [c.id] : [];
        });
        const turns = lastTurnTsOf(inst.flat());
        return lords.map((c, i) => ({
          id: c.id, name: c.name, workspace: c.workspace, description: c.description,
          lastActiveAt: inst[i]!.reduce((mx, t) => Math.max(mx, m.lastActivity(t), turns.get(t) ?? 0), 0),
        }));
      },
      // 为选中领主创建新副本 (名字按 <领主名>-<N> 规则; home 落在该领主的领地 base = cls.id, 不是发起人的单聊 ——
      // 副本属于选中的领主, 宪章的 home 群 / chat 记忆都应跟领主走)。会话不预起:
      // 首条人话唤醒时由泵的 coldStart 按「记录在、从没起过」冷启动 (与帖子 / 频道分身同一条路)。
      createSteward: (human, ref) => {
        const q = ref.trim().replace(/^\./, "");
        const cls = classes.byName(q) ?? classes.get(q);
        if (!cls || cls.role !== "steward") return { ok: false, status: 404, reason: "名册里没有这个领主" };
        const lordBase = baseOfKey(cls.id) || dmRoomOfUser(human);
        const target = newInstance(wizards, lordBase, cls.id, anchorOf(wizards, cls.id)?.kind ?? "steward");
        const rec = target ? wizards.get(target) : undefined;
        if (!target || !rec?.uid || !rec.name) return { ok: false, status: 500, reason: "副本创建失败" };
        // 作废 world 快照 (5s TTL): 网页紧接着按新 target 取名片 / 时间轴, 旧快照里没有它, pickRole 会退回查看者本人, 视角被带走。
        worldCache = undefined;
        return { ok: true, uid: rec.uid, name: rec.name, target };
      },
      // 作废之后现推一份给 svr (web 走 svr 时它的名册只靠 30s 一次的推送): open 回包前等它, 见 web-chat.ts。
      pushFacts: pushFactsNow,
      // web 卡片点击 (POST /api/web/card): 与 IM 卡片点击同一入口 (审批 / ask / mirror 三路各自认自己的 key)。
      onCardAction: (a) => onCardAction(a),
      // web 输入框的 `.me` 前缀: 幂等落 me wizard 记录 + 开 me-room (成员 human + me wizard), 与频道 meChannelSay 同一套。
      ensureMe: (human) => {
        const target = ensureMeWizard(wizards, human, meWorkspaceOf(sourcePath));
        const uid = wizards.get(target)?.uid;
        if (!uid) return undefined;
        const room = ensureMeRoom({ state: roomState, write: (r, ops) => { hub.write(r, ops); }, meUid: () => uid }, human);
        return { room, target, uid };
      },
      // me 冷着就起会话 (与 channelIngest 的 ensureSession 同一条路, 工作区取记录上的 meWorkspaceOf)。
      wakeMe: (target) => {
        const store = wizardStore();
        if (!store || m.hasMirrorTarget(target)) return;
        const cwd = identityWorkspaceOf(store, target) || undefined;
        void m.newSession(target, settleName(store, chatNameOf(cfg, target), target) || target, { silent: true, ...(cwd ? { cwd } : {}) })
          .catch(() => undefined);
      },
      // web 斜杠命令: web 1:1 room = 该 wizard; 别的 room = 点名成员或 host; 回执落账本系统行。
      slash: async (req) => {
        const recOfUid = (uid: string | undefined) => {
          if (!uid) return undefined;
          const r = wizards.byUid(uid);
          return r?.target ? { uid: r.uid || uid, target: r.target, name: r.name || r.target } : undefined;
        };
        const web = parseWebRoom(req.room);
        // `.name /cmd` 点名了成员: 以它为准, 不看 room 里的默认成员 (否则 web 1:1 里的 `.me /kill` 会杀到对话方)。
        const named = req.named ? recOfUid(req.toUid) : undefined;
        if (req.named && !named) return false;
        let w = named ?? (web ? recOfUid(web.wizardUid) : undefined);
        if (!w && req.toUid) w = recOfUid(req.toUid);
        if (!w) {
          const st = roomState(req.room);
          const h = st ? roomHost(st) : undefined;
          if (h?.kind === "wizard") w = recOfUid(h.id);
        }
        if (!w) return false;
        const wiz = w;
        return runWebSlash({
          cfg, log: log.child({ mod: "web-slash" }),
          room: req.room, target: wiz.target, wizardName: wiz.name, human: req.human,
          bridge: {
            newSession: (t, n, o) => m.newSession(t, n, o),
            getCwd: (t) => m.getCwd(t),
            sessionInfo: (t) => m.sessionInfo(t),
            usageOnPane: (t) => m.usageOnPane(t),
            status: () => m.status(),
            killPane: (t) => m.killPane(t),
            interruptPane: (t, o) => m.interruptPane(t, o),
            submitPane: (t) => m.submitPane(t),
            revealPane: (t) => m.revealPane(t),
          },
          reply: (md) => { hub.systemSay(req.room, { text: md }); },
          appendHuman: (promptText) => {
            hub.append(req.room, { author: { kind: "human", id: req.human }, kind: "say", text: promptText, origin: "inbound", via: "web",
              ext: "web-slash:" + Date.now().toString(36) + ":" + Math.random().toString(36).slice(2, 8), to: [{ kind: "wizard", id: wiz.uid }] });
          },
          dispatchSlash: async (o) => {
            let submitted: { ok: boolean; reason?: string } | undefined;
            await m.dispatch({
              principal: o.target, text: o.text, channel: o.room, speaker: "human:" + o.speaker,
              eventId: "web-slash-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
              handle: undefined as never,
              onSubmitted: (r) => { submitted = { ok: r.ok, ...(r.reason ? { reason: r.reason } : {}) }; },
            });
            return submitted ?? { ok: true };
          },
          // 本人对这个 room 的成员会话有没有控制权 (/new /clear /kill /stop): 见 mayControlPane。
          // 点名的成员: 本人的 me 归本人管; 其余只有「本来就会控制的那个成员」(同一把 mayControlPane 判据, 不放宽)。
          canControl: req.named
            ? mayControlNamed({ own: req.named.own, room: req.room, human: req.human, ownDm: dmRoomOfUser(req.human), targetUid: wiz.uid })
            : mayControlPane(req.room, req.human, dmRoomOfUser(req.human)),
          // /audit 只认查看者 view-scope 内的成员 (与 rolepage 的 roleOk 同一把尺); 范围外 = 当作没有, 回同一句「未找到」。
          resolveTarget: (name) => {
            const r = wizards.byName(name);
            if (!r?.target || !r.uid) return undefined;
            const states = roomStore.ids().flatMap((id) => { const st = roomState(id); return st ? [st] : []; });
            const seen = viewScope(states, { kind: "human", id: req.human }).who.has(whoKey({ kind: "wizard", id: r.uid }));
            return seen ? { target: r.target, ...(r.name ? { name: r.name } : {}) } : undefined;
          },
          isApprentice: (t) => isApprentice(wizards, t),
        }, req.text);
      },
    });
    webChatPort = webChat;
    // rolepage 的读路由认的登录人 = web 会话 (同一张表): 没有会话一律 401。svr 那边靠控制面 GET /web/who 问到这里。
    // 发给本人单聊的 chatlink 带一次性登录码 (排在 chat-gate 之后: 账本 / 去重 / 分页都不见码)。
    registry.use(loginLinkMiddleware({ mint: (who) => webChat.mintLinkCode(who) }));
    setViewAuthn((req) => { const v = webChat.viewerOf(req); return v ? { who: { kind: "human", id: v.human } } : undefined; });
    http.register("GET /web/who", webChat.whoRoute);
    try { const n = webChat.sweepMonitors(); if (n) roomLog.info({ rooms: n }, "web: boot 清扫 — web 1:1 room 里的 monitor 已请出"); } catch (e) { roomLog.warn({ err: errText(e) }, "web: monitor 清扫失败 (不影响启动)"); }
    for (const [key, handler] of Object.entries(webChat.routes)) http.register(key, handler);
    http.register("POST /web/code", guarded(webChat.codeRoute));
    // boot 摘 lead: leadOf 全关了的, 以及没有 leadOf 的老 lead 名下已无同伴的活 (2026-11-22 admin 选 B)。
    try { settleLeads(true); } catch (e) { log.warn({ mod: "lead", err: errText(e) }, "lead: boot 清扫失败 (不影响启动)"); }
    // boot 对账: 停机期间 / 旧版本落下的 after 欠账 (前置已 done、被点名者没被叫过) 补一条 trigger 行。
    // 只收真前置; after:["undefined"] 旧受害行要人看过清单后经 POST /room/after-reconcile {fake:true} 补。
    try {
      const boot = hub.reconcileAfter();
      if (boot.due.length) roomLog.info({ due: boot.due.length, written: boot.written }, "room: boot after 对账");
    } catch (e) { roomLog.warn({ err: errText(e) }, "room: boot after 对账失败 (不影响启动)"); }
    // 管理入口 (要 daemon 口令): 缺省 dryRun —— 只列欠账不写; dryRun:false 才真补。
    //   fake:true 连带 after:["undefined"] 的旧受害行; only:[msgId…] 只补这几条。幂等: 补过的不再出现在清单里。
    http.register("POST /room/after-reconcile", guarded(async (req, res) => {
      const b = ((await readBody(req)) ?? {}) as { dryRun?: boolean; fake?: boolean; only?: unknown };
      const only = idList(b.only);
      const r = hub.reconcileAfter({ dryRun: b.dryRun !== false, fake: b.fake === true, ...(only.length ? { only } : {}) });
      json(res, 200, {
        ok: true, dryRun: b.dryRun !== false, written: r.written,
        due: r.due.map((x) => ({ room: x.room, msg: x.msg, asker: roomNameOf(x.asker), holder: roomNameOf(x.holder), holderUid: x.holder.id,
          at: new Date(x.at).toISOString(), after: x.after, fake: x.fake })),
      });
    }));
    // 投递失败 / 目标正忙的行没有推游标: 泵自身无定时器, 定期重踢直到贴进去。
    // 同一拍顺带跑 perceptron 判决兜底 (不新开定时器, 超时检测 ≤ 30s 粒度; 实现在下面 monitorFallback)。
    const roomKickTimer = setInterval(() => {
      void bg.track("room-kick", () => hub.kick());
      void bg.track("monitor-fallback", async () => { await monitorFallbackScan?.(); }).catch((e) => roomLog.warn({ err: errText(e) }, "monitor-fallback: 扫描失败"));
    }, 30_000);
    roomKickTimer.unref?.();
    // 契约 §7 切换约束: 宪章与 MCP schema 都变了, 活会话必须 /new —— 一次性标记文件,
    // boot 存在即把每个绑定标为待 /new。m.chatRoster("") 的 targets 就是全部绑定 (live +
    // 持久化; 内部键在 base 一层已被滤掉, 见 mirror-bridge 的 chatRoster) —— 不用换来源。
    // 标记文件有内容时按行读 target key, 只重开列出的这几个 (补救个别 pane 用, 不波及在干活的)。
    // pane 忙的目标不丢 (修复单 §7): 留在 needsNew 里, 轮终 (roomTurnEnd) 与 30s 兜底定时器
    // 重试, 全部处理完才删标记。pane 已不在的不重生 (boot 时集中重生会打成 pane 风暴) ——
    // 交给 hub 在下次唤醒时重生, 新 CLI 进程自带新工具面, 无需 /new。
    //   /new 走 daemon 的 newSession (杀 pane + 新 sid 重生 + 宪章随首条注入), 不往 pane 里敲
    // CLI 自己的 /new: 那样 CLI 换了 sid, 新转录里却没有任何能认回这个 pane 的痕迹, 绑定钉在旧
    // 转录上、宪章也不重挂 —— 2026-11-20 切换后一批 pane 就这样停在只有 /new 的空会话里。
    // 逐个串行: 一次并发十几个 CLI 冷启动, 本机无 swap, fork 会瞬时 ENOMEM。
    const newFlag = join(expandHome(cfg.daemon.stateDir), "rooms-cutover-new.flag");
    const flagTargets = existsSync(newFlag) ? readFileSync(newFlag, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : [];
    const needsNew = existsSync(newFlag) ? new Set(flagTargets.length ? flagTargets : m.chatRoster("").flatMap((c) => c.targets)) : new Set<string>();
    const newInflight = new Set<string>(); // 轮终补做与定时扫描可能同时点到同一个 target
    const newOne = async (t: string): Promise<void> => {
      if (!needsNew.has(t) || newInflight.has(t)) return;
      newInflight.add(t);
      try {
        const pane = m.sessionInfo(t)?.tmuxPane ?? "";
        const snap = pane ? await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]) : undefined;
        if (snap && !snap.ok) return; // tmux 无定论: 稍后重试
        if (!pane || !parsePaneIds(snap!.stdout).includes(pane)) {
          needsNew.delete(t);
          roomLog.info({ target: t }, "room: /new 跳过 — pane 已不在, 等下次唤醒由 hub 重生 (新进程自带新工具面)");
        } else if (await m.idleNow(t)) {
          const r = await m.newSession(t, displayName(t) || t, { silent: true });
          if (r.ok) { needsNew.delete(t); roomLog.info({ target: t, sessionId: r.sessionId }, "room: /new 完成 (切换标记)"); }
          else roomLog.warn({ target: t, reason: r.reason }, "room: /new 失败, 稍后重试");
        }
      } catch { /* 稍后重试 */ } finally { newInflight.delete(t); }
      if (!needsNew.size) { try { unlinkSync(newFlag); } catch { /* 已不在 */ } }
    };
    let newSweeping = false;
    const newSweep = async (): Promise<void> => {
      if (newSweeping) return;
      newSweeping = true;
      try { for (const t of [...needsNew]) await newOne(t); } finally { newSweeping = false; }
    };
    if (needsNew.size) {
      roomLog.info({ panes: needsNew.size }, "room: 切换标记在, 首次唤醒前先 /new (契约 §7)");
      void newSweep();
      const newRetryTimer = setInterval(() => void bg.track("room-new-sweep", newSweep), 30_000);
      newRetryTimer.unref?.();
    }
    // ── /room/* 的公共件 ─────────────────────────────────────────────────
    const roomSelfOf = (target: string): Who | undefined => {
      const uid = wizards.get(target)?.uid;
      return uid ? { kind: "wizard", id: uid } : undefined;
    };
    /** room 参数: room id 原样, 或聊天名 (chatBaseOf), 或注入头里的 #hash8 (可省 #)。 */
    const roomResolve = (ref: string | undefined): { room?: string; error?: string } => {
      const raw = (ref ?? "").trim();
      if (!raw) return {};
      if (roomPeek(raw)) return { room: raw };
      // #hash8: 注入头 / 消息 id 前缀的简写。撞车 = 有歧义, 不猜。
      const byHash = resolveHashRef(roomStore, raw);
      if (byHash) return "room" in byHash ? byHash : { error: byHash.error };
      const base = chatBaseOf(cfg, raw);
      if (base && base !== raw && roomPeek(base)) return { room: base };
      return { error: "认不出这个 room: " + raw };
    };
    /** 短 id 补全的调用口: 候选 room 来自「最近投递记录」(轮终 / reload 后仍在, 见 daemon/short-id-log)。 */
    const expandMsgRefs = (self: string, ids: readonly string[]): { ids?: string[]; error?: string } => {
      const uid = wizards.get(self)?.uid;
      return sharedExpandRefs(ids, (id) => (uid && /^\d+$/.test(id) ? hub.msgRoomsOfSeq(uid, Number(id)) : []));
    };

    /** 名字 (带不带 .) / uid / human:<id> → Who。hubNames = 本机名册认不出时再按副本表里中枢成员的名字认 (步骤 5) ——
     *  只给写目标是副本 room 的调用口 (/room/say) 开: 否则节点成员 chat_ask(".Alice") 会在本地 dm / adhoc 里 join 一个中枢 uid 并开账, 之后无声悬空。 */
    const whoRefOf = (ref: string, opts: { hubNames?: boolean } = {}): Who | undefined => {
      const raw = stripSigil((ref ?? "").trim());
      if (!raw) return undefined;
      if (raw.startsWith("human:")) return { kind: "human", id: raw.slice(6) };
      const rec = wizards.byName(raw);
      if (rec?.uid) return { kind: "wizard", id: rec.uid };
      if (isUid(raw) && wizards.byUid(raw)) return { kind: "wizard", id: raw };
      // 节点上: 中枢成员不在本机名册, 按下行 rows.names 认 (步骤 5)。
      const hubUid = opts.hubNames ? replicaTable.uidOf(raw) : undefined;
      return hubUid ? { kind: "wizard", id: hubUid } : undefined;
    };
    /** 只在中枢认得的成员 (本机名册没有, 是按副本表认出来的)。 */
    const hubOnly = (w: Who): boolean => w.kind === "wizard" && !wizards.byUid(w.id);
    /** 名册里已经没有的身份只剩一条成员行 (迁移 / 分身结束留下, 迁移带进来的无名成员就是这样):
     *  按地址找「本 room 的人」的路径 (room_leave) 要能认出它, 否则它永远移不掉。
     *  只认本 room 现有的成员 —— uid (可带 uid: 前缀) 优先, 其次成员显示名。 */
    const memberRefOf = (s: RoomState, ref: string): Who | undefined => {
      const raw = stripSigil((ref ?? "").trim());
      if (!raw) return undefined;
      const byUid = s.members.get(whoKey({ kind: "wizard", id: raw.startsWith("uid:") ? raw.slice(4) : raw }));
      if (byUid) return byUid.who;
      return [...s.members.values()].map((m) => m.who).find((w) => stripSigil(roomNameOf(w)).toLowerCase() === stripSigil(raw).toLowerCase());
    };
    const whosOf = (refs: readonly unknown[], opts: { hubNames?: boolean } = {}): { who?: Who[]; error?: string } => {
      const list = (Array.isArray(refs) ? refs : [refs]).map((x) => String(x)).filter((x) => x.trim());
      const out: Who[] = [];
      for (const ref of list) {
        const w = whoRefOf(ref, opts);
        if (!w) return { error: "认不出这个地址: " + ref };
        out.push(w);
      }
      return { who: out };
    };
    /** 这几个人里第一个远端成员的名字 (没有 = undefined): 远端成员只经 corps seat 入座, 拉人类入口一律拒。 */
    const remoteAmong = (ws: readonly Who[]): string | undefined =>
      ws.flatMap((w) => (w.kind === "wizard" ? [wizards.byUid(w.id)] : [])).find((r) => r?.node)?.name;
    /** 开一个 adhoc room: founder 第一个, 其余按序 invite 入座 (POST /room/open 与 dm 拉人后的另开共用)。 */
    const openAdhoc = (me: Who, others: Who[], title = ""): string => {
      let id = adhocRoomId(randomBytes(4).toString("hex"));
      while (roomState(id)) id = adhocRoomId(randomBytes(4).toString("hex"));
      const at = Date.now();
      hub.write(id, [
        { op: "open", at, room: id, kind: "adhoc", ...(title ? { title } : {}), by: me },
        { op: "join", at, room: id, who: me, ord: 1, via: "founder", by: me },
        ...others.map((w, i) => ({ op: "join" as const, at, room: id, who: w, ord: i + 2, via: "invite" as const, by: me })),
      ]);
      return id;
    };
    /** 「找成员恰好是这几位的 adhoc」的候选: 活的 + 归档的轻状态 (契约 §1a) —— 选中归档的那个,
     *  随后的写入经 store.get 透明恢复它, 而不是另开一个新 room。 */
    const liveAndArchivedStates = (): RoomState[] => {
      const live = roomStore.ids().map(roomState).filter((x): x is RoomState => !!x);
      const ids = new Set(live.map((x) => x.id));
      return [...live, ...roomStore.archivedStates().filter((x) => !ids.has(x.id))];
    };
    /** a 对 b 的两人对话落点: dm 只要还是这两人就用 (有人离开先补回); 已变成多人 room 就不再落进它, 找 / 开一个恰好 {a,b} 的 adhoc。 */
    const ensureDmRoom = (a: string, b: string): string => {
      const id = dmRoomId(a, b);
      const A: Who = { kind: "wizard", id: a }, B: Who = { kind: "wizard", id: b };
      const s = roomState(id);
      const plan = planDm(s, a, b);
      const at = Date.now();
      if (plan.kind === "create") {
        hub.write(id, [
          { op: "open", at, room: id, kind: "dm", by: A },
          { op: "join", at, room: id, who: A, ord: 1, via: "founder", by: A },
          { op: "join", at, room: id, who: B, ord: 2, via: "invite", by: A },
        ]);
      } else if (plan.kind === "rejoin") {
        hub.write(id, plan.missing.map((u, i) => ({ op: "join" as const, at, room: id, who: { kind: "wizard" as const, id: u }, ord: s!.nextOrd + i, via: "invite" as const, by: A })));
      } else if (plan.kind === "pair-adhoc") {
        return findPairAdhoc(liveAndArchivedStates(), a, b) ?? openAdhoc(A, [B]);
      }
      return id;
    };
    /** 缺省 room + to 落点 (brief D-1): to 全在缺省 room → 它; 单个非成员 → dm; 多个有非成员 → 400。 */
    const roomTargetOf = (me: Who, to: Who[] | undefined, ref: string | undefined, opts: { autoAdhoc?: { interrupt: boolean } } = {}): { room?: string; error?: string; status?: number; reason?: string } => {
      if (ref?.trim()) return roomResolve(ref);
      const d = hub.defaultRoom(me.id);
      // 只点自己 = 自派步骤 (plan 的一步): 没有「跟自己的 dm」, 落在显式 room / 本轮缺省 room, 都没有就让调用方指一个。
      if (to?.length && to.every((t) => sameWho(t, me))) {
        if (d.room) return { room: d.room };
        return { status: 400, reason: "自派步骤要落在一个 room 里: 本轮没有缺省 room — 显式给 room" };
      }
      if (to?.length) {
        const ds = d.room ? roomState(d.room) : undefined;
        if (ds && to.every((t) => ds.members.has(whoKey(t)))) return { room: d.room };
        // 下面都会把缺省 room 之外的人拉进 dm / adhoc: 远端成员不行 (绕过入座准入)。
        const remote = remoteAmong(to.filter((t) => !ds?.members.has(whoKey(t))));
        if (remote !== undefined) return { status: 409, reason: REMOTE_INVITE_REFUSAL(remote) };
        if (to.length === 1 && to[0]!.kind === "wizard") return { room: ensureDmRoom(me.id, to[0]!.id) };
        // 仅 chat_ask: 多个群外 wizard → 按成员集合复用 / 新开 adhoc (不 invite 进缺省群; interrupt 限权见 room-auto-adhoc.ts)。
        if (opts.autoAdhoc && to.length >= 2) {
          const r = autoAdhocTarget({
            states: liveAndArchivedStates,
            open: (m0, others) => openAdhoc(m0, others),
            parentUidOf: (u) => roomWizardOf(u)?.parentUid,
          }, me, to, opts.autoAdhoc.interrupt);
          return "room" in r ? { room: r.room } : r;
        }
        return { status: 400, reason: "多个 to 里有缺省 room 之外的人 — 先 room 工具 (给 room 就是往已有 room 拉人), 或显式给 room" };
      }
      if (d.room) return { room: d.room };
      return { status: 400, reason: d.many.length > 1
        ? "本轮被多个 room 一起唤醒 (" + d.many.map(roomLabel).join(", ") + ") — 显式给 room"
        : "没有缺省 room (本轮没有被唤醒) — 显式给 room" };
    };
    /** 请求体里的 forward (短 id 先展开) 过判定 (缺省 judgeForward = 往上转交代; 派活传 judgeDispatchForward):
     *  缺省 = 不转发; 被拒 = 已写好 4xx, 调用方直接 return。 */
    const forwardRefs = (res: import("node:http").ServerResponse, self: string, me: Who, target: string, raw: unknown, judge = judgeForward): { ids: string[] } | undefined => {
      const given = idList(raw);
      if (!given.length) return { ids: [] };
      const refs = expandMsgRefs(self, given);
      if (refs.error) { json(res, 400, { ok: false, reason: refs.error }); return undefined; }
      const v = judge({ by: me, target, ids: refs.ids!, locate: locateMsg });
      if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason }); return undefined; }
      return { ids: v.rows.map((l) => l.row.id) };
    };
    const roomReply = (res: import("node:http").ServerResponse, v: Verdict, extra: Record<string, unknown> = {}): void => {
      if (v.ok) json(res, 200, { ok: true, room: v.row.room, id: v.row.id, seq: v.row.seq, woke: v.row.wake,
        ...extra,
        ...(v.row.closes?.length ? { closes: v.row.closes } : {}), ...(v.degraded.length ? { degraded: v.degraded } : {}),
        ...(v.duplicate ? { duplicate: true } : {}), ...(!v.duplicate && v.note ? { note: v.note } : {}) });
      else json(res, v.status, { ok: false, reason: v.reason });
    };
    /** 节点 (步骤 5): 对副本 room 的 say / reply 上行 —— 先落上行队列再发, 等 write.res 至多 15s, 翻成与本地同形的回包;
     *  链路不通 / 超时 = 202 queued (不报成功也不报失败, 链路恢复后按同一 idem 补写)。行本身随后经 rows 下行进副本, 这里不先写。 */
    const uplinkWrite = async (res: import("node:http").ServerResponse, room: string, as: string, kind: WriteKind, draft: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> => {
      let sub: ReturnType<typeof nodeUplink.submit>;
      try { sub = nodeUplink.submit({ type: "write", room, as, kind, draft }); } catch (e) {
        // 超过一帧上限: 不进队列 (进了会被 svr 按 maxPayload 断连, 队头永远堵着)。
        if (e instanceof FrameTooLarge) { json(res, 413, { ok: false, code: e.code, reason: e.message }); return; }
        throw e;
      }
      const { idem, answer } = sub;
      let t: NodeJS.Timeout | undefined;
      // 链路此刻不通 = 不空等 15s, 直接回 queued (队列会在链路恢复后补写)。
      const wait = nodeLink.status().state === "up" ? UPLINK_WAIT_MS : 0;
      if (wait) uplinkAwaited.add(idem);
      const a = wait ? await Promise.race([answer, new Promise<undefined>((r) => { t = setTimeout(() => r(undefined), wait); })]) : undefined;
      clearTimeout(t);
      uplinkAwaited.delete(idem);
      if (!a) { json(res, 202, { ok: true, queued: true, idem, room, note: QUEUED_NOTE }); return; }
      const out = replyOfAnswer(a);
      json(res, out.status, out.status === 200 ? { ...out.body, ...extra } : out.body);
    };
    const replicaRefuse = (res: import("node:http").ServerResponse, room: string): void => json(res, 409, { ok: false, code: "replica-readonly", reason: REPLICA_WRITE_REFUSAL(room) });
    // 派活回包的 advisory (shared/dispatch-advisory.ts): 只提示不拦。duty 快照同步取 (调用方在落新行之前调 =
    // 不含本次刚开的那条), git 探测按 cwd 缓存, 整体最多等 ADVISORY_WAIT_MS; 任何失败 = 不出这个字段。
    const ADVISORY_WAIT_MS = 900;
    const worktreeProbe = createWorktreeProbe();
    const spotOf = async (uid: string): Promise<WorkSpot | undefined> => {
      const rec = wizards.byUid(uid);
      const cwd = rec ? m.knownCwd(rec.target).runningCwd || identityWorkspaceOf(wizards, rec.target) : "";
      const t = rec?.name && cwd ? await worktreeProbe(cwd) : undefined;
      return t ? { name: rec!.name!, ...t } : undefined;
    };
    /** 被派成员此刻的缓存事实 (与 roster 冷门控同一口径 touchOf / ttlOf): 必须在落新行之前取, 唤醒一贴
     *  transcript 就被碰了。没有本机会话 / transcript (远端成员、从没跑过) = undefined, 不判冷。 */
    const wakeFactsOf = (uid: string, now: number): WakeFacts | undefined => {
      const rec = wizards.byUid(uid);
      const i = rec ? m.sessionInfo(rec.target) : undefined;
      const touch = i?.jsonlPath ? touchOf(i.jsonlPath) : 0;
      return i && touch ? { ctx: i.contextTokens, idleMs: now - touch, ttlMs: ttlOf(i.jsonlPath) } : undefined;
    };
    /** 冷唤醒门 (rooms.coldWake, 每次现读): uids = 这次派活要唤醒的现有成员 (调用方自己与人已去掉)。回各自落行前的
     *  缓存事实 (advise 模式给 advisory 用); 判决在 coldWakeVerdict (纯): confirm 模式下有人命中且没带 force = refusal (409 理由)。
     *  所有「派活唤醒现有成员」的入口都过它; 人说话唤醒成员走 inbound, 不过这道门。 */
    const coldWakeGate = (uids: readonly string[], force: boolean): { wakes: Map<string, WakeFacts>; refusal?: string } => {
      const now = Date.now();
      const facts = uids.map((u) => [u, wakeFactsOf(u, now)] as const);
      const refusal = coldWakeVerdict(facts.map(([u, w]) => ({ name: wizards.byUid(u)?.name ?? u, held: [], ...(w ? { wake: w } : {}) })), cfg.rooms?.coldWake, force);
      return { wakes: new Map(facts.flatMap(([u, w]) => (w ? [[u, w] as const] : []))), ...(refusal ? { refusal } : {}) };
    };
    /** 门挡住了就回 409 并返回 true (调用方 return)。 */
    const refuseColdWake = (res: import("node:http").ServerResponse, gate: { refusal?: string }): boolean => {
      if (!gate.refusal) return false;
      json(res, 409, { ok: false, code: "cold-wake", reason: gate.refusal });
      return true;
    };
    /** targets = 被派成员 uid; countHeld=false (spawn: 新成员手上只有出生那件) 只看 worktree; exclude = 调用方自己;
     *  wake = 各 target 落行前取的缓存事实 (chat_ask 才给), coldCtxMin = 冷唤醒门槛 (0 = 不提)。 */
    const startAdvisory = (targets: readonly string[], opts: { countHeld: boolean; exclude: string; wake?: ReadonlyMap<string, WakeFacts>; coldCtxMin?: number }): Promise<string | undefined> => {
      try {
        if (!targets.length) return Promise.resolve(undefined);
        const held = heldByUid(roomStore.ids().flatMap((id) => roomState(id) ?? []));
        const peers = [...held.keys()].filter((u) => u !== opts.exclude);
        return within((async () => {
          const [mine, others] = await Promise.all([
            Promise.all(targets.map(async (u) => ({ name: wizards.byUid(u)?.name ?? u, held: opts.countHeld ? held.get(u) ?? [] : [], spot: await spotOf(u),
              ...((w) => (w ? { wake: w } : {}))(opts.wake?.get(u)) }))),
            Promise.all(peers.map(spotOf)),
          ]);
          return dispatchAdvisory(mine, others.filter((x): x is WorkSpot => !!x), opts.coldCtxMin ?? 0);
        })(), ADVISORY_WAIT_MS);
      } catch { return Promise.resolve(undefined); }
    };
    /** .me 的读权限边界 (「user 的副本, 看 user 所看」): 调用者是 me → 只许读该用户参与的 room (他的单聊 / 群 / 帖子 / 说过话的地方, 含别人在里面说的话)
     *  + me 自己坐着的 (它的 dm / adhoc / me-room); 别人的私聊、别的群一律不给。非 me 调用者返回 undefined = 照旧口径 (不在这里设限)。
     *  认不出用户 (旧版截断过的 me target) → 只剩 me 自己坐着的, 宁窄勿宽。 */
    const meReadScope = (self: string, me: Who): ((s: RoomState) => boolean) | undefined => {
      if (wizards.get(self)?.kind !== "me") return undefined;
      const user = meUserOfTarget(self);
      return (s) => (user ? meScopeOf([s], user, me).length > 0 : s.members.has(whoKey(me)));
    };
    /** 路由里取 room 账本: 取不到回 404 (没有) / 503 (有但读不出, 如归档 gz 损坏), 调用方 `if (!s) return`。 */
    const roomOrReply = (res: import("node:http").ServerResponse, room: string): RoomState | undefined => {
      const l = lookupRoom(roomState, (id) => !!roomPeek(id), room, roomLabel(room));
      if (l.ok) return l.state;
      json(res, l.status, { ok: false, reason: l.reason });
      return undefined;
    };
    const READ_ROOM_FAIL = (res: import("node:http").ServerResponse, self: string): boolean => {
      if (self) return false;
      json(res, 400, { ok: false, reason: "cannot resolve caller session" });
      return true;
    };
    /** 引导化身的发言只许落在本群 room (白名单里的 chat_say / chat_reply)。 */
    const guideOutsideRoom = (res: import("node:http").ServerResponse, self: string, room: string): boolean => {
      // 引导化身 chat:<topic_id>#guide 的「本群」= 该频道的 topic room (2026-11-27: 频道没有 room)。
      if (!isGuideManifestation(wizards.get(self)) || room === baseOfKey(self) || channelKeyOf(cfg, room) === baseOfKey(self)) return false;
      json(res, 403, { ok: false, reason: "引导会话只在 " + baseOfKey(self) + " 里说话" });
      return true;
    };

    // ── 外部接待 wizard 的禁用表 (第 2 步 §1) ────────────────────────────
    // 判据是身份: 调用方解析到的 wizard 名 ∈ 启用中的 external.principals[].reception, 现查配置。
    // 拦在路由层 —— CodeBuddy 的调用都包在 REPL 脚本里, 只看外层工具名拦不住。
    /** 这个名字; 不是接待 wizard = undefined。 */
    const receptionNameOf = (self: string): string | undefined => {
      if (!self) return undefined;
      const name = wizards.get(self)?.name || "";
      if (!name) return undefined;
      return external.principals().some((x) => x.enabled && x.reception === name) ? name : undefined;
    };
    /** true = 已回 403 (调用方该 return)。 */
    const refuseReception = (res: import("node:http").ServerResponse, route: string, self: string,
      extra: { rooms?: readonly string[]; targetName?: string; scope?: string; inherit?: boolean } = {}): boolean => {
      const name = receptionNameOf(self);
      if (!name) return false;
      const why = receptionDenial({ route, selfName: name, ...extra }, (r) => hub.isBoundRoom(r));
      if (!why) return false;
      json(res, 403, { ok: false, reason: why });
      return true;
    };

    // ── /room/*: 发言与交付 ───────────────────────────────────────────────
    http.register("POST /room/say", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; text?: string; to?: string[]; interrupt?: boolean; forward?: string[] | string };
      const text = (b.text ?? "").toString();
      if (!text.trim() && !idList(b.forward).length) { json(res, 400, { ok: false, reason: "text required" }); return; }
      const to = b.to ? whosOf(b.to, { hubNames: true }) : undefined;
      if (to?.error) { json(res, 400, { ok: false, reason: to.error }); return; }
      // 点了只在中枢认得的成员: 写目标必须是有它在座的副本 room (显式 room / 本轮缺省 room), 否则拒 —— 不能落进本地 dm / adhoc。
      const hubTo = (to?.who ?? []).filter(hubOnly);
      const hubRefusal = hubTo.length
        ? hubToRefusal(hubTo, b.room?.trim() ? roomResolve(b.room).room : hub.defaultRoom(me.id).room, replicaTable.is,
          (r, w) => !!roomState(r)?.members.has(whoKey(w)), replicaTable.nameOf)
        : undefined;
      if (hubRefusal) { json(res, 400, { ok: false, reason: hubRefusal }); return; }
      // 频道 id 是「开新帖」的虚地址 (频道自己没有 room; 旧频道 room 只读存档): 先发帖, 再开 topic room 记这句。
      // 全 id `chat:<T>` 与 #hash8 / 聊天名指到存档频道 room 同一口径 (后者经 roomResolve 还原成 id)。
      const channelOfRef = (base: string): string => channelOf(cfg, base);
      // 飞书 / Slack 的话题群 (容器): 与企微频道同一概念, 只是「这是不是容器」要问传输 (已绑领主 / 已认出的走 channelOf, 其余 isContainer)。
      const foreignContainer = async (ref: string | undefined): Promise<string | undefined> => {
        const raw = (ref ?? "").trim();
        return isForeignId(raw) && (await registry.of(raw)?.isContainer?.(raw).catch(() => false)) ? raw : undefined;
      };
      const newPostTopic = newPostTopicOfRef(b.room, (ref) => roomResolve(ref).room, channelOfRef) ?? await foreignContainer(b.room);
      if (newPostTopic) {
        const archive = channelBaseOf(newPostTopic);
        const foreign = isForeignId(newPostTopic);
        if (refuseReception(res, "POST /room/say", self, { rooms: [archive] })) return;
        // 硬门由 channelNewPost 在 send_post **之前**判 (先发后判 = 外发收不回): monitor / 引导化身一律拒;
        // 其余须是频道 host 分身或存档 room 成员。
        const rec = wizards.get(self);
        const hostIdentity = stewardIdentityOf(cfg, wizardStore(), archive) ?? "";
        const out = await channelNewPost(newPostTopic, {
          caller: {
            monitor: rec?.kind === "monitor",
            guide: isGuideManifestation(rec),
            hostClass: !!rec && !!hostIdentity && identityOfRec(rec) === hostIdentity,
            // 飞书容器没有存档 room: 坐在它任一话题 room 里的 wizard 就是这个容器的成员。
            archiveMember: !!roomState(archive)?.members.has(whoKey(me))
              || (foreign && roomStore.ids().some((r) => channelOf(cfg, r) === newPostTopic && !!roomState(r)?.members.has(whoKey(me)))),
          },
          ...(foreign ? { roomOf: foreignThreadRoomId } : {}),
          send: foreign
            ? async () => {
              const r = await registry.createThread(archive, { md: linkTags(archive, withBubbleFooter(headed(ownHead(self), text, "\n\n"), self)) });
              return { ok: r.ok, body: r.root ? { post_id: r.root } : {}, ...(r.ok ? {} : { errmsg: r.reason ?? "send failed" }) };
            }
            : () => sendTopicPostRaw(ws.client, log.child({ mod: "channel" }), newPostTopic,
              linkTags(archive, withBubbleFooter(headed(ownHead(self), text, "\n\n"), self))),
          remember: (post) => selfPosts.add(post),
          ensureRoom: (room) => {
            // founder = 频道 host 身份在**本 room**的分身 (与人话诞生的帖子 room 同口径); 频道没绑才退成调用方。
            // 调用方作为普通成员入座, 账本行仍记它为作者。
            const s0 = roomState(room);
            const ops = newPostSeatOps(s0, room, s0 ? undefined : roomStewardOf(room, archive), me, Date.now());
            if (ops.length) hub.write(room, ops);
            seatChannelRoom(room, archive); // 兜底: 频道 host 领主的本 room 分身 (已绑才有; 只落记录不起 pane)
          },
          record: (room) => hub.append(room, { author: me, kind: "say", text, origin: "tool" }, {}, { noMirror: true }),
          logShape: (o) => roomLog.info(o, "channel: send_post 回包形状 (确认 post_id 字段用)"),
        });
        if (!out.ok) { json(res, out.status, { ok: false, reason: out.reason }); return; }
        if (!("room" in out)) { json(res, 200, { ok: true, warning: out.warning }); return; }
        roomReply(res, out.verdict, { post: out.post, ...(out.warning ? { warning: out.warning } : {}) });
        return;
      }
      // .me 作为 user 的副本在 user 所在的 room 里开口 (它不是那里的成员, 也不进那里的账本): 直接按那个 room 的传输发出, 署分身名 + 标注;
      // 发过什么在 me-room 留一行记录。只认「该用户参与的、传输能直发的」room, 别的照旧走成员门 (403)。
      const meUser = wizards.get(self)?.kind === "me" ? meUserOfTarget(self) : undefined;
      if (meUser && (b.room ?? "").trim() && !to?.who?.length) {
        const rr = roomResolve(b.room);
        const st = rr.room ? roomState(rr.room) : undefined;
        if (rr.room && st && !isMeRoom(rr.room) && !st.members.has(whoKey(me)) && userInRoom(st, meUser) && registry.of(rr.room)?.addrOf(rr.room)) {
          // 代发默认要用户授权: 免确认名单 (cfg.me.proxyRooms) 之外先落草稿, 用户回「发」后同一段文字再说一次才真发。
          const meRoom = meRoomId(meUser);
          const verdict = proxyVerdict(roomState(meRoom), meUser, rr.room, text, cfg.me.proxyRooms);
          if (verdict.kind === "draft") {
            const v = hub.append(meRoom, { author: me, kind: "say", text: draftText(roomLabel(rr.room), rr.room, text), origin: "tool" });
            if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason }); return; }
            json(res, 200, { ok: true, room: rr.room, spoken: false, drafted: true, draft: v.row.id,
              note: "还没发: 代发要用户授权, 草稿已给用户 (id " + v.row.id + "); 他回「发」之后用同一段文字再 chat_say 一次才会发出; 他要改就按他说的重写。别在他确认前重试。" });
            return;
          }
          // 不过 roomBubble: 代发没有品牌回复头。
          const sent = await sendViaRegistry(rr.room, proxyBody(text));
          if (!sent?.ok) { json(res, 502, { ok: false, reason: "发不出去: " + roomLabel(rr.room) + " 的传输拒了 (见 daemon 日志 chat notify failed)" }); return; }
          // 入账: 发出去之后再落一行 (ext = 传输的消息 id), 与人话同一条 wake / 路由 / ack —— 否则成员听不见、也没有「处理中」记号。
          // via:"me-proxy" 让 judge 把人话独有的权限降级 (见 judge); 点名只认已在座的成员 (不借点名拉人进群)。
          const named = proxyAddressee(text) ? wizardStore()?.byName(proxyAddressee(text)) : undefined;
          const namedWho: Who | undefined = named?.uid ? { kind: "wizard", id: named.uid } : undefined;
          const to = namedWho && st.members.has(whoKey(namedWho)) ? namedWho : undefined;
          const landed = hub.append(rr.room, proxyRow(meUser, text, sent.msgId, to));
          if (!landed.ok) log.warn({ mod: "room", room: rr.room, reason: landed.reason }, "me: 代发已发出但落账被拒 (成员不会被唤醒)");
          else if (!landed.duplicate) {
            const tr = registry.of(rr.room);
            const replier = replierTargetOf({ to: landed.row.to, host: (() => { const s1 = roomState(rr.room); return s1 ? roomHost(s1) : undefined; })(),
              targetOf: (uid) => wizardStore()?.byUid(uid)?.target, fallback: rr.room });
            // 「处理中」记号: 飞书 = 给刚发出的这条加 reaction (成员答复时摘); 没有 ack 的传输不挂。
            if (tr && sent.msgId && heldWindowOf({ transport: tr.id, ...(tr.account ? { account: tr.account } : {}), data: {} }) !== undefined) {
              const expires = Date.now() + (heldWindowOf({ transport: tr.id, ...(tr.account ? { account: tr.account } : {}), data: {} }) ?? 0);
              hangBubble?.({ msgid: sent.msgId, room: rr.room, row: landed.row.id, handle: { transport: tr.id, ...(tr.account ? { account: tr.account } : {}), data: { messageId: sent.msgId } }, principal: replier, expires });
            }
            if (!bridge.hasMirrorTarget(replier) && wizardStore()) {
              const store = wizardStore()!;
              void bridge.newSession(replier, settleName(store, chatNameOf(cfg, replier), replier) || replier, { silent: true }).catch(() => undefined);
            }
          }
          hub.append(meRoom, { author: me, kind: "say", text: verdict.draft ? sentText(verdict.draft, roomLabel(rr.room), text) : "→ " + roomLabel(rr.room) + " (免确认): " + text, origin: "tool" }, {}, { noMirror: true });
          json(res, 200, { ok: true, room: rr.room, spoken: true, note: "已作为你用户的分身代发到 " + roomLabel(rr.room) + " (带「[.me 代发]」头标; 与他本人开口同路: 进该 room 账本 (作者记用户, via:me-proxy, 不享人话独有权限), 点名 / host 会被唤醒; me-room 也留了记录)" });
          return;
        }
      }
      const target = roomTargetOf(me, to?.who, b.room);
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason }); return; }
      if (guideOutsideRoom(res, self, target.room)) return;
      if (refuseReception(res, "POST /room/say", self, { rooms: [target.room] })) return;
      if (replicaTable.is(target.room)) {
        if (idList(b.forward).length) { replicaRefuse(res, target.room); return; }
        await uplinkWrite(res, target.room, me.id, "say", { text, ...(to?.who?.length ? { to: to.who } : {}), ...(b.interrupt ? { interrupt: true } : {}) });
        return;
      }
      const fwd = forwardRefs(res, self, me, target.room, b.forward);
      if (!fwd) return;
      roomReply(res, hub.append(target.room, { author: me, kind: "say", text, origin: "tool",
        ...(to?.who?.length ? { to: to.who } : {}), ...(b.interrupt ? { interrupt: true } : {}), ...(fwd.ids.length ? { forward: fwd.ids } : {}) }));
    });
    http.register("POST /room/ask", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; to?: string[]; text?: string; kind?: string; after?: string[]; for?: string; interrupt?: boolean; amend?: string; redo?: string; forward?: string[] | string; force?: boolean };
      // amend = 原位改一条仍开着的 duty (text / after / to 都可选, 至少给一样): 不开新账, 判权限 / 无环在 judgeAmend。
      if (b.amend) {
        if (idList(b.forward).length) { json(res, 400, { ok: false, reason: "amend 不改 forward —— 要换转发的原话就撤掉重派" }); return; }
        const ref = expandMsgRefs(self, [String(b.amend)]);
        if (ref.error) { json(res, 400, { ok: false, reason: ref.error }); return; }
        const id = ref.ids![0]!;
        const room = roomStore.roomOfMsg(id);
        if (!room) { json(res, 400, { ok: false, reason: "amend 的消息认不出: " + id }); return; }
        const toRef = b.to?.length ? whosOf(b.to) : undefined;
        if (toRef?.error) { json(res, 400, { ok: false, reason: toRef.error }); return; }
        if (toRef?.who && toRef.who.length > 1) { json(res, 400, { ok: false, reason: "amend 的 to 只能改派给一个成员" }); return; }
        // 改派给另一个成员 = 唤醒它去读全文, 同一道冷唤醒门。
        if (refuseColdWake(res, coldWakeGate((toRef?.who ?? []).filter((w) => w.kind === "wizard" && w.id !== me.id).map((w) => w.id), b.force === true))) return;
        const afterRefs = b.after ? expandMsgRefs(self, idList(b.after)) : undefined;
        if (afterRefs?.error) { json(res, 400, { ok: false, reason: afterRefs.error }); return; }
        const v = hub.amend(room, { by: me, msg: id,
          ...(b.text?.toString().trim() ? { text: b.text.toString() } : {}),
          ...(afterRefs ? { after: afterRefs.ids! } : {}),
          ...(toRef?.who?.[0] ? { to: toRef.who[0] } : {}) });
        if (!v.ok) json(res, v.status, { ok: false, reason: v.reason });
        else json(res, 200, { ok: true, room, amended: id, changed: v.changed });
        return;
      }
      const text = (b.text ?? "").toString();
      if (!text.trim()) { json(res, 400, { ok: false, reason: "text required" }); return; }
      const to = whosOf(b.to ?? []);
      if (to.error) { json(res, 400, { ok: false, reason: to.error }); return; }
      if (!to.who?.length) { json(res, 400, { ok: false, reason: "to required: 至少点名一个成员 (或本 room 的人 human:<userid>)" }); return; }
      // 缺省 for 的解析必须在落任何账本行/建目标 room 之前: 多候选歧义直接拒派, 不留半截产物。
      const { for: forOf, note: forNote, error: forError } = hub.resolveForEx(me.id, b.for);
      if (forError) { json(res, 409, { ok: false, reason: forError }); return; }
      // redo = 返工链: 引用一条**已关**的 ask / task (可跨 room); 同样要在建 room 之前验。
      let redoOf: string | undefined;
      if (b.redo !== undefined && String(b.redo).trim()) {
        const ref = expandMsgRefs(self, [String(b.redo).trim()]);
        if (ref.error) { json(res, 400, { ok: false, reason: ref.error }); return; }
        const rid = ref.ids![0]!;
        const rv = judgeRedo(((r) => (r ? roomState(r) : undefined))(roomStore.roomOfMsg(rid)), rid);
        if (!rv.ok) { json(res, rv.status, { ok: false, reason: rv.reason }); return; }
        redoOf = rid;
      }
      // 冷唤醒门 (rooms.coldWake): 事实在落行 / 建 room 之前取 —— 拒派时不留半截产物, 对方也不被叫醒。
      const cold = coldWakeGate(to.who.filter((w) => w.kind === "wizard" && w.id !== me.id).map((w) => w.id), b.force === true);
      if (refuseColdWake(res, cold)) return;
      const target = roomTargetOf(me, to.who, b.room, { autoAdhoc: { interrupt: !!b.interrupt } });
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason }); return; }
      if (refuseReception(res, "POST /room/ask", self, { rooms: [target.room] })) return;
      const afterRefs = expandMsgRefs(self, idList(b.after));
      if (afterRefs.error) { json(res, 400, { ok: false, reason: afterRefs.error }); return; }
      const after = afterRefs.ids!;
      // forward = 把冲你说的原话原样交给执行者 (judgeDispatchForward: 只转点名 / 唤醒你的那条或你名下 duty 的起点)。
      const fwd = forwardRefs(res, self, me, target.room, b.forward, judgeDispatchForward);
      if (!fwd) return;
      // for 缺省 = 本轮唤醒它的那一条欠账 (血缘; 逾期计时靠它把子件的活动算进来)。显式给的已关账 → 同样回落;
      // 多候选歧义已在上面 resolveForEx 处拒派。此变量为上方解构结果。
      const advising = startAdvisory(to.who.filter((w) => w.kind === "wizard").map((w) => w.id), { countHeld: true, exclude: me.id, wake: cold.wakes, coldCtxMin: coldAdviseMin(cfg.rooms?.coldWake) });
      const v = hub.append(target.room, { author: me, kind: b.kind === "task" ? "task" : "ask", text, origin: "tool", to: to.who,
        ...(after.length ? { after } : {}), ...(forOf ? { for: forOf } : {}), ...(redoOf ? { redo: redoOf } : {}),
        ...(fwd.ids.length ? { forward: fwd.ids } : {}), ...(b.interrupt ? { interrupt: true } : {}) });
      // 回包里带落定的收件人名: 模型常把回包当对象直接读 `name` 去转述「已经交给 .X」,
      // 缺了它就写成 .undefined (2026-11-24 群里的实录)。
      const names = v.ok
        ? (v.row.to ?? []).map((w) => w.kind === "wizard" ? peerAddress(cfg, wizards.byUid(w.id)?.target ?? w.id) : w.id).filter(Boolean)
        : [];
      const advisory = v.ok && !v.duplicate ? await advising : undefined;
      roomReply(res, v, { ...(names.length === 1 ? { name: names[0], names } : names.length ? { names } : {}), ...(forNote ? { forNote } : {}),
        ...(advisory ? { advisory } : {}) });
    });
    // plan_create 的新写法 (批量语法糖): 一个 plan = owner 开给自己的 N 条 duty。按序各落一条 task 行
    // (to 缺省 = 自己, for = 根 duty, after = 前面步骤的 id), 回 key → 消息 id; after 只许指前面的步骤, 所以天然无环。
    // 不另存 plan 记录、不写 planId —— 步骤就是账本上的 duty, 状态 = duty 开 / 关。
    http.register("POST /room/steps", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; for?: string; steps?: Array<{ key?: string; text?: string; after?: string[]; to?: string | string[]; kind?: string }>; requestId?: string; force?: boolean };
      const steps = Array.isArray(b.steps) ? b.steps : [];
      const plan = planStepsOf(steps);
      if (!plan.ok) { json(res, 400, { ok: false, reason: plan.reason }); return; }
      const tos = steps.map((st) => (st.to === undefined || (Array.isArray(st.to) && !st.to.length) ? undefined : whosOf(Array.isArray(st.to) ? st.to : [st.to])));
      const badTo = tos.find((t) => t?.error);
      if (badTo?.error) { json(res, 400, { ok: false, reason: badTo.error }); return; }
      // 指派给别人的步骤 = 唤醒现有成员, 同一道冷唤醒门 (一个步骤被挡, 整个 plan 都不落)。
      if (refuseColdWake(res, coldWakeGate([...new Set(tos.flatMap((t) => t?.who ?? []).filter((w) => w.kind === "wizard" && w.id !== me.id).map((w) => w.id))], b.force === true))) return;
      const { for: forOf, note: forNote, error: forError } = hub.resolveForEx(me.id, b.for);
      if (forError) { json(res, 409, { ok: false, reason: forError }); return; }
      const target = roomTargetOf(me, [me], b.room);
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason }); return; }
      if (refuseReception(res, "POST /room/steps", self, { rooms: [target.room] })) return;
      const r = commitPlanSteps({ hub, roomState, me, room: target.room, steps: plan.steps, tos: tos.map((t) => t?.who), ...(forOf ? { forOf } : {}),
        ...(typeof b.requestId === "string" ? { requestId: b.requestId } : {}) });
      if (r.status !== 200) { json(res, r.status, r.body); return; }
      json(res, 200, { ...r.body, room: target.room, ...(forOf ? { for: forOf } : {}), ...(forNote ? { forNote } : {}) });
    });
    http.register("POST /room/reply", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { re?: string[] | string; text?: string; status?: string; keepChildren?: boolean; forward?: string[] | string };
      const refs = expandMsgRefs(self, idList(b.re));
      if (refs.error) { json(res, 400, { ok: false, reason: refs.error }); return; }
      // re 省略 = 本轮唯一欠着的 duty (零条 / 多条报错并列候选); 给了这个键 (含空值) 走显式路径, 空值照旧 400。
      const rr = resolveReplyRe({ raw: b.re, explicit: refs.ids!, states: () => roomStore.ids().flatMap((id) => roomState(id) ?? []), me, roomLabel, woken: () => hub.turnMsgIds(me.id) });
      if (!rr.ok) { json(res, 400, { ok: false, reason: rr.reason }); return; }
      const re = rr.re;
      if (!re.length) { json(res, 400, { ok: false, reason: "re required: 要答的那条 (或那几条) 消息 id" }); return; }
      const rooms = [...new Set(re.map((id) => roomStore.roomOfMsg(id)))];
      if (rooms.some((x) => !x)) { json(res, 400, { ok: false, reason: "认不出的消息 id: " + re.filter((id) => !roomStore.roomOfMsg(id)).join(", ") }); return; }
      if (rooms.length > 1) { json(res, 400, { ok: false, reason: "re 跨了多个 room (" + rooms.join(", ") + ") — 分开答" }); return; }
      if (guideOutsideRoom(res, self, rooms[0]!)) return;
      if (refuseReception(res, "POST /room/reply", self, { rooms: rooms.filter((x): x is string => !!x) })) return;
      const status = (b.status ?? "").toString().trim() as ReplyStatus | "";
      if (status && !["done", "need", "progress", "passed", "canceled", "error"].includes(status)) {
        json(res, 400, { ok: false, reason: "status 只认 done / need / progress / passed / canceled (error 只有 daemon 能写)" });
        return;
      }
      const replyText = (b.text ?? "").toString();
      // 两种旧入口并进 chat_reply (命令面二期: room_approve / room_duty_cancel), 各走原来的判定 (replyDetour)。
      const detour = roomState(rooms[0]!) ? replyDetour(roomState(rooms[0]!)!, re, me, status) : undefined;
      // 副本 room (步骤 5): 批入 / 撤 duty 这两条旧入口与 forward 还不上行。
      const replica = replicaTable.is(rooms[0]!);
      if (replica && (detour || idList(b.forward).length)) { replicaRefuse(res, rooms[0]!); return; }
      if (detour?.kind === "approve") { approveJoin(res, me, re[0]!, detour.accept, (b as { history?: unknown }).history, replyText); return; }
      if (detour?.kind === "cancel") { dutyCancel(res, me, re[0]!, replyText.trim()); return; }
      // 验收证据核验 (judge 之前, judge 保持纯): 处理人在 task 类 duty 上交 done, 交代里点名的 commit / ARTIFACT 要核得到。
      // warn = 行上记 unverified 不拒收; block = 409; 逃生口 = 正文里写 evidence:skip。
      const evMode = (cfg.rooms?.evidence?.mode ?? "warn") as EvidenceMode;
      const st = roomState(rooms[0]!);
      const closesTaskDone = !!st && (status === "done" || (!status && !!replyText.trim()))
        && re.some((id) => st.duties.get(dutyKey(id, whoKey(me)))?.kind === "task" && !st.duties.get(dutyKey(id, whoKey(me)))?.closed);
      const ev = evMode !== "off" && closesTaskDone
        ? await verifyEvidence(replyText, evidenceProbeIn(identityWorkspaceOf(wizards, self) || ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(self))))
        : undefined;
      if (ev?.unverified.length && evMode === "block") { json(res, 409, { ok: false, reason: evidenceRefusal(ev.unverified) }); return; }
      if (replica) {
        // 级联 canceled 由中枢在落行后照常做 (keepChildren 不上行)。
        await uplinkWrite(res, rooms[0]!, me.id, "reply", { text: replyText, re, ...(status ? { status } : {}), ...(ev?.unverified.length ? { unverified: ev.unverified } : {}) },
          { ...rr.extra, ...(ev?.unverified.length ? { evidence: { unverified: ev.unverified, note: "这些证据在本机核不到, 已在行上标 unverified (未拒收); 不在本机的写 evidence:skip" } } : {}) });
        return;
      }
      const fwd = forwardRefs(res, self, me, rooms[0]!, b.forward);
      if (!fwd) return;
      const v = hub.append(rooms[0]!, { author: me, kind: "reply", text: replyText, re, origin: "tool",
        ...(status ? { status: status as ReplyStatus, statusGiven: true } : {}), ...(fwd.ids.length ? { forward: fwd.ids } : {}),
        ...(ev?.unverified.length ? { unverified: ev.unverified } : {}) });
      // canceled 沿 `for` 血缘级联: 上游不要了, 它名下 (跨 room) 仍开着的子件也不用做了 (keepChildren:true 关掉)。
      // 落账失败不回滚上游那行; 回包带 cascaded 让调用方看见波及了谁。
      const closedMsgs = v.ok && !v.duplicate && v.row.status === "canceled" ? [...new Set((v.row.closes ?? []).map((k) => k.slice(0, k.indexOf("@"))))] : [];
      const casc = closedMsgs.length && b.keepChildren !== true ? hub.cancelDescendants(closedMsgs, me, roomNameOf(me), replyText) : undefined;
      const cascaded = casc?.canceled.map((c) => ({ id: c.msg, room: c.room, depth: c.depth, holders: c.holders.map((u) => wizards.byUid(u)?.name ?? u) }));
      roomReply(res, v.ok && !v.duplicate && cascaded?.length ? { ...v, note: "已沿 for 血缘级联取消 " + cascaded.length + " 条未关子件 (处理人会被叫醒知道); 要保留子件下次写 keepChildren:true" } : v,
        { ...rr.extra, ...(ev?.unverified.length ? { evidence: { unverified: ev.unverified, note: "这些证据在本机核不到, 已在行上标 unverified (未拒收); 不在本机的写 evidence:skip" } } : {}),
          ...(cascaded?.length ? { cascaded } : {}), ...(casc?.failed.length ? { cascadeFailed: casc.failed } : {}) });
    });
    http.register("POST /room/notify", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string[] | string; markdown?: string };
      const markdown = (b.markdown ?? "").toString();
      if (!markdown.trim()) { json(res, 400, { ok: false, reason: "markdown required" }); return; }
      const refs = idList(b.room);
      const rooms: string[] = [];
      for (const ref of refs) {
        const r = roomResolve(ref);
        if (r.error || !r.room) { json(res, 400, { ok: false, reason: r.error ?? "room required" }); return; }
        rooms.push(r.room);
      }
      if (!rooms.length) {
        const d = hub.defaultRoom(me.id);
        if (!d.room) { json(res, 400, { ok: false, reason: d.many.length > 1 ? "本轮被多个 room 唤醒 — 显式给 room" : "没有缺省 room — 显式给 room" }); return; }
        rooms.push(d.room);
      }
      if (refuseReception(res, "POST /room/notify", self, { rooms })) return;
      const out: Array<Record<string, unknown>> = [];
      for (const room of rooms) {
        const v = hub.append(room, { author: me, kind: "say", text: markdown, origin: "tool" });
        if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason, room }); return; }
        out.push({ room, id: v.row.id, ...(v.duplicate ? { duplicate: true } : {}) });
      }
      json(res, 200, { ok: true, rooms: out });
    });
    http.register("POST /room/file", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; path?: string; kind?: string; caption?: string; title?: string; description?: string; re?: string[] | string };
      const path = (b.path ?? "").toString().trim();
      if (!path) { json(res, 400, { ok: false, reason: "path required" }); return; }
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) { json(res, 400, { ok: false, reason: "文件不存在或不是普通文件: " + path }); return; }
      const kind = ((b.kind ?? "").toString().trim() || kindOf(path)) as "image" | "file" | "voice" | "video";
      if (!["image", "file", "voice", "video"].includes(kind)) { json(res, 400, { ok: false, reason: "kind 只认 image / file / voice / video" }); return; }
      const target = roomTargetOf(me, undefined, b.room);
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason }); return; }
      // 文件只能发往有人看得见的 room: dm / adhoc 只在 rolepage 存在, 文件到不了人那边, 发了等于石沉大海。
      if (!hasHumanAudience(roomState(target.room), target.room)) {
        json(res, 403, { ok: false, reason: "这个 room 没有人类可见 (" + roomLabel(target.room) + " 是 dm / adhoc, 只在 rolepage 里存在): 文件到不了人那边 — 改发到绑定了传输的群 / 单聊, 或有人成员的 room" });
        return;
      }
      if (refuseReception(res, "POST /room/file", self, { rooms: [target.room] })) return;
      const fileRefs = expandMsgRefs(self, idList(b.re));
      if (fileRefs.error) { json(res, 400, { ok: false, reason: fileRefs.error }); return; }
      const re = fileRefs.ids!;
      const text = [b.title, b.caption, b.description].map((x) => (x ?? "").toString().trim()).filter(Boolean).join(" — ");
      roomReply(res, hub.append(target.room, { author: me, kind: "file", text, origin: "tool",
        files: [{ path, kind, name: basename(path) }], ...(re.length ? { re } : {}) }));
    });
    // ── /room/*: 管理面 ─────────────────────────────────────────────────
    http.register("POST /room/open", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_open")) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { with?: string[]; title?: string };
      const inv = whosOf(b.with ?? []);
      if (inv.error) { json(res, 400, { ok: false, reason: inv.error }); return; }
      const remote = remoteAmong(inv.who!);
      if (remote !== undefined) { json(res, 409, { ok: false, reason: REMOTE_INVITE_REFUSAL(remote) }); return; }
      const id = openAdhoc(me, inv.who!, (b.title ?? "").toString().trim());
      json(res, 200, { ok: true, room: id, id, members: [me, ...inv.who!].map(roomNameOf),
        ...((b.title ?? "").toString().trim() ? {} : { hint: "这个 room 没有名字, rolepage 上只显示成员名; 用 room({room, title}) 补一个, 写它在干什么" }) });
    });
    /** 改群公告 (空串 = 清除): 落 notice 行 → 发一条 system 行 (绑定 room 会镜像进企微) → 在跑的 wizard 成员
     *  经 notices 带一行提示 (下一次注入随 system-reminder 到, 不唤醒)。权限由调用方判 (wizard 走 canNotice, 人走 /notice)。
     *  与现有公告相同 = 无变化, 什么也不写 (免得重复刷群)。 */
    const setRoomNotice = (room: string, raw: string, by: Who): { ok: true; notice: string; changed: boolean } | { ok: false; status: number; reason: string } => {
      const s = roomState(room);
      if (!s) return { ok: false, status: 404, reason: "没有这个 room: " + room };
      const j = judgeNotice(s, by, raw);
      if (!j.ok) return j;
      const next = j.notice;
      if (!j.changed) return j;
      hub.write(room, [{ op: "notice", at: Date.now(), room, text: next, by }]);
      const v = hub.append(room, { author: DAEMON, kind: "system", origin: "daemon", sys: "notice",
        text: next ? SYSTEM_HEAD + "📌 群公告: " + next : SYSTEM_HEAD + "📌 群公告已清除" });
      if (!v.ok) roomLog.warn({ room, reason: v.reason }, "notice: 系统行被拒 (公告已生效)");
      const hint = roomLabel(room) + " 的群公告" + (next ? "更新了: " + next : "已清除");
      const heard = [...(roomState(room)?.members.values() ?? [])]
        .filter((x) => x.who.kind === "wizard" && !sameWho(x.who, by))
        .flatMap((x) => roomWizardOf(x.who.id)?.target ?? [])
        .filter((t) => m.hasMirrorTarget(t));
      if (heard.length) notices.post(heard, hint);
      return { ok: true, notice: next, changed: true };
    };
    setNoticeHook = (room, text, by) => setRoomNotice(room, text, by);
    // /new 之后: 新会话第一条注入带一句「此前 N 条在账本里」(经 notices 信箱, 一次性, 不进账本 / 气泡)。
    newSessionNoteHook = makeNewSessionNoteHook({
      roomSelfOf, states: () => roomStore.ids().flatMap((id) => roomState(id) ?? []), roomLabel,
      post: (target, text) => notices.post([target], text),
    });
    getNoticeHook = (room) => roomState(room)?.notice;
    http.register("POST /room/name", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_name")) return;
      if (refuseReception(res, "POST /room/name", self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; name?: string; notice?: string; auto?: boolean };
      const r = roomResolve(b.room);
      if (r.error || !r.room) { json(res, 400, { ok: false, reason: r.error ?? "room required" }); return; }
      const s = roomOrReply(res, r.room);
      if (!s) return;
      if (!s.members.has(whoKey(me))) { json(res, 403, { ok: false, reason: "你不是 " + roomLabel(r.room) + " 的成员, 起不了名 / 改不了公告" }); return; }
      const auto = b.auto === true;
      // auto = 频道帖领主总结的自动短名: host 或该帖的频道领主 (wrc.channel.steward.<topic>) 可写;
      // 它写 alias op、不碰显式 title —— 已有显式 title 时忽略, 已有自动短名时保留第一次的。
      const autoSteward = auto && (() => {
        if (!postRefOf(cfg, r.room!)?.post) return false;
        const key = channelKeyOf(cfg, r.room!);
        const rec = wizards.byUid(me.id);
        const ident = key ? stewardIdentityOf(cfg, wizardStore(), key) : undefined;
        return !!ident && !!rec && identityOfRec(rec) === ident;
      })();
      // 起名: 本 room 的任何成员 (非 monitor) 都能做 (agent dm / 新 room 首条消息可能唤醒非 host); 改公告仍只有 host (setRoomNotice 里判)。auto 仍只限频道帖领主。
      if (!canRename(s, me) && !autoSteward) { json(res, 403, { ok: false, reason: "只有本 room 的成员能起名 (monitor 除外; 改公告只有 host 能改)" }); return; }
      const nm = normalizeRoomName((b.name ?? "").toString());
      const name = nm.ok ? nm.name : (b.name ?? "").toString().trim().replace(/\s+/g, " ");
      // name 给了 (哪怕是空串) 就算「给了」: 空串 = 清掉 title, 回落到频道名 / 首条人话缩略 / 聊天名。
      const nameGiven = b.name !== undefined && b.name !== null;
      const noticeGiven = b.notice !== undefined && b.notice !== null;
      if (auto) {
        if (!nameGiven || !name) { json(res, 400, { ok: false, reason: "auto 需要非空的 name (自动短名)" }); return; }
        if (noticeGiven) { json(res, 400, { ok: false, reason: "auto 只设自动短名, 不能同时改 notice" }); return; }
        if (!nm.ok) { json(res, 400, { ok: false, reason: nm.reason }); return; }
        if (s.title) { json(res, 200, { ok: true, room: r.room, skipped: true, reason: "已有显式名字, 不覆盖" }); return; }
        if (s.alias) { json(res, 200, { ok: true, room: r.room, alias: s.alias, unchanged: true }); return; }
        hub.write(r.room, [{ op: "alias", at: Date.now(), room: r.room, title: name, by: me }]);
        json(res, 200, { ok: true, room: r.room, alias: name });
        return;
      }
      if (!nameGiven && !noticeGiven) { json(res, 400, { ok: false, reason: "name 与 notice 至少给一个" }); return; }
      if (nameGiven && !nm.ok) { json(res, 400, { ok: false, reason: nm.reason }); return; }
      // 先判公告再写名字: 公告被拒 (太长) 时整个请求不留半截。
      const nt = noticeGiven ? setRoomNotice(r.room, String(b.notice), me) : undefined;
      if (nt && !nt.ok) { json(res, nt.status, { ok: false, reason: nt.reason }); return; }
      const rn = nameGiven ? renameRoom(r.room, name, me) : undefined;
      if (rn && !rn.ok) { json(res, rn.status, { ok: false, reason: rn.reason }); return; }
      json(res, 200, { ok: true, room: r.room, ...(nameGiven ? { name, ...(name ? {} : { cleared: true }) } : {}), ...(nt?.ok ? { notice: nt.notice, changed: nt.changed } : {}), ...(rn?.ok && rn.changed ? { changed: true, ...(rn.messageId ? { messageId: rn.messageId } : {}) } : {}) });
    });
    http.register("POST /room/invite", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_invite")) return;
      if (refuseReception(res, "POST /room/invite", self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; who?: string; history?: unknown; reason?: string };
      const r = roomResolve(b.room);
      if (r.error || !r.room) { json(res, 400, { ok: false, reason: r.error ?? "room required" }); return; }
      const s = roomOrReply(res, r.room);
      if (!s) return;
      const target = whoRefOf((b.who ?? "").toString());
      if (!target) { json(res, 400, { ok: false, reason: "认不出这个地址: " + (b.who ?? "") }); return; }
      // 拉自己 = 申请加入 (room_open({room, with:[自己], reason}); 旧 room_join): 写 join-req 唤醒 host。
      if (sameWho(target, me)) {
        if (s.members.has(whoKey(me))) { json(res, 409, { ok: false, reason: "你已是 " + roomLabel(r.room) + " 的成员" }); return; }
        roomReply(res, hub.append(r.room, { author: me, kind: "join-req", text: (b.reason ?? "").toString().trim() || "申请加入", origin: "tool" }));
        return;
      }
      if (!s.members.has(whoKey(me))) { json(res, 403, { ok: false, reason: "你不是 " + roomLabel(r.room) + " 的成员, 邀请不了别人" }); return; }
      if (s.members.has(whoKey(target))) { json(res, 409, { ok: false, reason: roomNameOf(target) + " 已是成员" }); return; }
      const remoteName = remoteAmong([target]);
      if (remoteName !== undefined) { json(res, 409, { ok: false, reason: REMOTE_INVITE_REFUSAL(remoteName) }); return; }
      const host = roomHost(s);
      const direct = sameWho(host, me) || (target.kind === "wizard" && roomWizardOf(target.id)?.parentUid === me.id);
      if (direct) {
        const at = Date.now();
        const seen = seatSeenOps(s, target, at, b.history);
        if (!Array.isArray(seen)) { json(res, 400, { ok: false, reason: seen.error }); return; }
        hub.write(r.room, [{ op: "join", at, room: r.room, who: target, ord: s.nextOrd, via: "invite", by: me }, ...seen]);
        json(res, 200, { ok: true, room: r.room, joined: roomNameOf(target) });
        return;
      }
      // 其余成员的邀请转成 join-req, 等 host 批 (room_approve)。
      // history 在这条路上不生效: 入座时刻的可读范围由 host 批准时决定 (缺省 all)。
      const v = hub.append(r.room, { author: target, kind: "join-req", text: "受邀加入 (由 " + roomNameOf(me) + " 邀请)", origin: "tool" });
      if (v.ok && b.history !== undefined) {
        json(res, 200, { ok: true, room: v.row.room, id: v.row.id, seq: v.row.seq, woke: v.row.wake, note: "已转成 join-req, 你给的 history 没有生效 — 由 host 批准时决定 (缺省 all)" });
        return;
      }
      roomReply(res, v);
    });
    http.register("POST /room/join", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_join")) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; reason?: string };
      const r = roomResolve(b.room);
      if (r.error || !r.room) { json(res, 400, { ok: false, reason: r.error ?? "room required" }); return; }
      roomReply(res, hub.append(r.room, { author: me, kind: "join-req", text: (b.reason ?? "").toString().trim() || "申请加入", origin: "tool" }));
    });
    /** host 批一条 join-req (旧 room_approve; 现在 = host 对 join-req chat_reply done / canceled)。 */
    const approveJoin = (res: import("node:http").ServerResponse, me: Who, re: string, accept: boolean, history: unknown, text?: string): void => {
      const roomId = re ? roomStore.roomOfMsg(re) : undefined;
      const s = roomId ? roomState(roomId) : undefined;
      const row = s?.byId.get(re);
      if (!roomId || !s || !row || row.kind !== "join-req") { json(res, 400, { ok: false, reason: "re 要指向一条 join-req 消息 id" }); return; }
      if (!sameWho(roomHost(s), me)) { json(res, 403, { ok: false, reason: "只有本 room 的 host 能批" }); return; }
      if (accept) {
        const at = Date.now();
        const seen = seatSeenOps(s, row.author, at, history);
        if (!Array.isArray(seen)) { json(res, 400, { ok: false, reason: seen.error }); return; }
        hub.write(roomId, [{ op: "join", at, room: roomId, who: row.author, ord: s.nextOrd, via: "approve", by: me }, ...seen]);
      }
      // 批 / 驳都以 host 的 reply 落定那条 join-req duty, 申请人被唤醒看到结果。
      roomReply(res, hub.append(roomId, { author: me, kind: "reply", re: [re],
        text: text?.trim() || (accept ? "已批准入群, 欢迎 " + roomNameOf(row.author) : "未批准入群"), status: "done", statusGiven: true, origin: "tool" }));
    };
    http.register("POST /room/approve", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_approve")) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { re?: string; accept?: boolean; history?: unknown };
      const approveRef = expandMsgRefs(self, [(b.re ?? "").toString().trim()]);
      if (approveRef.error) { json(res, 400, { ok: false, reason: approveRef.error }); return; }
      approveJoin(res, me, approveRef.ids![0] ?? "", b.accept !== false, b.history);
    });
    http.register("POST /room/leave", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_leave")) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; who?: string; why?: string };
      const r = roomResolve(b.room);
      if (r.error || !r.room) { json(res, 400, { ok: false, reason: r.error ?? "room required" }); return; }
      const s = roomOrReply(res, r.room);
      if (!s) return;
      const ref = (b.who ?? "").toString();
      const who = ref.trim() ? whoRefOf(ref) ?? memberRefOf(s, ref) : me;
      if (!who) { json(res, 400, { ok: false, reason: "认不出这个地址: " + b.who }); return; }
      if (refuseReception(res, "POST /room/leave", self, { targetName: who ? stripSigil(roomNameOf(who)) : undefined })) return;
      if (!sameWho(who, me) && !sameWho(roomHost(s), me)) { json(res, 403, { ok: false, reason: "只有 host 能移出别人" }); return; }
      if (!s.members.has(whoKey(who))) { json(res, 409, { ok: false, reason: roomNameOf(who) + " 不是这个 room 的成员" }); return; }
      hub.write(r.room, leaveOps(s, who, me, Date.now(), (b.why ?? "").toString().trim() || undefined));
      json(res, 200, { ok: true, room: r.room, left: roomNameOf(who) });
    });
    /** 受支持的收账入口 (P0-2): 处理人已经被显式结束 (endedAt), 或这条 duty 逾期超过
     *  groupMin 时, 提问者 / 本 room 的 host / 人 可以把它收掉。判定不绕过 judge ——
     *  daemon 写一条 canceled reply 关账 (唤醒提问者), 谁也不用去直写 state/rooms/*.jsonl
     *  (那条路被 CLI 的权限分类器拦, 而且本来就该由 daemon 收)。 */
    http.register("POST /room/duty-cancel", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { re?: string | string[]; reason?: string };
      const refs = expandMsgRefs(self, idList(b.re));
      if (refs.error) { json(res, 400, { ok: false, reason: refs.error }); return; }
      const re = refs.ids!;
      if (re.length !== 1) { json(res, 400, { ok: false, reason: "re 只收一条 (要收掉的那条 duty 的消息 id)" }); return; }
      dutyCancel(res, me, re[0]!, (b.reason ?? "").toString().trim());
    });
    /** 收一条卡死的 duty (旧 room_duty_cancel; 现在 = 提问者 / host 对它 chat_reply canceled)。 */
    const dutyCancel = (res: import("node:http").ServerResponse, me: Who, msg: string, why: string): void => {
      const roomId = roomStore.roomOfMsg(msg);
      const s = roomId ? roomState(roomId) : undefined;
      if (!roomId || !s) { json(res, 400, { ok: false, reason: "认不出的消息 id: " + msg }); return; }
      // 提问者收自己问出去的账 = chat_reply canceled (judge 直接认, 没有逾期 / 处理人已结束的闸); 闸只留给 host 代收。
      const mineAsked = openDuties(s).find((d) => d.msg === msg && d.kind !== "join-req" && sameWho(d.asker, me));
      if (mineAsked) {
        const why0 = why;
        const row = hub.append(roomId, { author: me, kind: "reply", re: [msg], status: "canceled", statusGiven: true, origin: "tool", text: why0 || "不需要了" });
        if (!row.ok) { json(res, row.status ?? 500, { ok: false, reason: row.reason }); return; }
        roomLog.info({ room: roomId, msg, by: me.id, why: why0 }, "room: 提问者撤回自己的 duty (room_duty_cancel → chat_reply canceled)");
        json(res, 200, { ok: true, room: roomId, msg, canceled: true, ...(row.row.wake.length ? { woken: true } : {}) });
        return;
      }
      const v = judgeDutyCancel(s, msg, me, {
        now: Date.now(),
        groupMin: cfg.rooms?.overdue?.groupMin ?? 120,
        remindMin: cfg.rooms?.overdue?.remindMin ?? 30,
        ended: (uid) => { const r = wizards.byUid(uid); return !!r && !!wizards.get(r.target)?.endedAt; },
      });
      if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason }); return; }
      const holderRec = wizards.byUid(v.holder.id);
      const row = hub.append(roomId, {
        author: DAEMON, kind: "reply", re: [msg], status: "canceled", statusGiven: true, origin: "daemon", sys: "duty-cancel",
        text: SYSTEM_HEAD + roomNameOf(me) + " 收掉了这条"
          + (v.ended ? " (处理人 ." + (holderRec?.name || v.holder.id) + " 已结束)" : " (逾期 " + Math.round(v.idleMs / 60_000) + " 分钟)")
          + (why ? ": " + why : ""),
      });
      if (!row.ok) { json(res, row.status ?? 500, { ok: false, reason: row.reason }); return; }
      roomLog.info({ room: roomId, msg, holder: v.holder.id, by: me.id, ended: v.ended, idleMin: Math.round(v.idleMs / 60_000), why }, "room: duty 被收掉");
      json(res, 200, { ok: true, room: roomId, msg, holder: holderRec?.name || v.holder.id, canceled: true, ...(row.row.wake.length ? { woken: true } : {}) });
    };
    // CLI 的 Stop hook (hooks/stop.sh) 在它要结束这一轮时来问: 唤醒它的 duty 有没有交代。
    // 回 {decision:"block", reason} = 让它同一轮接着 chat_reply; 回 {} = 放行。认不出调用方也放行 ——
    // 这条路只能催, 不能把一个 pane 卡在「结束不了」里。
    /** 轮末也看得到交接提醒 (P2-2): 只判「越过交接线」, 不动注入侧的节流计数。 */
    const handoffStopLine = (target: string): string => {
      const i = m.sessionInfo(target);
      if (!i?.sessionId || !i.contextTokens) return "";
      const line = handoffLineOf(wizards, target, lastModel(i.jsonlPath) || i.model);
      if (i.contextTokens < line) return "";
      return "你的上下文已到 " + Math.round(i.contextTokens / 1000) + "k (交接线 " + Math.round(line / 1000) + "k): 这一段做完就判断要不要 handoff (必须让下一个成员开局就知道的规矩先 wizard_remember, 没有就不记)。";
    };
    http.register("POST /room/stop-check", async (req, res) => {
      const { self } = await readPeerBody(req);
      const me = self ? roomSelfOf(self) : undefined;
      if (!me) { json(res, 200, {}); return; }
      const r = hub.onStop(me.id);
      if (r.block) roomLog.info({ target: self, uid: me.id }, "room: Stop hook 拦住未交代的一轮");
      const extra = r.block ? handoffStopLine(self) : "";
      json(res, 200, r.block ? { decision: "block", reason: extra ? r.block + "\n\n" + extra : r.block } : {});
    });
    /** room_read 头部的一行成员: 加入序、host、未决 duty 数。 */
    const membersLine = (s: RoomState): string => {
      const host = roomHost(s);
      const names = [...s.members.values()].sort((a, b2) => a.ord - b2.ord).map((mm) => roomNameOf(mm.who) + (sameWho(host, mm.who) ? " (host)" : ""));
      return "成员 " + names.length + ": " + names.join(" · ") + " — 未决 duty " + openDuties(s).length;
    };
    http.register("POST /room/members", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string };
      const target = roomTargetOf(me, undefined, b.room);
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason }); return; }
      const s = roomState(target.room)!;
      const readScope = meReadScope(self, me);
      if (readScope && !readScope(s)) { json(res, 403, { ok: false, reason: ".me 只能看你的用户参与的 room 的成员; " + roomLabel(target.room) + " 不在其中" }); return; }
      const host = roomHost(s);
      const lines = [...s.members.values()].sort((a, b2) => a.ord - b2.ord)
        .map((mm) => "· " + roomNameOf(mm.who) + (sameWho(host, mm.who) ? " (host)" : "") + " — via " + mm.via + ", " + new Date(mm.since).toLocaleString("zh-CN", { hour12: false }));
      json(res, 200, { ok: true, text: [roomLabel(s.id) + " (" + s.id + ") — 成员 " + lines.length + ", 未决 duty " + openDuties(s).length, ...lines].join("\n") });
    });
    // ── 管理路径 (持 daemon 口令): 清理 chat room 里迁移带进来的 / 过时的 wizard 成员 ──
    // 缺省 dry-run, 只回每个 room 留谁移谁; body.apply === true 才经 hub 写 leave (leaveOps,
    // 带 duty 的先落 canceled reply)。规则见 daemon/room-prune.ts。
    http.register("POST /room/prune", guarded(async (req, res) => {
      const { body } = await readPeerBody(req);
      const b = body as { rooms?: unknown; apply?: unknown; keepRecentHours?: unknown };
      const now = Date.now();
      const keepRecentMs = Math.max(1, Number(b.keepRecentHours ?? 48)) * 3600_000;
      // 节点副本 room 的座位是中枢的: 缺省集不含副本, 点名的副本逐条报错 (别让它抛 ReplicaReadonly 把前面已 prune 的 room 吞成一个 409)。
      const picked = Array.isArray(b.rooms) && b.rooms.length ? b.rooms.map(String) : localRoomIds().filter(isGroupBase);
      const rooms = picked.map((id) => {
        if (replicaTable.is(id)) return { room: id, error: REPLICA_WRITE_REFUSAL(id) };
        const s = roomState(id);
        if (!s) return { room: id, error: "没有这个 room" };
        let stewardUid: string | undefined;
        try {
          const st = resolveSteward(cfg, wizards, id, (t) => ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(t)));
          stewardUid = wizards.get(st.target)?.uid;
        } catch { /* 解析不出领主: 不按领主保留 */ }
        const plan = selectRoomPrune(s, { now, keepRecentMs, stewardUid,
          rec: (uid) => { const r = wizards.byUid(uid); return r ? { target: r.target, name: r.name } : undefined; } });
        if (b.apply === true && plan.drop.length) {
          hub.write(id, pruneLeaveOps(s, plan.drop, now));
          roomLog.info({ room: id, dropped: plan.drop.length, kept: plan.keep.length }, "room-prune: 已写 leave");
        }
        return { ...plan, after: plan.before - plan.drop.length };
      });
      json(res, 200, { ok: true, applied: b.apply === true, keepRecentHours: keepRecentMs / 3600_000, rooms });
    }));
    /** 感知判决落账 (room_activate 与一次性判决共用): refs 解析成成员 → judgeActivate 校验 → 落 perceive op。 */
    const applyVerdict = (roomId: string, s: RoomState, me: Who, re: string[], refs: readonly string[], reason: string):
      { ok: true; to: Who[] } | { ok: false; status: number; reason: string } => {
      // to = 应回应名单 (可多个, 2026-11-24 人定); 空 / 缺省 = 判不回应。
      // `host` 是保留字 = 本 room 的 host 槽位 (读时求值, 2026-12-04 人报): 新帖 room 的 host 刚领号
      // 诞生、从未发言, 账本 / 降级的名册里都看不到它的名字 —— perceptron 只能猜别的帖的分身名 (全被拒)
      // 或空判决。频道帖子 room 还没有 host 时就地领号新开**本 room** 的分身 (绝不借用别的 room 的
      // host, 与 room 诞生 / boot 自愈同一条路)。
      const hostNow = (): Who | undefined => hostOfRoom(roomId);
      const tos: Who[] = [];
      for (const ref of refs) {
        const r = activateRefOf(ref, hostNow, (x) => whoRefOf(x) ?? memberRefOf(s, x));
        if ("error" in r) return { ok: false, status: 400, reason: r.error };
        if (!tos.some((x) => sameWho(x, r.who))) tos.push(r.who);
      }
      const v = judgeActivate(s, me, re, tos);
      if (!v.ok) return { ok: false, status: v.status, reason: v.reason };
      // 感知判决 (2026-11-24 人定): 一条 perceive op 带全名单 + 理由 —— 不写消息行、不占 seq、不镜像,
      // 名单里每个成员名下开 duty 并唤醒; fold 出的 verdict 供 rolepage。
      const why = reason.trim();
      // 空判决 = 「判过了, 不回应」: 落一条 to:[] 的 perceive (不开 duty、不唤醒、人话行上不显示), 让 monitor 判决兜底
      // 分得清「判了不回应」与「没判」(后者才换新 / 转 host)。带 reason 的话一并记下, 供 monitor 判断 detail 展示「为什么不判」。
      hub.write(roomId, [{ op: "perceive", at: Date.now(), room: roomId, duty: re[0]!, to: tos,
        asker: s.byId.get(re[0]!)!.author, by: me, ...(why ? { why } : {}) }]);
      if (tos.length) {
        hub.kick();
        roomLog.info({ room: roomId, re: re[0], to: tos.map((t) => roomNameOf(t)), why }, "perceptron: perceive");
      } else roomLog.info({ room: roomId, re: re[0] }, "perceptron: perceive (空判决, 落 to:[] 记「判过」)");
      return { ok: true, to: tos };
    };
    /** monitor 的判决: 为 re 那条人话在 to 名下开 duty (to 为空 = 判不回应)。
     *  只有本 room 的 monitor 成员能写; 校验 (最后一条人话 / 重复激活 / to 是成员) 在 shared/room.ts 的 judge。 */
    http.register("POST /room/activate", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { re?: string | string[]; to?: string | string[]; reason?: unknown };
      const actRefs = expandMsgRefs(self, idList(b.re));
      if (actRefs.error) { json(res, 400, { ok: false, reason: actRefs.error }); return; }
      const re = actRefs.ids!;
      if (re.length !== 1) { json(res, 400, { ok: false, reason: "re 只收一条 (最后一条人话的消息 id)" }); return; }
      const roomId = roomStore.roomOfMsg(re[0]!);
      const s = roomId ? roomState(roomId) : undefined;
      if (!roomId || !s) { json(res, 400, { ok: false, reason: "认不出的消息 id: " + re[0] }); return; }
      if (s.members.get(whoKey(me))?.role !== "monitor") {
        json(res, 403, { ok: false, reason: "只有本 room 的 perceptron 能写感知判决" });
        return;
      }
      const v = applyVerdict(roomId, s, me, re, idList(Array.isArray(b.to) ? b.to : b.to ?? []), typeof b.reason === "string" ? b.reason : "");
      if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason }); return; }
      json(res, 200, { ok: true, room: roomId, msg: re[0], to: v.to.map((t) => whoKey(t)) });
    });
    http.register("POST /room/read", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; from?: string; since?: number | string; until?: number | string; limit?: number; all?: boolean; per?: number; query?: string };
      // room_read 一个动词三种读法 (命令面二期): room 是频道 → 频道历史 (旧 read_channel); 带 query → 搜全部 room (旧 room_search)。
      const channel = await channelReadRef(b.room);
      if (channel) {
        await channelRead(res, { ...(body as Record<string, unknown>), topic: channel } as Parameters<typeof channelRead>[1]);
        return;
      }
      if ((b.query ?? "").toString().trim()) { await roomSearch(res, self, { ...body, ...(b.from ? { name: b.from } : {}) } as PeerBody); return; }
      const now = Date.now();
      const r = b.room ? roomResolve(b.room) : { room: undefined as string | undefined };
      if (r.error) { json(res, 400, { ok: false, reason: r.error }); return; }
      if (b.room && !r.room) { json(res, 400, { ok: false, reason: "认不出这个 room: " + b.room }); return; }
      const since = b.since === undefined ? undefined : typeof b.since === "number" ? b.since : parseWhen(b.since, now);
      const until = b.until === undefined ? undefined : typeof b.until === "number" ? b.until : parseWhen(b.until, now);
      if ((typeof b.since === "string" && b.since.trim() && since === undefined) || (typeof b.until === "string" && b.until.trim() && until === undefined)) {
        json(res, 400, { ok: false, reason: "时间认不出 —— 写 2h / 30m / 3d、14:30 (今天)、09-30 14:30 或 ISO 时间" });
        return;
      }
      const scope = meReadScope(self, me);
      const states = (r.room ? [roomState(r.room)!] : roomStore.ids().map((id) => roomState(id)!).filter((s) => s && (scope ? scope(s) : s.members.has(whoKey(me))))).filter(Boolean);
      if (r.room && !states.length) { json(res, 404, { ok: false, reason: "没有这个 room 的账本: " + r.room }); return; }
      if (r.room && scope && !scope(states[0]!)) { json(res, 403, { ok: false, reason: ".me 只能读你的用户参与的 room (他的单聊 / 群 / 帖子); " + roomLabel(r.room) + " 不在其中" }); return; }
      const view = renderRoomRead(states, me, {
        ...(r.room ? { room: r.room } : {}),
        ...((b.from ?? "").toString().trim() ? { from: (b.from ?? "").toString().trim() } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(b.limit !== undefined ? { limit: Number(b.limit) } : {}),
        ...(b.per !== undefined ? { per: Number(b.per) } : {}),
        ...(b.all === true ? { all: true } : {}),
      }, { nameOf: roomNameOf, roomLabel }, now);
      // 给了 room 时头部带一行成员 (旧 room_members): 读一个 room 时几乎总想知道谁在、谁是 host。
      const head = r.room ? membersLine(states[0]!) + "\n" : "";
      json(res, 200, { ok: true, text: head + view.text, shown: view.shown, total: view.total, ...(view.earlier ? { earlier: view.earlier } : {}) });
    });
    // 全部 wizard 的历史聊天 = 全部 room 账本 (room_read 给了 room 也不验成员, 读同一口径)。
    const coldScanSerial = createSerial();
    const roomSearch = async (res: import("node:http").ServerResponse, self: string, body: PeerBody): Promise<void> => {
      const b = body as { query?: string; name?: string; room?: string; since?: number | string; until?: number | string; limit?: number };
      const query = (b.query ?? "").toString().trim();
      if (!query) { json(res, 400, { ok: false, reason: "query required" }); return; }
      const now = Date.now();
      const r = b.room ? roomResolve(b.room) : { room: undefined as string | undefined };
      if (r.error) { json(res, 400, { ok: false, reason: r.error }); return; }
      if (b.room && !r.room) { json(res, 400, { ok: false, reason: "认不出这个 room: " + b.room }); return; }
      const when = (v: number | string | undefined): number | undefined | null =>
        v === undefined || v === "" ? undefined : typeof v === "number" ? v : parseWhen(v, now) ?? null;
      const since = when(b.since), until = when(b.until);
      if (since === null || until === null) { json(res, 400, { ok: false, reason: "时间认不出 —— 写 2h / 30m / 3d、14:30 (今天)、09-30 14:30 或 ISO 时间" }); return; }
      const scope = (() => { const w = roomSelfOf(self); return w ? meReadScope(self, w) : undefined; })();
      // 活 room (盘上 *.jsonl) + 冷 room (rooms-archive 里的 gz, 不在 ids() 里): 冷的逐个解压扫、不恢复。
      const archivedIds = new Set(roomStore.archived().keys());
      const coldOnly = !!r.room && archivedIds.has(r.room) && !roomStore.ids().includes(r.room);
      const all = coldOnly ? [] : (r.room ? [roomState(r.room)] : roomStore.ids().map((id) => roomState(id))).filter((s): s is RoomState => !!s);
      if (r.room && !coldOnly && !all.length) { json(res, 404, { ok: false, reason: "没有这个 room 的账本: " + r.room }); return; }
      const coldLite = coldOnly ? roomPeek(r.room!) : undefined;
      if (r.room && scope && !scope(coldLite ?? all[0]!)) { json(res, 403, { ok: false, reason: ".me 只能搜你的用户参与的 room; " + roomLabel(r.room) + " 不在其中" }); return; }
      const states = scope ? all.filter(scope) : all;
      const names = { nameOf: roomNameOf, roomLabel };
      const author = b.name ? whoRef([...states, ...roomStore.archivedStates()], b.name, names) : undefined;
      if (b.name && !author) { json(res, 400, { ok: false, reason: "认不出这个作者: " + b.name }); return; }
      const rq = {
        query,
        ...(author ? { author } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(b.limit !== undefined ? { limit: Number(b.limit) } : {}),
      };
      const coldEntries = [...roomStore.archived().values()].filter((e) => (r.room ? e.id === r.room : true) && (!scope || ((l) => !!l && scope(l))(roomPeek(e.id))));
      const plan = planColdScan(coldEntries, rq);
      // 同一时刻只让一个搜索解压冷账本 (并发请求各解压 128MB 会把 3.7GB 的机器顶满); 完整状态再按 scope 复判一次 (轻状态只有成员 + 最后一行)。
      const cold = await coldScanSerial(() => scanColdRooms(plan, rq, (id) => roomStore.readArchived(id), (st) => !scope || scope(st)));
      const view = renderRowMatches([...matchRowSearch(states, rq), ...cold.matches], rq, names, now, coldNote(cold));
      json(res, 200, { ok: true, text: view.text, shown: view.shown, total: view.total, ...(cold.scanned ? { coldScanned: cold.scanned } : {}) });
    };
    http.register("POST /room/search", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      await roomSearch(res, self, body);
    });
    http.register("POST /room/watch", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_watch")) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { room?: string; on?: boolean };
      const r = roomResolve(b.room);
      if (r.error || !r.room) { json(res, 400, { ok: false, reason: r.error ?? "room required" }); return; }
      const s = roomOrReply(res, r.room);
      if (!s) return;
      if (!s.members.has(whoKey(me))) { json(res, 403, { ok: false, reason: "你不是 " + roomLabel(r.room) + " 的成员" }); return; }
      hub.write(r.room, [{ op: "watch", at: Date.now(), room: r.room, who: me, on: b.on !== false }]);
      json(res, 200, { ok: true, room: r.room, on: b.on !== false });
    });
    // ── 源 ↔ room 绑定 (multi-source-binding §6): bind / unbind 只是账本 op ──────────
    /** 本 room 最近一条带 src 的人话 —— room_bind 不给 source 时把「刚接到这条首触」绑进来。
     *  给了 source 就找那个源最近的一条 (dry-run 的正文 / 发话人证据)。 */
    const latestSrcRowOf = (room: string, source = ""): MsgRow | undefined => {
      const s = roomState(room);
      if (!s) return undefined;
      for (let i = s.msgs.length - 1; i >= 0; i--) {
        const m = s.msgs[i]!;
        if (m.kind === "say" && m.author.kind === "human" && m.src && (!source || m.src === source)) return m;
      }
      return undefined;
    };
    const latestSrcOf = (room: string, source = ""): string => latestSrcRowOf(room, source)?.src ?? "";
    const bindingCtx = () => ({ cfg, roomOfSource: (s: string) => roomStore.roomOfSource(s), stateOf: roomState, gate: roomStore.bindingGate() });
    http.register("POST /room/bind", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_bind")) return;
      if (refuseReception(res, "POST /room/bind", self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { source?: string; room?: string; why?: string; dryRun?: boolean };
      // 缺省 room = 本轮被唤醒的 room (出口 1: host 把刚接到的首触绑进自己这里)。
      const target = roomTargetOf(me, undefined, b.room);
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason ?? "room required" }); return; }
      const room = target.room;
      const source = (b.source ?? "").toString().trim() || latestSrcOf(room);
      // §5.2 dry-run: 只给候选 room + 证据 (daemon 只给证据, 决定权在模型), 不写账本。
      if (b.dryRun === true) {
        if (!source) { json(res, 400, { ok: false, reason: "没有可评估的源: 给 source, 或在本 room 里先有一条带源的人话" }); return; }
        const row = latestSrcRowOf(room, source);
        const rep = bindCandidates({
          cfg, source, text: row?.text ?? "", asker: row?.author.kind === "human" ? row.author.id : "",
          states: roomStore.ids().map(roomState).filter((x): x is RoomState => !!x),
          roomOfSource: (x) => roomStore.roomOfSource(x), now: Date.now(),
          simMin: cfg.rooms?.binding?.simMin ?? 0.3, busyWindowMin: cfg.rooms?.binding?.busyWindowMin ?? 1440,
          hostInfoOf: (u) => {
            const w = wizards.byUid(u);
            return w ? { name: w.name ?? "", responsibility: w.description ?? "" } : undefined;
          },
        });
        json(res, 200, { ok: true, dryRun: true, source, text: rep.text,
          candidates: rep.candidates.map((c) => ({ room: c.room, evidence: c.evidence, veto: c.veto, score: Math.round(c.score * 100) / 100 })),
          ...(rep.blocked ? { blocked: rep.blocked } : {}) });
        return;
      }
      if (replicaTable.is(room)) { replicaRefuse(res, room); return; } // 下面的 catch-all 会把 ReplicaReadonly 报成 500
      const v = planBind({ ...bindingCtx(), room, source, actor: me, ...(b.why ? { why: b.why.toString() } : {}) }, Date.now());
      if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason }); return; }
      if (!v.already) {
        try { hub.write(room, [v.op]); }
        catch (e) {
          if (e instanceof BindGateClosed) { json(res, 503, { ok: false, reason: "绑定索引对账失败, 暂不接受绑定写: " + (e.message) }); return; }
          json(res, 500, { ok: false, reason: errText(e) }); return;
        }
        roomLog.info({ room, source, by: me.id }, "room: 源已绑进本 room");
      }
      json(res, 200, { ok: true, room, source, ...(v.already ? { already: true } : {}),
        text: (v.already ? "这个源已经绑在 " + room + ", 不用重复绑。" : "已把 " + source + " 绑进 " + room + ": 之后它的消息落这本账, 这里的回复回它 (帖子 = 评论原帖, 群 = 群消息)。") });
    });
    http.register("POST /room/unbind", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      if (refuseMonitor(res, self, "room_unbind")) return;
      if (refuseReception(res, "POST /room/unbind", self)) return;
      const me = roomSelfOf(self);
      if (!me) { json(res, 400, { ok: false, reason: "caller 不在名册上, 没有 uid" }); return; }
      const b = body as { source?: string; room?: string; why?: string };
      const target = roomTargetOf(me, undefined, b.room);
      if (target.error || !target.room) { json(res, target.status ?? 400, { ok: false, reason: target.error ?? target.reason ?? "room required" }); return; }
      const room = target.room;
      const source = (b.source ?? "").toString().trim();
      if (replicaTable.is(room)) { replicaRefuse(res, room); return; }
      const v = planUnbind({ ...bindingCtx(), room, source, actor: me, ...(b.why ? { why: b.why.toString() } : {}) }, Date.now());
      if (!v.ok) { json(res, v.status, { ok: false, reason: v.reason }); return; }
      try { hub.write(room, [v.op]); }
      catch (e) {
        if (e instanceof BindGateClosed) { json(res, 503, { ok: false, reason: "绑定索引对账失败, 暂不接受解绑写: " + (e.message) }); return; }
        json(res, 500, { ok: false, reason: errText(e) }); return;
      }
      roomLog.info({ room, source, by: me.id }, "room: 源已解绑 (回落恒等, lazy)");
      json(res, 200, { ok: true, room, source,
        text: "已解绑 " + source + ": 它的消息回落恒等 —— 群源落回它自己的群 room; 频道帖子源下一条消息起按 (频道, 帖子) 落 `topic:<频道>/<帖子>` room (没有就在那一刻诞生, 由该频道 host 身份在本 room 的分身接待)。" });
    });
    // ── 新群引导的受控绑定 (onboard_bind): 只有引导化身能调 ────────────────
    // 引导的唯一动作面: 校验 (create 只建最后一级 / 父目录必须已在 / 必须在 $HOME 下) 与落盘都在
    // daemon, 引导只表达意图。失败 = 4xx 带原因, 引导自己向人追问 (状态机不动)。
    http.register("POST /onboarding/bind", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (READ_ROOM_FAIL(res, self)) return;
      const base = baseOfKey(self);
      const b = body as { workspace?: string; create?: boolean; name?: string; roomName?: string; userName?: string };
      // 人给自己起的名字: 先验形状, 非法 = 4xx 让引导回头问人 (不等绑定做完才发现)。
      const userName = b.userName === undefined || String(b.userName).trim() === "" ? "" : normUserName(b.userName);
      if (b.userName && String(b.userName).trim() && !userName) { json(res, 400, { ok: false, reason: "userName 不合法 (1-24 个字, 不含换行): " + String(b.userName).slice(0, 30) }); return; }
      const plan = planOnboardBind({
        caller: wizards.get(self), onboarding: needsOnboarding(cfg, wizards, base),
        workspace: b.workspace, create: b.create, name: b.name, roomName: b.roomName,
        nameTaken: (n) => !!wizards.byName(n),
        judge: (input) => judgeOnboarding(wizards, base, input, (t) => m.sessionInfo(t)?.cwd ?? ""),
      });
      if (!plan.ok) { json(res, plan.status, { ok: false, reason: plan.reason }); return; }
      const { verdict } = plan;
      const bound = applyOnboarding(wizards, onboarding, base, verdict,
        (name) => guardCharter(() => bindSteward(cfg, sourcePath, base, name), () => ({ what: verdict.kind === "bind-new" ? "新群引导新建领主 " + name + " (工作区 " + verdict.workspace + ") 并绑到 " + base : "新群引导把 " + name + " 绑为 " + base + " 的领主", byHuman: true })),
        (t) => identityWorkspaceOf(wizards, t) || ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(t)),
        plan.name,
        // 频道: 座位 = 引导所在的 topic room (频道键不是 room); 群 = base 本身。
        ((g) => (g ? guideRoomsOf(base, g).find((r) => !!threadRefOf(cfg, r)?.post) : undefined))(roomSelfOf(self)) ?? base);
      roomLog.info({ room: base, ...bound, roomName: plan.roomName ?? "" }, "onboarding: steward bound (guide tool)");
      // 名字记在引导这一轮在回答的那个人名下 (引导所在 room 里最近说话的人); 找不到人 = 不写, 回包如实说。
      const speaker = userName ? lastHumanOf([base, ...guideRoomsOf(base, roomSelfOf(self) ?? { kind: "wizard", id: "" })].map((r) => roomState(r)).filter((s): s is RoomState => !!s)) : undefined;
      const namedUser = !!(userName && speaker && userNames.set(speaker, userName));
      if (namedUser) roomLog.info({ who: speaker, name: userName }, "onboarding: 用户名字已记 (user-names)");
      settleBoundChannel(base); // 先坐最前再交接: 话题 room 若早有别的 founder, 交接里追加在末尾的座位当不了 host
      const handed = guideSettleRoom(base, bound, plan.roomName);
      if (!handed) notifyChat(base, renderOnboardingDone(bound)); // 引导不在 room 里 (老流程): 至少回报一句
      void reapGuideAfterTurn(self); // 先回成功: 这一轮的话还要说完, 收尸在轮终之后 (或 60s)
      json(res, 200, { ok: true, name: bound.name, target: bound.target, workspace: bound.workspace, fresh: bound.fresh,
        ...(bound.instance ? { instance: bound.instance } : {}),
        ...(bound.instanceOpened ? { instanceOpened: true } : {}),
        ...(handed ? { room: base } : {}),
        ...(plan.roomName ? { roomName: plan.roomName } : {}),
        ...(userName ? { userNamed: namedUser } : {}),
        message: "绑定完成, 引导到此结束: 这一轮不要再说话、不要再调工具; 人的原话与后续要求已经交给领主 ." + (bound.instance || bound.name) + "。" });
    });
    // ── 出生 / 退役的 room 落账 ──────────────────────────────────────────
    /** spawn / clone / delegate 的 room? 参数: 落地的 wizard 以 via:"spawn" 免审入群 (契约 §3)。 */
    const joinRoomSpawn = (self: string, roomRef: unknown, bornName: string): SeatResult => {
      const ref = String(roomRef ?? "").trim();
      if (!ref || !bornName) return { ok: true };
      try {
        const r = roomResolve(ref);
        const s = r.room ? roomState(r.room) : undefined;
        const me = roomSelfOf(self);
        const target = resolvePeer(self, bornName);
        const rec = target?.ok ? wizards.get(target.target) : undefined;
        if (!s || !me || !rec?.uid) { roomLog.warn({ room: ref, born: bornName }, "room?: 入群没落 (room 认不出 / 名字解析不到)"); return { ok: false, reason: "room 认不出 / 名字解析不到: " + ref }; }
        const who: Who = { kind: "wizard", id: rec.uid };
        if (s.members.has(whoKey(who))) return { ok: true };
        hub.write(s.id, [{ op: "join", at: Date.now(), room: s.id, who, ord: s.nextOrd, via: "spawn", by: me }]);
        return { ok: true };
      } catch (e) {
        roomLog.warn({ room: ref, born: bornName, err: errText(e) }, "room?: 出生入群失败");
        return { ok: false, reason: errText(e) };
      }
    };
    /** room? 给了就在生 / 派之前验: room 认得出、调用方在里面 (顺序见 room-spawn.ts)。 */
    const checkRoomArg = (self: string, ref: unknown) => checkRoomTarget({
      resolve: roomResolve,
      isMember: (room, who) => roomState(room)?.members.has(whoKey(who)) ?? false,
    }, roomSelfOf(self), String(ref ?? "").trim());
    /** 分身退役: 从所有 room 退出, 手上的 duty 由 daemon 写 canceled (契约 §4)。 */
    // 副本 room 的座位是中枢的 (本地写必抛 ReplicaReadonly): 只扫本机 room; 副本上的离座由中枢处理。回没写成的 room 数 (daemon/room-leave.ts)。
    const leaveRooms = createLeaveRooms({ uidOf: (t) => wizards.get(t)?.uid, roomIds: localRoomIds, roomState, write: (room, ops) => { hub.write(room, ops); }, log: roomLog });
    // rooms/ 磁盘护栏 (cutover「磁盘与保留期」): boot 与每天一次; 超 1G warn + 一条系统行给人。
    const roomsGuard = (): void => {
      try {
        let bytes = 0;
        for (const f of readdirSync(roomsDir)) { try { bytes += statSync(join(roomsDir, f)).size; } catch { /* 文件刚被删 */ } }
        roomLog.info({ mb: Math.round(bytes / 1048576), rooms: roomStore.ids().length }, "rooms/ 总大小");
        if (bytes > 1_000_000_000) {
          roomLog.warn({ gb: (bytes / 1e9).toFixed(2) }, "rooms/ 超过 1G");
          if (cfg.defaultChat.trim()) notifyChat(cfg.defaultChat, SYSTEM_HEAD + "room 账本目录已超过 1G (" + (bytes / 1e9).toFixed(2) + "G) — 保留策略见 docs/archive/room/cutover.md「磁盘与保留期」");
        }
      } catch { /* 目录还没有 = 0 字节 */ }
    };
    roomsGuard();
    // 老日志清理 (P2-1): 轮转出来的 daemon.log.N 超过 7 天就删 —— 旧版没有轮转, 留过 600MB 的 .2,
    // 而且这些文件从不再被写。只动带数字后缀的轮转文件, 不碰正在写的 daemon.log。
    const pruneRotatedLogs = (): void => {
      const file = expandHome(cfg.daemon.logFile);
      const dir = dirname(file), prefix = basename(file) + ".";
      const cutoff = Date.now() - 7 * 24 * 3600_000;
      try {
        for (const name of readdirSync(dir)) {
          if (!name.startsWith(prefix) || !/^[0-9]+$/.test(name.slice(prefix.length))) continue;
          const p = join(dir, name);
          try { if (statSync(p).mtimeMs < cutoff) { unlinkSync(p); log.info({ file: p }, "daemon: 清掉超 7 天的轮转日志"); } } catch { /* 下一个 */ }
        }
      } catch { /* 目录不在 = 无事 */ }
    };
    pruneRotatedLogs();
    const roomsGuardTimer = setInterval(bg.wrap("rooms-guard", roomsGuard), 24 * 3600_000);
    roomsGuardTimer.unref?.();
    // ── B: 接入 (人话 / trigger / 轮界 / 卡片) ────────────────────────────
    /** 绑定 room 不存在时开出来 (契约 §4): 本聊天的领主作 founder; 解析不出领主
     *  (引导未落 / 人点名的第一条) 由被路由到的那个顶上。返回 room id。 */
    const ensureBoundRoom = (room: string, routed: string): string => {
      if (roomState(room)) return room;
      const at = Date.now();
      const kind = isTopicRoomId(room) ? "topic-post" : room.startsWith("user:") ? "wecom-dm" : room.startsWith("chat:wx") ? "wx" : "wecom-group";
      const ops: RoomOp[] = [{ op: "open", at, room, kind, by: DAEMON }];
      let founder: string | undefined;
      try {
        const st = resolveSteward(cfg, wizardStore(), room, (t) => ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(t)));
        if (!st.fresh) founder = wizards.get(st.target)?.uid;
      } catch { /* 引导没完成的聊天: routed 顶上 */ }
      founder ??= wizards.get(routed)?.uid;
      if (founder) ops.push({ op: "join", at, room, who: { kind: "wizard", id: founder }, ord: 1, via: "founder", by: DAEMON });
      hub.write(room, ops);
      return room;
    };
    // ── 频道 / 帖子 room 与 monitor (§2.2 / §2.3) ───────────────────────
    /** 一个 room 一个 perceptron (原 monitor, 2026-11-24 人定): 门控 = 存在 wizard 成员 (含单领主,
     *  人二次拍板 9e7dbc47.9)。**不预起 pane** —— 只建身份 + 入座, 首次唤醒由
     *  泵冷启动 (档位走 steward-model 的 monitor 规则, 不落 CLI 默认), 闲时 pane 可被资源回收。 */
    /** 一个 room 自己的领主分身 (人 2026-11-23: 不同的 room 要用不同的分身): 频道绑的那个身份在
     *  **这个 room** 的化身 —— 没有就领号新开 (领主) / 另落一条同身份记录。绝不把别的 room 的分身
     *  拉过来当这个 room 的 host。名册 / 绑定缺席 = undefined。会话不在这里起: 第一条人话被唤醒时
     *  泵会把它冷启动 (一个帖子一个常驻 pane 会顶到上限)。 */
    const roomStewardOf = (room: string, channelRoom: string): Who | undefined => {
      const identity = stewardIdentityOf(cfg, wizardStore(), channelRoom) ?? "";
      if (!identity) return undefined;
      const target = localManifestation(wizardStore(), room, identity);
      const rec = target ? wizards.get(target) : undefined;
      return rec?.uid ? { kind: "wizard", id: rec.uid } : undefined;
    };
    const ensurePerceptron = (room: string): void => {
      if (!cfg.wrc.channel.monitor.enabled) return;
      const st0 = roomState(room);
      if (!st0) return;
      if (hasMonitor(st0)) return;
      // 门控 (2026-11-24 人二次拍板 9e7dbc47.9): 只要存在 wizard 成员 (含单领主 room / 频道) 就感知 ——
      // 独狼领主也要感知「没点名给它的消息是否需要它回应」, 不再按成员数、不回落 host 兜底。
      // 例外: 单聊 (人私聊 = 直接说给全局领主) / .me 独立对话 / 引导中的群与频道 (人话要落引导化身,
      // perceptron 会把它抢走)。
      // web 1:1 同理: 人直接对这个 wizard 说, 没有「该由谁回应」要判。
      if (room.startsWith("user:") || room.startsWith("me:") || isWebRoom(room)) return;
      if (needsOnboarding(cfg, wizardStore(), room)) return;
      const channelKey = channelKeyOf(cfg, room);
      if (channelKey && !channelMonitorWanted(cfg, wizardStore(), channelKey)) return;
      if (!perceptronCandidates(st0).length) return;
      // 粒度 (docs/design/channel-topic-rooms.md §4 / §9-① A): 频道帖子 room 共用**一个频道一个** perceptron
      // (`chat:<topic_id>#monitor`, 入座该频道每个 topic room) —— 身份数与冷启动数不随帖子线性涨; 其余 room 仍各一个。
      // room_activate 按 re 的消息 id 定 room, 共用一个身份不串账。
      const target = keyOf(channelKey || baseOfKey(room), "monitor");
      const rec = wizards.get(target);
      wizards.upsert(target, {
        kind: "monitor",
        ...(rec ? {} : { bornAt: Date.now(), identity: target }),
        description: channelKey ? "频道的 perceptron: 坐在该频道每个帖子 room 里, 读账本, 结合成员职责判断各 room 最后一条人话该由谁回应 (room_activate)" : "本 room 的 perceptron: 读账本, 结合成员职责判断最后一条人话该由谁回应 (room_activate)",
        parent: undefined,
        lead: undefined,
        leadOf: undefined,
      });
      const uid = wizards.get(target)?.uid;
      if (!uid) return;
      const st = roomState(room);
      if (st && !st.members.has(whoKey({ kind: "wizard", id: uid })))
        hub.write(room, [{ op: "join", at: Date.now(), room, who: { kind: "wizard", id: uid }, ord: st.nextOrd, via: "invite", by: DAEMON, role: "monitor" }]);
      roomLog.info({ target, room }, "perceptron: 建 room perceptron (懒建, 首次唤醒冷启动)");
    };
    /** topic room 不存在就开一个 (docs/design/channel-topic-rooms.md §3.1): 频道已绑 host 身份就让它在
     *  **本 room** 的分身作 founder (只落记录, 不起 pane —— 首次唤醒由泵冷启动); 没绑 (引导期) 只开 room,
     *  人话交引导, 落定时补 host。已存在的 room 里没有 host 而频道已绑 → 顺手补座 (自愈), 幂等。 */
    const ensureTopicRoom = (room: string): void => {
      const key = channelKeyOf(cfg, room);
      const wanted = !!key && channelMonitorWanted(cfg, wizardStore(), key);
      const s = roomState(room);
      if (!s) {
        const founder = wanted ? roomStewardOf(room, key) : undefined;
        hub.write(room, topicRoomBirthOps(room, founder, Date.now()));
        roomLog.info({ room, channel: key, founder: founder?.id ?? "" }, "channel: topic room 诞生");
        return;
      }
      if (wanted && !roomHost(s)) seatChannelRoom(room, key);
    };
    /** 事件 → 落哪个 topic room (§3.1): 索引 / 账本现取, 纯函数在 channel-posts.ts。 */
    channelRoomFor = (topicId, postId, opk) => topicRoomOf({
      cfg, topic: topicId, post: postId, ...(opk ? { opk } : {}),
      roomOfSource: (src) => roomStore.roomOfSource(src), roomExists: (r) => !!roomState(r),
      roomKind: (r) => { const s = roomState(r); return s ? roomKindOf(s) : undefined; },
    });
    // 适配器的遗留钩子 (企微 opk 帖子配对 → topicRoomOf) 问账本要的三个事实: 与上面 channelRoomFor 同一口径。
    topicFactsReady = {
      roomOfSource: (src) => roomStore.roomOfSource(src),
      roomExists: (r) => !!roomState(r),
      roomKind: (r) => { const s = roomState(r); return s ? roomKindOf(s) : undefined; },
    };
    /** 配对落定 → 收掉配对超时误生的引导幽灵房 (chat:<opk…> kind=wecom-group)。不做存量扫描。 */
    channelPairedHook = (opk) => {
      try {
        healGhostRoom(opk, {
          roomOf: roomState, roomOfSource: (src) => roomStore.roomOfSource(src), roomKindOf,
          guideOf: (base) => guideOf(wizards, base),
          guideUidOf: (target) => wizards.get(target)?.uid,
          write: (room, ops) => { hub.write(room, ops); },
          append: (room, d, extra, o) => hub.append(room, d, extra, o),
          markGhostPair: (base) => { markChannelPostGhost(cfg, base); },
          finishOnboarding: (base) => { onboarding.finish(base); },
          reapGuide: (target) => { void m.killPane(target).catch(() => undefined).then(() => { wizardStore()?.drop(target); }); },
          now: () => Date.now(),
          log: (info, msg) => roomLog.info(info, msg),
        });
      } catch (e) { roomLog.warn({ base: opk, err: errText(e) }, "channel: 误生引导房自愈失败 (忽略)"); }
    };
    /** 频道引导期: 引导化身入座人说话的 topic room 并接住这条人话 (人话落那个 room, 一个频道一条引导可同时
     *  住多个 topic room)。与群引导的 guideTakeover 同形, 只是没有企微占位气泡 (topic room 的出站是评论)。 */
    const takeChannelGuide = (turn: ChannelGuideTurn): { ok: boolean; reason?: string } => {
      const rec = wizards.get(turn.guide);
      if (!rec?.uid) return { ok: false, reason: "引导会话不在名册上" };
      const at = Date.now();
      const s = roomState(turn.room);
      // 旧版本给未绑定频道建过 perceptron: 先请它退场, 否则人话只听它的, 引导接不到 (口径①)。
      const evict = s ? channelMonitorLeaveOps(s, at) : [];
      if (evict.length) { hub.write(turn.room, evict); roomLog.info({ room: turn.room }, "onboarding: 频道引导期请走 monitor"); }
      const join = channelGuideJoinOps(roomState(turn.room), turn.room, { kind: "wizard", id: rec.uid }, at);
      if (join.length) hub.write(turn.room, join);
      const v = hub.append(turn.room, turn.human);
      return v.ok ? { ok: true } : { ok: false, reason: v.reason };
    };
    const channelGuideSpawning = new Set<string>();
    /** 未绑定频道的人话: 起 (或续) 引导化身, 人话落它说话的 topic room 交给它。会话冷启动在后台做 ——
     *  人话先落账 (起 pane 慢不能丢话); 出生窗口里贴不进去 (还没绑定), 泵会退成可重试,
     *  起来后这里踢一脚泵立刻投, 不会写成「没有会话 (已被结束)」。 */
    const channelGuideTurn = (turn: ChannelGuideTurn): void => {
      const store = wizardStore();
      if (!store) return;
      if (!store.get(turn.guide)) {
        store.upsert(turn.guide, { identity: turn.guide, kind: "worker", description: GUIDE_DESC, workspace: expandHome(cfg.wrc.cwd) });
        roomLog.info({ room: turn.room, guide: turn.guide }, "onboarding: 频道引导化身落记录");
      }
      if (!m.hasMirrorTarget(turn.guide) && !channelGuideSpawning.has(turn.guide)) {
        channelGuideSpawning.add(turn.guide);
        const name = settleName(store, chatNameOf(cfg, turn.guide), turn.guide) || turn.guide;
        void m.newSession(turn.guide, name, { silent: true, cwd: expandHome(cfg.wrc.cwd) })
          .then((r) => {
            if (!r.ok) { roomLog.warn({ guide: turn.guide, reason: r.reason }, "onboarding: 频道引导会话起不来 (人话照样落账, 泵会再试)"); return; }
            const candidates = guideCandidatesOf(store?.classes?.all() ?? []);
            m.armCharter(turn.guide, turn.first ? renderGuideOpening(candidates) : renderGuideRetry("", candidates));
            hub.kick(); // 人话在这之前已落账: pane 一绑上就投, 不等 30s 重踢
          })
          .catch((err: unknown) => roomLog.warn({ guide: turn.guide, err: errText(err) }, "onboarding: 频道引导会话起不来"))
          .finally(() => channelGuideSpawning.delete(turn.guide));
      }
      const r = takeChannelGuide(turn);
      if (!r.ok) roomLog.warn({ room: turn.room, guide: turn.guide, reason: r.reason }, "onboarding: 频道引导没接住这条人话");
    };
    /** 频道已绑定而引导化身还挂着 (人手改 config / 上个进程死在半路): 收尸 —— 与群 guideGate 开头同款。 */
    const reapStaleChannelGuide = (channelKey: string): void => {
      const guide = guideOf(wizards, channelKey);
      if (!guide) return;
      roomLog.info({ room: channelKey, guide }, "onboarding: 频道已绑定, 收掉遗留的引导化身");
      void m.killPane(guide).catch(() => undefined).then(() => { wizardStore()?.drop(guide); });
    };
    /** 人话落 room: 事件已经由 channel.ts 的 topicRoomOf 定好落点 (e.room), 这里保证 room 存在再落行。
     *  未绑定频道先过引导 (口径②): 引导接一切人话, 绑定后才轮到 perceptron / host。行不带 post / src
     *  —— room 自己就是那个帖子。 */
    channelIngest = (e) => {
      // 帖 / 评论带的图与文件: 与群聊一个口径 —— 图片以 `@path` 随行 (pane 里 CLI 直接 Read),
      // 文件给一行路径; 账本行同时记 files (rolepage 显示 📎, room_read 可查)。
      const mediaFiles = [
        ...(e.images ?? []).map((p) => ({ path: p, kind: kindOf(p), name: basename(p) })),
        ...(e.files ?? []).map((f) => ({ path: f.path, kind: kindOf(f.path), name: f.name })),
      ];
      const text = e.text
        + (e.images?.length ? "\n" + e.images.map((p) => "@" + p).join(" ") : "")
        + (e.files?.length ? "\n" + e.files.map((f) => "[文件: " + f.path + "]").join("\n") : "");
      // .me 点名 (人 2026-11-24, 与群聊里 .me 被 resolve 分流同一规矩): 没 @ 机器人也直达说话人的
      // me —— 行只落他的私有 me-room, **发生地零行** (host / perceptron 看不见这句)。先于引导 /
      // 绑定: 这句是点给 me 的, 不是频道的新活。me 冷着就顺手起会话 (泵贴不进没绑定的 pane)。
      const me = meChannelSay({
        store: wizardStore(), workspace: meWorkspaceOf(sourcePath), state: roomState,
        write: (room, ops) => { hub.write(room, ops); },
        append: (room, draft) => hub.append(room, draft),
        ensureSession: (target) => {
          const store = wizardStore();
          if (!store || m.hasMirrorTarget(target)) return;
          // 工作区取记录上的 (meWorkspaceOf 落的那条): 不写 cwd 会落 wrc.cwd —— me 不属于业务仓库。
          const cwd = identityWorkspaceOf(store, target) || undefined;
          void m.newSession(target, settleName(store, chatNameOf(cfg, target), target) || target, { silent: true, ...(cwd ? { cwd } : {}) })
            .catch(() => undefined);
        },
      }, { author: e.author, text, files: mediaFiles, src: e.room });
      if (me) {
        if (!me.ok) roomLog.warn({ room: meRoomId(e.author), src: e.room, msgid: e.msgid, reason: me.reason }, "channel: .me 人话落行被拒");
        return;
      }
      const turn = planChannelGuideTurn({ cfg, store: wizardStore(), onboarding, room: e.room }, e);
      if (turn) { channelGuideTurn(turn); return; }
      const key = channelKeyOf(cfg, e.room);
      if (key) { onboarding.finish(key); reapStaleChannelGuide(key); }
      if (isTopicRoomId(e.room)) ensureTopicRoom(e.room);
      if (!roomState(e.room)) {
        roomLog.warn({ room: e.room, msgid: e.msgid }, "channel: room 不存在, 人话没落账本 (自愈: 下一条事件重建)");
        return;
      }
      // 同一句可能已由原生帧路径落过行 (两边 msgid 不同, 只能按发话人+归一化正文 1:1 配对):
      // 命中待配对的原生行就不再落兜底行, 也不登记新待配对项。
      if (e.mention === "bot" && takeNativeRowForFallback({ room: e.room, author: e.author, text: e.text })) {
        roomLog.info({ room: e.room, msgid: e.msgid, author: e.author }, "channel: 原生帧已落过同一句, 兜底行不重复落账");
        return;
      }
      const v = hub.append(e.room, {
        author: { kind: "human", id: e.author }, kind: "say", text, origin: "inbound",
        ...(e.mention ? { mention: e.mention } : {}), ...(e.atOthers?.length ? { atOthers: e.atOthers } : {}), ...(mediaFiles.length ? { files: mediaFiles } : {}),
        ...(e.msgid ? { ext: e.msgid } : {}),
      });
      if (!v.ok) roomLog.warn({ room: e.room, msgid: e.msgid, reason: v.reason }, "channel: 人话落行被拒");
      else {
        if (e.mention === "bot") noteChannelFallbackRow({ room: e.room, author: e.author, text: e.text });
      }
    };
    /** §4.1 入站源解析 (inbound 的 resolve / send 用): base 是入站发生地 (群 / 帖子群)。
     *   - 频道帖子的原生 @ 帧 (base = 帖子自己的 chat:opk…, 配上对了): 落 topicRoomOf 定的 topic room
     *     (room 不在就开), 接待 = 该 room 的 host; 行不带 src / post。频道还在引导期 → undefined,
     *     交 inbound 的频道引导 (guideGate);
     *   - 源已绑进 room R (群源, 或存量的帖子源 bind) → 落 R, 接待 = R 的 host (不是源自己的领主绑定化身);
     *   - 普通群 / 恒等路径 → undefined (现行为, stewardReception)。
     *  host 必须是 wizard 且还在名册上; 解析不出就回落恒等 (主流程不因绑定出错)。 */
    sourceRouteHook = (base, o) => {
      if (!isGroupBase(base)) return undefined;
      const bound = roomStore.roomOfSource(base);
      const ref = postRefOf(cfg, base);
      /** 正在处理的人话 (就是这个 base 发来的) → 经 registry 的统一解析落 room (bind > 适配器遗留钩子 > 源本身);
       *  没有 (guideGate / resolve 拿别的 base 来问) 就按 base 直接算 —— 两条路用同一个 topicRoomOf 与同一批事实。 */
      const landing = (): string | undefined => {
        const line = inboundLine();
        const hit = line && registry.byId(line.transport, line.account)?.roomOf(line.addr) === base
          ? resolveInboundRoom(line, {
              roomOfSource: (src) => roomStore.roomOfSource(src),
              roomOfLine: (l) => registry.roomOfLine(l),
              sourceOf: (l) => registry.byId(l.transport, l.account)?.roomOf(l.addr),
            })
          : undefined;
        return hit && hit !== base ? hit : ref?.post ? channelRoomFor!(ref.channel, ref.post, base) : undefined;
      };
      const hostTarget = (room: string): string | undefined => {
        const st = roomState(room);
        const host = st ? roomHost(st) : undefined;
        return host?.kind === "wizard" ? roomWizardOf(host.id)?.target : undefined;
      };
      if (bound) {
        const target = hostTarget(bound);
        if (!target) return undefined;
        return { room: bound, target, ...(bound !== base ? { src: base } : {}), ...(ref?.post ? { post: ref.post } : {}) };
      }
      // 普通群的裸消息 (人没点名): room 已有 live host 而 stewardRoute 的接待人不在 room 里 (退群了 / 没入过)
      // → 接待 = host, 不为一条裸话把已退群的接待人再拉回来。接待人在 room 里 (哪怕不是 host) 仍走原路 (undefined);
      // 点名 `.name` 不带 bare, 也不吃这条 —— 点名仍自动入群。
      if (!ref?.post) {
        if (!o?.bare) return undefined;
        const st = roomState(base);
        const host = liveHostOf(st, (uid) => { const r = wizards.byUid(uid); return r ? { target: r.target, guide: isGuideManifestation(r) } : undefined; });
        if (!st || !host) return undefined;
        const steward = resolveSteward(cfg, wizardStore(), base, (t) => ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(t))).target;
        const sUid = wizards.get(steward)?.uid;
        if (sUid && st.members.has(whoKey({ kind: "wizard", id: sUid }))) return undefined;
        return { room: base, target: host.target };
      }
      const key = channelBaseOf(ref.channel);
      if (!channelMonitorWanted(cfg, wizardStore(), key)) return undefined; // 引导期: 人话归引导
      const room = landing();
      if (!room) return undefined;
      if (isTopicRoomId(room)) ensureTopicRoom(room);
      const target = hostTarget(room);
      return target ? { room, target } : undefined;
    };
    /** 定时任务 / plan 提醒的一枪 (cutmap G-1/G-2): kind:"trigger" 行 —— 不镜像, 只唤醒 owner。 */
    const fireTaskTrigger = (target: string, text: string, ext: string): boolean => {
      const rec = wizards.get(target);
      if (!rec?.uid) { roomLog.warn({ target, ext }, "trigger: 目标不在名册上, 这一枪没放"); return false; }
      const who: Who = { kind: "wizard", id: rec.uid };
      // 节点上 base room 可能恰是副本 (只读): 退到它在座的其它本地 room, 都没有就记一笔 (不让 ReplicaReadonly 把提醒吞掉)。
      const room = triggerRoomOf(ensureBoundRoom(baseOfKey(target), target), replicaTable.is, () => localRoomIds().filter((r) => !!roomState(r)?.members.has(whoKey(who))));
      if (!room) { roomLog.warn({ target, ext }, "trigger: 它的 room 都是远端入座的副本 (只读), 这一枪没放"); return false; }
      const s = roomState(room);
      if (s && !s.members.has(whoKey(who))) hub.write(room, [{ op: "join", at: Date.now(), room, who, ord: s.nextOrd, via: "inbound", by: DAEMON }]);
      const v = hub.append(room, { author: DAEMON, kind: "trigger", text, to: [who], origin: "daemon", ext });
      if (!v.ok) roomLog.warn({ room, ext, reason: v.reason }, "trigger: 落行被拒");
      return v.ok;
    };
    // 节点: 上行 write 最终没写进中枢 (202 queued 之后中枢拒收 / 队头放弃 / 换中枢 / detach), 而调用方早已不在等 ——
    // 在作者自己的 room 落一条 trigger 叫醒它 (带原因与原文摘要; 不写副本)。
    watchUplinkFailures(nodeUplink, {
      awaited: uplinkAwaited, notice: uplinkFailureNotice, log: roomLog,
      fire: (uid, text) => {
        const target = wizards.byUid(uid)?.target;
        if (target && fireTaskTrigger(target, SYSTEM_HEAD + text, "node-uplink")) return;
        uplinkNotice.dropped += 1;
        roomLog.warn({ uid, target, dropped: uplinkNotice.dropped }, "nodes: 上行失败提醒没落下 (作者不在名册 / 没有可写的本地 room)");
      },
    });
    // plan → duty 统一: 旧 plans.jsonl 里没结束的 plan 通知 owner 后改名 .retired (一次性, 幂等)。
    void m.restored.then(() => retirePlanJournal(cfg.wrc.mirror.plansFile, fireTaskTrigger, roomLog));
    // perceptron 判决兜底 (shared/monitor-fallback.ts 判定, daemon/monitor-fallback.ts 接线): 工具面缺 room_activate / 超时 → 换新, 再无判决 → 转 host。
    const monitorFallback = createMonitorFallback({
      log: roomLog,
      cfg: () => ({ ...MONITOR_FALLBACK_DEFAULTS, ...(cfg.rooms?.monitorFallback ?? {}) }),
      rooms: () => localRoomIds().map(roomState).filter((x): x is RoomState => !!x),
      targetOf: (uid) => roomWizardOf(uid)?.target,
      paneOf: (target) => watchedPaneOf(m.hasAttach(target), m.sessionInfo(target)?.tmuxPane),
      served: (pane) => servedListOf(pane),
      isBusy: (target) => m.isBusy(target),
      recycle: (target) => m.sleepPane(target),
      nudge: (room, monitor, text, re) => hub.append(room, {
        author: DAEMON, kind: "trigger", origin: "daemon", sys: SYS_MONITOR_RECHECK, to: [monitor], text, ...(re ? { re: [re] } : {}),
      }, { budget: Number.MAX_SAFE_INTEGER }).ok,
      handToHost: (room, row, why) => {
        const host = hostOfRoom(room);
        if (!host) { roomLog.warn({ room, msg: row.id }, "monitor-fallback: 本 room 没有 host, 这拍转不了"); return false; }
        hub.write(room, [{ op: "perceive", at: Date.now(), room, duty: row.id, to: [host], asker: row.author, by: DAEMON, why }]);
        return true;
      },
      kick: () => void hub.kick(),
    });
    monitorPreflight = monitorFallback.preflight;
    // perceptron 一次性判决 (monitor 无头化): 输入 = monitor 笔记 / 群记忆 + 候选职责 + 最近 N 条 + 待判人话。
    // 全局并发闸: 本机内存小, 多 room 同时有人话不能同时起一堆 claude -p (maxConcurrent 现读, 热生效)。
    const perceiveLimiter = createLimiter(() => cfg.wrc.channel.monitor.maxConcurrent);
    const perceiveSpec = (): { model?: string; effort?: string } => {
      const pick = pickTier(cfg, cfg.wrc.channel.monitor.tier, {}, resolveCliBackend(cfg.wrc).name);
      return pick.ok ? { ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) } : {};
    };
    monitorPerceive = createOneShotPerceiver({
      log: roomLog,
      slot: perceiveLimiter.run,
      settingsHint: () => (isolationActive(resolveCliBackend(cfg.wrc).name, cfg.wrc.channel.monitor.isolateSettings) ? SETTINGS_HINT : ""),
      stateOf: roomState,
      factsOf: (s, row) => {
        const mc = cfg.wrc.channel.monitor;
        const stateDir = expandHome(cfg.daemon.stateDir);
        const key = channelKeyOf(cfg, s.id) || baseOfKey(s.id);
        const note = [readMemory(monitorNotePath(stateDir, key)), readMemory(memoryPath(stateDir, "chat", key))]
          .filter(Boolean).map((t) => truncate(t, 3000)).join("\n\n");
        const host = roomHost(s);
        const line = (r: MsgRow) => ({ id: r.id, author: roomNameOf(r.author), text: rowText(r) });
        return {
          room: s.id, label: roomLabel(s.id), notice: s.notice ?? "", note,
          candidates: perceptronCandidates(s).map((w) => ({
            name: roomNameOf(w), description: wizards.byUid(w.id)?.description ?? "", host: !!host && sameWho(host, w),
          })),
          recent: s.msgs.filter((r) => r.id !== row.id && r.author.kind !== "daemon" && r.kind !== "system" && r.kind !== "trigger").slice(-mc.recent).map(line),
          target: line(row),
        };
      },
      generate: async (prompt) => {
        const backend = resolveCliBackend(cfg.wrc);
        if (!backend.oneShotArgs) throw new Error("后端 " + backend.name + " 没有一次性 (-p) 模式");
        const spec = perceiveSpec();
        // claude 家族不挂 MCP (用户自己的 MCP 冷启动拖慢判决; 判决本来就不给工具)。
        // isolateSettings: 只有 claude 实测过 --setting-sources (2.1.347); 其余后端的旗标 / 鉴权落点未验, 不加。
        const args = [...backend.oneShotArgs(prompt, spec), ...(isClaudeFamily(backend.name) ? ["--strict-mcp-config"] : []),
          ...(isolationActive(backend.name, cfg.wrc.channel.monitor.isolateSettings) ? ["--setting-sources", "project"] : [])];
        return runOneShot(backend.bin, args, join(expandHome(cfg.daemon.stateDir), "perceive-cwd"), cfg.wrc.channel.monitor.timeoutSec * 1000);
      },
      activate: (room, re, refs, why) => {
        const s = roomState(room);
        const me = s ? monitorsOf(s)[0] : undefined;
        if (!s || !me) return { ok: false, reason: "本 room 没有 perceptron" };
        const v = applyVerdict(room, s, me, [re], refs, why);
        return v.ok ? { ok: true } : { ok: false, reason: v.reason };
      },
      handToHost: (room, row, why) => {
        const host = hostOfRoom(room);
        if (!host) return false;
        hub.write(room, [{ op: "perceive", at: Date.now(), room, duty: row.id, to: [host], asker: row.author, by: DAEMON, why }]);
        hub.kick();
        return true;
      },
      // 留档给 rolepage 的 monitor 判断详情 (一次性判决没有 pane turn 可读)。
      record: (r) => {
        const s = roomState(r.room);
        const mon = s ? monitorsOf(s)[0] : undefined;
        const spec = perceiveSpec();
        recordPerceive({ ...r, target: (mon ? roomWizardOf(mon.id)?.target : undefined) ?? "", ...(spec.model ? { model: spec.model + (spec.effort ? "/" + spec.effort : "") } : {}) });
      },
    });
    monitorFallbackScan = monitorFallback.scan;
    // mirror 轮终 (事件驱动主路): 更新看门狗的活动时钟 + hub.onIdle (F-1 提醒/升级)。
    const roomWatchdog = createRoomWatchdog({
      log: roomLog, now: () => Date.now(),
      listPanes: async () => {
        const r = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
        // 解析只用 parsePaneIds (修复单 §1): 之前这里 split 的是字面反斜杠+n, 多 pane 全员误判。
        return r.ok ? { ok: true, panes: parsePaneIds(r.stdout) } : { ok: false, error: r.stderr.slice(0, 200) || "tmux list-panes 失败 (code " + r.code + ")" };
      },
      wizardOf: (uid) => {
        const w = roomWizardOf(uid);
        // 只在有活 attach 时交出 pane id: reap / sleep 后 store 里的旧 id 不是「意外消失」, 是睡着 (冷)。
        return w ? { target: w.target, name: w.name, paneId: watchedPaneOf(m.hasAttach(w.target), m.sessionInfo(w.target)?.tmuxPane) } : undefined;
      },
      isBusy: (target) => m.isBusy(target),
      rooms: localRoomIds,
      stateOf: roomState,
      // pane 不在了、会话绑定还在 → 落一条 trigger 行把它叫起来 (2026-11-24): 泵投递时
      // injectText 探活 gone 会 --resume 重生 pane 再贴。不开预算、不判分身结束。
      revive: (room, uid, duties, text) => hub.append(room, {
        author: DAEMON, kind: "trigger", origin: "daemon", sys: "pane-revive",
        to: [{ kind: "wizard", id: uid }], re: [...duties], text,
      }, { budget: Number.MAX_SAFE_INTEGER }).ok,
      onIdle: (uid) => hub.onIdle(uid),
      kick: () => void hub.kick(),
      staleMs: () => (cfg.rooms?.watchdog?.staleMin ?? 5) * 60_000,
      intervalMs: () => (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000,
      // 长回合中途升级 (P1-1): 连续忙且还欠着 duty → 先排一条 trigger 提醒 (泵投递),
      // 再做 P0-1 的安全判定后 Esc —— 工具在飞 / 审批卡挂着时只排队不打断。
      longTurnMs: () => (cfg.rooms?.longTurn ?? 60) * 60_000,
      longTurnNudge: async (uid, rooms) => {
        const w = roomWizardOf(uid);
        if (!w) return;
        const mins = cfg.rooms?.longTurn ?? 60;
        let wrote = 0;
        for (const room of rooms) {
          const s = roomState(room);
          if (!s) continue;
          const mine = openDuties(s).filter((d) => holderOf(s, d)?.id === uid && d.kind !== "join-req").map((d) => d.msg);
          if (!mine.length) continue;
          const v = hub.append(room, {
            author: DAEMON, kind: "trigger", origin: "daemon", sys: "long-turn",
            to: [{ kind: "wizard", id: uid }], re: mine.slice(0, 5),
            text: SYSTEM_HEAD + "这一轮已经连续跑了 " + mins + " 分钟, 还握着 " + mine.length + " 条 duty: 回一条 progress (chat_reply status:\"progress\") 让提问方知道进展, 不用停手。",
          }, { budget: Number.MAX_SAFE_INTEGER });
          if (v.ok) wrote++;
        }
        const sid = m.sessionInfo(w.target)?.sessionId;
        if (m.inFlight(w.target) || (!!sid && listPending().some((p) => p.meta.sessionId === sid))) return; // 真在干活: 不打断
        const r = await m.interruptPane(w.target);
        roomLog.info({ target: w.target, uid, rooms: [...rooms], wrote, esc: r.ok }, "room: 长回合中途提醒");
      },
    });
    roomTurnEnd = (target: string): void => {
      roomWatchdog.touch(target);
      const uid = wizards.get(target)?.uid;
      if (uid) void hub.onIdle(uid);
      if (needsNew.size) void newOne(target); // §7: pane 忙没 /new 成的目标, 轮终 (闲下来了) 补做
    };
    roomActivityTouch = (target: string): void => roomWatchdog.touch(target);
    // /status 增量 (§4): openDuties 是 daemon 内存里全部 room 的未结 duty 总数; watchdog 暴露
    // failStreak / lastScanAt。O2 拿 openDuties 对 observe.mjs duties 的盘上重放, 差值应为 0。
    roomStatusRef.get = () => ({
      openDuties: roomStore.ids().reduce((n, id) => {
        const s = roomState(id);
        return n + (s ? openDuties(s).length : 0);
      }, 0),
      watchdog: roomWatchdog.status(),
    });
    // /status 的 store 规模 + 进程资源 + 后台任务耗时, 与每 5 分钟一行的趋势 (<stateDir>/metrics.jsonl) 同一份读数。
    // 账本 / 文件大小只在 10s 缓存里重算; tmux pane 数由后台任务每分钟异步取一次 —— /status 里绝不同步 spawn tmux。
    const stateDirAbs = expandHome(cfg.daemon.stateDir);
    const paneCensus = createPaneCensus(() => runTmux(["list-panes", "-a", "-F", "#{pane_current_command}"]));
    const sizesNow = memo(10_000, () => storeSizes({
      roomsDir,
      archived: () => roomStore.archived().values(),
      wizards: () => new Set(wizards.all().map((w) => w.identity || w.target)).size,
      files: {
        "details.jsonl": join(stateDirAbs, "details.jsonl"),
        "mirror-attachments.json": expandHome(cfg.wrc.mirror.attachmentsFile),
        "wizards.json": expandHome(cfg.wrc.mirror.wizardsFile),
        "daemon.log": expandHome(cfg.daemon.logFile),
      },
    }));
    statusExtraRef.get = () => ({
      transports: endpointsNow(),
      process: { rssMb: rssMb(), fd: fdCount() ?? null, pid: process.pid },
      store: sizesNow(),
      panes: paneCensus.get() ?? null,
      backgroundTasks: bg.recent(300_000).slice(0, 10),
      ...nodeStatus(),
    });
    const paneCensusTimer = setInterval(() => void bg.track("pane-census", () => paneCensus.refresh()), 60_000);
    paneCensusTimer.unref?.();
    startMetricsSampler({
      file: join(stateDirAbs, "metrics.jsonl"),
      loopLag, sizes: sizesNow, census: paneCensus, latency: toolLatency, bg,
      warn: (f, msg) => log.warn(f, msg),
    });
    // pump 的注入也算「最后一次事件」: 正在投递的 wizard 不进 stale 名单 (paste 端口的 touch 见 hub ports)。
    // 占位卡到期 / reload 残留的清扫搭这一拍 (不另开定时器); 首拍在 boot 后一个周期, 那时飞书传输已连上, 撤回才送得出去
    const watchdogTimer = setInterval(() => { void bg.track("room-watchdog", () => roomWatchdog.scan()); void bg.track("bubble-sweep", () => bubbles.sweep()); }, (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    watchdogTimer.unref?.();
    // ── 冷 room 归档 (契约 §1a): 搭看门狗节拍, 每 scanMin 分钟至多一轮, 每轮 ≤ perScan 个, 逐个 await ──
    // 判定 (同步、只读内存 + stat) 很便宜; 读 / 压 / 写 gz 都是异步的, 一个 room 一个 room 来, 不堵事件循环。
    const archiveLog = log.child({ mod: "room-archive" });
    let archiveRunning = false;
    let archiveLastAt = Date.now(); // boot 后先等满一个 scanMin: 刚起来的 daemon 不急着动盘
    const archiveIdleMs = (days?: number): number => Math.max(0, (days ?? cfg.rooms?.archive?.idleDays ?? 30)) * 86_400_000;
    const archiveRun = async (o: { dryRun?: boolean; limit?: number; idleDays?: number; ids?: string[] } = {}) => {
      const idleMs = archiveIdleMs(o.idleDays);
      if (idleMs <= 0) return { ok: true as const, off: true, candidates: 0, bytes: 0, archived: [] as string[], skipped: [] as Array<{ id: string; reason: string }>, list: [] as Array<{ id: string; size: number; lastWriteAt: string }> };
      const all = roomStore.archiveCandidates({ idleMs });
      const cands = o.ids?.length ? all.filter((c) => o.ids!.includes(c.id)) : all;
      const list = cands.map((c) => ({ id: c.id, size: c.size, lastWriteAt: new Date(c.lastWriteAt).toISOString() }));
      const bytes = cands.reduce((n, c) => n + c.size, 0);
      const archived: string[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      if (!o.dryRun) {
        if (archiveRunning) return { ok: false as const, reason: "上一轮归档还没跑完" };
        archiveRunning = true;
        try {
          for (const c of cands.slice(0, Math.max(1, o.limit ?? cfg.rooms?.archive?.perScan ?? 20))) {
            const r = await roomStore.archive(c.id, { idleMs });
            if (r.ok) archived.push(c.id); else skipped.push({ id: c.id, reason: r.reason + (r.detail ? ": " + r.detail : "") });
          }
        } finally { archiveRunning = false; }
        if (archived.length || skipped.length) archiveLog.info({ archived: archived.length, skipped, total: roomStore.archived().size }, "room-archive: 本轮归档");
      }
      return { ok: true as const, off: false, candidates: cands.length, bytes, archived, skipped, list };
    };
    const archiveTimer = setInterval(() => {
      if (archiveRunning || Date.now() - archiveLastAt < (cfg.rooms?.archive?.scanMin ?? 10) * 60_000) return;
      archiveLastAt = Date.now();
      void bg.track("room-archive", archiveRun).catch((e) => archiveLog.warn({ err: errText(e) }, "room-archive: 扫描失败 (下轮再试)"));
    }, (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    archiveTimer.unref?.();
    // 管理入口 (要 daemon 口令; CLI: corps rooms archive|restore|list)。archive 缺省 dryRun —— 只列不动。
    http.register("GET /rooms/archive", guarded(async (_req, res) => {
      const rows = [...roomStore.archived().values()].sort((a, b) => b.archivedAt - a.archivedAt);
      json(res, 200, {
        ok: true, count: rows.length, size: rows.reduce((n, e) => n + e.size, 0), gzSize: rows.reduce((n, e) => n + e.gzSize, 0),
        rooms: rows.map((e) => ({ id: e.id, title: e.title ?? "", members: e.members.map((m) => roomNameOf(m.who)), lines: e.lines, size: e.size, gzSize: e.gzSize,
          lastWriteAt: new Date(e.lastWriteAt).toISOString(), archivedAt: new Date(e.archivedAt).toISOString() })),
      });
    }));
    http.register("POST /rooms/archive", guarded(async (req, res) => {
      const b = ((await readBody(req)) ?? {}) as { dryRun?: boolean; limit?: unknown; idleDays?: unknown; ids?: unknown };
      const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() && Number.isFinite(Number(x)) ? Number(x) : undefined);
      const ids = idList(b.ids);
      const r = await archiveRun({ dryRun: b.dryRun !== false, limit: num(b.limit), idleDays: num(b.idleDays), ...(ids.length ? { ids } : {}) });
      json(res, r.ok ? 200 : 409, { ...r, dryRun: b.dryRun !== false });
    }));
    http.register("POST /rooms/restore", guarded(async (req, res) => {
      const b = ((await readBody(req)) ?? {}) as { id?: unknown; ids?: unknown };
      const ids = idList(b.ids ?? b.id);
      if (!ids.length) { json(res, 400, { ok: false, reason: "给 id (或 ids)" }); return; }
      const out = ids.map((id) => {
        try { return { id, restored: roomStore.restore(id) }; }
        catch (e) { return { id, restored: false, error: errText(e) }; }
      });
      json(res, 200, { ok: out.every((x) => !("error" in x)), rooms: out });
    }));
    // 陈旧 duty 批量收账 (受支持的写入口; 判定 shared/room-stale.ts): 显式 CLI / HTTP 触发 (定时兜底见下)。
    // dry-run 默认 —— 只列候选; --run 才经 hub.append 落 canceled (silent: 不唤醒处理人)。
    const staleGc = createStaleGc({
      log: roomLog, now: () => Date.now(),
      thresholds: () => ({ minIdleMin: cfg.rooms?.staleGc?.minIdleMin ?? 1440, humanWaitMin: cfg.rooms?.staleGc?.humanWaitMin ?? 1440 }),
      rooms: localRoomIds, stateOf: roomState, append: (room, d, extra, opts) => hub.append(room, d, extra, opts),
      wizardOf: roomWizardOf, nameOf: roomNameOf,
      // 远端成员 (remote-probe): 通链取节点 busy 帧的上报; 断链 / 没报 / 过期 = 未知 → 当忙 (跳过), 断多久都不自动收账。
      isBusy: busyProbe(roomWizardOf, (t) => m.isBusy(t), reportOf),
      quietWizard,
    });
    http.register("POST /rooms/stale-gc", guarded(async (req, res) => {
      const b = ((await readBody(req)) ?? {}) as { dryRun?: unknown; ids?: unknown; maxPerRun?: unknown; includeBusy?: unknown; minIdleMin?: unknown; humanWaitMin?: unknown };
      const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() && Number.isFinite(Number(x)) ? Number(x) : undefined);
      const r = await staleGc.run({
        dryRun: b.dryRun !== false,
        ids: idList(b.ids),
        includeBusy: b.includeBusy === true,
        ...(num(b.maxPerRun) !== undefined ? { maxPerRun: num(b.maxPerRun) } : {}),
        ...(num(b.minIdleMin) !== undefined ? { minIdleMin: num(b.minIdleMin) } : {}),
        ...(num(b.humanWaitMin) !== undefined ? { humanWaitMin: num(b.humanWaitMin) } : {}),
      });
      json(res, r.ok ? 200 : 409, r);
    }));
    // 陈旧 duty 的定时兜底 (rooms.staleGc.autoRunMin > 0 才跑): 与显式入口同一套判据, 跳过正忙的 holder;
    // 搭看门狗节拍, 距上次跑满 autoRunMin 分钟才真跑一轮。
    let staleGcAutoAt = Date.now();
    const staleGcAutoTimer = setInterval(() => {
      const nowMs = Date.now();
      if (!staleGcAutoDue(staleGcAutoAt, nowMs, cfg.rooms?.staleGc?.autoRunMin ?? 0)) return;
      staleGcAutoAt = nowMs;
      void bg.track("room-stale-gc", () => staleGc.run({ dryRun: false }))
        .then((r) => {
          if (!r.ok) roomLog.warn({ reason: r.reason }, "room-stale-gc: 定时兜底本轮未跑");
          else if (r.closed || r.candidates) roomLog.info({ closed: r.closed, candidates: r.candidates }, "room-stale-gc: 定时兜底清理");
        })
        .catch((e) => roomLog.warn({ err: errText(e) }, "room-stale-gc: 定时兜底失败"));
    }, (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    staleGcAutoTimer.unref?.();
    // 起于旧控制面 (TCP) 的 pane: 它们的 MCP 只会得到 410 —— 与看门狗同节拍, 空闲的就地 sleepPane
    // (绑定与身份保留, 下一条注入 --resume 用新启动行重起); 忙的等下一拍。argv 里没有旧痕迹的不碰。
    const boundPanes = () => m.chatRoster("").flatMap((c) => c.targets).filter((t) => !isInternalKey(t))
      .flatMap((target) => { const pane = m.sessionInfo(target)?.tmuxPane; return pane ? [{ target, pane }] : []; });
    const legacyReaper = createLegacyPaneReaper({
      log: log.child({ mod: "legacy-panes" }),
      listPanes: async () => {
        const r = await runTmux(["list-panes", "-a", "-F", "#{pane_id} #{pane_pid}"]);
        return r.ok ? { ok: true, panes: parsePanePids(r.stdout) } : { ok: false, error: r.stderr.slice(0, 200) };
      },
      procs: async () => new Map([...(await procSnapshot())].map(([pid, e]) => [pid, { ppid: e.ppid, cmd: e.cmd }] as const)),
      bindings: boundPanes,
      isBusy: (target) => m.isBusy(target),
      sleepPane: (target) => m.sleepPane(target),
    });
    const legacyTimer = setInterval(() => void bg.track("legacy-panes", () => legacyReaper.scan()).catch((e) => log.warn({ err: (e as Error).message }, "legacy-panes scan failed")), (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    legacyTimer.unref?.();
    // 启动即没连上 corps MCP 的 pane (CLI 在跑、进程树里没有 relay; Claude Code 不会重试, 之后 chat_reply / delegate 全废):
    // 同节拍, 空闲且过了宽限期的就地 sleepPane (绑定与身份保留, 下一条注入 --resume 拉起新 relay); 近期回收过的熔断。仅 Linux。
    const relaylessReaper = createRelaylessPaneReaper({
      log: log.child({ mod: "relayless-panes" }),
      supported: () => process.platform === "linux",
      listPanes: async () => {
        const r = await runTmux(["list-panes", "-a", "-F", "#{pane_id} #{pane_pid}"]);
        return r.ok ? { ok: true, panes: parsePanePids(r.stdout) } : { ok: false, error: r.stderr.slice(0, 200) };
      },
      procs: async () => new Map([...(await procSnapshot())].map(([pid, e]) => [pid, { ppid: e.ppid, cmd: e.cmd }] as const)),
      bindings: boundPanes,
      ageMs: linuxProcAgeMs,
      isBusy: (target) => m.isBusy(target),
      sleepPane: (target) => m.sleepPane(target),
    });
    const relaylessTimer = setInterval(() => void bg.track("relayless-panes", () => relaylessReaper.scan()).catch((e) => log.warn({ err: (e as Error).message }, "relayless-panes scan failed")), (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    relaylessTimer.unref?.();
    // 僵尸 pane: earlyoom 杀掉 claude 后留下的、没有任何绑定认领的裸 bash 壳 —— 同节拍, 判据与「宁漏勿错杀」的理由见
    // daemon/zombie-panes.ts。回收前先追加 <stateDir>/reclaimed-panes.jsonl (可找回索引); 绑定 / 身份 / mirror-bridge 一概不碰。
    const reclaimedFile = join(expandHome(cfg.daemon.stateDir), "reclaimed-panes.jsonl");
    const zombieReaper = createZombiePaneReaper({
      log: log.child({ mod: "zombie-panes" }),
      mainSessions: () => tmuxSessionsOurs(cfg),
      idleMs: () => (cfg.rooms?.zombiePanes?.idleMin ?? 360) * 60_000,
      perScan: () => cfg.rooms?.zombiePanes?.perScan ?? 10,
      listPanes: async () => {
        const r = await runTmux(["list-panes", "-a", "-F", PANE_FORMAT]);
        return r.ok ? { ok: true, panes: parsePaneRows(r.stdout) } : { ok: false, error: r.stderr.slice(0, 200) };
      },
      probe: async (pane) => {
        const r = await runTmux(["display-message", "-p", "-t", pane, PANE_FORMAT]);
        return r.ok ? parsePaneRows(r.stdout)[0] : undefined;
      },
      procs: async () => new Map([...(await procSnapshot())].map(([pid, e]) => [pid, { ppid: e.ppid, cmd: e.cmd }] as const)),
      // 宁多勿少: 持久绑定 (含内部 key) ∪ 活 attach 此刻的 pane。
      bindings: () => {
        const persisted: BindingRef[] = Object.entries(mirrorStore.all()).map(([target, a]) => ({
          target, sessionId: a.sessionId, pane: a.tmuxPane, window: a.tmuxWindow, pid: a.tmuxPid, cliPid: a.cliPid,
        }));
        const live: BindingRef[] = m.chatRoster("").flatMap((c) => c.targets).flatMap((target) => {
          const info = m.sessionInfo(target);
          return info?.tmuxPane ? [{ target, sessionId: info.sessionId, pane: info.tmuxPane }] : [];
        });
        return [...persisted, ...live];
      },
      startedAt: procStartedAtMs,
      record: (r) => appendReclaimed(reclaimedFile, r),
      killPane: async (pane) => {
        const r = await runTmux(["kill-pane", "-t", pane]);
        return r.ok ? { ok: true } : { ok: false, reason: (r.stderr || String(r.code)).slice(0, 200) };
      },
    });
    const zombieTimer = setInterval(() => void bg.track("zombie-panes", () => zombieReaper.scan()).catch((e) => log.warn({ err: (e as Error).message }, "zombie-panes scan failed")), (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    zombieTimer.unref?.();
    // 后台任务跨会话唤醒 (daemon/bg-lost.ts): 重生丢掉的 CLI 后台任务补一行 bg-lost; 活着的后台任务挡死叶子早催。与 overdue 同节拍。
    const bgLost = createBgLostWatch({
      log: roomLog, now: () => Date.now(),
      cfg: () => ({ waitMin: cfg.rooms?.overdue?.bgWaitMin ?? 60, lost: cfg.rooms?.overdue?.bgLost ?? true }),
      rooms: localRoomIds, stateOf: roomState, append: (room, d, extra) => hub.append(room, d, extra),
      memberOf: (target) => { const rec = wizards.get(target); return rec?.uid ? { uid: rec.uid, bornAt: rec.bornAt } : undefined; },
      targetOf: (uid) => { const rec = roomWizardOf(uid); return rec && !rec.remote ? rec.target : undefined; },
      jsonlOf: (target) => m.sessionInfo(target)?.jsonlPath,
      readTail: transcriptTail,
      statOf: (path) => { try { const st = statSync(path); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return undefined; } },
      alive: (target) => m.paneAliveFor(target),
    });
    m.onRespawn((target, oldJsonl, before) => bgLost.respawned(target, oldJsonl, before));
    // duty 逾期两级提醒: 与看门狗同节拍, 阈值每轮现读 (hot)。处理人忙 (跑着这一轮 / 停在审批框上)
    // 就这一轮不催; 下游还有未关 duty 时只催下游 (递归式, 见 shared/room-overdue)。
    const overdue = createOverdueScan({
      log: roomLog, now: () => Date.now(),
      thresholds: () => ({ remindMin: cfg.rooms?.overdue?.remindMin ?? 30, groupMin: cfg.rooms?.overdue?.groupMin ?? 120, backoff: cfg.rooms?.overdue?.backoff, maxReminds: cfg.rooms?.overdue?.maxReminds, humanMaxReminds: cfg.rooms?.overdue?.humanMaxReminds, humanCloseMin: cfg.rooms?.overdue?.humanCloseMin ?? 0, zombieMin: cfg.rooms?.overdue?.zombieMin ?? 1440, resumeMin: cfg.rooms?.overdue?.resumeMin ?? 2, resumeMax: cfg.rooms?.overdue?.resumeMax ?? 2, hungToolMin: cfg.rooms?.overdue?.hungToolMin ?? 60, deadLeafMin: cfg.rooms?.overdue?.deadLeafMin ?? 5 }),
      rooms: localRoomIds, stateOf: roomState, append: (room, d, extra) => hub.append(room, d, extra),
      wizardOf: roomWizardOf, nameOf: roomNameOf, roomLabel,
      externalOf: (w) => {
        const name = extNameOf(w);
        if (!name) return undefined;
        return { name, owner: external.principals().find((x) => x.name === name)?.owner ?? "" };
      },
      // 远端成员 (remote-probe): 忙闲 / 停卡取节点 busy 帧的上报; 断链 / 没报 / 过期 = 当忙、不报停卡。
      isBusy: busyProbe(roomWizardOf, (t) => m.isBusy(t), reportOf),
      isParked: parkedProbe(roomWizardOf, localParked, reportOf),
      // 死叶子判据 (每轮一份快照): 有待投递的唤醒 (hub.pending: 冷 pane 粘贴即复活) 或有仍会放枪的定时任务指向它 = 有东西会让它动。
      bgWaiting: (uid) => bgLost.waiting(uid),
      driven: () => holderDrivenOf(new Set(hub.pending().keys()), scheduledTargetsOf(tasks.list(), tasks.stateOf), (uid) => roomWizardOf(uid)?.target),
      // session log 优先: transcript 最新记录 / 在飞工具调用 = 还在干活 (账本没有新行也照算)。
      // 在飞调用要确认会话真活着 (m.isBusy) —— 死进程留在 transcript 里的悬空调用不算。
      sessionActiveAt: async (uid) => {
        const rec = roomWizardOf(uid);
        if (!rec || rec.remote) return 0; // 远端成员的 transcript 在节点上, 中枢读不到: 退回账本口径
        try {
          if (m.inFlight(rec.target) && await m.isBusy(rec.target)) return Date.now();
          return m.lastRecordAt(rec.target);
        } catch { return 0; }
      },
      // 会话停在 CLI 报错上 (只读 transcript): 可重试的自动续跑, 其余停催; 远端成员的 transcript 读不到 = 没停。
      stallOf: (uid) => {
        const rec = roomWizardOf(uid);
        return rec && !rec.remote ? m.stallOf(rec.target) : undefined;
      },
      // 疑似挂死: 工具调用悬着 (先查, 只读 transcript) ∧ 真在跑 ∧ 不是停在审批卡 / 确认框上 → transcript 最后一条记录的时刻。
      hungSince: async (uid) => {
        const rec = roomWizardOf(uid);
        if (!rec || rec.remote || !m.inFlight(rec.target)) return 0;
        if (!(await m.isBusy(rec.target)) || (await localParked(rec.target))) return 0;
        return m.lastRecordAt(rec.target);
      },
      // 处理人 / 提问者都没有 home 群时, dm / adhoc 的逾期升级回落默认聊天 (否则人永远看不见)。
      defaultChat: () => cfg.defaultChat,
      quietWizard,
    });
    const overdueScan = (): void => {
      bg.track("room-overdue", () => overdue.scan()).catch((e) => roomLog.warn({ err: (e as Error).message }, "overdue: 扫描失败"));
      try { bgLost.scan(); } catch (e) { roomLog.warn({ err: (e as Error).message }, "bg-lost: 扫描失败"); }
    };
    const overdueTimer = setInterval(overdueScan, (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    overdueTimer.unref?.();
    setTimeout(overdueScan, 20_000).unref?.();
    // room 成员自动清退: 名册已无的 uid 任何 room 都退, dm / adhoc 里交差的执行者退 (规则见 room-tidy.ts)。
    // 名册空 (还没载入) 不判; 每拍至多 perScan 个 room, 写不进去只 warn, 下一拍再来。
    const tidyScan = (): void => {
      if (!wizards.all().length) return;
      const now = Date.now();
      const ctx = { now, settleMs: (cfg.rooms?.tidy?.settleMin ?? 360) * 60_000, graceMs: 10 * 60_000, known: (uid: string) => !!wizards.byUid(uid) };
      localRoomIds().flatMap((id) => {
        const s = roomState(id);
        const drops = s ? selectTidy(s, ctx) : [];
        return drops.length && s ? [{ s, drops }] : [];
      }).slice(0, cfg.rooms?.tidy?.perScan ?? 20).forEach(({ s, drops }) => {
        try {
          hub.write(s.id, tidyLeaveOps(s, drops, now));
          roomLog.info({ room: s.id, left: drops.map((d) => d.who.id + " (" + d.why + ")") }, "room-tidy: 已写 leave");
        } catch (e) { roomLog.warn({ room: s.id, err: errText(e) }, "room-tidy: 写 leave 失败"); }
      });
    };
    const tidyTimer = setInterval(tidyScan, (cfg.rooms?.watchdog?.intervalSec ?? 60) * 1000);
    tidyTimer.unref?.();
    setTimeout(tidyScan, 30_000).unref?.();
    // 统计视图的 60s 状态采样 (P3): 读注册表 / transcript / 账本 + paneAliveFor 探活 (spawn-mode 冷 attach 不算 live); 与看门狗同一类后台任务。
    const statsSample = async (): Promise<void> => {
      const owning: RoomState[] = [];
      for (const id of roomStore.ids()) { try { const st = roomState(id); if (st) owning.push(st); } catch { /* 坏 room 跳过 */ } }
      const closedDone = buildClosedDone(owning);
      // waiting 收「球在人手里」与「球在同伴/after 手里」两类; 名下有任一 ballElsewhere=false 的账才算欠活 (红底) ——
      // 一条真人等 + 一条等同伴不再整体红, 只有真欠活的才红。
      // 陈年账 (静默超 STALE_MS) 不进泳道分类: 它们常驻会把泳道染成一片红, 真停滞反而看不见 (见 duty-tree.ts)。
      const descendant = buildDescendantActivity(owning);
      const nowMs = Date.now();
      const balls: Array<{ uid: string; ball: "human" | "wizard" | false }> = [];
      for (const st of owning) for (const d of openDuties(st)) {
        const h = holderOf(st, d);
        if (h?.kind !== "wizard") continue;
        if (isStale({ idleMs: overdueStateOf(st, d, nowMs, { remindMs: 0, groupMs: 0 }, undefined, descendant).idleMs }, false)) continue;
        balls.push({ uid: h.id, ball: ballElsewhere(st, d, h, closedDone) });
      }
      const { owing, waiting } = owesSplitOf(balls);
      const all = wizards.all();
      // 只有真有活 pane 的 attach 才算 live: restoreFromStore 给无 pane 的 spawn-mode 会话也挂 attach, 那是冷会话。
      const alive = new Set<string>();
      for (const w of all) {
        if (!m.hasAttach(w.target)) continue;
        try { if (await m.paneAliveFor(w.target)) alive.add(w.target); } catch { /* 探活失败按冷 */ }
      }
      const { live: liveWizards, cold } = sampledCandidatesOf(all, (t) => m.hasAttach(t), (t) => alive.has(t));
      const live = liveWizards.map((w) => ({ target: w.target, uid: w.uid, idleVerdict: m.idleVerdict(w.target), parked: m.parkedNow(w.target), steward: isStewardTarget(cfg, wizards, w.target) }));
      recordStatRows([sampleOf({ live, owing, waiting, cold, ...readMem() }, Date.now())]);
    };
    const statsTimer = setInterval(() => void bg.track("stats-sample", statsSample).catch((e) => roomLog.warn({ err: (e as Error).message }, "stats: 采样失败")), 60_000);
    statsTimer.unref?.();
    // ── 新群引导的两端 (契约 §4): 人话落 room → guide 当 founder 说话 → 绑定后交给领主 ────
    /** 引导期: 人这句落进本群 room (guide 作 founder, ord=1) 并唤醒它。引导从此只能在 room
     *  里说话 (chat_reply), 绑定后那条 duty 连原话一起交给领主。 */
    const guideTakeover: GuideInbound = async (a) => {
      const rec = wizards.get(a.guide);
      if (!rec?.uid) return { ok: false, reason: "引导会话不在名册上" };
      const guide: Who = { kind: "wizard", id: rec.uid };
      // 频道原生 @ 帧的引导: 人话落帖子自己的 topic room (a.room), 群引导落群 room (= 引导 key 的 base)。
      const room = a.room || baseOfKey(a.guide);
      const at = Date.now();
      const s = roomState(room);
      if (!s) hub.write(room, [
        { op: "open", at, room, kind: isTopicRoomId(room) ? "topic-post" : "wecom-group", by: DAEMON },
        { op: "join", at, room, who: guide, ord: 1, via: "founder", by: DAEMON },
      ]);
      else if (!s.members.has(whoKey(guide))) hub.write(room, [{ op: "join", at, room, who: guide, ord: s.nextOrd, via: "inbound", by: DAEMON }]);
      // 占位气泡: 引导的 chat_reply 覆盖它 (coverBubble 认 ext + bubble.expires)。
      // 帖子 / 频道 room 的房间答复只能落评论区, 覆盖被禁 —— 不挂 (见 topicSourceHook)。
      const expires = at + 6 * 60_000;
      const wecomBubble = !topicSourceHook(room) && isWecomHandle(a.handle);
      const heldMs = wecomBubble ? undefined : heldWindowOf(a.handle);
      const cardExpires = heldMs ? at + heldMs : expires;
      if (wecomBubble) {
        rememberBubbleFrame(a.streamId, a.frame, expires);
        if (a.frame && a.streamId) void ws.client.replyStream(a.frame, a.streamId, withTagHeader(a.guide, "…"), false).catch(() => undefined);
      } else if (heldMs === undefined) typingOn(a.handle);
      const v = hub.append(room, {
        author: { kind: "human", id: a.from }, kind: "say", text: a.text, origin: "inbound",
        ext: a.streamId, ...(wecomBubble || heldMs !== undefined ? { bubble: { stream: a.streamId, expires: cardExpires } } : {}),
      });
      if (!v.ok) return { ok: false, reason: v.reason };
      if (heldMs !== undefined && a.handle && !v.duplicate) hangBubble?.({ msgid: a.streamId, room, row: v.row.id, handle: a.handle, principal: a.guide, expires: cardExpires });
      roomLog.info({ room, guide: a.guide, msgId: v.row.id }, "onboarding: 人话进了引导 room");
      return { ok: true };
    };
    /** 领主分身的会话: 记录在、绑定没有就起一个 (newSession 返回 = 绑定已落)。返回 false = 已经有
     *  绑定 / 正在起 (出生窗口), 不重复 spawn。群落定 (guideSettleRoom)、频道落定、boot 兜底与
     *  泵的首次唤醒冷启动 (coldStartSession) 共用这一个口子。 */
    const stewardSpawning = new Set<string>();
    const ensureStewardSession = async (target: string): Promise<boolean> => {
      if (!target) return false;
      if (m.hasMirrorTarget(target)) return true;
      if (stewardSpawning.has(target) || channelGuideSpawning.has(target)) return false;
      stewardSpawning.add(target);
      const name = settleName(wizards, chatNameOf(cfg, target), target) || target;
      try {
        const r = await m.newSession(target, name, { silent: true });
        if (!r.ok) { roomLog.warn({ target, reason: r.reason }, "room: 领主会话起不来"); return false; }
        return true;
      } finally { stewardSpawning.delete(target); }
    };
    /** 落定路径的起 pane: 起上了踢一脚泵 (否则要等 30s 重踢)。 */
    const spawnStewardPane = (target: string): void => {
      if (!target) return;
      if (m.hasMirrorTarget(target)) { hub.kick(); return; }
      if (stewardSpawning.has(target) || channelGuideSpawning.has(target)) return;
      void ensureStewardSession(target)
        .then((ok) => { if (ok) hub.kick(); })
        .catch((e: unknown) => roomLog.warn({ target, err: errText(e) }, "room: 领主 pane 起不来 (有唤醒时泵会再试)"));
    };
    /** 泵投递拿到 gone 后的冷启动 (room-hub 的 coldStart 口子; 帖子 / 频道 room 的分身与 perceptron
     *  只落记录、不预起 pane, 第一次被唤醒时在这里起会话)。
     *  只对「**从没**有过会话」的记录做 —— 记录形同一律, 判据只看「有没有过会话的证据」
     *  (见 steward.coldStartVerdict): endedAt (被显式结束) / parent·clonedFrom·forkOf·tier (当年是
     *  spawn 出来的) / 在任何 room 里发过言 / 现在已有绑定, 任一条成立就不替它重生。判据不齐时宁可
     *  不重生 (误重生 = 白花一次 spawn 并复活一个被人收掉的会话; 漏判只是这一条晚点到, 系统行照旧
     *  提示人 spawn / 改派)。老记录若被结束过又没有任何记号 (从来没发过言), 判不出来 —— 这之后所有
     *  stop_wizard end 都会写 endedAt。 */
    coldStartSession = async (uid: string, target: string): Promise<"started" | "birthing" | "declined"> => {
      try {
        const spoke = roomStore.ids().some((r) => {
          try { return roomState(r)?.msgs.some((m) => m.author.kind === "wizard" && m.author.id === uid) ?? false; } catch { return false; }
        });
        const verdict = coldStartVerdict({
          rec: wizards.get(target), spoke,
          hasBinding: m.hasMirrorTarget(target),
          spawning: stewardSpawning.has(target) || channelGuideSpawning.has(target),
        });
        if (verdict !== "yes") return verdict;
        if (!(await ensureStewardSession(target))) return "declined"; // 起不来 (内存闸 / spawn 失败): 照旧报没有会话
        roomLog.info({ target, uid }, "room: 首次唤醒冷启动 (记录在、会话没有)");
        return "started";
      } catch (e) {
        roomLog.warn({ target, uid, err: errText(e) }, "room: 冷启动失败 (照旧报没有会话)");
        return "declined";
      }
    };
    /** 引导所在的 room 们 (引导化身是成员的): 群 = [群 room]; 频道键 = 该频道每个 topic room 里引导在座的
     *  (一个频道一条引导可同时住几个 topic room), 加上旧版留下的存档频道 room (若引导还坐在里面)。 */
    const guideRoomsOf = (base: string, guide: Who): string[] => {
      const topic = base === channelBaseOf(channelOf(cfg, base)) ? channelOf(cfg, base) : "";
      const cands = topic ? [base, ...topicRoomsOf(cfg, topic, roomStore.ids())] : [base];
      return cands.filter((r) => roomState(r)?.members.has(whoKey(guide)));
    };
    /** 一个 room 的 host 座位: host 一律是**本 room 的**分身 (人 2026-11-23: 不同的 room 要用不同的
     *  分身), 没有就领号新开。幂等 —— 落定与 boot 自愈共用。channelKey = 频道键 (群 / 非频道 room 不走它)。 */
    const seatChannelRoom = (room: string, channelKey: string): void => {
      const s = roomState(room);
      if (!s) return;
      const who = roomStewardOf(room, channelKey);
      if (who) {
        const ops = hostJoinOps(s, who, Date.now());
        if (ops.length) hub.write(room, ops);
      }
    };
    /** 频道帖子短名: 领主被这个帖子里的人话唤醒时, 那次注入末尾挂一句一次性 hint 请它读帖起短名 (wake-tail 的
     *  postNamePart); 不单独唤醒领主。该不该挂 = postNameDue (无显式 title / 自动短名 / 没提示过 / 已有文字)
     *  ∧ 是频道帖 ∧ 频道有监控领主 ∧ 被唤醒的恰是这个帖子的领主。引导期 / 存量帖不特殊处理: 下一次领主被人话唤醒时同一条惰性路径。 */
    postNameDueFor = (target, room) => {
      if (replicaTable.is(room)) return false; // 节点副本: 起名是中枢的事 (去重标记也落不进只读副本, 不挡就每次唤醒都重提)
      const s = roomState(room);
      if (!s || !postNameDue(s) || !postRefOf(cfg, room)?.post) return false;
      const key = channelKeyOf(cfg, room);
      if (!key || !channelMonitorWanted(cfg, wizardStore(), key)) return false;
      const steward = roomStewardOf(room, key);
      return !!steward && wizards.byUid(steward.id)?.endedAt === undefined && (roomWizardOf(steward.id)?.target ?? steward.id) === target;
    };
    /** 去重标记: 一条不唤醒 (无 to)、不镜像、对人隐藏的 trigger 行。异步落: 渲染发生在 room-hub 投递途中, 不在里面重入 append。 */
    postNameMark = (room) => {
      queueMicrotask(() => {
        const v = hub.append(room, { author: DAEMON, kind: "trigger", origin: "daemon", sys: POST_NAME_SYS, text: postNameMarkerText });
        if (v.ok) roomLog.info({ room }, "post-name: 已随人话唤醒提示领主起短名");
        else roomLog.warn({ room, reason: v.reason }, "post-name: 去重标记落账被拒 (下次唤醒可能重提示)");
      });
    };
    /** 普通 room 起名提示 (单聊 / 群聊 / agent↔agent dm 等非频道帖 room, 频道帖走上面的 postNameDueFor):
     *  首条消息 (无论作者是人还是 agent) 唤醒本 room 任一成员时, 那次注入末尾挂一句一次性 hint 请它按
     *  消息内容起名 (wake-tail 的 roomNamePart); 不单独唤醒。
     *  该不该挂 = roomNameDue (无显式 title / 自动短名 / 没提示过 / 已有文字) ∧ 非帖子 / 频道 room
     *  ∧ target 是本 room 可改名的 wizard 成员 (monitor / 已结束 / 外部接待除外, 与 /room/name 的拒绝面同口径)。
     *  存量无名 room 与频道帖同一条惰性路径: 下一次被消息唤醒时提示一次。 */
    roomNameDueFor = (target, room) => {
      if (replicaTable.is(room)) return false; // 同上: 副本 room 不提示起名
      const s = roomState(room);
      if (!s || !roomNameDue(s)) return false;
      const kind = roomKindOf(s);
      if (kind === "topic-post" || kind === "channel") return false;
      if (postRefOf(cfg, room)?.post) return false;
      const rec = wizards.get(target);
      if (!rec?.uid || rec.endedAt !== undefined) return false;
      const member = s.members.get(whoKey({ kind: "wizard", id: rec.uid }));
      if (!member || member.role === "monitor") return false;
      if (receptionNameOf(target)) return false;
      return true;
    };
    /** 去重标记 (同 postNameMark): 一条不唤醒 (无 to)、不镜像、对人隐藏的 trigger 行, 异步落账。 */
    roomNameMark = (room) => {
      queueMicrotask(() => {
        const v = hub.append(room, { author: DAEMON, kind: "trigger", origin: "daemon", sys: ROOM_NAME_SYS, text: roomNameMarkerText });
        if (v.ok) roomLog.info({ room }, "room-name: 已随消息唤醒提示成员给 room 起名");
        else roomLog.warn({ room, reason: v.reason }, "room-name: 去重标记落账被拒 (下次唤醒可能重提示)");
      });
    };
    /** 引导落定: 领主进 room → 引导名下 duty 全部转给它并唤醒 → 引导离开 → 完成系统行。对引导所在的
     *  **每个** room 做一遍 (群 = 一个; 频道 = 它住过的每个 topic room, 领主各用本 room 的分身)。
     *  false = 引导不在任何 room 里 (老流程 / 没走过 room), 调用方自己回一句。 */
    const guideSettleRoom = (base: string, bound: OnboardingBound, roomName = ""): boolean => {
      const guideTarget = guideOf(wizards, base);
      const guide = guideTarget ? roomSelfOf(guideTarget) : undefined;
      if (!guide) return false;
      const channelBase = !!channelOf(cfg, base) && base === channelBaseOf(channelOf(cfg, base));
      // roomMirror 给 daemon 的行补 "[corps] " 前缀, 完成确认自己已经带了一个。
      const text = renderOnboardingDone(bound).replace(new RegExp(`${systemHeadRe().source}\\s*`), "");
      let handed = false;
      // 频道没有 room 可起名: 人给的名字落成频道名 (wrc.channel.name.<T>), 频道框标题与各帖子 room 的兜底前缀都跟着它。
      if (channelBase && roomName) {
        try { setChannelName(cfg, sourcePath, channelOf(cfg, base), roomName); }
        catch (err) { roomLog.warn({ base, err: errText(err) }, "onboarding: 频道名写盘失败"); }
      }
      for (const room of guideRoomsOf(base, guide)) {
        const s = roomState(room);
        // 频道: 领主是**本 room** 的分身 (bound.target 只是频道级锚点, 不属于任何 topic room)。
        const steward = channelBase ? roomStewardOf(room, base) : roomSelfOf(bound.target);
        if (!s || !steward) continue;
        // 频道的 roomName 已在上面写成频道名, 不进帖子 room 的 title —— roomName 只给群。
        const ops = guideHandoffOps(s, { guide, steward, text, now: Date.now(), ...(roomName && !channelBase ? { roomName } : {}) });
        if (!ops.length) continue;
        hub.write(room, ops);
        handed = true;
        const stewardTarget = channelBase ? roomWizardOf(steward.id)?.target ?? "" : bound.target;
        roomLog.info({ room, guide: guideTarget, steward: stewardTarget, ops: ops.length }, "onboarding: room 交给领主");
        // 领主会话还没起: 泵贴不进没绑定的 pane —— 先起一个 (与频道落定 / boot 兜底同一口子)。
        spawnStewardPane(stewardTarget);
      }
      return handed;
    };
    /** 绑定落在**频道**上 (wrc.channel.steward): 该频道每个 topic room 各坐**自己那个**分身当 host
     *  (perceptron 照旧每 room 懒建)。引导期这两样都没建, 这里是唯一的补建点 —— 普通群 (channelOf 认不出)
     *  = 无操作。频道自己没有 room, 不要求有存档频道 room; 分身不预起 pane (首次唤醒由泵冷启动)。 */
    const settleBoundChannel = (base: string): void => {
      const topicId = channelOf(cfg, base);
      if (!topicId) return;
      // 坐最前 (同 config_set 写频道表 / 换绑): 话题 room 若早有别的 founder (飞书话题群在引导上线前由全局领主接待过),
      // 追加在末尾换不了 host。引导已在 guideSettleRoom 里交接过的 room 是「已在座」, 一个字节都不写。
      const seats = reseatChannelHosts({ cfg, store: wizards, stateOf: roomState, roomIds: localRoomIds, write: (room, ops) => { hub.write(room, ops); }, path: ["wrc", "channel", "steward", topicId] });
      roomLog.info({ room: base, topicId, rooms: seats.length }, "onboarding: 频道交出领主 (每个 topic room 一个分身)");
    };
    /** 引导收尸 (绑定后): 工具调用已经回成功, 等它这一轮结束 (或 60s 上限) 再 kill + drop ——
     *  半路杀 pane 会把这一轮截断在 CLI 里。它已经 leave 过 room, 所以 drop 不会再产生
     *  canceled 行 (leaveRooms 对非成员是空操作)。 */
    const reapGuideAfterTurn = async (guide: string): Promise<void> => {
      const deadline = Date.now() + 60_000;
      await sleep(2000);
      while (Date.now() < deadline && !(await m.idleNow(guide))) await sleep(1000);
      const r = await m.killPane(guide);
      wizards.drop(guide);
      roomLog.info({ guide, killed: r.ok, reason: r.reason }, "onboarding: guide reaped after bind");
    };
    guideInboundHook = guideTakeover;
    // 群引导的落定也走频道补建: base 是频道键时, 绑定后每个 topic room 补 host (口径③);
    // 普通群 channelOf 认不出, settleBoundChannel 无操作。settleBoundChannel 幂等。
    guideSettleHook = (base, bound) => {
      settleBoundChannel(base);
      return guideSettleRoom(base, bound);
    };
    // rolepage 的 room 历史路由 (room-ui 的第 4 个接线点): 坏账本按「没有这个 room」处理。
    setRoomReader({ ids: roomStore.ids, get: (id) => roomState(id), archived: roomStore.archivedStates });
    // rolepage 的「完整上下文」: 成员的会话轨迹 (与 peek_peer session 同源) → transcript 字节读口。
    setTranscriptReader(createTranscriptReader({ sidsOf: mirrorStore.sidsOf, bound: (t) => !!mirrorStore.get(t), ancestorOf: (t) => wizardStore()?.get(t)?.clonedFrom || undefined }));
    // 回填外层引用 (入站包装在 mirror 块之外)。
    roomHub = hub;
    roomStateOf = roomState;
    {
      const hs = createHubSeat({
        wizards, roomState, log: log.child({ mod: "nodes" }),
        write: (room, ops) => { hub.write(room, ops); },
        systemSay: (room, o) => { hub.systemSay(room, o); },
        operatorsOf: (room) => operatorsOf(cfg, transportOfRoomId(room) ?? "", accountOfRoomId(room)),
        isReplica: replicaTable.is, leaveRooms,
        nodeOf: (nodeId) => nodeAttach.nodes().find((n) => n.nodeId === nodeId && n.revokedAt === undefined),
        tombs: (() => {
          const m = loadJsonMap<{ nodeId: string; at: number }>(join(expandHome(cfg.daemon.stateDir), "node-tombstones.json"), undefined, { atomic: true });
          return { add: (uid: string, nodeId: string) => { m.set(uid, { nodeId, at: Date.now() }); }, nodeOf: (uid: string) => m.get(uid)?.nodeId };
        })(),
        knownUid: createKnownUid({ ids: roomStore.ids, roomState, archived: roomStore.archived, log: log.child({ mod: "nodes" }) }),
        forgetBusy: (nodeId, uid) => {
          const e = busyBoard.get(nodeId);
          if (!e?.uids[uid]) return;
          const { [uid]: _gone, ...uids } = e.uids;
          busyBoard.set(nodeId, { ...e, uids });
        },
      });
      // 中枢侧入口只认本地 room: 本部署作为节点拿到的副本不给下游 (一跳、不传递信任, §8.8)。
      const localRoomIds = (): string[] => roomStore.ids().filter((id) => !replicaTable.is(id));
      hubSeat = { seat: hs.seat, seatsOf: (nodeId) => hs.seatsOf(nodeId, localRoomIds), revoke: hs.revoke, preregister: hs.preregister, mentionSeat: hs.mentionSeat, decline: hs.decline };
      // 对账: hubSeat 就位之前收到的 revoke / detach 只清了快照, 上次撤销半途有 room 没写成的也留着记录 —— 对登记表里每个已撤销节点补一遍 (幂等)。
      try { hs.reconcile(nodeAttach.nodes()); } catch (e) { log.warn({ mod: "nodes", err: errText(e) }, "nodes: 启动对账已撤销节点失败"); }
      // 中枢下行: pull 按游标回本节点已入座 room 的账本 op (挂起等 onAppend), seen 由中枢写 op。
      hubFeed = createHubFeed({
        ids: localRoomIds, isReplica: replicaTable.is, opsAfter: roomStore.opsAfter, roomState, remotes: () => wizards.all(),
        // 只看归档快照判在座 / 有没有新 op (rev = 归档时的行数), 不为此解档; 真有新 op 要给时 opsAfter 才解。
        archived: (room) => { const e = roomStore.archived().get(room); return e ? { state: liteState(e), rev: e.lines } : undefined; },
        nameOf: (uid) => roomWizardOf(uid)?.name,
        write: (room, ops) => { hub.write(room, ops); }, log: log.child({ mod: "nodes" }),
      });
      // 中枢上行: 远端成员对已入座 room 的 say / reply (作者按 as 重写) 走 hub.append; reply canceled 照本地 /room/reply 沿 for 级联。
      hubWrite = createHubWrite({
        stateDir: cfg.daemon.stateDir, nodeOf: (uid) => wizards.byUid(uid)?.node, roomState, isReplica: replicaTable.is, log: log.child({ mod: "nodes" }),
        append: (room, d) => {
          const v = hub.append(room, d);
          const closed = v.ok && !v.duplicate && v.row.status === "canceled" ? [...new Set((v.row.closes ?? []).map((k) => k.slice(0, k.indexOf("@"))))] : [];
          if (closed.length) hub.cancelDescendants(closed, d.author, roomNameOf(d.author), d.text);
          return v;
        },
      });
      // 节点在座表以中枢为准 (§8.9-3 / s4): rows.seats 重写 node-seats.json; 本地同 id 非副本 / 本机退役的经上行队列发 seat.decline。
      const seatAuthority = createSeatAuthority({ stateDir: () => cfg.daemon.stateDir, wizards: () => wizards, replica: () => nodeDownlink, uplink: nodeUplink, log: log.child({ mod: "node-link" }) });
      // 节点拉取循环: 链路 up 就常挂一个 pull; 没有 node-link.json 时链路一直 off, 循环只看内存状态。
      nodeDownlink = createNodeDownlink({
        onSeats: (hubId, raw, since) => { seatAuthority.applySeats(hubId, raw, since); },
        link: nodeLink, table: replicaTable, get: (room) => roomStore.get(room), // 不经 roomState: 坏副本要抛出来, 由下行丢掉重拉
        appendDownlink: (room, ops) => { roomStore.appendDownlink(room, ops); },
        resetReplica: (room) => roomStore.resetReplica(room),
        seatedRooms: (hubId) => Object.values(readNodeSeats(cfg.daemon.stateDir)).filter((x) => x.hubId === hubId).flatMap((x) => x.rooms),
        kick: () => hub.kick(), uplink: nodeUplink, log: log.child({ mod: "node-link" }),
      });
      nodeDownlink.start();
      // 中枢: busy 帧只认本节点的远端成员。节点: 链路 up 时给中枢报本机已入座成员的忙闲 (附录 A.7)。
      remoteUidNode = (u) => wizards.byUid(u)?.node;
      createBusyReporter({
        link: nodeLink, log: log.child({ mod: "node-link" }),
        // 顺手扫座位表: 已退役的发 seat.decline (断链期间退役的恢复后这一拍补发), 不再进 busy 快照。
        seatedUids: (hubId) => seatAuthority.sweep(hubId),
        probe: async (uid) => {
          const rec = wizards.byUid(uid);
          if (!rec || rec.node) return { busy: true, parked: false }; // 名册里没有 / 不是本机成员: 未知 = 忙
          try { return { busy: await m.isBusy(rec.target), parked: await localParked(rec.target) }; } catch { return { busy: true, parked: false }; }
        },
      }).start();
    }
    roomIdsOf = roomStore.ids;
    rememberBubble = rememberBubbleFrame;
    hangBubble = (a) => bubbles.hang(a.msgid, a.room, a.row, a.handle, withTagHeader(a.principal, "⏳ 处理中…"), a.expires, a.ledger, !!registry.byId(a.handle.transport, a.handle.account)?.ack);
    ensureRoom = ensureBoundRoom;

    // 领主 / 分身 (人 2026-11-18): 领主身份 → 一条领主 + 一串有序号的分身 (名字 <领主名>-N)。
    // 合并清单 (stateDir/class-merges.json 或 wizards.json 同级, 人写) 把同目录上的几个旧
    // 身份并成一个领主。幂等: 已建的领主整组跳过。迁移会改名字, 所以旧名 → 领主名的映射当场落到
    // 领主绑定上 —— 迁移后绑定存的都是领主名。冲突逐条 warn 并覆盖写 analysis/classes-migration.txt。
    //
    // **闸门 (人 2026-11-18)**: 只有 stateDir/classes.apply 存在时才真迁 (领主 + 成员表改键 +
    // 绑定改写一起放行)。没有它 = 只跑计划、写报告、日志一行 'class migration gated' ——
    // dist 里带着迁移代码而别人随时可能 reload 的那段时间, 不许悄悄改真数据。
    const classLog = log.child({ mod: "class" });
    const classApply = existsSync(join(expandHome(cfg.daemon.stateDir), "classes.apply"));
    const mergeSpec = loadClassMerges(
      join(expandHome(cfg.daemon.stateDir), "class-merges.json"),
      join(dirname(expandHome(cfg.wrc.mirror.wizardsFile)), "class-merges.json"),
    );
    // 推不出 workspace 就是 "" (note + 领主 workspace 留空), **不回落兜底目录** —— 那 5 个
    // 没附着过的领主曾经全被算成 cc-wecom, 跟 corps 撞 workspace 顶掉合并。
    const classCwdOf = (t: string): string => m.knownCwd(t).runningCwd;
    const gatedPlan = classApply ? undefined : planClasses(wizards.all(), classes.all(), classCwdOf, mergeSpec);
    const cmig: ClassMigration = classApply
      ? migrateClasses(wizards, classes, cfg.wrc.mirror.wizardsFile, classCwdOf, mergeSpec)
      : { migrated: 0, aliases: [], plan: gatedPlan!, conflicts: gatedPlan!.conflicts };
    if (!classApply) classLog.info({ gated: true, applyFile: join(expandHome(cfg.daemon.stateDir), "classes.apply") }, "class migration gated");
    if (cmig.migrated) classLog.info({ migrated: cmig.migrated, classes: classes.all().length, backup: cmig.backup }, "class/instance migration applied");
    if (cmig.skipped) classLog.warn({ reason: cmig.skipped }, "class/instance migration skipped");
    cmig.conflicts.forEach((c) => classLog.warn({ conflict: c }, "class migration conflict"));
    // 报告要能一眼看出「这次会建什么、改哪些名字」—— 只写 conflicts 的话, 跑歪了也看不出来。
    try {
      const reportDir = join(expandHome(cfg.daemon.stateDir), "analysis");
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(join(reportDir, "classes-migration.txt"), renderClassReport(cmig.plan, { applied: classApply, records: wizards.all().length }));
    } catch (e) { classLog.warn({ err: (e as Error).message }, "class migration report not written"); }
    if (classApply) {
      const rebound = rewriteStewardBindings(cfg, sourcePath, cmig.aliases);
      if (rebound) classLog.info({ rebound }, "steward bindings rewritten to class names");
    }
    // 绑定自愈 (人 2026-11-23: 不同的 room 要用不同的分身): 早先的 bind-existing 把**别的 room
    // 的分身名**写进了绑定并把那条化身 join 进来当 host —— 绑定改回领主名, 各 room 里换成本 room
    // 的分身 (没有就领号新开)。幂等; dhtpm 群自己那条不动。
    // **直绑**: 频道表按裸 topic 只对频道 room 自己, chatPolicy 看自己那一条 —— 只用来找
    // 「该 room 自己该是哪个领主」, 帖子 room 按它所属频道查 (channelClassOf)。
    const boundClassOf = (room: string): string => {
      const bare = topicOfChannelBase(room);
      const name = (bare ? (cfg.wrc.channel.steward ?? {})[bare] : "") || appointedSteward(cfg, room);
      return name ? (wizards.classes?.byName(name)?.id ?? "") : "";
    };
    /** 帖子 room 也是 room: 它的 host 必须是**本 room** 的分身 (人 2026-11-23), 领主看所属频道。
     *  老口径「帖子 room 坐频道领主同一个分身」留下的成员也在这里换掉 —— 只在自愈里用, 不给
     *  unspawnedStewards (那里按直绑补 pane, 帖子 room 的分身等第一次唤醒再冷启动)。 */
    const channelClassOf = (room: string): string => {
      const topicId = channelOf(cfg, room);
      const name = topicId ? (cfg.wrc.channel.steward ?? {})[topicId] ?? "" : "";
      return name ? (wizards.classes?.byName(name)?.id ?? "") : "";
    };
    try {
      const rep = repairStewardInstances({
        store: wizards, rooms: localRoomIds(), stateOf: roomState,
        write: (room, ops) => { hub.write(room, ops); },
        rewriteBindings: (aliases) => rewriteStewardBindings(cfg, sourcePath, aliases),
        boundClassOf: (room) => boundClassOf(room) || channelClassOf(room),
      });
      if (rep.rebound || rep.rooms || rep.renamed.length) classLog.info({ ...rep }, "steward instances repaired (per-room)");
      // 自愈只写成员, 起不了会话: 直绑 room 里「记录在、pane 没有」的领主分身这里补起。
      // 幂等 (有 pane 的不收); 管存量恢复 (频道那个 OliveBrown-2) 与今后任何 pane 丢失的漂移。
      const spawn = unspawnedStewards({ store: wizards, rooms: localRoomIds(), stateOf: roomState,
        boundClassOf, hasPane: (t) => m.hasMirrorTarget(t) });
      for (const target of spawn) spawnStewardPane(target);
      if (spawn.length) classLog.info({ spawn }, "steward panes spawned at boot (记录在, pane 没有)");
      // 已绑定频道的 topic room 一个 host 都没有 (绑完就崩 / 老数据): 补本 room 的分身。存档频道
      // room (chat:<topic_id>, 不再收入站) 不补座。
      for (const room of localRoomIds()) {
        const ref = threadRefOf(cfg, room);
        if (!ref?.post || !(cfg.wrc.channel.steward ?? {})[ref.channel]) continue;
        const s = roomState(room);
        if (s && !roomHost(s)) seatChannelRoom(room, channelBaseOf(ref.channel));
      }
    } catch (e) { classLog.warn({ err: errText(e) }, "steward instance repair failed (不影响启动)"); }
    // v3 §3: 全局领主身份落位 —— home (defaultChat) 的默认会话就是它的锚点化身。
    // 新聊天 (还没有任何会话) 的裸消息由它接待 (inbound stewardRoute); 未认领的新装机不造幽灵记录。
    const gs = markGlobalSteward(wizards, cfg.defaultChat);
    if (gs.marked) log.child({ mod: "wizard" }).info({ target: gs.target }, "global steward anchored at home default session");
    // v3 §7: 学徒落位 —— home 是单聊时保证唯一记录存在 (住在 home 的一个 slot, 不占默认会话);
    // 幂等, 已有就不动 (人改过名字/职责以名册为准)。home 未认领不造幽灵。
    const ap = ensureApprentice(wizards, cfg.defaultChat, cfg.wrc.apprentice.name);
    if (ap.created) log.child({ mod: "wizard" }).info({ target: ap.target }, "apprentice anchored at home DM slot");
    else if (ap.skipped) log.child({ mod: "wizard" }).info({ reason: ap.skipped }, "apprentice not anchored (home not a DM yet)");
    // 成员替人记昵称 (MCP user_name_set): 与 `/me` 同一张 user-names 表, 只许改自己所在 room 里说过话的人。
    registerUserNameRoutes(http, {
      names: userNames,
      read: readPeerBody,
      whoOf: roomSelfOf,
      roomsOf: () => roomStore.ids().map((id) => roomState(id)).filter((s): s is RoomState => !!s),
    });
    registerPlanRetiredRoutes(http);

    // 名册增量的投递面 (见 notices.ts)。charter 只是出生那一刻的快照; 此后的成员
    // 变动从这里搭下一次注入的车进到每个在场 wizard 的上下文里, 不占一轮。
    // 一条变动只投给**同一个聊天**里在场的其他 wizard: 群成员变动是那个群的事,
    // 当事人自己做的自己知道, 所以排除在外。
    // 上下文逼近自动压缩时提醒一句「先记」: 压缩 / 交接都会丢细节。每段会话 (sid) 只提一次。
    const nudged = new Set<string>();
    // 线按模型的窗口算 (memoryNudgeAt); 模型取 transcript 里实际跑的那个 id, pane 记的常是空串或 `opus` 这种别名。
    const memoryNudge = (t: string): string[] => {
      const i = m.sessionInfo(t);
      // 最低的那条线先挡: 不到它就不必再读一次 transcript 取模型。
      if (!i?.sessionId || nudged.has(i.sessionId) || i.contextTokens < MEMORY_NUDGE_FLOOR) return [];
      if (i.contextTokens < memoryNudgeAt(lastModel(i.jsonlPath) || i.model)) return [];
      nudged.add(i.sessionId);
      return [`你的上下文已到 ${Math.round(i.contextTokens / 1000)}k, 快到自动压缩了: 只把「下一个成员开局就必须知道」的规矩先 \`wizard_remember\` 记下 (一句话, 不写经过; 自己的选 self, 属于群 / 仓库的选 chat / workspace), 没有就不记, 再考虑 \`handoff\``];
    };
    // 越过交接判断线 (handoffAt): 每涨 50k 上下文或又过了 40 次注入再提一次 —— 以前每段会话
    // 只提一次 (12-07: 单会话 cacheRead 最高 66M, 提一次等于没提)。轮末的 Stop hook block 文案
    // 也带同一句 (见 /room/stop-check), 那里不消耗这里的节流。
    const handoffSeen = new Map<string, HandoffSeen>();
    const handoffNudge = (t: string): string[] => {
      const i = m.sessionInfo(t);
      if (!i?.sessionId) return [];
      const line = handoffLineOf(wizards, t, lastModel(i.jsonlPath) || i.model);
      const v = judgeHandoff(i.contextTokens, line, handoffSeen.get(i.sessionId));
      if (i.contextTokens >= line) handoffSeen.set(i.sessionId, v.next);
      return v.fire ? [handoffNudgeText(i.contextTokens, v.first)] : [];
    };
    // 挂起事项的提醒 (见 pending-items.digest): 只给领主 —— 各群的默认会话, 同时挂着多件活、
    // 又被人随时打断的就是它。上次全表时的样子纯内存: reload 后头一次见到只立基线。
    /** 上次注入之后被 /clear 或压缩截断过的 (onContextCut 记, 下一次注入取走)。 */
    const pendingCuts = new Map<string, "clear" | "compact">();
    // pending_items 已退役 (wiring C): 挂起账 = room 的 open duty, 工具面走 /room/*;
    // 注入尾巴不再带这份摘要, 只保留空 Part 让组装处不用改。
    const pendingDigest = (_t: string, _via: Via): Part => () => ({ text: "", keys: [] });
    // 领主公告栏: 同领主的分身之间捎一句, 随下一次注入的尾巴到 (确认贴进去才推进游标), 新会话由 rewind 归零游标、头一条注入的尾巴带齐。
    const bulletins = createBulletinBoard({
      classOf: (t) => {
        const rec = wizards.get(t);
        const cls = rec?.ordinal !== undefined ? wizards.classes?.get(identityOfRec(rec)) : undefined;
        return cls ? { id: cls.id, name: cls.name } : undefined;
      },
      pathOf: (id) => bulletinPath(cfg.daemon.stateDir, id),
      seen: loadJsonMap<BulletinSeen>(join(cfg.daemon.stateDir, "bulletin-seen.json")),
    });
    const notices = bindNoticeBox(createNoticeBox({
      bulletin: { tail: bulletins.tail, commit: bulletins.commit },
      probe: (t) => [...handoffNudge(t), ...memoryNudge(t)],
      digest: pendingDigest,
      // 群况快照只给长住的 (没有 parent): 克隆的协调人是生它的那位, 宪章里的出生快照够用。
      // 表里是这个群的常驻面: 领主、长住有职责的、领主生的 (群里的执行者)、收件人自己生的;
      // 再往下一层的 (克隆的克隆, 回归测试那批 rr-*) 不进表 —— 同名册变动 hears 的取舍。
      snapshot: (t) => (wizards.get(t)?.parent ? undefined : () => {
        const now = Date.now();
        // activeRows: 超阈值没活动的冷绑定不进表 (见 notices.ts); touch 复用冷门控那一次 stat, 不新增 IO。
        return activeRows(m.chatTargets(t)
          .filter((x) => x !== t && wizards.get(x)?.name)
          .filter((x) => ((p) => !tagOfKey(x) || (!p ? !!wizards.get(x)?.description : p === t || p === baseOfKey(t)))(wizards.get(x)?.parent))
          .map((x): TimedSnapRow => {
            const i = m.sessionInfo(x);
            const state = ((v) => (v === undefined ? "-" : v ? "idle" : m.parkedNow(x) ? "parked" : "busy"))(m.idleVerdict(x));
            const touch = i?.jsonlPath ? touchOf(i.jsonlPath) : 0;
            // 冷热与 route_candidates / chat_ask 冷门控同一口径 (touchOf / ttlOf)。
            // over: ctx 已过它自己的交接线 (学徒线减半) —— 推送表不逐行列 (§8.2 ①)。
            const warmth = i?.jsonlPath ? { ctx: i.contextTokens, cold: !!coldGateOf(displayName(x), i.contextTokens, touch, now, ttlOf(i.jsonlPath)), over: i.contextTokens >= handoffLineOf(wizards, x, lastModel(i.jsonlPath) || i.model) } : {};
            return { name: displayName(x), state, ...warmth, job: wizards.get(x)?.description || (tagOfKey(x) ? "" : "steward"), touch };
          }), now);
      }),
      seen: createSeenRing(loadJsonMap<SeenRow>(cfg.wrc.mirror.noticeSeenFile, gcSeen), (t) => m.sessionInfo(t)?.sessionId ?? ""),
      cwdOf: (t) => ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(t)),
    }));
    // MCP 发现兜底 (P0-3): 工具是注册好的, 只是 CLI 侧延迟加载 —— 没有 tools/list 的会话
    // 下一次注入带一行「工具全名 / ToolSearch」。target 按 pane / 会话反查 (一次线性扫, 罕见事件)。
    mcpToolGap = (ident) => {
      const target = wizards.all().flatMap((w) => {
        const i = m.sessionInfo(w.target);
        const hit = !!i && ((!!ident.tmuxPane && i.tmuxPane === ident.tmuxPane) || (!!ident.sessionId && i.sessionId === ident.sessionId));
        return hit ? [w.target] : [];
      })[0];
      if (!target) return;
      notices.post([target], "你的 MCP 工具面没被发现 (initialize 后 30s 没有 tools/list): 工具全名是 `" + mcpToolName("<名字>") + "`, 先 ToolSearch 搜它再调 —— 不要用 curl 直接 POST /mcp。");
    };
    /** `who` = 这次变动的当事人 (见 hears): 不给 = 聊天自己的事 (改名), 全群都听。 */
    // 听众只在主角那个聊天里。
    const postRoster = (base: string, except: readonly string[], n: Notice, who?: Subject): void =>
      notices.post(chatAudience(m.chatTargets(base), base, except).filter(who ? hears(who) : () => true), n);
    /** 注册表里的当事人。要在 forget 抹掉记录之前取; 没有记录 = 谁也不告诉。 */
    const subjectOf = (w: WizardRecord | undefined): Subject => (w
      ? { parent: w.parent, description: w.description }
      : {});
    /** 名字是地址, 而宪章是出生那一刻的快照: 改名 / 聊天补名之后, 还活着的会话
     *  嘴里仍念旧名 (最坏是「(未命名)」)。这里把新宪章挂到它下一次注入上 —— 与
     *  /clear、压缩后重挂同一个机制, 不额外发气泡。 */
    const recharter = (targets: readonly string[]): void =>
      targets.forEach((t) => { if (m.sessionInfo(t)?.sessionId) m.armCharter(t); });


    // 当前身份初始化与按需落定: transcript 校准懒接管会话的 bornAt, 再按默认会话
    // 优先的顺序落定已知 wizard 名称; 后续空名记录仍由对应入口补齐。
    const reborn = backfillBorn(wizards, bornOf);
    if (reborn.length) log.child({ mod: "wizard" }).info({ n: reborn.length }, "bornAt backfilled from transcript heads");
    // 旧编码遗留的 me (有现役兄弟) 不参与落名: 它的 attachment 还在, 不滤掉 claim 会把刚退役的记录原样复活。
    const settleTargets = [...m.chatRoster("").flatMap((c) => c.targets), ...wizards.all().map((w) => w.target)];
    const legacyMe = new Set(legacyMeTargets(settleTargets));
    settleAll(wizards, settleTargets.filter((t) => !legacyMe.has(t)), (t) => chatNameOf(cfg, t));
    // .me 全局唯一: 旧编码遗留的 me (有现役兄弟) 整个退役 —— 注册记录 + mirror 绑定 + pane (见 daemon/me-legacy.ts)。
    // 启动时 (等绑定恢复完再判 pane) 与之后每 10 分钟各扫一遍: 现役 me 是 .me 首次被点名时才惰性创建的, 旧的可能晚于启动才变成「有兄弟」;
    // 手上有 duty / 正忙的这轮跳过, 下一轮再试。
    const sweepLegacyMe = (): Promise<string[]> => retireLegacyMe({
      targets: [...m.chatRoster("").flatMap((c) => c.targets), ...wizards.all().map((w) => w.target)],
      stampOf: (t) => Math.max(wizards.get(t)?.bornAt ?? 0, m.lastRecordAt(t) ?? 0),
      holdsOpenDuty: (t) => { const uid = wizards.get(t)?.uid; return !!uid && heldDuties({ kind: "wizard", id: uid }).length > 0; },
      backup: () => { const f = expandHome(cfg.wrc.mirror.wizardsFile); copyFileSync(f, `${f}.bak-legacy-me-${Date.now()}`); },
      release: (t) => m.killPane(t).then(() => undefined, () => undefined),
      drop: (t) => wizards.drop(t),
      warn: (o, msg) => log.child({ mod: "wizard" }).warn(o, msg),
    })
      .then((dropped) => { if (dropped.length) log.child({ mod: "wizard" }).info({ dropped }, "legacy me identities retired"); return dropped; })
      .catch((e: unknown) => { log.warn({ err: (e as Error).message }, "legacy me retire failed"); return []; });
    void m.restored.then(() => { void sweepLegacyMe(); });
    setInterval(() => { void sweepLegacyMe(); }, 10 * 60_000).unref();
    // 上一个进程生到一半就没了的身份 (spawn 途中 reload): 没会话的删掉, 腾出名字。
    // 它们的 tmux window 也一并收掉 (没人叫得到它, 只会占着 pane): 等绑定恢复完再看,
    // 免得把还没恢复的活 pane 当成没绑定; 期间名字已被新 spawn 认领的不碰。
    const unborn = sweepUnborn(wizards, (t) => m.chatTargets(baseOfKey(t)).includes(t));
    unborn.forEach((w) => log.child({ mod: "wizard" }).warn({ target: w.target, name: w.name }, "unborn identity swept"));
    if (unborn.length) {
      void m.restored
        .then(() => m.reapUnborn(unborn.map((w) => w.name).filter((n) => n && !wizards.byName(n))))
        .then((killed) => { if (killed.length) log.child({ mod: "wizard" }).info({ killed }, "unborn windows killed"); })
        .catch((e: unknown) => log.warn({ err: (e as Error).message }, "unborn window reap failed"));
    }

    /** 成员角色参数: 只认 exec / reviewer / expert (lead 只由 dispatch 在派成之后记, 免得谁都能自封 lead); 不认识的 = 不给。 */
    // ── 关系视图的数据面 ──────────────────────────────────────────────
    // `/api/world` (chat 详情页的「关系」「日程」两栏) 要的是注册表侧的事实:
    // 身份、家谱、工单、日程, 外加此刻的忙闲。turn 记录里没有这些 —— 它只知道
    // "某个 target 跑了一轮"。
    //
    // 活体状态要一个 pane 一次 tmux, 而这条路由会被前端定时轮询, 几十个 wizard
    // 就是几十次 shell-out。所以整份快照带一个短 TTL 缓存: 页面上的呼吸灯晚几秒
    // 亮起无所谓, 把 tmux 打爆则会连累所有正在跑的会话。
    // room 一句话摘要 (对话列表标题): 只在 claude 系 CLI 上生成 (一次性 `claude -p`); 关掉 / 别的 CLI / 失败 = 空串, 前端回落到标题。
    let summaryNames: Record<string, string> = {};
    const roomSummaries = createRoomSummaries({
      stateOf: roomState,
      nameOf: (w) => summaryNames[w.id] ?? w.id,
      generate: (prompt) => claudeOneShot(resolveCliBackend(cfg.wrc).bin, cfg.rooms?.summary?.model ?? "haiku", expandHome(cfg.daemon.stateDir))(prompt),
      file: join(expandHome(cfg.daemon.stateDir), "room-summaries.json"),
      refreshMs: (cfg.rooms?.summary?.refreshMin ?? 10) * 60_000,
      onFail: (room, err) => log.warn({ mod: "room-summary", room, err: errText(err) }, "room 摘要生成失败 (回落标题, 稍后重试)"),
    });
    const summaryOn = (): boolean => (cfg.rooms?.summary?.enabled ?? true) && isClaudeFamily(resolveCliBackend(cfg.wrc).name);
    const SUMMARY_ACTIVE_MS = 7 * 86_400_000;   // 只给近一周有动静的 room 生成: 冷 room 不值一次模型调用
    const withSummary = (r: RoomFact): RoomFact => {
      const sm = summaryOn() ? roomSummaries.get(r.id) : "";
      return sm ? { ...r, summary: sm } : r;
    };
    const summarize = (rooms: RoomFact[], names: Record<string, string>): RoomFact[] => {
      if (!summaryOn()) return rooms;
      summaryNames = names;
      const since = Date.now() - SUMMARY_ACTIVE_MS;
      roomSummaries.warm(rooms.filter((r) => !r.archived && r.last && r.last.at >= since).sort((a, b) => b.last!.at - a.last!.at).map((r) => r.id));
      return rooms.map(withSummary);
    };
    const WORLD_TTL_MS = 5_000;
    let worldCache: { at: number; facts: Promise<WorldFacts> } | undefined;
    const collectWorldFacts = async (): Promise<WorldFacts> => {
      channelTitles.warm(knownChannels(cfg).filter(isForeignId));   // 话题群标题: 本轮挂后台去查, 下一轮 (前端 4s 轮询) 带上
      // self 只影响 PeerInfo.address 的写法, 关系图不用它 —— 传 defaultChat 让
      // peerInfoOf 有个基准即可。
      const anchorSelf = cfg.defaultChat || m.chatRoster("").at(0)?.base || "";
      const peers = await m.worldPeers(anchorSelf);
      const known = wizards.all();
      // 每个成员都要问工作区: 先建一次锚点索引 (逐个 identityWorkspaceOf 是 O(N²), 1363 条时一次采集 ~4s)。
      const workspaceOf = identityWorkspaceIndex(wizards);
      // 显示名层: me 分身的注册名是 id 拼的 (me-feishu-ou_…), rolepage 里一律显示 me-<昵称>; 注册名 / 寻址不动。
      const shownMe = meDisplayMap(known, userNames.table());
      const shown = (target: string, real: string): string => shownMe.get(target) ?? real;
      const byTarget = new Map(known.map((w) => [w.target, w] as const));
      const byTargetName = (t: string): string | undefined => byTarget.get(t)?.name || undefined;
      const nameAliases = Object.fromEntries([...shownMe].flatMap(([t, disp]) => (byTargetName(t) ? [[byTargetName(t)!, disp] as const] : [])));
      const nameScrub = scrubNames(nameAliases);
      const seen = new Set(peers.map((p) => p.target));
      // 「卡在审批」以 daemon 手里的 pending 为准 —— 审批长轮询期间 pane 照样在转圈,
      // 拿 busy 去推会把它当成「执行中」。归属走 approval 认卡的同一口径 (getMirrorTarget):
      // hook 的 sid 在 /clear 之后先变, 镜像绑定的 sid 要等新 jsonl 出现才跟上。
      // ask_user 的 pending 不带 sessionId —— 它是 MCP 工具在等, 不归哪张卡, 不亮。
      const waitingOf = listPending().reduce((m, { meta }) => {
        const t = meta.sessionId ? getMirrorTarget(meta.sessionId) : undefined;
        const tool = meta.toolName || meta.kind;
        return t ? m.set(t, [...new Set([...(m.get(t) ?? []), tool])]) : m;
      }, new Map<string, string[]>());
      // 刚创建 / 启动中的会话: 正在 spawn (注册表 spawning 标记 / 在途集合), 或者名下还从来没有过会话
      // (没有绑定的 sessionId / transcript)。它们不是「休眠」(休眠 = 有过会话, pane 不在, 下一句重新拉起) ——
      // 给 world facts 一个显式的 starting 事实, 前端不把 alive:false 一律画成休眠。
      // 被 stop_wizard 显式结束 (endedAt) 或认不出的不算启动中。
      const nodeRecs = new Map(nodeAttach.nodes().map((n) => [n.nodeId, n] as const));
      const upNodes = new Set(nodeAttach.statusView().links.map((l) => l.nodeId));
      const remoteFactOf = (node: string) => ({ node, label: nodeRecs.get(node)?.label ?? node, owner: nodeRecs.get(node)?.owner ?? "", linkUp: upNodes.has(node) });
      const STARTING_FRESH_MS = 2 * 60_000;
      const startingOf = (target: string): boolean => {
        const w = byTarget.get(target);
        if (!w || w.endedAt !== undefined || w.node) return false;
        if (w.spawning || stewardSpawning.has(target) || channelGuideSpawning.has(target)) return true;
        const i = m.sessionInfo(target);
        if (i?.sessionId && i?.jsonlPath) return false;
        // 还没有过会话的旧记录 (残留的身份, 不是刚建的) 不算启动中 —— 只认刚出生的窗口。
        return !!w.bornAt && Date.now() - w.bornAt < STARTING_FRESH_MS;
      };
      const live: WorldFactWizard[] = peers.map((p) => {
        const w = byTarget.get(p.target);
        const waiting = waitingOf.get(p.target);
        return {
          target: p.target,
          // P7 ⑦: rolepage 同身份多化身聚成一页。
          ...(w ? { identity: identityOfRec(w) } : {}),
          // room 账本里一切 wizard 引用都用 uid (room-ui): 随快照带给 svr / 前端。
          ...(w?.uid ? { uid: w.uid } : {}),
          name: shown(p.target, settleName(wizards, chatNameOf(cfg, p.target), p.target)),
          description: w?.description ?? "",
          chat: chatNameOf(cfg, p.target) || p.chat,
          cwd: snapshotWizardCwd(p.cwd, workspaceOf(p.target), w?.workspace),
          model: p.model,
          ...((e) => (e ? { effort: e } : {}))(mirrorStore.get(p.target)?.effort),
          cli: p.cli,
          busy: p.busy,
          alive: p.paneAlive,
          ...(!p.paneAlive && startingOf(p.target) ? { starting: true } : {}),
          // 冷热 = 与 roster 的冷门控同一口径: transcript 最近一次动静超过缓存 TTL。
          ...((jp) => (p.paneAlive && jp ? { cacheCold: wakeCostOf(0, touchOf(jp), Date.now(), ttlOf(jp)).cold } : {}))(m.sessionInfo(p.target)?.jsonlPath),
          // 悬在本地审批框上: isBusy 把它算忙, 但它在等人, 不在干活 (图上单独画, 不亮「工作中」)。
          ...(p.paneAlive && m.parkedNow(p.target) ? { parked: true } : {}),
          ...(waiting ? { waiting } : {}),
          // 群成员列表 (rolepage): 分身的序号 + 是不是本群领主, 判定都在 daemon 侧做
          // (cfg + 注册表只有这里有), svr 拿快照照画。
          ...(w?.ordinal !== undefined ? { ordinal: w.ordinal } : {}),
          steward: isStewardTarget(cfg, wizards, p.target),
          // 图节点的 lead 角标与聪明程度 (shared/smarts.ts): 只读注册表, 不改语义。
          ...(w?.tier ? { tier: w.tier } : {}),
          ...(w?.lead ? { lead: true } : {}),
          parent: w?.parent,
          clonedFrom: w?.clonedFrom,
          forkOf: w?.forkOf,
          bornAt: w?.bornAt,
          lastActivity: p.lastActivity,
          summary: p.summary,
        };
      });
      // 注册表里有、但一个 pane / 绑定都不剩的 —— 仍是家谱上的一环 (它的克隆还在
      // 跑), 漏掉它会让那些克隆看着像是凭空长出来的。
      const cold: WorldFactWizard[] = known
        .filter((w) => !seen.has(w.target))
        .map((w) => ({
          target: w.target,
          identity: identityOfRec(w),
          // 账本里一切 wizard 引用都是 uid: 休眠 / 收掉的也得带上, 否则图把它的 uid 认成另一个「未知」幽灵节点,
          // 真身 (没有 uid) 与幽灵并排画两个, 状态各说各话。
          ...(w.uid ? { uid: w.uid } : {}),
          name: shown(w.target, settleName(wizards, chatNameOf(cfg, w.target), w.target)),
          description: w.description,
          chat: chatNameOf(cfg, w.target),
          cwd: snapshotWizardCwd(workspaceOf(w.target), w.workspace), model: "", cli: "",
          busy: false, alive: false,
          ...(startingOf(w.target) ? { starting: true } : {}),
          ...(w.node ? { remote: remoteFactOf(w.node) } : {}),
          ...(w.ordinal !== undefined ? { ordinal: w.ordinal } : {}),
          steward: isStewardTarget(cfg, wizards, w.target),
          ...(w.tier ? { tier: w.tier } : {}),
          ...(w.lead ? { lead: true } : {}),
          parent: w.parent,
          clonedFrom: w.clonedFrom,
          forkOf: w.forkOf,
          bornAt: w.bornAt,
          lastActivity: 0,
          summary: "(未运行)",
        }));
      const nowDate = new Date();
      return {
        wizards: [...live, ...cold],
        plans: [],
        schedules: tasks.list().filter((x) => x.enabled).map((x) => {
          const st = tasks.stateOf(x.id);
          const loadError = tasks.errors()[x.id];
          return {
            id: x.id,
            target: x.target || (cfg.defaultChat ?? "").trim(),
            when: describeTrigger(x.trigger),
            nextAt: nextFire(x.trigger, sinceOf(st), nowDate),
            lastFired: st.lastFired,
            prompt: x.prompt,
            note: x.note,
            createdBy: x.createdBy,
            owner: x.owner || (cfg.defaultChat ?? ""),
            fresh: x.fresh,
            hasGate: x.hasGate,
            lastGate: st.lastGate,
            lastGateAt: st.lastGateAt,
            lastError: st.lastError,
            ...(loadError ? { loadError } : {}),
            file: x.file,
          };
        }),
        chatNames: {
          ...Object.fromEntries(listChatNames(cfg).map((c) => [c.base, c.name])),
          // 频道名表 (wrc.channel.name) 盖过旧标签: 前端 channelName 先读 chatNames['chat:<T>'], svr 也靠它。
          ...Object.fromEntries(Object.entries(cfg.wrc.channel.name ?? {}).filter(([, n]) => n.trim()).map(([t, n]) => [`chat:${t}`, n.trim()])),
        },
        // 微信用户的发话人 id 就是它那个群的 chatId: 名字跟着群名走。
        // 用户自设的名字 (user-names.json) 盖过它。
        nameAliases,
        humanNames: {
          ...Object.fromEntries(wx.list().map((a) => [`human:${a.chatId}`, chatNameOf(cfg, `chat:${a.chatId}`)] as const).filter(([, n]) => n)),
          ...humanAliasNames(userNames.table()),
          ...humanNamesOf(userNames.table()),
        },
        weixin: wx.list().map((a) => ({
          base: `chat:${a.chatId}`, state: a.state, lastInAt: a.lastInAt ?? 0, held: a.outbox.length,
          budget: a.ctx ? Math.max(0, cfg.weixin.sendCap - a.ctx.used) : 0, pausedUntil: a.pausedUntil ?? 0,
        })),
        // room 账本快照 + 名字表: rolepage 关系图 / room 视图的唯一来源 (room-ui)。
        // 坏账本跳过并留日志 —— 一个坏文件不该让整张图消失。
        rooms: summarize(roomFacts(roomStore, withDisplayNames(known, userNames.table()), {
          humanName: (id) => nickOf(userNames.table(), id) || id,   // 成员名单里的人也走昵称 (含旧版有损 id 写法); 没昵称仍是 id, 前端再遮成「用户 xxxx」
          chatName: (base) => { const tr = parseTopicRoomId(base); return tr ? topicRoomLabel(tr, channelNameOf(cfg, tr.channel)) : channelNameOfBase(cfg, base) || chatNameOf(cfg, base); },
          channelOf: channelRefWithHost,
          onBroken: (room, err) => log.warn({ mod: "room", room, err: errText(err) }, "room-facts: 坏账本跳过"),
        }).map((r) => ({ ...r, title: webShownTitle(r.id, nameScrub(r.title)), ...(r.last ? { last: { ...r.last, preview: nameScrub(r.last.preview) } } : {}) })), nameTable(withDisplayNames(known, userNames.table()))),
        names: nameTable(withDisplayNames(known, userNames.table())),
        // 已知频道 (没有 room 的绑定频道也要有一个框): 种子, /api/world 再并上 rooms 里归并出的。
        channels: knownChannels(cfg).map((id) => ({ id, name: channelNameOf(cfg, id) || channelBaseOf(id), ...((h) => (h ? { host: h } : {}))(hostOfChannel(id)) })),
        classes: classes.all().map((c) => ({ id: c.id, name: c.name, role: c.role, workspace: c.workspace })),
        overdueMin: { remind: cfg.rooms?.overdue?.remindMin ?? 30, group: cfg.rooms?.overdue?.groupMin ?? 120 },
      };
    };
    // 一次采集失败 (某个 pane 的 tmux 抖了一下) 不等于注册表没了: 退回上一份好的,
    // 否则这份空占位会被推给 svr, 把整张名册抹成「缺席」直到下一次推送。
    let lastGood: WorldFacts = EMPTY_FACTS;
    factsChanged = () => { worldCache = undefined; pushFactsSoon(); };
    setWorldFactsProvider(() => {
      const now = Date.now();
      if (!worldCache || now - worldCache.at > WORLD_TTL_MS) {
        worldCache = {
          at: now,
          // 内容没变就沿用上一份对象: 下游 (/api/world 整包缓存) 按对象身份缓存摘要, 不必每 5s 重算。
          facts: collectWorldFacts().then((f) => (lastGood = stabilize(lastGood, f)), () => lastGood),
        };
      }
      return worldCache.facts;
    });

    const briefOf = (self: string, target: string): WizardBrief => ({
      name: settleName(wizards, chatNameOf(cfg, target), target),
      address: peerAddress(cfg, target),
      description: wizards.get(target)?.description ?? "",
      ...(wizards.get(target)?.expertise ? { expertise: wizards.get(target)!.expertise } : {}),
      ...(wizards.get(target)?.kind && wizards.get(target)!.kind !== "worker" ? { kind: wizards.get(target)!.kind } : {}),
      cwd: m.getCwd(target).runningCwd,
    });

    /** 自己的地址 = 全局名字, 与住在哪个群无关。 */
    const selfAddress = (target: string): string => settleName(wizards, chatNameOf(cfg, target), target);

    const memoryOverflowWarned = new Map<string, number>();
    const sharedMemory = (scope: MemoryScope, key: string): string => {
      const path = memoryPath(cfg.daemon.stateDir, scope, key);
      const text = readMemory(path);
      const over = memoryOverflow(text);
      // 超限只截尾 (最新追加的条目先丢): 按 路径+字数 去重 warn 一次, 让人 / 记忆管家知道该整理了。
      if (over > 0 && memoryOverflowWarned.get(path) !== text.length) {
        memoryOverflowWarned.set(path, text.length);
        log.warn({ path, over, len: text.length }, `共享记忆 ${overflowNotice(over)} (${path}); 请整理 / 归档`);
      }
      return clipForCharter(text, path);
    };
    /** 工作区记忆的键: 身份的工作区 (锚点 workspace) 优先, 没写才退回会话所在目录。记忆只与
     *  workspace 绑定 (人 2026-11-17): 同一身份在哪个群、哪个 pane 起, 读写的都是同一份。 */
    // `ws` = 身份工作区的查法: 单个问缺省现查; 对全部绑定逐个问的调用方传 identityWorkspaceIndex 建好的索引 (逐个现查是 O(N²))。
    const memoryCwdOf = (t: string, cwd = "", ws: (target: string) => string = (x) => identityWorkspaceOf(wizards, x)): string => {
      const c = m.getCwd(t);
      // worktree 折回主仓 (workspaceRootOf): 并行执行者在 .claude/worktrees/<x> 里也读写主仓那份记忆。
      // 所有读 / 写 / 提议 / 整理者的 cwd 都从这里过, 所以一处归一就读写一致; 会话 cwd 与绑定不受影响。
      return workspaceRootOf(ws(t) || cwd || c.runningCwd || c.defaultCwd);
    };

    // 每个会话的宪章里写进了哪些 self 记忆。`/clear` 抹掉对话却不重写系统提示, 此后
    // 新记的那些就只活在被抹掉的对话里 —— onContextCut 据这份快照补发差集。纯内存: reload
    // 之后没有快照, 只指路不补发。
    const chartered = new Map<string, readonly string[]>();

    type CharterOpts = { parent?: string; forkOf?: string; inherited?: boolean; cwd?: string; cli?: CliBackendName; sessionId?: string };
    const charterOptsOf = (target: string, cwd?: string): CharterOpts => {
      const rec = wizards.get(target);
      return { parent: rec?.parent, forkOf: rec?.forkOf, inherited: !!rec?.clonedFrom, cwd };
    };
    /** 宪章正文, 只读 —— 只由 cfg 与此刻的注册表 / 附着表算出, config_set 据此比对前后。`forDiff` 去掉
     *  宪章里自认是出生快照的配置 (档位那一行, 真相在 config_get): 改档位不该叫全员 handoff。 */
    const charterText = (target: string, o: CharterOpts, forDiff = false): string =>
      renderCharter({
        // o.cwd = 正在启动的那个 pane 的目录; 没给才退回"现在记着的那个"。
        self: { ...briefOf(target, target), address: selfAddress(target), ...(o.cwd ? { cwd: o.cwd } : {}) },
        chat: chatNameOf(cfg, target),
        principal: baseOfKey(target),
        parent: o.parent ? briefOf(target, o.parent) : undefined,
        inherited: !!o.inherited,
        forkOf: o.forkOf ? briefOf(target, o.forkOf) : undefined,
        memory: wizards.get(target)?.memory ?? [],
        tiers: forDiff ? [] : TIERS.map((n) => { const s = tiersForBackend(cfg, o.cli ?? m.sessionInfo(target)?.cli)[n]; return `${n}=${s.model || "默认"}${s.effort ? `·${s.effort}` : ""}${s.route ? `（白板成员改用 ${s.route.cli}·${s.route.model || "默认"}）` : ""}`; }),
        notice: roomState(baseOfKey(target))?.notice ?? "",
        chatMemory: sharedMemory("chat", baseOfKey(target)),
        workspaceMemory: (() => {
          const cwd = memoryCwdOf(target, o.cwd);
          return cwd ? sharedMemory("workspace", cwd) : "";
        })(),
        steward: isStewardTarget(cfg, wizards, target),
        ...((() => {
          const rec = wizards.get(target);
          const cls = rec ? wizards.classes?.get(identityOfRec(rec)) : undefined;
          return cls ? { classOf: { name: cls.name, role: cls.role, workspace: cls.workspace } } : {};
        })()),
        stewardBudget: chatPolicyOf(cfg, target).stewardBudget,
        lead: !!wizards.get(target)?.lead,
        tier: wizards.get(target)?.tier,
      });
    /** 开局宪章。出生时的兄弟只是快照 —— 名册随时可查, 写进系统提示的那份只为了
     *  让它一睁眼就知道自己不是一个人在跑。 */
    const charterFor = (target: string, o: CharterOpts): string => {
      chartered.set(target, wizards.get(target)?.memory ?? []);
      // 领主公告不进宪章, 只走尾巴: 新宪章 = 上下文里一条公告也没有, 游标归零让头一条注入带齐。
      bulletins.rewind(target);
      const text = charterText(target, o);
      recordCharter(target, text, o.parent ? { parent: o.parent, kind: o.inherited ? "clone" : "spawn", ...(o.forkOf ? { forkOf: o.forkOf } : {}) } : undefined, o.sessionId);
      return text;
    };

    m.onContextCut((t, cut) => {
      pendingCuts.set(t, cut);
      // 宪章跟着消息走 (不再在系统提示里), /clear 与压缩都会把它从上下文里抹掉 ——
      // 现渲染一份挂到下一次注入上, 让身份跨过这次截断。reload 后没有附着表也照挂:
      // armCharter 只对活着的附着生效, 冷记录等重生时再挂。
      m.armCharter(t);
      // 之前挂过的提示随对话一起没了: 去重窗口清零, 下一次该给的规矩照给。
      notices.forget(t);
      const now = wizards.get(t)?.memory ?? [];
      const seen = chartered.get(t);
      // 没有快照 (reload 之后) 就不猜差集, 只指路 —— 整份塞进一行能有几万字。
      if (!seen) {
        if (now.length) notices.post([t], `你有 ${now.length} 条 self 记忆, 宪章里那份可能是旧的: \`wizard_whoami\` 看全的`);
        return;
      }
      const fresh = now.filter((x) => !seen.includes(x));
      const gone = seen.filter((x) => !now.includes(x)).length;
      const shown = fresh.slice(-10).map((x) => `「${clipLine(x, 200)}」`).join(" ");
      if (fresh.length) notices.post([t], `你出生之后记下的 self 记忆 (${cut === "clear" ? "/clear 抹掉了对话" : "上下文压缩把对话换成了摘要"}, 宪章里没有它们)${fresh.length > 10 ? `, 最新 10 条` : ""}: ${shown}`);
      if (gone) notices.post([t], `宪章「我的记忆」里有 ${gone} 条已被你 forget, 别再照它们办`);
    });

    // 所有 spawn 路径 (群里手打 /new、pane 自愈重生、编排出来的克隆) 都从这里
    // 取身份, 于是「是谁」不再取决于是哪段代码把它生出来的。
    m.setCharterProvider((target, ctx) => {
      // 信箱里装的是相对上一份宪章的变化; 新宪章一渲染就都过期了 (名册、记忆都已在里面)。
      notices.drain(target);
      notices.forget(target);
      // 引导化身不发 wizard 宪章: 那套工具与编排它一句也用不上 —— 带着它, 「设置工作区为 …」
      // 就被读成自己的 set_workspace + handoff (2026-11-17 teststrict)。它的「宪章」就是引导
      // 话术 (三件工具 + 绑定之外的不要自己做), 由 inbound 每轮 armCharter 覆盖具体那一条。
      if (isGuideManifestation(wizardStore()?.get(target))) return renderGuideOpening(guideCandidatesOf(wizardStore()?.classes?.all() ?? []));
      return charterFor(target, { ...charterOptsOf(target, ctx?.cwd), cli: ctx?.cli, sessionId: ctx?.sessionId });
    });

    // 宪章记录是后来才有的: 已经在跑的 wizard 拿 spawn 落盘的那份 (state/charters/<sid>.md) 补上,
    // 否则要等它下次重生, rolepage 的「宪章」入口才出现。与自动命名同一个延迟: 等附着表恢复完。
    setTimeout(bg.wrap("charter-backfill", () => {
      const dir = join(expandHome(cfg.daemon.stateDir), "charters");
      wizards.all().forEach((w) => {
        const sid = m.sessionInfo(w.target)?.sessionId;
        const file = sid ? join(dir, `${sid}.md`) : "";
        try {
          if (!file || !existsSync(file)) return;
          const text = readFileSync(file, "utf8");
          backfillCharter(w.target, text, statSync(file).mtimeMs, sid);
          // 宪章是出生快照: 出生时聊天还没名字的会话, 一辈子自报「(未命名)」。
          // 补过名 / 改过名的, 这里把新宪章挂到它下一次注入上。
          const want = w.name || "(未命名)";
          // 任一档位 emoji、旧 🧙 与旧的 man-mage 全序列都能剥 —— 存量 charters/*.md 是旧写法。
          const had = new RegExp("名字: \\*\\*`(?:" + SIGIL_SRC + " )?([^`]*)`\\*\\*").exec(text)?.[1] ?? "";
          if (had && had !== want) {
            log.child({ mod: "wizard" }).info({ target: w.target, was: had, now: want }, "charter re-armed after identity change");
            m.armCharter(w.target);
          }
        } catch { /* 补不上就等它重生 */ }
      });
      // 盘上还留着历史会话的宪章 (state/charters/<sid>.md): 按 sid 补回各自会话名下,
      // 老会话区 / 以前的 /new 分界线下方才看得到属于它自己那份 (只补 store 里还没有的)。
      try {
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".md")) continue;
          const csid = f.slice(0, -3);
          const owner = csid ? targetOfSession(csid) : undefined;
          if (!owner) continue;
          const file = join(dir, f);
          try { backfillCharter(owner, readFileSync(file, "utf8"), statSync(file).mtimeMs, csid); } catch { /* 单份跳过 */ }
        }
      } catch { /* 没有宪章目录 */ }
    }), 15_000).unref();

    // 家谱只列与观察者同机器人的 (跨机器人的克隆生不出来, 这是给老数据 / 手改注册表兜的底)。
    const kinOf = (self: string, all: readonly WizardRecord[], target: string) => ({
      // v3: 身份/种类随行 —— roster 金字塔的普查按 identity 去重, L0 永远收学徒。
      identity: wizards.get(target)?.identity || target,
      ...((cn) => (cn ? { className: cn } : {}))(wizards.classes?.get(wizards.get(target)?.identity || target)?.name),
      kind: wizards.get(target)?.kind,
      parent: ((p) => (p ? briefOf(self, p) : undefined))(wizards.get(target)?.parent),
      ancestors: ancestorsOf(all, target).map((t) => briefOf(self, t)),
      clones: childrenOf(all, target).map((w) => briefOf(self, w.target)),
    });

    const identityOf = (self: string, target: string) => {
      const rec = wizards.get(target);
      const info = m.sessionInfo(target);
      const me = briefOf(self, target);
      return {
        target,
        ...me,
        address: self === target ? selfAddress(target) : me.address,
        chat: chatNameOf(cfg, target),
        principal: baseOfKey(target),
        tag: tagOfKey(target),
        named: !!(rec?.name ?? "").trim(),
        bornAt: rec?.bornAt,
        inheritedFrom: rec?.clonedFrom || "",
        ...(rec?.forkOf ? { forkOf: briefOf(self, rec.forkOf) } : {}),
        memory: rec?.memory ?? [],
        ...kinOf(self, wizards.all(), target),
        sessionId: info?.sessionId ?? "",
        cli: info?.cli,
        model: info?.model ?? "",
        ...(info?.effort ? { effort: info.effort } : {}),
        contextTokens: info?.contextTokens ?? 0,
        handoffSuggested: !!info && info.contextTokens > handoffLineOf(wizards, self, lastModel(info.jsonlPath) || info.model),
      };
    };

    /** 全体名册: 活着的 (peers + 跨聊天可寻址的) 在前, 注册表里有记录但此刻不在
     *  可寻址集合里的 (pane 死了 / 聊天没起名) 跟在后面 —— 它们仍是这个世界的一员,
     *  只是暂时叫不动。 */
    const rosterOf = async (self: string) => {
      const [peers, foreign] = await Promise.all([m.peers(self), m.foreignPeers(self)]);
      const all = wizards.all();
      const live = [...peers, ...foreign].map((p) => {
        const b = briefOf(self, p.target);
        return {
          ...b,
          target: p.target,
          ...((u) => (u ? { uid: u } : {}))(wizards.get(p.target)?.uid),
          chat: chatNameOf(cfg, p.target) || p.chat,
          solo: baseOfKey(p.target).startsWith("user:"),
          jsonlPath: p.jsonlPath,
          model: p.model,
          busy: p.busy,
          alive: p.paneAlive,
          self: p.self,
          lastActivity: p.lastActivity,
          // 名册一律在 enrich 里换成 lastExchange (按行惰性取), 这里不碰 p.summary: 它会触发
          // summarizeTail, 而那份摘要在名册里从来用不上。
          summary: "",
          ...kinOf(self, all, p.target),
        };
      });
      const seen = new Set(live.map((r) => r.target));
      // 远端成员的显示信息: 节点 label / 主人取登记表, 链路取 svr 报来的在线快照, room 取账本成员表。
      const nodesById = new Map(nodeAttach.nodes().map((n) => [n.nodeId, n] as const));
      const upNodes = new Set(nodeAttach.statusView().links.map((l) => l.nodeId));
      const remoteOf = (w: (typeof all)[number]) => {
        if (!w.node) return undefined;
        const n = nodesById.get(w.node);
        const rooms = w.uid ? roomStore.ids().filter((r) => { try { return roomState(r)?.members.has(whoKey({ kind: "wizard", id: w.uid! })) ?? false; } catch { return false; } }) : [];
        return { label: n?.label ?? w.node, owner: w.owner ?? n?.owner ?? "", linkUp: upNodes.has(w.node), rooms };
      };
      // live 已由 peers (同 base) / foreignPeers 收窄。
      const cold = all
        .filter((w) => !seen.has(w.target))
        .map((w) => ({
          ...briefOf(self, w.target),
          ...((r) => (r ? { remote: r } : {}))(remoteOf(w)),
          target: w.target,
          uid: w.uid,
          chat: w.node ? "@" + (nodesById.get(w.node)?.label ?? w.node) : chatNameOf(cfg, w.target),
          solo: baseOfKey(w.target).startsWith("user:"),
          jsonlPath: "",
          model: "",
          busy: false,
          alive: false,
          self: false,
          // 没跑过就没有活动时刻。排序拿它当最旧 —— 冷会话排在活着的后面, 正是
          // 截断时该被留下的顺序。
          lastActivity: 0,
          summary: "",
          ...kinOf(self, all, w.target),
        }));
      return [...live, ...cold];
    };

    http.register("POST /wizard/whoami", async (req, res) => {
      const { self } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      // 身份已经写在系统提示里了, whoami 回答的是"此刻"的部分: 上下文用了多少、
      // 克隆还剩几个、工作区有没有被换掉。
      json(res, 200, { ok: true, ...identityOf(self, self), peers: (await m.peers(self)).filter((p) => !p.self).length });
    });

    // 改名字 / 写职责。名字全局唯一、与聊天名脱钩 (默认会话只是出生时取了聊天名)。
    // `to` = 改**别人** (分身名 / 领主名, 带不带点都认): 权限 = 同 bot 且 (调用方是它的直属
    // parent, 或调用方本身就是领主分身); 学徒不可被别人改。目标是分身时 name 是
    // **新领主名**: 全部分身同步成 <新领主名>-<原序号> (序号不动), 名字形如 X-3 直接 400 ——
    // 那会造出两层分身名。/name 已下线 (人 2026-11-18), 这是唯一的改名入口。
    http.register("POST /wizard/identity", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "wizard_identity")) return;
      if (refuseReception(res, "POST /wizard/identity", self, { targetName: stripSigil(String((body as { to?: unknown }).to ?? "")) })) return;
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      const b = body as { name?: string; description?: string; expertise?: string; to?: string };
      const peerName = stripSigil((b.to ?? "").toString());
      const target = peerName ? wizards.byName(peerName)?.target : self;
      if (!target) { json(res, 404, { ok: false, reason: `不知道 .${peerName} 是谁` }); return; }
      if (target !== self) {
        const victim = wizards.get(target);
        const caller = wizards.get(self);
        const callerSteward = !!caller && caller.ordinal !== undefined
          && wizards.classes?.get(identityOfRec(caller))?.role === "steward";
        const refusal = identityEditRefusal(victim, {
          editorIsParent: victim?.parent === self,
          editorIsStewardInstance: callerSteward,
        });
        if (refusal) { json(res, 403, { ok: false, reason: refusal, name: victim?.name ?? "" }); return; }
      }
      const asked = normalizeTag((b.name ?? "").toString());
      const description = (b.description ?? "").toString().trim();
      const expertise = (b.expertise ?? "").toString().trim();
      if ((b.name ?? "").toString().trim() && !asked) { json(res, 400, { ok: false, reason: "名字只能是 1-32 位字母/数字/`_`/`-`" }); return; }
      const before = settleName(wizards, chatNameOf(cfg, target), target);
      const rec = wizards.get(target);
      const cls = rec ? wizards.classes?.get(identityOfRec(rec)) : undefined;
      const isInstance = !!cls && rec?.ordinal !== undefined;
      if (asked && isInstance) {
        if (parseInstanceName(asked)) { json(res, 400, { ok: false, reason: `"${asked}" 长得像分身名 (<领主名>-<数字>): 领主名不能以 -数字 结尾` }); return; }
        if (!validClassName(asked)) { json(res, 400, { ok: false, reason: `"${asked}" 不是合法领主名 (1-${CLASS_NAME_MAX} 位名字字符, 不以 -数字 结尾)` }); return; }
      }
      // 受影响的分身 (领主: 全部; 自由 wizard: 只有它自己) —— 改名后 pane 标题 / 名册 / 宪章都得跟。
      const touched = isInstance && cls ? instancesOf(wizards, cls.id) : (rec ? [rec] : []);
      const was = new Map(touched.map((w) => [w.target, w.name] as const));
      // 名字换了, 指向旧名的领主绑定跟着换 —— 不改的话绑定悬空, 旧名日后被领走会把裸消息劫过去。
      // 与 boot 迁移的绑定改写**同一个实现** (rewriteStewardBindings: chatPolicy + 频道表, 按名
      // 大小写不敏感匹配), 领主改名与自由改名共用一条路径。
      const rebind = (prev: string, next: string): void => {
        if (!prev || prev.toLowerCase() === next.toLowerCase()) return;
        rewriteStewardBindings(cfg, sourcePath, [{ from: prev, to: next }]);
      };
      let name = before;
      if (asked) {
        try {
          const { r } = guardCharter(() => {
            const next = wizards.rename(target, asked);
            // 绑定里存的是**领主名**: 分身的 before 是分身名 (X-1), 拿它去比对 chatPolicy 的
            // steward (X) 永不命中 —— 旧领主名会悬空, 日后被新 wizard 领走就劫走裸消息。
            const fromBinding = isInstance && cls ? cls.name : before;
            const toBinding = isInstance && cls ? (wizards.classes?.get(cls.id)?.name ?? next) : next;
            rebind(fromBinding, toBinding);
            return next;
          }, (next) => ({
            what: target === self
              ? (before ? `把自己 ${before} 改名为 ${next}` : `给自己起名为 ${next}`)
              : `把 ${displayName(target)} 改名为 ${next} (由 ${displayName(self)} 发起)`,
            byHuman: target !== self,
          }));
          name = r;
        } catch (e) {
          json(res, 400, { ok: false, reason: (e as Error).message });
          return;
        }
      }
      if (description) wizards.upsertIdentity(target, { description });
      // 专长: 传 "-" 清掉; 它不进名册变动通知 (只在名册 / 候选行里读)。
      if (expertise) wizards.upsertIdentity(target, { expertise: expertise === "-" ? undefined : expertise });
      const me = identityOf(self, target);
      // 职责是别人决定"该不该找你"的依据, 改了就得让同群的知道 —— 否则他们照着
      // 出生快照里那句旧的 (或者空的) 职责派活。领主改名则每个分身在自己的群里各报一次。
      const after = isInstance && cls ? instancesOf(wizards, cls.id) : (wizards.get(target) ? [wizards.get(target)!] : []);
      after.forEach((w) => {
        const prev = was.get(w.target) ?? "";
        if (asked || description) {
          postRoster(baseOfKey(w.target), [w.target], prev && prev !== w.name
            ? { op: "renamed", name: w.name, was: prev, ...(description ? { job: description } : {}) }
            : { op: "job", name: w.name, job: description }, subjectOf(wizards.get(w.target)));
        }
        if (asked) void m.retitlePane(w.target);
      });
      // 同上: 同群的知道新名字还不够, 它自己的宪章也写着旧名。
      if (asked && name !== before) recharter(after.map((w) => w.target));
      const instances = isInstance && cls ? after : [];
      // 领主名 (不是分身名 X-N): 响应与 note 都按绑定/寻址用的那个名字说话。
      const className = isInstance && cls ? (wizards.classes?.get(cls.id)?.name ?? cls.name) : "";
      // 「已被占用」按落定名判定: 分身落定的是领主名, 不是 <领主名>-<序号> (后者比出来永远不等)。
      const notice = renameNotice(asked, className || name);
      json(res, 200, {
        ok: true,
        ...me,
        ...(notice ? { renamed: notice } : {}),
        ...(isInstance && cls
          ? {
            class: { was: cls.name, name: className, instances: instances.map((w) => w.name) },
            note: `领主 ${cls.name} → ${className}, ${instances.length} 个分身: ${instances.map((w) => w.name).join(", ")}`,
          }
          : {}),
      });
    });

    // 名册是**索引**, 不是转储: 这台机器上现在有 300+ 个会话, 整表吐出来是三万
    // token —— 一个 wizard 每次想找人都付这个价, 等于找不到人。所以服务端过滤
    // (名字/职责/工作区/聊天/死活), 并且默认只给最相关的一页, 同时回 total 让
    // 调用方知道自己看的是不是全部。
    const rosterFilters = (b: { query?: string; chat?: string; cwd?: string; alive?: boolean }) => {
      const q = (b.query ?? "").trim().toLowerCase();
      const chat = (b.chat ?? "").trim().toLowerCase();
      const cwd = (b.cwd ?? "").trim().toLowerCase();
      return (w: { name: string; address: string; description: string; expertise?: string; cwd: string; chat: string; target: string; alive: boolean; remote?: { rooms: readonly string[] } }): boolean =>
        (!q || [w.name, w.address, w.description, w.expertise, w.target].some((f) => (f ?? "").toLowerCase().includes(q))) &&
        // 远端成员没有 home 聊天: 坐在被问的聊天的 room 里就算这个聊天的。
        (!chat || (w.chat ?? "").toLowerCase() === chat || (w.target ?? "").toLowerCase().includes(chat) || !!w.remote?.rooms.some((r) => r.toLowerCase() === chat)) &&
        (!cwd || (w.cwd ?? "").toLowerCase().includes(cwd)) &&
        (b.alive !== true || w.alive);
    };

    http.register("POST /wizard/roster", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const b = body as { query?: string; chat?: string; cwd?: string; alive?: boolean; limit?: number; scope?: "chat" | "all"; classes?: boolean };
      // classes 视图: 领主目录 (领主名 · 工作区 · 简述 · 已有分身), 不走金字塔 —— 绑领主的人 / 领主要的是领主名。
      if (b.classes) {
        const cs = guideCandidatesOf(wizards.classes?.all() ?? []);
        const idOf = new Map((wizards.classes?.all() ?? []).map((c) => [c.name, c.id] as const));
        const withInstances = cs.map((c) => ({
          ...c,
          instances: wizards.all().filter((w) => w.identity === idOf.get(c.name) && w.name).map((w) => w.name).sort(),
        }));
        json(res, 200, { ok: true, layer: "classes", total: cs.length, matched: cs.length, text: renderClassCatalog(withInstances) });
        return;
      }
      const all = await rosterOf(self);
      const hit = all.filter(rosterFilters(b));
      // ── v3 §4 金字塔: L0 在场 (默认) / L1 本群 (chat) / L2 组团 (scope:"all"); ctx 超线强制降级 L0。
      const info = m.sessionInfo(self);
      const model = info?.jsonlPath ? lastModel(info.jsonlPath) : info?.model ?? "";
      const degraded = (info?.contextTokens ?? 0) >= handoffAt(model);
      const selfBase = baseOfKey(self);
      const stewardTarget = stewardRoute(cfg, wizards, selfBase, (t) => ((c) => c.runningCwd || c.defaultCwd)(m.getCwd(t))).target;
      // 「最近」与模型都从 transcript 读, 而且只为列出来的这一页读: 摘要用不指代任何人
      // 的箭头 (读名册的是另一个 wizard), 模型取它真正跑的那个 —— 绑定里的 model 只在
      // 有人显式选过时才有。
      // room 模型: 「欠着」= 它名下的 open duty (跨 room 现算)。
      const dutiesOf = (target: string): string => {
        const uid = wizards.get(target)?.uid;
        if (!uid) return "";
        return heldDuties({ kind: "wizard", id: uid }).map(dutyLine).join(" · ");
      };
      // 惰性: 这几项都要读 transcript 尾巴 (同步), 而渲染只会碰最终列出来的那几行 —— L0 最多 10 行且不带摘要,
      // L2 一个都不碰, L1 至多 40 行。以前对全机几百行各读一遍 (本机 3.4s 堵死事件循环)。getter 只在
      // 被读到时算一次; 读过的文件还有 peers.ts 的 stat 缓存兜着。
      const once = <T,>(f: () => T): (() => T) => { let done = false; let v: T; return () => (done ? v : ((done = true), (v = f()))); };
      const enrich = (r: (typeof all)[number]) => {
        const duty = once(() => dutiesOf(r.target));
        const model = once(() => r.model || (r.jsonlPath ? lastModel(r.jsonlPath) : ""));
        const summary = once(() => (r.jsonlPath ? lastExchange(r.jsonlPath, 80) : ""));
        const contextTokens = once(() => (r.jsonlPath ? lastContextTokens(r.jsonlPath) : 0));
        return {
          ...r,
          get duty() { return duty(); },
          get model() { return model(); },
          get summary() { return summary(); },
          get contextTokens() { return contextTokens(); },
        };
      };
      const census = rosterCensus(all);
      const now = Date.now();
      // ctx 超线只挡「全机 / 全团」的大表; 显式 chat 收窄到本群 (L1, ≤40 行) 照旧给 —— 降级行自己
      // 就写着「query/chat 收窄」, 不能反过来把收窄也压回 L0 (2026-12-04: perceptron 查本帖成员被
      // 压成空 L0, 连本 room 的 host 都看不见, 只能猜别的帖的分身名, 全被拒 → 空判决)。
      const chatWanted = (b.chat ?? "").trim().toLowerCase();
      const layer = rosterLayerOf(b, degraded);
      // miss 提示: 按名字问了一个、本群在场名单里没有 —— 全机找得到就给升级提示。
      const missHint = b.query && layer === "L0" && !hit.some((r) => r.self || baseOfKey(r.target) === selfBase)
        ? `「${b.query}」不在本群在场名单 — 全机命中 ${hit.length} 个: wizard_roster({query}) 看全机命中, {scope:"all"} 看分群概览`
        : undefined;
      const degradedLine = degraded
        ? `ctx ${Math.round((info?.contextTokens ?? 0) / 1000)}k 已到交接线 (${Math.round(handoffAt(model) / 1000)}k) — 只列在场; query/chat 收窄或 peek_peer 单查`
        : undefined;
      if (layer === "L0") {
        const text = rosterL0(hit.map(enrich), { base: selfBase, stewardTarget, now, home: homedir(), census, ...(missHint ? { missHint } : {}), ...(degradedLine ? { degraded: degradedLine } : {}) });
        json(res, 200, { ok: true, layer, total: all.length, matched: hit.length, text });
        return;
      }
      if (layer === "L1") {
        // chat 过滤已把 hit 收到那一个聊天; base 优先取「正好是问的那个聊天」的那条 (topic room 里
        // 也坐着频道的 perceptron, hit[0] 可能是频道那侧的行 —— 按它取 base 会把本 room 的成员全滤掉)。
        const chatBase = chatWanted ? hit.find((r) => baseOfKey(r.target).toLowerCase() === chatWanted) : undefined;
        const base = chatBase ? baseOfKey(chatBase.target) : hit[0] ? baseOfKey(hit[0].target) : selfBase;
        const text = rosterL1(hit.map(enrich), { base, now, home: homedir() });
        json(res, 200, { ok: true, layer, total: all.length, matched: hit.length, text });
        return;
      }
      const text = rosterL2(hit.map(enrich), { base: selfBase, now });
      json(res, 200, { ok: true, layer, total: all.length, matched: hit.length, text });
    });

    // 领主分派前的候选表: 事实在这里算 (交集、读过的文件、ctx), 权衡留给领主。
    // 只为活着的读 transcript —— 冷的没有 jsonl 可读, 靠职责命中进表。
    /** 候选的原料: 除自己之外每个 wizard 的上下文事实 (文件集 / 最近的话 / ctx / 缓存 TTL)。
     *  `keep` 在读 transcript **之前**收窄: 每行要扫几 MB 尾巴, 全机几百个绑定读一遍是秒级 ——
     *  调用方只要活着的那几个时, 别替死掉的 pane 付这笔。 */
    const occupyingDuties = (target: string): string[] => {
      const uid = wizards.get(target)?.uid;
      if (!uid) return [];
      const who: Who = { kind: "wizard", id: uid };
      return heldDuties(who).filter((d) => occupies(d, who)).map(dutyLine);
    };
    const routeRowsOf = async (self: string, keep: (r: { alive: boolean; target: string }) => boolean = () => true): Promise<(RouteRow & { target: string })[]> => {
      const roster = await rosterOf(self);
      return roster
        .filter((r) => !r.self && keep(r))
        .map((r) => {
          const live = r.jsonlPath ? r.jsonlPath : "";
          const ttl = live ? cacheTtlSec(live) : 0;
          const materials = live ? contextMaterials(live) : [];
          return {
            ...r,
            lead: wizards.get(r.target)?.lead === true,
            duties: occupyingDuties(r.target),
            contextTokens: live ? lastContextTokens(live) : 0,
            ...(ttl ? { cacheTtlMs: ttl * 1000 } : {}),
            ...(live ? { cacheAt: cacheTouchMs(live) } : {}),
            sessionId: m.sessionInfo(r.target)?.sessionId,
            birthToken: wizards.get(r.target)?.birthToken,
            model: live ? lastModel(live) || r.model : r.model,
            materials,
            files: [...new Set(materials.filter((m) => m.confirmed && m.kind === "read").map((m) => m.path))],
            asks: live ? recentAsks(live, 12) : [],
            summary: live ? lastExchange(live, 80) : "",
          };
        });
    };
    const autoRouteRowsOf = async (self: string, tier: TierName) => {
      const pick = pickTier(cfg, tier, {});
      const budgetModel = (tier === "mini" || tier === "light") && pick.ok ? pick.model : undefined;
      return (await routeRowsOf(self, (r) => r.alive && !!tagOfKey(r.target)))
        .map((r) => ({ ...r, ...(budgetModel ? { budgetModel } : {}) }));
    };
    http.register("POST /wizard/route", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const b = body as { task?: string; cwd?: string; limit?: number; tier?: string; force?: boolean };
      const task = (b.task ?? "").trim();
      if (!task) { json(res, 400, { ok: false, reason: "task is required" }); return; }
      const limit = Math.min(Math.max(Number(b.limit ?? 5) || 5, 1), 20);
      const tierArg = (b.tier ?? "").trim();
      if (tierArg && !TIERS.includes(tierArg as TierName)) { json(res, 400, { ok: false, reason: `unknown tier: ${tierArg}` }); return; }
      const tier = (tierArg || tierFor(task, false)) as TierName;
      const force = b.force === true;
      const rows = await autoRouteRowsOf(self, tier);
      const now = Date.now();
      const cands = rankCandidates(task, (b.cwd ?? "").trim() || m.getCwd(self).runningCwd, rows, { now, ttlMs: CACHE_TTL_FALLBACK_SEC * 1000 });
      const decision = decide(task, cands, now, CACHE_TTL_FALLBACK_SEC * 1000, force, tier);
      json(res, 200, { ok: true, decision: decision.kind, reason: decision.why, tier, signals: signalReasons(task, false), diagnostics: routeDiagnostics(task, cands, now, CACHE_TTL_FALLBACK_SEC * 1000, force, tier), text: `${cands.length > limit ? `共 ${cands.length} 个候选, 展示 ${limit} 个; diagnostics 保留全量。\n` : ""}${renderCandidates(task, cands.slice(0, limit), now, CACHE_TTL_FALLBACK_SEC * 1000, homedir(), { tier, force })}` });
    });

    // 派活收成一步 (见 route.decide): 查候选 → 过成本门控 → 转给已有的或按档白板 spawn →
    // chat_ask 投出去, 回决定与理由。默认决定由守护进程算; 领主不同意就 `to` 点名、
    // `force` 越过冷门控、`spawn:true` 硬要新的 —— 推翻要显式说。
    /** dispatch 回包的 reason: 投成了是选人理由; 投递 / 起 wizard 失败时 reason 必须是真实错误,
     *  选人理由降到 why —— 否则「你要了新的」会盖掉 bearAs / tell 的失败原因。 */
    const dispatchReason = (ok: boolean, real: unknown, why: string): { reason: string; why?: string } =>
      ok ? { reason: why } : { reason: String(real ?? "delivery failed (no reason)"), why };
    http.register("POST /dispatch", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "chat_ask / spawn")) return;
      if (refuseGuide(res, self, "chat_ask / spawn")) return;
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      if (Object.prototype.hasOwnProperty.call(body, "cli")) { json(res, 400, { ok: false, reason: "cli is unsupported; dispatch uses the configured backend" }); return; }
      const retiredField = retiredOrchestrationField(body);
      if (retiredField) { json(res, 400, { ok: false, reason: retiredFieldReason(retiredField) }); return; }
      const b = body as { task?: string; taskFile?: string; params?: Record<string, string>; name?: string; description?: string; tier?: string; to?: string; force?: boolean; lead?: boolean; spawn?: boolean; public?: boolean; dryRun?: boolean; criteria?: string; return?: string; for?: string; join?: { chat?: string; mode?: string } };
      // 模板展开 (§6/§8) 必须发生在一切副作用之前 —— 选人、开根单、bearAs 全在后面:
      // 失败 400, 不留孤儿 wizard、不开路由行。taskFile 单独成立 (task 不必陪跑);
      // 选人/选档/description 用的摘要从展开文本 (或 params.header) 派生, 投递的是全文。
      let task = (b.task ?? "").toString().trim();
      let text = task;
      if ((b.taskFile ?? "") !== "") {
        let expanded: ExpandedTask;
        try { expanded = await expandTask({ taskFile: b.taskFile!, params: b.params ?? {} }, { baseDir: m.getCwd(self).runningCwd || m.getCwd(self).defaultCwd || process.cwd() }); }
        catch (e) { json(res, 400, { ok: false, reason: e instanceof TemplateError ? e.message : `template expansion failed: ${errText(e)}` }); return; }
        text = expanded.text;
        task = clipLine((b.params?.header ?? "").toString().trim() || expanded.text, 120);
      }
      if (!text.trim()) { json(res, 400, { ok: false, reason: "task is required" }); return; }
      // room 模型 (契约 §3): delegate 的产出 = 一条 chat_ask (kind:"task"), 结论只能
      // chat_reply 交代; return/public/rejoin 参数位已退役。
      const lead = b.lead === true;
      const force = b.force === true;
      const to = (b.to ?? "").toString().trim();
      const now = Date.now();
      const ttlMs = CACHE_TTL_FALLBACK_SEC * 1000;
      // 占用保护由 decide 统一判断, 留在候选表里说明为什么不能自动复用。
      // 显式 to 保留人为选定; force 只影响成本门, 不绕 lead/工单/连续性保护。
      const tierArg = (b.tier ?? "").toString().trim();
      if (tierArg && !TIERS.includes(tierArg as TierName)) { json(res, 400, { ok: false, reason: `unknown tier: ${tierArg}` }); return; }
      const taskTier = (tierArg || tierFor(task, lead)) as TierName;
      const pool = to || b.spawn || lead ? [] : await autoRouteRowsOf(self, taskTier);
      const cands = rankCandidates(task, m.getCwd(self).runningCwd, pool, { now, ttlMs });
      let d: { kind: "existing"; why: string; row?: RouteRow } | { kind: "spawn"; why: string } = to ? { kind: "existing" as const, why: `你点名了 ${to}` }
        : b.spawn ? { kind: "spawn" as const, why: "你要了新的" }
          : lead ? { kind: "spawn" as const, why: "复杂活: 白板起一个 hard 档的 lead, 由它组队" }
            : decide(task, cands, now, ttlMs, force, taskTier);
      const diagnostics = { ...routeDiagnostics(task, cands, now, ttlMs, force, taskTier), deliveryFallback: "" };
      const shown = cands.map((e) => `${e.row.address || e.row.name}${e.row.busy ? " 忙" : ""}`);
      if (b.dryRun) {
        json(res, 200, { ok: true, dryRun: true, diagnostics, signals: signalReasons(task, lead), decision: d.kind, reason: d.why, ...(d.kind === "existing" ? { name: to || (d.kind === "existing" && d.row ? d.row.address || d.row.name : "") } : { tier: taskTier }), ...(shown.length ? { candidates: shown } : {}) });
        return;
      }
      // 缺省 for 多候选歧义要在选人 / 生人之前拒派, 不留孤儿成员。
      const mePre = roomSelfOf(self);
      if (mePre) {
        const fr = hub.resolveForEx(mePre.id, (b.for ?? "").toString());
        if (fr.error) { json(res, 409, { ok: false, reason: fr.error }); return; }
      }
      // room? 给了: 在选人 / 生人之前验 room 目标, 不合法直接 4xx, 不生 wizard。
      const delegateRoom = ((b as { room?: string }).room ?? "").toString().trim();
      if (delegateRoom) {
        const chk = checkRoomArg(self, delegateRoom);
        if (!chk.ok) { json(res, chk.status, { ok: false, reason: chk.reason }); return; }
      }
      /** 投递 = hub.append 一条 task 行; room 按 room?/缺省规则落 (D-1)。 */
      const deliverTask = async (name: string): Promise<{ status: number; body: Record<string, unknown> }> => {
        const me = roomSelfOf(self);
        if (!me) return { status: 400, body: { ok: false, reason: "caller 不在名册上, 没有 uid" } };
        const who = whoRefOf(name);
        if (!who || who.kind !== "wizard") return { status: 400, body: { ok: false, reason: "认不出执行者: " + name } };
        const roomArg = ((b as { room?: string }).room ?? "").toString().trim();
        const target = roomTargetOf(me, [who], roomArg);
        if (target.error || !target.room) return { status: target.status ?? 400, body: { ok: false, reason: target.error ?? target.reason ?? "" } };
        // lead 的层级规矩随正文带 (宪章是出生快照, 打法只这一件活用得上)。
        const body2 = lead ? text + "\n\n" + renderReminder({ corps: "lead" }, wizards.byUid(who.id)?.lead ? renderLeadPlaybook() : renderLead()) : text;
        const { for: forOf, note: forNote, error: forError } = hub.resolveForEx(me.id, (b.for ?? "").toString());
        if (forError) return { status: 409, body: { ok: false, reason: forError } };
        const draft = { author: me, kind: "task" as const, text: body2, to: [who], origin: "tool" as const,
          ...(forOf ? { for: forOf } : {}) };
        // room? 给了: 先入座再 append (judge 要求 to 是成员); 没给: 落点本来就接得住 (dm / 缺省 room)。
        const placed = roomArg
          ? seatThenAppend(target.room, () => joinRoomSpawn(self, roomArg, name), (r) => hub.append(r, draft))
          : ((v) => (v.ok ? { ok: true as const, verdict: v } : { ok: false as const, status: v.status, reason: v.reason }))(hub.append(target.room, draft));
        if (!placed.ok) return { status: placed.status, body: { ok: false, reason: placed.reason } };
        const v = placed.verdict;
        return { status: 200, body: { ok: true, room: v.row.room, id: v.row.id, event: v.row.id, name: peerAddress(cfg, wizards.byUid(who.id)?.target ?? who.id), queued: true,
          ...(forNote ? { forNote } : {}),
          receipt: "已持久化排队; 结论经 chat_reply({re, text, status}) 交代" } };
      };
      if (d.kind === "existing" && !to && d.row?.target) {
        const idle = await m.idleNow(d.row.target);
        if (!idle) {
          diagnostics.deliveryFallback = "candidate became busy";
          d = { kind: "spawn", why: `${d.why}; 投递前复核退回 (candidate became busy), 白板 spawn` };
        }
      }
      if (d.kind === "existing") {
        const name = to || (d.kind === "existing" && d.row ? d.row.address || d.row.name : "");
        const r = resolvePeer(self, name);
        if (!r.ok) { json(res, r.status, { ok: false, reason: r.reason, ...(r.candidates?.length ? { candidates: r.candidates } : {}) }); return; }
        // 旧 delegate 入口 (别名期): 点名 / 自动选中的现有成员同样过冷唤醒门; force 本来就是这里的「越过冷门控」。
        if (refuseColdWake(res, coldWakeGate(((u) => (u && u !== mePre?.id ? [u] : []))(wizards.get(r.target)?.uid), force))) return;
        const t = await deliverTask(name);
        if (lead && t.status === 200) wizards.upsert(r.target, { lead: true,
          leadOf: [...(wizards.get(r.target)?.leadOf ?? []), String(t.body.id)] });
        json(res, t.status, { ...t.body, diagnostics, signals: signalReasons(task, lead), decision: "existing", ...dispatchReason(t.status === 200, t.body.reason, d.why), ...(shown.length ? { candidates: shown } : {}) });
        return;
      }
      const name = (b.name ?? "").toString().trim();
      const description = (b.description ?? "").toString().trim() || clipLine(task, 120);
      // 空 name 交给 bearAs / claimSlot 按持久序号自动取名避重, 不当作显式点名复用旧记录。
      const tier = taskTier;
      const born = await bearAs(self, { inherit: false, name, description, tier, ...(lead ? { lead: true } : {}) } as PeerBody);
      if (born.status !== 200) { json(res, born.status, { ...born.body, diagnostics, decision: "spawn", ...dispatchReason(false, born.body.reason, d.why) }); return; }
      const t = await deliverTask(String(born.body.name ?? ""));
      // 派不出去 (入座 / append 失败): 别留没活的孤儿 —— 走 stop_wizard end 同一条回收路径。
      if (t.status !== 200 && typeof born.body.target === "string") {
        const orphan = born.body.target;
        const killed = await m.killPane(orphan).catch(() => ({ ok: false }));
        const forgotten = forgetWizard(orphan);
        log.warn({ orphan, killed: killed.ok, forgotten, reason: t.body.reason }, "delegate: 派活失败, 回收刚生的成员");
      }
      json(res, t.status, {
        ...t.body,
        decision: "spawn",
        signals: signalReasons(task, lead),
        ...dispatchReason(t.status === 200, t.body.reason, d.why),
        tier,
        ...(born.body.model ? { model: born.body.model } : {}),
        ...(born.body.effort ? { effort: born.body.effort } : {}),
        ...(shown.length ? { candidates: shown } : {}),
      });
    });


    // 记忆三种作用域: self 跟着自己 (wizards.json), 直写; chat / workspace 是共享的 md,
    // 每个在那个群 / 那个目录出生的 wizard 都会读到 —— 它们只收提议, 由整理者合并
    // (见 wizard-memory.ts / memory-steward.ts)。
    http.register("POST /wizard/remember", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "wizard_remember")) return;
      if (refuseReception(res, "POST /wizard/remember", self, { scope: String((body as { scope?: unknown }).scope ?? "self") })) return;
      const b = body as { note?: string; forget?: string; scope?: string };
      const note = (b.note ?? "").toString().trim();
      const forget = (b.forget ?? "").toString().trim();
      const scope = (b.scope ?? "self").toString();
      if (scope === "class") {
        // 领主公告: 不进收件箱、不等整理者 —— 写进领主账本, 兄弟分身下一次注入就带上。
        if (!note) { json(res, 400, { ok: false, reason: "scope=class 要给 note (公告正文); 公告 7 天后自动过期, 不支持 forget" }); return; }
        const posted = bulletins.post(self, selfAddress(self).replace(/^\./, ""), note);
        if (!posted) { json(res, 400, { ok: false, reason: "你不是分身, 没有同领主的分身可发公告; 要群 / 仓共享用 scope=chat / workspace" }); return; }
        json(res, 200, { ok: true, scope, seq: posted.seq, hint: "已发到本领主公告栏: 该领主的其他分身下一条消息随尾巴收到, 新会话随头一条消息收到; 7 天后过期" });
        return;
      }
      if (scope === "chat" || scope === "workspace") {
        const key = scope === "chat" ? baseOfKey(self) : memoryCwdOf(self);
        if (!key) { json(res, 400, { ok: false, reason: "这个成员没有工作区, 记不了 workspace 记忆" }); return; }
        if (!note && !forget) { json(res, 400, { ok: false, reason: "note 和 forget 至少给一个" }); return; }
        const path = memoryPath(cfg.daemon.stateDir, scope as MemoryScope, key);
        const queued = proposeMemory(inboxPath(cfg.daemon.stateDir, scope as MemoryScope, key), {
          at: Date.now(),
          by: selfAddress(self),
          ...(scope === "workspace" ? { cwd: key } : {}),
          ...(note ? { note } : {}),
          ...(forget ? { forget } : {}),
        });
        if (!queued) { json(res, 500, { ok: false, reason: "提议没写进收件箱" }); return; }
        // 不回全文: 每提一条就把整份 md 吐回上下文, 连交几条就是几倍的 token。
        // forget 是子串, 回它此刻命中几行 —— 0 行就是写错了, 当场能改。
        const lines = readMemory(path).split("\n").filter((l) => l.trim());
        json(res, 200, {
          ok: true, scope, queued, file: path, lines: lines.length,
          ...(forget ? { forgetHits: lines.filter((l) => l.includes(forget)).length } : {}),
          hint: "已提交给记忆整理者, 下一轮整理 (半小时内) 合并进 file; 此后出生的成员才读得到",
        });
        return;
      }
      const cur = wizards.get(self)?.memory ?? [];
      // 忘记按子串匹配: 模型记不住自己当初一字不差写了什么, 但记得大意。
      const next = forget ? cur.filter((x) => !x.includes(forget)) : cur;
      // 先截再比: 注册表存的是截到 NOTE_MAX 的那版, 拿原文比就永远去不了重。
      const n = note.slice(0, NOTE_MAX);
      const want = n ? [...next.filter((x) => x !== n), n] : next;
      // 满额时注册表从最旧的挤掉 —— 挤掉的、截短的都要明说, 不让它以为全记住了。
      const dropped = want.slice(0, Math.max(0, want.length - MEMORY_MAX));
      const { memory } = wizards.upsertIdentity(self, { memory: want });
      json(res, 200, {
        ok: true, scope: "self", count: memory.length, added: !!note, forgotten: cur.length - next.length,
        ...(dropped.length ? { dropped, hint: `self 记忆满 ${MEMORY_MAX} 条, 最旧的 ${dropped.length} 条被挤掉了 (见 dropped); 还要的话 forget 掉不重要的再记回来, 或合并成一条` } : {}),
        ...(note.length > NOTE_MAX ? { truncated: `这条超过 ${NOTE_MAX} 字, 只记下了前 ${NOTE_MAX} 字` } : {}),
      });
    });

    // 生克隆。默认 fork 调用方此刻的上下文 —— 这是"先把公共材料读进来, 再分出 N
    // 个干活的"之所以省事的原因: 材料只读一遍, 却进了 N 份上下文。
    /** spawn_wizard / clone_wizard 的本体 —— HTTP 路由与 dispatch 共用。 */
    const bearAs = async (self: string, body: PeerBody): Promise<Reply> => {
      const retiredField = retiredOrchestrationField(body);
      if (retiredField) return { status: 400, body: { ok: false, reason: retiredFieldReason(retiredField) } };
      // 出生投递 (下方 acceptPeerDispatch) 不经 tellPeerAsInner 的模板展开入口 ——
      // 第一期不接 taskFile; MCP 层已拦, 这里也拒绝直连 HTTP 请求: 显式 400,
      // 不让调用方以为模板生效了而实际投出去的是空正文。
      if ((body as { taskFile?: string }).taskFile !== undefined)
        return { status: 400, body: { ok: false, reason: "taskFile not supported on spawn; 把正文写进 text" } };
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) return { status: 400, body: { ok: false, reason: addressError } };
      if (Object.prototype.hasOwnProperty.call(body, "cli"))
        return { status: 400, body: { ok: false, reason: "cli is unsupported; spawn and clone use the configured backend" } };
      const b = body as { name?: string; description?: string; inherit?: boolean; from?: string; cwd?: string; chat?: string; model?: string; effort?: string; tier?: string; task?: string; lead?: boolean; room?: string; for?: string; forward?: string[] | string };
      // room? 给了: 生之前先验 (认得出 + 调用方是成员), 不合法回 4xx, 不留孤儿。
      const roomArg = (b.room ?? "").toString().trim();
      let roomDest: string | undefined;
      if (roomArg) {
        const chk = checkRoomArg(self, roomArg);
        if (!chk.ok) return { status: chk.status, body: { ok: false, reason: chk.reason } };
        roomDest = chk.room;
      }
      const askedEffort = parseEffort(b.effort);
      if (b.effort !== undefined && !askedEffort) { return { status: 400, body: { ok: false, reason: `effort 只有这几档: ${EFFORTS.join(" / ")}` } }; }
      const task = (b.task ?? "").toString().trim();
      // 出生即派活的 forward: 与 /room/ask 同一个 judgeDispatchForward, 在生之前验 (拒了不留半截成员)。
      // 落点 = room? 给的那个, 否则是新生者的 dm (不是绑定 room, 不限源)。
      let fwdIds: string[] = [];
      if (idList(b.forward).length) {
        if (!task) return { status: 400, body: { ok: false, reason: "forward 要配 text: 正文写目标 / 验收, 原话交给 forward" } };
        const me0 = roomSelfOf(self);
        if (!me0) return { status: 400, body: { ok: false, reason: "caller 不在名册上, 没有 uid" } };
        const refs = expandMsgRefs(self, idList(b.forward));
        if (refs.error) return { status: 400, body: { ok: false, reason: refs.error } };
        const fv = judgeDispatchForward({ by: me0, target: roomDest ?? "dm:", ids: refs.ids!, locate: locateMsg });
        if (!fv.ok) return { status: fv.status, body: { ok: false, reason: fv.reason } };
        fwdIds = fv.rows.map((l) => l.row.id);
      }
      // 出生即派活: 缺省 for 的解析必须在建身份 / 起 pane / 写账本之前完成 —— 多候选歧义直接 409 拒派, 不留半截成员。
      let preFor: { for?: string; note?: string } = {};
      if (task) {
        const me0 = roomSelfOf(self);
        if (me0) {
          const fr = hub.resolveForEx(me0.id, (b.for ?? "").toString());
          if (fr.error) return { status: 409, body: { ok: false, reason: fr.error } };
          preFor = fr;
        }
      }
      // `inherit` 没有默认值 —— 继承与否是两种完全不同的克隆 (一种开局就带着你
      // 读过的一切, 另一种白纸一张), 猜错了要么白烧一份上下文, 要么让它从零重读。
      // 逼调用方每次自己说。
      if (typeof b.inherit !== "boolean") {
        return { status: 400, body: { ok: false, reason: "inherit 必填: true = fork 你此刻的上下文 (它开局就有你读过的材料, 必须留在同一个 cwd); false = 空白克隆, 只继承身份" } };
      }
      const inherit = b.inherit;
      // 克隆的源头: 默认是调用方自己; `from` 点名就 fork 那个 wizard 此刻的上下文。
      // 克隆始终归调用方管理 (parent = self), 只有上下文可以来自别处。
      // 空串不能交给 resolvePeer —— 那是「本聊天的默认 wizard」, 不是「我自己」。
      const fromAddr = (b.from ?? "").toString().trim();
      if (fromAddr && !inherit) {
        return { status: 400, body: { ok: false, reason: "from 只对克隆有意义 —— 白板生出来的成员不带任何人的上下文" } };
      }
      const fromR = fromAddr ? resolvePeer(self, fromAddr) : { ok: true as const, target: self };
      if (!fromR.ok) { return { status: fromR.status, body: { ok: false, reason: fromR.reason, ...(fromR.candidates ? { candidates: fromR.candidates } : {}) } }; }
      const source = fromR.target;
      // fork 别人的上下文 (连带它的记忆) = 读走它读过的一切: 与打断同一道主人闸。
      const forkRefusal = source !== self ? driveRefusalOf(self, source) : "";
      if (forkRefusal) return { status: 403, body: { ok: false, reason: forkRefusal } };
      const sourceInfo = m.sessionInfo(source);
      // 显式 cwd 优先; 省略时 clone 跟来源同 cwd (fork 必须同目录), 白板 spawn 跟随调用方工作区。
      const spawnCwd = resolveSpawnCwd({
        explicit: (b.cwd ?? "").toString(),
        inherit,
        sourceCwd: sourceInfo?.cwd,
        callerCwd: m.getCwd(self).runningCwd,
      });
      const forkBackend = inherit && sourceInfo && existsSync(sourceInfo.jsonlPath)
        && (!spawnCwd || expandHome(spawnCwd) === sourceInfo.cwd) ? sourceInfo.cli : undefined;
      // 继承上下文的克隆 (哪怕 fork 退化) 留在来源后端; 只有白板成员才让档位的 `cli` 字段改道。
      const pick = pickTier(cfg, b.tier, { model: b.model, effort: askedEffort }, forkBackend ?? (inherit ? sourceInfo?.cli : undefined));
      if (!pick.ok) return { status: 400, body: pick };
      const effort = pick.effort;
      // 别人的会话 fork 不出来就是失败, 不能像克隆自己那样悄悄退化成白板 —— 调用方
      // 要的恰恰是它的上下文, 给一张白纸等于答非所问。
      if (source !== self && !sourceInfo?.sessionId) {
        return { status: 409, body: { ok: false, reason: `${displayName(source)} 没有可 fork 的会话 (还没说过话, 或绑定已失效)` } };
      }
      const wantChat = (b.chat ?? "").toString().trim();
      const base = (wantChat ? chatBaseOf(cfg, wantChat) : baseOfKey(self));
      if (!base) {
        return { status: 404, body: {
          ok: false,
          reason: `unknown chat '${wantChat}' — 只有起过名字的聊天能被指名; 让那边先 /name`,
          candidates: chatNamesFor(self),
        } };
      }
      // 内存闸放在占名字之前: 拒了就什么都没留下 (没有半生的身份、没有空 pane)。无 swap 的
      // 小机上再起一个 CLI 会让整机抖动到事件循环停摆, 调用方只会看到一个迟到几分钟的 MCP 超时。
      const short = memShortfall(cfg.wrc.memoryGuard.spawnMinMb, memAvailableMb());
      if (short) {
        log.warn({ self, ...short }, "spawn refused: low host memory");
        return { status: 503, body: { ok: false, reason: `主机可用内存只剩 ${short.availMb} MB (< ${short.floorMb} MB, wrc.memoryGuard.spawnMinMb), 再起一个 CLI 会把机器推进抖动 —— 先 stop_wizard 收掉用不着的克隆, 或把活派给已有的成员` } };
      }
      const askedName = String(b.name ?? "");
      // 主人盖章: parent 有主 → 继承; parent 无主 (如群管家) → 它这一轮的人类提问者 (谁要的它), 否则两个人都找群管家时所有执行者都归运营者。
      const askerWho = m.currentAsker(self)?.who;
      const birthOwner = stampOwner(owners.ownerOf(self), askerWho ? principalOf(askerWho) : undefined);
      const slotR = await claimSlot(base, askedName, (target) => {
        const record = target ? wizards.get(target) : undefined;
        return !record || record.parent === self;
      }, undefined, birthOwner);
      if (!slotR.ok) { return { status: slotR.status, body: slotR.body }; }
      const { target, name } = slotR;
      const releaseBirth = (): void => releaseSlot(slotR);
      const forkOf = inherit && source !== self ? source : undefined;
      // 先落身份再 spawn: 宪章是从注册表渲染出来的, 记录不在就渲染出一个无名克隆。
      if (!ownsSlot(slotR)) { releaseBirth(); return { status: 409, body: { ok: false, reason: "birth identity changed during spawn preparation" } }; }
      wizards.upsert(target, {
        description: (b.description ?? "").toString().trim(),
        parent: self,
        bornAt: Date.now(),
        clonedFrom: inherit ? sourceInfo?.sessionId ?? "" : "",
        ...(forkOf ? { forkOf } : {}),
        // fork 了上下文就一并继承 self 记忆: 系统提示不随 fork 走 (克隆拿的是自己的宪章),
        // 不拷的话它开局就没有, /clear 或交接重开后更是彻底没了。标上来源; 已经是继承来的不再套一层。
        ...(inherit ? { memory: (wizards.get(source)?.memory ?? []).map((x) => x.startsWith("(继承自 ") ? x : `(继承自 ${displayName(source)}) ${x}`) } : {}),
        tier: pick.tier,
        // 显式写 undefined: 复用的冷记录可能当过 lead / 被人结束过。
        lead: b.lead === true ? true : undefined,
        leadOf: undefined,
        endedAt: undefined,
        // 生完才清; 这个进程中途没了, 下次开机由 sweepUnborn 认出并收掉。
        spawning: BOOT_ID,
      });
      const charter = charterFor(target, { parent: self, forkOf, inherited: inherit, cli: pick.cli });
      // 先盖章再生: 分叉出来的 transcript 里躺着被克隆者的旧回复, 时刻早于这一枚章,
      // room 的交代才不会把它们当成克隆对这件活的答复。
      const birthGuard = (): boolean => ownsSlot(slotR);
      if (!birthGuard()) { releaseBirth(); return { status: 409, body: { ok: false, reason: "member identity or caller turn changed before spawn" } }; }
      const r = await m.cloneSession({
        guard: birthGuard,
        parent: source,
        target,
        windowName: name,
        cli: pick.cli,
        model: pick.model,
        effort,
        cwd: spawnCwd,
        systemPrompt: charter,
        inherit,
        // Fork initialization carries no task; actual work is durably accepted below.
      }).catch((e: unknown) => ({ ok: false as const, reason: `spawn threw: ${String(e)}`, inherited: false }));
      // 生不出来就回滚身份 —— 否则名字被一个永远没有会话的记录占住。
      if (!r.ok) {
        releaseBirth();
        return { status: 500, body: { ok: false, reason: r.reason } };
      }
      if (!ownsSlot(slotR)) return { status: 409, body: { ok: false, reason: "birth identity replaced during spawn" } };
      if (r.sessionId && charter?.trim()) recordCharter(target, charter, { parent: self, kind: inherit ? "clone" : "spawn", ...(forkOf ? { forkOf } : {}) }, r.sessionId);
      finishSlot(slotR);
      wizards.upsert(target, { clonedFrom: r.inherited ? sourceInfo?.sessionId ?? "" : "", ...(r.inherited ? {} : { forkOf: undefined }) });
      const kid = briefOf(self, target);
      // 出生不再发群气泡 (人要看的是结论, 不是谁生了谁 —— 过程在 rolepage 里);
      // 同群的 wizard 仍要知道群里多了一个成员。工单里的临时工连这条也省掉。
      postRoster(base, [target, self], {
        op: "born", name, by: displayName(self), clone: true,
        ...(r.inherited ? { ctx: forkOf ? displayName(forkOf) : displayName(self) } : {}),
        ...(kid.description ? { job: kid.description } : {}), cwd: r.cwd,
      }, subjectOf(wizards.get(target)));
      // 出生即派活 (契约 §3): 一条 task 行, 结论经 chat_reply 交代; room? 入座。
      const wantDispatch = !!task && birthGuard();
      let dispatched = false;
      let dispatchedEvent = "";
      let dispatchedRoom = "";
      let dispatchError = "";
      let dispatchForNote = "";
      if (wantDispatch) {
        const me = roomSelfOf(self);
        const who = wizards.get(target)?.uid;
        if (!me || !who) dispatchError = "caller / 新生者不在名册上, 没有 uid";
        else {
          const dest = roomTargetOf(me, [{ kind: "wizard", id: who }], roomArg || undefined);
          if (!dest.room) dispatchError = dest.error ?? dest.reason ?? "没有落点 room";
          else {
            const { for: forOf, note: forNote } = preFor;
            if (forNote) dispatchForNote = forNote;
            const draft = { author: me, kind: "task" as const,
              text: task + (b.lead === true ? "\n\n" + renderReminder({ corps: "lead" }, renderLeadPlaybook()) : ""),
              to: [{ kind: "wizard" as const, id: who }], origin: "tool" as const,
              ...((forOf) ? { for: forOf } : {}), ...(fwdIds.length ? { forward: fwdIds } : {}) };
            // room? 给了: 先入座再 append (judge 要求 to 是成员); append 被拒如实回 dispatched:false。
            const placed = roomArg
              ? seatThenAppend(dest.room, () => joinRoomSpawn(self, roomArg, name), (r) => hub.append(r, draft))
              : ((v) => (v.ok ? { ok: true as const, verdict: v } : { ok: false as const, status: v.status, reason: v.reason }))(hub.append(dest.room, draft));
            if (placed.ok) {
              const v = placed.verdict;
              dispatched = true; dispatchedEvent = v.row.id; dispatchedRoom = v.row.room;
              if (b.lead === true) wizards.upsert(target, { leadOf: [v.row.id] });
            } else dispatchError = placed.reason;
          }
        }
        if (dispatchError) log.warn({ self, target, room: roomArg, reason: dispatchError }, "spawn/clone: 出生即派活没落进 room");
      }
      return { status: 200, body: { ok: true, target, name, address: name, inherited: r.inherited, sessionId: r.sessionId, cwd: r.cwd, dispatched, queued: dispatched, ...(dispatchError ? { dispatchError } : {}), ...(dispatched ? { event: dispatchedEvent, ...(dispatchedRoom ? { room: dispatchedRoom } : {}) } : {}), ...(dispatched && dispatchForNote ? { forNote: dispatchForNote } : {}), ...(r.model ? { model: r.model } : {}), ...(r.modelWarning ? { modelWarning: r.modelWarning } : {}), ...(r.effort ? { effort: r.effort } : {}), ...(pick.tier ? { tier: pick.tier } : {}), via: pick.via } };
    };
    http.register("POST /wizard/clone", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "spawn")) return;
      if (refuseReception(res, "POST /wizard/clone", self, { inherit: !!(body as { inherit?: boolean }).inherit })) return;
      if (refuseGuide(res, self, "spawn")) return;
      const r = await bearAs(self, body);
      // room? 参数 (契约 §3): 出生落地即入座 (via spawn, 免审)。
      if (r.status === 200) joinRoomSpawn(self, (body as { room?: string }).room, String((r.body as { name?: string }).name ?? ""));
      const born = r.status === 200 ? wizards.get(String((r.body as { target?: string }).target ?? ""))?.uid : undefined;
      const advisory = born ? await startAdvisory([born], { countHeld: false, exclude: roomSelfOf(self)?.id ?? "" }) : undefined;
      json(res, r.status, advisory ? { ...r.body, advisory } : r.body);
    });

    // 收掉一个 wizard。interrupt = 打断它这一轮 (Esc); end = 结束它并回收 pane。
    // 自己终结自己是合法的 (克隆干完活自我了结), 代价是这次工具调用不会返回 ——
    // 回执只在 rolepage (生命周期事件不进群); 同群的 wizard 从名册增量里得知。
    /** 抹掉一个 wizard 身份。学徒 (§7) 永不可抹 —— 连续身份。 */
    const forgetWizard = (target: string): boolean => {
      if (isApprentice(wizards, target)) return false;
      leaveRooms(target, "分身结束"); // room: 名下未决 duty 落 canceled, 唤醒提问者
      wizards.drop(target);
      return true;
    };

    // perceptron 身份是 daemon 自建 (ensurePerceptron 写死 parent: undefined), 任一 wizard 可结束它 ——
    // 离场后下一条没点名的人话 ensurePerceptron 会按当前默认 CLI 懒建新 monitor, 无逃逸风险。
    // 首条 monitor 记录 (chat:…#monitor) 的 kind 仍是旧值 worker, 以 target 的 #monitor 标签一并认。
    const endableMonitor = (target: string, rec: WizardRecord | undefined): boolean =>
      rec?.kind === "monitor" || tagOfKey(target) === "monitor";

    http.register("POST /wizard/stop", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "stop_wizard")) return;
      if (refuseReception(res, "POST /wizard/stop", self, { targetName: stripSigil(String((body as { name?: unknown }).name ?? "")) })) return;
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      const b = body as { name?: string; mode?: string; forget?: boolean; turn?: string; force?: boolean };
      const r = resolvePeer(self, addrOf(b));
      // 远端成员: 下面「冷记录直接收」那条也不许走 (它的会话在节点上活着, 中枢收不了它)。
      if (!r.ok && r.remote) { json(res, r.status, { ok: false, reason: r.reason }); return; }
      // 有身份没会话 (冷记录 / 生到一半的僵尸): resolvePeer 够不着它, 但收它不需要
      // 会话 —— end 视为早已结束, forget 删掉记录、腾出名字。interrupt 无从谈起。
      const found = r.ok || r.candidates?.length ? undefined : wizards.byName(addrOf(b));
      const cold = found && !m.chatTargets(baseOfKey(found.target)).includes(found.target) ? found : undefined;
      if (cold && found?.kind === "apprentice") {
        json(res, 409, { ok: false, target: found.target, reason: "学徒是连续身份 (代表人, 每 bot 实例唯一), 不可结束或退役" });
        return;
      }
      if (cold && (b.mode ?? "end") === "end") {
        if (retiringWizardTargets.has(cold.target)) { json(res, 409, { ok: false, reason: "member retirement is already in progress" }); return; }
        retiringWizardTargets.add(cold.target);
        try {
        if (cold.target !== self && wizards.get(cold.target)?.parent !== self && !endableMonitor(cold.target, wizards.get(cold.target))) { json(res, 403, { ok: false, reason: "only the member itself or its direct parent may end it" }); return; }
        if (b.forget && childrenOf(wizards.all(), cold.target).length) { json(res, 409, { ok: false, reason: "end child members before forgetting their parent" }); return; }
        const forgotten = b.forget ? forgetWizard(cold.target) : false;
        if (b.forget && !forgotten) { json(res, 409, { ok: false, reason: "member retirement is blocked" }); return; }
        // 记录留着 = 「有过身份、被人明确结束」: 泵不许再替它冷启动 (room-hub 的 coldStart 判据)。
        if (!forgotten) {
          wizards.upsert(cold.target, { endedAt: Date.now() });
          // 名下的 duty 由 daemon 收掉 (leaveOps: 人问的转 host, 其余落 canceled 唤醒提问者) ——
          // 不离开 room 的话它们会一直开着: 泵投不进去 (endedAt 禁止重生), 提问方永远收到 undelivered。
          leaveRooms(cold.target, "分身结束");
        }
        json(res, 200, { ok: true, target: cold.target, name: cold.name, mode: "end", forgotten, note: "它本来就没有会话在跑" });
        return;
        } finally { retiringWizardTargets.delete(cold.target); }
      }
      if (!r.ok) { json(res, r.status, { ok: false, reason: r.reason, candidates: r.candidates }); return; }
      const { target } = r;
      const end = (b.mode ?? "end") === "end";
      // 学徒 (§7) 是连续身份: 不可结束/退役 (pane 死亡会自动同身份重生); 打断它这一轮 (interrupt) 照常。
      if (end && isApprentice(wizards, target)) {
        json(res, 409, { ok: false, target, reason: "学徒是连续身份 (代表人, 每 bot 实例唯一), 不可结束或退役; 要停它这一轮用 mode:'interrupt'" });
        return;
      }
      if (end && retiringWizardTargets.has(target)) { json(res, 409, { ok: false, reason: "member retirement is already in progress" }); return; }
      if (end) retiringWizardTargets.add(target);
      try {
      const victim = briefOf(self, target);
      // 当事人要在 forget 抹掉记录之前取 (见 subjectOf)。
      const victimRec = wizards.get(target);
      if (end && target !== self && victimRec?.parent !== self && !endableMonitor(target, victimRec)) { json(res, 403, { ok: false, reason: "only the member itself or its direct parent may end it" }); return; }
      if (end && b.forget && childrenOf(wizards.all(), target).length) { json(res, 409, { ok: false, reason: "end child members before forgetting their parent" }); return; }
      if (!end && target === self) { json(res, 400, { ok: false, reason: "打断自己没有意义 —— 你就是正在生成的那一个" }); return; }
      // 按件号撤回自己派的那一件 (room 模型): daemon 代写一条 canceled reply 关掉 duty,
      // 它此刻正在做的就是这件才按 Esc —— 被打断那一轮的其余 duty 不关 (§3b), 下次唤醒重投。
      const turnRef = expandMsgRefs(self, [(b.turn ?? "").toString().trim()]);
      if (turnRef.error) { json(res, 400, { ok: false, reason: turnRef.error }); return; }
      const turn = turnRef.ids![0] ?? "";
      if (!end && turn) {
        const roomId = roomStore.roomOfMsg(turn);
        const s = roomId ? roomState(roomId) : undefined;
        const meWho = roomSelfOf(self);
        const duty = s ? openDuties(s).find((d) => d.msg === turn) : undefined;
        if (!roomId || !s || !duty || !meWho || !sameWho(duty.asker, meWho)) {
          json(res, 404, { ok: false, reason: "你没有在等 " + (victim.name || target) + " 答 '" + turn + "' 这件 (已落定、消息 id 写错, 或不是你派的)" });
          return;
        }
        const v = hub.append(roomId, { author: DAEMON, kind: "reply", re: [turn],
          text: SYSTEM_HEAD + displayName(self) + " 撤回了这件", status: "canceled", statusGiven: true, origin: "daemon" });
        const busy = !(await m.idleNow(target));
        const esc = busy ? await m.interruptPane(target) : undefined;
        json(res, 200, {
          ok: true, target, name: victim.name, mode: "interrupt", turn, canceled: v.ok, interrupted: !!esc?.ok,
          ...(esc && !esc.ok ? { note: "这件已撤回, 但 Esc 没按成 (" + (esc.reason ?? "unknown") + "), 它这一轮可能还在跑" } : {}),
          ...(!busy ? { note: "它此刻没在做这件 —— 这件已撤回, 它之后也不会再被唤醒做它" } : {}),
        });
        return;
      }
      // 打断别人的成员 (end 上面已限自己 / 直接 parent; 带件号的撤回只认自己派的那件): 主人闸。
      const interruptRefusal = !end ? driveRefusalOf(self, target) : "";
      if (interruptRefusal) { json(res, 403, { ok: false, target, reason: interruptRefusal }); return; }
      // 不带件号的打断只按 Esc (I-1 语义): 它手上未结的 duty 不关, 下次唤醒按游标重投。
      const canceled = 0;
      const done = end ? await m.killPane(target) : await m.interruptPane(target, { teardown: true });
      if (!done.ok) { json(res, 502, { ok: false, target, reason: done.reason }); return; }
      if (wizards.get(target)?.birthToken !== victimRec?.birthToken) { json(res, 409, { ok: false, target, reason: "member identity changed during stop; identity cleanup withheld" }); return; }
      const forgotten = end && b.forget ? forgetWizard(target) : false;
      if (end && b.forget && !forgotten) { json(res, 409, { ok: false, target, reason: "member retirement is blocked" }); return; }
      // 记录留着 = 「被人明确结束」: endedAt 让泵的冷启动判据认出它 (不许自动重生)。
      if (end && !forgotten && wizards.get(target)) wizards.upsert(target, { endedAt: Date.now() });
      // 同时退出各 room (P0-2): 名下每条 open duty 由 daemon 收掉 (leaveOps —— 人问的转下一位
      // host, 其余落 canceled reply 唤醒提问者)。只写 endedAt 不收账的话, 这些 duty 永远不会
      // 被投递 (泵禁止替它重生), 提问方只能干等 (12-07 僵尸账: 146 分钟才被手工消掉)。
      if (end && !forgotten) leaveRooms(target, "分身结束");
      // 打断只是停了它这一轮, 它还在; 只有结束才是名册变了。
      if (end) postRoster(baseOfKey(target), [target, self], { op: "ended", name: victim.name || target, by: displayName(self), ...(b.forget ? { why: "forgotten" } : {}) }, subjectOf(victimRec));
      json(res, 200, { ok: true, target, name: victim.name, mode: end ? "end" : "interrupt", forgotten: !!forgotten, ...(canceled ? { canceled } : {}) });
      } finally { if (end) retiringWizardTargets.delete(target); }
    });

    /** 名册里的 tier 跟着实际模型走 (shared/model-tiers): 换过模型 / effort 之后按该后端档位表反查,
     *  变了才写盘。反查不出 = 这张表里没有这个模型, tier 清掉 —— 聪明度宁可不画, 也不拿别的档位猜。 */
    const retierOf = (target: string): TierProbe | undefined => {
      const info = m.sessionInfo(target);
      const rec = wizards.get(target);
      // 模型没记下来 (冷记录 / 只改了 effort): 没有可比的那一项, 不动档位 —— 不拿 effort 猜。
      if (!info || !rec || !info.model.trim()) return undefined;
      const probe = tierOfModel(cfg, info.cli, info.model, info.effort, rec.tier);
      if ((rec.tier ?? "") !== (probe.tier ?? "")) wizards.upsert(target, { tier: probe.tier });
      return probe;
    };

    // 换模型 / effort: 省略名字 = 换自己 (选择器盖在正在跑的这一轮上面照样能开), 点名 =
    // 换那个 wizard。与 spawn 时的 `model` 是同一条路 (model-select.ts); effort 走
    // `/effort` 档位条的「只本会话」键, 不碰全机默认。两样都给就先模型后档位。
    http.register("POST /wizard/model", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "set_model")) return;
      if (refuseGuide(res, self, "set_model")) return;
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      const b = body as { model?: string; scope?: string; effort?: string };
      const model = (b.model ?? "").toString().trim();
      const effort = parseEffort(b.effort);
      if (b.effort !== undefined && !effort) { json(res, 400, { ok: false, reason: `effort 只有这几档: ${EFFORTS.join(" / ")}` }); return; }
      if (!model && !effort) { json(res, 400, { ok: false, reason: "model / effort 至少给一个 —— model 口语化写就行 ('opus' / 'haiku' / 'sonnet 5')" }); return; }
      const scope = (b.scope ?? "session").toString().trim();
      if (scope !== "session" && scope !== "default") { json(res, 400, { ok: false, reason: "scope 只有两档: 'session' (只换这一个会话) / 'default' (同时设为新会话的默认模型)" }); return; }
      // 空串不能交给 resolvePeer —— 那是「本聊天的默认 wizard」, 不是「我自己」。
      const addr = addrOf(body).trim();
      const r = addr ? resolvePeer(self, addr) : { ok: true as const, target: self };
      if (!r.ok) { json(res, r.status, { ok: false, reason: r.reason, candidates: r.candidates }); return; }
      const modelRefusal = driveRefusalOf(self, r.target);
      if (modelRefusal) { json(res, 403, { ok: false, target: r.target, reason: modelRefusal }); return; }
      const done = model ? await m.setModel(r.target, model, scope) : undefined;
      const eff = effort && (done?.ok ?? true) ? await m.setEffort(r.target, effort) : undefined;
      const ok = (done?.ok ?? true) && (eff?.ok ?? true);
      // 聪明度只认 tier: 换过之后按该后端同一张档位表反查, 名册跟着改 (反查不出就清掉, 不猜)。
      const probe = ok ? retierOf(r.target) : undefined;
      json(res, ok ? 200 : 502, {
        ...done,
        ok,
        target: r.target,
        name: briefOf(self, r.target).name,
        ...(done?.ok ? { model: done.applied } : {}),
        ...(eff?.ok ? { effort: eff.applied } : {}),
        ...(probe ? (probe.tier ? { tier: probe.tier } : { tierUnknown: true }) : {}),
        ...(eff && !eff.ok ? { reason: [done?.reason, `effort: ${eff.reason}`].filter(Boolean).join("; ") } : {}),
      });
    });

    // 自我交接: 上下文撑不住了, 自己把工作压成简报, /new 换一个全新进程, 再把简报贴
    // 回去。和 /handoff 的区别是**简报由调用方自己写在入参里** —— 它没法在自己
    // 生成的当口再被问一次 (那正是 /handoff 拒绝对自身操作的原因)。所以这里先应答,
    // 等它这一轮说完、pane 空下来再动手。
    http.register("POST /wizard/handoff-self", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseGuide(res, self, "handoff")) return;
      const r = await handoffSelf(self, ((body as { brief?: string }).brief ?? "").toString().trim());
      json(res, r.status, r.body);
    });

    // 挂起事项全表 (room 模型): 你派出去、还没了结的 duty。`drop` = 显式关掉 (写 passed);
    // `name` 看别人的 (只读)。旧 pending-items 台账已退役, 唯一事实是 room 账本。
    http.register("POST /pending", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      const b = body as { name?: string; drop?: unknown; why?: string };
      const who = (b.name ?? "").toString().trim();
      const r = who ? resolvePeer(self, who) : undefined;
      if (r && !r.ok) { json(res, r.status, { ok: false, reason: r.reason, candidates: r.candidates }); return; }
      const owner = r?.ok ? r.target : self;
      if (who && owner !== self && Array.isArray(b.drop)) { json(res, 403, { ok: false, reason: "只能消自己派出去的" }); return; }
      const me = roomSelfOf(self);
      const ownerUid = wizards.get(owner)?.uid;
      if (!me || !ownerUid) { json(res, 200, { ok: true, text: "(没有在等的)" }); return; }
      const drop = Array.isArray(b.drop) ? b.drop.map(String) : typeof b.drop === "string" ? [b.drop] : [];
      const dropped: string[] = [];
      const mine: string[] = [];
      for (const room of roomStore.ids()) {
        const s = roomState(room);
        if (!s) continue;
        for (const d of openDuties(s)) {
          if (!sameWho(d.asker, { kind: "wizard", id: ownerUid })) continue;
          const holder = holderOf(s, d);
          const label = d.msg + " → " + (holder ? roomNameOf(holder) : "?") + " (" + d.kind + (d.last ? ", " + d.last.status : "") + ") " + clipLine(s.byId.get(d.msg)?.text ?? "", 60);
          if (drop.includes(d.msg) && owner === self) {
            // 消项 = 调用方自己写 passed (自己是 asker, 不是 holder —— judge 不给关别人名下的账,
            // 但人可以对任何 duty 写; 这里用 daemon 代写, 与 stop_wizard 撤回同一口径)。
            // 就是提问者自己对这条 chat_reply canceled (judge 认提问者撤回自己问出去的账), 只是换个入口。
            const v = hub.append(room, { author: me, kind: "reply", re: [d.msg],
              text: "消掉这项: " + ((b.why ?? "").toString().trim() || "不再等了"),
              status: "canceled", statusGiven: true, origin: "tool" });
            if (v.ok) dropped.push(d.msg);
          } else mine.push(label);
        }
      }
      const missed = drop.filter((t) => !dropped.includes(t));
      json(res, 200, {
        ok: true,
        text: [
          ...(dropped.length ? ["已消掉: " + dropped.join(" ")] : []),
          ...(missed.length ? ["没找到 (不是你开着的): " + missed.join(" ")] : []),
          ...(mine.length ? ["你派出去、还没了结的 " + mine.length + " 件:", ...mine.map((x) => "- " + x)] : ["(没有在等的)"]),
        ].join("\n"),
      });
    });


    // ── 定时任务 ────────────────────────────────────────────────────
    // 到点把一句 prompt 注入一个 wizard 会话 —— 和人在群里对它说话走的是同一条路
    // (injectText), 所以 pane 死了会被拉起来, 输出照常落进群和详情页。
    /** 日程归谁: 排班那个 wizard (createdBy); 老文件没写就归执行它的那个。 */
    const ownerOf = (t: { owner: string }): string => t.owner || (cfg.defaultChat ?? "");

    http.register("POST /tasks/schedule", guarded(async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseMonitor(res, self, "schedule_task")) return;
      if (refuseReception(res, "POST /tasks/schedule", self)) return;
      const addressError = unsupportedPeerAddressField(body);
      if (addressError) { json(res, 400, { ok: false, reason: addressError }); return; }
      const b = body as { when?: string; prompt?: string; note?: string; fresh?: boolean; quiet?: boolean; id?: string };
      const prompt = (b.prompt ?? "").toString().trim();
      const whenText = (b.when ?? "").toString().trim();
      if (!prompt) { json(res, 400, { ok: false, reason: "prompt required" }); return; }
      const trigger = parseTrigger(whenText, new Date());
      if (!trigger) { json(res, 400, { ok: false, reason: WHEN_HELP(whenText) }); return; }
      // name 省略 = 排给调用者自己。这是最常见的用法: wizard 给自己定一个夜里跑的活。
      // 注入自身在**当下**是死锁 (往正在生成的输入框里打字), 但定时是未来的事,
      // 那时这一轮早已收工, 所以这里不套 peer-send 的自我保护。
      const address = addrOf(body).trim();
      let target = self;
      if (address) {
        const r = resolvePeer(self, address);
        if (!r.ok) { json(res, r.status, { ok: false, reason: r.reason, candidates: r.candidates }); return; }
        target = r.target;
      }
      // 到点是新建还是续用, 在**排班时**就定死。两条都指向新建:
      //   · 没点名 wizard —— 定时的 prompt 本就要求零上下文自洽, 没理由挑一个会话挤进去;
      //   · prompt 自己就在说「建两个 wizard 去干 xxx」—— 这时 name 只是「在谁的聊天/
      //     目录下办」, 不是「在它的上下文里续」。
      // `fresh` 显式传入压过这两条推断 (要强行在该 wizard 那一轮里续就传 false)。
      // 学徒 (§7) 是连续唯一会话: 定时到点永远注入它自己的会话, fresh 一律拒 (显式 true 也不行)。
      const fresh = isApprentice(wizards, target)
        ? false
        : typeof b.fresh === "boolean" ? b.fresh : !address || promptWantsFreshWizard(prompt);
      const note = (b.note ?? "").toString();
      const id = uniqueId(slugify((b.id ?? "").toString() || note || prompt.slice(0, 24), "task"), tasks.takenIds());
      const created = tasks.create({ id, trigger, prompt, target, fresh, quiet: b.quiet === true, note, createdBy: self });
      if ("error" in created) { json(res, 400, { ok: false, reason: created.error }); return; }
      tasks.patchState(id, { createdAt: Date.now() });
      json(res, 200, {
        ok: true,
        ...renderTask(created, tasks.stateOf(id)),
        address: peerAddress(cfg, target),
        owner: peerAddress(cfg, self),
      });
    }));

    http.register("POST /tasks/list", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      const mineOnly = (body as { mine?: boolean }).mine === true;
      const now = new Date();
      const errs = tasks.errors();
      const rows = tasks.list()
        .filter((t) => !mineOnly || ownerOf(t) === self)
        .map((t) => ({
          ...renderTask(t, tasks.stateOf(t.id), now, errs[t.id]),
          address: peerAddress(cfg, t.target || cfg.defaultChat.trim()),
          owner: peerAddress(cfg, ownerOf(t)),
        }));
      // 加载失败的那些没有记录可回显, 但必须出现在列表里 —— 否则 wizard 改错了
      // 一个字, 那条定时就像凭空消失了。
      const broken = Object.entries(errs)
        .filter(([id]) => !tasks.get(id))
        .map(([id, loadError]) => ({ id, file: `${tasks.dir}/${id}.task.mjs`, loadError }));
      json(res, 200, { ok: true, self, dir: tasks.dir, tasks: [...rows, ...broken] });
    });

    http.register("POST /tasks/cancel", async (req, res) => {
      const { self, body } = await readPeerBody(req);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
      if (refuseReception(res, "POST /tasks/cancel", self)) return;
      const id = ((body as { id?: string }).id ?? "").toString().trim();
      if (!id) { json(res, 400, { ok: false, reason: "id required (list_tasks 里那个 id)" }); return; }
      // 别的机器人的日程与不存在同形。
      const rec = tasks.get(id);
      const state = tasks.stateOf(id);
      const gone = tasks.remove(id);
      if (!gone) { json(res, 404, { ok: false, reason: `no schedule with id ${id}` }); return; }
      json(res, 200, { ok: true, removed: renderTask(gone, state) });
    });

    // 确认卡在请求里最多等 45 秒, 卡本身半小时有效。上限要低于 MCP 回环的慢路由超时 (mcp/tools.ts SLOW_TIMEOUT_MS
    // 60s): 以前等 4 分钟, 调用方 60s 就报超时 (34 天 20 次失败里 7 次), 而卡其实还挂着 —— 先回 pending 才对。
    const CONFIRM_INLINE_MS = 45_000;
    const CONFIRM_TIMEOUT_MS = 30 * 60_000;
    // computeUsage 要扫一周的 transcript, 一分钟内的连问共用一份。
    let usageMemo: { at: number; u: TierUsage } | undefined;
    const tierUsage = (): TierUsage => {
      if (usageMemo && Date.now() - usageMemo.at < 60_000) return usageMemo.u;
      const r = computeUsage();
      const fold = (m: Map<string, ModelTotals>): Map<string, UsageTotals> =>
        new Map([...m].map(([id, x]) => [id, { tokens: sumTotal(x), cost: costOf(id, x) }]));
      usageMemo = { at: Date.now(), u: { today: fold(r.today), week: fold(r.week) } };
      return usageMemo.u;
    };
    /** chatPolicy 的依据: 各聊天名 ↔ principal —— 键落盘是 principal, 人和模型认的是名字。 */
    const chatPolicyEvidence = (p: string[]): string[] => {
      if (p[0] !== "chatPolicy") return [];
      const named = listChatNames(cfg);
      const line = (b: string): string => `${named.filter((c) => c.base === b).map((c) => c.name).join(" / ") || "(未命名)"} = ${b}`;
      // 查某一个聊天: 只报它; 查整张表: 报写过策略的, 其余命名聊天只报个数。
      if (p[1]) return [line(p[1])];
      const set = Object.keys(cfg.chatPolicy);
      const rest = named.filter((c) => !set.includes(c.base)).length;
      return [
        "键写聊天名或 principal 都行, 落盘换成 principal:",
        ...set.map(line),
        ...(rest ? [`其余 ${rest} 个已命名聊天没写, 按默认 (顶层模式关) —— 查某个: config({path:"chatPolicy.<聊天名>"})`] : []),
      ];
    };
    const configEvidence = (p: string[]): string[] => [
      ...tierEvidence(cfg, p, tierUsage, (tier) => wizards.all().filter((w) => w.tier === tier).length, { tokens: fmtTokens, cost: fmtCost }),
      ...chatPolicyEvidence(p),
    ];

    // ── 改配置会不会动到宪章 ─────────────────────────────────────────
    // 宪章是 --append-system-prompt 压进去的, 随进程终身: 改了进宪章的配置, 已在跑的 wizard
    // 看不见, 需要显式 /new 才重新渲染宪章; handoff /clear 保留启动时的系统提示。不按字段清单判 —— 宪章读哪些配置随代码变,
    // 清单迟早漏; 改前改后各渲染一遍有会话的 wizard 的宪章, 变了的就是受影响的。
    const charterSections = (text: string): Map<string, string> =>
      new Map(text.split(/^(?=## )/m).map((sec) => [sec.split("\n", 1)[0]!.replace(/^## /, ""), sec] as const));
    // 档位行是出生快照, 不参与比对 (见 charterText 的 forDiff); 出生名册已移出宪章, 不再需要略过名单。
    const changedSections = (a: string, b: string): string[] => {
      const x = charterSections(a), y = charterSections(b);
      return [...new Set([...x.keys(), ...y.keys()])].filter((k) => x.get(k) !== y.get(k));
    };
    /** 宪章挂在 pane 上的 wizard —— 候选。同步取: 守卫要在写之前拍快照, 中间不能 await。 */
    const attachedWizards = (): string[] => wizards.all().map((w) => w.target).filter((t) => !!m.sessionInfo(t)?.tmuxPane);
    /** 其中 pane 活着的 —— 宪章在效的只有它们; 冷的醒来时宪章重渲染, 自然是新的。一次 list-panes 答完。 */
    const liveOf = async (targets: readonly string[]): Promise<string[]> => {
      const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      const live = new Set(snap.ok ? parsePaneIds(snap.stdout) : []); // 解析统一走 parsePaneIds (修复单 §1)
      return targets.filter((t) => live.has(m.sessionInfo(t)?.tmuxPane ?? ""));
    };
    /** 这些 wizard 此刻的宪章正文。 */
    const charterSnapshot = (targets: readonly string[]): Map<string, string> =>
      new Map(targets.map((t) => [t, charterText(t, charterOptsOf(t, m.getCwd(t).runningCwd || undefined), true)] as const));
    /** 把 `next` 那一节换进活的 cfg 渲染一遍再换回 —— 同步完成, 中间没有 await, 别的模块看不见这一瞬。
     *  reload 项落盘后活值不变, 只有这样才算得出它 reload 之后的宪章。 */
    const charterUnder = (pl: Plan) => (targets: readonly string[]): Map<string, string> => {
      const live = cfg as unknown as Record<string, unknown>;
      const key = pl.path[0]!;
      const saved = live[key];
      live[key] = patchedTop(cfg, pl);
      try { return charterSnapshot(targets); } finally { live[key] = saved; }
    };
    type CharterHit = { target: string; sections: string[] };
    const charterImpact = (before: Map<string, string>, after: Map<string, string>): CharterHit[] =>
      [...before].flatMap(([t, a]) => { const secs = changedSections(a, after.get(t) ?? a); return secs.length ? [{ target: t, sections: secs }] : []; });
    /** /clear 不重新渲染进程启动时的宪章; 只通知, 不暗中重启会话。 */
    const announceCharterImpact = (c: CharterChange, hits: CharterHit[]): string => {
      if (!hits.length) return "";
      const ask = `${c.reload ? "守护进程 reload 之后, " : ""}需要显式 /new 才能载入新宪章；handoff /clear 保留原进程的系统提示，不会使这次改动生效`;
      hits.filter((h) => h.target !== c.self).forEach((h) => notices.post([h.target],
        `${c.what} 改动了你的宪章 (系统提示, 变了的段: ${h.sections.join(" / ")}); ${ask}`));
      const mine = hits.find((h) => h.target === c.self);
      return [
        "",
        `⚠ 这次改动进了宪章 (系统提示)。${ask}。受影响 ${hits.length} 个: ${hits.map((h) => displayName(h.target)).join(" ")}`,
        ...(mine ? [`**你自己也在其中** (变了的段: ${mine.sections.join(" / ")})`] : []),
      ].join("\n");
    };
    // 所有会动宪章的写入 (config_set、人 `/name`、新群引导的领主绑定) 共用这一个守卫: 写前写后各渲染一遍
    // 挂在 pane 上的 wizard 的宪章, 变了的、pane 还活着的挂提醒 (见 announceCharterImpact)。
    // 快照到写完之间不能有 await —— 别人的写入插进来, 前后就对不上了。已经写了: 比对失败只少一句提醒, 不能让调用方以为没写而重发。
    guardCharter = (write, change) => {
      const targets = attachedWizards();
      const before = charterSnapshot(targets);
      const r = write();
      const c = change(r);
      if (!c) return { r, note: Promise.resolve("") };
      const fail = (e: unknown): string => {
        log.warn({ err: errText(e), what: c.what }, "宪章影响比对失败");
        return `\n(宪章影响没比对出来: ${errText(e)} —— 改的若是进宪章的内容, 受影响的成员需要显式 /new 才载入；handoff /clear 不刷新系统提示)`;
      };
      try {
        const hits = charterImpact(before, (c.after ?? charterSnapshot)(targets));
        return { r, note: liveOf(hits.map((h) => h.target)).then((live) => announceCharterImpact(c, hits.filter((h) => live.includes(h.target)))).catch(fail) };
      } catch (e) { return { r, note: Promise.resolve(fail(e)) }; }
    };

    // chatPolicy.<键> 的 room 简写 (#hash8 / 房名) → 全 id: 只在**调用者看得见的 room** 里找 (成员; 没有成员身份的
    // 终端 / 持口令的人 = 全可见; 报了身份却解不出 = 一个也看不见), 候选 / 撞车列表同样按此过滤, 命不中一律「认不出聊天」。
    // config 的读写共用: 读口按同一可见范围裁剪 chatPolicy / chats / 频道表 / defaultChat 等带别的群 id 的字段 (scopeConfig),
    // 写口对已存在而调用者不在的全 id 拒写 (pinChatKeys 的 guard)。
    const configViewer = (who: Partial<{ target: string; sessionId: string; tmuxPane: string }>): { member: (room: string) => boolean; sees: ChatSees } | undefined => {
      const claimed = !!(who.target?.trim() || who.sessionId?.trim() || who.tmuxPane?.trim());
      if (!claimed) return undefined;
      const me = roomSelfOf(resolveSelf(who));
      const member = !me ? () => false : (room: string): boolean => roomPeek(room)?.members.has(whoKey(me)) ?? false;
      // 看得见的键 = 自己是成员的 room + 它们所属的频道 / 话题容器键 (一次扫完, 按请求缓存)。
      let keys: Set<string> | undefined;
      const mine = (): Set<string> => keys ??= new Set(roomStore.ids().filter(member).flatMap((r) => { const t = parseThreadRoomId(r); return t ? [r, t.channel] : [r]; }));
      const sees: ChatSees = !me ? () => false : (k) => mine().has(k) || mine().has(channelBaseOf(k)) || [...mine()].some((r) => r.startsWith(`${TOPIC_ROOM_PREFIX}${k}/`));
      return { member, sees };
    };
    const configRoomKey = (who: Partial<{ target: string; sessionId: string; tmuxPane: string }>): RoomKeyResolver => {
      const v = configViewer(who);
      return makeRoomKeyResolver({ ids: () => roomStore.ids(), visible: v ? v.member : () => true, labelOf: roomLabel });
    };
    const chatKeyKnown = chatKeyKnownOf(cfg, {
      roomExists: (id) => !!roomPeek(id) || roomStore.archived().has(id),
      hasThreads: (container) => roomStore.ids().some((r) => parseForeignThreadId(r)?.channel === container),
    });
    // 写口的「已存在」: 上面那些 + 频道表里有 + 频道下有 (企微 topic / 飞书话题) room + 旧式 chat:<topic_id> room。
    const writeKnown = (key: string): boolean =>
      chatKeyKnown(key) || key in cfg.wrc.channel.steward || key in cfg.wrc.channel.name
      || roomStore.ids().some((r) => parseThreadRoomId(r)?.channel === key) || !!roomPeek(channelBaseOf(key));
    // POST /config/get —— `path` (可空) 拿渲染好的配置文本。带身份的调用者读到的是裁剪视图 (他不在的群的条目 / 全 id / 领主名都不出现)。
    http.register("POST /config/get", async (req, res) => {
      const body = (await readBody(req)) as { path?: string; sessionId?: string; tmuxPane?: string; target?: string };
      if (Object.prototype.hasOwnProperty.call(body, "key")) { json(res, 400, { ok: false, reason: "key is unsupported; use path" }); return; }
      const viewer = configViewer(body);
      const view = viewer ? scopeConfig(cfg, viewer.sees) : cfg;
      // chatPolicy.<聊天名>… 换成它指向的 principal 再查 (同 config_set 的 pinChatKeys); 认不出的原样查。
      const p = parsePath(body.path);
      // 键也认 #hash8 / 房名 (同 config_set, 同样只认调用者看得见的 room); 歧义直接报, 认不出的仍原样查。
      // 别名表也用裁剪视图: 指向别的群的别名等于不存在, 不会把它解析出的全 id 带进回包。
      const keyRef = p[0] === "chatPolicy" && p[1] ? chatKeyOfRef(view, p[1], configRoomKey(body)) : undefined;
      if (keyRef && "error" in keyRef) { json(res, 400, { ok: false, reason: keyRef.error }); return; }
      const base = keyRef ? chatBaseOf(view, keyRef.key) : "";
      const r = configGet(view, sourcePath, base ? ["chatPolicy", base, ...p.slice(2)].join(".") : body.path, configEvidence);
      json(res, r.ok ? 200 : 400, r);
    });

    // POST /config/set —— 口令门见 `guarded`。分级在这里而不在 hook: `card` 项由守护进程
    // 自己推确认卡, 所以 danger.skipAll / ⏱窗口 都放不掉它。卡等 CONFIRM_INLINE_MS 还没人点
    // 就先回 pending (fetch 默认 5 分钟收不到头就断), 卡仍有效, 迟到的确认照常落盘并捎一句给调用方。
    http.register("POST /config/set", guarded(async (req, res) => {
      const raw = await readBody(req);
      if (Object.prototype.hasOwnProperty.call(raw, "key") || Object.prototype.hasOwnProperty.call(raw, "action")) {
        json(res, 400, { ok: false, reason: "key/action are unsupported; use path/op" }); return;
      }
      const body = raw as SetReq & { sessionId?: string; tmuxPane?: string; target?: string };
      if (refuseReception(res, "POST /config/set", resolveSelf(body))) return;
      const viaRoom = configRoomKey(body);
      const viewer = configViewer(body);
      // 带身份的调用者: 别名 / 键解析用裁剪视图 (指向别的群的别名不认), 全 id 写入过成员检查 (已存在而他不在 = 拒, 不存在放行)。
      const view = viewer ? scopeConfig(cfg, viewer.sees) : cfg;
      const ask = pinChatKeys(view, body, (container) => roomStore.ids().some((r) => parseForeignThreadId(r)?.channel === container), viaRoom,
        viewer ? { sees: viewer.sees, known: writeKnown, full: cfg } : undefined);
      if ("ok" in ask) { json(res, 400, ask); return; }
      // 幻觉 id 软提示: 形如 chat:… 的全 id 不在账本 / chats 里照旧放行, 只在回包的 warning 里提醒 (不改 ok 语义)。
      const warning = unknownChatKeyWarning(view, body, chatKeyKnown, viaRoom);
      // 回包 / 确认卡里的改前改后 diff 同样按可见范围裁剪 (确认卡贴在调用者的群里, 那里的人未必在别的群)。
      const shown = (pl: Plan): Plan => viewer ? scopePlan(pl, viewer.sees) : pl;
      const unknownSteward = stewardBindingError(wizards, parsePath(ask.path), ask.op, ask.value);
      if (unknownSteward) { json(res, 400, { ok: false, reason: unknownSteward }); return; }
      const reply = (pl: Plan, text: string, extra: Record<string, unknown> = {}): void =>
        json(res, 200, { ok: true, text, ...(warning ? { warning } : {}), ...extra });
      const pl = planSet(cfg, sourcePath, ask);
      if (!pl.ok) { json(res, 400, pl); return; }
      if (ask.dryRun || !pl.changed) { reply(pl, `${ask.dryRun ? "dryRun, 没写:\n" : ""}${renderPlan(shown(pl))}`); return; }

      // 落盘时重算一遍: 等卡期间文件可能被别人改过, 按那一刻的文件打补丁、再校验。
      // 宪章快照取在落盘之前 (守卫里): hot 项一 applyHot, 活的 cfg 就已经是新的了。
      const caller = resolveSelf({ sessionId: body.sessionId, tmuxPane: body.tmuxPane }) || undefined;
      // 人发起 = 配置卡由审批人点 (config_set 的卡片只发给人); 卡片路径一律视为人的裁决。
      const byHuman = pl.gate === "card" || !!caller;
      const commit = async (): Promise<(Plan & { charter: string }) | { ok: false; reason: string }> => {
        const { r: now, note } = guardCharter(() => {
          const now = planSet(cfg, sourcePath, ask);
          if (!now.ok) return now;
          patchJsonc(sourcePath, [{ path: now.jsonPath, value: now.value }]);
          const wasSkipAll = cfg.approval.mode === "skip_all";
          applyHot(cfg, now);
          // 频道领主表被写: 该频道每个 topic room 的 host 立刻换成新绑身份在本 room 的分身 (旧 host 不离开, 同 /mirror/channel/rebind)。
          // 只补座位不预起 pane, 首次被唤醒时泵冷启动它。
          const seats = reseatChannelHosts({ cfg, store: wizards, stateOf: roomState, roomIds: localRoomIds, write: (room, ops) => { hub.write(room, ops); }, path: now.path });
          if (seats.length) roomLog.info({ path: now.path.join("."), seats }, "config_set: 频道领主表变更, topic room host 已落座");
          // 单聊的领主绑定被写 / 删: 同理换这个单聊 room 的 host (绑 = 新领主的化身, 解绑 = 回全局领主); 否则 bareDefersToHost 会把人话继续投给旧 host。
          // 单聊 room 恰是节点副本时 host 归中枢: 不换座 (配置此刻已落盘, 让它抛只会把已生效的 config_set 报成 409)。
          const dmSeats = replicaTable.is(String(now.path[1] ?? "")) ? [] : reseatDmHost({ cfg, store: wizards, stateOf: roomState, write: (room, ops) => { hub.write(room, ops); }, path: now.path });
          if (dmSeats.length) roomLog.info({ path: now.path.join("."), seats: dmSeats }, "config_set: 单聊领主绑定变更, 单聊 room host 已换座");
          // 切到 skip_all 的那一刻, 切换前就挂着的卡 / hook 长轮询要一并放行 (见 releaseForSkipAll)。
          if (!wasSkipAll && cfg.approval.mode === "skip_all") {
            void releaseForSkipAll({ cards: cardPort, cfg, log }).catch((e: unknown) => log.warn({ err: errText(e) }, "skip_all release failed"));
          }
          // 新加的调用方在第一次调用之前就要有口令文件可读 (agent 拿不到口令就发不出请求)。
          external.syncTokens();
          return now;
        }, (now) => now.ok ? { what: `\`config ${now.path.join(".")}\``, self: caller, byHuman, reload: now.apply === "reload", after: charterUnder(now) } : undefined);
        return now.ok ? { ...now, charter: await note } : now;
      };
      const done = (now: Plan & { charter: string }): string =>
        `已写入${now.apply === "hot" ? ", 已生效" : "; 需 reload (`./cli/corps.sh reload`) 才生效"}:\n${renderPlan(shown(now))}${now.charter}`;

      if (pl.gate !== "card") {
        const now = await commit();
        if (!now.ok) { json(res, 400, now); return; }
        reply(now, done(now));
        return;
      }
      const self = resolveSelf(body);
      if (!self) { json(res, 400, { ok: false, reason: "cannot resolve caller session; 这一项要发确认卡给人点" }); return; }
      let decided: Promise<boolean>;
      try {
        ({ decided } = await requestConfirm({
          cards: cardPort, cfg, principal: self, who: displayName(self),
          title: `配置变更待确认 · ${pl.path.join(".")}`,
          body: `${displayName(self)} 要改配置:\n${renderPlan(shown(pl))}`,
          timeoutMs: CONFIRM_TIMEOUT_MS,
        }));
      } catch (e) {
        json(res, 503, { ok: false, reason: `确认卡发不出去 (${errText(e)}), 没写` });
        return;
      }
      const settle = async (yes: boolean): Promise<string> => {
        if (!yes) return `人没确认 (拒绝或超时), \`${pl.path.join(".")}\` 没写`;
        const now = await commit();
        return now.ok ? done(now) : `人确认了, 但落盘前重算没过, 没写: ${now.reason}`;
      };
      const inline = await Promise.race([decided, sleep(CONFIRM_INLINE_MS).then(() => undefined)]);
      if (inline !== undefined) {
        const text = await settle(inline);
        json(res, 200, { ok: true, text, confirmed: inline, ...(warning ? { warning } : {}) });
        return;
      }
      void decided.then(async (yes) => notices.post([self], `config 的确认卡有结果了: ${await settle(yes)}`))
        .catch((e: unknown) => log.warn({ err: errText(e) }, "config_set: 迟到的确认落盘失败"));
      json(res, 200, { ok: true, pending: true, ...(warning ? { warning } : {}), text: `确认卡已发到群里, 还没人点 (卡 ${CONFIRM_TIMEOUT_MS / 60_000} 分钟内有效)。点了之后守护进程自动落盘, 结果会捎在你下一条收到的消息上 —— 不用重发。\n${renderPlan(shown(pl))}` });
    }));

    http.register("GET /mirror/cwd", async (req, res) => {
      const u = new URL(req.url ?? "", "http://x");
      let target = (u.searchParams.get("target") ?? "").trim();
      const sid = (u.searchParams.get("sessionId") ?? "").trim();
      const pane = (u.searchParams.get("tmuxPane") ?? "").trim();
      if (!target && sid) {
        const t = m.targetForSession(sid);
        if (t) target = t;
      }
      if (!target && pane) {
        const t = m.targetForPane(pane);
        if (t) target = t;
      }
      if (!target) target = (cfg.defaultChat ?? "").trim();
      if (!target) { json(res, 400, { ok: false, reason: "target required (or pass sessionId)" }); return; }
      json(res, 200, { ok: true, target, ...m.getCwd(target) });
    });

    // 定时任务的执行体。schedule_task 的 prompt 设计上本就要求"零上下文也能执行"
    // (到点时目标可能早已 /clear 过, 它只看得见这一句) —— 既然如此, 默认就不在任何
    // 已有会话里跑: 硬塞进去会把两件不相关的事挤进同一个 transcript, 目标正忙时
    // 还要连触发时间点一起被它那一轮拖走。所以到点起一个白板 wizard 单独执行,
    // 跑完自动收掉。只有排班时点名了某个 wizard (fresh=false) 且它此刻闲着,
    // 才把这句话直接投进它那一轮 —— 「在已有会话里继续」是要求出来的, 不是默认。
    scheduledTaskInject = async (target, text, opts) => {
      const { taskId, fresh, quiet } = opts;
      // 已有会话的一枪 = 一条 trigger 行 (cutmap G-1): 不镜像, 只唤醒 owner;
      // 唤醒一律等它本轮结束 (泵自己等), 不再顺延 / quiet 旁路转发 —— 它的结论只经
      // chat_reply / chat_say 进 room, 终句零语义 (契约 §5)。
      if (!fresh) {
        fireTaskTrigger(target, text, taskId);
        return { ok: true };
      }
      return runTaskInRunner(target, text, taskId, quiet === true, opts.guard);
    };
    /** 到点起一个白板 wizard 执行这一枪, 跑完自动收掉。 */
    const runTaskInRunner = async (target: string, text: string, taskId: string, quiet: boolean, guard: () => boolean): Promise<ScheduledResult> => {
      if (!guard()) return { ok: false, reason: "scheduled runner withdrawn" };

      // 执行体挂在日程的主人名下: 名字 `<主人>-task-xxxx`, parent = 主人 —— 它的
      // rolepage 里看得见这一枪是谁的日程放的。落在执行目标的群/目录里。
      const base = baseOfKey(target);
      const rec = tasks.get(taskId);
      const owner = rec ? ownerOf(rec) : target;
      const ownerName = settleName(wizards, chatNameOf(cfg, owner), owner) || "task";
      // 执行体归日程排班成员的主人 (无主 = 无主; 没有「提问者」可取 —— 到点没有人在说话)。
      const slotR = await claimSlot(base, "", undefined, `${ownerName}-task-${taskId.slice(0, 4)}`, owners.ownerOf(owner));
      if (!guard()) {
        if (slotR.ok) releaseSlot(slotR);
        return { ok: false, reason: "scheduled runner withdrawn during slot selection" };
      }
      if (!slotR.ok) return { ok: false, reason: "起白板成员失败: 挑不出槽位" };
      const runner = slotR.target;
      const allowed = () => ownsSlot(slotR) && guard();
      const reclaimRunner = async (sessionId: string): Promise<void> => {
        if (!ownsSlot(slotR) || m.sessionInfo(runner)?.sessionId !== sessionId || retiringWizardTargets.has(runner)) return;
        retiringWizardTargets.add(runner);
        try {
          if (!ownsSlot(slotR) || m.sessionInfo(runner)?.sessionId !== sessionId) return;
          const stopped = await m.killPane(runner);
          if (!stopped.ok) {
            log.warn({ runner, reason: stopped.reason }, "task runner pane could not be reclaimed; identity retained");
            return;
          }
          releaseSlot(slotR);
        } catch (error) {
          log.warn({ runner, err: errText(error) }, "task runner reclaim failed; identity retained");
        } finally {
          retiringWizardTargets.delete(runner);
        }
      };
      if (!allowed()) { releaseSlot(slotR); return { ok: false, reason: "scheduled runner identity changed" }; }
      const info = m.sessionInfo(target);
      wizards.upsert(runner, {
        description: `定时任务 ${taskId} 的一次性执行体`,
        parent: owner,
        voiceOf: owner,
        bornAt: Date.now(),
      });
      const runnerName = slotR.name;
      const spawned = await m.newSession(runner, runnerName, { cwd: info?.cwd, model: info?.model, silent: true, guard: allowed })
        .catch((e: unknown) => ({ ok: false as const, reason: `spawn threw: ${String(e)}` }));
      if (!spawned.ok) {
        releaseSlot(slotR);
        return { ok: false, reason: `起白板成员失败: ${spawned.reason ?? "unknown"}` };
      }
      if (!ownsSlot(slotR)) return { ok: false, reason: "task runner identity replaced during spawn" };
      finishSlot(slotR);
      if (!allowed()) {
        await reclaimRunner(spawned.sessionId ?? "");
        return { ok: false, reason: "scheduled runner withdrawn after spawn" };
      }
      if (!quiet) {
        notifyChat(base, withTagHeader(target, `⏰ 定时任务已起白板成员 .${runnerName} 单独执行, 完成后自动收掉`));
      }
      // 这一枪 = runner 名下的一条 trigger 行 (cutmap G-1): pump 把它贴进刚起的白板会话。
      fireTaskTrigger(runner, text, taskId);
      // 没有人会对这个一次性克隆喊 stop_wizard, 只能自己等它闲下来再收。30min
      // 内没闲下来就放弃自动回收 (它大概率还在干一个长活), 留给人手动处理 ——
      // 比杀掉一个还在跑的 pane 安全。
      void (async () => {
        // 冷启动的 CLI 可能在注入真正落地前已报 registry idle (见 inject.ts 冷启动等待):
        // ramp 给足 100s，避免注入还在等输入框时就判「已闲」把 pane 收掉 (2026-12-27/28)。
        const idle = await waitForIdle(runner, m.isBusy, 30 * 60_000, () => false, { rampMs: 100_000 });
        if (!idle.idle) {
          log.warn({ runner, reason: idle.reason }, "task runner: 30min 未闲下来, 放弃自动回收");
          return;
        }
        if (!spawned.sessionId) return;
        await reclaimRunner(spawned.sessionId);
      })();
      return { ok: true };
    };

    // 记忆整理者的一轮: 在内部 key 上起白板 wizard, 私聊注入, 闲下来就收 —— 全程不碰
    // 任何群 (silent spawn、channel ""、无 notifyChat)。它没有人能点审批卡, 所以这一轮
    // 给它的 key 开一个 ⏱ 窗口; 危险名单照旧逐条要卡, 而它的活 (读收件箱、改 md) 不在其列。
    stewardRun = async (prompt) => {
      const target = STEWARD_TARGET;
      wizards.upsert(target, { description: "共享记忆整理的一次性执行体 (守护进程内建, 不属于任何群)", bornAt: Date.now() });
      const name = wizards.rename(target, "memsteward-run");
      setAutoWindow(target, STEWARD_RUN_MS + 5 * 60_000);
      const done = async (r: { ok: boolean; reason?: string }) => {
        if (retiringWizardTargets.has(target)) return r;
        retiringWizardTargets.add(target);
        try {
          const stopped = await m.killPane(target).catch((error: unknown) => {
            log.warn({ target, err: errText(error) }, "memory steward pane cleanup failed");
            return { ok: false as const };
          });
          if (!stopped.ok) return r;
          leaveRooms(target, "memory steward 收工"); // room: 名下 duty 落 canceled
          wizards.drop(target);
          return r;
        } finally {
          retiringWizardTargets.delete(target);
          clearAutoWindow(target);
        }
      };
      const spawned = await m.newSession(target, name, { cwd: memoryRoot(cfg.daemon.stateDir), silent: true });
      if (!spawned.ok) return done({ ok: false, reason: `spawn: ${spawned.reason ?? "unknown"}` });
      const inj = await m.injectText(target, prompt, { from: { kind: "task", taskId: STEWARD_ID }, channel: "", envelope: stewardEnvelope("") });
      if (!inj.ok) return done(inj);
      // 超时也收: 没人会对它喊 stop_wizard; 认领留着, 孤儿回收会再派一轮。
      const idle = await waitForIdle(target, m.isBusy, STEWARD_RUN_MS, () => false);
      return done(idle.idle ? { ok: true } : { ok: false, reason: idle.reason });
    };

    // 整理者与在场 wizard 之间的两根线 (memory.md ①②): 合并前给它看 CLAUDE.md /
    // auto-memory 好去重, 合并后告诉读这份 md 的 wizard —— 它们的宪章是出生时的快照。
    // md ↔ wizard 一律正向算 (mdsOf / cwdOfMd), 不从文件名反推。
    const stateDir = cfg.daemon.stateDir;
    // 全量绑定 (含冷的), 与 settleAll 同一份 —— 不依赖身份记录在不在。
    const boundTargets = (): string[] => m.chatRoster("").flatMap((c) => c.targets).filter((t) => !isInternalKey(t));
    // 人和各家 CLI 自己读的那几份项目说明 + 各 backend 的 auto-memory 索引。
    const PROJECT_DOCS = ["CLAUDE.md", "CODEBUDDY.md", "AGENTS.md", join(".claude", "CLAUDE.md")];
    stewardWiring = {
      refsOf: (md) => {
        // cwd 候选: 提议里带的 (提议者可能早收工了) + 在场绑定的; 再正向算出 md 比对。
        const ws = identityWorkspaceIndex(wizards);
        const cwds = [...new Set([...proposedCwds(stateDir).map(workspaceRootOf), ...boundTargets().map((t) => memoryCwdOf(t, "", ws))].filter(Boolean))];
        const cwd = cwdOfMd(stateDir, md, cwds);
        if (!cwd) return [];
        return [...PROJECT_DOCS.map((f) => join(cwd, f)), ...projectDirsFor(cwd).map((d) => join(d.dir, "memory", "MEMORY.md"))].filter((f) => existsSync(f));
      },
      // 只投给 pane 活着的: 冷的那些醒来时宪章重渲染, 新记忆已在里面, 再提一句就重复了。
      onMerged: (mds) => void (async () => {
        const changed = new Set(mds);
        const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
        if (!snap.ok) return;
        const live = new Set(parsePaneIds(snap.stdout)); // 解析统一走 parsePaneIds (修复单 §1)
        const ws = identityWorkspaceIndex(wizards);
        for (const t of boundTargets()) {
          const pane = m.sessionInfo(t)?.tmuxPane;
          if (!pane || !live.has(pane)) continue;
          const where = (scope: MemoryScope): string => (scope === "workspace" ? "本工作区" : baseOfKey(t).startsWith("user:") ? "本单聊" : "本群");
          for (const h of mdsOf(stateDir, baseOfKey(t), memoryCwdOf(t, "", ws)).filter((x) => changed.has(x.md))) {
            notices.post([t], `${where(h.scope)}记忆已更新, 全文见 \`${h.md}\``);
          }
        }
      })().catch((e: unknown) => log.warn({ err: (e as Error).message }, "memory steward: notice fan-out failed")),
    };
  }

  // v3 §7 学徒自主巡检: boot 时按 config 装配 (config 是权威; 幂等)。
  const apTarget = apprenticeOf(wizardStore())?.target ?? "";
  const patrol = ensurePatrolTask(tasks, cfg, apTarget);
  if (patrol.active) log.child({ mod: "apprentice" }).info({ everyMin: cfg.wrc.apprentice.patrol.everyMin, recreated: patrol.recreated }, "apprentice patrol scheduled");

  // 定时调度器 — 每 20s 检查任务表, 到点把 prompt 注入目标 wizard。
  const scheduler = startScheduler({
    client: ws.client,
    registry: tasks,
    log: log.child({ mod: "tasks" }),
    inject: scheduledTaskInject,
    ready: bridge.restored,
    // gate 里的 `sh` 默认就在目标 wizard 此刻的工作区跑 —— 任务文件里不必写死绝对路径。
    cwdOf: (t) => { const c = bridge.getCwd(t); return c.runningCwd || c.pendingCwd || c.defaultCwd; },
    // 没写 target 的日程兜底到排班者那个机器人的默认聊天 (副机器人没配就不放枪, 不冒用主机器人)。
    fallbackTarget: (t) => cfg.defaultChat.trim(),
    canonTarget: (t) => canonMeTarget(wizardStore()?.all().map((w) => w.target) ?? [], t),
    // 预告 / 失败提醒走 registry 出站: topic 帖 room 的 `topic:<频道>/<帖>` 去前缀后仍 >64 字节,
    // 旧的 deliverToChat 直发会 40058 (2026-12-26/27/28 定时任务日志里每天 10:00 那条)。
    notify: (target, markdown) => sendChatText(target, markdown),
  });

  // 共享记忆整理 — daemon 内建, 不进任务表 / 日程, 不出任何气泡。
  const steward = stewardRun
    ? startSteward({ root: memoryRoot(cfg.daemon.stateDir), log: log.child({ mod: "steward" }), run: stewardRun, ...stewardWiring })
    : undefined;

  // pane 回收的共同豁免: 名下有定时任务的 wizard (调度本身会唤醒/需要它), 挂着审批长
  // 轮询的会话 (hook 还停在等点击)。忙着的 / 人正盯着的 / 正在出生或有注入在途的由 bridge
  // 内部判。领主 (聊天默认会话) 与克隆一视同仁, 不额外豁免 —— 只收进程不收身份, 下一条
  // 消息 5~7s 冷启动复活, 与 maxPanes 现有口径一致。
  const reapVeto = (): ((target: string, sid: string) => string | undefined) => {
    const taskOwners = new Set(
      tasks.list()
        .filter((t) => t.enabled)
        .map((t) => wizardStore()?.get(t.owner)?.target ?? wizardStore()?.byName(t.owner)?.target)
        .filter((t): t is string => !!t),
    );
    const pendingSids = new Set(listPending().map((p) => p.meta.sessionId).filter((s): s is string => !!s));
    // 账本里游标之后还有待投给它的唤醒行: 收了 pane, 下一轮 hub 又得重生它去贴 —— 投得进去
    // 是白起一次 CLI, 投不进去就是循环 (BobZane)。有欠着的唤醒就不收, 先让 hub 投完。
    const owedWake = new Set(
      [...(roomHub?.pending().keys() ?? [])]
        .map((uid) => wizardStore()?.byUid(uid)?.target)
        .filter((t): t is string => !!t),
    );
    return (target, sid) =>
      taskOwners.has(target) ? "owns scheduled task"
        : pendingSids.has(sid) ? "pending approval"
        : owedWake.has(target) ? "wake owed"
        : undefined;
  };
  // 此刻名下持有未关账的 wizard uid 集 (见 idle-reap.ts owingUids)。读不出的坏 room 跳过。
  const roomStatesNow = (): RoomState[] => {
    const states: RoomState[] = [];
    for (const id of roomIdsOf?.() ?? []) { try { const st = roomStateOf?.(id); if (st) states.push(st); } catch { /* 坏 room 跳过 */ } }
    return states;
  };
  const owingUidsNow = (): ReadonlySet<string> => { const states = roomStatesNow(); return owingUids(states, buildClosedDone(states)); };
  // 超 pane 上限用的更宽口径: 只有「球在自己手里」的才算欠活 (见 ballInHandUids)。
  const ballInHandNow = (): ReadonlySet<string> => { const states = roomStatesNow(); return ballInHandUids(states, buildClosedDone(states)); };
  // 两种清扫串行: 并发时同一个 pane 会被两边各收一次 (第二次 kill-pane 失败、日志重复)。
  let reapChain: Promise<void> = Promise.resolve();
  const serialReap = (what: string, job: () => Promise<void>): void => {
    reapChain = reapChain.then(() => bg.track(what, job)).catch((e) => log.warn({ err: (e as Error).message }, `${what} failed`));
  };

  // pane 上限 — 每新建一个 wizard 数一次: 活着的会话 pane 超过 wrc.mirror.maxPanes
  // (默认 20, 0=关) 就从最久没动的收起。数量只在出生时增长, 所以不设定时器。只收
  // pane 不收绑定: 下一条消息 `--resume` 复活。
  if (cfg.wrc.mirror.maxPanes > 0) {
    const max = cfg.wrc.mirror.maxPanes;
    const sweep = (): void => serialReap("pane cap sweep", async () => {
      // cacheTtl 口径 (wrc.mirror.overflowKeep, 热): 保护窗 = 各会话 prompt cache TTL; 名下还有球在自己手里的未交代 duty 的另外不收
      // (ballInHandUids: 反问了人 / 等同伴回话的不算, 它们醒来靠对方回话, 唤醒泵会 --resume)。recentTalk = 旧行为 (24h, 不加这道)。
      const byTtl = cfg.wrc.mirror.overflowKeep === "cacheTtl";
      const owing = byTtl ? ballInHandNow() : new Set<string>();
      const base = reapVeto();
      const veto = byTtl
        ? (target: string, sid: string): string | undefined => base(target, sid) ?? (owing.has(wizardStore()?.get(target)?.uid ?? "") ? "duty in hand" : undefined)
        : base;
      const r = await bridge.reapOverflow(max, veto, byTtl ? { keepMs: (_t, jsonl) => (jsonl ? cacheTtlSec(jsonl) : 0) * 1000 || 300_000 } : undefined);
      // 超限没收成时也要看得见「为什么」: 按原因计数 (recent / owes open duty / busy / watched …), 以前这里一片沉默。
      const why = Object.values(r.skipped).reduce<Record<string, number>>((m, v) => { const k = v.replace(/\(.*?\)/, "").replace(/:.*$/, "").trim(); return { ...m, [k]: (m[k] ?? 0) + 1 }; }, {});
      if (r.reaped.length || r.orphans.length || Object.keys(why).length) log.info({ reaped: r.reaped.length, targets: r.reaped, orphans: r.orphans.length, skippedBy: why, max, keep: cfg.wrc.mirror.overflowKeep }, "pane cap sweep");
    });
    bridge.onSpawn(sweep);
    // 定时清扫: 无绑定孤儿 (restore 丢绑定留下的老 window) 不靠 spawn 也会攒, 只在
    // onSpawn 数等于没人收。绑定在 store 里启动即读, 新生 pane 有 ORPHAN_GRACE 宽限,
    // 所以启动后扫一次是安全的。
    const periodSec = cfg.wrc.mirror.paneSweepSec;
    if (periodSec > 0) setInterval(sweep, periodSec * 1000).unref();
    setTimeout(sweep, 15_000).unref();
  }

  // 空闲回收 — wrc.mirror.idleReapMin (默认 60, 0=关): 最后一次活动早于 N 分钟的会话 pane
  // 收起, 豁免同上。定时器常驻、每轮现读配置, 所以 config_set 改阈值 / 开关即时生效;
  // 粒度是 IDLE_SWEEP_MS, 实际收起落在 N ~ N+5 分钟之间。只打日志, 不往群里发。
  const IDLE_SWEEP_MS = 5 * 60_000;
  const idleSweep = (): void => {
    const min = cfg.wrc.mirror.idleReapMin;
    if (min <= 0) return;
    serialReap("idle reap sweep", async () => {
      const r = await bridge.reapIdle(min * 60_000, reapVeto());
      // 每轮都留一行 (收没收都记): 否则「sweep 到底跑没跑、为什么没收」只能靠猜。
      log.info({ reaped: r.reaped.length, targets: r.reaped, skipped: r.skipped, idleMin: min }, "idle reap sweep");
    });
  };
  setInterval(idleSweep, IDLE_SWEEP_MS).unref();

  // 「不欠活」的更短一档 — wrc.mirror.idleReapWaitingMin (默认 5, 0=关, 热生效): 名下没有任何持有的未关账
  // (owingUids; 只剩自己派出去等交代的, 或什么账都没有), 且没有定时任务 / 审批 / 待投唤醒 (reapVeto) 的成员,
  // 空闲这么久就收 pane。独立于 idleReapMin (它可以是 0): idleMs 传 0 = 只有短档名单里的 target 是候选。
  // 认不出 uid 的成员一律不进名单 (认不出就不动)。每 60 秒扫, 没收到人不打日志。
  const WAITING_SWEEP_MS = 60_000;
  const waitingSweep = (): void => {
    const min = cfg.wrc.mirror.idleReapWaitingMin;
    if (min <= 0) return;
    serialReap("idle reap (waiting) sweep", async () => {
      const owing = owingUidsNow();
      const targets = new Set((wizardStore()?.all() ?? []).filter((w) => w.uid && !owing.has(w.uid)).map((w) => w.target));
      if (!targets.size) return;
      const r = await bridge.reapIdle(0, reapVeto(), { ms: min * 60_000, targets });
      if (r.reaped.length) log.info({ reaped: r.reaped.length, targets: r.reaped, waitingMin: min }, "idle reap (waiting) sweep");
    });
  };
  setInterval(waitingSweep, WAITING_SWEEP_MS).unref();

  // 暖 shell: 默认 workspace 先养一条空壳, 开机后第一次 spawn 就能直接领 (省掉整段 rc)。
  // 延后到启动那一波过去: 活着几十个会话时 boot 正在恢复一大片 pane, 一条空壳不必去抢
  // 第一波 fork (macOS 无 swap, 瞬时 ENOMEM 就是这么来的)。
  setTimeout(() => void prewarmShell(cfg, cfg.wrc.cwd, log.child({ mod: "mirror", sub: "warm" })), 20_000).unref();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    nodeCards.stop();
    nodeLink.stop();
    nodeDownlink?.stop();
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutdown signal");
    scheduler.stop();
    steward?.stop();
    tasks.stop();
    netWatch.stop();
    // 同 POST /shutdown: 先把挂着的审批长轮询了结成「稍后续接」, 再关连接。
    log.info(drainForReload(), "pending drained for reload");
    // 先等已收下的人话处理完 (图片下载 + 落账 + 唤醒入账) 再进硬退出倒计时: 22:26 的 reload 就是在这一步之前
    // 把正在下载图片的飞书图文吃掉的。有上限, 超时照退 (看门狗在它之后才装, 总时长 = drain 上限 + 看门狗)。
    const stuck = await inboundPort.drain(SHUTDOWN_INBOUND_DRAIN_MS).catch(() => -1);
    log.info({ stuck, limitMs: SHUTDOWN_INBOUND_DRAIN_MS }, stuck === 0 ? "inbound drained" : "inbound drain 超时, 仍有在途入站将被丢弃");
    // Hard-exit watchdog: http.close() blocks until every in-flight connection
    // (long-poll approvals, keep-alive) drains, which can hang forever. SIGTERM
    // (launchctl bootout / systemctl stop) must never wedge on that — force exit.
    // 先装看门狗再停传输: 传输的 stop (企微 ws.shutdown / 微信 wx.stop / Slack disconnect) 都在它的保护之下, 且各自带超时。
    setTimeout(() => process.exit(0), 1500).unref();
    await registry.stop(1000).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    await Promise.allSettled([ws.shutdown(), http.close()]);
    process.exit(0);
  };
  http.register("POST /shutdown", (_req, res) => {
    json(res, 200, { ok: true });
    return shutdown("HTTP");
  });
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // 其余传输: 路由与 room 块都装好了才开收 (微信首轮 getupdates 会立刻带回 reload 期间人发的话, 游标随即前移 —— 早了就是永久丢)。
  // 不 await: 单个传输起不来只记成 lifecycle fatal, 不拖垮别的、也不挡 daemon ready。
  void registry.start(inboundSink, { except: ["wecom"] });
  // 启动 10s 后记一行各端点的连接小结 (单个端点起不来已有 lifecycle fatal 行; 这里让「哪些端点在线」一眼可见, 同 `corps status` 的 transports)。
  const endpointSummary = setTimeout(() => log.info({ transports: endpointLines(endpointsNow()) }, "transports summary"), 10_000);
  endpointSummary.unref();
  try {
    await ws.ready;
    log.info("daemon ready");
  } catch (e) {
    log.fatal({ err: (e as Error).message }, "WS fatal — exiting");
    fatalExit("WS fatal", { err: (e as Error).message });
  }
};

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error("[corps-daemon] fatal:", e);
  process.exit(1);
});
