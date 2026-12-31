---
paths:
  - "src/mcp/**"
  - "src/daemon/mcp-http.ts"
  - "src/daemon/tool-face.ts"
  - "src/shared/session-mcp.ts"
---
Before changing these files read `docs/dev/arch/mcp.md` (not auto-loaded). Key invariants: `mcp/relay.ts` uses node builtins only (no SDK / zod); `dist/mcp/relay.js` and `dist/mcp/server.js` are load-bearing paths; a new tool needs its daemon route too; retired names / params stay callable as aliases (running panes cache their schema at birth); keep the charter line and the tool description from restating each other.
