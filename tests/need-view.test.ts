// need 气泡样式的判定 (shared/need-view.ts): 只有「这条 need 的被问人 = 查看者」才有态; 同一份函数原样进浏览器 (WZ.needState)。
import assert from "node:assert/strict";
import { needState } from "../src/shared/need-view.js";
import { chatScript } from "../src/shared/chat-render.js";

const U1 = { kind: "human", id: "U1" }, U2 = { kind: "human", id: "U2" };
const open = (holder?: { kind: string; id: string }) => ({ open: true, ...(holder ? { holder } : {}) });
const shut = (holder?: { kind: string; id: string }) => ({ open: false, ...(holder ? { holder } : {}) });

// 被问的就是查看者: 账开着 = need, 关了 = replied
assert.equal(needState("need", [open(U1)], "human:U1"), "need");
assert.equal(needState("need", [shut(U1)], "human:U1"), "replied");
assert.equal(needState("need", [shut(U1), open(U1)], "human:U1"), "need", "有一条还开着就算等");
// 误亮场景全部落空: 问的是别人 / 成员↔成员 (无账) / 查看者是成员 / 老快照无 holder / 无查看者
assert.equal(needState("need", [open(U2)], "human:U1"), "", "need 问的是别的人");
assert.equal(needState("need", [shut(U2)], "human:U1"), "", "别人的已回 need 也不出灰标");
assert.equal(needState("need", [], "human:U1"), "", "成员→成员的反问不开账");
assert.equal(needState("need", undefined, "human:U1"), "");
assert.equal(needState("need", [open(U1)], "wizard:w1"), "", "查看者是成员 (未登录的成员视角)");
assert.equal(needState("need", [open()], "human:U1"), "", "老快照没带 holder 不猜");
assert.equal(needState("need", [open(U1)], ""), "");
assert.equal(needState("need", [open(U1)], undefined), "");
// 非 need 行
for (const st of ["done", "progress", "error", "canceled", "passed", undefined]) assert.equal(needState(st, [open(U1)], "human:U1"), "", String(st));
// 浏览器里的那份就是它
const js = chatScript().body;
assert.ok(js.includes("needState"), "WZ 带 needState");
const WZ = new Function(js.slice(0, js.indexOf("})();\n") + "})();\n".length) + "; return WZ;")();
assert.equal(WZ.needState("need", [open(U1)], "human:U1"), "need");
assert.equal(WZ.needState("need", [open(U2)], "human:U1"), "");
console.log("need-view: ok");
