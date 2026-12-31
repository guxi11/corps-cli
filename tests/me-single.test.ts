// .me 全局唯一: 裸名 `me` 恒指那一个 me 分身 (byName 别名), 别的成员不许叫 me; 旧编码 target 一律折回现役;
// 退役把「被复活成 worker 的旧记录」也算上 (只看 kind=me 会漏掉它)。
// 运行: npx tsx tests/me-single.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWizardStore } from "../src/daemon/wizard.js";
import { ensureMeWizard, meTargetOf } from "../src/daemon/me-room.js";
import { canonMeTarget } from "../src/shared/me-legacy.js";
import { retireLegacyMe } from "../src/daemon/me-legacy.js";

const Z = "feishu:ou_5062c052522f336e7b30bf1149610689";
const Z_LEGACY = "user:feishu-ou_5062c052522f336e7b30bf#me";
const Y = "feishu:ou_aaaa0000bbbb1111cccc2222dddd3333";
const store = () => loadWizardStore(join(mkdtempSync(join(tmpdir(), "me-single-")), "wizards.json"));

// ① 裸名别名: 一个 me 身份时 byName("me") / ".me" / "ME" 都是它; 旧 worker 叫 me 也抢不走
{
  const s = store();
  const cur = ensureMeWizard(s, Z);
  assert.equal(s.byName("me")?.target, cur, "byName('me') → 现役 me 分身");
  assert.equal(s.byName("ME")?.target, cur);
  s.upsert(Z_LEGACY, { kind: "worker", identity: Z_LEGACY, name: "me", description: "" });   // 复活的旧记录 (现场: uid w352f95202310)
  assert.equal(s.byName("me")?.target, cur, "占着名字 me 的旧 worker 记录不再劫持裸名");
  s.drop(Z_LEGACY);
  assert.equal(s.byName("me")?.target, cur);
}
// 多个用户的 me 二义: 不猜 (点名时 inbound 按发话人解析), 退回精确名字匹配
{
  const s = store();
  ensureMeWizard(s, Z); ensureMeWizard(s, Y);
  assert.equal(s.byName("me"), undefined, "两个人各一个 me → 裸名二义, 不返回其中一个");
}
// ② 保留名: 别的成员 rename / 落名都拿不到 me; me 自己不受影响
{
  const s = store();
  const cur = ensureMeWizard(s, Z);
  const w = "chat:wrX#me";                      // slot 名 me 派生的名字 (现场的来路)
  s.upsert(w, { kind: "worker", identity: w });
  assert.notEqual(s.claim(w, "me").toLowerCase(), "me", "worker 不能叫 me");
  assert.match(s.byName("me")?.target ?? "", /^user:~/, "裸名仍指 me 分身");
  assert.match(s.get(cur)!.name, /^me-/, "me 分身自己的名字 me-<用户> 不受保留名影响");
}
// ③ 旧编码折回现役
{
  const cur = meTargetOf(Z);
  assert.equal(canonMeTarget([Z_LEGACY, cur], Z_LEGACY), cur, "旧 key + 现役兄弟 → 现役");
  assert.equal(canonMeTarget([Z_LEGACY], Z_LEGACY), Z_LEGACY, "没有现役兄弟 → 原样");
  assert.equal(canonMeTarget([Z_LEGACY, cur], "chat:wrG#b"), "chat:wrG#b", "非 me 不动");
  assert.equal(canonMeTarget([Z_LEGACY, meTargetOf(Y)], Z_LEGACY), Z_LEGACY, "别人的现役 me 不算");
}
// ④ 退役: 复活成 worker 的旧记录 / 只剩绑定没有记录的旧 me 都要清; release 先于 drop
{
  const order: string[] = [];
  const dropped = await retireLegacyMe({
    targets: [meTargetOf(Z), Z_LEGACY, Z_LEGACY],           // 重复 target (名册 + 花名册各报一次) 只处理一次
    alive: async () => true, busy: async () => false, holdsOpenDuty: () => false,
    backup: () => order.push("backup"), release: async (t) => { order.push("release:" + t); }, drop: (t) => order.push("drop:" + t), warn: () => {},
  });
  assert.deepEqual(dropped, [Z_LEGACY]);
  assert.deepEqual(order, ["backup", "release:" + Z_LEGACY, "drop:" + Z_LEGACY]);
}
console.log("me-single ok");
