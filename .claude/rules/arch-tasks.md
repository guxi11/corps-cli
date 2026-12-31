---
paths:
  - "src/daemon/tasks.ts"
  - "src/daemon/task-*.ts"
  - "src/shared/trigger.ts"
  - "src/shared/schedule-spec.ts"
  - "src/shared/task-*.ts"
---
Before changing these files read `docs/dev/arch/tasks.md` (not auto-loaded). Key invariants: the task file is source the member edits — the daemon never writes back to it (state lives in `task-state.json`); the gate runs in a child process with a timeout, any failure = hold fire this round; Clock vs Guard is the AST's whole point.
