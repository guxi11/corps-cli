// 链接登录码 (契约 docs/design/web-transport.md §4.9): 纯函数 + 出站中间件。路由级 (兑换换 cookie / 访问 /api) 在 tests/web-transport.test.ts。
import assert from "node:assert/strict";
import { LINK_MAX_LIVE, LINK_TTL_MS, addLinkBatch, issueBatch, redeemCode, type CodeTable, type Issuer } from "../src/shared/web-auth.js";
import { dmRoomOfUser, humanOfDmRoom } from "../src/shared/user-id.js";
import { mapFooterLinks, renderFooter } from "../src/shared/message-footer.js";
import { loginLinkMiddleware, withLoginCode } from "../src/daemon/login-link.js";
import type { Addr } from "../src/shared/transport.js";
import type { OutCtx } from "../src/daemon/transports.js";

const code = (n: number): string => String(n).padStart(43, "0");
const alice: Issuer = { human: "alice", transport: "wecom" };
const bob: Issuer = { human: "feishu:ou_b", transport: "feishu" };
const T0 = 1_000_000;

// ── 批: 一次性 / 10 分钟 / 绑定签发人 / 不顶掉别的批 ──
let t: CodeTable = addLinkBatch([], alice, code(1), T0);
assert.equal(t[0]!.expiresAt, T0 + LINK_TTL_MS);
assert.equal(LINK_TTL_MS, 10 * 60_000);
const r1 = redeemCode(t, code(1), T0 + 9 * 60_000);
assert.ok(r1.ok && r1.issuer.human === "alice", "凭据绑定签发它的那个人");
assert.equal(redeemCode(r1.table, code(1), T0 + 9 * 60_000).ok, false, "用后即废");
assert.equal(redeemCode(t, code(1), T0 + LINK_TTL_MS).ok, false, "过期");
assert.equal(redeemCode(t, code(2), T0).ok, false, "错码");
t = addLinkBatch(t, bob, code(2), T0);
const rb = redeemCode(t, code(2), T0);
assert.ok(rb.ok && rb.issuer.human === "feishu:ou_b", "别人的码兑出别人的身份, 不会变成 alice");
// 不顶掉 /chat 的批, /chat 的新批也不顶掉链接码
const chatBatch = { short: "ABCDEFGHJK", long: code(9) };
const mixed = addLinkBatch(issueBatch([], alice, chatBatch, T0), alice, code(1), T0);
assert.ok(redeemCode(mixed, code(1), T0).ok, "链接码");
assert.ok(redeemCode(mixed, chatBatch.long, T0).ok, "/chat 的批还在");
assert.equal(redeemCode(mixed, "", T0).ok, false, "链接码没有短码: 空串 / 任意短码都兑不出");
// 多条链接同时有效; 封顶后最旧的作废
let many: CodeTable = [];
for (let i = 0; i < LINK_MAX_LIVE + 5; i++) many = addLinkBatch(many, alice, code(100 + i), T0 + i);
assert.equal(many.length, LINK_MAX_LIVE);
assert.equal(redeemCode(many, code(100), T0 + 100).ok, false, "超过封顶: 最旧的作废");
assert.ok(redeemCode(many, code(100 + LINK_MAX_LIVE + 4), T0 + 100).ok, "最新的有效");
assert.equal(addLinkBatch(many, bob, code(7), T0).length, LINK_MAX_LIVE + 1, "封顶按签发人算, 不挤别人");

// ── 单聊 room → 人 ──
for (const h of ["alice", "feishu:ou_x1", "wecom@b2:zs", "slack:U123"]) assert.equal(humanOfDmRoom(dmRoomOfUser(h)), h, "dmRoomOfUser 的逆: " + h);
for (const r of ["chat:wr1", "feishu:chat:oc_1", "dm:a|b", "adhoc:ab12", "web:alice|u1", "topic:T/P", "user:alice#slot", "feishu:thread:C/R", ""]) assert.equal(humanOfDmRoom(r), undefined, "不是单聊: " + r);

// ── 尾部链接改写 ──
const L1 = "http://h:7788/role?id=T1&role=bot";
const L2 = "https://pub.example/role?id=T1";
const body = "👮 bot： 好了\n";
assert.equal(mapFooterLinks(body + renderFooter([L1, L2]), (u) => u + "#z"), body + renderFooter([L1 + "#z", L2 + "#z"]));
assert.equal(mapFooterLinks("正文里有 [✦](http://x/role?id=1) 但不在尾部 还有字", (u) => u + "#z"), "正文里有 [✦](http://x/role?id=1) 但不在尾部 还有字", "只改尾部");
assert.equal(mapFooterLinks("没有尾部", () => "x"), "没有尾部");

// ── 出站中间件 ──
const minted: string[] = [];
let n = 0;
const mw = (ok = true) => loginLinkMiddleware({ mint: (who) => { minted.push(who.human + "|" + who.transport + "|" + (who.account ?? "")); return ok ? code(++n) : undefined; } });
const ctx = (room: string, addr: Addr, over: Partial<OutCtx> = {}): OutCtx => ({ room, addr, transport: "wecom", what: "text", ...over });
const md = body + renderFooter([L1, L2]);
const run = (c: OutCtx, m: string, mid = mw()) => mid.before!(c, { md: m }) as { md: string };

{
  const out = run(ctx("user:alice", { kind: "direct", chat: "alice" }), md);
  assert.equal(out.md, body + renderFooter([`${L1}#l=${code(1)}`, `${L2}#l=${code(2)}`]), "单聊: 每条尾链接各一张码 (一张用一次就废)");
  assert.deepEqual(minted, ["alice|wecom|", "alice|wecom|"], "签发人 = 单聊对端本人");
}
{
  minted.length = 0;
  const out = run(ctx("feishu:user:ou_9", { kind: "direct", chat: "ou_9" }, { transport: "feishu" }), renderFooter([L1]));
  assert.match(out.md, /#l=/);
  assert.deepEqual(minted, ["feishu:ou_9|feishu|"]);
  minted.length = 0;
  run(ctx("wecom@b2:user:zs", { kind: "direct", chat: "zs" }, { account: "b2" }), renderFooter([L1]));
  assert.deepEqual(minted, ["wecom@b2:zs|wecom|b2"], "命名企微账号带 account");
}
// 群 / 帖子 / 非单聊: 一律不带, 也不签
{
  minted.length = 0;
  for (const [room, addr] of [["chat:wr1", { kind: "group", chat: "wr1" }], ["feishu:chat:oc_1", { kind: "group", chat: "oc_1" }], ["topic:T/P", { kind: "thread", container: "T", root: "P" }],
    ["dm:a|b", { kind: "direct", chat: "x" }], ["chat:wrx", { kind: "direct", chat: "x" }]] as const) {
    assert.equal(run(ctx(room, addr), md).md, md, "不带码: " + room);
  }
  assert.deepEqual(minted, [], "群里的链接连码都不签");
}
// 单聊但不该带: 签不出码 (关了 / 不在 allowFrom) / 链接不是 /role / 已有 fragment / 无尾部
{
  const dm = ctx("user:alice", { kind: "direct", chat: "alice" });
  assert.equal(run(dm, md, mw(false)).md, md, "mint 返回 undefined = 原样");
  const other = body + renderFooter(["http://h/detail?id=1"]);
  assert.equal(run(dm, other).md, other, "/detail 不是 SPA 页, 兑不了, 不带");
  const frag = body + renderFooter([L1 + "#stats"]);
  assert.equal(run(dm, frag).md, frag, "已有 fragment 原样");
  assert.equal(run(dm, "没有链接").md, "没有链接");
}
assert.equal(withLoginCode(L1, "C"), L1 + "#l=C");
assert.equal(withLoginCode("not a url", "C"), "not a url");

console.log("login-link.test.ts ok");
