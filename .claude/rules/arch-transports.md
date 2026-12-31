---
paths:
  - "src/daemon/transports.ts"
  - "src/daemon/transport/**"
  - "src/shared/transport.ts"
  - "src/shared/transport-view.ts"
  - "src/shared/card.ts"
  - "src/daemon/card-port.ts"
  - "src/daemon/outbound.ts"
  - "src/daemon/wecom-accounts.ts"
  - "src/daemon/claim.ts"
  - "src/shared/claim-policy.ts"
  - "src/shared/topic-room.ts"
  - "src/shared/init-plan.ts"
  - "src/daemon/weixin*.ts"
  - "src/daemon/channel*.ts"
---
Before changing these files read `docs/dev/arch/transports.md` (not auto-loaded). Key invariants: outbound text goes through `registry.send` (its middleware is footer / pagination / empty gate / reconnect wait) — never an adapter's `send`; an `@account` room with no instance never falls back to the default WeCom; claim is the only first-time ingress; no await ahead of `updateCard` in action handlers (5s window).
