---
paths:
  - "src/daemon/legacy-panes.ts"
  - "src/daemon/relayless-panes.ts"
  - "src/daemon/spawn-breaker.ts"
  - "src/daemon/spawn-tmux.ts"
  - "src/daemon/zombie-panes.ts"
  - "src/daemon/session/driver-headless.ts"
  - "src/daemon/session/headless-ports.ts"
  - "src/shared/headless.ts"
---
Before changing these files read `docs/dev/arch/panes.md` (not auto-loaded). Key invariants: only idle panes are recycled (`sleepPane`, identity kept); never send an `hl:` pane id to real tmux; only kill a pane that carries `@corps_managed` and sits on a shell; don't "fix" pty exhaustion by setting the guards to 0.
