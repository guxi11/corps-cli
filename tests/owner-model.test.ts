// 阶段 1 主人模型 (docs/design/multi-deploy-cochannel.md §7.10): 纯核判定 + 审批链路集成 (假 CardPort, 真 makeApproveHandler / makeApprovalActionHandler)。
//   1. ownerOf 推导: 显式 / 单聊推导 (含 .me / 飞书 / 命名账号 / 微信) / parent 链 / 环 / 深度上限 / 无主; 出生盖章
//   2. 运营者 / owners.enforce: auto (1 人不生效 · 同命名空间 2 人生效 · 群 id 不算人 · 跨传输命名空间不合并计) / on / off
//   3. 点击闸 (纯): 有主 → 主人或运营者; 无主 → 运营者, 没有运营者 = 现状; 未生效 = 现状
//   4. 窗口键 / sweep / 「总是」: 按人分桶, A 的窗口扫不到 B 的卡
//   5. 驱动他人成员 (打断 / fork / set_model / handoff / room host): 自己 / parent 上游 / 同主人 / 无主目标放行, A 的成员对 B 的成员拒
//   6. IM 命令 (/use /sessions /kill /new /stop) · 准入闸 · `.me-<id>` · 身份自报 (relay 头优先)
//   7. 集成: makeApproveHandler 发卡去主人单聊 / 投不进回落原去处 / 点击闸 / allow_window 不串人 / 未生效与现状一致
// 运行: npx tsx tests/owner-model.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema, type Config } from "../src/shared/config.js";
import type { Card, CardAction, OutMsg, SendResult } from "../src/shared/transport.js";
import {
  allowedPeople, bindingAdmits, cardDestOf, clickAllowed, dmOfPrincipal, dmOwnerOf, driveRefusal, imTouchRefusal, isOperator, isUpstreamOf, mayWriteAlways,
  meNameRefusal, operatorOnlyRefusal, operatorsOf, ownerOf, ownerOfWindowKey, ownersEnforced, peopleByNamespace, stampOwner, windowKeyOf, type OwnerRec,
} from "../src/shared/owner-model.js";
import { claimedTargetRefusal, relayIdentOf, scrubIdentity } from "../src/shared/self-identity.js";
import { daemonRequest } from "../src/shared/daemon-client.js";
import { readBody } from "../src/daemon/http.js";
import { bindOwnerView, makeOwnerView, windowKeyForTarget } from "../src/daemon/owners.js";
import { principalOf } from "../src/shared/principal.js";
import type { WizardStore } from "../src/daemon/wizard.js";
import { makeApprovalActionHandler, makeApproveHandler } from "../src/daemon/approval.js";
import { makeClickGuard, type CardPort } from "../src/daemon/card-port.js";
import { createPending, drainForReload, resolvePendingsByChat } from "../src/daemon/pending.js";
import { autoWindowRemainingMs, clearAutoWindow, isAutoWindowActive, setAutoWindow } from "../src/daemon/session-cache.js";

const log = pino({ level: "silent" });
const recs = (m: Record<string, OwnerRec>) => (t: string): OwnerRec | undefined => m[t];

// ── 1. ownerOf ───────────────────────────────────────────────────────────────
{
  const R = recs({
    "chat:g#a1": { owner: "wecom:alice" },
    "chat:g#a2": { parent: "chat:g#a1" },                 // 沿 parent 继承
    "chat:g#a3": { parent: "chat:g#a2" },                 // 两层
    "chat:g#steward": {},                                  // 群管家: 无主
    "chat:g#kid": { parent: "chat:g#steward" },           // 无主 parent 的孩子仍无主
    "chat:g#loopA": { parent: "chat:g#loopB" }, "chat:g#loopB": { parent: "chat:g#loopA" },
    "chat:g#raw": { owner: "alice" },                      // 手写的裸 id 读时归一
    "user:bob#me": {},
    "chat:g#fromme": { parent: "user:bob#me" },
  });
  assert.equal(ownerOf("chat:g#a1", R), "wecom:alice", "显式");
  assert.equal(ownerOf("chat:g#a2", R), "wecom:alice", "parent 链");
  assert.equal(ownerOf("chat:g#a3", R), "wecom:alice", "两层 parent 链");
  assert.equal(ownerOf("chat:g#steward", R), undefined, "群管家无主");
  assert.equal(ownerOf("chat:g", R), undefined, "群默认会话无主");
  assert.equal(ownerOf("chat:g#kid", R), undefined, "无主 parent 的孩子无主");
  assert.equal(ownerOf("chat:g#loopA", R), undefined, "环不死循环, 判无主");
  assert.equal(ownerOf("chat:g#raw", R), "wecom:alice", "显式 owner 读时过 principalOf");
  assert.equal(ownerOf("user:bob", R), "wecom:bob", "单聊推导");
  assert.equal(ownerOf("user:bob#me", R), "wecom:bob", ".me 的主人是那个人");
  assert.equal(ownerOf("chat:g#fromme", R), "wecom:bob", "单聊成员的孩子归他");
  assert.equal(ownerOf("feishu:user:ou_x#w1", R), "feishu:ou_x", "飞书单聊");
  assert.equal(ownerOf("wecom@b2:user:zed", R), "wecom@b2:zed", "命名账号单聊");
  assert.equal(ownerOf("chat:wx_abc", R), "weixin:wx_abc", "微信一人一个 chat:wx_");
  assert.equal(ownerOf("chat:wrGroup", R), undefined, "企微群不是人");
  assert.equal(ownerOf("nonexistent#x", R), undefined, "没有记录 = 无主");
  // 显式压过单聊推导
  assert.equal(ownerOf("user:bob#w", recs({ "user:bob#w": { owner: "wecom:alice" } })), "wecom:alice");
  // 深度上限: 链长 > 上限也不爆栈, 超限判无主
  const chain: Record<string, OwnerRec> = { "t0": { owner: "wecom:deep" } };
  for (let i = 1; i <= 12; i++) chain[`t${i}`] = { parent: `t${i - 1}` };
  assert.equal(ownerOf("t3", recs(chain)), "wecom:deep");
  assert.equal(ownerOf("t12", recs(chain)), undefined, "超过深度上限 = 无主 (容忍手改的怪链)");

  assert.equal(isUpstreamOf("chat:g#a1", "chat:g#a3", R), true, "上游 (不止直接 parent)");
  assert.equal(isUpstreamOf("chat:g#a3", "chat:g#a1", R), false);
  assert.equal(isUpstreamOf("chat:g#a1", "chat:g#loopA", R), false);
  assert.equal(isUpstreamOf("chat:g#loopB", "chat:g#loopA", R), true, "环里的 parent 仍是 parent, 且不死循环");

  assert.equal(stampOwner("wecom:alice", "wecom:bob"), "wecom:alice", "parent 有主: 继承, 不看提问者");
  assert.equal(stampOwner(undefined, "wecom:bob"), "wecom:bob", "parent 无主: 谁要的它归谁");
  assert.equal(stampOwner(undefined, undefined), undefined);
  assert.equal(dmOwnerOf("chat:wrX#slot"), undefined);
  console.log("  ✓ ownerOf: 显式 / 单聊推导 / parent 链 / 环 / 深度上限 / 无主; 出生盖章");
}

// ── 2. 运营者 / enforce ──────────────────────────────────────────────────────
const cfgOf = (o: { allowFrom?: string[]; approvers?: string[]; defaultChat?: string; enforce?: "auto" | "on" | "off"; feishu?: string[]; account?: string[] } = {}): Config =>
  ConfigSchema.parse({
    bot: { botId: "t", secret: "t" }, defaultChat: o.defaultChat ?? "", wrc: { allowFrom: o.allowFrom ?? [] },
    approval: { approvers: o.approvers ?? [], mode: "all", matcher: ".*", batchCoalesceMs: 0, longPollSec: 30 },
    ...(o.enforce ? { owners: { enforce: o.enforce } } : {}),
    ...(o.feishu || o.account ? { transports: {
      ...(o.feishu ? { feishu: { appId: "a", appSecret: "s", allowFrom: o.feishu } } : {}),
      ...(o.account ? { accounts: { sales: { kind: "wecom", botId: "b2", secret: "s2", allowFrom: o.account } } } : {}),
    } } : {}),
    daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "owners-")), "state") },
  });
{
  assert.equal(ownersEnforced(cfgOf()), false, "没有人: 不生效");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice"] })), false, "1 个人: 不生效 (单人部署零变化)");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice", "alice", "wecom:alice"] })), false, "同一个人的三种写法还是 1 个人");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice", "user:bob"] })), true, "2 个人: 生效");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["chat:wrG1", "chat:wrG2", "user:alice"] })), false, "群 id 不算人");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["chat:wrG1", "chat:wrG2"] })), false, "只有群 id: 不生效 (靠群放人的部署要显式 on)");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["chat:wrG1"], enforce: "on" })), true, "显式 on");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice", "user:bob"], enforce: "off" })), false, "显式 off");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice"], feishu: ["feishu:ou_1"] })), false, "跨传输不合并计: 企微 1 + 飞书 1 (可能是同一个人)");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice"], account: ["wecom@sales:alice"] })), false, "企微 alice + 命名账号 alice: 不同命名空间, 不生效");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice"], account: ["wecom@sales:zed", "wecom@sales:amy"] })), true, "命名账号里 2 人: 生效");
  assert.equal(ownersEnforced(cfgOf({ feishu: ["feishu:ou_1", "feishu:user:ou_2"] })), true, "飞书两人: 生效");
  assert.equal(ownersEnforced(cfgOf({ allowFrom: ["user:alice", "feishu:ou_1"] })), false, "全局 allowFrom 里企微 1 + 飞书 1: 不生效");
  assert.deepEqual([...peopleByNamespace(["wecom:a", "wecom:b", "feishu:ou_1", "wecom@b2:a", "wecom:a"])], [["wecom", 2], ["feishu", 1], ["wecom@b2", 1]]);
  assert.deepEqual(allowedPeople(cfgOf({ allowFrom: ["user:alice", "chat:wrG", "feishu:ou_1"] })).sort(), ["feishu:ou_1", "wecom:alice"]);
  // 热: 同一个 cfg 对象改了 allowFrom / enforce, 下一次判定就变
  const hot = cfgOf({ allowFrom: ["user:alice"] });
  assert.equal(ownersEnforced(hot), false);
  hot.wrc.allowFrom.push("user:bob");
  assert.equal(ownersEnforced(hot), true, "每次现读");
  hot.owners.enforce = "off";
  assert.equal(ownersEnforced(hot), false);

  // 运营者
  assert.deepEqual(operatorsOf(cfgOf({ approvers: ["user:op", "feishu:ou_9", "chat:wrG"] })), ["wecom:op", "feishu:ou_9"], "approvers 归一, 群 id 不算人");
  assert.deepEqual(operatorsOf(cfgOf({ defaultChat: "user:boss" })), ["wecom:boss"], "approvers 空: 取 defaultChat 指向的那个人");
  assert.deepEqual(operatorsOf(cfgOf({ defaultChat: "chat:wrG" })), [], "defaultChat 是群: 没有运营者");
  assert.deepEqual(operatorsOf(cfgOf({ allowFrom: ["user:alice", "user:bob"] })), [], "不取 allowFrom (那是准入不是权力)");
  assert.equal(isOperator(cfgOf({ approvers: ["user:op"] }), "op"), true);
  assert.equal(isOperator(cfgOf({ approvers: ["user:op"] }), "alice"), false);
  console.log("  ✓ owners.enforce auto: 1 人不生效 / 2 人生效 / 群 id 不算人 / on · off / 热; 运营者取 approvers → defaultChat");
}

// ── 3. 点击闸 (纯) ───────────────────────────────────────────────────────────
{
  const base = { operators: ["wecom:op"], approvers: ["user:op"] };
  // 生效 + 有主: 主人或运营者
  assert.equal(clickAllowed({ ...base, enforced: true, owner: "wecom:bob", actor: "bob" }), true, "B 自己能点 B 成员的卡");
  assert.equal(clickAllowed({ ...base, enforced: true, owner: "wecom:bob", actor: "alice" }), false, "A 点不了 B 成员的卡");
  assert.equal(clickAllowed({ ...base, enforced: true, owner: "wecom:bob", actor: "op" }), true, "运营者能点");
  assert.equal(clickAllowed({ ...base, enforced: true, owner: "wecom:bob", actor: "" }), false);
  // 生效 + 无主: 只运营者
  assert.equal(clickAllowed({ ...base, enforced: true, actor: "op" }), true);
  assert.equal(clickAllowed({ ...base, enforced: true, actor: "alice" }), false, "无主卡只认运营者");
  // 生效 + 无主 + 没有运营者 = 现状 (approvers 规则: 空 = 不限)
  assert.equal(clickAllowed({ enforced: true, operators: [], approvers: [], actor: "anyone" }), true);
  assert.equal(clickAllowed({ enforced: true, operators: [], approvers: ["chat:wrG"], actor: "anyone" }), true);
  // 未生效: 与改前逐字一致 (不看 owner)
  assert.equal(clickAllowed({ ...base, enforced: false, owner: "wecom:bob", actor: "alice" }), false, "未生效: approvers 规则 (alice 不在名单)");
  assert.equal(clickAllowed({ enforced: false, owner: "wecom:bob", operators: [], approvers: [], actor: "alice" }), true, "未生效 + 不配名单 = 谁都能点 (现状)");
  assert.equal(clickAllowed({ enforced: false, owner: "wecom:bob", operators: [], approvers: ["user:alice"], actor: "alice" }), true);
  // 点击人的写法归一: 飞书 / 命名账号
  assert.equal(clickAllowed({ enforced: true, owner: "feishu:ou_b", operators: [], approvers: [], actor: "feishu:ou_b" }), true);
  assert.equal(clickAllowed({ enforced: true, owner: "feishu:ou_b", operators: [], approvers: [], actor: "feishu:ou_a" }), false);
  console.log("  ✓ 点击闸(纯): A 点 B 的卡被拒 / B 自己与运营者能点 / 无主只运营者 / 没有运营者=现状 / 未生效=现状");
}

// ── 4. 窗口键 / sweep / 总是 ─────────────────────────────────────────────────
{
  assert.equal(windowKeyOf(true, "wecom:alice", "user:alice#a1"), "owner:wecom:alice", "有主: 按人");
  assert.equal(windowKeyOf(true, undefined, "chat:g#steward"), "chat:g#steward", "无主: 按群 (现状)");
  assert.equal(windowKeyOf(false, "wecom:alice", "chat:g#a1"), "chat:g#a1", "未生效: 按群 (现状)");
  assert.equal(ownerOfWindowKey("owner:wecom:alice"), "wecom:alice");
  assert.equal(ownerOfWindowKey("chat:g"), undefined);
  assert.equal(dmOfPrincipal("wecom:alice"), "user:alice");
  assert.equal(dmOfPrincipal("feishu:ou_x"), "feishu:user:ou_x");
  assert.equal(dmOfPrincipal("wecom@b2:zed"), "wecom@b2:user:zed");
  assert.equal(dmOfPrincipal("weixin:wx_a"), "chat:wx_a");
  assert.equal(cardDestOf(true, "wecom:alice", "chat:g#a1", dmOfPrincipal), "user:alice#a1", "卡去主人单聊, 保留 #slot");
  assert.equal(cardDestOf(true, "wecom:alice", "chat:g", dmOfPrincipal), "user:alice");
  assert.equal(cardDestOf(true, undefined, "chat:g#steward", dmOfPrincipal), "chat:g#steward", "无主: 原去处");
  assert.equal(cardDestOf(false, "wecom:alice", "chat:g#a1", dmOfPrincipal), "chat:g#a1", "未生效: 原去处");

  // 窗口: A 开窗后 B 的键不被短路
  clearAutoWindow();
  setAutoWindow("owner:wecom:alice", 60_000);
  assert.equal(isAutoWindowActive("owner:wecom:alice"), true);
  assert.equal(isAutoWindowActive("owner:wecom:bob"), false, "A 开的窗口不放行 B 成员的新卡");
  assert.ok(autoWindowRemainingMs("owner:wecom:alice") > 0);
  clearAutoWindow("owner:wecom:alice");
  assert.equal(isAutoWindowActive("owner:wecom:alice"), false);

  // sweep: 按窗口桶, 只放行同主人 / 非 forceSingle
  const mk = (windowKey: string | undefined, chatKey: string, extra: Record<string, unknown> = {}) => {
    const { reqId, promise } = createPending({ meta: { kind: "approval", createdAt: Date.now(), toolName: "Bash", chatKey, ...(windowKey ? { windowKey } : {}), ...extra }, timeoutMs: 60_000 });
    let v = "pending"; promise.then((d) => { v = String(d); }, () => { v = "rejected"; });
    return { reqId, v: () => v };
  };
  const a1 = mk("owner:wecom:alice", "user:alice#a1");
  const a2 = mk("owner:wecom:alice", "user:alice#a2");
  const aSingle = mk("owner:wecom:alice", "user:alice#a1", { forceSingle: true });
  const b1 = mk("owner:wecom:bob", "user:bob#b1");
  const grp = mk(undefined, "chat:g#steward");           // 无主 / 未生效的老形态: 按群
  const opener = mk("owner:wecom:alice", "user:alice#a1");
  const swept = resolvePendingsByChat("owner:wecom:alice", "allow_window", opener.reqId);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(swept.map((s) => s.reqId).sort(), [a1.reqId, a2.reqId].sort(), "只扫同主人的非必发卡");
  assert.equal(a1.v(), "allow_window"); assert.equal(a2.v(), "allow_window");
  assert.equal(b1.v(), "pending", "sweep 不放行 B 的待批卡");
  assert.equal(grp.v(), "pending", "sweep 不放行无主 (按群) 的卡");
  assert.equal(aSingle.v(), "pending", "forceSingle 不被 sweep");
  // 按群的老路径仍按 chatKey 的 base 扫 (未生效 / 无主 = 现状)
  const g2 = mk(undefined, "chat:g#w2");
  const swept2 = resolvePendingsByChat("chat:g#steward", "allow_window");
  assert.deepEqual(swept2.map((s) => s.reqId).sort(), [grp.reqId, g2.reqId].sort(), "按群: 同 chat 不同 #slot 一并扫 (现状)");
  assert.equal(b1.v(), "pending");
  drainForReload();

  // 「总是」写全局规则: 生效时只运营者
  assert.equal(mayWriteAlways(true, "alice", ["wecom:op"]), false, "非运营者点「总是」降为一次 allow");
  assert.equal(mayWriteAlways(true, "op", ["wecom:op"]), true);
  assert.equal(mayWriteAlways(true, undefined, ["wecom:op"]), false);
  assert.equal(mayWriteAlways(false, "alice", []), true, "未生效: 现状");
  console.log("  ✓ allow_window: 按人键 / A 的窗口不放行 B / sweep 只扫同主人且非必发卡 / 无主按群=现状 / 总是只运营者");
}

// ── 5. 驱动他人成员 ──────────────────────────────────────────────────────────
{
  const cfg = cfgOf({ allowFrom: ["user:alice", "user:bob"], approvers: ["user:op"] });
  const store = {
    "chat:g#a1": { target: "chat:g#a1", name: "alice-w", owner: "wecom:alice" },
    "chat:g#a2": { target: "chat:g#a2", name: "alice-w2", owner: "wecom:alice" },
    "chat:g#a1kid": { target: "chat:g#a1kid", name: "kid", parent: "chat:g#a1" },
    "chat:g#b1": { target: "chat:g#b1", name: "bob-w", owner: "wecom:bob" },
    "chat:g#steward": { target: "chat:g#steward", name: "steward" },
    "chat:g#orphan": { target: "chat:g#orphan", name: "orphan" },
  } as Record<string, { target: string; name: string; owner?: string; parent?: string }>;
  const view = makeOwnerView(cfg, () => ({ get: (t: string) => store[t] }) as unknown as WizardStore);
  assert.equal(view.enforced(), true);
  const refusal = (self: string, target: string): string => driveRefusal({
    enforced: view.enforced(), self, target, selfOwner: view.ownerOf(self), targetOwner: view.ownerOf(target), upstream: view.isUpstreamOf(self, target), targetName: view.nameOf(target),
  });
  assert.match(refusal("chat:g#a1", "chat:g#b1"), /这是 \.bob-w 的成员 \(主人 wecom:bob\)/, "A 的成员对 B 的成员 403, 写明主人");
  assert.equal(refusal("chat:g#b1", "chat:g#a1") !== "", true);
  assert.equal(refusal("chat:g#a1", "chat:g#a2"), "", "同主人放行");
  assert.equal(refusal("chat:g#a1", "chat:g#a1kid"), "", "parent 上游放行");
  assert.equal(refusal("chat:g#a1kid", "chat:g#a1") !== "", false, "孩子驱动 parent: 同主人 (继承) 放行");
  assert.equal(refusal("chat:g#a1", "chat:g#a1"), "", "自己");
  assert.equal(refusal("chat:g#a1", "chat:g#steward"), "", "无主目标放行");
  assert.equal(refusal("chat:g#a1", "chat:g#orphan"), "", "无主目标放行");
  assert.equal(refusal("chat:g#steward", "chat:g#b1") !== "", true, "无主调用者不继承运营者特权: 群管家不能随便驱动有主成员");
  assert.equal(refusal("chat:g#steward", "chat:g#orphan"), "", "无主对无主放行");
  // 同一份判定, 未生效时全放行
  const off = (self: string, target: string): string => driveRefusal({ enforced: false, self, target, selfOwner: view.ownerOf(self), targetOwner: view.ownerOf(target), upstream: false, targetName: "x" });
  assert.equal(off("chat:g#a1", "chat:g#b1"), "", "未生效 = 现状 (不限)");
  // room host 打断: 复用同一判定 (upstream=false), host 只能打断同主人或无主
  const hostOk = (host: string, target: string): boolean => refusal(host, target) === "" || host === target;
  assert.equal(hostOk("chat:g#a1", "chat:g#b1"), false);
  assert.equal(hostOk("chat:g#a1", "chat:g#orphan"), true);
  console.log("  ✓ 驱动他人成员: A 的成员对 B 的成员 403 · parent / 同主人 / 无主目标 / 自己放行 · 无主调用者无特权 · 未生效=现状");
}

// ── 6. IM 命令 / 准入闸 / .me-<id> / 身份自报 ────────────────────────────────
{
  const ops = ["wecom:op"];
  const touch = (speaker: string, owner: string | undefined, enforced = true): string => imTouchRefusal({ enforced, owner, speaker, operators: ops, targetName: "bw" });
  assert.match(touch("alice", "wecom:bob"), /这是 \.bw 的成员 \(主人 wecom:bob\)/, "/kill /new /stop 别人的成员 → 拒并写明主人");
  assert.equal(touch("bob", "wecom:bob"), "", "主人自己");
  assert.equal(touch("op", "wecom:bob"), "", "运营者");
  assert.equal(touch("alice", undefined), "", "无主目标放行");
  assert.equal(touch("alice", "wecom:bob", false), "", "未生效 = 现状");
  const only = (speaker: string, enforced = true): string => operatorOnlyRefusal({ enforced, speaker, operators: ops, what: "/use" });
  assert.match(only("alice"), /只有运营者/, "/use /sessions 只运营者");
  assert.equal(only("op"), "");
  assert.equal(only("alice", false), "", "未生效 = 现状");
  assert.match(operatorOnlyRefusal({ enforced: true, speaker: "op", operators: [], what: "/use" }), /只有运营者/, "没有运营者 = 谁也不行");
  // 准入闸: 群目标不再靠绑定放人, 单聊照旧
  assert.equal(bindingAdmits(true, "chat:wrG#slot"), false, "生效: 群目标有绑定也不放人");
  assert.equal(bindingAdmits(true, "user:alice"), true, "单聊照旧");
  assert.equal(bindingAdmits(true, "chat:wx_abc"), true, "微信一人一个 chat:wx_ 是单聊, 照旧");
  assert.equal(bindingAdmits(true, "feishu:chat:oc_1"), false, "飞书群同理");
  assert.equal(bindingAdmits(true, "topic:T1/P1"), false, "企微频道帖也按群处理");
  assert.equal(bindingAdmits(true, "feishu:thread:oc_1/om_2"), false, "飞书话题 room 也按群处理");
  assert.equal(bindingAdmits(true, "feishu@sales:thread:oc_1/om_2"), false, "命名飞书账号的话题同理");
  assert.equal(bindingAdmits(true, "slack:chat:C1"), false, "Slack 群同理");
  assert.equal(bindingAdmits(true, "feishu:user:ou_x"), true, "飞书单聊照旧");
  assert.equal(bindingAdmits(false, "topic:T1/P1"), true, "未生效 = 现状");
  assert.equal(bindingAdmits(false, "chat:wrG"), true, "未生效 = 现状");
  // .me-<id>
  assert.equal(meNameRefusal({ kind: "me", meOwner: dmOwnerOf("user:alice#me"), speaker: "alice" }), "", "自己的 .me");
  assert.match(meNameRefusal({ kind: "me", meOwner: dmOwnerOf("user:alice#me"), speaker: "bob" }), /只能由本人点名/, "B 点名 .me-alice → 拒");
  assert.equal(meNameRefusal({ kind: "worker", meOwner: undefined, speaker: "bob" }), "", "非 me 不管");
  assert.equal(meNameRefusal({ kind: "me", meOwner: "feishu:ou_a", speaker: "feishu:ou_a" }), "");
  assert.match(meNameRefusal({ kind: "me", meOwner: "feishu:ou_a", speaker: "ou_a" }), /本人/, "不同命名空间不是同一个人");

  // 身份自报: relay 头在时忽略体里的 target / sessionId / tmuxPane
  const hdr = (h: Record<string, string>) => relayIdentOf((n) => h[n]);
  assert.deepEqual(hdr({ "x-corps-pane": "%7", "x-corps-session": "sid1" }), { tmuxPane: "%7", sessionId: "sid1" });
  assert.deepEqual(hdr({ "x-wezard-pane": "%7" }), { tmuxPane: "%7" }, "旧代头同认");
  assert.equal(hdr({}), undefined);
  assert.equal(hdr({ "x-corps-pane": "${CORPS_PANE}" }), undefined, "没展开的模板不算身份");
  assert.deepEqual(scrubIdentity({ target: "victim", sessionId: "x", tmuxPane: "%9", text: "hi" }, { tmuxPane: "%7" }), { text: "hi", tmuxPane: "%7" }, "头里没有的 sessionId 也清掉, 不留体里的");
  assert.deepEqual(scrubIdentity({ target: "t", text: "hi" }, undefined), { target: "t", text: "hi" }, "没带头 (corps.sh / hook 等本机 CLI) 原样");
  assert.deepEqual(scrubIdentity([1, 2], { tmuxPane: "%1" }), [1, 2], "非对象体不动 (JSON-RPC 批量)");
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.deepEqual(scrubIdentity(rpc, { tmuxPane: "%1" }), rpc, "体里本来没有身份字段 (如 /mcp 的 JSON-RPC 报文): 不加键, 否则 MCP SDK 严格校验会 -32700");
  // 真走 readBody (daemon/http.ts)
  const srv = createServer((req, res) => { void readBody(req).then((b) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(b)); }); });
  const sock = join(mkdtempSync(join(tmpdir(), "owners-sock-")), "s.sock");
  await new Promise<void>((r) => srv.listen(sock, r));
  const withHdr = await daemonRequest("POST", "/x", { socketPath: sock, headers: { "x-corps-pane": "%7" }, body: { target: "chat:g#victim", text: "hi" }, timeoutMs: 5000 });
  assert.deepEqual(withHdr.json, { text: "hi", tmuxPane: "%7" }, "带 pane 头: 体里的 target 被丢");
  const rpcHdr = await daemonRequest("POST", "/x", { socketPath: sock, headers: { "x-corps-pane": "%7" }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, timeoutMs: 5000 });
  assert.deepEqual(rpcHdr.json, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "relay 的 /mcp JSON-RPC 报文过 readBody 一字不改");
  const noHdr = await daemonRequest("POST", "/x", { socketPath: sock, body: { target: "chat:g#me", text: "hi" }, timeoutMs: 5000 });
  assert.deepEqual(noHdr.json, { target: "chat:g#me", text: "hi" }, "没带头: 本机 CLI 的 body.target 照旧");
  await new Promise<void>((r) => srv.close(() => r()));
  console.log("  ✓ IM /use /sessions 只运营者 · /kill /new /stop 目标有主拒 · 准入闸群不靠绑定 · .me-<id> 他人拒 · relay 头优先于体内自报");
}

// ── 7. 集成: 真 makeApproveHandler + makeApprovalActionHandler (假 CardPort) ──
interface Sent { room: string; card: Card }
const fakePort = (failRooms: string[] = []): CardPort & { sent: Sent[]; replies: OutMsg[]; updates: Card[] } => {
  const rec = { sent: [] as Sent[], replies: [] as OutMsg[], updates: [] as Card[] };
  const ok: SendResult = { ok: true };
  return Object.assign(rec, {
    sendCard: async (room: string, card: Card): Promise<SendResult> => {
      if (failRooms.includes(room)) return { ok: false, reason: "errcode=93006 user never chatted", retryable: false };
      rec.sent.push({ room, card });
      return ok;
    },
    send: async () => ok,
    updateCard: async (_on: CardAction, card: Card) => { rec.updates.push(card); return true; },
    replyAt: async (_on: CardAction, m: OutMsg) => { rec.replies.push(m); return ok; },
    reachable: () => true,
  });
};
const action = (card: string, key: string, actor: string): CardAction => ({
  transport: "wecom", card, key, selections: [], actor, at: Date.now(), addr: { kind: "direct", chat: actor }, handle: { transport: "wecom", data: {} },
});
const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 15));
  assert.ok(cond(), what);
};
const post = (sock: string, body: unknown): Promise<{ decision: string; reason?: string }> =>
  daemonRequest("POST", "/approve", { socketPath: sock, body, timeoutMs: 20_000 }).then((r) => r.json as { decision: string; reason?: string });

const members: Record<string, { target: string; name: string; owner?: string; parent?: string }> = {
  "chat:g#a1": { target: "chat:g#a1", name: "aw", owner: "wecom:alice" },
  "chat:g#b1": { target: "chat:g#b1", name: "bw", owner: "wecom:bob" },
  "chat:g#steward": { target: "chat:g#steward", name: "steward" },
};
const session: Record<string, string> = { sA: "chat:g#a1", sA2: "chat:g#a1", sB: "chat:g#b1", sS: "chat:g#steward" };
const boot = async (cfg: Config, port: CardPort) => {
  bindOwnerView(makeOwnerView(cfg, () => ({ get: (t: string) => members[t] }) as unknown as WizardStore));
  const handler = makeApproveHandler({ cfg, log, cards: port, getMirrorTarget: (sid) => session[sid], sleep: async () => undefined });
  const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
  const sock = join(mkdtempSync(join(tmpdir(), "owners-approve-")), "a.sock");
  await new Promise<void>((r) => server.listen(sock, r));
  return { sock, act: makeApprovalActionHandler({ cards: port, log, cfg }), close: () => new Promise<void>((r) => server.close(() => r())) };
};
const bash = (sid: string, cmd: string) => ({ session_id: sid, cwd: "/w", tool_name: "Bash", tool_input: { command: cmd } });

{
  // 生效: alice / bob 两个人, 运营者 op
  clearAutoWindow();
  const cfg = cfgOf({ allowFrom: ["user:alice", "user:bob"], approvers: ["user:op"], defaultChat: "user:op" });
  const port = fakePort();
  const { sock, act, close } = await boot(cfg, port);

  // A 的成员出卡 → 去 alice 的单聊 (不是群)
  const pa = post(sock, bash("sA", "make build"));
  await until(() => port.sent.length === 1, "A 成员的卡发出");
  assert.equal(port.sent[0]!.room, "user:alice", "卡只发主人单聊");
  const ca = port.sent[0]!.card.id;
  // B 的成员同时出卡 → 去 bob 的单聊 (A 还没点, 此刻没有任何窗口)
  const pb = post(sock, bash("sB", "make test"));
  let pbDone = false;
  void pb.then(() => { pbDone = true; });
  await until(() => port.sent.length === 2, "B 成员的卡发出");
  assert.equal(port.sent[1]!.room, "user:bob");
  const cb = port.sent[1]!.card.id;

  // A 点 B 成员的卡 → 被拒, 卡不变, 点击人收到「不是主人」
  await act(action(cb, `${cb}|allow`, "alice"));
  assert.equal(port.updates.length, 0, "A 点 B 的卡: 卡不变");
  assert.match(String(port.replies.at(-1)?.md), /不是这张卡所属成员的主人/);
  // A 在自己的卡上开 ⏱ 窗口 → 窗口按人: 键 owner:wecom:alice; B 的待批卡不被 sweep
  await act(action(ca, `${ca}|allow_window`, "alice"));
  assert.equal((await pa).decision, "allow", "A 点自己成员的卡生效");
  assert.equal(isAutoWindowActive("owner:wecom:alice"), true, "窗口键是按人的");
  assert.equal(isAutoWindowActive("owner:wecom:bob"), false);
  assert.equal(isAutoWindowActive("chat:g"), false, "不再按群开窗");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pbDone, false, "A 开窗的 sweep 没有放行 B 成员已挂着的待批卡");
  // A 窗口内再来 A 成员的请求 → 短路放行 (不再发卡)
  const sentBefore = port.sent.length;
  assert.equal((await post(sock, bash("sA2", "make lint"))).decision, "allow", "A 窗口内 A 的新请求被窗口放行");
  assert.equal(port.sent.length, sentBefore, "窗口放行不再发卡");
  // B 成员的新请求 → 不被 A 的窗口短路, 照样发卡; 而 B 之前那张待批卡也没被 sweep 掉
  const pb2 = post(sock, bash("sB", "make deploy"));
  await until(() => port.sent.length === sentBefore + 1, "A 的窗口不放行 B 成员的新卡");
  assert.equal(port.sent.at(-1)!.room, "user:bob");
  // B 自己点 → 放行 (含合流后的)
  await act(action(cb, `${cb}|allow`, "bob"));
  assert.equal((await pb).decision, "allow", "B 自己能点 B 成员的卡");
  const cb2 = port.sent.at(-1)!.card.id;
  // 运营者能点 B 的卡
  await act(action(cb2, `${cb2}|deny`, "op"));
  assert.equal((await pb2).decision, "deny", "运营者能点任何人的卡");

  // 无主 (群管家) 的卡: 原去处 (群), 只认运营者
  const ps = post(sock, bash("sS", "make docs"));
  await until(() => port.sent.at(-1)!.room === "chat:g", "无主成员的卡走原去处");
  const cs = port.sent.at(-1)!.card.id;
  await act(action(cs, `${cs}|allow`, "alice"));
  assert.equal(port.sent.at(-1)!.card.id, cs);
  await act(action(cs, `${cs}|allow`, "op"));
  assert.equal((await ps).decision, "allow", "无主卡运营者能点, 普通成员的主人点不了");
  await close();
  console.log("  ✓ 集成(生效): 卡去主人单聊 · A 点 B 的卡被拒 · B / 运营者能点 · A 的窗口不放行 B 的新卡 · 无主卡只运营者");
}

{
  // 主人单聊投不进 → 回落原去处; 点击闸仍只认主人 / 运营者
  clearAutoWindow();
  const cfg = cfgOf({ allowFrom: ["user:alice", "user:bob"], approvers: ["user:op"] });
  const port = fakePort(["user:alice"]);
  const { sock, act, close } = await boot(cfg, port);
  const p = post(sock, bash("sA", "make x"));
  await until(() => port.sent.length === 1, "回落后卡发出");
  assert.equal(port.sent[0]!.room, "chat:g", "单聊投递失败 → 回落到原去处 (群)");
  const c = port.sent[0]!.card.id;
  await act(action(c, `${c}|allow`, "bob"));
  assert.equal(port.updates.length, 0, "回落到群的卡, B 也点不了 A 成员的卡");
  await act(action(c, `${c}|allow`, "alice"));
  assert.equal((await p).decision, "allow");
  await close();
  console.log("  ✓ 集成: 主人单聊投不进 → 回落原去处, 点击闸不放宽");
}

{
  // 「总是」: 非运营者 (哪怕是主人) 点 → 降为一次 allow, 不写全局规则; 运营者点才写
  clearAutoWindow();
  const cfg = cfgOf({ allowFrom: ["user:alice", "user:bob"], approvers: ["user:op"] });
  const port = fakePort();
  const { sock, act, close } = await boot(cfg, port);
  const rulesBefore = [...cfg.approval.allowRules];
  const p1 = post(sock, bash("sA", "npm run build"));
  await until(() => port.sent.length === 1, "卡发出");
  const c1 = port.sent[0]!.card.id;
  await act(action(c1, `${c1}|allow_always`, "alice"));
  assert.equal((await p1).decision, "allow", "仍放行这一次");
  assert.deepEqual(cfg.approval.allowRules, rulesBefore, "主人点「总是」不写全局规则");
  const p2 = post(sock, bash("sA", "npm run lint"));
  await until(() => port.sent.length === 2, "第二张卡发出");
  const c2 = port.sent[1]!.card.id;
  await act(action(c2, `${c2}|allow_always`, "op"));
  assert.equal((await p2).decision, "allow");
  assert.ok(cfg.approval.allowRules.length > rulesBefore.length, "运营者点「总是」才写规则");
  await close();
  console.log("  ✓ 集成: 「总是」只运营者落规则, 其余降为一次 allow");
}

{
  // 未生效 (单人部署): 与现状逐项一致 —— 卡发原去处, 不配 approvers 谁都能点, 窗口按群
  clearAutoWindow();
  const cfg = cfgOf({ allowFrom: ["user:alice"] });
  assert.equal(ownersEnforced(cfg), false);
  const port = fakePort();
  const { sock, act, close } = await boot(cfg, port);
  const p = post(sock, bash("sB", "make y"));
  await until(() => port.sent.length === 1, "卡发出");
  assert.equal(port.sent[0]!.room, "chat:g", "未生效: 卡发原去处 (绑定它的群), 不改道");
  const c = port.sent[0]!.card.id;
  await act(action(c, `${c}|allow_window`, "alice"));
  assert.equal((await p).decision, "allow", "未生效 + 不配 approvers: 谁点都算");
  assert.equal(isAutoWindowActive("chat:g"), true, "未生效: 窗口按群");
  assert.equal(isAutoWindowActive("owner:wecom:bob"), false);
  await close();
  clearAutoWindow();
  console.log("  ✓ 集成(未生效): 去向 / 点击 / 窗口键与现状逐项一致");
}

{
  // makeClickGuard 直接: 没绑视图 (undefined) = 现状
  const port = fakePort();
  const g = makeClickGuard(cfgOf({ approvers: ["user:alice"] }), port, log, Date.now, () => undefined);
  assert.equal(await g(action("c", "k", "alice"), "wecom:bob"), true, "没有视图: owner 被忽略, 只看 approvers");
  assert.equal(await g(action("c", "k", "mallory"), "wecom:bob"), false);
}

// ── 评审返修 (ca8fe417): principalOf 归一 / 出生盖章的命名空间提问者 / picker 窗口键 ─────────────────────
{
  // 1. 飞书 / Slack 群容器不是人; `<ns>:user:x` 折成 `<ns>:x` (与点击人同形)
  assert.equal(principalOf("feishu:chat:oc_1"), undefined, "飞书群 id 不是人");
  assert.equal(principalOf("slack:chat:C1"), undefined, "Slack 群 id 不是人");
  assert.equal(principalOf("feishu:thread:oc_1/om_2"), undefined, "飞书话题 room 不是人");
  assert.equal(principalOf("feishu@sales:chat:oc_1"), undefined, "命名飞书账号的群也不是人");
  assert.equal(principalOf("feishu:user:ou_x"), "feishu:ou_x", "认领写的 feishu:user:ou_x = 点击人 feishu:ou_x");
  assert.equal(principalOf("feishu@sales:user:ou_x"), "feishu@sales:ou_x", "命名账号对称");
  assert.equal(principalOf("wecom@b2:user:x"), "wecom@b2:x", "命名企微不变");
  assert.equal(principalOf("wecom@b2:chat:wr1"), undefined, "命名企微群不变");
  const one = cfgOf({ feishu: ["feishu:ou_x", "feishu:chat:oc_1"], defaultChat: "feishu:user:ou_x" });
  assert.deepEqual(allowedPeople(one), ["feishu:ou_x"], "单人飞书部署: 群 id 不算第二个人");
  assert.equal(ownersEnforced(one), false, "单人飞书部署 auto 不生效 (零变化)");
  assert.deepEqual(operatorsOf(one, "feishu"), ["feishu:ou_x"], "运营者与点击人同形");
  assert.equal(clickAllowed({ enforced: true, operators: ["feishu:ou_x"], approvers: [], owner: undefined, actor: "feishu:ou_x" }), true, "唯一用户点得了无主卡");
  // 2. 房间唤醒的 speaker = `user:` + author.id, author.id 自带命名空间 → 递归归一, 不拼出不存在的人
  assert.equal(principalOf("user:feishu:ou_x"), "feishu:ou_x", "user:feishu:ou_x");
  assert.equal(principalOf("user:wecom@b2:x"), "wecom@b2:x", "user:wecom@b2:x");
  assert.equal(principalOf("user:alice"), "wecom:alice", "裸企微人不变");
  assert.equal(stampOwner(undefined, principalOf("user:feishu:ou_x")), "feishu:ou_x", "无主群管家 spawn: 盖提问者本人");
  // 3. picker 的放行窗口键与审批卡同一个函数: 生效 + 有主 = 按人; 否则 = target (今天的键)
  const cfg2 = cfgOf({ allowFrom: ["user:alice", "user:bob"] });
  const mem = { "chat:g#a1": { owner: "wecom:alice" }, "chat:g#steward": {} } as Record<string, unknown>;
  const view = makeOwnerView(cfg2, () => ({ get: (t: string) => mem[t] }) as unknown as WizardStore);
  assert.equal(windowKeyForTarget("chat:g#a1", view), "owner:wecom:alice", "生效 + 有主: picker 查按人的窗口");
  assert.equal(windowKeyForTarget("chat:g#steward", view), "chat:g#steward", "无主: 仍按 target");
  const off = makeOwnerView(cfgOf({ allowFrom: ["user:alice"] }), () => ({ get: (t: string) => mem[t] }) as unknown as WizardStore);
  assert.equal(windowKeyForTarget("chat:g#a1", off), "chat:g#a1", "未生效: 返回值与今天一致");
  assert.equal(windowKeyForTarget("chat:g#a1", undefined), "chat:g#a1", "视图没绑: 同上");
  console.log("  ✓ 返修: principalOf 群容器不是人 · user:<ns:id> 递归 · picker 窗口键按人");
}

// ── 评审 nit: set_workspace 别名点名别人 → 403 写明原因 ─────────────────────────
{
  assert.equal(claimedTargetRefusal(undefined, "chat:g#a1", "alice1", "set_workspace"), "", "没点名: 放行");
  assert.equal(claimedTargetRefusal("chat:g#a1", "chat:g#a1", "alice1", "set_workspace"), "", "点名自己 (全 target): 放行");
  assert.equal(claimedTargetRefusal(".alice1", "chat:g#a1", "alice1", "set_workspace"), "", "点名自己 (.name): 放行");
  const r = claimedTargetRefusal("chat:g#b1", "chat:g#a1", "alice1", "set_workspace");
  assert.match(r, /set_workspace.*chat:g#b1.*不是调用者自己/, "点名别人: 拒, 原话写明点名对象与原因");
  console.log("  ✓ nit: set_workspace 别名 target 与调用者不一致 → 403 原因");
}

drainForReload();
console.log("owner-model: all ok");
process.exit(0);
