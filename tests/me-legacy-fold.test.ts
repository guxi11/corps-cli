// 旧编码遗留 me: 只挑「有现役兄弟」的旧记录 / 旧 me-room; 别人的 me、没有兄弟的旧 me 不碰; 退役逐条复核 (pane 活 / 有 duty 跳过) + 备份至多一次 + 幂等。
import assert from "node:assert/strict";
import { legacyMeRooms, legacyMeTargets } from "../src/shared/me-legacy.js";
import { retireLegacyMe } from "../src/daemon/me-legacy.js";
import { normalizeTag } from "../src/shared/session-label.js";
import { meRoomId, meTargetOf } from "../src/daemon/me-room.js";

const Z = "feishu:ou_5062c052522f336e7b30bf1149610689";
const Z_LEGACY_T = "user:feishu-ou_5062c052522f336e7b30bf#me";
const Z_LEGACY_R = "me:feishu-ou_5062c052522f336e7b30bf";
const other = "feishu:ou_aaaa0000bbbb1111cccc2222dddd3333";
const O_LEGACY_T = `user:${normalizeTag(other)}#me`;
const worker = "feishu:chat:oc_x#bob";

// 现役 = 当前写法
assert.equal(meTargetOf(Z).startsWith("user:~"), true);
assert.deepEqual(legacyMeTargets([Z_LEGACY_T, meTargetOf(Z), worker]), [Z_LEGACY_T], "旧 + 现役 → 只挑旧");
assert.deepEqual(legacyMeTargets([Z_LEGACY_T, worker]), [], "没有现役兄弟 → 旧的是唯一的 me, 不动");
assert.deepEqual(legacyMeTargets([meTargetOf(Z)]), [], "只有现役 → 不动");
assert.deepEqual(legacyMeTargets([Z_LEGACY_T, meTargetOf(other)]), [], "别人的现役 me 不算兄弟");
assert.deepEqual(legacyMeTargets([Z_LEGACY_T, meTargetOf(Z), O_LEGACY_T, meTargetOf(other)]),
  [Z_LEGACY_T, O_LEGACY_T], "每个人各自配对, 互不串");
assert.deepEqual(legacyMeTargets([Z_LEGACY_T, "user:feishu-ou_5062c052522f336e7b30be#me", meTargetOf(Z)]), [Z_LEGACY_T], "前缀相近但不同人的旧 me 不被连带");

// room 列表层
assert.deepEqual([...legacyMeRooms([Z_LEGACY_R, meRoomId(Z), "dm:a|b", meRoomId(other)])], [Z_LEGACY_R]);
assert.equal(legacyMeRooms([Z_LEGACY_R, "dm:a|b"]).size, 0, "没有现役 me-room → 不折");
assert.equal(legacyMeRooms([meRoomId(Z), meRoomId(other)]).size, 0);

// 退役
const run = async (o: { alive?: boolean; busy?: boolean; duty?: boolean; targets?: string[] } = {}) => {
  const log = { backups: 0, dropped: [] as string[], released: [] as string[], warns: [] as string[] };
  const dropped = await retireLegacyMe({
    targets: o.targets ?? [Z_LEGACY_T, meTargetOf(Z)],
    alive: async () => !!o.alive, busy: async () => !!o.busy, holdsOpenDuty: () => !!o.duty,
    backup: () => { log.backups++; }, release: async (t) => { log.released.push(t); }, drop: (t) => log.dropped.push(t), warn: (x) => log.warns.push(x.why),
  });
  return { dropped, ...log };
};
let r = await run();
assert.deepEqual(r.dropped, [Z_LEGACY_T]); assert.equal(r.backups, 1); assert.deepEqual(r.dropped, r.dropped);
assert.deepEqual(r.released, [Z_LEGACY_T], "退役 = 先 release (杀 pane + 摘绑定) 再 drop 记录 —— 只 drop 记录会被绑定按 slot 名 me 复活");
r = await run({ alive: true });
assert.deepEqual([r.dropped, r.released], [[Z_LEGACY_T], [Z_LEGACY_T]], "pane 活着但闲 → 照退 (全局唯一: 重复的 me 不留活会话)");
r = await run({ alive: true, busy: true });
assert.deepEqual([r.dropped, r.backups, r.warns, r.released], [[], 0, ["busy"], []], "pane 活着且正忙 → 跳过 + warn, 下一轮再试, 不备份");
r = await run({ duty: true });
assert.deepEqual([r.dropped, r.backups, r.warns], [[], 0, ["open duty"]], "有未关 duty → 跳过 + warn");
r = await run({ targets: [meTargetOf(Z)] });
assert.deepEqual([r.dropped, r.backups, r.warns], [[], 0, []], "drop 之后再跑 = 空操作 (幂等, 不备份)");
console.log("me-legacy-fold ok");
