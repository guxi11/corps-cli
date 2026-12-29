// .me 代发入账 (人 z 经 .me 单聊消息 60/61: 代发要像他本人在该 room 说话 —— 进账本、wake、ack):
//   A. 代发行 (via:"me-proxy", 作者记用户) 与人话同一条 wake: 没点名 → host; 点名在座成员 → 它; 点名 .me 自己 / 非成员 → 不唤醒 .me (防回环)
//   B. 权限降级: 人话会关人名下的 duty, 代发不会 (同一账, 对照); 带 re / status / interrupt / for / after / files 的代发一律 400
//   C. 只有人作者 + inbound + 纯 say 才能带 via:"me-proxy" (wizard / tool 来源伪造 → 400)
//   D. 代发不镜像 (已由 .me 经传输发出, 再镜像会发两遍); 同一 ext (传输消息 id) 幂等
//   E. 成员回复代发行按普通人话处理: 回复的收话人是人 (用户), 不会唤醒 .me
//   F. proxyAddressee / proxyRow: 开头点名解析与入账行形状
import assert from "node:assert/strict";
import { judge, mirrors, openDuties, applyOp, wakeTargets } from "../src/shared/room.js";
import { proxyAddressee, proxyRow, proxyBody } from "../src/daemon/me-room.js";
import { H, W, room, say, rejects, uid } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const Z = "feishu:ou_z";
const A = W(uid(1)); // host
const B = W(uid(2));
const ME = W(uid(9)); // z 的分身: 不是这个 room 的成员
const ROOM = "chat:wrProxy";
const mk = () => room(ROOM, [A, B, H(Z)]);

// ── A ──
{
  const s = mk();
  const bare = say(s, { ...proxyRow(Z, ".nobody 在吗", "om_1", undefined) });
  assert.deepEqual(bare.wake, [A.id], "没点名: 与人话一样落 host");
  assert.equal(bare.via, "me-proxy");
  assert.equal(bare.author.kind, "human");
  assert.equal(bare.ext, "om_1");
  const named = say(s, { ...proxyRow(Z, ".bob 收到请回一个字", "om_2", B) });
  assert.deepEqual(named.wake, [B.id], "点名在座成员: 唤醒它");
  assert.ok(named.text.startsWith("[.me 代发] "), "账本正文 = 发出去的那段 (带头标)");
  // 防回环: .me 不在座 → 即使 to 里写了它 judge 也认不得 (409), 而 proxyRow 路由侧只放在座成员
  const loop = rejects(s, { ...proxyRow(Z, ".me-z 你好", "om_3", ME) }, 409);
  assert.ok(loop.includes("不是本 room 成员"), loop);
  ok("A. 代发与人话同路 wake (host / 点名成员); .me 不会被唤醒");
}

// ── B ──
{
  // 同一本账: B 对 z 提了 need (人名下的 duty)。真人话关它, 代发不关。
  const mkWithNeed = () => {
    const s = mk();
    const ask = say(s, { author: B, kind: "ask", to: [H(Z)], text: "要不要发版?", origin: "tool" });
    assert.equal(openDuties(s).filter((d) => d.msg === ask.id).length, 1, "前置: 人名下有一条未关 duty");
    return { s, ask };
  };
  const human = mkWithNeed();
  const hv = say(human.s, { author: H(Z), text: "要", origin: "inbound" });
  assert.ok((hv.closes ?? []).length > 0, "对照: 真人话关了人名下的 duty");
  const proxied = mkWithNeed();
  const pv = say(proxied.s, { ...proxyRow(Z, "要", "om_4", undefined) });
  assert.equal(pv.closes, undefined, "代发不关人名下的 duty (否则 .me 一句话 = 人点了批准)");
  assert.equal(openDuties(proxied.s).filter((d) => d.msg === proxied.ask.id).length, 1, "duty 仍开着");
  assert.ok(!pv.to?.some((t) => t.id === B.id), "代发不会因「关账」而把提问者补成收话人");
  // 带关账 / 打断 / 开账入口的代发一律拒
  const base = proxyRow(Z, "要", "om_5", undefined);
  for (const bad of [{ re: [proxied.ask.id] }, { status: "done" as const }, { interrupt: true, to: [B] }, { for: proxied.ask.id }, { after: [proxied.ask.id] }, { files: [{ path: "/tmp/a", kind: "file" as const, name: "a" }] }, { mention: "bot" as const }])
    rejects(proxied.s, { ...base, ...bad }, 400);
  ok("B. 权限降级: 不关人名下 duty, 带 re / status / interrupt / for / after / files / mention 的代发被拒");
}

// ── C ──
{
  const s = mk();
  rejects(s, { author: A, kind: "say", text: "x", origin: "inbound", via: "me-proxy" }, 400); // wizard 伪造
  rejects(s, { author: H(Z), kind: "say", text: "x", origin: "tool", via: "me-proxy" }, 400); // 非 inbound
  rejects(s, { author: H(Z), kind: "ask", to: [B], text: "x", origin: "inbound", via: "me-proxy" }, 400); // 非 say
  // 对照: 真人话照旧可以 interrupt (降级只针对 via:me-proxy)
  say(s, { author: H(Z), kind: "say", to: [B], text: "停", origin: "inbound", interrupt: true });
  ok("C. via:me-proxy 只给人作者的纯 inbound say; 真人话的权限不受影响");
}

// ── D ──
{
  const s = mk();
  const row = say(s, { ...proxyRow(Z, "你好", "om_6", undefined) });
  assert.equal(mirrors(row), false, "代发已经发出, 不再镜像");
  const again = judge(s, { ...proxyRow(Z, "你好", "om_6", undefined) }, { now: 9_999 });
  assert.ok(again.ok && again.duplicate, "同一传输消息 id 幂等");
  ok("D. 代发不镜像; ext 幂等");
}

// ── E ──
{
  const s = mk();
  const row = say(s, { ...proxyRow(Z, ".bob 收到请回一个字", "om_7", B) });
  const reply = say(s, { author: B, kind: "reply", re: [row.id], text: "收", origin: "tool", status: "done" });
  assert.ok(!reply.wake.includes(ME.id), "成员回复代发行: 收话人是用户 (人), .me 不被唤醒");
  assert.deepEqual(wakeTargets(s, reply), [], "回复人话行不再唤醒任何 wizard");
  ok("E. 成员回复代发行按普通人话处理, 不唤醒 .me");
}

// ── F ──
{
  assert.equal(proxyAddressee(".bob 收到请回一个字"), "bob");
  assert.equal(proxyAddressee("  .bob-1 hi"), "bob-1");
  assert.equal(proxyAddressee("你好 .bob"), "", "只认开头一个");
  assert.equal(proxyAddressee("没点名"), "");
  const d = proxyRow(Z, " 你好 ", undefined, undefined);
  assert.equal(d.text, proxyBody("你好"));
  assert.ok(!("ext" in d) && !("to" in d));
  assert.deepEqual(d.author, { kind: "human", id: Z });
  void applyOp;
  ok("F. proxyAddressee / proxyRow");
}
console.log("me-proxy-ledger: ok");
