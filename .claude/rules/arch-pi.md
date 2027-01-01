---
paths:
  - "src/shared/pi*.ts"
  - "src/daemon/session/cli/pi.ts"
  - "src/cli/pi-extension.ts"
---
Before changing these files read `docs/dev/arch/pi.md` (not auto-loaded). Key invariants: never predict a pi transcript path (the timestamp is pi's) — session identity and busy come only from the extension's pane mapping; `dist/cli/pi-extension.js` is a load-bearing path; an approval that is not `allow` blocks (pi has no native prompt to fall back to).
