// 阶段 2 步骤 5 (上行 + 幂等, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `write` / `write.res`、A.3、A.6):
// 纯规则 (草稿净化 / 幂等判定 / 整理 / 回包翻译 / 点名落点) · 中枢 write (作者重写、入座校验、同键重放不出第二行、idem-conflict、
// 重启后仍认得、7 天整理) · 节点上行队列 (先落后发、中途断链按同键重发、重启后重发、seen 覆盖层跨重启) · 副本拒写原话。
// 运行: npx tsx tests/node-uplink.test.ts
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import {
  IDEM_TTL_MS, REPLICA_WRITE_REFUSAL, draftOfWrite, judgeIdem, parseWrite, pruneIdem, replyOfAnswer, type IdemEntry,
} from "../src/shared/node-write.js";
import { mentionRoute } from "../src/shared/node-seat.js";
import { DAEMON, whoKey, type Who } from "../src/shared/room.js";
import { openRoomStore, ReplicaReadonly } from "../src/daemon/rooms.js";
import { createRoomHub } from "../src/daemon/room-hub.js";
import { createHubFeed } from "../src/daemon/node-feed.js";
import { createHubWrite, idemFileOf } from "../src/daemon/node-write.js";
import { createUplink, openOutbox } from "../src/daemon/node-outbox.js";
import { createNodeDownlink, openReplicaTable } from "../src/daemon/node-replica.js";
import { uid } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const W = (id: string): Who => ({ kind: "wizard", id });
const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

// ── 纯规则 ────────────────────────────────────────────────────────────
{
  // 作者一律按 as 重写, 特权字段丢掉。
  const d = draftOfWrite("say", "wR", { text: "hi", author: { kind: "human", id: "boss" }, origin: "inbound", sys: "x", silent: true, via: "web", ext: "m1", interrupt: true, to: [{ kind: "wizard", id: "wA", extra: 1 }] });
  assert.ok(d.ok);
  assert.deepEqual(d.draft, { author: W("wR"), kind: "say", text: "hi", origin: "tool", to: [W("wA")], interrupt: true });
  const r = draftOfWrite("reply", "wR", { text: "ok", re: ["abc.1"], status: "done", statusGiven: false, forward: ["x"], unverified: ["deadbeef"] });
  assert.ok(r.ok);
  assert.deepEqual(r.draft, { author: W("wR"), kind: "reply", text: "ok", origin: "tool", re: ["abc.1"], status: "done", statusGiven: true, unverified: ["deadbeef"] });
  assert.ok(!draftOfWrite("reply", "wR", { text: "x", re: ["a.1"], status: "error" }).ok, "error 只有 daemon 能写");
  assert.ok(!draftOfWrite("reply", "wR", { text: "x" }).ok, "reply 要 re");
  assert.ok(!draftOfWrite("say", "wR", { text: " " }).ok, "say 要 text");
  assert.ok(!draftOfWrite("say", "wR", { text: "x", to: [{ kind: "daemon", id: "corps" }] }).ok, "to 不收 daemon");
  ok("草稿净化: 作者按 as 重写, author / origin / sys / silent / via / ext / forward 丢掉; status error 拒");
  // parseWrite
  const f = { type: "write", idem: "k1abcdefg", room: "chat:r", as: "wR", kind: "say", draft: { text: "hi" } };
  const p = parseWrite(f);
  assert.ok(p.ok);
  const forged = parseWrite({ ...f, draft: { text: "hi", sys: "forged" } });
  assert.ok(p.ok && forged.ok && forged.req.sha === p.req.sha, "特权字段不进指纹 (净化后的内容才比)");
  for (const bad of [{ idem: "short" }, { idem: "has space!!" }, { kind: "ask" }, { room: "" }, { draft: "x" }]) assert.ok(!parseWrite({ ...f, ...bad }).ok, JSON.stringify(bad));
  ok("parseWrite: idem 形状 / 只开 say·reply / room·as·draft 必填; 指纹按净化后的内容");
  // 幂等判定 + 整理
  const e = (idem: string, at: number, sha = "s"): IdemEntry => ({ nodeId: "n", idem, sha, verdict: { ok: true, room: "r", id: "x.1", msgSeq: 1 }, at });
  assert.deepEqual(judgeIdem(undefined, "s"), { kind: "fresh" });
  assert.equal(judgeIdem(e("a", 1), "s").kind, "replay");
  assert.equal(judgeIdem(e("a", 1), "t").kind, "conflict");
  const now = 10 * IDEM_TTL_MS;
  assert.deepEqual(pruneIdem([e("old", now - IDEM_TTL_MS - 1), e("a", now - 5, "1"), e("a", now - 1, "2"), e("b", now)], now).map((x) => [x.idem, x.sha]), [["a", "2"], ["b", "s"]]);
  ok("幂等: fresh / replay / conflict; 整理丢 7 天前的、同键留最后一条");
  // 回包翻译
  assert.deepEqual(replyOfAnswer({ type: "write.res", idem: "k", ok: true, room: "r", id: "r.3", msgSeq: 3, woke: ["wA"] }), { status: 200, body: { ok: true, room: "r", id: "r.3", woke: ["wA"], seq: 3, via: "hub" } });
  assert.deepEqual(replyOfAnswer({ type: "write.res", ok: false, status: 403, reason: "不是处理人" }), { status: 403, body: { ok: false, reason: "不是处理人" } });
  assert.equal(replyOfAnswer({ type: "error", code: "idem-conflict", reason: "x" }).status, 409);
  assert.equal(replyOfAnswer({ type: "error", code: "bad-request", reason: "x" }).status, 400);
  ok("write.res → 与本地 /room/say|reply 同形的回包 (seq = msgSeq); error 帧按码给状态");
  // 点名落点
  const rem = { node: "n1", name: "foo" };
  assert.deepEqual(mentionRoute(rem, "node:n1/w", "grp", true), { principal: "grp", routed: rem, remote: undefined });
  assert.deepEqual(mentionRoute(rem, "node:n1/w", "grp", false), { principal: "grp", routed: undefined, remote: rem });
  assert.deepEqual(mentionRoute({ name: "loc" }, "user:x", "grp"), { principal: "user:x", routed: { name: "loc" }, remote: undefined });
  ok("人点名远端成员: 已入座 = 照常 routed (落点仍是本群, 不当 founder / 冷启动); 未入座 = 不算数 + 提示");
  // 副本拒写原话
  const err = new ReplicaReadonly("chat:x");
  assert.equal(err.code, "replica-readonly");
  assert.equal(err.message, REPLICA_WRITE_REFUSAL("chat:x"));
  assert.match(err.message, /暂只支持 chat_reply \/ chat_say/);
  ok("副本拒写: code replica-readonly + 「暂只支持 chat_reply / chat_say」(http 层据 code 回 409)");
}

// ── 中枢 write + 节点上行队列 端到端 (同进程, 假链路直通) ────────────
{
  const NODE = "n0123456789abcdef";
  const A = uid(1), R = uid(2), L = uid(3);
  const ROOM = "chat:wrUP";
  let clock = 1_000_000;
  const hubDir = tmp("hub-state-");
  let feed: ReturnType<typeof createHubFeed> | undefined;
  const hubStore = openRoomStore(join(hubDir, "rooms"), { onAppend: (id) => feed?.notify(id) });
  const hubWiz: Record<string, { target: string; name: string; node?: string }> = {
    [A]: { target: "hub:a", name: "lead" }, [R]: { target: `node:${NODE}/${R}`, name: "foo", node: NODE }, [L]: { target: "hub:l", name: "loc" },
  };
  const hub = createRoomHub({
    store: hubStore, log, now: () => clock, wizardOf: (u) => hubWiz[u] && { ...hubWiz[u]!, ...(hubWiz[u]!.node ? { remote: { node: hubWiz[u]!.node!, linkUp: true } } : {}) },
    nameOf: (w) => (w.kind === "wizard" ? "." + (hubWiz[w.id]?.name ?? w.id) : w.id), roomLabel: (r) => r,
    mirror: async () => true, idle: async () => true, interrupt: async () => undefined, paste: async () => "ok",
  });
  feed = createHubFeed({
    ids: hubStore.ids, opsAfter: hubStore.opsAfter, roomState: (r) => hubStore.get(r), nameOf: (u) => hubWiz[u]?.name,
    remotes: () => Object.entries(hubWiz).map(([u, w]) => ({ uid: u, ...(w.node ? { node: w.node } : {}) })), write: (room, ops) => { hub.write(room, ops); }, log, now: () => clock,
  });
  const mkWrite = () => createHubWrite({ stateDir: hubDir, nodeOf: (u) => hubWiz[u]?.node, roomState: (r) => hubStore.get(r), append: (room, d) => hub.append(room, d), log, now: () => clock });
  let hubWrite = mkWrite();
  hubStore.ensure(ROOM, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(ROOM, [
    { op: "join", at: 2, room: ROOM, who: W(A), ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 3, room: ROOM, who: W(R), ord: 2, via: "invite", by: DAEMON, role: "remote" },
  ]);
  clock += 1000;
  const ask = hub.append(ROOM, { author: W(A), kind: "ask", origin: "tool", to: [W(R)], text: "远端去做一件事" });
  assert.ok(ask.ok);
  const askId = ask.row.id;
  const msgRows = () => hubStore.get(ROOM)!.msgs.filter((m) => m.author.kind === "wizard" && m.author.id === R);

  // 中枢校验
  const wf = (idem: string, draft: Record<string, unknown>, kind = "reply", as = R) => ({ type: "write", idem, room: ROOM, as, kind, draft });
  assert.equal(hubWrite.write("nffffffffffffffff", wf("idemaaaa1", { text: "x", re: [askId] })).code, "not-seated", "别的节点");
  assert.equal(hubWrite.write(NODE, wf("idemaaaa2", { text: "x", re: [askId] }, "reply", A)).code, "not-seated", "as 是中枢本地成员");
  assert.equal(hubWrite.write(NODE, { ...wf("idemaaaa3", { text: "x", re: [askId] }), room: "chat:nope" }).code, "room-unknown");
  assert.equal(hubWrite.write(NODE, wf("bad", { text: "x", re: [askId] })).code, "bad-request");
  // 一跳: 本部署作为节点拿到的副本 room = room-refused, 不走到 hub.append。
  {
    let appended = 0;
    const w2 = createHubWrite({ stateDir: tmp("hub-rep-"), nodeOf: (u) => hubWiz[u]?.node, roomState: (r) => hubStore.get(r), isReplica: (r) => r === ROOM,
      append: (room, d) => { appended++; return hub.append(room, d); }, log, now: () => clock });
    const r = w2.write(NODE, wf("idemrep01", { text: "x", re: [askId] }));
    assert.deepEqual([r.code, appended], ["room-refused", 0]);
    assert.match(String(r.reason), /只读副本/);
  }
  assert.equal(msgRows().length, 0);
  ok("中枢 write: 别的节点 / 非远端成员 / 没有的 room / 坏 idem / 副本 room 一律拒, 不落行");

  // 节点: 假链路 —— 照真链路盖 seq; answerLost = 中枢处理了但回答丢了 (投递途中断链)。
  const nodeDir = tmp("node-state-");
  let linkUp = true;
  let answerLost = 0;
  const sent: Array<Record<string, unknown>> = [];
  const link = {
    status: () => ({ state: linkUp ? "up" : "backoff", hubId: "hub1" }),
    request: async (f: Record<string, unknown>) => {
      sent.push(f);
      if (!linkUp) return { ok: false as const, reason: "down" };
      const g = { v: 1, ...f, seq: 999 };
      const ans = f.type === "write" ? hubWrite.write(NODE, g) : f.type === "seen" ? feed!.seen(NODE, g) : f.type === "pull" ? await feed!.pull(NODE, { ...g, waitMs: 0 }) : { type: "error", code: "unknown-type" };
      if (answerLost > 0) { answerLost--; return { ok: false as const, reason: "中枢 15s 内没回答" }; }
      return { ok: true as const, frame: ans };
    },
  };
  const outbox = openOutbox(nodeDir, log);
  const up = createUplink({ link, outbox, log, now: () => clock });

  // reply: 作者按 as 重写 (草稿里伪造的 author / sys 丢掉), 关账。
  const s1 = up.submit({ type: "write", room: ROOM, as: R, kind: "reply", draft: { text: "做完了", re: [askId], status: "done", author: { kind: "human", id: "boss" }, sys: "forged" } });
  assert.equal(outbox.all().length, 1, "先落盘");
  assert.equal(JSON.parse(readFileSync(outbox.file, "utf8").trim()).idem, s1.idem);
  const a1 = await s1.answer;
  assert.equal(a1.type, "write.res"); assert.equal(a1.ok, true);
  assert.equal(outbox.all().length, 0, "回答了才删");
  assert.equal(readFileSync(outbox.file, "utf8"), "");
  const row = msgRows()[0]!;
  assert.deepEqual(row.author, W(R)); assert.equal(row.sys, undefined); assert.equal(row.origin, "tool");
  assert.equal(a1.id, row.id); assert.equal(a1.msgSeq, row.seq);
  assert.ok(hubStore.get(ROOM)!.duties.get(`${askId}@${whoKey(W(R))}`)?.closed, "中枢账本关账");
  ok("上行 reply: 先落 node-outbox.jsonl 再发 → 中枢按 as 重写作者、丢特权字段 → 关账 → write.res {id, msgSeq} → 出队");

  // 同键重放 (直接再打一帧): 原 verdict, 不出第二行。不同内容 = idem-conflict。
  const replay = hubWrite.write(NODE, { ...wf(s1.idem, { text: "做完了", re: [askId], status: "done" }), seq: 5 });
  assert.equal(replay.replay, true); assert.equal(replay.id, row.id);
  assert.equal(msgRows().length, 1);
  assert.equal(hubWrite.write(NODE, wf(s1.idem, { text: "改了内容", re: [askId], status: "done" })).code, "idem-conflict");
  assert.equal(msgRows().length, 1);
  ok("同键同内容 = 原 verdict (replay), 不出第二行; 同键不同内容 = idem-conflict");

  // 投递途中断链: 中枢处理了, 回答丢了 → 留在队头; 下一轮按同一 idem 重发 → replay, 中枢仍只有一行。
  answerLost = 1;
  const s2 = up.submit({ type: "write", room: ROOM, as: R, kind: "say", draft: { text: "第二句" } });
  await tick(); await tick();
  assert.equal(outbox.all().length, 1, "没拿到回答, 留着");
  assert.equal(msgRows().length, 2, "中枢已落一行");
  up.kick();
  const a2 = await s2.answer;
  assert.equal(a2.replay, true);
  assert.equal(sent.filter((f) => f.idem === s2.idem).length, 2, "重发的是同一个 idem");
  assert.equal(msgRows().length, 2, "中枢仍只有一行");
  assert.equal(outbox.all().length, 0);
  ok("投递途中断链 (回答丢失): 留在队头, 重发同一 idem → replay, 中枢只有一行");

  // 中枢重启: 幂等表从 node-idem.jsonl 读回, 照样认得。
  hubWrite = mkWrite();
  assert.equal(hubWrite.write(NODE, wf(s2.idem, { text: "第二句" }, "say")).replay, true);
  assert.equal(msgRows().length, 2);
  ok("中枢重启后 node-idem.jsonl 读回, 同键仍 replay");

  // 链路不通: 排队; 节点重启 (新 outbox / uplink 读同一文件) 后按序重发, 各一行, 顺序不乱。
  linkUp = false;
  const q1 = up.submit({ type: "write", room: ROOM, as: R, kind: "say", draft: { text: "排队 1" } });
  const q2 = up.submit({ type: "write", room: ROOM, as: R, kind: "say", draft: { text: "排队 2" } });
  await tick();
  assert.equal(outbox.all().length, 2);
  const outbox2 = openOutbox(nodeDir, log);
  assert.deepEqual(outbox2.all().map((e) => e.idem), [q1.idem, q2.idem], "重启后队列原样读回");
  const up2 = createUplink({ link, outbox: outbox2, log, now: () => clock });
  linkUp = true;
  up2.kick();
  for (let i = 0; i < 20 && outbox2.all().length; i++) await tick();
  assert.equal(outbox2.all().length, 0);
  assert.deepEqual(msgRows().slice(-2).map((m) => m.text), ["排队 1", "排队 2"], "按序补写");
  up2.kick(); // 再踢一次: 队空, 不重发
  assert.equal(msgRows().length, 4);
  ok("链路不通 = 排队; 节点重启后从 node-outbox.jsonl 按序重发同一 idem, 不重不乱");

  // 中枢拒 (judge): verdict 也进表 —— 重发拿到同一拒绝, 不会第二次判成别的。
  const bad = up.submit({ type: "write", room: ROOM, as: R, kind: "reply", draft: { text: "再交一次", re: ["zzzzzzzz.99"], status: "done" } });
  const ab = await bad.answer;
  assert.equal(ab.ok, false);
  assert.equal(hubWrite.write(NODE, wf(bad.idem, { text: "再交一次", re: ["zzzzzzzz.99"], status: "done" })).ok, false);
  ok("judge 拒绝原样回 (write.res ok:false + status), 同键重放回同一拒绝");

  // 7 天整理: 过期行在下次启动时丢掉。
  appendFileSync(idemFileOf(hubDir), JSON.stringify({ nodeId: NODE, idem: "ancient00", sha: "s", verdict: { ok: true, room: ROOM, id: "x.1", msgSeq: 1 }, at: clock - IDEM_TTL_MS - 1 }) + "\n");
  const lines = () => readFileSync(idemFileOf(hubDir), "utf8").trim().split("\n");
  const n0 = lines().length;
  hubWrite = mkWrite();
  assert.equal(lines().length, n0 - 1, "启动时整理掉 7 天前的");
  assert.ok(!lines().some((l) => l.includes("ancient00")));
  ok("node-idem.jsonl: 启动读入, 超过 7 天的整理掉");

  // seen 走同一个队列, 覆盖层跨重启: 节点 pump 报了 seen 但中枢没回 (链路断), 重启后覆盖层从队列重建、照样挡重投、恢复后重发。
  const table = openReplicaTable(nodeDir, log);
  const nodeStore = openRoomStore(join(nodeDir, "rooms"), { isReplica: table.is });
  const mkDown = (u: ReturnType<typeof createUplink>) => createNodeDownlink({
    link, table, get: (r) => nodeStore.get(r), appendDownlink: (r, ops) => { nodeStore.appendDownlink(r, ops); }, resetReplica: (r) => nodeStore.resetReplica(r),
    seatedRooms: () => [ROOM], kick: () => undefined, uplink: u, log, now: () => clock,
  });
  const down = mkDown(up2);
  const pullOnce = async () => { const r = await link.request({ type: "pull", cursors: down.cursors("hub1") }); return r.ok ? down.applyRows("hub1", r.frame) : 0; };
  await pullOnce();
  assert.equal(nodeStore.get(ROOM)!.rev, hubStore.get(ROOM)!.rev, "远端成员写的行经 rows 下行进副本");
  assert.equal(table.nameOf(A), "lead", "rows.names: 中枢成员名字进副本表");
  assert.equal(table.uidOf("LEAD"), A);
  const seqNow = hubStore.get(ROOM)!.seq;
  linkUp = false;
  down.reportSeen(R, ROOM, seqNow);
  await tick();
  assert.equal(down.seenFloor(R, ROOM)?.seq, seqNow);
  const outbox3 = openOutbox(nodeDir, log);
  assert.equal(outbox3.all().filter((e) => e.frame.type === "seen").length, 1, "seen 也落盘");
  const up3 = createUplink({ link, outbox: outbox3, log, now: () => clock });
  const down3 = mkDown(up3);
  assert.deepEqual(down3.seenFloor(R, ROOM), { seq: seqNow, at: Number.MAX_SAFE_INTEGER }, "重启后覆盖层从队列重建 (没回 ack = 挡一切补投)");
  linkUp = true;
  up3.kick();
  for (let i = 0; i < 20 && outbox3.all().length; i++) await tick();
  assert.equal(hubStore.get(ROOM)!.members.get(whoKey(W(R)))!.seen, seqNow, "恢复后重发, 中枢写 seen");
  await (async () => { const r = await link.request({ type: "pull", cursors: down3.cursors("hub1") }); if (r.ok) down3.applyRows("hub1", r.frame); })();
  assert.equal(down3.seenFloor(R, ROOM), undefined, "中枢 seen 下行后撤覆盖层");
  ok("seen 走同一队列: 落盘、重启后覆盖层重建并重发, 中枢写 seen 下行后撤");

  // 中枢 rows 的 names 只含该 room 成员。
  const rr = await feed.pull(NODE, { cursors: {}, waitMs: 0 });
  const names = (rr.rooms as Array<{ room: string; names: Record<string, string> }>).find((x) => x.room === ROOM)!.names;
  assert.deepEqual(names, { [A]: "lead", [R]: "foo" }, "不含不在这个 room 的 .loc");
  ok("rows 每个 room 附 names {uid: name}, 只含该 room 成员");
}

console.log("node-uplink ok");
