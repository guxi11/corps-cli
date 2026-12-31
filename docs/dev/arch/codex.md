# Codex backend

> 从根 [CLAUDE.md](../../../CLAUDE.md) 拆出的模块细节 (原文搬迁, 只改了相对链接)。裸路径 `daemon/x.ts` / `shared/x.ts` 都指 `src/<路径>`; 根文件里的硬约束仍以根文件为准。

何时读: 改 `shared/codex*.ts` / `daemon/session/cli/codex.ts` / `cli/codex-hook.ts` 前读。

## Codex backend

**Codex backend**: `shared/codex.ts` adapts response_item records and discovers date-partitioned rollouts using session_meta (cwd/id). `spawn-tmux.ts` prepares native threads through the installed Codex CLI's transient app-server (thread/start, resume or fork, then thread/name/set to persist without a turn), opens a tmux pane with codex resume, and binds the known id/path/pane immediately. SessionStart maintains identity after native session switches; never invent a Claude-style transcript path or send a bootstrap message. Long startup commands run through a private temporary script to avoid PTY input truncation. MCP and developer_instructions are invocation-local TOML overrides. `cli/codex-hook.ts` bridges PreToolUse and PermissionRequest to the shared IM approval engine. Native sandbox permissions always require their own card while approval is enabled; do not reuse tool windows/skip policies. Codex does not support PreToolUse ask: unavailable approval bridges deny ordinary tools, while PermissionRequest falls back to the native prompt. `corps sync` owns only its exact handlers in Codex hooks.json and trust hashes in config.toml; preserve third-party hooks and never bypass all hook trust. Claude project config sync does not apply to Codex.
