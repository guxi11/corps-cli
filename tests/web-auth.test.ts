// shared/web-auth.ts (纯): 登录码 / 批 / 三层限流 / §4.4 写入判定 / §4.5 传输门槛 / CSRF。契约 docs/design/web-transport.md §4、§7。
import assert from "node:assert/strict";
import {
  CODE_TTL_MS, EMPTY_LIMITS, LIMITS, SHORT_ALPHABET, clientIpOf, ipKeyOf, hashCode, issuerOfPrincipal, WEB_WRITE_ROUTES, isLoopback, isTailscale, issueBatch, judgeCsrf, judgeIssue, judgeRedeem, judgeRoomWrite,
  judgeSessionRate, judgeTransport, judgeWrite, longCodeOf, normalizeCode, recordFailure, recordIssue, redeemCode, shortCodeOf, showShort, voidAll,
  type CodeTable, type Issuer, type WriteReq,
} from "../src/shared/web-auth.js";
import { parseWebRoom, webRoomId } from "../src/shared/web-room.js";
import { meUser, principalOfHuman, unmeUser } from "../src/shared/user-id.js";

// ── 短码 / 长码 ──
const bytes = (n: number, f: (i: number) => number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => f(i));
assert.equal(SHORT_ALPHABET.length, 32);
for (const bad of ["I", "L", "O", "U"]) assert.ok(!SHORT_ALPHABET.includes(bad), `字母表不含 ${bad}`);
const sc = shortCodeOf(bytes(10, (i) => i * 37 + 5));
assert.equal(sc.length, 10);
assert.ok([...sc].every((c) => SHORT_ALPHABET.includes(c)));
assert.equal(shortCodeOf(bytes(10, () => 255)), "Z".repeat(10), "取低 5 位");
assert.equal(showShort("ABCDEFGHJK"), "ABCDE-FGHJK");
const lc = longCodeOf(bytes(32, (i) => i * 7));
assert.equal(lc.length, 43);
assert.match(lc, /^[A-Za-z0-9_-]{43}$/);

// 规范化: 短码忽略大小写 / 空格 / 连字符; 长码原样
assert.deepEqual(normalizeCode(" abcde-fghjk "), { kind: "short", code: "ABCDEFGHJK" });
assert.deepEqual(normalizeCode("abcde fghjk"), { kind: "short", code: "ABCDEFGHJK" });
assert.deepEqual(normalizeCode(lc), { kind: "long", code: lc });
for (const junk of ["", "abc", "ABCDE-FGHIL", "ABCDE-FGHJ", "ABCDE-FGHJKM", 42, null, undefined, {}]) assert.equal(normalizeCode(junk), undefined, `认不出: ${String(junk)}`);

// ── 批: 一次性 / 过期 / 互为一批 / 新批作废旧批 ──
const alice: Issuer = { human: "alice", transport: "wecom" };
const bob: Issuer = { human: "feishu:ou_b", transport: "feishu" };
const T0 = 1_000_000;
const codes = { short: shortCodeOf(bytes(10, (i) => i)), long: lc };
let table: CodeTable = issueBatch([], alice, codes, T0);
assert.equal(table.length, 1);
assert.ok(!JSON.stringify(table).includes(codes.short) && !JSON.stringify(table).includes(codes.long), "只存 hash");
assert.equal(table[0]!.short, hashCode(codes.short));

const r1 = redeemCode(table, showShort(codes.short).toLowerCase(), T0 + 1000);
assert.ok(r1.ok && r1.issuer.human === "alice");
assert.equal(r1.table.length, 0, "兑任一张 → 整批作废");
assert.equal(redeemCode(r1.table, codes.short, T0 + 2000).ok, false, "一次性: 再兑失败");
assert.equal(redeemCode(table, codes.long, T0 + 1000).ok, true, "长码同样可兑");
assert.equal(redeemCode(redeemCode(table, codes.long, T0).table, codes.short, T0).ok, false, "兑了长码, 同批短码也死");
assert.equal(redeemCode(table, codes.short, T0 + CODE_TTL_MS).ok, false, "5 分钟整过期");
assert.equal(redeemCode(table, codes.short, T0 + CODE_TTL_MS - 1).ok, true, "过期前一毫秒仍有效");
assert.equal(redeemCode(table, "ZZZZZ-ZZZZZ", T0).ok, false, "错码");

const codes2 = { short: shortCodeOf(bytes(10, (i) => i + 3)), long: longCodeOf(bytes(32, (i) => i + 1)) };
table = issueBatch(table, alice, codes2, T0 + 10);
assert.equal(table.length, 1, "同签发人新批作废旧批");
assert.equal(redeemCode(table, codes.short, T0 + 20).ok, false);
assert.equal(redeemCode(table, codes2.short, T0 + 20).ok, true);
table = issueBatch(table, bob, { short: shortCodeOf(bytes(10, (i) => i + 9)), long: longCodeOf(bytes(32, (i) => i + 9)) }, T0 + 30);
assert.equal(table.length, 2, "不同签发人互不影响");
// issueBatch 顺手清过期
assert.equal(issueBatch(table, bob, codes, T0 + CODE_TTL_MS + 100).length, 1);
// 全局熔断: 全部作废, 回受影响的人
const v = voidAll(table, T0 + 40);
assert.equal(v.table.length, 0);
assert.deepEqual(v.issuers.map((i) => i.human).sort(), ["alice", "feishu:ou_b"]);
assert.deepEqual(voidAll(table, T0 + CODE_TTL_MS + 100).issuers, [], "过期的批不告警");

// ── 三层限流 ──
let L = EMPTY_LIMITS;
const fail = (ip: string, at: number): boolean => { const r = recordFailure(L, ip, at); L = r.limits; return r.tripped; };
for (let i = 0; i < LIMITS.ipPerWindow; i++) { assert.equal(judgeRedeem(L, "1.1.1.1", T0 + i).ok, true, `第 ${i + 1} 次前放行`); fail("1.1.1.1", T0 + i); }
const g = judgeRedeem(L, "1.1.1.1", T0 + 10);
assert.ok(!g.ok && g.status === 429, "同 IP 一分钟 5 次失败后 429");
assert.equal(judgeRedeem(L, "2.2.2.2", T0 + 10).ok, true, "别的 IP 不受影响");
assert.equal(judgeRedeem(L, "1.1.1.1", T0 + LIMITS.windowMs + 1).ok, true, "窗口滑过后放行");
// 全局: 20 次失败不触发, 第 21 次触发 + 暂停 60s
L = EMPTY_LIMITS;
let tripped = false;
for (let i = 0; i < 20; i++) tripped ||= fail(`10.0.0.${i}`, T0 + i);
assert.equal(tripped, false, "20 次整仍在额度内");
assert.equal(fail("10.0.1.1", T0 + 21), true, "第 21 次触发熔断");
const p = judgeRedeem(L, "9.9.9.9", T0 + 30);
assert.ok(!p.ok && p.status === 429 && p.retryAfterMs > 0, "熔断后任何 IP 暂停兑换");
assert.equal(judgeRedeem(L, "9.9.9.9", T0 + 21 + LIMITS.pauseMs).ok, true, "暂停 60s 后恢复");
// 失败计数过窗口即清
L = EMPTY_LIMITS;
for (let i = 0; i < 20; i++) fail(`10.0.0.${i}`, T0);
assert.equal(fail("10.0.9.9", T0 + LIMITS.windowMs), false, "旧失败滑出窗口, 不算入全局");
// 签发: 每人每小时 10 批
let I = EMPTY_LIMITS;
for (let i = 0; i < LIMITS.issuePerHour; i++) { assert.equal(judgeIssue(I, alice, T0 + i).ok, true); I = recordIssue(I, alice, T0 + i); }
assert.equal(judgeIssue(I, alice, T0 + 100).ok, false, "第 11 批拒");
assert.equal(judgeIssue(I, bob, T0 + 100).ok, true, "别人不受影响");
assert.equal(judgeIssue(I, alice, T0 + LIMITS.hourMs + 100).ok, true, "一小时后恢复");
// 会话发话率
assert.equal(judgeSessionRate(Array.from({ length: 19 }, (_, i) => T0 + i), T0 + 100, 20).ok, true);
assert.equal(judgeSessionRate(Array.from({ length: 20 }, (_, i) => T0 + i), T0 + 100, 20).ok, false);
assert.equal(judgeSessionRate(Array.from({ length: 20 }, (_, i) => T0 + i), T0 + LIMITS.windowMs + 100, 20).ok, true);

// ── §4.4 写入判定 ──
const base = (over: Partial<WriteReq> = {}): WriteReq => ({
  who: alice, room: "user:alice", text: "hi", selfAllow: ["user:alice"], roomAllow: ["user:alice"], appeared: false, wizardKnown: () => true, isContainer: false, ...over,
});
const code = (r: WriteReq): number | "ok" => { const x = judgeWrite(r); return x.ok ? "ok" : x.status; };
assert.equal(code(base()), "ok", "自己的单聊 (没出现过也行)");
assert.equal(code(base({ selfAllow: ["all"], roomAllow: ["all"] })), "ok", "all 放行");
const gone = judgeWrite(base({ selfAllow: ["chat:wrX"] }));
assert.ok(!gone.ok && gone.status === 403 && gone.revoke === true, "本人 principal 不在 allowFrom → 403 并要求作废会话");
// 只靠群放行: 本人不在名单 → 拿不到 (签发前提 ⚑1 同口径)
assert.equal(judgeWrite(base({ selfAllow: ["chat:wrG"], room: "chat:wrG", roomAllow: ["chat:wrG"], appeared: true })).ok, false);
// 群: 本人在 allowFrom, 群在名单, 出现过
const grp = base({ room: "chat:wrG", roomAllow: ["chat:wrG"], appeared: true });
assert.equal(code(grp), "ok");
assert.equal(code({ ...grp, appeared: false }), 403, "没在群里说过话 → 不能代发");
assert.equal(code({ ...grp, roomAllow: ["chat:wrOther"] }), 403, "群不在名单且本人 principal 也不在该实例名单 → 403");
assert.equal(code({ ...grp, roomAllow: ["user:alice"] }), "ok", "authPrincipals 口径: 本人命中该 room 所属实例名单即可");
// 话题 room: 容器放行即可
const thr = base({ who: bob, selfAllow: ["feishu:ou_b"], room: "feishu:thread:oc_C/om_R", roomAllow: ["feishu:chat:oc_C"], appeared: true });
assert.equal(code({ ...thr, room: "feishu:thread:oc_C/om_R" }), "ok", "话题 room 由容器放行");
assert.equal(code({ ...thr, roomAllow: ["feishu:chat:oc_other"] }), 403);
// 飞书用户自己的单聊: principalOfHuman 带命名空间, dmRoomOfUser = feishu:user:ou_b
assert.equal(code(base({ who: bob, selfAllow: ["feishu:ou_b"], room: "feishu:user:ou_b", roomAllow: ["feishu:ou_b"] })), "ok");
assert.equal(code(base({ who: bob, selfAllow: ["feishu:ou_b"], room: "feishu:user:ou_other", roomAllow: ["feishu:ou_b"] })), 403, "别人的单聊 (没出现过) 不能写");
// dm / adhoc / me / 容器 一律 403
for (const room of ["dm:a|b", "adhoc:abc", "me:alice"]) assert.equal(code(base({ room, roomAllow: ["all"], appeared: true })), 403, room);
assert.equal(code({ ...grp, isContainer: true }), 403, "容器");
// web 1:1: 必须是自己的; wizard 要在名册上
const mine = webRoomId("alice", "uid-1");
assert.equal(code(base({ room: mine })), "ok");
assert.equal(code(base({ room: webRoomId("someone", "uid-1") })), 403, "别人的 1:1 不可写");
assert.equal(code(base({ room: mine, wizardKnown: () => false })), 403, "名册无此 wizard");
assert.equal(code(base({ room: "web:garbage" })), 403, "畸形 web id");
// 飞书人的 web 1:1 (enc 编码带冒号的 id)
const fRoom = webRoomId("feishu:ou_b", "uid-2");
assert.equal(code(base({ who: bob, selfAllow: ["feishu:ou_b"], room: fRoom })), "ok");
// 正文 1..8000
assert.equal(code(base({ text: "" })), 400);
assert.equal(code(base({ text: "   " })), 400);
assert.equal(code(base({ text: "x".repeat(8000) })), "ok");
assert.equal(code(base({ text: "x".repeat(8001) })), 400);
// 房间判定可单独给 /api/web/me 的 rooms 快照用
assert.equal(judgeRoomWrite({ ...base(), text: undefined } as never).ok, true);

// ── web room id / 人 id 编码 ──
for (const h of ["alice", "feishu:ou_x", "slack@t:U1", "名字", "a".repeat(40), "wecom@b2:u"]) {
  assert.equal(unmeUser(meUser(h)), h, `meUser 可逆: ${h}`);
  const id = webRoomId(h, "u-1");
  assert.deepEqual(parseWebRoom(id), { human: h, wizardUid: "u-1" }, `web room 可逆: ${h}`);
  assert.ok(!meUser(h).includes("|") && !meUser(h).includes(":"));
}
assert.equal(parseWebRoom("chat:wr1"), undefined);
assert.equal(parseWebRoom("web:|u"), undefined);
assert.equal(parseWebRoom("web:alice|"), undefined);
assert.equal(principalOfHuman("zhangsan"), "user:zhangsan");
assert.equal(principalOfHuman("feishu:ou_x"), "feishu:ou_x");
assert.equal(principalOfHuman("feishu@sales:ou_x"), "feishu@sales:ou_x");
assert.equal(principalOfHuman("wecom@b2:zs"), "wecom@b2:zs");

// ── §4.5 传输门槛 ──
for (const a of ["127.0.0.1", "127.5.5.5", "::1", "::ffff:127.0.0.1"]) assert.ok(isLoopback(a), a);
for (const a of ["128.0.0.1", "192.168.1.5", "::2"]) assert.ok(!isLoopback(a), a);
for (const a of ["100.64.0.1", "100.100.1.1", "100.127.255.255", "fd7a:115c:a1e0::1", "FD7A:115C:A1E0:ab12::9", "::ffff:100.80.0.1"]) assert.ok(isTailscale(a), a);
for (const a of ["100.63.255.255", "100.128.0.0", "101.64.0.1", "fd7a:115c:a1e1::1", "192.168.1.5"]) assert.ok(!isTailscale(a), a);
assert.equal(judgeTransport(undefined, false).ok, true, "unix socket (本机) 放行");
assert.equal(judgeTransport("127.0.0.1", false).ok, true);
assert.equal(judgeTransport("100.101.102.103", false).ok, true);
const lan = judgeTransport("192.168.1.20", false);
assert.ok(!lan.ok && lan.status === 403 && lan.reason.includes("allowPlainHttp"));
assert.equal(judgeTransport("192.168.1.20", true).ok, true, "allowPlainHttp 显式放开");
assert.equal(judgeTransport("8.8.8.8", false).ok, false);
// 来源 IP: 同机反代取 XFF 最后一项, 别的对端不信 XFF
assert.equal(clientIpOf("127.0.0.1", "6.6.6.6, 1.2.3.4"), "1.2.3.4");
assert.equal(clientIpOf("127.0.0.1", undefined), "127.0.0.1");
assert.equal(clientIpOf("192.168.1.9", "1.2.3.4"), "192.168.1.9", "非 loopback 对端不信 XFF");
assert.equal(clientIpOf(undefined, "1.2.3.4"), "local");
// IPv6 按 /64 聚合: 同一 /64 的不同地址是同一个键, 不同 /64 / v4 不受影响
assert.equal(clientIpOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd", undefined), clientIpOf("2001:db8:1:2::1", undefined));
assert.equal(clientIpOf("2001:db8:1:2::1", undefined), "2001:db8:1:2::/64");
assert.notEqual(clientIpOf("2001:db8:1:3::1", undefined), clientIpOf("2001:db8:1:2::1", undefined));
assert.equal(clientIpOf("::1", "2001:DB8:0:0:1::5"), "2001:db8:0:0::/64", "反代后的 XFF 末项同样聚合 (大小写 / 零压缩不影响)");
assert.equal(ipKeyOf("::ffff:1.2.3.4"), "::ffff:1.2.3.4", "v4-mapped 原样");
assert.equal(ipKeyOf("1.2.3.4"), "1.2.3.4");
assert.equal(ipKeyOf("unknown"), "unknown");
{
  // 同一 /64 里换地址凑失败 → 仍按一个 IP 计, 5 次后 429
  let l = EMPTY_LIMITS;
  for (let i = 0; i < LIMITS.ipPerWindow; i++) l = recordFailure(l, clientIpOf(`2001:db8:9:9::${i + 1}`, undefined), 1000).limits;
  assert.equal(judgeRedeem(l, clientIpOf("2001:db8:9:9::ffff", undefined), 1001).ok, false, "同 /64 换地址绕不过每 IP 限流");
}

// ── CSRF / 来源 ──
assert.equal(judgeCsrf({ webHeader: "1", host: "h:1" }).ok, true, "无 Origin 放行 (非浏览器)");
assert.equal(judgeCsrf({ host: "h:1" }).ok, false, "缺 x-corps-web");
assert.equal(judgeCsrf({ webHeader: "0", host: "h:1" }).ok, false);
assert.equal(judgeCsrf({ webHeader: "1", origin: "http://h:1", host: "h:1" }).ok, true);
assert.equal(judgeCsrf({ webHeader: "1", origin: "https://evil.com", host: "h:1" }).ok, false, "错 Origin");
assert.equal(judgeCsrf({ webHeader: "1", origin: "null", host: "h:1" }).ok, false);

// ── 人 principal → 签发人 ──
assert.deepEqual(issuerOfPrincipal("user:zs"), { human: "zs", transport: "wecom" });
assert.deepEqual(issuerOfPrincipal("feishu:ou_x"), { human: "feishu:ou_x", transport: "feishu" });
assert.deepEqual(issuerOfPrincipal("slack@t:U1"), { human: "slack@t:U1", transport: "slack", account: "t" });
assert.deepEqual(issuerOfPrincipal("wecom@b2:zs"), { human: "wecom@b2:zs", transport: "wecom", account: "b2" });
for (const bad of ["chat:wrG", "feishu:chat:oc_x", "feishu:user:ou_x", "feishu:thread:a/b", "dm:a|b", "zs", "", "user:"]) assert.equal(issuerOfPrincipal(bad), undefined, bad);
for (const [h, t] of [["zs", "wecom"], ["feishu:ou_x", "feishu"]] as const) {
  const i = issuerOfPrincipal(principalOfHuman(h))!;
  assert.equal(i.human, h); assert.equal(i.transport, t);
}
assert.equal(new Set(WEB_WRITE_ROUTES).size, 11);

console.log("web-auth.test.ts ok");
