# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**Progressive disclosure**: this file holds only what every session needs plus the hard rules. Module internals live in [docs/dev/arch/](docs/dev/arch/) — before changing a module, read the doc its row in 「Module map」 points to (path-scoped rules in `.claude/rules/` also surface the pointer when you open a matching file).

## What this project is

`corps` (npm package `corps-cli`; commands `corps-cli` and `corps`) bridges agent CLIs (Claude Code / claude-internal / CodeBuddy / Codex) and IM bots (WeCom 企业微信, plus WeChat / Feishu / Slack): every tool call can be gated by an approval card pushed to the chat; messages sent to the bot drive a local agent CLI in tmux; the `corps` MCP server is the members' whole tool surface (rooms are the only way members talk). Full description and tool list: [docs/dev/arch/repo.md](docs/dev/arch/repo.md).

**Naming / brand (hard rule)**: the project was renamed wezard → corps (`corps` / `corps-cli`, `~/.corps`, `CORPS_*`, MCP server `corps`). **Write side writes only the new name; the read side accepts two generations (corps → wezard).** The ordered lists live in exactly two places — `shared/home.ts` (state dir + env prefixes) and `shared/brand-ids.ts` (MCP names, reminder attrs, system authors, pane marks, headers, skill namespaces) — **never write a brand literal anywhere else**; the shell side is `scripts/home-lib.sh`. Not renamed on purpose: the session key `wezard:internal` (`INTERNAL_BASE`). IM-facing text uses the one brand emoji `BRAND_EMOJI`; tier emoji are for the rolepage only; `BRAND_EMOJI`, `tierEmoji()` and `SIGIL_SRC` live only in `shared/brand-ids.ts` — **never write an emoji literal elsewhere**. Repo `guxi11/corps-cli`, trunk `main`. Full rename list, state-dir migration, rollback notes: [docs/dev/arch/repo.md](docs/dev/arch/repo.md).

## Build / run

```bash
npm run build        # tsc → dist/, then chmod +x on the bin entry scripts
npm run typecheck    # tsc --noEmit
npm run dev:daemon   # tsx src/daemon/index.ts  (no install / hot iteration)
npm run dev:cli      # tsx src/cli/init.ts
```

**Repo layout**: all TypeScript and the browser front end live under `src/{cli,daemon,mcp,shared,svr,web}`; **every bare path in this file and in `docs/` (`daemon/approval.ts`, `shared/home.ts`, `web/chat.js` …) means `src/<that path>`**. Build output keeps `dist/daemon/index.js`, `dist/mcp/relay.js`, `dist/mcp/server.js`, `dist/cli/*.js`, `dist/svr/index.js` as load-bearing entry paths (service templates, pane MCP configs, bins) — don't move them. `web/*` is not compiled. At the root on purpose: `cli/corps.sh`, `hooks/`, `scripts/`, `deploy/`, `tests/`, `site/`, `skills/`. corps registers no global Claude plugin / marketplace (no `plugin/`, no `.claude-plugin/`). Details: [docs/dev/arch/repo.md](docs/dev/arch/repo.md).

Tests are individual assertion scripts under `tests/`; there is no `npm test` script. Run relevant scripts with `npx tsx tests/<name>` — `.mjs` too (several import `.ts` sources, which bare `node` cannot resolve); browser dom tests (`tests/*.dom.mjs`) also need playwright and `LD_LIBRARY_PATH=$HOME/.cache/corps-shot-libs/root/usr/lib/x86_64-linux-gnu` ([docs/dev/arch/web.md](docs/dev/arch/web.md)); tests that read config set `CORPS_HOME` to a temp dir. The full suite has no known failures — any new red is a regression. Typechecking excludes tests. `tests/brand-literals.test.ts` guards the brand rule below. Documentation changes require link and command review: run `node scripts/check-doc-links.mjs` (exit 0 = no dead links).

**Dev scripts**: `node scripts/commit-own.mjs -m <msg> <path>…` commits only your own files from a shared worktree / index (private index from HEAD, CAS onto HEAD, runs tsc; `--patch` when a file mixes others' hunks); `node scripts/integrate.mjs [--land] <branch…>` merges parallel `wt/<slug>` worktree branches in a throwaway integration worktree, then typechecks and runs the affected tests ([docs/design/worktree-parallel.md](docs/design/worktree-parallel.md)); `node scripts/check-doc-links.mjs` checks relative doc links and `docs/…` paths cited in code.

Local dev loop:
```bash
npm run build && ./cli/corps.sh reload    # rebuild, then bounce the resident daemon
./cli/corps.sh logs -f                    # tail ~/.corps/daemon.log
./cli/corps.sh status                     # GET /status over the control socket — wsConnected, pending count, sourcePath, socket
```

When the user says **"reload"** in this repo, it means exactly: `npm run build && ./cli/corps.sh reload`. The global `corps` binary may not be on `$PATH` in dev shells — always invoke `./cli/corps.sh` from the repo root. After a development unit, build once, reload the daemon. **svr hot-reloads** after a build (see `reload svr` below; tab polling details in [docs/dev/arch/web.md](docs/dev/arch/web.md)). Operational-only requests keep their requested scope; daemon reload does not restart svr.

### 前端验证: 怎么截图

改了 `web/chat.js` / `web/chat.css` / rolepage 渲染后, 别只看代码: 先 `npm run build && ./cli/corps.sh reload`, 再 `node scripts/shot.mjs --role <名字|chat:wr…>` 截一张图用 `Read` 亲眼看 (它截的是**正在跑的**守护进程; **并发只许 1 个**; 别把带 `?id=` 的 URL 贴进日志或仓库)。参数 / 首次 setup / 内存 / dom 测试: [docs/dev/arch/web.md](docs/dev/arch/web.md)。

## Release / changelog

Every version bump **must** update `CHANGELOG.md` — no release without a changelog entry. Follow [Keep a Changelog](https://keepachangelog.com/) + [SemVer](https://semver.org/):
- Newest version on top; collect in-flight work under `## [Unreleased]` and rename it to `## [x.y.z] - YYYY-MM-DD` at tag time.
- Group changes under `Added` / `Changed` / `Deprecated` / `Removed` / `Fixed` / `Security`; label breaking changes **BREAKING**.
- Keep the compare-link footer in sync (add the new `[x.y.z]` link, repoint `[Unreleased]`).

Once the user authorizes a release, complete the required git push/tag before `npm publish` without asking for another confirmation. When the publish command returns, report its actual exit result and end the task — do not `npm view` / poll the registry; never claim success when the command failed or its result is unknown.

### Operational requests and editing rules (merged from the retired AGENTS.md)

- **Operational requests run the commands directly**: build / reload / start the daemon or svr → execute the commands in "Local dev loop" without first reading CLAUDE.md, convention files, `package.json` or source; inspect files only if a command fails and diagnosis needs it. A reload request gets no typecheck / tests added.
- **`reload svr`** (`sver` is the same intent): build once; the running svr hot-reloads its handler (`src/svr/app.ts`) and every project module it imports (`src/shared/*`, `src/web/*`) automatically on the next request — **do NOT `kickstart`/restart svr after a normal build**. Only bounce the service (`launchctl kickstart -k "gui/$(id -u)/com.corps.svr"` / `systemctl --user restart corps-svr.service`) when the supervisor itself changed (`src/svr/index.ts`: args/listen/shutdown/watch) or when the human explicitly asks for a process restart; reload the daemon too if that was requested (`./cli/corps.sh reload`). `./cli/corps.sh svr` starts svr in the **foreground** — only when asked to run/start it, not to restart a running service. If a command fails for sandbox reasons, request escalation instead of searching files for alternative commands.
- After each development task unit: `npm run build` once, `./cli/corps.sh reload` (daemon only; svr picks up the same dist by hot reload on its next request — no svr restart) — each step only after the previous succeeded; reuse a successful build of the same changes, never build again between the restarts.
- Preserve existing uncommitted work and keep edits scoped to the task; edit source, regenerate `dist/` through the build; TypeScript ESM imports carry `.js` extensions; keep reusable transforms pure and side effects at module boundaries; Node.js ≥ 20, macOS and Linux.
- Adding an MCP tool means its daemon route handler too, and must stay compatible with already-running clients and existing session identities.

## High-level architecture

Three processes, all coordinating via the daemon's unix control socket (`<stateDir>/run/daemon.sock`) and `~/.corps/`:

```
 WeCom  ── WS ──►  daemon (resident, launchd/systemd --user)
                     │
                     ├── unix socket ───────► hook (pre-tool-use.sh, blocking long-poll)
                     ├── unix socket ───────► MCP relay (stdio child of claude, mcp/relay.ts)
                     ├── TCP view port ─────► browser (read-only: rolepage / detail / healthz; everything else 410)
                     └── tmux pane running the agent CLI ── mirror bridge (tail jsonl + tmux paste)
```

**daemon** (`daemon/`) is the only process that holds the WeCom WSClient. Everything else is a thin HTTP client of it.

### Module map — read the doc before changing the module (each doc's path-scoped rule in `.claude/rules/` repeats its key invariant)

| Module (files) | Read first |
|---|---|
| control plane, view port, `ws.ts`, `index.ts`, service units | [daemon.md](docs/dev/arch/daemon.md) |
| pane recycling, `spawn-breaker`, `spawn-tmux`, headless driver | [panes.md](docs/dev/arch/panes.md) |
| transport registry, adapters, named WeCom bots, `claim.ts` | [transports.md](docs/dev/arch/transports.md) |
| `inbound.ts`, `mirror-bridge.ts` + `daemon/session/**`, cloning | [session.md](docs/dev/arch/session.md) |
| `peers.ts`, `wizard.ts` identity + charter, tiers / lead, `notices.ts`, `chat-name.ts`, reminders | [members.md](docs/dev/arch/members.md) |
| rooms, wake pump, overdue, stale GC, plans as duties, retired subsystems | [rooms.md](docs/dev/arch/rooms.md) · [room contract](docs/design/room/contract.md) |
| `mcp/**`, `daemon/mcp-http.ts`, tool face, aliases | [mcp.md](docs/dev/arch/mcp.md) |
| approval, steward hand-brake, owner model, hooks, per-session hook / MCP / skill injection, `cli/sync.ts` | [approval.md](docs/dev/arch/approval.md) |
| scheduled tasks (`tasks.ts`, gate, trigger AST) | [tasks.md](docs/dev/arch/tasks.md) |
| rolepage, `chat-http.ts`, view scope, stats, svr, screenshots | [web.md](docs/dev/arch/web.md) |
| Codex backend | [codex.md](docs/dev/arch/codex.md) |
| pi backend (`shared/pi*.ts`, `cli/pi-extension.ts`, `daemon/session/cli/pi.ts`) | [pi.md](docs/dev/arch/pi.md) |
| config schema, naming lists, repo layout | [repo.md](docs/dev/arch/repo.md) |

改动清单 (加 MCP 工具 / room 行类型 / reminder kind 各要动哪几处, 含 vm 沙箱测试的坑): [docs/dev/dev-guide.md](docs/dev/dev-guide.md)。

Background reading for humans: [docs/design/architecture.md](docs/design/architecture.md).

**Configuration** (`shared/config.ts`, `loadConfig()`; secrets in `~/.corps/secrets.json`): `shared/config-writer.ts` is the only sanctioned way to mutate the on-disk jsonc (preserves comments). Resolution order / schema: [docs/dev/arch/repo.md](docs/dev/arch/repo.md).

**Shared primitives** — reach for these before writing a local copy: `shared/json-map-store.ts` (`loadJsonMap`), `shared/exec-path.ts` (`augmentedPath`), `shared/std.ts` (`sleep`, `truncate`, `truncateWithCount`, `clipLine`), `shared/paths.ts` (`expandHome`, `sanitizeId`), `shared/session-label.ts` (`tagOfKey` / `baseOfKey` / `withTagHeader` / `nameTokenRe` / `displayName` — use these names, don't re-alias them locally). Details: [docs/dev/arch/repo.md](docs/dev/arch/repo.md).

## Important patterns / pitfalls

- **PATH for spawn**: anything the daemon spawns must go through `shared/exec-path.ts`'s `augmentedPath(process.env.PATH)` — launchd/systemd start it with a stripped PATH that often lacks nvm/homebrew, so a new spawn ENOENTs in production while working fine under `npm run dev:daemon`. Callers needing more dirs pass them as the second arg (`session-scan` adds `/usr/sbin` for `lsof`).
- **launchd respawn**: `KeepAlive.SuccessfulExit=false`. `corps reload` does `POST /shutdown` (over the control socket, only if it is up) AND `launchctl kickstart`; just hitting `/shutdown` won't bounce the binary. Reloading from an old TCP-era daemon (no socket) only restarts through the service manager, and the old daemon is not drained — hooks parked on an approval card wait for the new daemon and the card is re-pushed.
- **Uninstall order**: `corps uninstall` *before* `npm uninstall -g corps-cli`. Otherwise launchd repeatedly tries to relaunch a deleted binary. State at `~/.corps/` is intentionally preserved.
- **Card update has a 5s window**: `client.updateTemplateCard` only works within 5s of the click event — `installApprovalEventListener` does the rewrite synchronously inside the event handler.
- **Long-poll timeouts**: hook curl `--max-time` (`approval.hookTimeoutSec`, default 43210) must be **strictly larger** than `approval.longPollSec` (default 43200 = 12h), or the hook returns `ask` while the daemon is still waiting on a click.
- **Daemon fd limit**: the launchd plist MUST set `SoftResourceLimits.NumberOfFiles` (template = 65536) (else `spawn EBADF` → crash loop). Never "fix" it by editing the installed plist in `~/Library/LaunchAgents` (`install.sh` regenerates it); edit `deploy/launchd/com.corps.daemon.plist.template`. Triage: [docs/dev/arch/daemon.md](docs/dev/arch/daemon.md).
- **pty exhaustion** (macOS `kern.tty.ptmx_max`=511) from a CLI that cannot start — the cause is almost always the CLI itself (login / quota / network / a bad `wrc.extraArgs`) — run it by hand in the pane's cwd. Do **not** "fix" it by raising `maxRespawns`/`hardMaxPanes` to 0, and don't kill `@corps_managed` panes by hand while bindings still point at them. Triage: [docs/dev/arch/panes.md](docs/dev/arch/panes.md).

## Project conventions

`rules/chat.md` and `rules/code.md` (injected by modeck from `~/develop/aiconfig/rules/`) take precedence over generic style; in this repo `rules/corps.md` overrides `chat.md` where they disagree (this file and the corps charter win; no auto-commit; CHANGELOG / tests / docs are part of the job). Highlights enforced in this codebase:
- Functional first: `map`/`filter`/`reduce`, deep-merge by recursion, immutable transforms; side effects pushed to module boundaries (file IO in `shared/`, child_process in bridges, network in `ws.ts` / `http.ts`).
- One function = one sentence. Helpers like `summarizeUnknown`, `renderInput`, `decodeKey` (all in `daemon/approval.ts`) are pure and testable in isolation; the IO-bearing functions wire them together.
- Comments in source files lean toward "why" (subtle invariants like the dual `event_key` path in `approval.ts`, the 5s update window, the dedup ring buffer). Preserve them on edits.
- Errors should never break the workflow: `approval.fallbackOnError` defaults to `ask`, a hook that can't reach the daemon answers nothing — the CLI's own permission flow decides, never `allow` (see Hook + sync); other hook failures emit `ask`, every WeCom send is wrapped in try/catch that logs and continues.
