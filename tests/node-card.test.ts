// 阶段 2 步骤 7 (审批中转, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `card.*` / A.7):
//   1. 纯规则: 转发卡 id 往返 / hasOwnBot / 卡净化 / 中性卡 (纯展示点击不盖) / 点击往返成 CardAction
//   2. 端到端 (同进程; 节点真审批引擎 makeApproveHandler + 真点击处理器, 中枢 createHubCards, 链路 = 内存直连, IM = 假 CardPort):
//      a. 远端成员触发审批 → 卡发到节点主人的单聊 (按登记的主人, 不按 card.send 自报的)
//      b. 别人点 → 被拒 (卡不改、hook 不放), 中枢运营者也不行
//      c. 主人点 → 节点 hook 放行, 中枢在窗口内把卡改成节点渲染的最终卡
//      d. 断链时主人点 → 窗口到点改成中性卡, 节点 hook 继续等; 链路恢复后点击送到, hook 才放行
//      e. 纯展示点击 (菜单项) 节点不改卡时回不带 card 的收口, 中枢不等满窗口、不盖中性卡
// 运行: npx tsx tests/node-card.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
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
interface Im { cards: Array<{ room: string; card: Card }>; updates: Array<{ on: CardAction; card: Card }>; sends: Array<{ room: string; m: OutMsg }>; replies: Array<{ on: CardAction; m: OutMsg }> }
const fakeIm = (): CardPort & Im => {
  const rec: Im = { cards: [], updates: [], sends: [], replies: [] };
  const sent: SendResult = { ok: true, msgId: "m" };
  return Object.assign(rec, {
    sendCard: async (room: string, card: Card) => { rec.cards.push({ room, card }); return sent; },
    send: async (room: string, m: OutMsg) => { rec.sends.push({ room, m }); return sent; },
    updateCard: async (on: CardAction, card: Card) => { rec.updates.push({ on, card }); return true; },
    replyAt: async (on: CardAction, m: OutMsg) => { rec.replies.push({ on, m }); return sent; },
    reachable: () => true,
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
  const dispatch = (f: Record<string, unknown>): Promise<Record<string, unknown>> =>
    f.type === "card.send" ? hub.send(NID, f) : f.type === "card.pull" ? hub.pull(NID, { ...f, waitMs: 300 }) : f.type === "card.update" ? hub.update(NID, f) : Promise.resolve({ type: "error", code: "unknown-type" });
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
  const node = createNodeCards({ link, act: () => act, log });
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
      .then((r) => { v = (r.json as { decision?: string }).decision; });
    return { p, decision: () => v };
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
  } finally {
    node.stop();
    setUp(false);
    server.close();
  }
}
console.log("node-card: all passed");
process.exit(0);
