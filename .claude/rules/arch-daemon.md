---
paths:
  - "src/daemon/index.ts"
  - "src/daemon/http.ts"
  - "src/daemon/control-socket.ts"
  - "src/daemon/ws.ts"
  - "src/shared/daemon-addr.ts"
  - "src/shared/daemon-client.ts"
  - "src/shared/ports.ts"
  - "cli/corps.sh"
  - "deploy/**"
---
Before changing these files read `docs/dev/arch/daemon.md` (not auto-loaded). Key invariants: socket path is derived only in `shared/daemon-addr.ts`; every route lives on the unix socket, the TCP port is the read-only view listener; `/shutdown` never goes over TCP; never edit an installed plist / unit — edit the template under `deploy/`.
