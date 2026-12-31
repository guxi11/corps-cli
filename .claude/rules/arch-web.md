---
paths:
  - "src/web/**"
  - "src/svr/**"
  - "src/shared/chat-http.ts"
  - "src/shared/chat-render.ts"
  - "src/shared/role-*.ts"
  - "src/shared/view-scope.ts"
  - "src/shared/stats*.ts"
  - "src/shared/turn-digest.ts"
  - "src/shared/duty-enrich.ts"
  - "src/daemon/stats-*.ts"
  - "scripts/shot.mjs"
  - "tests/*.dom.mjs"
---
Before changing these files read `docs/dev/arch/web.md` (not auto-loaded). Key invariants: every data route needs a web session **and** a `?id=` ticket, no admin bypass; the ledger is what was said, the turn store how it was done — enrich at the route boundary, never write back; verify UI changes with a screenshot (build + reload first, one shot at a time).
