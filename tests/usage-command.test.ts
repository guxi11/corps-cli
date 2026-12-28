// `/usage` 判定: @提及 / 首尾引号 (含中文) / 空白可容忍, 带参数或夹在句中不算。
// 运行: npx tsx tests/usage-command.test.ts
import assert from "node:assert/strict";
import { isUsageCommand, maybeStripMentions } from "../src/daemon/inbound.js";

const NAMES = ["corps"];
const group = { msgid: "m", chattype: "group", chatid: "G", from: { userid: "u" }, msgtype: "text" } as never;
const parse = (raw: string): boolean => isUsageCommand(maybeStripMentions(NAMES, group, raw));

for (const raw of ["/usage", "@corps /usage", "@corps  /usage  ", '"/usage"', "“/usage”", "「/usage」", "@corps 「/usage」", "  /usage\n", "​/usage", "@corps \"/usage\""]) {
  assert.equal(parse(raw), true, JSON.stringify(raw));
}
for (const raw of ["/usage xx", "看下 /usage", "@corps 看下 /usage", "/usages", "usage", "「/usage xx」", ""]) {
  assert.equal(parse(raw), false, JSON.stringify(raw));
}
console.log("usage-command: ok");
