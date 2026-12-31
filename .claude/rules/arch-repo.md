---
paths:
  - "src/shared/home.ts"
  - "src/shared/brand-ids.ts"
  - "src/shared/config.ts"
  - "src/shared/config-writer.ts"
  - "src/shared/config-meta.ts"
  - "scripts/home-lib.sh"
  - "package.json"
  - "tsconfig.json"
---
Before changing these files read `docs/dev/arch/repo.md` (not auto-loaded). Key invariants: write side writes only the new name, read side accepts corps → wezard; brand / emoji literals live only in `shared/home.ts` + `shared/brand-ids.ts`; on-disk config is mutated only through `shared/config-writer.ts`.
