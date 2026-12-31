---
paths:
  - "src/daemon/approval.ts"
  - "src/daemon/pending.ts"
  - "src/daemon/session-cache.ts"
  - "src/daemon/steward-guard.ts"
  - "src/daemon/onboarding.ts"
  - "src/daemon/owners.ts"
  - "src/shared/owner-model.ts"
  - "src/shared/principal.ts"
  - "src/shared/self-identity.ts"
  - "src/shared/session-hooks.ts"
  - "src/shared/session-skills.ts"
  - "src/shared/redact.ts"
  - "src/shared/hook-mode.ts"
  - "src/cli/sync.ts"
  - "hooks/**"
  - "scripts/plugin-cleanup.sh"
---
Before changing these files read `docs/dev/arch/approval.md` (not auto-loaded). Key invariants: a hook that cannot reach the daemon answers nothing, never `allow`; hooks / MCP / skills are injected per session, nothing is registered machine-wide; card rewrite happens synchronously inside the click handler (5s window); hook curl `--max-time` must stay strictly above `approval.longPollSec`; don't run scripts/plugin-cleanup.sh casually on this machine.
