// .me 代发授权 (2026-12-28 人: 「在用户所在群里代发前须有用户授权, 默认先给用户草稿确认; 可按 room 配置放开」):
//   A. 草稿行 / 已发行 的编解码可逆, 认得出不是草稿的行
//   B. 「发」的判据: 整句肯定才算, 「别发」「先别发」「发之前改一下」不算; 开头的 .me 点名剥掉
//   C. proxyVerdict: 名单为空 → draft; 免确认名单 / 通配 "*" → auto; 草稿 + 用户肯定句 → confirmed; 一稿一发; 改了字 / 别的 room / 别人的肯定 / 肯定在草稿之前 都不算
//   D. 代发气泡带「.me 代发」头标; 配置默认 ["*"] (全部免确认) 且是放权项 (card); 显式名单 / [] 收紧
import assert from "node:assert/strict";
import { draftText, isAffirm, meRoomId, meMark, PROXY_ALL, proxyHead, parseDraft, proxyBody, proxyVerdict, sentText } from "../src/daemon/me-room.js";
import { ConfigSchema } from "../src/shared/config.js";
import { resolve } from "../src/shared/config-meta.js";
import { say, room, H, W, uid } from "./room-fixture.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const USER = "feishu:ou_5062c052522f336e7b30bf1149610689";
const ME = W(uid(9));
const GROUP = "feishu:chat:oc_group";

// ── A ──
{
  const t = draftText("项目群", GROUP, "  周五前给你排期 \n第二行  ");
  assert.deepEqual(parseDraft(t), { room: GROUP, text: "周五前给你排期 \n第二行" });
  assert.deepEqual(parseDraft(draftText("名[带]括\n号", "topic:A/B", "x")), { room: "topic:A/B", text: "x" }, "label 里的括号 / 换行不破坏 room 解析");
  assert.equal(parseDraft("→ 项目群: 周五前给你排期"), undefined);
  assert.equal(parseDraft(sentText("r.1", "项目群", "x")), undefined, "已发行不是草稿");
  ok("A. 草稿行编解码可逆");
}

// ── B ──
{
  for (const t of ["发", "发吧", " 发! ", "ok", "OK。", "确认发送", "👍", ".me 发吧", "👮 me 可以", ".me, 好的"]) assert.equal(isAffirm(t), true, t);
  for (const t of ["别发", "先别发", "发之前改一下", "不要", "改短一点", "", ".me", "发给老板"]) assert.equal(isAffirm(t), false, t);
  ok("B. 只有整句肯定才算授权");
}

// ── C ──
{
  const meRoom = room(meRoomId(USER), [ME, H(USER)]);
  const draft = say(meRoom, { author: ME, text: draftText("项目群", GROUP, "排期周五"), origin: "tool" });
  // 草稿落下、用户还没表态
  assert.deepEqual(proxyVerdict(meRoom, USER, GROUP, "排期周五", []), { kind: "draft" });
  assert.deepEqual(proxyVerdict(undefined, USER, GROUP, "x", []), { kind: "draft" }, "me-room 都没有 → 先草稿");
  // 免确认名单: 精确 room id; 含通配项 "*" = 全部 (默认值); 名单收紧后名单外仍先草稿
  assert.deepEqual(proxyVerdict(undefined, USER, GROUP, "x", [GROUP]), { kind: "send", via: "auto" });
  assert.deepEqual(proxyVerdict(undefined, USER, GROUP, "x", ["feishu:chat:oc_other"]), { kind: "draft" }, "收紧: 名单外先草稿");
  assert.deepEqual(proxyVerdict(undefined, USER, GROUP, "x", ["feishu:chat:oc_other", PROXY_ALL]), { kind: "send", via: "auto" }, "通配 = 全部免确认");
  assert.deepEqual(proxyVerdict(undefined, USER, GROUP, "x", [PROXY_ALL]), { kind: "send", via: "auto" });
  // me 自己断言「用户同意了」写进行里不算 (作者必须是人)
  say(meRoom, { author: ME, text: "发", origin: "tool" });
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周五", []).kind, "draft");
  // 用户表态不是肯定 → 仍是草稿; 别人的肯定 → 不算
  say(meRoom, { author: H(USER), text: "改短一点", origin: "inbound" });
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周五", []).kind, "draft");
  say(meRoom, { author: H("someone-else"), text: "发", origin: "inbound" });
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周五", []).kind, "draft", "不是该用户本人的肯定不算");
  // 用户说发
  say(meRoom, { author: H(USER), text: ".me 发吧", origin: "inbound" });
  assert.deepEqual(proxyVerdict(meRoom, USER, GROUP, "  排期周五 ", []), { kind: "send", via: "confirmed", draft: draft.id });
  // 一稿一发
  say(meRoom, { author: ME, text: sentText(draft.id, "项目群", "排期周五"), origin: "tool" });
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周五", []).kind, "draft", "发过一次的草稿不能再用");
  // 改了字 / 换 room 都要重新确认
  const d2 = say(meRoom, { author: ME, text: draftText("项目群", GROUP, "排期周六"), origin: "tool" });
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周六", []).kind, "draft", "肯定在草稿之前的不算 (它批的是旧稿)");
  say(meRoom, { author: H(USER), text: "发", origin: "inbound" });
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周六", []).kind, "send");
  assert.equal(proxyVerdict(meRoom, USER, GROUP, "排期周六 (改)", []).kind, "draft", "批的是这段文字, 改了就不是");
  assert.equal(proxyVerdict(meRoom, USER, "feishu:chat:oc_other", "排期周六", []).kind, "draft", "批的是这个 room");
  void d2;
  ok("C. 授权只认账本: 草稿 + 用户本人之后的肯定句, 一稿一发, 文字 / room 必须一致");
}

// ── D ──
{
  const body = proxyBody("  你好 ");
  assert.ok(body.startsWith(proxyHead() + " 你好"), "头标在最前: " + body);
  assert.ok(body.endsWith("\n\n" + meMark()));
  assert.equal(body, "（.me 代发） 你好\n\n（独立对话 · 非本人原话）", "plain / 企微: 全角括号");
  assert.equal(proxyBody("你好", "wecom"), body.replace(" 你好", " 你好"), "企微 = 括号版");
  assert.equal(proxyBody("你好", "lark"), "_（.me 代发）_ 你好\n\n_（独立对话 · 非本人原话）_", "飞书: 斜体 + 全角括号, 头标与尾注同一样式");
  const cfg = ConfigSchema.parse({});
  assert.deepEqual(cfg.me.proxyRooms, [PROXY_ALL], "默认 [\"*\"]: 用户能发言的全部 room 免确认 (放大权限的默认值)");
  assert.deepEqual(ConfigSchema.parse({ me: { proxyRooms: [] } }).me.proxyRooms, [], "显式 [] = 回到先草稿");
  assert.deepEqual(ConfigSchema.parse({ me: { proxyRooms: ["feishu:chat:oc_a"] } }).me.proxyRooms, ["feishu:chat:oc_a"], "已写过的名单按显式收紧, 不被默认值放大");
  assert.equal(proxyVerdict(undefined, USER, GROUP, "x", cfg.me.proxyRooms).kind, "send", "默认配置下直接发");
  assert.equal(proxyVerdict(undefined, USER, GROUP, "x", ConfigSchema.parse({ me: { proxyRooms: [] } }).me.proxyRooms).kind, "draft");
  const r = resolve(ConfigSchema, ["me", "proxyRooms"]);
  assert.equal(r?.gate, "card", "放权项要人点卡");
  assert.equal(r?.apply, "hot");
  ok("D. 头标 / 配置默认全部免确认且走卡");
}
console.log("me-proxy: ok");
