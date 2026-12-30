// 对话列表偏好 (src/shared/list-prefs.ts 纯函数): key 约束 / 校验 / 高水位合并 / 单条变更 / 文件收敛。
import assert from "node:assert/strict";
import { applyPrefOp, emptyViewerPrefs, humanViewerKey, mergePrefs, roleViewerKey, sanitizePrefsFile, sanitizeViewerPrefs } from "../src/shared/list-prefs.js";

assert.equal(humanViewerKey("alice"), "human:alice");
assert.equal(roleViewerKey("role:chat:wrG#guide"), "role:chat:wrG#guide");
assert.equal(roleViewerKey("role:chat:wrG#guide"), "role:chat:wrG#guide");
for (const bad of ["human:alice", "role:", "role:a b", "role:" + "x".repeat(201), "chat:wrG", 42, null, undefined]) {
  assert.equal(roleViewerKey(bad), undefined, "roleViewerKey 拒绝: " + String(bad));
}

// sanitize: 丢坏项 / 坏房间 / 截断非法顶层
const s = sanitizeViewerPrefs({ done: { "chat:a": { at: 10, seq: 2 }, bad: { at: 1, seq: 1.5 }, x: "no" }, pin: { "chat:b": { at: 5 }, "chat:c": { at: -1 } } });
assert.deepEqual(s, { done: { "chat:a": { at: 10, seq: 2 } }, pin: { "chat:b": { at: 5 } } });
assert.deepEqual(sanitizePrefsFile({ viewers: { "human:a": { done: { "chat:a": { at: 1, seq: 1 } } }, "role:r": { pin: { "chat:b": { at: 2 } } }, "other:k": { done: { "chat:a": { at: 1, seq: 1 } } }, "human:empty": {} } }),
  { viewers: { "human:a": { done: { "chat:a": { at: 1, seq: 1 } }, pin: {} }, "role:r": { done: {}, pin: { "chat:b": { at: 2 } } } } });

// merge 高水位: done 取 seq 大者 (同 seq 取 at 大), pin 取更早置顶时刻
const base = { done: { "chat:a": { at: 100, seq: 5 } }, pin: { "chat:a": { at: 300 } } };
const inc = { done: { "chat:a": { at: 200, seq: 4 }, "chat:b": { at: 50, seq: 1 } }, pin: { "chat:a": { at: 200 }, "chat:b": { at: 400 } } };
assert.deepEqual(mergePrefs(base, inc), {
  done: { "chat:a": { at: 100, seq: 5 }, "chat:b": { at: 50, seq: 1 } },
  pin: { "chat:a": { at: 200 }, "chat:b": { at: 400 } },
});
assert.deepEqual(mergePrefs(base, { done: { "chat:a": { at: 200, seq: 5 } }, pin: {} }).done, { "chat:a": { at: 200, seq: 5 } }, "同 seq 取 at 大");

// applyPrefOp: done / pin / 取消 / merge / 非法
let p = emptyViewerPrefs();
let r = applyPrefOp(p, { op: "done", room: "chat:a", value: { at: 10, seq: 3 } });
assert.ok(r.ok && r.changed);
assert.deepEqual(r.prefs.done, { "chat:a": { at: 10, seq: 3 } });
r = applyPrefOp(r.prefs, { op: "done", room: "chat:a", value: { at: 10, seq: 3 } });
assert.ok(r.ok && !r.changed, "相同值 changed=false");
r = applyPrefOp(r.prefs, { op: "pin", room: "chat:a", value: { at: 20 } });
assert.ok(r.ok);
assert.deepEqual(r.prefs.pin, { "chat:a": { at: 20 } });
r = applyPrefOp(r.prefs, { op: "pin", room: "chat:a", value: null });
assert.ok(r.ok && !("chat:a" in r.prefs.pin));
r = applyPrefOp(r.prefs, { op: "done", room: "chat:a", value: null });
assert.ok(r.ok && !("chat:a" in r.prefs.done));
assert.equal(applyPrefOp(p, { op: "done", room: "", value: { at: 1, seq: 1 } }).ok, false);
assert.equal(applyPrefOp(p, { op: "done", room: "chat:a", value: { at: 1 } }).ok, false, "done 缺 seq");
assert.equal(applyPrefOp(p, { op: "pin", room: "chat:a", value: { seq: 1 } }).ok, false, "pin 缺 at");
assert.equal(applyPrefOp(p, { op: "nope" }).ok, false);
const rm = applyPrefOp(base, { op: "merge", prefs: inc });
assert.ok(rm.ok && rm.changed);
assert.deepEqual(rm.prefs.done["chat:b"], { at: 50, seq: 1 });

console.log("list-prefs.test.ts ok");
