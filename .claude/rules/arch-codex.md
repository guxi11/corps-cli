---
paths:
  - "src/shared/codex*.ts"
  - "src/daemon/session/cli/codex.ts"
  - "src/cli/codex-hook.ts"
  - "src/cli/codex-sync.ts"
---
Before changing these files read `docs/dev/arch/codex.md` (not auto-loaded). Key invariants: never invent a Claude-style transcript path or send a bootstrap message; sandbox permissions always get their own card; `corps sync` owns only its exact handlers and trust hashes — never bypass all hook trust.
