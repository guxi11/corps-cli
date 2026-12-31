import { isHeadlessPane } from "../../shared/headless.js";
import { headlessDriver } from "./driver-headless.js";
import { agentCli } from "./cli/index.js";
import { BRAND_EMOJI } from "../../shared/brand-ids.js";
import { existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { expandHome } from "../../shared/paths.js";
import { sleep, mapLimit } from "../../shared/std.js";
import { activeBackends, backendForPath, type CliBackendName } from "../../shared/cli-backends.js";
import { isModalPane } from "../../shared/modal-pane.js";
import { runTmux } from "../spawn-tmux.js";
import { registrySnapshot, sessionOnPane, watchRegistry } from "../corps-session.js";
import { waitForIdle, type IdleResult } from "../wait-idle.js";
import { labelFor, tagOfKey, baseOfKey, stripSigil, displayName, isInternalKey } from "../../shared/session-label.js";
import { chatNameOf, listChatNames, peerAddress } from "../chat-name.js";
import { paneIsBusy, lastRecordMs, summarizeTail, lastAssistantText, lastReply, replyToPeer as replyToPeerIn, lastContextTokens, talkRounds, openToolUses, refusedTail, turnClosed, renderDialog, peekDialogOf, type PeerInfo, type PeerReply } from "../peers.js";
import { capturePaneTail, readPaneInput, paneRunsShell, probePane } from "./pane-io.js";
import { createGatedCapture, isShellCommand, paneTable, presentIn } from "./pane-table.js";
import type { MirrorDeps, AttachState } from "./types.js";
import type { SessionTable } from "./table.js";


export interface StatusDeps extends MirrorDeps {
  detach: (a: AttachState, reason: string) => void;
  tmuxPaneAlive: (paneId: string) => Promise<boolean>;
  paneUsable: (paneId: string, jsonlPath: string) => Promise<boolean>;
  expandedDefaultCwd: string;
  chatCwdFallback: (target: string) => { pending: string; running: string };
  /** 该绑定未收口的 brief 气泡上的瞬态正文 (CoT 进度行); 没有未收口气泡 = undefined (呈现状态归 presenter, 这里只问)。 */
  openBubbleProgress: (a: AttachState) => string[] | undefined;
}
/** 会话信息 / cwd 读写 / 图谱 / 忙闲判定 / 对端读侧 (S14–S16)。 */
export const createStatus = (table: SessionTable, deps: StatusDeps) => {
  const { cfg, log } = deps;
  const { byTarget } = table;
  const { detach, tmuxPaneAlive, paneUsable, expandedDefaultCwd, chatCwdFallback } = deps;
  const identity = deps.identity;
  /** 一个会话此刻的硬事实 —— whoami / 交接判断要用的那几个数。 */
  const sessionInfo = (target: string): { sessionId: string; jsonlPath: string; cwd: string; cli: CliBackendName; model: string; effort: string; tmuxPane: string; contextTokens: number } | undefined => {
    const a = byTarget.get(target);
    const rec = a ? undefined : deps.store.get(target);
    const sessionId = a?.sessionId ?? rec?.sessionId ?? "";
    const jsonlPath = a?.jsonlPath ?? (rec?.jsonlPath ? expandHome(rec.jsonlPath) : "");
    if (!sessionId || !jsonlPath) return undefined;
    return {
      sessionId,
      jsonlPath,
      cwd: a?.runningCwd || rec?.cwd || "",
      cli: backendForPath(jsonlPath).name,
      model: a?.model || rec?.model || "",
      effort: a?.effort || rec?.effort || "",
      tmuxPane: a?.tmuxPane ?? rec?.tmuxPane ?? "",
      // 惰性: 读 transcript 尾巴 (64K 起, 最多 2MB), 只要 pane / sid 的调用方 (调度器每秒逐行问) 不该替它付。
      get contextTokens() { return lastContextTokens(jsonlPath); },
    };
  };

  const getCwd = (target: string): { runningCwd: string; pendingCwd: string; defaultCwd: string } => {
    // pendingCwd is chat-scoped — a `set_workspace` from any sibling session
    // queues the switch for the whole chat. runningCwd stays per-session (each
    // pane has its own spawn dir).
    const chat = chatCwdFallback(target);
    const pending = chat.pending;
    const a = byTarget.get(target);
    if (a) return { runningCwd: a.runningCwd || expandedDefaultCwd, pendingCwd: pending, defaultCwd: expandedDefaultCwd };
    const rec = deps.store.get(target);
    if (rec) return { runningCwd: rec.cwd?.trim() || expandedDefaultCwd, pendingCwd: pending, defaultCwd: expandedDefaultCwd };
    return { runningCwd: chat.running || expandedDefaultCwd, pendingCwd: pending, defaultCwd: expandedDefaultCwd };
  };

  /** getCwd 的事实部分 (不掺默认目录): 附着的看 pane, 其次记录, 再其次聊天级 base 的 running。 */
  const knownCwd = (target: string): { runningCwd: string; pendingCwd: string; defaultCwd: string } => {
    const chat = chatCwdFallback(target);
    const a = byTarget.get(target);
    const running = a ? (a.runningCwd ?? "").trim() : (deps.store.get(target)?.cwd ?? "").trim() || chat.running;
    return { runningCwd: running, pendingCwd: chat.pending, defaultCwd: expandedDefaultCwd };
  };

  // Write `pendingCwd` to the BASE principal so the switch applies chat-wide —
  // the next /new or self-handoff in any tagged/untagged session picks it up. `set_workspace`
  // from a tagged session still writes to the shared slot, not the tagged
  // session's own record, matching "sessions share the chat's cwd".
  const setPendingCwd = (
    target: string,
    cwd: string,
  ): { ok: boolean; reason?: string; runningCwd: string; pendingCwd: string } => {
    const trimmed = (cwd ?? "").trim();
    if (!trimmed) return { ok: false, reason: "empty cwd", runningCwd: "", pendingCwd: "" };
    const expanded = expandHome(trimmed);
    if (!expanded.startsWith("/")) return { ok: false, reason: "cwd must be absolute (or start with ~)", runningCwd: "", pendingCwd: "" };
    const base = baseOfKey(target);
    const callerA = byTarget.get(target);
    const callerRunning = callerA?.runningCwd?.trim() || deps.store.get(target)?.cwd?.trim() || expandedDefaultCwd;
    const baseA = byTarget.get(base);
    if (baseA) {
      baseA.pendingCwd = expanded;
      deps.store.set(base, {
        sessionId: baseA.sessionId,
        jsonlPath: baseA.jsonlPath,
        tmuxSession: baseA.tmuxSession || undefined,
        tmuxPane: baseA.tmuxPane || undefined,
        cwd: baseA.runningCwd || undefined,
        cwdConfirmed: deps.store.get(base)?.cwdConfirmed,
        charterOwed: deps.store.get(base)?.charterOwed,
        pendingCwd: baseA.pendingCwd || undefined,
      });
      log.info({ target, base, runningCwd: callerRunning, pendingCwd: expanded }, "setPendingCwd (chat-scoped, live base)");
      return { ok: true, runningCwd: callerRunning, pendingCwd: expanded };
    }
    const baseRec = deps.store.get(base);
    if (baseRec) {
      deps.store.set(base, { ...baseRec, pendingCwd: expanded });
      log.info({ target, base, runningCwd: callerRunning, pendingCwd: expanded }, "setPendingCwd (chat-scoped, persisted base)");
      return { ok: true, runningCwd: callerRunning, pendingCwd: expanded };
    }
    // No base binding yet (caller is a tagged session created before any
    // default session existed). Fall back to writing on the caller's own
    // record so the pending switch isn't lost — the next default /new will
    // then inherit via chatCwdFallback and normalize onto the base.
    if (callerA) {
      callerA.pendingCwd = expanded;
      deps.store.set(target, {
        sessionId: callerA.sessionId,
        jsonlPath: callerA.jsonlPath,
        tmuxSession: callerA.tmuxSession || undefined,
        tmuxPane: callerA.tmuxPane || undefined,
        cwd: callerA.runningCwd || undefined,
        cwdConfirmed: deps.store.get(target)?.cwdConfirmed,
        charterOwed: deps.store.get(target)?.charterOwed,
        pendingCwd: callerA.pendingCwd || undefined,
      });
      log.info({ target, runningCwd: callerA.runningCwd, pendingCwd: callerA.pendingCwd }, "setPendingCwd (fallback: no base, wrote to caller)");
      return { ok: true, runningCwd: callerA.runningCwd, pendingCwd: callerA.pendingCwd };
    }
    const callerRec = deps.store.get(target);
    if (callerRec) {
      deps.store.set(target, { ...callerRec, pendingCwd: expanded });
      log.info({ target, runningCwd: callerRec.cwd, pendingCwd: expanded }, "setPendingCwd (fallback: no base, wrote to caller persist)");
      return { ok: true, runningCwd: callerRec.cwd?.trim() || expandedDefaultCwd, pendingCwd: expanded };
    }
    return { ok: false, reason: "no mirror binding for target — send a message in the chat first", runningCwd: "", pendingCwd: "" };
  };

  // ── Peer graph (sibling sessions of one chat) ────────────────────────
  // 关一个会话的 pane。`drop` = /kill: 连绑定一起删, 下一条消息另起白板; 否则只是睡着 (同 pane cap 的 reap), 绑定留着、`--resume` 带全上下文复活。
  const downPane = async (target: string, drop: boolean): Promise<{ ok: boolean; reason?: string }> => {
    // paneOf (not byTarget.get) so a binding surviving only in the persisted
    // store — e.g. after a reload that couldn't re-attach — is still killable.
    const a = byTarget.get(target);
    const stored = deps.store.get(target);
    const pane = a?.tmuxPane || paneOf(target);
    const sid = a?.sessionId ?? stored?.sessionId;
    const birth = identity.birthTokenOf(target);
    const same = (): boolean => byTarget.get(target) === a && (a?.tmuxPane || paneOf(target)) === pane
      && (a?.sessionId ?? deps.store.get(target)?.sessionId) === sid && identity.birthTokenOf(target) === birth;
    const replaced = { ok: false, reason: "target identity changed during pane cleanup; cleanup withheld" };
    if (!a && !pane && !stored) return { ok: false, reason: "no session bound to target" };
    if (pane && (await tmuxPaneAlive(pane))) {
      if (!same()) return replaced;
      // Esc first, like /stop: a mid-generation CLI gets a beat to unwind and
      // flush its transcript before the TTY is yanked out from under it.
      await runTmux(["send-keys", "-t", pane, "Escape"]);
      await sleep(250);
      if (!same()) return replaced;
      const r = await runTmux(["kill-pane", "-t", pane]);
      if (r.code !== 0) return { ok: false, reason: `kill-pane failed: ${r.stdout.slice(-200) || r.code}` };
    }
    // A late stop must not detach a new wizard that reused this target/name.
    if (!same()) return replaced;
    if (a) detach(a, drop ? "/kill" : "sleep");
    if (!drop) {
      log.info({ target, sessionId: a?.sessionId, pane }, "mirror sleep — pane killed, binding kept");
      return { ok: true };
    }
    // Drop the persisted record too — keeping it would let the next inbound
    // resurrect this very session via the dead-pane `--resume` self-heal,
    // which is the opposite of what /kill means. The chat then auto-spawns a
    // fresh session on its next message.
    deps.store.drop(target);
    log.info({ target, sessionId: a?.sessionId, pane }, "mirror /kill — pane killed, binding dropped");
    return { ok: true };
  };

  // A chat's sessions are exactly the keys sharing its base principal: the
  // untagged default plus every `#tag`. Live attachments are the truth; the
  // persisted store fills in cold bindings so a peer nobody has talked to since
  // the last reload is still discoverable (and revivable) rather than invisible.
  const allTargets = (): string[] => {
    const keys = new Set([...byTarget.keys(), ...Object.keys(deps.store.all())]);
    return Array.from(keys).sort();
  };
  const chatTargets = (target: string): string[] => {
    const base = baseOfKey(target);
    return allTargets().filter((k) => baseOfKey(k) === base);
  };

  // peer 寻址只接受全局 wizard 名字或完整 target key。
  const resolvePeerTag = (
    self: string,
    ref: string,
  ): { ok: true; target: string; foreign: boolean } | { ok: false; reason: string; candidates?: string[] } => {
    const raw = stripSigil(ref);
    const all = allTargets();
    const hit = (target: string) => ({ ok: true as const, target, foreign: baseOfKey(target) !== baseOfKey(self) });
    if (!raw) return hit(baseOfKey(self));
    if (/^(user|chat|group|external_user):/.test(raw)) {
      return all.includes(raw) ? hit(raw) : { ok: false, reason: `no running session '${raw}'` };
    }
    // 名字属于身份 (§2): 优先落「身份在调用方本聊天的化身」(A 群里的 chat_ask 点名只找
    // A 群的化身, 不串 B 群的); 身份在本聊天没有化身时回落锚点化身 (旧世界的跨群寻址)。
    const named = identity.manifestationOf(raw, baseOfKey(self));
    if (named && all.includes(named)) return hit(named);
    if (named) return { ok: false, reason: `member '${raw}' exists but its session is not running — respawn it (spawn) or pick another` };
    return {
      ok: false,
      reason: `no member named '${raw}' — wizard_roster lists every name`,
      candidates: all.map((k) => peerAddress(cfg, k)),
    };
  };

  /** 已知的每个 chat:命名的 + 有会话在跑的。`name` 为空即"还没起名",那就是
   *  它暂时只能靠全局唯一 tag 被找到的原因。 */
  const chatRoster = (self: string): Array<{ base: string; name: string; self: boolean; targets: string[] }> => {
    const bases = new Set([
      ...listChatNames(cfg).map((c) => c.base),
      ...allTargets().map(baseOfKey),
      baseOfKey(self),
    ]);
    // 内部会话 (记忆整理者) 的 home 不是聊天: 不列、不补名。
    return [...bases].filter((b) => b && !isInternalKey(b)).sort().map((base) => ({
      base,
      name: chatNameOf(cfg, base),
      self: base === baseOfKey(self),
      targets: allTargets().filter((k) => baseOfKey(k) === base),
    }));
  };

  const paneOf = (target: string): string =>
    byTarget.get(target)?.tmuxPane || deps.store.get(target)?.tmuxPane || "";
  const jsonlOf = (target: string): string =>
    expandHome(byTarget.get(target)?.jsonlPath || deps.store.get(target)?.jsonlPath || "");
  // pane 回收 (上限 / 空闲) 共用: 一次 list-panes 同时回答「活着吗」和「有人盯着吗」——
  // 跑了几个月的机器上 allTargets 是几百个 key, 见 target 就问 tmux 会打穿 fd (同
  // worldPeers 的 WORLD_PROBE 取舍)。`watchedBy` 的键集合就是活着的 pane。
  const paneSnapshot = async (): Promise<{ rows: string[][]; watchedBy: Map<string, boolean> } | undefined> => {
    const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{window_active}:#{session_attached}\t#{session_name}\t#{pane_pid}"]);
    if (snap.code !== 0) return undefined;
    const rows = snap.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
    const watchedBy = new Map(rows.map(([id = "", w = ""]) => {
      const [wActive, sAttached] = w.split(":");
      return [id, wActive === "1" && sAttached !== "0"] as const;
    }));
    return { rows, watchedBy };
  };
  // 收一个 pane; 返回没收成的原因, 收掉了返回 undefined。
  const putDownPane = async (pane: string, watchedBy: Map<string, boolean>): Promise<string | undefined> => {
    // 人正盯着这个 window —— 收掉他的视野比省下那点内存更讨嫌。
    if (watchedBy.get(pane)) return "watched";
    // 截屏判忙 (TUI spinner 脚注): 长工具调用 / 停在审批里都还是这一轮, 不收。
    if (paneIsBusy(await capturePaneTail(pane, 12))) return "busy";
    // 与 killPane 同款前戏: Esc 给生成中的 CLI 一个收束落盘的机会。
    await runTmux(["send-keys", "-t", pane, "Escape"]);
    await sleep(250);
    const r = await runTmux(["kill-pane", "-t", pane]);
    return r.code === 0 ? undefined : `kill-pane failed: ${r.stdout.slice(-120) || r.code}`;
  };
  const inputSessionInfo = (target: string): { sessionId: string; jsonlPath: string } | undefined => {
    const pane = paneOf(target);
    const transcript = jsonlOf(target);
    if (!pane || !transcript) return undefined;
    const cli = agentCli(backendForPath(transcript));
    if (cli.sessionStartOnPane) {
      const session = cli.sessionStartOnPane(pane);
      return session && { sessionId: session.sessionId, jsonlPath: session.jsonlPath };
    }
    // 只喂调度器 (message-events 的 transcript / sessionId 适配器): 每秒逐行问, 走目录快照。
    const live = activeBackends().map((b) => sessionOnPane(b.homeDir, pane, registrySnapshot)).find((s) => s?.pane === pane);
    return live && { sessionId: live.sessionId, jsonlPath: join(dirname(transcript), `${live.sessionId}.jsonl`) };
  };

  // Busy comes from the native lifecycle or an interrupt hint. A dead/unbound pane is
  // reported idle, not busy: "nothing is running there" is the truthful answer
  // so a wait does not block forever on a session that vanished.
  // 只读状态探针 (判忙 / 名册 / 存活展示 / 泵的 live 预判) 先查全场 pane 表 (pane-table.ts), 不逐 pane spawn:
  // 在表里 = 活着; 号不比表新却不在 = 没了; 无头 / 表取不到 / 号比表新 → 照旧现问。最多旧 TABLE_TTL_MS ——
  // 注入 / 收 pane / idleNow 这类要动手的判断不走这里。
  const aliveSeen = async (pane: string): Promise<boolean> => {
    const t = isHeadlessPane(pane) ? undefined : await paneTable.get();
    return (t && presentIn(t, pane)) ?? tmuxPaneAlive(pane);
  };
  const shellSeen = async (pane: string): Promise<boolean> => {
    const row = isHeadlessPane(pane) ? undefined : (await paneTable.get())?.rows.get(pane);
    return row ? isShellCommand(row.cmd) : paneRunsShell(pane);
  };
  // 判忙读屏: 输出没动过的 pane 复用上一次的屏 (活动时间门, 同 picker 哨兵)。
  const captureSeen = createGatedCapture(paneTable, capturePaneTail);
  const paneBusy = async (pane: string): Promise<boolean> =>
    !!pane && (await aliveSeen(pane)) && paneIsBusy(await captureSeen(pane, 12));

  // 无头会话 (`hl:` pane) 的忙闲由驱动直接答: 写入到 result 之间算忙, 没有 spinner 可抓。
  const headlessBusy = (pane: string): boolean | undefined => (isHeadlessPane(pane) ? headlessDriver()?.busy(pane) ?? false : undefined);
  /** session log 里悬着工具调用 (发了 tool_use 还没等回 tool_result) = 工具正在执行 —— 这是「在跑」
   *  最硬的证据, 且优先于 pane 截屏: 长工具调用期间 transcript 不写行, 注册表可能还不认这个 pane
   *  (codebuddy), 而 pane 脚注可能认不出 (非 Claude 后端 / 被调暗 / 自定义 TUI)。
   *  只认当前 CLI 进程发出的调用 (注册表 live 的 startedAt 口径); 注册表不认得时要求前台不是
   *  shell —— 上一个进程留下的悬空调用不算。 */
  const transcriptBusy = async (target: string, pane: string): Promise<boolean> => {
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    if (live) return hanging(target, live.sessionId, live.startedAt);
    const jsonl = jsonlOf(target);
    if (!jsonl || !existsSync(jsonl) || !openToolUses(jsonl).length) return false;
    return !(await shellSeen(pane));
  };
  const isBusyProbe = async (target: string, pane: string): Promise<boolean> => {
    const verdict = idleVerdict(target);
    if (verdict === false) return true;
    // 注册表认不出这个 pane (codebuddy / 旧版 / 会话已换): 先看 session log 里悬着的工具调用, 再看 pane 截屏。
    if (verdict === undefined && await transcriptBusy(target, pane)) return true;
    return paneIsBusy(await captureSeen(pane, 12));
  };
  const isBusy = async (target: string): Promise<boolean> => {
    const pane = paneOf(target);
    const hl = headlessBusy(pane);
    if (hl !== undefined) return hl;
    return !!pane && (await aliveSeen(pane)) && isBusyProbe(target, pane);
  };
  /** 调用方刚探过 pane 活着: 不再重复 display-message (isBusy + paneBusy 各问一遍, 一个 pane 白白多 spawn 两次)。 */
  const isBusyKnownAlive = async (target: string, pane: string): Promise<boolean> =>
    headlessBusy(pane) ?? isBusyProbe(target, pane);

  // 「它这一轮结束了、可以投了」。注册表认得这个 pane 时以它为准: status 在整轮里
  // (工具调用之间、PreToolUse 审批 hook 挂着时) 一直是 busy, 只在轮结束那一刻翻成
  // idle —— 所以不必抽样 spinner, 也不必连数几次安静来排除工具间隙。idle 却悬着工具
  // 调用 = 停在本地审批框上等人点, 不算闲。注册表不认得 (codebuddy / 旧版 CC /
  // 会话已退出) 返回 undefined, 交给 pane 裁决。
  const idleVerdict = (target: string): boolean | undefined => {
    const path = jsonlOf(target);
    const fromTranscript = path ? agentCli(backendForPath(path)).idleFromTranscript?.(path, paneOf(target)) : undefined;
    return fromTranscript ?? registryVerdict(target);
  };
  /** 注册表这一层 (不含转录旁证)。 */
  const registryVerdict = (target: string): boolean | undefined => {
    const pane = paneOf(target);
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    if (!live) return undefined;
    if (live.status === "busy") return false;
    if (live.status !== "idle") return undefined;
    return !hanging(target, live.sessionId, live.startedAt);
  };
  /** 闲着却悬着工具调用 = 停在审批卡 / 本地弹窗上。resume / fork 会换 sid: 悬着的
   *  调用记在注册表报的当前那份 transcript 里。 */
  const hanging = (target: string, sid: string, startedAt = 0): boolean => {
    const bound = jsonlOf(target);
    const jsonl = bound ? join(dirname(bound), `${sid}.jsonl`) : "";
    // 只数这个 CLI 进程启动之后发出的调用: 重生 / resume 的 pane 读到的是上一个进程被杀时
    // 留在 transcript 里的悬空调用, 它没有任何审批在等 —— 误判成「停在审批卡」会让
    // requireIdle 的唤醒永远贴不进去 (BobZane 循环的第二半)。
    return !!jsonl && existsSync(jsonl) && openToolUses(jsonl, startedAt).length > 0;
  };
  const parkedNow = (target: string): boolean => {
    const pane = paneOf(target);
    // 无头: 这一轮没完 (忙) 而转录里悬着本进程发出的工具调用 = 停在审批卡上。
    if (isHeadlessPane(pane)) {
      const p = headlessDriver()?.info(pane);
      return !!p?.busy && hanging(target, p.sessionId, p.startedAt);
    }
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    return live?.status === "idle" && hanging(target, live.sessionId, live.startedAt);
  };
  /** 停在 CLI 自己的确认框上等人按键 (如审批 hook 预算耗尽后降级成原生确认): 会话状态是 waiting (不是 idle),
   *  工具调用悬着, 且当前屏幕上确有一个确认框 —— 三者同时成立才算。与 parkedNow (等审批卡) 是两种停靠:
   *  卡在 IM 里点, 这个要去它的终端点, 逾期升级的文案因此不同。只读一次当前屏幕, 无头 / 认不得的后端 = false。 */
  const parkedOnPrompt = async (target: string): Promise<boolean> => {
    const pane = paneOf(target);
    if (!pane || isHeadlessPane(pane)) return false;
    const live = activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean);
    if (live?.status !== "waiting" || !hanging(target, live.sessionId, live.startedAt)) return false;
    return isModalPane(await capturePaneScreen(pane)).modal;
  };
  /** 这一轮此刻有在飞的工具调用 (tool_use 后还没有 tool_result) —— 与 parkedNow 不同, 不看
   *  会话状态: 工具执行期间 transcript 不写行, room-hub 的判忙只看 lastRecordAt 会把长工具
   *  调用误判成卡死 (12-06 事故: 6m48s 的 run_channel_round 被 Esc)。resume 重生读到上一个
   *  进程留下的悬空调用不算 (同 hanging 的 startedAt 口径); 注册表不认这个 pane 时退回绑定
   *  transcript 直接数。 */
  const inFlightNow = (target: string): boolean => {
    const pane = paneOf(target);
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    if (live) return hanging(target, live.sessionId, live.startedAt);
    const jsonl = jsonlOf(target);
    return !!jsonl && existsSync(jsonl) && openToolUses(jsonl).length > 0;
  };
  /** 这个会话的最近一次回复被 safety classifier 拦下、此后没有新进展: 它不是「忙」而是「写不出回复」,
   *  重投只会再被拦一次 (room-hub 据此不再 Esc / 重贴, 改写一行系统提示)。只认当前 CLI 进程发出的拦截
   *  (旁注时刻 ≥ 进程 startedAt): --resume 重生读到的是上一个进程留下的旧旁注, 不算 —— 否则新 pane 永远等不到
   *  第一次投递来翻篇。注册表认不出 pane (codebuddy) 时按旁注本身判。 */
  const refusedNow = (target: string): boolean => {
    const jsonl = jsonlOf(target);
    if (!jsonl || !existsSync(jsonl)) return false;
    const at = refusedTail(jsonl);
    if (at <= 0) return false;
    const pane = paneOf(target);
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    return !live || at >= live.startedAt;
  };
  /** 当前屏幕, 不含 scrollback (裸 -p, 纯文本): 弹窗/布局判据只认它 —— scrollback 里已答过的
   *  confirm 永远在那儿, 拿它判 modal 会把 pane 永久判成「停在弹窗上」焊死 (同 detectModalPicker
   *  上面 1367-1371 的警告)。 */
  const capturePaneScreen = async (target: string): Promise<string> => {
    const r = await runTmux(["capture-pane", "-t", target, "-p"]);
    return r.ok ? r.stdout : "";
  };
  const idleNow = async (target: string): Promise<boolean> => {
    // 四个否决点各留一行 debug: 判错时只看这几条就知道卡在哪 (2026-11-27 事故: 一个 pane 被判忙
    // 12 分钟, 四个分支一条日志都没有, 只能靠事后抓屏猜)。
    // An interrupt footer vetoes stale idle records; never strip its dim text.
    if (await isBusy(target)) {
      log.debug({ target, pane: paneOf(target), why: "busy" }, "idleNow: 否 — 底部 spinner/中断提示");
      return false;
    }
    // 无头: 没在一轮里就是闲 (没有输入框 / 弹窗可判); 进程不在 = 不闲, 同 pane 不在。
    if (isHeadlessPane(paneOf(target))) return headlessDriver()?.alive(paneOf(target)) === true;
    // 转录旁证 (claude / codebuddy 的「确定闲」) 不够格替掉下面的 pane 存活 / 弹窗 / 输入框检查, 只认注册表。
    const jsonl = jsonlOf(target);
    const registry = jsonl && agentCli(backendForPath(jsonl)).idleFromTranscriptSoft ? registryVerdict(target) : idleVerdict(target);
    if (registry !== undefined) {
      if (!registry) log.debug({ target, pane: paneOf(target), why: "registry" }, "idleNow: 否 — 注册表说忙");
      return registry;
    }
    const pane = paneOf(target);
    if (!pane || !(await tmuxPaneAlive(pane))) {
      log.debug({ target, pane, why: "no-live-pane" }, "idleNow: 否 — pane 不在了");
      return false;
    }
    const { cap, box } = await readPaneInput(pane);
    if (paneIsBusy(cap)) {
      log.debug({ target, pane, why: "pane-busy" }, "idleNow: 否 — 抓屏里有 spinner/中断提示");
      return false;
    }
    // modal 只认当前屏幕: readPaneInput 带 -S -24 会读进 24 行 scrollback。
    const modal = isModalPane(await capturePaneScreen(pane));
    if (modal.modal) {
      log.debug({ target, pane, why: "modal", title: modal.title }, "idleNow: 否 — 屏上有弹窗");
      return false;
    }
    // 注册表说不出 (codebuddy 的注册表没有 status) 时, 转录里这一轮紧跟正文落了轮终记录
    // (turn-metrics) 就是确定闲了, 不必再认出输入框 —— 只读屏曾把闲了 5 分钟的 owner 一直
    // 判成不闲, 回执卡在收件箱里直到它下一轮结束。CLI 退回 shell 的 pane 照旧不算。
    const path = jsonlOf(target);
    if (path && turnClosed(path)) return !(await paneRunsShell(pane));
    if (!(cap.trim() && box.known)) {
      log.debug({ target, pane, why: "no-composer", boxKnown: box.known, capLen: cap.length }, "idleNow: 否 — 认不出输入框");
      return false;
    }
    return true;
  };

  // 前台是 shell = 里面的 CLI 已经退出 (被 earlyoom SIGTERM / 崩了 / 人 exit): 与 pane 已死同样是冷会话。
  // 只看 tmux 存活会把它当「活 pane 忙着」—— idleNow 认不出输入框恒为否, room 泵永远「目标忙, 等它这一轮结束」
  // 而不去 --resume 重生 (loop-3 事故: 12-27 12:37 CLI 被杀, 人的话投进去后再没人回, 后续投递全卡在判忙)。
  const paneAliveFor = async (target: string): Promise<boolean> => {
    const pane = paneOf(target);
    return !!pane && (await aliveSeen(pane)) && !(await shellSeen(pane));
  };

  // 等到它闲下来, 事件驱动: 注册表目录一有写入就重判, 翻成 idle 的那一刻即返回。
  // 兜底轮询只防 watch 漏事件 (以及悬着的审批被点掉后 status 没再动的边角)。
  const IDLE_SAFETY_POLL_MS = 1000;
  const untilIdle = (
    target: string,
    timeoutMs: number,
    { aborted = () => false, confirm = 2 }: { aborted?: () => boolean; confirm?: number } = {},
  ): Promise<IdleResult> => {
    // A vanished pane ends a wait, but must not become eligible for injection.
    const waiting = async (t: string): Promise<boolean> =>
      !!paneOf(t) && (await tmuxPaneAlive(paneOf(t))) && !(await idleNow(t));
    if (idleVerdict(target) === undefined) return waitForIdle(target, waiting, timeoutMs, aborted, { rampMs: 0, confirm });
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: IdleResult): void => {
        if (done) return;
        done = true;
        unwatch.forEach((f) => f());
        clearInterval(tick);
        clearTimeout(timer);
        resolve(r);
      };
      // 会话中途退出 (注册表不认得了): pane 也不忙就是「那里什么都没在跑」, 与 isBusy 同一口径。
      const check = async (): Promise<void> => {
        if (done) return;
        if (aborted()) { finish({ idle: false, reason: "stopped" }); return; }
        if (!(await waiting(target))) finish({ idle: true });
      };
      const unwatch = activeBackends().map((b) => watchRegistry(b.homeDir, () => void check()));
      const tick = setInterval(() => void check(), IDLE_SAFETY_POLL_MS);
      const timer = setTimeout(() => finish({ idle: false, reason: "idle wait timed out" }), timeoutMs);
      void check();
    });
  };

  const lastText = (target: string): string => {
    const p = jsonlOf(target);
    return p ? lastAssistantText(p, 4000) : "";
  };
  const replySince = (target: string, sinceMs = 0): string => {
    const p = jsonlOf(target);
    return p ? lastReply(p, sinceMs) : "";
  };
  const replyToPeerSince = (target: string, fromName: string, sinceMs = 0, turn?: string): PeerReply | undefined => {
    const p = jsonlOf(target);
    return p ? replyToPeerIn(p, fromName, sinceMs, turn) : undefined;
  };
  /** 绑着的 pane 还能用 (存在、且不是别人的窗口) —— 不重生、不猜。 */
  const paneLiveOf = async (target: string): Promise<boolean> => {
    const a = byTarget.get(target);
    return a?.tmuxPane ? paneUsable(a.tmuxPane, a.jsonlPath) : false;
  };
  const paneState = async (target: string): Promise<"live" | "missing" | "unknown"> => {
    const binding = byTarget.get(target) ?? deps.store.get(target);
    if (!binding?.tmuxPane || !binding.jsonlPath) return "missing";
    const { state } = await probePane(binding.tmuxPane, expandHome(binding.jsonlPath));
    return state === "session" ? "live" : state === "gone" || state === "shell" ? "missing" : "unknown";
  };

  // ── 未收口气泡的引用判定 ────────────────────────────────────────────
  // tag 会话的 last stream 未收口时, 群里最新那条气泡是瞬态的: 详情链接 URL +
  // 最新一条实时 CoT/工具行。引用它要的是路由,
  // 不是把这些中间态贴回 prompt —— 判定命中 ⇒ 调用方只保留 tag, 正文丢弃。
  // URL 必须先于 canon 剥掉: canonForCompare 只剩字母数字, host/path 的字符会
  // 永远卡住比对。两侧同剥, 才在同一层级上比。
  const OPEN_QUOTE_URL_RE = /https?:\/\/\S+/g;
  const quoteCanon = (s: string): string => s.replace(OPEN_QUOTE_URL_RE, " ").replace(/[^\p{L}\p{N}]/gu, "");
  const openBubbleBodies = (a: AttachState): string[] => {
    return deps.openBubbleProgress(a) ?? [];
  };
  const isOpenBubbleQuote = (target: string, quoted: string): boolean => {
    const a = byTarget.get(target);
    if (!a) return false;
    const bodies = openBubbleBodies(a);
    if (bodies.length === 0) return false;
    const qc = quoteCanon(quoted);
    // 剥掉 URL 后什么都不剩 ⇒ 引用的只是链接头 + "…" 这类纯 chrome, 直接命中。
    if (!qc) return true;
    return bodies.some((b) => quoteCanon(b).includes(qc));
  };

  // 一个 target 的完整画像。本 chat 的兄弟和外 chat 的 peer 走同一条,只有
  // `self` / `address` 因观察者而异 —— 地址本来就是相对调用方说的话。
  // `probe:false` = 不碰 tmux (alive / busy 按冷处理): 给超出探活上限的那些用, 见 foreignPeers。
  // `livePanes` = 调用方刚做过的一次 list-panes 快照: 在里面就是活的 (正面证据, 省一次 display-message fork);
  // 不在里面不能判死 (快照之后才生的 pane), 照旧补问一次。
  const peerInfoOf = async (t: string, self: string, probe = true, livePanes?: { has: (pane: string) => boolean }): Promise<PeerInfo> => {
    const a = byTarget.get(t);
    const rec = deps.store.get(t);
    const jsonlPath = jsonlOf(t);
    const pane = paneOf(t);
    const paneAlive = pane && probe ? !!livePanes?.has(pane) || await aliveSeen(pane) : false;
    const tag = tagOfKey(t);
    const name = displayName(t);
    // 只认真记录, 不信外部 mtime (metadata 行 / 重写会把闲置 transcript 碰新) —— 同 transcriptActiveAt。
    let lastActivity = 0;
    try { if (jsonlPath) lastActivity = lastRecordMs(jsonlPath) || statSync(jsonlPath).mtimeMs; } catch { /* not written yet */ }
    // 摘要是惰性的: 名册 (最大的调用方) 有自己的一行摘要 (lastExchange) 不读这个, 以前每次全量 summarizeTail
    // 几百份 transcript 只为了被覆盖。真有人读 (rolepage 世界快照 / peers 列表) 才算, 且 summarizeTail 自带缓存。
    let summary: string | undefined;
    return {
      target: t,
      tag,
      chat: chatNameOf(cfg, t),
      address: peerAddress(cfg, t),
      label: name ? labelFor(name) : BRAND_EMOJI,
      sessionId: a?.sessionId || rec?.sessionId || "",
      jsonlPath,
      cwd: a?.runningCwd || rec?.cwd || expandedDefaultCwd,
      cli: jsonlPath ? backendForPath(jsonlPath).name : (activeBackends()[0]?.name ?? "claude"),
      model: a?.model || rec?.model || "",
      tmuxPane: pane,
      attached: !!a,
      paneAlive,
      busy: paneAlive ? await isBusyKnownAlive(t, pane) : false,
      lastActivity,
      get summary(): string {
        return (summary ??= jsonlPath ? summarizeTail(jsonlPath, 3, 80) : "(未绑定会话)");
      },
      self: t === self,
    };
  };

  const byRecent = (x: PeerInfo, y: PeerInfo): number => y.lastActivity - x.lastActivity;

  const peers = async (target: string): Promise<PeerInfo[]> =>
    (await Promise.all(chatTargets(target).map((t) => peerInfoOf(t, target)))).sort(byRecent);

  // 名册的跨 chat 补充: 其他 chat 里的 wizard。名字全局唯一, 所以它们
  // 全都叫得动 —— 地址就是 `.name`, 与住在哪个聊天无关。
  const foreignPeers = async (self: string): Promise<PeerInfo[]> => {
    const selfBase = baseOfKey(self);
    // 只列活着的 / 有身份的 —— 冷绑定可能有几百个, 每个探活是两次 tmux。
    const foreign = allTargets().filter((k) => baseOfKey(k) !== selfBase && (byTarget.has(k) || identity.has(k)));
    // 与 worldPeers 同一道闸: 有 pane 的才要探活 (没 pane 的 peerInfoOf 本来就不 spawn tmux), 其中按 transcript
    // mtime 最近的前 WORLD_PROBE 个探、并发 WORLD_CONC; 其余照旧列出, 只是 alive / busy 按冷处理。
    // 以前这里是全量 Promise.all —— 几百个绑定一次几百个 tmux spawn。
    const mtimeOf = (t: string): number => {
      const jp = jsonlOf(t);
      if (!jp) return 0;
      try { return statSync(jp).mtimeMs; } catch { return 0; }
    };
    const paned = foreign.filter((t) => !!paneOf(t)).sort((a, b) => mtimeOf(b) - mtimeOf(a));
    const probed = new Set(paned.slice(0, WORLD_PROBE));
    return (await mapLimit(foreign, WORLD_CONC, (t) => peerInfoOf(t, self, !paneOf(t) || probed.has(t)))).sort(byRecent);
  };

  // peerInfoOf 每个 target 要两次 tmux (pane 存活 + capture tail)。跑了几个月的
  // 机器上 allTargets() 是几百个 —— 一次全量探活就是上千次 spawn, 足够打穿 fd
  // 上限、把 tmux server 拖垮, 守护进程跟着崩进重启循环 (CLAUDE.md 的 fd 那一条
  // 记的就是这个失效模式)。所以两道闸:
  //   1. 先用**不 spawn 的**证据排序 —— 绑定在活 pane 上的优先 (一次 list-panes
  //      拿到全部 pane id, 与 pane 回收共用), 其次 transcript 的 mtime (一次
  //      statSync); 注册表里登记过的 wizard 再往前排 (它们是有身份的那些)。
  //      pane 活着是「它现在真的在跑」最硬的证据: 只按 mtime 排时, 一份丢失 /
  //      会话轮换弄错的 jsonl 会让一个转着圈的 pane 排到 48 名之外, 关系图上
  //      被画成休眠 / 空闲 (2026-12-06 FrankAdams0 实测)。
  //   2. 探活并发封顶, 且只探前 WORLD_PROBE 个。
  // 没被探到的照旧出现在名册里, 只是 busy/alive 按冷处理 —— 图上少一盏呼吸灯,
  // 远好过把整台机器上的会话一起搞停。
  const WORLD_PROBE = 48;
  const WORLD_CONC = 6;
  const worldPeers = async (self: string): Promise<PeerInfo[]> => {
    const mtimeOf = (t: string): number => {
      const p = jsonlOf(t);
      if (!p) return 0;
      try { return statSync(p).mtimeMs; } catch { return 0; }
    };
    const named = new Set(identity.targets());
    // 名册只要「这块 pane 在不在」: 用共用的 pane 表 (与同一拍里的判忙 / 探活共用一次 list-panes), 不另起快照。
    const livePanes = (await paneTable.get())?.rows;
    const ranked = allTargets()
      .map((t) => ({ t, ts: mtimeOf(t), live: !!paneOf(t) && !!livePanes?.has(paneOf(t)), named: named.has(t) }))
      .sort((a, b) => (a.live !== b.live ? (a.live ? -1 : 1) : a.named !== b.named ? (a.named ? -1 : 1) : b.ts - a.ts));
    const hot = ranked.slice(0, WORLD_PROBE).map((x) => x.t);
    return (await mapLimit(hot, WORLD_CONC, (t) => peerInfoOf(t, self, true, livePanes))).sort(byRecent);
  };

  // Reading a peer's conversation is a transcript job, not a terminal job: the
  // jsonl holds whole role-tagged messages, while a pane capture is ANSI-laden
  // and clipped at the viewport edge. Text turns only. Only
  // `busy` still comes from the pane (the spinner is the one thing a transcript
  // cannot say during a long tool call); "where is it stuck" is answered by the
  // transcript too — `waiting` = tool calls still hanging on an idle session.
  const peekTurns = async (
    target: string,
    n = 6,
  ): Promise<{ ok: boolean; reason?: string; dialog?: string; busy?: boolean; waiting?: string[] }> => {
    const jsonl = jsonlOf(target);
    const busy = await isBusy(target);
    if (!jsonl || !existsSync(jsonl)) return { ok: false, reason: "它还没有 transcript (没接过第一句话) —— 在它的 room 里 chat_ask 一句就有了", busy };
    // `n` 数的是来回: 每个来回给问话和它最新的一句 (跑完的是终句, 还在跑的是途中
    // 最近说的那句) —— 途中的其余叙述不给, 那是过程不是结论。
    const dialog = peekDialogOf(jsonl, n);
    const waiting = busy ? [] : openToolUses(jsonl);
    return dialog ? { ok: true, dialog, busy, waiting } : { ok: false, reason: "transcript 里还没有对话", busy, waiting };
  };
  return { sessionInfo, getCwd, knownCwd, setPendingCwd, downPane, allTargets, chatTargets, resolvePeerTag, chatRoster, paneOf, jsonlOf, paneSnapshot, putDownPane, inputSessionInfo, isBusy, idleVerdict, hanging, parkedNow, parkedOnPrompt, inFlightNow, refusedNow, idleNow, paneAliveFor, untilIdle, lastText, replySince, replyToPeerSince, paneLiveOf, paneState, isOpenBubbleQuote, peers, foreignPeers, worldPeers, peekTurns };
};
