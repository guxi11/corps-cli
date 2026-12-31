---
paths:
  - "src/daemon/mirror-bridge.ts"
  - "src/daemon/mirror-store.ts"
  - "src/daemon/session/**"
  - "src/daemon/inbound.ts"
  - "src/daemon/inbound-room.ts"
  - "src/shared/cli-backends.ts"
  - "src/daemon/transcript-reader.ts"
---
Before changing these files read `docs/dev/arch/session.md` (not auto-loaded). Key invariants: a turn's final text is delivered to no one — members speak only through room tools; observers in `session/events.ts` run in registration order (the order is the contract); a clone needs `--fork-session` and must never bind to the parent's sid; mirror-bridge imports are injected into the vm sandboxes of tests/pane-delivery and maintenance-scheduler.
