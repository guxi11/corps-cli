// 节点入网 (阶段 2 步骤 1): 入网码 (复用 web-auth, purpose = attach, 另一张表) · nodes.json 登记 · /node/* 路由。
// 运行: npx tsx tests/node-attach.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { daemonSourceOf } from "../src/shared/instance-id.js";
import { attachIssueRefusal, attachReceipt, parseAttachCommand } from "../src/shared/node-attach.js";
import { loadOrCreateHubKey } from "../src/shared/link-crypto.js";
import {
  EMPTY_NODES, keyLookup, nodeIdOf, normalizeLabel, normalizePubkey, parseNodes, registerNode, resolveNodeRef, revokeNode, serializeNodes,
} from "../src/shared/node-registry.js";
import { secureEqual } from "../src/shared/secure-equal.js";
import { CODE_TTL_MS, SHORT_ALPHABET, SHORT_LEN, issueBatch, redeemCode, shortCodeOf, type Issuer } from "../src/shared/web-auth.js";
import { createNodeAttach, nodesFileOf } from "../src/daemon/node-attach.js";
import { LOCAL_CODE_NOTICE } from "../src/shared/node-attach.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const T0 = Date.UTC(2026, 11, 31, 12, 0, 0);
const zs: Issuer = { human: "zs", transport: "wecom" };
const ls: Issuer = { human: "ls", transport: "wecom" };
const bytes = (seed: number, n = 32): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (seed * 31 + i * 7) & 255);
const pubOf = (): string => generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;

// ── 码: 10 位 / 5 分钟 / 一次性 / 绑发码人 / 两种用途互不兑换 ─────────────
{
  const short = shortCodeOf(bytes(1));
  assert.equal(short.length, SHORT_LEN);
  assert.equal(SHORT_LEN, 10);
  assert.ok([...short].every((c) => SHORT_ALPHABET.includes(c)), "Crockford 字母表");
  const t = issueBatch([], zs, { short, long: "" }, T0, CODE_TTL_MS, "attach");
  assert.equal(t[0]!.purpose, "attach");
  assert.equal(t[0]!.long, "", "入网码不发长码");
  assert.equal(CODE_TTL_MS, 5 * 60_000);
  assert.equal(redeemCode(t, short, T0 + CODE_TTL_MS, "attach").ok, false, "满 5 分钟过期");
  const r = redeemCode(t, short.toLowerCase().replace(/(.{5})/, "$1-"), T0 + CODE_TTL_MS - 1, "attach");
  assert.ok(r.ok, "5 分钟内可兑 (大小写 / 连字符不敏感)");
  assert.deepEqual(r.ok && r.issuer, zs, "兑出的是发码人");
  assert.equal(redeemCode(r.table, short, T0 + 1, "attach").ok, false, "用一次即失效");
  ok("入网码 10 位 · 5 分钟过期 · 一次性 · 绑发码人");

  // 同一张表里两种用途也互不兑换 (daemon 里本来就是两张表, 这是第二道)
  const webShort = shortCodeOf(bytes(2));
  const both = issueBatch(issueBatch([], zs, { short: webShort, long: "" }, T0), zs, { short, long: "" }, T0, CODE_TTL_MS, "attach");
  assert.equal(both.length, 2, "同一人的网页批与入网批互不顶掉");
  assert.equal(redeemCode(both, webShort, T0, "attach").ok, false, "网页登录码不能兑换入网");
  assert.equal(redeemCode(both, short, T0, "web").ok, false, "入网码不能登网页");
  assert.equal(redeemCode(both, short, T0).ok, false, "缺省用途 = web");
  assert.ok(redeemCode(both, webShort, T0).ok && redeemCode(both, short, T0, "attach").ok, "各自的用途照常兑");
  assert.equal(redeemCode(both, "", T0, "attach").ok, false, "空码不会撞上没有长码的批 (存的是空串)");
  ok("两种用途互不兑换");

  // 常数时间比较: secureEqual 行为 + redeemCode 走它、不再用 === 比 hash
  assert.equal(secureEqual("abc", "abc"), true);
  assert.equal(secureEqual("abc", "abd"), false);
  assert.equal(secureEqual("abc", "abcd"), false, "长度不同");
  const src = readFileSync(new URL("../src/shared/web-auth.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export const redeemCode"), src.indexOf("export const voidAll"));
  assert.ok(/secureEqual\(/.test(body) && !/===\s*h\b/.test(body), "redeemCode 的 hash 比较走 secureEqual");
  assert.ok(!/\.find\(/.test(body), "逐张比完, 不在命中处提前返回");
  ok("常数时间比较路径");
}

// ── IM 侧: 只在单聊 · 发码人须在 allowFrom ───────────────────────────────
{
  assert.equal(parseAttachCommand("/attach"), "code");
  assert.equal(parseAttachCommand("  /ATTACH  "), "code");
  assert.equal(parseAttachCommand("/attach foo"), "invalid");
  assert.equal(parseAttachCommand("/attachx"), undefined);
  assert.equal(parseAttachCommand("请 /attach"), undefined);
  assert.match(attachIssueRefusal({ dm: false, allowed: true })!, /单聊/, "群里发 /attach 被拒");
  assert.match(attachIssueRefusal({ dm: true, allowed: false })!, /allowFrom/, "不在 allowFrom 被拒");
  assert.equal(attachIssueRefusal({ dm: true, allowed: true }), undefined);
  const rec = attachReceipt({ short: "ABCDE12345", ttlMs: CODE_TTL_MS, hub: "http://h:17891" });
  assert.match(rec, /ABCDE-12345/);
  assert.match(rec, /corps attach http:\/\/h:17891 ABCDE-12345/);
  assert.match(attachReceipt({ short: "ABCDE12345", ttlMs: CODE_TTL_MS }), /<中枢地址>/);
  ok("/attach 只在单聊 · 不在 allowFrom 被拒 · 回执");
}

// ── 登记表 (纯) ───────────────────────────────────────────────────────────
{
  const pk = pubOf();
  assert.equal(normalizePubkey(pk), pk, "真 ed25519 公钥的 JWK x 合形");
  assert.equal(normalizePubkey(Buffer.alloc(31).toString("base64url")), undefined, "31 字节不收");
  assert.equal(normalizePubkey(pk + "="), undefined, "带填充不收");
  assert.equal(normalizePubkey(42), undefined);
  assert.match(nodeIdOf(pk), /^n[0-9a-f]{16}$/);
  assert.equal(nodeIdOf(pk), nodeIdOf(pk), "自证明: 同钥同 id");
  assert.equal(normalizeLabel(undefined), "node");
  assert.equal(normalizeLabel("  mac  "), "mac");
  assert.equal(normalizeLabel("a\nb"), undefined);
  assert.equal(normalizeLabel("x".repeat(41)), undefined);

  const a = registerNode(EMPTY_NODES, { pubkey: pk, owner: "wecom:zs", label: "mac" }, T0);
  assert.ok(a.ok && a.fresh);
  const again = registerNode(a.ok ? a.table : EMPTY_NODES, { pubkey: pk, owner: "wecom:zs", label: "other" }, T0 + 5);
  assert.ok(again.ok && !again.fresh && again.table.nodes.length === 1 && again.record.label === "mac" && again.record.attachedAt === T0, "同公钥幂等: 不发第二条, 原记录不改");
  const steal = registerNode(a.ok ? a.table : EMPTY_NODES, { pubkey: pk, owner: "wecom:ls", label: "x" }, T0);
  assert.ok(!steal.ok && steal.code === "owner-mismatch", "同一把钥匙拿别人的码不能改主人");
  const t1 = a.ok ? a.table : EMPTY_NODES;
  const k = keyLookup(t1, nodeIdOf(pk));
  assert.ok(k.ok && k.pubkey === pk && k.owner === "wecom:zs");
  assert.equal(keyLookup(t1, "n0000000000000000").ok, false);
  const rv = revokeNode(t1, nodeIdOf(pk), T0 + 10)!;
  assert.ok(!rv.already && rv.record.revokedAt === T0 + 10);
  const kr = keyLookup(rv.table, nodeIdOf(pk));
  assert.ok(!kr.ok && kr.code === "revoked", "revoke 后 key 查询回 revoked");
  const rv2 = revokeNode(rv.table, nodeIdOf(pk), T0 + 99)!;
  assert.ok(rv2.already && rv2.record.revokedAt === T0 + 10, "撤销幂等, 保留第一次的时间");
  const back = registerNode(rv.table, { pubkey: pk, owner: "wecom:zs", label: "mac" }, T0 + 20);
  assert.ok(!back.ok && back.code === "revoked", "撤销后同一把钥匙不能再接入");

  // 寻址: nodeId / label / 重名
  const pk2 = pubOf();
  const two = registerNode(t1, { pubkey: pk2, owner: "wecom:zs", label: "mac" }, T0);
  const t2 = two.ok ? two.table : t1;
  assert.equal(resolveNodeRef(t2, nodeIdOf(pk2)).ok, true);
  const amb = resolveNodeRef(t2, "mac");
  assert.ok(!amb.ok && amb.code === "ambiguous");
  assert.equal(resolveNodeRef(t2, "nope").ok, false);

  // 解析: 往返 / 坏记录丢弃 / 整体坏 = 不可写
  const round = parseNodes(JSON.parse(serializeNodes(rv.table)));
  assert.ok(round.ok && round.dropped === 0 && round.table.nodes[0]!.revokedAt === T0 + 10, "往返一致");
  const forged = parseNodes({ version: 1, nodes: [{ ...t1.nodes[0], nodeId: "n0000000000000000" }, t1.nodes[0], t1.nodes[0], { junk: 1 }] });
  assert.ok(forged.ok && forged.table.nodes.length === 1 && forged.dropped === 3, "nodeId 与公钥对不上 / 重复 / 缺字段都丢掉");
  assert.equal(parseNodes({ version: 2, nodes: [] }).ok, false);
  assert.equal(parseNodes([]).ok, false);
  ok("登记表: 自证明 id · 幂等 · 不改主人 · 撤销 · 寻址 · 解析");
}

// ── daemon 模块: 路由 + 落盘 ─────────────────────────────────────────────
type Res = { status: number; body: Record<string, unknown> };
const call = async (h: (...a: never[]) => unknown, body?: unknown, query = ""): Promise<Res> => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {}, socket: {} }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = { statusCode: 0, setHeader: () => undefined, end: (s: string) => { status = res.statusCode; text = s; } } as unknown as ServerResponse & { statusCode: number };
  await (h as unknown as (rq: IncomingMessage, rs: ServerResponse, u: URL) => Promise<void>)(req, res, new URL(`http://corps/x${query}`));
  return { status, body: JSON.parse(text) as Record<string, unknown> };
};

const dir = mkdtempSync(join(tmpdir(), "corps-node-attach-"));
try {
  const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, wrc: { allowFrom: ["user:zs"] }, daemon: { stateDir: dir, detailPublicBase: "http://hub:17891" } });
  let now = T0;
  let seed = 10;
  const mk = () => createNodeAttach({ cfg: () => cfg, log: pino({ level: "silent" }), now: () => now, rand: (n) => bytes(seed++, n) });
  const na = mk();
  const R = na.routes;
  assert.equal(na.hubId, daemonSourceOf(dir), "hubId = daemonSourceOf(stateDir)");

  assert.equal(na.allowed(zs), true);
  assert.equal(na.allowed(ls), false);
  const denied = na.issue(ls);
  assert.ok(!denied.ok && denied.status === 403, "不在 allowFrom 不签发");
  const c1 = na.issue(zs);
  assert.ok(c1.ok && c1.short.length === 10 && c1.expiresAt === T0 + CODE_TTL_MS);
  assert.match(c1.ok ? c1.text : "", /corps attach http:\/\/hub:17891/);
  assert.match(c1.ok ? c1.text : "", new RegExp(`corps attach http://hub:17891 [0-9A-Z]{5}-[0-9A-Z]{5}\\.${loadOrCreateHubKey(dir).fp}\``), "回执的码带中枢钥指纹 (与 svr 读同一个 hub-link-key)");

  const pk = pubOf();
  const bad = await call(R["POST /node/redeem"]!, { code: c1.ok ? c1.short : "", pubkey: "nope", label: "mac" });
  assert.equal(bad.status, 400, "钥匙不合形先拒, 不碰码");
  const r1 = await call(R["POST /node/redeem"]!, { code: c1.ok ? c1.short : "", pubkey: pk, label: "mac" });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.body, { ok: true, nodeId: nodeIdOf(pk), hubId: daemonSourceOf(dir), owner: "wecom:zs", label: "mac", fresh: true });
  const file = nodesFileOf(cfg);
  assert.equal(statSync(file).mode & 0o777, 0o600, "nodes.json 0600");
  const reuse = await call(R["POST /node/redeem"]!, { code: c1.ok ? c1.short : "", pubkey: pk, label: "mac" });
  assert.ok(reuse.status === 401 && reuse.body.code === "bad-code", "用过的码再兑 = 401");

  const c2 = na.issue(zs);
  const r2 = await call(R["POST /node/redeem"]!, { code: c2.ok ? c2.short : "", pubkey: pk, label: "renamed" });
  assert.ok(r2.status === 200 && r2.body.nodeId === nodeIdOf(pk) && r2.body.fresh === false && r2.body.label === "mac", "同公钥再兑换: 同一 nodeId, 不发第二条");
  assert.equal(na.nodes().length, 1);
  const r2b = await call(R["POST /node/redeem"]!, { code: c2.ok ? c2.short : "", pubkey: pubOf() });
  assert.equal(r2b.status, 401, "幂等兑换也照样作废了码");

  const c3 = na.issue(zs);
  now = T0 + CODE_TTL_MS + 1;
  const late = await call(R["POST /node/redeem"]!, { code: c3.ok ? c3.short : "", pubkey: pubOf() });
  assert.equal(late.status, 401, "过期");

  const key = await call(R["GET /node/key"]!, undefined, `?id=${nodeIdOf(pk)}`);
  assert.ok(key.status === 200 && key.body.pubkey === pk && key.body.owner === "wecom:zs");
  assert.equal((await call(R["GET /node/key"]!, undefined, "?id=n0000000000000000")).status, 404);
  const list = await call(R["GET /node/list"]!);
  assert.ok(list.status === 200 && (list.body.nodes as unknown[]).length === 1);

  const rv = await call(R["POST /node/revoke"]!, { node: "mac" });
  assert.ok(rv.status === 200 && rv.body.already === false && typeof (rv.body.node as Record<string, unknown>).revokedAt === "number", "按 label 撤销");
  const kr = await call(R["GET /node/key"]!, undefined, `?id=${nodeIdOf(pk)}`);
  assert.ok(kr.status === 403 && kr.body.code === "revoked", "revoke 后 key 查询回 revoked");
  assert.equal((await call(R["POST /node/revoke"]!, { node: nodeIdOf(pk) })).body.already, true, "撤销幂等");
  assert.equal((await call(R["POST /node/revoke"]!, { node: "nope" })).status, 404);
  const c4 = na.issue(zs);
  const again = await call(R["POST /node/redeem"]!, { code: c4.ok ? c4.short : "", pubkey: pk });
  assert.ok(again.status === 409 && again.body.code === "revoked", "撤销后同钥再兑换被拒");

  // 本机 POST /node/code {as}: 不经 IM 签发 → 给 as 那个人单聊知会一句; IM issue 不发 (人自己要的)
  {
    const told: Array<{ human: string; md: string }> = [];
    const naN = createNodeAttach({ cfg: () => cfg, log: pino({ level: "silent" }), now: () => now, rand: (n) => bytes(seed++, n), notify: (who, md) => { told.push({ human: who.human, md }); } });
    naN.issue(zs);
    assert.equal(told.length, 0, "IM /attach 签发不另发知会");
    const lc = await call(naN.routes["POST /node/code"]!, { as: "user:zs" });
    assert.equal(lc.status, 200);
    assert.equal(told.length, 1);
    assert.equal(told[0]!.human, "zs", "发给 as 那个人");
    assert.equal(told[0]!.md, LOCAL_CODE_NOTICE);
    assert.match(LOCAL_CODE_NOTICE, /本机为你签发了入网码 \(来源: 本机 \/node\/code.*corps node revoke/);
    const deniedCode = await call(naN.routes["POST /node/code"]!, { as: "user:ls" });
    assert.ok(deniedCode.status === 403 && told.length === 1, "签发被拒不发知会");
    ok("本机 /node/code 签发: 给被署名的人单聊知会");
  }

  // 重启 (重新读盘): 登记表还在, 码全作废
  const na2 = mk();
  assert.equal(na2.nodes().length, 1);
  assert.equal(na2.nodes()[0]!.revokedAt !== undefined, true);
  ok("daemon 路由: redeem / 幂等 / 0600 / key / list / revoke / 重启读盘");

  // 读不懂的登记表: 停用, 不覆盖
  writeFileSync(file, "{ not json");
  const na3 = mk();
  assert.equal((await call(na3.routes["GET /node/list"]!)).status, 503);
  const c5 = na3.issue(zs);
  assert.ok(!c5.ok && c5.status === 503);
  assert.equal(readFileSync(file, "utf8"), "{ not json", "原文件不动");
  ok("登记表读不懂 = 503 且不覆盖");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("node-attach: ok");
