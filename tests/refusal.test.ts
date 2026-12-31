// safety classifier 拦截识别: 尾巴最后一条真消息是旁注才算 refused; 后面有回复 / 新人话 / 没有旁注都翻篇。
// 运行: npx tsx tests/refusal.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refusalAtTail, isRefusalNote } from "../src/shared/refusal.js";
import { refusedTail } from "../src/daemon/peers.js";

const NOTE = "Your response above was stopped by a safety classifier — this is not a tool or API error. The rest of it was withheld.";
const note = (ts: string) => JSON.stringify({ type: "user", isSidechain: false, isMeta: true, refusalRetry: true, timestamp: ts, message: { role: "user", content: NOTE } });
const user = (t: string, ts = "2026-12-31T07:00:00.000Z") => JSON.stringify({ type: "user", isSidechain: false, timestamp: ts, message: { role: "user", content: t } });
const asst = (t: string, ts = "2026-12-31T07:00:01.000Z") => JSON.stringify({ type: "assistant", isSidechain: false, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: t }] } });
const noise = [JSON.stringify({ type: "api-request" }), JSON.stringify({ type: "system", subtype: "informational" })];
const at = "2026-12-31T06:54:58.866Z";

assert.equal(refusalAtTail([user("巡检"), note(at), ...noise].join("\n")), Date.parse(at), "旁注后只有 system / api-request 行 (CC 自动重发挂着) → refused, 返回旁注时刻");
assert.equal(refusalAtTail([user("巡检"), note(at), asst("QUIET")].join("\n")), 0, "后面有 assistant 回复 → 翻篇");
assert.equal(refusalAtTail([note(at), user("再来一句")].join("\n")), 0, "后面有新人话 (已重投) → 翻篇, 再被拦会重新出现旁注");
assert.equal(refusalAtTail([user("a"), asst("b")].join("\n")), 0, "没有旁注 = 0");
assert.equal(refusalAtTail(noise.join("\n")), undefined, "窗口里没有任何消息行 → undefined (再翻远点读)");
assert.equal(refusalAtTail(""), undefined);
assert.equal(refusalAtTail(["{截断的半行", note(at)].join("\n")), Date.parse(at), "窗口头部被截断的半行不影响");
assert.equal(refusalAtTail([note(at), JSON.stringify({ type: "assistant", isSidechain: true, message: { role: "assistant", content: "sub" } })].join("\n")), Date.parse(at), "sidechain 不算消息");
// 标记字段缺失时认正文前缀 (CC 改字段名也能认)
const bare = JSON.stringify({ type: "user", message: { role: "user", content: NOTE } });
assert.equal(isRefusalNote(JSON.parse(bare)), true);
assert.equal(refusalAtTail(bare), 1, "认不出时间戳 → 1 (仍为真)");
assert.equal(isRefusalNote({ message: { role: "user", content: "普通一句话" } }), false);

// 读盘: 尾读 + 随文件追加失效 (memo 按 mtime+size)
const f = join(mkdtempSync(join(tmpdir(), "refusal-")), "s.jsonl");
writeFileSync(f, [user("巡检"), note(at), ...noise].join("\n") + "\n");
assert.equal(refusedTail(f), Date.parse(at));
writeFileSync(f, [user("巡检"), note(at), ...noise, asst("终于回了")].join("\n") + "\n");
assert.equal(refusedTail(f), 0, "追加 assistant 行后缓存失效、翻篇");
console.log("refusal ok");
