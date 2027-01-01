// 节点副本 room 的非 msg 写 (join / leave / move / watch / open …) 经 hub.write 一律拒 (replica-readonly), 账本不动;
// 走控制面 HTTP 路由时回 409 错误回包 (不是 500), daemon 照常服务下一个请求。审计缺口见 dd316d13.199 (阶段 2 复审)。
// 运行: npx tsx tests/replica-write.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { DAEMON, type RoomOp, type Who } from "../src/shared/room.js";
import { openRoomStore, ReplicaReadonly } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { startHttp } from "../src/daemon/http.js";
import { daemonRequest } from "../src/shared/daemon-client.js";
import { ConfigSchema } from "../src/shared/config.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const root = mkdtempSync(join(tmpdir(), "rw-"));
const ROOM = "chat:wrReplica", LOCAL = "chat:wrLocal";
const A = "w000000000aa", B = "w000000000bb";

const store = openRoomStore(join(root, "rooms"), { isReplica: (id) => id === ROOM });
const birth = (room: string, at: number): RoomOp[] => [
  { op: "open", at, room, kind: "wecom-group", by: DAEMON } as RoomOp,
  { op: "join", at, room, who: W(A), ord: 0, via: "spawn", by: DAEMON } as RoomOp,
];
store.appendDownlink(ROOM, birth(ROOM, 1));
store.append(LOCAL, birth(LOCAL, 1));
const hub = createRoomHub({
  store, log, now: () => 10, wizardOf: () => ({ target: "local:x", name: "x" }), nameOf: (w) => w.id, roomLabel: (r) => r,
  mirror: async () => true, idle: async () => true, live: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  replica: { is: (id) => id === ROOM, seenFloor: () => undefined, reportSeen: () => undefined },
});

const writes: Array<[string, RoomOp[]]> = [
  ["join", [{ op: "join", at: 2, room: ROOM, who: W(B), ord: 1, via: "invite", by: W(A) } as RoomOp]],
  ["leave", [{ op: "leave", at: 2, room: ROOM, who: W(A), by: W(A) } as RoomOp]],
  ["move", [{ op: "move", at: 2, room: ROOM, duty: ROOM + ".1", from: W(A), to: W(B), by: W(A) } as RoomOp]],
  ["watch", [{ op: "watch", at: 2, room: ROOM, who: W(A), on: true } as RoomOp]],
  ["open", birth(ROOM, 2).slice(0, 1)],
];

// ── hub.write: 每种 op 都抛 replica-readonly, 账本 rev / 成员不变; 本地 room 照常写 ──
{
  const rev0 = store.get(ROOM)!.rev;
  for (const [kind, ops] of writes)
    assert.throws(() => hub.write(ROOM, ops), (e) => e instanceof ReplicaReadonly && e.code === "replica-readonly", kind);
  assert.equal(store.get(ROOM)!.rev, rev0, "副本账本一行没多");
  assert.deepEqual([...store.get(ROOM)!.members.keys()].length, 1);
  hub.write(LOCAL, [{ op: "join", at: 2, room: LOCAL, who: W(B), ord: 1, via: "invite", by: W(A) } as RoomOp]);
  assert.equal(store.get(LOCAL)!.members.size, 2);
  ok("hub.write 副本 room: join / leave / move / watch / open 都抛 replica-readonly, 账本不动; 本地 room 照写");
}

// ── 控制面路由: 路由里 hub.write 副本 → 409 replica-readonly (不是 500), 下一个请求照常 ──
{
  const cfg = ConfigSchema.parse({ bot: { botId: "t", secret: "t" }, daemon: { socket: join(root, "d.sock"), stateDir: join(root, "st"), host: "127.0.0.1", port: 0 } });
  const ws: any = { client: { isConnected: true }, status: () => ({}), reconnect: () => undefined, shutdown: async () => undefined };
  const http = startHttp({ cfg, ws, log, sourcePath: "/x" });
  for (const [kind, ops] of writes)
    http.register("POST /t/" + kind, (_q, res) => { hub.write(ROOM, ops); res.end("wrote"); });
  await http.ready;
  for (const [kind] of writes) {
    const r = await daemonRequest("POST", "/t/" + kind, { socketPath: http.socketPath, body: {} });
    assert.equal(r.status, 409, kind + " → 409");
    assert.equal((r.json as { code?: string }).code, "replica-readonly", kind);
  }
  assert.equal((await daemonRequest("GET", "/healthz", { socketPath: http.socketPath })).status, 200, "拒完照常服务");
  await http.close();
  ok("控制面路由写副本: 各 op 都回 409 replica-readonly (不是 500), daemon 照常服务");
}
console.log("replica-write ok");
process.exit(0);
