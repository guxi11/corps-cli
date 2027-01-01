// 阶段 2 步骤 7 (审批中转, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `card.*` / A.8):
//   1. 纯规则: 转发卡 id 往返 / hasOwnBot / 卡净化 / 中性卡 (纯展示点击不盖) / 点击往返成 CardAction
//   2. 端到端 (同进程; 节点真审批引擎 makeApproveHandler + 真点击处理器, 中枢 createHubCards, 链路 = 内存直连, IM = 假 CardPort):
//      a. 远端成员触发审批 → 卡发到节点主人的单聊 (按登记的主人, 不按 card.send 自报的)
//      b. 别人点 → 被拒 (卡不改、hook 不放), 中枢运营者也不行
//      c. 主人点 → 节点 hook 放行, 中枢在窗口内把卡改成节点渲染的最终卡
//      d. 断链时主人点 → 窗口到点改成中性卡, 节点 hook 继续等; 链路恢复后点击送到, hook 才放行
//      e. 纯展示点击 (菜单项) 节点不改卡时回不带 card 的收口, 中枢不等满窗口、不盖中性卡
//      f/g. 链路通着但中转发不出卡 (中枢到主人单聊不通 / 老中枢 unknown-type) → hook pass, 不 allow; 失败粘性到重试间隔
//      h. 最终卡的 inert 按钮 / 中性卡按钮不被盖成中性卡
//   3. 中性卡与最终卡不并发抢改 (最终卡一定在上); cardPortWithRelay 按 room 分流
// 运行: npx tsx tests/node-card.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { daemonRequest } from "../src/shared/daemon-client.js";
import { actionOfClick, cardOfWire, clickWireOf, hasOwnBot, hubCardOf, neutralCard, parseRelayCardId, relayCardId, relayClickOf } from "../src/shared/node-card.js";
import { frameTimeoutMs } from "../src/shared/node-replica.js";
import type { Card, CardAction, OutMsg, SendResult } from "../src/shared/transport.js";
import type { CardPort } from "../src/daemon/card-port.js";
import { makeApprovalActionHandler, makeApproveHandler } from "../src/daemon/approval.js";
import { cardPortWithRelay, createHubCards, createNodeCards } from "../src/daemon/node-card.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { EMPTY_NODES, nodeIdOf, registerNode, serializeNodes } from "../src/shared/node-registry.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, f: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error(`等不到: ${what}`); await sleep(10); }
};
const NID = "n0123456789abcdef";

// ── 1. 纯规则 ────────────────────────────────────────────────────────────────
{
  const id = relayCardId(NID, "8d1f-uuid");
  assert.deepEqual(parseRelayCardId(id), { nodeId: NID, card: "8d1f-uuid" });
  assert.equal(parseRelayCardId("8d1f0000-0000-0000-0000-000000000000"), undefined, "本机的卡 (uuid) 不是转发卡");
  assert.equal(parseRelayCardId("nr-nXYZ-a"), undefined, "nodeId 不合形不认");
  ok("转发卡 id: nr-<nodeId>-<原 id> 往返, 本机卡认不成转发卡");

  const base = ConfigSchema.parse({});
  assert.equal(hasOwnBot(base), false);
  assert.equal(hasOwnBot(ConfigSchema.parse({ bot: { botId: "b", secret: "s" } })), true);
  assert.equal(hasOwnBot({ ...base, weixin: { ...base.weixin, enabled: true } }), true);
  ok("hasOwnBot: 什么都没配 = 没有 (卡经中枢转); 配了企微 / 微信 = 有");

  const card: Card = {
    id: "r1", from: { label: "👮 .foo", tone: "alert" }, title: "Bash", quote: { text: "rm -rf x" },
    buttons: [{ key: "r1|allow", label: "✅ 允许" }, { key: "r1|deny", label: "❌ 拒绝", tone: "danger" }, { key: "noop:r1", label: "终态", inert: true }],
    menu: { items: [{ key: "fullcmd:r1", label: "📄 展开完整命令" }] },
  };
  assert.deepEqual(cardOfWire(JSON.parse(JSON.stringify({ ...card, evil: 1 }))), card, "已知字段原样, 未知字段丢");
  for (const bad of [null, [], { title: "x" }, { id: "has space", title: "x" }, { id: "a", title: "x", buttons: [{ key: "k" }] }]) assert.equal(cardOfWire(bad), undefined, JSON.stringify(bad));
  const hc = hubCardOf(card, NID, "mac");
  assert.equal(hc.id, `nr-${NID}-r1`);
  assert.equal(hc.from?.label, "👮 .foo @mac", "身份位补节点名");
  ok("卡净化: 只收已知字段, 缺 id / title / 按钮缺 label 拒; 中枢发出的卡换 id、补节点名");

  const n = neutralCard(hc, hc.id, "r1|allow", false)!;
  assert.equal(n.title, "⏳ 已提交 · ✅ 允许");
  assert.equal(n.id, hc.id);
  assert.ok(n.buttons?.every((b) => b.inert), "中性卡没有能点的按钮");
  assert.match(String(neutralCard(hc, hc.id, "r1|deny", true)!.subtitle), /连不上/);
  assert.equal(neutralCard(hc, hc.id, "fullcmd:r1", false), undefined, "菜单项是纯展示, 不盖");
  assert.equal(neutralCard(hc, hc.id, "noop:r1", false), undefined, "终态按钮不盖");
  assert.equal(neutralCard(undefined, "nr-x", "k", false)!.title, "⏳ 已提交", "卡丢了 (reload) 只写已提交");
  ok("中性卡: 「⏳ 已提交 · <按钮>」, 断链说恢复后生效, 纯展示点击不盖");

  const a: CardAction = { transport: "wecom", card: hc.id, key: "r1|allow", selections: [{ question: "q", ids: ["a"] }], actor: "boss", at: 5, handle: { transport: "wecom", data: { frame: 1 } } };
  const back = actionOfClick(JSON.parse(JSON.stringify(clickWireOf(a, "c1", "r1"))))!;
  assert.equal(back.card, "r1", "节点拿到的是原卡 id");
  assert.deepEqual([back.key, back.actor, back.selections, back.transport], [a.key, a.actor, a.selections, "wecom"]);
  assert.equal(relayClickOf(back), "c1");
  assert.equal(relayClickOf(a), undefined);
  assert.equal(actionOfClick({ ref: "r1", key: "k" }), undefined);
  assert.equal(frameTimeoutMs({ type: "card.pull", waitMs: 20_000 }), 25_000, "svr 转 card.pull 放宽 socket 超时");
  ok("点击往返: 节点侧 card = 原卡 id, 句柄只带 clickId; card.pull 的 svr 超时同 pull");
}

// ── 2. 端到端 ────────────────────────────────────────────────────────────────
let imUp = true;
interface Im { cards: Array<{ room: string; card: Card }>; updates: Array<{ on: CardAction; card: Card }>; sends: Array<{ room: string; m: OutMsg }>; replies: Array<{ on: CardAction; m: OutMsg }> }
const fakeIm = (): CardPort & Im => {
  const rec: Im = { cards: [], updates: [], sends: [], replies: [] };
  const sent: SendResult = { ok: true, msgId: "m" };
  return Object.assign(rec, {
    sendCard: async (room: string, card: Card) => { rec.cards.push({ room, card }); return sent; },
    send: async (room: string, m: OutMsg) => { rec.sends.push({ room, m }); return sent; },
    updateCard: async (on: CardAction, card: Card) => { rec.updates.push({ on, card }); return true; },
    replyAt: async (on: CardAction, m: OutMsg) => { rec.replies.push({ on, m }); return sent; },
    reachable: () => imUp,
  });
};
/** 节点本机没有 bot: registry 的卡面一律发不出。 */
const deadPort: CardPort = {
  sendCard: async () => ({ ok: false, reason: "no transport" }), send: async () => ({ ok: false, reason: "no transport" }),
  updateCard: async () => false, replyAt: async () => ({ ok: false, reason: "no_addr" }), reachable: () => false,
};

{
  const im = fakeIm();
  const hubCfg = ConfigSchema.parse({ approval: { approvers: ["user:op"] } });
  const hub = createHubCards({
    cards: im, cfg: hubCfg, log, waitMs: 400, redeliverMs: 200,
    nodeOf: (id) => (id === NID ? { owner: "wecom:boss", label: "mac" } : undefined),
    linked: () => up,
  });
  // 内存链路: up = false 时请求当场失败, 挂着的请求也随之作废 (同 node-link-client 的 clearTimers)。
  let up = true;
  const inflight = new Set<(r: { ok: false; reason: string }) => void>();
  let oldHub = false; // 老中枢: 不认 card.send (card.pull 也不认, 但那会让节点的点击循环睡 30s, 测试只拦 card.send)
  const dispatch = (f: Record<string, unknown>): Promise<Record<string, unknown>> =>
    oldHub && f.type === "card.send" ? Promise.resolve({ type: "error", code: "unknown-type", reason: "中枢不认识帧类型", retry: false })
    : f.type === "card.send" ? hub.send(NID, f) : f.type === "card.pull" ? hub.pull(NID, { ...f, waitMs: 300 }) : f.type === "card.update" ? hub.update(NID, f) : Promise.resolve({ type: "error", code: "unknown-type" });
  const link = {
    status: () => ({ state: up ? "up" : "backoff", owner: "wecom:someone-else" }),
    request: (f: Record<string, unknown>) => {
      if (!up) return Promise.resolve({ ok: false as const, reason: "down" });
      return new Promise<{ ok: true; frame: Record<string, unknown> } | { ok: false; reason: string }>((resolve) => {
        const fail = (r: { ok: false; reason: string }): void => { inflight.delete(fail); resolve(r); };
        inflight.add(fail);
        // 链路断在回答路上: 中枢那边已答 (点击已标记送出), 节点收不到。
        void dispatch(f).then((frame) => { if (!inflight.has(fail)) return; inflight.delete(fail); resolve({ ok: true, frame }); });
      });
    },
  };
  const setUp = (v: boolean): void => { up = v; if (!v) for (const f of [...inflight]) f({ ok: false, reason: "链路断了" }); };

  const nodeCfg = ConfigSchema.parse({
    defaultChat: "", daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "node-card-")), "state") },
    approval: { mode: "all", matcher: ".*", batchCoalesceMs: 0, longPollSec: 30 },
  });
  assert.equal(hasOwnBot(nodeCfg), false);
  let act: ((a: CardAction) => Promise<void>) | undefined;
  const node = createNodeCards({ link, act: () => act, log, retryMs: 300 });
  const port = cardPortWithRelay(deadPort, node.port, () => !hasOwnBot(nodeCfg));
  act = makeApprovalActionHandler({ cards: port, log, cfg: nodeCfg });
  node.start();
  const handler = makeApproveHandler({
    cfg: nodeCfg, log, cards: port, getMirrorTarget: () => "user:node-dev#probe",
    nativeModal: { hasPane: () => false, answer: async () => ({ ok: true }), cancel: async () => ({ ok: true }), tell: async () => ({ ok: true }) },
  });
  const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
  const sock = join(mkdtempSync(join(tmpdir(), "node-card-sock-")), "d.sock");
  await new Promise<void>((r) => server.listen(sock, r));
  let sid = 0;
  const approve = (command: string) => {
    let v: string | undefined;
    const p = daemonRequest("POST", "/approve", { socketPath: sock, body: { session_id: `s-remote-${++sid}`, cwd: "/w", tool_name: "Bash", tool_input: { command } }, timeoutMs: 20_000 })
      .then((r) => { v = (r.json as { decision?: string }).decision; why = (r.json as { reason?: string }).reason; });
    let why: string | undefined;
    return { p, decision: () => v, reason: () => why };
  };
  const click = (card: Card, key: string, actor: string): CardAction =>
    ({ transport: "wecom", card: card.id, key, selections: [], actor, at: Date.now(), addr: { kind: "direct", chat: actor }, handle: { transport: "wecom", data: {} } });
  const keyOf = (card: Card, d: string): string => card.buttons!.find((b) => b.key.endsWith(`|${d}`))!.key;

  try {
    // a. 触发审批 → 卡在主人单聊
    const h1 = approve("curl -X POST https://example.invalid/a");
    await until("卡发到中枢", () => im.cards.length === 1);
    const c1 = im.cards[0]!;
    assert.equal(c1.room, "user:boss", "发到登记的主人 (wecom:boss) 的单聊, 不按 card.send 自报的 owner");
    assert.ok(parseRelayCardId(c1.card.id)?.nodeId === NID, "卡 id 是转发 id");
    assert.ok(hub.owns({ card: c1.card.id }));
    ok("a. 远端成员触发审批 → 卡经中枢发到节点主人的单聊 (按 nodes.json 的主人)");

    // b. 别人点 / 中枢运营者点 → 拒
    await hub.click(click(c1.card, keyOf(c1.card, "allow"), "mallory"));
    await hub.click(click(c1.card, keyOf(c1.card, "allow"), "op"));
    await sleep(100);
    assert.equal(h1.decision(), undefined, "hook 没放");
    assert.equal(im.updates.length, 0, "卡不改");
    assert.equal(im.replies.length, 2, "点击人各收到一句拒绝");
    assert.match(String(im.replies[0]!.m.md), /mallory/);
    ok("b. 别人点 (含中枢运营者) → 被拒: 卡不变、节点 hook 继续等");

    // c. 主人点 → 放行 + 窗口内改成节点渲染的最终卡
    const t0 = Date.now();
    await hub.click(click(c1.card, keyOf(c1.card, "allow"), "boss"));
    await h1.p;
    assert.equal(h1.decision(), "allow", "节点 hook 放行");
    assert.equal(im.updates.length, 1);
    assert.equal(im.updates[0]!.card.id, c1.card.id, "改卡用中枢的卡 id");
    assert.match(String(im.updates[0]!.card.buttons?.[0]?.label), /已通过/, "最终卡由节点渲染");
    assert.match(String(im.updates[0]!.card.from?.label), /@mac$/, "最终卡的身份位同样补节点名");
    assert.ok(Date.now() - t0 < 400, "节点在等待窗口内回了最终卡, 没走中性卡");
    ok("c. 主人点 → 节点 hook 放行, 中枢在窗口内换上节点的最终卡");

    // d. 断链时点 → 中性卡, hook 继续等; 恢复后点击送到才放行
    const h2 = approve("curl -X POST https://example.invalid/b");
    await until("第二张卡", () => im.cards.length === 2);
    const c2 = im.cards[1]!;
    setUp(false);
    await hub.click(click(c2.card, keyOf(c2.card, "deny"), "boss"));
    assert.equal(im.updates.length, 2);
    const denyLabel = c2.card.buttons!.find((b) => b.key === keyOf(c2.card, "deny"))!.label;
    assert.equal(im.updates[1]!.card.title, `⏳ 已提交 · ${denyLabel}`, "窗口到点先改中性卡");
    assert.match(String(im.updates[1]!.card.subtitle), /连不上/);
    await sleep(300);
    assert.equal(h2.decision(), undefined, "断链期间节点 hook 按现有规则继续等");
    setUp(true);
    await h2.p;
    assert.equal(h2.decision(), "deny", "链路恢复后点击送到, 节点照常 resolve");
    ok("d. 断链时主人点 → 中性卡, 节点 hook 继续等; 恢复后点击生效");

    // e. 菜单项 (纯展示): 节点处理完不改卡 → 回不带 card 的收口, 中枢不等满窗口、不盖中性卡
    const n0 = im.updates.length;
    const t1 = Date.now();
    await hub.click(click(c1.card, "fullcmd:x", "boss"));
    assert.ok(Date.now() - t1 < 400, "收口到了就不等窗口");
    assert.equal(im.updates.length, n0, "纯展示点击不改卡");
    ok("e. 节点不改卡的点击回空收口, 中枢不盖中性卡");
    assert.equal(hub.status().clicks, 0, "点击都收口了");

    // f. 链路通着, 但中枢到主人单聊不通 → card.sent ok:false → hook 得 pass (交 CLI 自己的权限流), 不是 card_send_fail 的 allow
    imUp = false;
    const before = im.cards.length;
    const h3 = approve("curl -X POST https://example.invalid/c");
    await h3.p;
    assert.equal(h3.decision(), "pass", `中转发不出卡 = pass, 实际 ${h3.decision()} (${h3.reason()})`);
    assert.match(String(h3.reason()), /no_auto_allow/);
    assert.equal(im.cards.length, before, "中枢先查可达, 不通不去试");
    // 失败是粘性的: 紧接着的下一次不再试发, 直接 pass
    assert.equal(node.port.reachable("user:x"), false, "中转失败后 reachable = false");
    const h4 = approve("curl -X POST https://example.invalid/d");
    await h4.p;
    assert.equal(h4.decision(), "pass");
    // 过了重试间隔、中枢恢复 → 再给一次机会, 成功即清
    imUp = true;
    await sleep(350);
    assert.equal(node.port.reachable("user:x"), true, "过了重试间隔再给一次机会");
    const h5 = approve("curl -X POST https://example.invalid/e");
    await until("恢复后卡又发得出", () => im.cards.length === before + 1);
    const c5 = im.cards.at(-1)!;
    await hub.click(click(c5.card, keyOf(c5.card, "deny"), "boss"));
    await h5.p;
    assert.equal(h5.decision(), "deny");
    ok("f. 链路通着但中转发不出卡 (中枢到主人单聊不通) → hook pass, 失败粘性到重试间隔, 恢复后照常");

    // g. 老中枢不认 card.send (unknown-type) → 同样 pass, 不 allow
    oldHub = true;
    await sleep(350);
    const h6 = approve("curl -X POST https://example.invalid/f");
    await h6.p;
    assert.equal(h6.decision(), "pass", `老中枢 = pass, 实际 ${h6.decision()} (${h6.reason()})`);
    oldHub = false;
    ok("g. 老中枢回 unknown-type → hook pass, 不 allow");

    // h. 最终卡上的 inert 按钮 / 中性卡按钮: 点了不盖中性卡
    const fin = im.updates.at(-1)!.card; // h5 的最终卡 (节点渲染, 已记进缓存)
    const inert = fin.buttons!.find((b) => b.inert)!;
    setUp(false);
    const n1 = im.updates.length;
    await hub.click(click(fin, inert.key, "boss"));
    assert.equal(im.updates.length, n1, "最终卡的 inert 按钮超时也不盖中性卡");
    await hub.click(click(fin, "nr-noop:x", "boss"));
    assert.equal(im.updates.length, n1, "中性卡按钮直接忽略");
    setUp(true);
    await until("inert 点击收口", () => hub.status().clicks === 0, 8000);
    ok("h. 最终卡的 inert 按钮与中性卡按钮不会被盖成中性卡");
  } finally {
    node.stop();
    setUp(false);
    server.close();
  }
}
// ── 3. 竞态与分流 ────────────────────────────────────────────────────────────
{
  // 中性卡改得慢 (100ms), 改到一半节点的最终卡到了: 最终卡等中性卡改完再改, 结果一定是最终卡在上。
  const order: string[] = [];
  const slow: CardPort = {
    sendCard: async () => ({ ok: true }), send: async () => ({ ok: true }), replyAt: async () => ({ ok: true }), reachable: () => true,
    updateCard: async (_on, c) => { if (c.title.startsWith("⏳")) { await sleep(100); order.push("neutral"); } else order.push("final"); return true; },
  };
  const hub = createHubCards({ cards: slow, cfg: ConfigSchema.parse({}), log, waitMs: 50, nodeOf: () => ({ owner: "wecom:boss", label: "mac" }), linked: () => true });
  const card: Card = { id: "r9", title: "Bash", buttons: [{ key: "r9|allow", label: "✅" }] };
  await hub.send(NID, { card });
  const id = relayCardId(NID, "r9");
  const a: CardAction = { transport: "wecom", card: id, key: "r9|allow", selections: [], actor: "boss", at: Date.now(), handle: { transport: "wecom", data: {} } };
  const clicking = hub.click(a);
  const got = await hub.pull(NID, { waitMs: 1000 });
  const clickId = (got.clicks as Array<{ clickId: string }>)[0]!.clickId;
  await sleep(70); // 过了 50ms 窗口, 中性卡正在改
  const ack = await hub.update(NID, { clickId, card: { id: "r9", title: "Bash", buttons: [{ key: "noop:r9", label: "✅ 已通过", inert: true }] } });
  await clicking;
  assert.deepEqual(order, ["neutral", "final"], "最终卡后改、盖在中性卡上");
  assert.equal(ack.late, true);
  // 最终卡先到 (窗口内): 中性卡根本不改
  order.length = 0;
  const b = { ...a, at: Date.now() };
  const clicking2 = hub.click(b);
  const got2 = await hub.pull(NID, { waitMs: 1000 });
  await hub.update(NID, { clickId: (got2.clicks as Array<{ clickId: string }>)[0]!.clickId });
  await clicking2;
  assert.deepEqual(order, [], "窗口内收口 = 不改卡, 也不改中性卡");
  ok("中性卡与最终卡不并发: 中性卡在改时最终卡等它改完; 窗口内收口不盖中性卡");

  // 节点撤销: 它的待送点击丢掉, 挂着的 card.pull 回空。
  const parkedPull = hub.pull(NID, { waitMs: 5000 });
  const c3 = hub.click({ ...a, at: Date.now() }); // 叫醒上面那个 pull (带走这条点击), 再挂一个新的
  const first = await parkedPull;
  assert.equal((first.clicks as unknown[]).length, 1);
  const waiting = hub.pull(NID, { waitMs: 5000 });
  const c4 = hub.click({ ...a, key: "r9|deny", at: Date.now() }); // 叫醒第二个 pull
  await waiting;
  const third = hub.pull(NID, { waitMs: 5000 });
  assert.equal(hub.status().clicks, 2);
  hub.forget(NID);
  assert.equal(hub.status().clicks, 0, "撤销后待送点击清空");
  assert.deepEqual((await third).clicks, [], "挂着的 card.pull 当场回空");
  await Promise.all([c3, c4]);
  ok("节点撤销: forget 清掉待送点击, 挂着的 card.pull 回空");

  // 按 room 分流: 本机送得到的 room (web) 照走本机, 送不到的交中转。
  const hits: string[] = [];
  const mk = (tag: string, reach: (r: string) => boolean): CardPort => ({
    sendCard: async () => { hits.push(tag); return { ok: true }; }, send: async () => { hits.push(tag); return { ok: true }; },
    updateCard: async () => true, replyAt: async () => ({ ok: true }), reachable: reach,
  });
  const p = cardPortWithRelay(mk("base", (r) => r.startsWith("web:")), mk("relay", () => true), () => true);
  await p.sendCard("web:room1", card);
  await p.sendCard("user:node-dev#x", card);
  assert.deepEqual(hits, ["base", "relay"]);
  assert.equal(p.reachable("user:node-dev#x"), true);
  ok("cardPortWithRelay 按 room 分流: web room 走本机, 本机送不到的交中转");
}
// ── 4. /node/frame 的 card.* 处理抛错: 不 500; card.send 回 ok:false (驱动节点的中转不可达), 其余回可重试 error ──
{
  const stateDir = join(mkdtempSync(join(tmpdir(), "node-card-attach-")), "state");
  const cfg = ConfigSchema.parse({ daemon: { stateDir } });
  const pk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  const reg = registerNode(EMPTY_NODES, { pubkey: pk, owner: "wecom:boss", label: "mac" }, 1);
  assert.ok(reg.ok);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(nodesFileOf(cfg), serializeNodes(reg.table));
  const boom = async (): Promise<Record<string, unknown>> => { throw new Error("boom"); };
  const na = createNodeAttach({ cfg: () => cfg, log, cards: () => ({ send: boom, pull: boom, update: boom }) });
  const call = async (frame: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ nodeId: nodeIdOf(pk), connId: "c", frame }))]), { headers: {}, socket: {} }) as unknown as IncomingMessage;
    let text = "";
    const res = { statusCode: 0, setHeader: () => undefined, end: (x: string) => { text = x; } } as unknown as ServerResponse;
    await (na.routes["POST /node/frame"] as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL("http://corps/x"));
    return { status: res.statusCode, body: JSON.parse(text) as Record<string, unknown> };
  };
  const sent = await call({ type: "card.send", seq: 3, card: { id: "r1", title: "x" } });
  assert.equal(sent.status, 200);
  assert.deepEqual((sent.body.frames as Array<Record<string, unknown>>)[0], { type: "card.sent", ok: false, reason: "hub-error: boom", retryable: true, re: 3 });
  const pulled = await call({ type: "card.pull", seq: 4 });
  assert.equal(pulled.status, 200);
  assert.equal((pulled.body.frames as Array<Record<string, unknown>>)[0]!.code, "hub-error");
  assert.equal((pulled.body.frames as Array<Record<string, unknown>>)[0]!.retry, true);
  ok("/node/frame: card.* 处理抛错 → 不 500, card.send 回 ok:false, 其余回可重试 error");
}
console.log("node-card: all passed");
process.exit(0);
