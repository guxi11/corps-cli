import { agentCli } from "./cli/index.js";
import { readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join, dirname } from "node:path";
import { expandHome } from "../../shared/paths.js";
import { backendForPath, projectDirFor, sameProjectDir } from "../../shared/cli-backends.js";
import { runTmux } from "../spawn-tmux.js";
import { sessionOnPane } from "../corps-session.js";
import { recordStatsLine } from "../detail.js";
import type { CtxCut } from "../detail.js";
import { normalizeForPath, isLocalCommandNoise, findInjectOffset, liveSessionForCwd, type RenderItem, startMirrorTail } from "./transcript.js";
import type { MirrorDeps, AttachState } from "./types.js";
import type { SessionTable } from "./table.js";


export interface RebindDeps extends MirrorDeps {
  isOwnInject: (text: string) => boolean;
  isOwnAssistantSend: (text: string) => boolean;
  markCut: (target: string, sessionId: string, cut: CtxCut) => void;
  startSubagentsFor: (a: AttachState) => void;
  onItem: (a: AttachState, item: RenderItem) => void;
  detailUrlFor: (id: string, principal?: string) => string;
  sidsClaimedByOthers: (principal: string) => Set<string>;
  contextCut: (target: string, cut: "clear" | "compact") => void;
}
/** 会话换身跟随: `/clear` 迁移 · 静默 fork 重绑 · pane 漂移轮询 (S10–S11)。 */
export const createRebind = (table: SessionTable, deps: RebindDeps) => {
  const { cfg, log } = deps;
  const { bySessionId, byTarget } = table;
  const { isOwnInject, isOwnAssistantSend, markCut, startSubagentsFor, onItem, detailUrlFor, sidsClaimedByOthers, contextCut } = deps;
  // ── /clear → session migration ──────────────────────────────────────
  // After `/clear` claude rotates to a fresh sessionId on the very next user
  // input. Detect the rotation by watching the project dir for a new .jsonl
  // that didn't exist at /clear time and contains a non-empty user line, then
  // re-target this attachment onto it.
  // CLI 自己的 `/new` (codebuddy 有, 注入进 pane 时并非 daemon 的 /new) 与 /clear 同效:
  // 当场换 sid、新转录首条是 <command-name>/new —— 不当 /clear 认, 绑定就钉在旧转录上。
  const isClearCommand = (text: string): boolean => /^\/(?:clear|new)(?:\s|$)/.test(text.trim());

  /** mtime(ms), 0 when unreadable — "newest transcript wins" 的排序键。 */
  const mtimeOf = (path: string): number => {
    try { return statSync(path).mtimeMs; } catch { return 0; }
  };

  const listJsonls = (dir: string): Set<string> => {
    try {
      return new Set(readdirSync(dir).filter((n) => n.endsWith(".jsonl")));
    } catch {
      return new Set();
    }
  };

  // Every `/clear` the daemon injects, keyed by the project dir it rotates in.
  // Two chats mirroring panes in the SAME dir (the norm — one repo, many chats)
  // both produce an indistinguishable post-clear transcript; whichever watcher
  // ticks first would otherwise claim whichever file landed first and the two
  // chats stay cross-wired forever (persisted to the store). Recorded BEFORE
  // the inject so a sibling armed earlier still sees the overlap.
  const CLEAR_WINDOW_MS = 5 * 60_000; // == migration watcher TIMEOUT_MS
  const clearInjects: Array<{ dir: string; target: string; at: number }> = [];
  const noteClearInject = (a: AttachState): void => {
    const cut = Date.now() - CLEAR_WINDOW_MS;
    for (let i = clearInjects.length - 1; i >= 0; i--) if (clearInjects[i]!.at < cut) clearInjects.splice(i, 1);
    clearInjects.push({ dir: dirname(a.jsonlPath), target: a.target, at: Date.now() });
  };
  const siblingClearedSameDir = (a: AttachState): boolean => {
    const cut = Date.now() - CLEAR_WINDOW_MS;
    const dir = dirname(a.jsonlPath);
    return clearInjects.some((r) => r.at >= cut && r.dir === dir && r.target !== a.target);
  };

  // Post-/clear identification: claude rotates the session IMMEDIATELY on
  // /clear (not on next user input as the original design assumed) and writes
  // the `/clear` command itself as the first non-meta user line of the brand-
  // new jsonl. Match that signature to (a) confirm the file is a /clear-rotated
  // child, (b) avoid mis-migrating onto an unrelated jsonl that some other
  // claude process happened to create on the same cwd in our window.
  const SLASH_CLEAR_USER_RE = /<command-name>\s*\/(?:clear|new)\s*<\/command-name>/;
  const jsonlIsPostClearChild = (path: string): boolean => {
    try {
      const fd = openSync(path, "r");
      const size = statSync(path).size;
      const cap = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(cap);
      readSync(fd, buf, 0, cap, 0);
      closeSync(fd);
      const text = buf.toString("utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = normalizeForPath(path, JSON.parse(line));
          if (!j || j.type !== "user" || j.isMeta || j.isSidechain) continue;
          const c = j.message?.content;
          // codebuddy writes the caveat + /clear + stdout as sibling plain user
          // messages — skip the noise so the DECIDING line is the first real
          // one, same as Claude's isMeta-filtered stream.
          if (isLocalCommandNoise(c)) continue;
          // First non-meta user line decides: /clear → match; anything else → reject.
          return typeof c === "string" && SLASH_CLEAR_USER_RE.test(c);
        } catch { /* partial line */ }
      }
    } catch { /* unreadable */ }
    return false;
  };

  // First non-meta user-line uuid of a transcript. A freshly resume-forked
  // child (`claude --resume <sid>` interactive) is seeded with a copy of the
  // parent transcript, so it carries a real user line the instant it appears —
  // this distinguishes it from an empty just-touched jsonl. (We can't reuse the
  // /clear signature: a resume fork's first user line is the actual prompt, not
  // `/clear`.) Returns undefined for empty/garbled files.
  const firstUserUuid = (path: string): string | undefined => {
    try {
      const fd = openSync(path, "r");
      const size = statSync(path).size;
      const cap = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(cap);
      readSync(fd, buf, 0, cap, 0);
      closeSync(fd);
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = normalizeForPath(path, JSON.parse(line));
          if (j?.type === "user" && !j.isMeta && !j.isSidechain && !isLocalCommandNoise(j.message?.content) && typeof j.uuid === "string") return j.uuid;
        } catch { /* partial line */ }
      }
    } catch { /* unreadable */ }
    return undefined;
  };

  // A resume / --fork-session copy is seeded with the origin's history, uuids
  // intact — so "its first user line is ours" is pane-certain evidence that a
  // new jsonl is OUR fork. "Has any user content" is not: a sibling spawned in
  // the same cwd a moment earlier also has some, and its sid isn't claimed yet
  // (attach lands after the spawn) — that is how a respawned .evolve got bound
  // to a haiku sibling's fresh transcript and read empty from then on.
  const forkOf = (origin: string): ((path: string) => boolean) => {
    const seed = firstUserUuid(origin);
    // origin 还没有 user 行 (没说过话就死了 / 刚开的父亲): 没有可比的种子, 退回旧判据。
    return seed === undefined ? (path) => firstUserUuid(path) !== undefined : (path) => firstUserUuid(path) === seed;
  };

  // startOffset semantics differ by caller: /clear passes 0 to replay the
  // freshly-rotated jsonl (only holds the /clear line + new content); resume
  // migration omits it (→ tail from EOF) because the fork file is seeded with
  // the FULL prior transcript and replaying from 0 would re-dump it to WeCom.
  const migrateAttachment = (a: AttachState, newSessionId: string, newJsonlPath: string, startOffset?: number, knownClear = false): void => {
    // Guard: if newSessionId is already bound to a DIFFERENT principal, abort —
    // prevents silent cross-wire (path B: /clear rotation or drift landing on
    // a sibling's live session).
    const incumbent = bySessionId.get(newSessionId);
    if (incumbent && incumbent.target !== a.target) {
      log.warn({ target: a.target, newSessionId, incumbentTarget: incumbent.target }, "migrateAttachment: target sid owned by another principal, aborting migration");
      return;
    }
    const oldSessionId = a.sessionId;
    const oldJsonlPath = a.jsonlPath;
    // 迁移是所有会话轮换的唯一漏斗 (注入的 /clear、TUI 里手打的 /clear、resume fork、
    // worktree drift)。只有目标 jsonl 首条用户行是 /clear 的那种才是真清空 —— fork /
    // drift 上下文是延续的, 画中性的 "switch"。
    const cleared = knownClear || jsonlIsPostClearChild(newJsonlPath);
    markCut(a.target, newSessionId, cleared ? "clear" : "switch");
    if (cleared) contextCut(a.target, "clear");
    a.tail.stop();
    bySessionId.delete(oldSessionId);
    a.sessionId = newSessionId;
    a.jsonlPath = newJsonlPath;
    bySessionId.set(newSessionId, a);
    a.tail = startMirrorTail({
      jsonlPath: newJsonlPath,
      log: log.child({ sub: "tail", sessionId: newSessionId }),
      includeUser: cfg.wrc.mirror.includeUser,
      includeTools: cfg.wrc.mirror.includeTools,
      includeToolResults: cfg.wrc.mirror.includeToolResults,
      toolResultMaxChars: cfg.wrc.mirror.toolResultMaxChars,
      toolUseInlineMaxChars: cfg.wrc.mirror.toolUseInlineMaxChars,
      isOwnInject,
      isOwnAssistantSend,
      onItem: (item) => onItem(a, item),
      onCompact: () => contextCut(a.target, "compact"),
      onStatsLine: (l) => recordStatsLine(newSessionId, a.target, l),
      detailUrlFor,
      sessionId: newSessionId,
      target: a.target,
      startOffset,
      // A migration can cross backends (rare, but the new jsonl is resolved by
      // path, not by CLI) — re-derive the dialect from the destination.
      normalizeLine: backendForPath(newJsonlPath).normalizeTranscriptLine,
    });
    // 会话轮换 = 新 <sid>/subagents/ 目录; 旧 run 的 turn 一并收口。
    startSubagentsFor(a);
    // pane 没换 (轮换只换会话): 窗口名/pid/cliPid 照旧带着, restore 的核对才不会失去凭据。
    const prevAtt = deps.store.get(a.target);
    const rotKeep = prevAtt?.tmuxPane === (a.tmuxPane || undefined);
    deps.store.set(a.target, {
      sessionId: newSessionId,
      jsonlPath: newJsonlPath,
      tmuxSession: a.tmuxSession || undefined,
      tmuxPane: a.tmuxPane || undefined,
      ...(rotKeep && prevAtt?.tmuxWindow ? { tmuxWindow: prevAtt.tmuxWindow } : {}),
      ...(rotKeep && prevAtt?.tmuxPid ? { tmuxPid: prevAtt.tmuxPid } : {}),
      ...(rotKeep && prevAtt?.cliPid ? { cliPid: prevAtt.cliPid } : {}),
      cwd: a.runningCwd || undefined,
      model: a.model || undefined,
      effort: a.effort || undefined,
      pendingCwd: a.pendingCwd || undefined,
      // /clear 刚挂上的那份 (contextCut → armCharter) 跟到新会话的记录上; fork/drift
      // 上下文是延续的, pending 为空, 也就不欠。
      charterOwed: a.charterPending ? true : undefined,
    });
    log.info({ target: a.target, oldSessionId, newSessionId, oldJsonlPath, newJsonlPath, startOffset }, "mirror migrated session");
  };

  // Watch the project dir for a new jsonl (not in `baseline`) that satisfies
  // `isChild`, then re-bind the attachment onto it. Used by both /clear
  // (predicate = first user line is /clear; replay from 0) and dead-pane resume
  // (predicate = file has real user content; tail from EOF — the fork is seeded
  // with full history). `startOffset` flows through to migrateAttachment.
  // `exclusive` (the /clear flavor) refuses to claim on ambiguous evidence —
  // see claimIsAttributable.
  const startMigrationWatcher = (
    a: AttachState,
    baseline: Set<string>,
    isChild: (path: string) => boolean,
    startOffset?: number,
    exclusive?: boolean,
  ): void => {
    if (agentCli(backendForPath(a.jsonlPath)).sessionStartOnPane) return; // SessionStart 报换 sid, 不做目录扫描跟随
    if (a.migrationWatcher) a.migrationWatcher.cancel(); // re-armed (e.g. /clear twice, or respawn during a pending watch)
    const projectDir = dirname(a.jsonlPath);
    // baseline is captured by the caller BEFORE inject/respawn runs — claude
    // creates the rotated/forked jsonl while processing it, so a baseline taken
    // here (post-inject) would already include it and migration would never fire.
    const POLL_MS = 500;
    const TIMEOUT_MS = 5 * 60_000; // generous: user may take a while to type
    const t0 = Date.now();
    const sizeOf = (f: string): number => { try { return statSync(f).size; } catch { return 0; } };
    const armedSize = sizeOf(a.jsonlPath); // 现在的 CLI resume 原地续写同一个 jsonl, 超时时靠它长没长区分「没 fork」和「真没动静」
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;

    const tick = (): void => {
      if (stopped) return;
      if (Date.now() - t0 > TIMEOUT_MS) {
        if (!exclusive && sizeOf(a.jsonlPath) > armedSize) log.info({ target: a.target, sessionId: a.sessionId }, "mirror migration: resume 原地续写, 未 fork");
        else log.warn({ target: a.target, sessionId: a.sessionId }, "mirror migration: timeout, giving up");
        a.migrationWatcher = undefined;
        return;
      }
      const current = listJsonls(projectDir);
      // Exclude sids already bound to OTHER targets: when several panes in one
      // cwd fork/spawn concurrently, each
      // watcher sees ALL the new jsonls, not just its own pane's. Without this a
      // resume-fork watcher grabs a sibling's freshly-written transcript (newest
      // + has content) and two tags collapse onto one sessionId. The claimed set
      // pins each watcher off its siblings' sessions.
      const claimed = sidsClaimedByOthers(a.target);
      const candidates: string[] = [];
      for (const name of current) if (!baseline.has(name) && !claimed.has(name.replace(/\.jsonl$/, ""))) candidates.push(name);
      // Pick newest-mtime candidate that has user content. Older candidates
      // without content stay in the running until they accrue — never aborts.
      const ranked = candidates
        .map((n) => ({ n, mtime: (() => { try { return statSync(join(projectDir, n)).mtimeMs; } catch { return 0; } })() }))
        .sort((x, y) => y.mtime - x.mtime);
      const matches = ranked.filter((c) => isChild(join(projectDir, c.n)));
      // A `/clear` rotation is identified only by "first user line is /clear",
      // which every chat's /clear produces — the file carries nothing tying it
      // to a pane. So claim only on unambiguous evidence: exactly one match,
      // and no sibling attachment in this dir cleared inside the same window.
      // Otherwise stand down and let the next inject's text fingerprint decide
      // (see armSilentForkRebind + a.clearRebind) — a wrong pick here would
      // permanently wire this chat onto another chat's pane.
      if (exclusive && matches.length > 0 && (matches.length > 1 || siblingClearedSameDir(a))) {
        log.warn({ target: a.target, candidates: matches.map((c) => c.n) }, "mirror migration: ambiguous /clear rotation, deferring to inject fingerprint");
        timer = setTimeout(tick, POLL_MS);
        return;
      }
      const hit = matches[0];
      if (hit) {
        stopped = true;
        a.migrationWatcher = undefined;
        a.clearRebind = undefined;
        const newSid = hit.n.replace(/\.jsonl$/, "");
        if (newSid !== a.sessionId) migrateAttachment(a, newSid, join(projectDir, hit.n), startOffset);
        return;
      }
      timer = setTimeout(tick, POLL_MS);
    };

    a.migrationWatcher = {
      cancel: () => { stopped = true; if (timer) clearTimeout(timer); },
    };
    log.info({ target: a.target, sessionId: a.sessionId, projectDir, baselineCount: baseline.size }, "mirror migration: watcher armed");
    timer = setTimeout(tick, POLL_MS);
  };

  // A user who runs /clear (or restarts claude) directly in the live TUI forks
  // the pane onto a NEW sid in the SAME project dir — invisible to both watchers
  // above (startMigrationWatcher wants a daemon-injected new file; followPaneDrift
  // wants a cross-dir move). The tail then sits on the dead old jsonl and the "…"
  // bubble never updates. After every inject, if the bound jsonl stays silent
  // while a same-dir sibling swallowed our exact injected text, rebind onto it —
  // replaying from our message so the response is mirrored.
  //
  // The rebind is only safe because the fork lives under THIS chat's own pane.
  // Three guards keep it from mis-migrating across the many sessions that
  // legitimately share one project dir (the classic "串session"):
  //   1. pane liveness — a dead pane means the fork premise is void (the
  //      dead-pane respawn path owns that); never cross-rebind then.
  //   2. pane cwd — the pane must still sit in the bound project dir; if it
  //      drifted elsewhere, followPaneDrift is the right handler.
  //   3. ownership — never adopt a sid another live mirror is already tailing;
  //      a fingerprint hit on a concurrently-busy sibling is a false positive,
  //      not our fork. A genuine TUI fork is a brand-new, unowned session.
  // The fingerprint itself is lengthened (and its min-length raised) so short /
  // common messages can't collide onto a stranger's transcript in the first place.
  //
  // It doubles as the resolver for a `/clear` rotation the dir-scan watcher
  // refused to attribute (a.clearRebind): same mechanism, but the candidate set
  // narrows to transcripts born after the clear, which makes a short
  // fingerprint safe enough to accept.
  const armSilentForkRebind = (a: AttachState, text: string): void => {
    if (agentCli(backendForPath(a.jsonlPath)).sessionStartOnPane) return; // SessionStart owns exact pane identity.
    const pendingClear = a.clearRebind;
    if (pendingClear) {
      // Hand over: the fingerprint is pane-certain, the dir-scan is not.
      a.migrationWatcher?.cancel();
      a.migrationWatcher = undefined;
      a.clearRebind = undefined;                    // one-shot — this inject is the evidence
    } else if (a.migrationWatcher) {
      return;                                       // don't race an in-flight watcher
    }
    if (!a.tmuxPane) return;                         // spawn-mode: no pane to fork under
    const stripped = text.replace(/\s+/gu, "");
    if (stripped.length < (pendingClear ? 4 : 16)) return; // too short to fingerprint safely
    const fp = stripped.slice(0, 120);              // long contiguous run → collision-resistant
    const dir = dirname(a.jsonlPath);
    const boundPath = a.jsonlPath;
    let baseSize = 0; try { baseSize = statSync(boundPath).size; } catch { /* fresh */ }
    const POLL_MS = 700;
    const TIMEOUT_MS = 25_000;
    const t0 = Date.now();
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const reschedule = (): void => { timer = setTimeout(() => void tick(), POLL_MS); };
    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (Date.now() - t0 > TIMEOUT_MS) { a.migrationWatcher = undefined; return; }
      // Bound jsonl grew → our message landed in the right session; nothing to do.
      try { if (statSync(boundPath).size > baseSize) { a.migrationWatcher = undefined; return; } } catch { /* */ }
      // Guard 1+2: pane must be alive AND still in the bound project dir. One
      // display-message gives both — it fails on a dead pane, and its cwd tells
      // us whether the pane still belongs here.
      const r = await runTmux(["display-message", "-p", "-t", a.tmuxPane, "#{pane_current_path}"]);
      if (stopped) return;
      const paneCwd = r.code === 0 ? r.stdout.trim() : "";
      if (!paneCwd) { a.migrationWatcher = undefined; return; } // pane gone → dead-pane path owns it
      const paneDir = projectDirFor(boundPath, expandHome(paneCwd));
      if (!sameProjectDir(paneDir, dir)) { reschedule(); return; }            // pane drifted → followPaneDrift owns it
      let names: string[] = [];
      try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { /* */ }
      const boundName = boundPath.slice(dir.length + 1);
      const ranked = names
        .filter((n) => n !== boundName)
        // Post-/clear: only transcripts that didn't exist before the rotation
        // can be ours, which is what licenses the shorter fingerprint above.
        .filter((n) => !pendingClear || !pendingClear.baseline.has(n))
        // 别人的 (含还在出生、没 attach 的新会话与分叉 —— 分叉文件带着父亲注进去的原话,
        // 指纹会撞上) 不认。
        .filter((n) => !sidsClaimedByOthers(a.target).has(n.replace(/\.jsonl$/, "")))
        .map((n) => ({ n, m: (() => { try { return statSync(join(dir, n)).mtimeMs; } catch { return 0; } })() }))
        .sort((x, y) => y.m - x.m);
      for (const c of ranked) {
        const off = findInjectOffset(join(dir, c.n), fp);
        if (off === undefined) continue;
        const newSid = c.n.replace(/\.jsonl$/, "");
        // Guard 3: a sid another live mirror already tails is that chat's
        // session, not our fork — a fingerprint false positive. Skip it and
        // keep scanning; a real fork is unowned.
        const owner = bySessionId.get(newSid);
        if (owner && owner !== a) {
          log.warn({ target: a.target, newSid, ownerTarget: owner.target }, "mirror: skip fork rebind — session owned by another mirror (fingerprint false positive)");
          continue;
        }
        stopped = true;
        a.migrationWatcher = undefined;
        if (newSid !== a.sessionId) {
          log.info({ target: a.target, oldSid: a.sessionId, newSid, off }, "mirror: silent same-dir fork, rebinding onto forked session");
          migrateAttachment(a, newSid, join(dir, c.n), off);
        }
        return;
      }
      reschedule();
    };
    a.migrationWatcher = { cancel: () => { stopped = true; if (timer) clearTimeout(timer); } };
    reschedule();
  };

  // ── Worktree / session drift follow ─────────────────────────────────
  // An inject isn't the only way the live session under a pane changes:
  // entering OR selecting a git worktree makes Claude Code switch the pane to a
  // DIFFERENT sessionId in a sibling project dir (the worktree cwd encodes to
  // its own dir). That's neither a same-sid rename (findJsonlBySid follows those
  // with a continuous offset) nor an inject-triggered rotation (startMigration-
  // Watcher catches those) — the old jsonl just goes quiet and the mirror tails
  // a dead file. Poll each attached pane's real cwd; when it points at a
  // different project dir whose live session has a different sid, migrate onto
  // it. Tail from EOF (undefined startOffset): the worktree session already
  // carries full history we don't want to re-dump to WeCom.
  //
  // 同目录的轮换 (人在 TUI 里敲 `/clear`、或 CLI 自己换了会话) 走下面同一张表的 sameDir
  // 分支 —— 目录没变, 但「旧 jsonl 从此没人写」的后果一模一样, 而它比 worktree 常见得多
  // (人就在 pane 里敲命令)。
  let paneDriftTicking = false;
  const followPaneDrift = async (): Promise<void> => {
    if (paneDriftTicking) return; // skip overlapping ticks (tmux call is async)
    paneDriftTicking = true;
    try {
      const attachments = Array.from(byTarget.values()).filter((a) => a.tmuxPane);
      if (attachments.length === 0) return;
      const r = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_current_path}"]);
      if (r.code !== 0) return;
      const paneCwd = new Map<string, string>();
      for (const line of r.stdout.split("\n")) {
        const tab = line.indexOf("\t");
        if (tab !== -1) paneCwd.set(line.slice(0, tab).trim(), line.slice(tab + 1).trim());
      }
      for (const a of attachments) {
        if (a.migrationWatcher) continue;                    // inject-driven migration in flight
        if (a.liveStream && !a.liveStream.closed) continue;  // mid typewriter — don't yank the tail
        const cwd = paneCwd.get(a.tmuxPane);
        if (!cwd) continue;                                   // pane gone
        const started = agentCli(backendForPath(a.jsonlPath));
        if (started.sessionStartOnPane) {
          const registered = started.sessionStartOnPane(a.tmuxPane);
          if (registered && registered.cwd === expandHome(cwd) && registered.sessionId !== a.sessionId && !sidsClaimedByOthers(a.target).has(registered.sessionId)) {
            a.runningCwd = registered.cwd;
            migrateAttachment(a, registered.sessionId, registered.jsonlPath);
          }
          continue;
        }
        const paneDir = projectDirFor(a.jsonlPath, expandHome(cwd));
        const sameDir = sameProjectDir(paneDir, dirname(a.jsonlPath));
        if (sameDir) {
          // 同一个项目目录里的会话轮换: 人在 TUI 里直接敲了 `/clear` (或 CLI 自己换了会话)。
          // 目录没变, 下面那条按目录判的漂移看不见它, 结果一样是「旧 jsonl 再没人写, 气泡
          // 永远停在最后一格」, 而每次 reload 的 boot 恢复都会把这份死绑定再恢复一遍。
          //   判据只认**注册表按 pane 报的会话** —— 只有写 `tmux` 字段的后端有这条路。
          // codebuddy 没有: 它的注册行里 sessionId 是续接链的根, 换过 sid 后不更新 (实测
          // pid 84679 报 3d51b76b 而进程实际在写 01a13ae5), 沿进程树只能认出「有活的 CLI」
          // 而不是「哪份转录」; 而「目录里最新的是谁」在共用 cwd 下会把别人的转录认到自己
          // 身上。两条都不能用, 所以这里对 codebuddy 什么都不做 —— 认不出就不动。
          const liveOnPane = sessionOnPane(backendForPath(a.jsonlPath).homeDir, a.tmuxPane);
          if (!liveOnPane || liveOnPane.sessionId === a.sessionId || sidsClaimedByOthers(a.target).has(liveOnPane.sessionId)) continue;
          // 从 EOF 起读 (不给 startOffset): 轮换之后新文件已经自己长了一段 (轮换那一刻到这一
          // tick 之间人敲进去的话), 从 0 重读等于把整段会话倒进聊天窗口。补不上接缝,
          // 但从此往后是通的 —— 比一直不通强。
          log.info({ target: a.target, pane: a.tmuxPane, from: a.sessionId, to: liveOnPane.sessionId }, "mirror: pane 里的会话轮换 (同目录), 跟随它");
          migrateAttachment(a, liveOnPane.sessionId, join(dirname(a.jsonlPath), `${liveOnPane.sessionId}.jsonl`));
          continue;
        }
        const live = liveSessionForCwd(cwd, backendForPath(a.jsonlPath), sidsClaimedByOthers(a.target));
        if (!live || live.sessionId === a.sessionId) continue; // empty dir, or same-sid rename (tail follows it)
        a.runningCwd = expandHome(cwd);                        // migrateAttachment persists this to store
        log.info({ target: a.target, pane: a.tmuxPane, fromDir: dirname(a.jsonlPath), toDir: paneDir, oldSid: a.sessionId, newSid: live.sessionId }, "mirror: pane drifted (worktree), following live session");
        migrateAttachment(a, live.sessionId, live.jsonlPath);
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, "pane-drift follow tick failed");
    } finally {
      paneDriftTicking = false;
    }
  };
  const paneDriftTimer = setInterval(() => void followPaneDrift(), 3000);
  return { isClearCommand, mtimeOf, listJsonls, noteClearInject, jsonlIsPostClearChild, forkOf, migrateAttachment, startMigrationWatcher, armSilentForkRebind, paneDriftTimer };
};
