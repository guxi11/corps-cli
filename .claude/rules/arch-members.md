---
paths:
  - "src/daemon/peers.ts"
  - "src/daemon/wizard*.ts"
  - "src/daemon/notices.ts"
  - "src/daemon/chat-name.ts"
  - "src/daemon/wake-tail.ts"
  - "src/daemon/charter-blocks.ts"
  - "src/shared/reminder.ts"
  - "src/shared/inject-view.ts"
  - "src/shared/charter-*.ts"
---
Before changing these files read `docs/dev/arch/members.md` (not auto-loaded). Key invariants: read another member from its transcript, never a pane capture (pane = `busy` only); reminder facts are opening-tag attributes registered in `REMINDER_KINDS`, prose is only for the model; identity travels as the first message's charter preamble; names are the only address and a rename never rekeys a session.
