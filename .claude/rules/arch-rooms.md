---
paths:
  - "src/shared/room*.ts"
  - "src/daemon/room*.ts"
  - "src/daemon/rooms.ts"
  - "src/shared/duty-*.ts"
  - "src/daemon/plan-*.ts"
  - "src/daemon/wait-idle.ts"
---
Before changing these files read `docs/dev/arch/rooms.md` (not auto-loaded). Key invariants: `room-hub.ts` is the only append door; completion / origin / speak-right are explicit row fields, never inferred from a transcript; the wake pump keeps no queue (recomputed from the ledger, `seen` only after a confirmed paste); `roomsDirOf` is the only rooms-dir derivation. Contract: docs/design/room/contract.md.
