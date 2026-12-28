// config_set 放权项确认卡: 调用方是 .me 分身 (target `user:~<base64url(feishu:ou_…)>#me`) 时,
// 卡要发到批准人真实所在的传输 (飞书单聊), 不能落回企微 (93006 invalid chatid)。企微原路径不变。
import assert from "node:assert/strict";
import { requestConfirm, roomOf } from "../src/daemon/approval.js";
import type { CardPort } from "../src/daemon/card-port.js";
import { owns as feishuOwns } from "../src/daemon/transport/feishu/addr.js";
import { meTargetOf } from "../src/daemon/me-room.js";

const feishuMe = meTargetOf("feishu:ou_5062c052522f336e7b30bf1149610689");
assert.ok(feishuMe.startsWith("user:~"), "飞书用户的 me key 是 ~ 编码: " + feishuMe);
assert.equal(roomOf(feishuMe), "feishu:user:ou_5062c052522f336e7b30bf1149610689", "还原成飞书单聊 room");
assert.ok(feishuOwns(roomOf(feishuMe)), "飞书适配器认得这个 room (不会落回企微)");

// 企微原路径: 干净 userid 的 me key / 普通 key 逐字不变。
assert.equal(roomOf(meTargetOf("zhangsan")), "user:zhangsan");
assert.equal(roomOf("chat:wrabc#slot"), "chat:wrabc");
assert.equal(roomOf("feishu:thread:oc_1/om_2#x"), "feishu:thread:oc_1/om_2");

// 端到端: requestConfirm 发卡的目的 room = 飞书单聊。
const sent: string[] = [];
const port: CardPort = {
  sendCard: async (room) => { sent.push(room); return { ok: true }; },
  updateCard: async () => true,
  send: async () => ({ ok: true }),
  replyAt: async () => ({ ok: true }),
  reachable: () => true,
};
const { decided } = await requestConfirm({ cards: port, principal: feishuMe, who: "me-z", title: "配置变更待确认 · me.proxyRooms", body: "x", timeoutMs: 50 });
assert.deepEqual(sent, ["feishu:user:ou_5062c052522f336e7b30bf1149610689"]);
assert.equal(await decided, false, "没人点 = 超时 = 不写");
console.log("confirm-card-me-feishu ok");
