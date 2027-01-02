// 无感入座 §8.9-2 / -4: 主人本人在中枢绑定 room 点名自己节点上的 seatable 成员 = 落这行之前同步入座 (join role remote via mention + 系统行),
// 这行的 duty 开给它、row.wake 带上它; 别人点名 / 主人不点名 / 非 seatable / 单聊非主人 / 副本 room / 节点已撤销 → 不入座 (调用方照旧落提示行);
// 链路断着也照样入座。
// 运行: npx tsx tests/node-automention.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { mentionSeatVerdict, nodeTargetOf, REMOTE_MENTION_NOTE } from "../src/shared/node-seat.js";
import { DAEMON, whoKey, type Who } from "../src/shared/room.js";
import { createHubSeat, routeHumanMention } from "../src/daemon/node-seat.js";
import { openRoomStore } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { loadWizardStore } from "../src/daemon/wizard.js";

delete process.env.CORPS_DAEMON_SOCK;
delete process.env.CORPS_STATE_DIR;
const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });

// ── 纯核 ──────────────────────────────────────────────────────────────
{
  const yes = () => ({ ok: true as const });
  const base = { named: true, replica: false, seatable: true, author: "alice", owner: "wecom:alice", admission: yes };
  assert.deepEqual(mentionSeatVerdict(base), { ok: true }, "裸 userid 与 wecom:alice 归一比较");
  const why = (o: Partial<typeof base> & { admission?: typeof base.admission }) => { const v = mentionSeatVerdict({ ...base, ...o }); return v.ok ? "ok" : v.why; };
  assert.equal(why({ named: false }), "没点名");
  assert.equal(why({ replica: true }), "副本 room");
  assert.equal(why({ seatable: false }), "节点没把它列为可入座");
  assert.equal(why({ owner: undefined }), "节点未登记 / 已撤销");
  assert.equal(why({ author: "bob" }), "说话人不是节点主人");
  assert.equal(why({ admission: () => ({ ok: false, code: "room-refused", reason: "单聊 room 只能是节点主人自己的单聊" }) }), "单聊 room 只能是节点主人自己的单聊");
  assert.equal(mentionSeatVerdict({ ...base, named: undefined }).ok, true, "named 缺省 (老入站) 按点了名");
  assert.match(REMOTE_MENTION_NOTE("foo"), /节点主人本人在这里点名它即可入座/);
  ok("纯核: mentionSeatVerdict 各条件 · 提示文案");
}

// ── 真 room hub: 入座在落行之前, 这行的 wake / duty 带上它 ─────────────────
const dir = mkdtempSync(join(tmpdir(), "corps-automention-"));
process.env.CORPS_HOME = dir;
try {
  const NODE = "nabcdef0123456789", NODE2 = "n9999999999999999", NODE3 = "n3333333333333333";
  const wizards = loadWizardStore(join(dir, "wizards.json"));
  const lead = wizards.upsert("chat:wrG", { name: "lead", kind: "steward" });
  const mk = (uid: string, name: string, node: string, seatable = true) =>
    wizards.upsert(nodeTargetOf(node, uid), { uid, name, node, kind: "worker", identity: nodeTargetOf(node, uid), bornAt: 1, memory: [], owner: "wecom:alice", ...(seatable ? { seatable: true } : {}) });
  const foo = mk("w00000000f001", "foo", NODE);
  const cold = mk("w00000000f002", "cold", NODE, false);
  const gone = mk("w00000000f003", "gone", NODE2);
  const store = openRoomStore(join(dir, "rooms"));
  let linkUp = true;
  const wizardOf = (u: string) => { const w = wizards.byUid(u); return w ? { target: w.target, name: w.name, ...(w.node ? { remote: { node: w.node, linkUp } } : {}) } : undefined; };
  const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (wizards.byUid(w.id)?.name ?? w.id) : w.id);
  const hub = createRoomHub({
    store, log: log as never, now: () => 1_000_000, wizardOf, nameOf, roomLabel: (r) => r,
    mirror: async () => true, live: async () => false, idle: async () => true, interrupt: async () => {}, paste: async () => "gone", coldStart: async () => "started",
  });
  const replicas = new Set<string>();
  const hs = createHubSeat({
    wizards, roomState: (id) => store.get(id), log, now: () => 1_000_000,
    write: (r, ops) => { hub.write(r, ops); }, systemSay: (r, o) => { hub.systemSay(r, o); }, operatorsOf: () => [],
    isReplica: (r) => replicas.has(r),
    // 登记表 (nodes.json): NODE 属 alice, NODE3 属 carol; NODE2 已撤销
    nodeOf: (n) => (n === NODE ? { label: "devnode", owner: "wecom:alice" } : n === NODE3 ? { label: "carolbox", owner: "wecom:carol" } : undefined),
  });
  const H = (id: string): Who => ({ kind: "human", id });
  const W = (id: string): Who => ({ kind: "wizard", id });
  const open = (room: string, kind: "wecom-group" | "wecom-dm") => {
    store.ensure(room, { at: 1, kind, by: DAEMON });
    hub.write(room, [{ op: "join", at: 1, room, who: W(lead.uid!), ord: 1, via: "founder", by: DAEMON }]);
  };
  const seated = (room: string, uid: string) => !!store.get(room)?.members.has(whoKey(W(uid)));
  /** index.ts humanLine 的同一条路: routeHumanMention (先试入座, 再 mentionRoute), 再 append (to = routed)。 */
  const route = (room: string, author: string, rec: { uid?: string; target: string; node?: string; name: string }, o: {
    named?: boolean; mentionSeat?: Parameters<typeof routeHumanMention>[0]["mentionSeat"]; ensureRoom?: (room: string) => void;
  } = {}) => routeHumanMention({
    rec, principal: rec.target, room, author: H(author), named: o.named,
    seated, mentionSeat: "mentionSeat" in o ? o.mentionSeat : hs.mentionSeat, ensureRoom: o.ensureRoom ?? (() => {}), log,
  });
  const say = (room: string, author: string, rec: { uid?: string; target: string; node?: string; name: string }, named = true) => {
    const before = seated(room, rec.uid!);
    const r = route(room, author, rec, { named });
    const auto = !before && seated(room, rec.uid!);
    const v = hub.append(room, { author: H(author), kind: "say", text: `.${rec.name} 干活`, origin: "inbound", ...(r.routed ? { to: [W(r.routed.uid!)] } : {}) });
    assert.ok(v.ok, JSON.stringify(v));
    if (r.remote) hub.systemSay(room, { text: REMOTE_MENTION_NOTE(r.remote.name) });
    return { auto, v: v as Extract<typeof v, { ok: true }>, r };
  };
  const sysTexts = (room: string) => store.get(room)!.msgs.filter((m) => m.author.kind === "daemon" || JSON.stringify(m.author) === JSON.stringify(DAEMON)).map((m) => m.text);

  // 1. 主人第一次在群里开口就点名 → 入座 + 系统行 + duty 开给它 + wake 含它
  open("chat:wrG", "wecom-group");
  const a = say("chat:wrG", "alice", foo);
  assert.equal(a.auto, true);
  assert.ok(seated("chat:wrG", foo.uid!), "已入座");
  const j = store.get("chat:wrG")!.members.get(whoKey(W(foo.uid!)))!;
  assert.equal(j.role, "remote", "join 带 role remote");
  const joinOp = store.opsAfter("chat:wrG", 0).find((o) => o.op === "join" && o.who.id === foo.uid) as { via?: string; by?: Who } | undefined;
  assert.deepEqual([joinOp.via, joinOp.by], ["mention", H("alice")], "via mention, by 主人");
  assert.ok(a.v.row.wake.includes(foo.uid!), "row.wake 含它: " + JSON.stringify(a.v.row.wake));
  assert.ok([...store.get("chat:wrG")!.duties.values()].some((d) => d.slot.includes(foo.uid!) && d.msg === a.v.row.id), "duty 开给它");
  assert.ok(sysTexts("chat:wrG").some((t) => /\.foo 远端入座 @devnode \(主人 wecom:alice 点名\)/.test(t)), "系统行: " + JSON.stringify(sysTexts("chat:wrG")));
  assert.equal(sysTexts("chat:wrG").some((t) => t.includes("不能在这里点名")), false, "入座了就不落提示行");
  const sysIdx = store.get("chat:wrG")!.msgs.findIndex((m) => /远端入座/.test(m.text));
  assert.ok(sysIdx >= 0 && sysIdx < store.get("chat:wrG")!.msgs.findIndex((m) => m.id === a.v.row.id), "系统行先于这句人话");
  // 再点一次: 已入座, 不再写 join / 系统行
  const opsN = store.get("chat:wrG")!.rev;
  const a2 = say("chat:wrG", "alice", foo);
  assert.equal(a2.auto, false);
  assert.ok(a2.v.row.wake.includes(foo.uid!));
  assert.equal(sysTexts("chat:wrG").filter((t) => /远端入座/.test(t)).length, 1);
  assert.ok(store.get("chat:wrG")!.rev > opsN);
  ok("主人点名: 落行前同步入座 · 系统行 · duty 开给它 · row.wake 含它 · 再点名幂等");

  // 2. 别人点名 → 只落提示行
  open("chat:wrB", "wecom-group");
  hub.append("chat:wrB", { author: H("alice"), kind: "say", text: "我也在这", origin: "inbound" });
  const b = say("chat:wrB", "bob", foo);
  assert.equal(b.auto, false);
  assert.ok(!seated("chat:wrB", foo.uid!) && !b.v.row.wake.includes(foo.uid!));
  assert.ok(sysTexts("chat:wrB").some((t) => t.includes("节点主人本人在这里点名它即可入座")), "别人点名: 落提示行");
  // 3. 主人只说话不点名 (named false) → 不入座
  const c = say("chat:wrB", "alice", foo, false);
  assert.equal(c.auto, false);
  assert.ok(!seated("chat:wrB", foo.uid!));
  // 4. 非 seatable → 不入座
  const d = say("chat:wrB", "alice", cold);
  assert.equal(d.auto, false);
  assert.ok(!seated("chat:wrB", cold.uid!));
  // 5. 节点已撤销 (登记表不认) → 不入座
  assert.equal(say("chat:wrB", "alice", gone).auto, false);
  ok("别人点名 → 提示行 · 主人不点名 / 非 seatable / 节点已撤销 → 不入座");

  // 6. 单聊: 非主人的单聊不入座; 主人自己的单聊入座
  open("user:bob", "wecom-dm");
  assert.equal(say("user:bob", "alice", foo).auto, false, "别人的单聊 (主人在里面说话) 不入座");
  assert.equal(say("user:bob", "bob", foo).auto, false, "单聊主人不是节点主人 → 不入座");
  open("user:alice", "wecom-dm");
  assert.equal(say("user:alice", "alice", foo).auto, true, "主人自己的单聊 → 入座");
  // 7. 副本 room → 不入座
  open("chat:wrR", "wecom-group");
  replicas.add("chat:wrR");
  assert.equal(hs.mentionSeat({ room: "chat:wrR", uid: foo.uid!, author: H("alice"), named: true }), false, "副本 room 一律不自动入座 (一跳)");
  assert.ok(!seated("chat:wrR", foo.uid!));
  ok("单聊只许主人自己的 · 副本 room 不入座");

  // 作者不是人 (成员 / 系统) 的行, id 凑巧和主人一样也不入座 —— 自动入座只认主人本人开口
  open("chat:wrW", "wecom-group");
  for (const id of ["alice", "wecom:alice"]) {
    assert.equal(hs.mentionSeat({ room: "chat:wrW", uid: foo.uid!, author: W(id), named: true }), false, `wizard 作者 id=${id} 不入座`);
  }
  assert.ok(!seated("chat:wrW", foo.uid!));
  ok("作者是成员 (id 与主人相同) → 不入座");

  // 8. 链路断着: 照样入座, duty 照开 (唤醒等链路恢复)
  linkUp = false;
  open("chat:wrD", "wecom-group");
  const e = say("chat:wrD", "alice", foo);
  assert.equal(e.auto, true);
  assert.ok(seated("chat:wrD", foo.uid!) && e.v.row.wake.includes(foo.uid!));
  assert.ok([...store.get("chat:wrD")!.duties.values()].some((x) => x.slot.includes(foo.uid!)));
  ok("断链时点名: 照样入座 + 开账");

  // 写失败不抛 (调用方在落人话之前同步调它, 抛了人话就丢): join 写不成 = 没入座; 系统行写不成 = 座位照在
  const bad = (joinFails: boolean) => createHubSeat({
    wizards, roomState: (id) => store.get(id), log, now: () => 1_000_000, operatorsOf: () => [],
    write: (r, ops) => { if (joinFails) throw new Error("ENOSPC"); hub.write(r, ops); }, systemSay: () => { throw new Error("EIO"); },
    nodeOf: (n) => (n === NODE ? { label: "devnode", owner: "wecom:alice" } : undefined),
  });
  open("chat:wrF", "wecom-group");
  assert.equal(bad(true).mentionSeat({ room: "chat:wrF", uid: foo.uid!, author: H("alice"), named: true }), false, "join 写不成: 回 false, 不抛");
  assert.ok(!seated("chat:wrF", foo.uid!));
  assert.equal(bad(false).mentionSeat({ room: "chat:wrF", uid: foo.uid!, author: H("alice"), named: true }), true, "系统行写不成: 座位已在, 回 true");
  assert.ok(seated("chat:wrF", foo.uid!));
  ok("写失败不抛: join 失败当没入座 · 系统行失败座位照在");

  // 主人以登记表 (nodes.json) 为准, 不看远端记录上缓存 / 节点自报的 owner: 两边写得不一样时按登记表判
  const stale = wizards.upsert(mk("w00000000f004", "stale", NODE).target, { owner: "wecom:mallory" }); // 记录说 mallory, 登记表说 alice
  const claimed = mk("w00000000f005", "claimed", NODE3); // 记录说 alice, 登记表说 carol
  open("chat:wrO", "wecom-group");
  hub.append("chat:wrO", { author: H("mallory"), kind: "say", text: "我也在", origin: "inbound" });
  assert.equal(say("chat:wrO", "mallory", stale).auto, false, "记录上的 owner (mallory) 点名不算数");
  assert.equal(say("chat:wrO", "alice", claimed).auto, false, "记录上的 owner (alice) 点名别人登记的节点不算数");
  assert.ok(!seated("chat:wrO", stale.uid!) && !seated("chat:wrO", claimed.uid!));
  assert.equal(say("chat:wrO", "alice", stale).auto, true, "登记表里的主人 alice 点名 → 入座 (哪怕记录写着 mallory)");
  assert.ok(sysTexts("chat:wrO").some((t) => /\.stale 远端入座 @devnode \(主人 wecom:alice 点名\)/.test(t)), "系统行写登记表的主人");
  ok("主人以 nodes.json 为准: 记录 / 自报的 owner 与登记表不同时按登记表判");

  // humanLine 的接线 (routeHumanMention): 先 ensureRoom 再入座 · named 原样传 · mentionSeat 抛错按没入座 (不抛, 人话照落) · 本地 / 已入座不试
  const calls: string[] = [];
  const spySeat = (x: { room: string; uid: string; author: Who; named?: boolean }): boolean => { calls.push(`seat:${x.room}:${x.named}`); return hs.mentionSeat(x); };
  const n1 = route("chat:wrN", "alice", foo, { mentionSeat: spySeat, ensureRoom: (r) => { calls.push(`ensure:${r}`); open(r, "wecom-group"); } });
  assert.deepEqual(calls, ["ensure:chat:wrN", "seat:chat:wrN:undefined"], "第一次点名时 room 还没开: 先 ensureRoom 再入座; named 缺省不带");
  assert.ok(seated("chat:wrN", foo.uid!) && n1.routed === foo && n1.remote === undefined && n1.principal === "chat:wrN", "刚入座 = 按已入座路由到它, 落点退回 base");
  calls.length = 0;
  assert.equal(route("chat:wrN", "alice", foo, { mentionSeat: spySeat }).routed, foo, "已入座: 照常路由");
  assert.deepEqual(calls, [], "已入座不再试入座");
  assert.equal(route("chat:wrN", "alice", lead, { mentionSeat: spySeat }).routed, lead, "本地成员照旧");
  assert.deepEqual(calls, [], "本地成员不试入座");
  open("chat:wrX", "wecom-group");
  const n0 = route("chat:wrX", "alice", foo, { named: false, mentionSeat: spySeat });
  assert.deepEqual([calls, n0.routed, n0.remote], [["seat:chat:wrX:false"], undefined, foo], "named false 原样传给 mentionSeat → 不入座, 按远端未入座路由");
  const boom = route("chat:wrX", "alice", foo, { mentionSeat: () => { throw new Error("EIO"); } });
  assert.deepEqual([boom.routed, boom.remote, boom.principal], [undefined, foo, "chat:wrX"], "mentionSeat 抛错: 不抛出, 按没入座 (调用方照旧落提示行)");
  const none = route("chat:wrX", "alice", foo, { mentionSeat: undefined });
  assert.deepEqual([none.routed, none.remote], [undefined, foo], "hubSeat 还没装上: 按没入座");
  assert.ok(!seated("chat:wrX", foo.uid!));
  ok("humanLine 接线: 先 ensureRoom 再入座 · named 原样传 · 抛错按没入座 · 本地 / 已入座不试");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-automention: all passed");
