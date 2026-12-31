import { inspectCodexHooks, trustCodexHookSet, type CodexHook } from "../../shared/codex-hooks.js";
import { envOf } from "../../shared/home.js";
import { randomUUID } from "node:crypto";
import type { Card, CardAction, SendResult, Transport } from "../../shared/transport.js";
import { pickedIds } from "../../shared/transport.js";
import { expandHome } from "../../shared/paths.js";
import { sleep, clipLine } from "../../shared/std.js";
import { createKeyedScheduler } from "../../shared/keyed-scheduler.js";
import { PaneInputError, withPaneInput } from "../pane-input.js";
import { backendForPath, type CliBackendName } from "../../shared/cli-backends.js";
import { agentCli, agentCliNamed } from "./cli/index.js";
import { isCodexHookReviewPane, parseModalOptions, pickAutoAllowAnswer, parseConfirmContext, modalFingerprint, modalCallFingerprint, looksLikePicker, type ModalPaneVerdict } from "../../shared/modal-pane.js";
import { makeClickGuard } from "../card-port.js";
import { isAutoWindowActive } from "../session-cache.js";
import { windowKeyForTarget } from "../owners.js";
import { dispatchPickerPolicy, pickerPolicy, pressNoticeOf } from "../picker-policy.js";
import { runTmux } from "../spawn-tmux.js";
import { errText } from "../last-response.js";
import { splitMarkdown } from "../../shared/md-chunk.js";
import { readHookMode } from "../../shared/hook-mode.js";
import { TAG_HEADER_BUDGET } from "./transcript.js";
import { detectModalPicker, MODAL_PRESS_SETTLE_MS, MODAL_ARROW_SETTLE_MS, pressModalIndex, registeredPidUnder, panePidOf, psSnap } from "./pane-io.js";
import type { MirrorDeps, AttachState } from "./types.js";
import type { SessionTable } from "./table.js";
import type { CardPort } from "../card-port.js";
import type { PickerPress } from "../../shared/native-modal.js";
import { hookReviewCard, hookReviewProgressCard } from "./hook-review-cards.js";
import { busySkip, memoAfter, modalStill, pickerDue, type GateMemo } from "./picker-gate.js";
import { paneIsBusy } from "../peers.js";
import { isShellCommand, paneTable } from "./pane-table.js";

export interface NativePromptsDeps extends MirrorDeps {
  transportOf: (room: string) => Transport | undefined;
  cards: CardPort;
  roomOfPrincipal: (p: string) => string;
  sendMd: (room: string, md: string) => Promise<SendResult>;
  withLinkedTag: (a: AttachState, content: string, seq?: string, turnId?: string) => string;
  sendStandalone: (a: AttachState, content: string, stillWanted?: () => boolean) => void;
  cliOf: (a: AttachState) => CliBackendName | undefined;
  /** 本轮的频道 (轮归属归 turns, 这里只问): undefined = home。 */
  channelOf: (a: AttachState) => string | undefined;
  tmuxPaneAlive: (paneId: string) => Promise<boolean>;
}
/** 原生提示: Codex hook 审查卡 (S17) 与 picker 哨兵 (S18)。
 *  approval 的 picker 流程由门面作为 `approvalFlows` 注入 —— 本模块不 import approval。 */
export const createNativePrompts = (table: SessionTable, deps: NativePromptsDeps) => {
  const { cfg, log } = deps;
  const { byTarget } = table;
  const { approvalFlows, transportOf, cards, roomOfPrincipal, sendMd, withLinkedTag, sendStandalone, cliOf, channelOf, tmuxPaneAlive } = deps;
  const { hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow } = approvalFlows;
  // One pool for the picker sentinel's pane probes: slow panes do not stall
  // other panes, and scans on the same pane never overlap.
  const maintenance = createKeyedScheduler(4);
  /** 这个后端启动期有 hook 信任审查 (codex): 与工具审批开关无关, 哨兵要照跑。 */
  const reviewsHooks = (a: AttachState): boolean => agentCliNamed(cliOf(a))?.caps.hookReview === true;
  type HookReview = {
    id: string; a: AttachState; pane: string; sid: string; gen: number; pid: number; rootPid: number;
    fingerprint: string; screen: string; hooks: CodexHook[]; busy: boolean; resultPending?: boolean; active: boolean; signal: AbortSignal;
    /** 授信 / 跳过那一下的点击 (改卡的句柄, 企微 5s 内有效): 结果消息发不出去时用它把卡改成失败态。 */
    click?: CardAction; valid: () => boolean; canNotify: () => boolean;
  };
  let hookReviewStopping = false;
  const hookReviews = new Map<string, HookReview>();
  const hookReviewBySession = new Map<string, string>();
  const hookCardFailures = new Map<string, { fingerprint: string; attempts: number; retryAt: number }>();
  const hookDetails = (hooks: CodexHook[]): string => {
    const allEnabled = hooks.every((hook) => hook.enabled);
    const items = hooks.map((hook, index) => [
      `${index + 1}. Codex hook`,
      `source: ${hook.sourcePath}`,
      `event: ${hook.eventName}`,
      `matcher: ${hook.matcher}`,
      `key: ${hook.key}`,
      `enabled: ${hook.enabled}`,
      `trust: ${hook.trustStatus}`,
      `hash: ${hook.currentHash}`,
      `command: ${hook.command}`,
    ].join("\n")).join("\n\n");
    return `Codex 待审 hooks 清单（${allEnabled ? "以下 hooks 均已启用" : "逐项审查"}）：\n\n${items}`;
  };
  /** 发失败当抛 (hook 审查的重试 / 退避都建立在「发不出就抛」上)。 */
  const mustSend = async (room: string, md: string): Promise<void> => {
    const r = await sendMd(room, md);
    if (!r.ok) throw new Error(r.reason ?? "send failed");
  };
  const hookRoomOf = (review: HookReview): string => roomOfPrincipal(channelOf(review.a) || review.a.target);
  /** 点击改卡 (整张新卡换旧卡); 窗口外 / 传输不支持 = false。 */
  const updateHookCard = async (review: HookReview, click: CardAction, card: Card): Promise<boolean> =>
    (await transportOf(hookRoomOf(review))?.updateCard(click, card)) === true;
  const sendHookDetails = async (review: HookReview): Promise<void> => {
    const content = hookDetails(review.hooks);
    const chunks = splitMarkdown(withLinkedTag(review.a, content), Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
    for (const chunk of chunks) {
      if (!review.valid()) return;
      await mustSend(hookRoomOf(review), chunk);
    }
  };
  const sendHookResult = async (review: HookReview, text: string): Promise<boolean> => {
    for (let attempt = 0; attempt <= 5; attempt++) {
      if (!review.canNotify()) return false;
      try {
        await mustSend(hookRoomOf(review), withLinkedTag(review.a, text));
        return true;
      } catch (error) {
        log.warn({ err: errText(error), id: review.id, attempt }, "Codex hook result delivery failed; retrying");
        if (attempt < 5) await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
      }
    }
    if (review.canNotify() && review.click) {
      try {
        if (!(await updateHookCard(review, review.click, hookReviewProgressCard(review.id, "结果消息发送失败，请查看本机 CLI")))) throw new Error("card update refused");
      } catch (fallbackError) { log.error({ err: errText(fallbackError), id: review.id }, "Codex hook result and fallback card delivery failed"); }
    }
    return false;
  };
  // 审查弹窗所在 CLI 进程的 pid: 它没有注册表, 只能按命令名在 pane 的进程树里认。
  const codexPid = async (a: AttachState, pane: string): Promise<number | undefined> => {
    const root = await panePidOf(pane);
    const ps = await psSnap();
    const pids = agentCli(backendForPath(a.jsonlPath)).commandPids?.(ps) ?? new Set<number>();
    return root ? registeredPidUnder(root, pids, ps.kids) : undefined;
  };
  const chooseCodexHookOption = async (review: HookReview, v: ModalPaneVerdict & { screen: string }, index: number, live: () => Promise<boolean>): Promise<boolean> => {
    if (!isCodexHookReviewPane(v.screen) || modalFingerprint(v.screen) !== review.fingerprint) return false;
    const options = parseModalOptions(v.screen);
    const target = options.find((option) => option.index === index);
    if ((index === 2 && target?.label !== "Trust all and continue")
      || (index === 3 && !/^Continue without trusting\b/u.test(target?.label ?? ""))) return false;
    let selected = options.find((option) => option.selected)?.index;
    if (!target || selected === undefined) return false;
    for (let n = 0; selected !== index && n < options.length; n++) {
      if (!(await live())) return false;
      await runTmux(["send-keys", "-t", review.pane, selected < index ? "Down" : "Up"]);
      await sleep(MODAL_ARROW_SETTLE_MS);
      const next = await detectModalPicker(review.pane);
      if (!(await live()) || !isCodexHookReviewPane(next.screen) || modalFingerprint(next.screen) !== review.fingerprint) return false;
      selected = parseModalOptions(next.screen).find((option) => option.selected)?.index;
      if (selected === undefined) return false;
    }
    const current = await detectModalPicker(review.pane);
    if (!(await live()) || !isCodexHookReviewPane(current.screen) || modalFingerprint(current.screen) !== review.fingerprint
      || parseModalOptions(current.screen).find((option) => option.selected)?.index !== index) return false;
    if (!(await runTmux(["send-keys", "-t", review.pane, "Enter"])).ok) return false;
    for (let end = Date.now() + 3000; Date.now() < end; await sleep(100)) {
      const after = await detectModalPicker(review.pane);
      if (!(await live())) return false;
      if (!isCodexHookReviewPane(after.screen)) return Boolean(after.screen.trim());
    }
    return false;
  };
  // approvers 闸 (与审批卡同一个 makeClickGuard, 不另写): 授信 / 跳过会改状态 (trust = 给这些 hook 长期授信, 而 hook 会执行命令), 点击人不在
  // approval.approvers 里就不生效、卡不变; 「查看 hooks」只读, 不过闸。拒绝那一句回到这张审查卡所在的 room。
  const hookClickGuard = makeClickGuard(cfg, {
    replyAt: async (on, m) => {
      const review = hookReviews.get(on.card);
      return review ? sendMd(hookRoomOf(review), m.md) : { ok: false, reason: "no_review", retryable: false };
    },
  }, log);
  // 审查卡的点击 (已拆平的中立 CardAction; 企微 XML→JSON 的双层包装由适配器拆)。由 bridge.onCardAction 按 key 分发进来。
  const onHookReviewAction = async (click: CardAction): Promise<void> => {
    const match = /^codex-hook-review:([^:]+):submit$/u.exec(click.key);
    const review = match ? hookReviews.get(match[1]!) : undefined;
    if (!review || !review.valid()) return;
    const action = pickedIds(click)[0];
    if (action === "review") {
      try { if (!(await updateHookCard(review, click, hookReviewCard(review.id, review.hooks.length)))) throw new Error("card update refused"); }
      catch (error) { log.warn({ err: errText(error), id: review.id }, "Codex hook review card reset failed"); }
      try { await sendHookDetails(review); }
      catch (error) {
        log.warn({ err: errText(error), pane: review.pane }, "Codex hook detail delivery failed");
        await sendHookResult(review, "完整 hook 清单发送失败；请稍后重试查看，未执行任何授权。");
      }
      return;
    }
    if (action !== "trust" && action !== "skip") return;
    if (!(await hookClickGuard(click))) return;
    if (review.busy) return;
    review.busy = true;
    review.click = click;
    try { if (!(await updateHookCard(review, click, hookReviewProgressCard(review.id, "正在处理 Codex hooks")))) throw new Error("card update refused"); }
    catch (error) { log.warn({ err: errText(error), id: review.id }, "Codex hook processing card update failed"); }
    if (!review.valid()) { review.busy = false; return; }
    let status = "授权未完成；确认卡已失效";
    let terminal = false;
    try {
      const result = await withPaneInput(review.pane, async (live) => {
        const valid = async () => {
          if (!review.valid() || !live() || await panePidOf(review.pane) !== review.rootPid) return false;
          const currentSession = agentCli(backendForPath(review.a.jsonlPath)).sessionStartOnPane?.(review.pane, cfg.daemon.stateDir)?.sessionId;
          if (currentSession && currentSession !== review.sid) return false;
          return await codexPid(review.a, review.pane) === review.pid;
        };
        if (!(await valid())) return "pane 身份已变化，未执行操作";
        let before = await detectModalPicker(review.pane);
        if (!isCodexHookReviewPane(before.screen) || modalFingerprint(before.screen) !== review.fingerprint) return "弹窗已变化或已由本地处理，未执行操作";
        const backend = backendForPath(review.a.jsonlPath);
        const homeDir = expandHome(backend.homeDir);
        const current = await inspectCodexHooks(backend.bin, review.a.runningCwd, [], homeDir);
        if (!(await valid())) return "daemon 已停止或 pane 身份改变；未执行操作";
        const currentByKey = new Map(current.map((hook) => [hook.key, hook]));
        if (review.hooks.some((hook) => {
          const now = currentByKey.get(hook.key);
          return !now || !now.enabled || now.sourcePath !== hook.sourcePath || now.currentHash !== hook.currentHash
            || now.eventName !== hook.eventName || now.command !== hook.command || now.matcher !== hook.matcher;
        })) return "Codex hooks changed since review; 卡片已失效，未继续";
        const pending = current.filter((hook) => hook.enabled && hook.trustStatus !== "trusted");
        const reviewedKeys = new Set(review.hooks.map((hook) => hook.key));
        if (pending.some((hook) => !reviewedKeys.has(hook.key))) return "出现未展示的待审 hook；卡片已失效，未继续";
        // “Trust all” can authorize hooks outside this card. Exact hashes have
        // been persisted and verified above; continue via the native skip path.
        const option = 3;
        if (action === "trust") {
          if (pending.length) {
            await trustCodexHookSet(backend.bin, review.a.runningCwd, homeDir,
              pending.map(({ key, currentHash, sourcePath }) => ({ key, currentHash, sourcePath })), valid);
          }
          if (!(await valid())) return "hash 已写入，但 pane 身份改变；请在 CLI 核对继续状态";
          const verified = await inspectCodexHooks(backend.bin, review.a.runningCwd, [], homeDir);
          if (!(await valid())) return "daemon 已停止或 pane 身份改变；未继续操作";
          if (review.hooks.some((hook) => {
            const now = verified.find((item) => item.key === hook.key);
            return !now || !now.enabled || now.sourcePath !== hook.sourcePath || now.currentHash !== hook.currentHash
              || now.eventName !== hook.eventName || now.command !== hook.command || now.matcher !== hook.matcher;
          }) || verified.some((hook) => hook.enabled && hook.trustStatus !== "trusted"
            && !review.hooks.some((item) => item.key === hook.key))) {
            return "hash 验证后 hook 集发生变化；弹窗已失效，未继续";
          }
          const afterTrust = await detectModalPicker(review.pane);
          if (!afterTrust.modal) return "审查清单中的 hook 已精确授信；弹窗已消失，未代为继续";
          if (!isCodexHookReviewPane(afterTrust.screen) || modalFingerprint(afterTrust.screen) !== review.fingerprint) {
            return "hash 已验证，但弹窗已变化；请在 CLI 核对继续状态";
          }
          before = afterTrust;
        }
        const liveGuard = valid;
        const pressed = await chooseCodexHookOption(review, before, option, liveGuard);
        if (!pressed) return action === "trust"
          ? "hash 已按审查清单写入并验证；CLI 确认未完成，请在本地继续"
          : "未信任任何 hook；CLI 确认未完成，请在本地继续";
        return action === "trust"
          ? "审查清单中的 hook 已精确授信；本次启动选择了不信任继续，hooks 本次不会运行"
          : "未信任 hook，Codex 已继续；hooks 本次不会运行";
      }, { guard: review.valid });
      status = result;
      terminal = /Codex 已继续|本次启动选择了不信任继续/u.test(result);
    } catch (error) {
      status = `授权未完成：${errText(error)}`;
      log.warn({ err: errText(error), pane: review.pane }, "Codex hook trust action failed");
    }
    review.resultPending = true;
    await sendHookResult(review, status);
    review.resultPending = false;
    review.busy = false;
    if (terminal || /弹窗已变化|pane 身份已变化|卡片已失效|未展示的待审 hook|hook 集发生变化/u.test(status)) {
      review.active = false;
      hookReviews.delete(review.id);
      hookReviewBySession.delete(review.sid);
      review.valid = () => false;
    }
  };
  const maintenanceValid = (a: AttachState, pane: string, sid: string, gen: number, signal: AbortSignal): boolean =>
    !signal.aborted && byTarget.get(a.target) === a && a.tmuxPane === pane && a.sessionId === sid
    && (a.injectGen ?? 0) === gen && !a.migrationWatcher;
  const codexHookReviewOne = async (a: AttachState, pane: string, sid: string, gen: number, signal: AbortSignal): Promise<void> => {
    const v = await detectModalPicker(pane);
    if (!isCodexHookReviewPane(v.screen)) {
      const stale = hookReviewBySession.get(sid);
      if (stale) {
        const previous = hookReviews.get(stale);
        if (previous?.busy || previous?.resultPending) return;
        if (previous) previous.active = false;
        hookReviewBySession.delete(sid);
        hookReviews.delete(stale);
      }
      a.pickerSentinelFp = undefined;
      return;
    }
    if (hookReviewBySession.has(sid)) return;
    const fingerprint = modalFingerprint(v.screen);
    const failure = hookCardFailures.get(sid);
    if (failure?.fingerprint === fingerprint && Date.now() < failure.retryAt) return;
    if (failure && failure.fingerprint !== fingerprint) hookCardFailures.delete(sid);
    const rootPid = await panePidOf(pane);
    const pid = await codexPid(a, pane);
    const currentSession = agentCli(backendForPath(a.jsonlPath)).sessionStartOnPane?.(pane, cfg.daemon.stateDir)?.sessionId;
    if (!rootPid || !pid || (currentSession && currentSession !== sid)
      || byTarget.get(a.target) !== a || a.tmuxPane !== pane || a.sessionId !== sid || (a.injectGen ?? 0) !== gen) return;
    const backend = backendForPath(a.jsonlPath);
    let hooks: CodexHook[];
    try { hooks = await inspectCodexHooks(backend.bin, a.runningCwd, [], expandHome(backend.homeDir)); }
    catch (error) {
      log.warn({ err: errText(error), target: a.target }, "Codex hook review enumeration failed");
      return;
    }
    const pending = hooks.filter((hook) => hook.enabled && hook.trustStatus !== "trusted");
    const summary = /(?:^|\n)\s*(\d+)\s+hooks?\s+(?:is|are)\s+new or changed\./iu.exec(v.screen);
    if (!summary || Number(summary[1]) !== pending.length || !pending.length || pending.some((hook) => !hook.key || !hook.eventName || !hook.sourcePath
      || !hook.currentHash || !/^sha256:[0-9a-f]{64}$/iu.test(hook.currentHash) || !hook.command)) {
      log.info({ target: a.target, screenCount: summary?.[1], count: pending.length }, "Codex hook review not forwarded: incomplete or empty review set");
      return;
    }
    const id = randomUUID();
    const review: HookReview = {
      id, a, pane, sid, gen, pid, rootPid, fingerprint, screen: v.screen,
      hooks: pending, busy: false, active: true, signal,
      valid: () => review.active && !hookReviewStopping && !maintenance.signal.aborted && !signal.aborted
        && byTarget.get(a.target) === a && a.tmuxPane === pane && a.sessionId === sid
        && (a.injectGen ?? 0) === gen && !a.migrationWatcher,
      canNotify: () => !hookReviewStopping && !maintenance.signal.aborted && !signal.aborted,
    };
    try {
      const room = hookRoomOf(review);
      const chunks = splitMarkdown(withLinkedTag(a, hookDetails(pending)), Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
      for (const content of chunks) {
        if (!review.valid()) return;
        await mustSend(room, content);
      }
      if (!review.valid()) return;
      hookReviews.set(id, review);
      hookReviewBySession.set(sid, id);
      const sent = await deps.transports.sendCard(room, hookReviewCard(id, pending.length));
      if (!sent.ok) throw new Error(sent.reason ?? "card send failed");
      hookCardFailures.delete(sid);
      a.pickerSentinelFp = v.screen;
      log.info({ target: a.target, sessionId: sid, id, count: pending.length }, "Codex hook review card sent");
    } catch (error) {
      review.active = false;
      hookReviews.delete(id);
      hookReviewBySession.delete(sid);
      const previous = hookCardFailures.get(sid);
      const attempts = previous?.fingerprint === fingerprint ? previous.attempts + 1 : 1;
      const retryMs = Math.min(5 * 60_000, 5_000 * 2 ** (attempts - 1));
      hookCardFailures.set(sid, { fingerprint, attempts, retryAt: Date.now() + retryMs });
      a.pickerSentinelFp = v.screen;
      log.warn({ err: errText(error), target: a.target, attempts, retryMs }, "Codex hook review card send failed; retry backed off");
    }
  };
  // ── 原生权限 picker 哨兵 ──────────────────────────────────────────────
  // CodeBuddy 对一部分调用先弹自家权限 picker、PreToolUse hook 在人点掉之后才
  // 触发 / 根本不触发 (与 AskUserQuestion 的「本地面板先行」同源; 实测命中: 子代理
  // 里经 ToolSearch→DeferExecuteTool 派发的 MCP 工具)。hook 链路对这类调用完全
  // 失明 —— daemon 零日志、无卡可发, pane 就地阻塞。解法与 askq/plan 同源:
  // mirror 读屏兜底, 按三件套形状 (pickAutoAllowAnswer) 认权限确认框:
  //   - 上下文完整且现有工具策略放行 → 只代按一次性裸 Yes;
  //   - denyRules 命中 → 拒绝; 未知参数 / askRules / 强制审批不吃窗口;
  //   - 其它 → 把框转成标准审批卡发到本 chat (runMirrorPickerFlow), 点击后代按
  //     对应选项; 本地先按掉则 moot 作废卡。代按/发卡都发 chat 回执留痕。
  // CORPS_PICKER_SENTINEL=0 整体关闭。
  // 抓屏门 (picker-gate.ts): pane → 上次抓屏时的 tmux 活动时间; 上回抓到确认框的 pane 每拍都抓。
  const gateMemo = new Map<string, GateMemo>();
  const modalSeen = new Set<string>();
  // pane → 上回抓到 spinner 脚注 (在干活) 的时刻: busySkip 用它让还在转圈的 pane 隔拍抓。
  const busyAt = new Map<string, number>();
  const pickerOne = async (a: AttachState, pane: string, sid: string, gen: number, signal: AbortSignal, stamp?: { act: number | undefined; now: number }): Promise<void> => {
    // `corps use cli` 同一票否决: 本地原生框是给人的, daemon 代按就等于审批没回退。
    const guard = () => maintenanceValid(a, pane, sid, gen, signal)
      && (reviewsHooks(a) || (cfg.approval.enabled && readHookMode(cfg.daemon.stateDir) === "wecom"))
      && envOf("CORPS_PICKER_SENTINEL") !== "0";
    if (!guard()) return;
    await withPaneInput(pane, async (live) => {
      const valid = () => guard() && live();
      if (!a.tmuxPane || a.migrationWatcher) return;
      // Hook trust is a distinct startup gate: enumerate and display its exact
      // hash set; ordinary tool approval rules have no authority over it.
      if (reviewsHooks(a)) {
        if (!(await tmuxPaneAlive(pane)) || !valid()) return;
        await codexHookReviewOne(a, pane, sid, gen, signal);
        return;
      }
      // 每 5s 对每个 pane 各来一遍: 以前先 tmuxPaneAlive 再 capture-pane = 两次 fork daemon (每次约 26ms 同步堵循环),
      // 现在只 capture 一次 —— 抓得到屏就已经证明 pane 活着; 抓不到才补问一次「是真没了还是 tmux 卡住」(后者不能去作废在途的卡)。
      const v = await detectModalPicker(pane);
      // 记账只在真抓到屏之后: 被抢占 / 抓不到的这拍不能让下一拍误以为「看过了」。
      const memo = v.captured && stamp ? memoAfter(stamp.act, stamp.now) : undefined;
      if (memo) gateMemo.set(pane, memo); else gateMemo.delete(pane);
      if (v.captured && v.modal) modalSeen.add(pane); else modalSeen.delete(pane);
      if (v.captured && !v.modal && paneIsBusy(v.screen)) busyAt.set(pane, Date.now()); else busyAt.delete(pane);
      if (!v.captured && (!(await tmuxPaneAlive(pane)) || !valid())) return;
      if (!valid()) return;
      if (!v.modal) {
        // 审批卡在途而框已消失 = 本地先按掉了 → 作废卡等待 (无卡则 no-op)。
        mootMirrorPicker(a.sessionId);
        // 诊断: 屏上有高亮编号行却没判成 modal = 布局盲区候选 (askq/plan 面板
        // 也长这样, 属正常)。每屏记一次日志, 供远端排查"哨兵为何没反应"。
        if (looksLikePicker(v.screen)) {
          if (a.pickerSentinelFp !== v.screen) {
            a.pickerSentinelFp = v.screen;
            log.info({ target: a.target, tail: v.screen.split("\n").slice(-8).join("\\n").slice(-600) }, "picker sentinel: numbered picker shape on pane but not judged modal");
          }
        } else {
          a.pickerSentinelFp = undefined;
        }
        return;
      }
      if (hasMirrorPicker(a.sessionId)) return; // 审批卡在途, 等点击 / moot
      // 去重按「同一只框里的同一个调用」, 不按整屏原文: 框外的进度行每拍都在变,
      // 拿原文比等于每拍都是新屏 —— 张注定失败或已回执的卡就会被无限重发。
      const call = modalCallFingerprint(v.screen);
      // 认不出调用的框 (只剩问句与选项) 用一个固定键去重: 它本来就没有可比对的内容,
      // 每拍重来只会重复同一条日志 / 同一条告知。
      const seen = call ?? "unknown-modal";
      if (a.pickerSentinelFp === seen) return;
      a.pickerSentinelFp = seen;
      const pick = pickAutoAllowAnswer(parseModalOptions(v.screen));
      if (!pick) {
        // tail 与上面「未判成 modal」分支同款: 远端 (devcloud) 选项文案变体排查靠它,
        // 不必再守着屏抓 capture。
        log.info({ target: a.target, title: v.title, tail: v.screen.split("\n").slice(-8).join("\\n").slice(-600) }, "picker sentinel: modal on pane but not a trustworthy permission picker — leaving it");
        return;
      }
      const ctx = parseConfirmContext(v.screen);
      const policy = pickerPolicy(cfg, cliOf(a), ctx, isAutoWindowActive(windowKeyForTarget(a.target)));
      if (policy.decision === "leave") {
        log.info({ target: a.target, reason: policy.reason }, "picker sentinel: independent approval left on CLI");
      }
      await dispatchPickerPolicy(policy, {
        deny: async () => {
          if (!valid()) return;
          const result = await pressNativePickerUnlocked(a, call, "no", valid);
          if (result.ok && valid()) a.pickerSentinelFp = undefined; // 已按掉: 同一调用再次弹出要重新发卡
          if (!valid()) return;
          log.info({ target: a.target, reason: policy.reason, result }, "picker sentinel: deny rule");
          sendStandalone(a, `[mirror] 🚫 ${policy.reason}，${result.ok ? "已拒绝 CLI 确认" : `代按失败（${result.reason ?? "未知"}），请回 CLI 处理`}`);
        },
        allow: async () => {
          if (!valid()) return;
          const after = await pressModalIndex(pane, v, pick.index, valid);
          if (!valid()) return;
          if (after.modal) {
            // 没按掉: 去重键换成「按完那只框」的调用身份 — pane 静止就不再重试, 免得往一个
            // 不认识的框里刷数字键; 内容真的变了则按下一次的身份重新判一遍策略。
            a.pickerSentinelFp = modalCallFingerprint(after.screen) ?? after.screen;
            log.warn({ target: a.target, title: after.title, pressed: pick.index }, "picker sentinel: modal still on pane after press");
            return;
          }
          a.pickerSentinelFp = undefined;
          // 默认只留日志, 不下发: danger 档 (danger_mode_skip = 危险名单没命中) /
          // skip_all / 自动窗口 / allow_rule 代按一个本就不危险的确认, 是这套设置的默认
          // 姿态 —— 每按一次贴一条就是刷屏。日志带 toolName 与命令首行, 事后可 grep。
          // 要下发只能由人显式开 approval.pressNotices ("unseen" = 只报入参没看全的,
          // 看不见的尾部判不到, 残余风险在他; "all" = 每次), 不默认逐条。
          log.info({
            target: a.target, title: v.title, via: policy.reason,
            pressed: `${pick.index}. ${pick.label}`,
            toolName: ctx.toolName,
            call: ctx.complete ? undefined : clipLine(ctx.body ?? "", 200),
          }, "picker sentinel: native permission picker auto-allowed");
          if (pressNoticeOf(cfg.approval.pressNotices, ctx, policy.reason)) {
            const unseen = ctx.complete ? "" : "（入参未看全，只按可见正文判档）";
            sendStandalone(a, `[mirror] 🔓 ${policy.reason} 代按了 CLI 原生权限确认${unseen}${v.title ? `「${v.title}」` : ""} → ${pick.index}. ${pick.label}`);
          }
        },
        manual: () => {
          if (!valid()) return;
          if (call === undefined) {
            // 正文里没有任何随调用变化的行 → 人点了也无从核对是不是同一只框。发卡只会
            // 让他反复点到一个注定失败的回执, 所以只告知一次 (去重键在 pickerSentinelFp)。
            log.info({ target: a.target, title: v.title }, "picker sentinel: modal without call identity — not carded");
            sendStandalone(a, `[mirror] 🔒 屏上的确认框认不出调用内容${v.title ? `（${v.title}）` : ""}，请在 CLI 中确认。`);
            return;
          }
          // 卡片路径: fire-and-forget — 长轮询在 flow 里, 哨兵循环不能被一张卡挂住;
          // 防重靠 hasMirrorPicker 槽位 (含代按窗口期, 见 flow 内 finally)。
          log.info({ target: a.target, toolName: ctx.toolName, agent: ctx.agent, reason: policy.reason }, "picker sentinel: forwarding native picker as approval card");
          runMirrorPickerFlow({
            log: log.child({ target: a.target, sessionId: a.sessionId, sub: "picker-card" }),
            cards,
            cfg,
            sessionId: a.sessionId,
            chatKey: a.target,
            cwd: a.runningCwd,
            jsonlPath: a.jsonlPath,
            toolName: ctx.toolName,
            toolInput: ctx.toolInput,
            agent: ctx.agent,
            danger: policy.danger,
            singleNote: policy.note,
            voteTimeoutMs: cfg.approval.longPollSec * 1000,
            // Human waiting is outside the lock; the eventual press obtains a new transaction.
            // 按掉的这一只框已经了结: 同一份调用下次再弹出 (比如命令重试) 必须重新发卡,
            // 不能让「这张调用已经发过」的去重键把它静默掉。代按失败则保留去重键 ——
            // 失败说明人已经被告知回 CLI 处理, 重发一张同样的卡只会让他再点一次。
            press: async (what) => {
              const res = await pressNativePicker(a, call, what, guard);
              if (res.ok && guard()) a.pickerSentinelFp = undefined;
              return res;
            },
          }).then((sent) => {
            // 卡没发出去 (WS 断/发送失败): 清指纹, 让下一 tick 对同屏重试发卡,
            // 否则这只框会被指纹永久静默。
            if (!sent && guard()) a.pickerSentinelFp = undefined;
          }).catch((e) => {
            if (guard()) a.pickerSentinelFp = undefined;
            log.warn({ err: (e as Error).message, target: a.target }, "mirror picker flow failed");
          });
        },
      });
    }, { guard });
  };
  let pickerTicking = false;
  const pickerTick = async (): Promise<void> => {
    if (envOf("CORPS_PICKER_SENTINEL") === "0" || pickerTicking) return;
    pickerTicking = true;
    try {
      const live = [...byTarget.values()].filter((a) => a.tmuxPane && (reviewsHooks(a) || (cfg.approval.enabled && readHookMode(cfg.daemon.stateDir) !== "cli")));
      // 全场 pane 表 (pane-table.ts, 与判忙 / 名册共用一次 list-panes) 取活动时间与前台命令 (替代逐 pane 一次 capture-pane fork);
      // 取不到 = 不门控, 退回每拍全抓。
      const table = live.length ? await paneTable.get() : undefined;
      const rows = table?.rows;
      if (rows) for (const k of [...gateMemo.keys(), ...modalSeen, ...busyAt.keys()]) if (!rows.has(k)) { gateMemo.delete(k); modalSeen.delete(k); busyAt.delete(k); }
      const now = Date.now();
      for (const a of live) {
        const pane = a.tmuxPane!, sid = a.sessionId, gen = a.injectGen ?? 0;
        const row = rows?.get(pane);
        const act = row?.act;
        // 前台是 shell = CLI 已退出, 不可能有原生确认框 (绑定还在的冷 pane 常占多数, 30s 兜底也要逐个抓)。
        // 上回抓到过框 / 审批卡在途的照旧抓: 框消失要靠这一拍去作废卡。
        if (row && isShellCommand(row.cmd) && !modalSeen.has(pane) && !hasMirrorPicker(sid)) continue;
        // codex hook 审查走自己的读屏, 不进门; 其余 pane 静止且上回不是确认框就跳过这拍。
        if (!reviewsHooks(a) && !pickerDue({ memo: gateMemo.get(pane), act, now, modal: modalSeen.has(pane) })) continue;
        if (!reviewsHooks(a) && !modalSeen.has(pane) && busySkip({ busyAt: busyAt.get(pane), act, now })) continue;
        if (!reviewsHooks(a) && modalSeen.has(pane) && modalStill({ memo: gateMemo.get(pane), act, now, handled: a.pickerSentinelFp !== undefined })) continue;
        void maintenance.schedule(`picker:${a.target}`, pane, (signal) => pickerOne(a, pane, sid, gen, signal, { act, now }))
          ?.catch((e: unknown) => {
            if (maintenanceValid(a, pane, sid, gen, maintenance.signal)) a.pickerSentinelFp = undefined;
            // 真实输入抢占维护任务是预期行为 (pane-input canceled), 不是故障。
            const preempted = e instanceof PaneInputError && e.code === "canceled";
            (preempted ? log.debug : log.warn).call(log, { target: a.target, err: (e as Error).message }, "picker sentinel tick failed");
          });
      }
    } finally { pickerTicking = false; }
  };
  const pickerTimer = setInterval(() => void pickerTick().catch((e: unknown) => log.warn({ err: errText(e) }, "picker sentinel tick crashed")), 5_000);

  // 审批卡点击后的代按回调。点击与本地按键之间隔着人的反应时间, 必须重读屏并
  // 校验仍是**同一个调用**的确认框 —— 期间本地按掉旧框又弹了新框的话, 盲按就是
  // 替用户批准了他没看过的东西。比对按调用指纹 (modalCallFingerprint): 框外的
  // 实时进度行/状态栏变化不算变更; 任一侧认不出调用 (undefined) 也不按。
  const pressNativePickerUnlocked = async (
    a: AttachState,
    expectCall: string | undefined,
    what: PickerPress,
    live: () => boolean,
  ): Promise<{ ok: boolean; reason?: string; label?: string }> => {
    if (!live() || !a.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "pane 已不在" };
    const independent = agentCliNamed(cliOf(a));
    if (independent?.caps.nativeConfirm === "independent") return { ok: false, reason: independent.independentConfirm?.press ?? "原生审批归这个后端自己处理" };
    const v = await detectModalPicker(a.tmuxPane);
    if (!live()) return { ok: false, reason: "pane 事务已撤回" };
    if (!v.modal) return { ok: false, reason: "确认框已不在（可能已在本地处理）" };
    if (pickerPolicy(cfg, cliOf(a), parseConfirmContext(v.screen), false).decision === "leave") {
      return { ok: false, reason: "独立原生或交互审批，请在 CLI 中处理" };
    }
    // 按调用比对: 认不出就不按 (undefined 也不等), 换框绝不盲按。两种失败要分开说 ——
    // 「认不出」是我们自己核对不了, 「已变更」是屏上的调用真的换了, 给人的处置不同。
    const call = modalCallFingerprint(v.screen);
    if (call === undefined) return { ok: false, reason: "屏上的确认框认不出调用内容，无法核对还是不是同一件事" };
    if (call !== expectCall) return { ok: false, reason: "当前确认框的操作或参数与卡片上那份不同" };
    if (what === "no") {
      await runTmux(["send-keys", "-t", a.tmuxPane, "Escape"]);
      await sleep(MODAL_PRESS_SETTLE_MS);
      const after = await detectModalPicker(a.tmuxPane);
      return after.modal ? { ok: false, reason: "Escape 后确认框仍在" } : { ok: true, label: "Escape" };
    }
    const opts = parseModalOptions(v.screen);
    const bare = opts.find((o) => /^yes\s*$/iu.test(o.label));
    const sess = what === "yes_session" ? opts.find((o) => /^yes,\s/iu.test(o.label)) : undefined;
    const pick = sess ?? bare;
    if (!pick) return { ok: false, reason: "确认框上找不到可按的 Yes 选项" };
    const after = await pressModalIndex(a.tmuxPane, v, pick.index, live);
    return after.modal
      ? { ok: false, reason: `按下 ${pick.index} 后确认框仍在` }
      : { ok: true, label: `${pick.index}. ${pick.label}` };
  };
  const pressNativePicker = async (a: AttachState, call: string | undefined, what: PickerPress, guard: () => boolean) =>
    withPaneInput(a.tmuxPane, (live) => pressNativePickerUnlocked(a, call, what, live), { guard });
  /** daemon 关停: 停掉哨兵与 hook 审查的计时器 / 池, 在途审查作废。 */
  const shutdown = (): void => {
      hookReviewStopping = true;
      clearInterval(pickerTimer);
      maintenance.stop();
      for (const review of hookReviews.values()) review.active = false;
      hookReviews.clear();
      hookReviewBySession.clear();
      hookCardFailures.clear();
  };
  return { onHookReviewAction, shutdown };
};
