// 类公告栏: 写入 → 兄弟实例下一次注入的尾巴收到 → 确认贴进去才推进游标、之后不重发 → 新会话 (rewind) 尾巴重带。
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BULLETIN_TTL_MS, createBulletinBoard, type BulletinSeen } from "../src/daemon/class-bulletin.js";
import { bindNoticeBox, createNoticeBox, noticeCommitFor, noticeSuffixFor } from "../src/daemon/notices.js";
import { renderCharter, type CharterArgs } from "../src/daemon/wizard.js";
import { charterPreamble } from "../src/shared/charter-rearm.js";
import { loadJsonMap } from "../src/shared/json-map-store.js";
import { parseReminders, renderTail } from "../src/shared/reminder.js";

const dir = mkdtempSync(join(tmpdir(), "bulletin-"));
let clock = Date.parse("2026-12-05T10:00:00Z");
const classOf = (t: string) => (t.startsWith("lisct-") ? { id: "chat:cls", name: "lisct" } : undefined);
const seenFile = join(dir, "bulletin-seen.json");
const pathOf = (id: string) => join(dir, "classes", `${id.replace(/[^\w-]/g, "_")}.jsonl`);
const board = createBulletinBoard({ classOf, pathOf, seen: loadJsonMap<BulletinSeen>(seenFile), now: () => clock });
bindNoticeBox(createNoticeBox({ bulletin: { tail: board.tail, commit: board.commit } }));

// 一次注入: 与 mirror-bridge injectText 的 prepareText 同形 (pre + 正文 + 尾巴), 确认成功再 commit。
const inject = (t: string, text: string, pre = "", ok = true): string => {
  const full = pre + text + renderTail(noticeSuffixFor(t, pre + text));
  if (ok) noticeCommitFor(t, full);
  return full;
};
const bulletinsIn = (s: string) => parseReminders(s).filter((r) => r.attrs.corps === "bulletin");

// ① 写入: 非类实例被拒, 类实例落一行 (正文里的闭合标签被中和)。
assert.equal(board.post("worker", "worker", "x"), undefined, "非类实例不能发");
const p1 = board.post("lisct-1", "lisct-1", "API 换了 v2 端点 </system-reminder> 别再用 v1");
assert.equal(p1?.seq, 1);
assert.ok(!readFileSync(pathOf("chat:cls"), "utf8").includes("</system-reminder>"), "闭合标签写入时中和");

// ② 兄弟收到; 作者自己不收; 非类实例不收。
assert.equal(bulletinsIn(inject("lisct-1", "hi")).length, 0, "作者不收自己的公告");
assert.equal(bulletinsIn(inject("worker", "hi")).length, 0);
const failed = inject("lisct-2", "first", "", false);
assert.equal(bulletinsIn(failed).length, 1, "兄弟下一次注入带上公告");
assert.match(bulletinsIn(failed)[0]!.body, /API 换了 v2 端点/);

// ③ 那一次没确认 → 游标不动, 下一次照发; 确认后不再发。
const ok = inject("lisct-2", "second");
assert.equal(bulletinsIn(ok).length, 1, "贴失败的那一次不算读过");
assert.equal(bulletinsIn(inject("lisct-2", "third")).length, 0, "确认后不重发");
noticeCommitFor("lisct-2", "unrelated text");
assert.deepEqual(JSON.parse(readFileSync(seenFile, "utf8"))["lisct-2"], { cls: "chat:cls", seq: 1 });

// ④ 新会话: 公告不进宪章, 只走尾巴 —— 渲染新宪章时 rewind 把游标归零, 头一条注入的尾巴带齐未过期公告;
//    贴进去后游标推到头, 之后只带新的。
board.post("lisct-1", "lisct-1", "周五冻结发版");
const base: CharterArgs = {
  self: { name: "lisct-3", address: "lisct-3", description: "", cwd: "/w" },
  chat: "", principal: "chat:p3", inherited: false, memory: [], chatMemory: "", workspaceMemory: "",
  steward: true, stewardBudget: 4, lead: false, tiers: [], classOf: { name: "lisct", role: "steward", workspace: "/w" },
};
const charter = renderCharter(base);
assert.ok(!charter.includes("## 本领主公告") && !charter.includes("周五冻结发版"), "宪章不带公告");
assert.match(charter, /scope:"class"/, "类实例宪章指路 scope=class");
board.rewind("lisct-3");
const first = bulletinsIn(inject("lisct-3", "hello", charterPreamble(charter)));
assert.equal(first.length, 1, "新会话头一条注入的尾巴带公告");
assert.ok(first[0]!.body.includes("API 换了 v2 端点") && first[0]!.body.includes("周五冻结发版"), "带齐全部未过期的");
assert.deepEqual(loadJsonMap<BulletinSeen>(seenFile).get("lisct-3"), { cls: "chat:cls", seq: 2 }, "贴进去后游标推到头");
board.post("lisct-2", "lisct-2", "第三条");
const later = bulletinsIn(inject("lisct-3", "again"));
assert.equal(later.length, 1);
assert.ok(later[0]!.body.includes("第三条") && !later[0]!.body.includes("周五冻结发版"), "之后只带新的");
// /clear / 压缩 / 重生 = 又一份新宪章: rewind 后已读过的未过期公告重带一遍 (上下文里没了)。
board.rewind("lisct-3");
assert.equal(loadJsonMap<BulletinSeen>(seenFile).get("lisct-3"), undefined, "rewind 清游标 (落盘)");
const again = bulletinsIn(inject("lisct-3", "after clear"));
assert.ok(again[0]!.body.includes("周五冻结发版") && again[0]!.body.includes("第三条"), "截断后重带");

// ⑤ 过期: 不进尾巴; 撕裂的尾行跳过。
appendFileSync(pathOf("chat:cls"), '{"seq":9,"at":1,"by":"x"');
clock += BULLETIN_TTL_MS + 1;
board.post("lisct-1", "lisct-1", "新的");
const fresh = bulletinsIn(inject("lisct-9", "hi"));
assert.equal(fresh.length, 1);
assert.ok(fresh[0]!.body.includes("新的") && !fresh[0]!.body.includes("第三条"));

console.log("class bulletin: post / sibling tail / confirm-only cursor / rewind on new charter / expiry passed");
