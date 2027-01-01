// 行头箭头里的 room 名按显示宽度截断: 全角 / CJK 记 1, 半角记 0.5, 超过 6 个全角单位 (= 12 个半角) 截断加「…」。
// 直接从 web/chat.js 切出 <clip-room-name> 段求值 (前端不是模块)。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const js = readFileSync(new URL("../src/web/chat.js", import.meta.url), "utf8");
const a = js.indexOf("// <clip-room-name>"), b = js.indexOf("// </clip-room-name>");
assert.ok(a > 0 && b > a, "chat.js 里有 <clip-room-name> 段");
const clip = new Function(js.slice(a, b) + "; return clipRoomName;")() as (s: string) => string;

assert.equal(clip("这是七个字的群"), "这是七个字的…", "中文 7 字: 截到 6 字");
assert.equal(clip("六个字的群名"), "六个字的群名", "中文 6 字: 不截");
assert.equal(clip("abcdefghijkl"), "abcdefghijkl", "ASCII 12 字 = 6 个全角单位: 不截");
assert.equal(clip("abcdefghijklm"), "abcdefghijkl…", "ASCII 13 字: 截到 12 字");
assert.equal(clip("dev组周会abcd"), "dev组周会abc…", "混合: dev(1.5)+组周会(3)+abc(1.5)=6, 再加 d 超出");
assert.equal(clip("ab群c"), "ab群c", "混合且未超: 原样");
assert.equal(clip("前端ab后端cd联调"), "前端ab后端cd…", "混合: 2+1+2+1=6 截在联之前");
assert.equal(clip(""), "", "空名");
console.log("clip-room-name ok");
