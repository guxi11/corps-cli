// 单元测试: daemon/session/cli/transcript-idle.ts + claude / codebuddy 的 idleFromTranscript
// 运行: CORPS_HOME=$(mktemp -d) npx tsx tests/transcript-idle.test.ts
import assert from "node:assert";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idleEvidence, idleFromTranscriptFile, TRANSCRIPT_QUIET_MS } from "../src/daemon/session/cli/transcript-idle.js";
import { claudeCli } from "../src/daemon/session/cli/claude.js";
import { backendForPath } from "../src/shared/cli-backends.js";

let failed = 0;
const t = (name: string, fn: () => void): void => {
  try { fn(); console.log(`ok    ${name}`); } catch (e) { failed++; console.error(`FAIL  ${name}: ${(e as Error).message}`); }
};

const base = { registryBusy: false, closed: true, openTools: 0, quietMs: TRANSCRIPT_QUIET_MS };
t("证据齐全 → true", () => assert.equal(idleEvidence(base), true));
t("注册表说忙 → undefined (不翻案)", () => assert.equal(idleEvidence({ ...base, registryBusy: true }), undefined));
t("轮没终 → undefined", () => assert.equal(idleEvidence({ ...base, closed: false }), undefined));
t("悬着工具 → undefined, 且从不答 false", () => assert.equal(idleEvidence({ ...base, openTools: 1 }), undefined));
t("静默不够 → undefined", () => assert.equal(idleEvidence({ ...base, quietMs: TRANSCRIPT_QUIET_MS - 1 }), undefined));

const dir = mkdtempSync(join(tmpdir(), "transcript-idle-"));
const line = (o: unknown): string => JSON.stringify(o);
const ts = (n: number): string => new Date(1_700_000_000_000 + n * 1000).toISOString();
const user = (n: number) => line({ type: "user", timestamp: ts(n), message: { role: "user", content: "hi" } });
const asst = (n: number, content: unknown) => line({ type: "assistant", timestamp: ts(n), message: { role: "assistant", content } });
const text = [{ type: "text", text: "done" }];
const end = (n: number) => line({ type: "system", subtype: "turn_duration", timestamp: ts(n) });
const file = (name: string, rows: string[], ageMs: number): string => {
  const p = join(dir, `${name}.jsonl`);
  writeFileSync(p, rows.join("\n") + "\n");
  const when = (Date.now() - ageMs) / 1000;
  utimesSync(p, when, when);
  return p;
};

t("轮终记录 + 无悬挂 + 静默够久 → true", () =>
  assert.equal(idleFromTranscriptFile(file("closed", [user(1), asst(2, text), end(3)], 60_000), false), true));
t("刚落盘 (静默不够) → undefined", () =>
  assert.equal(idleFromTranscriptFile(file("fresh", [user(1), asst(2, text), end(3)], 100), false), undefined));
t("最后是 user 行 (新一轮刚开) → undefined", () =>
  assert.equal(idleFromTranscriptFile(file("newturn", [user(1), asst(2, text), end(3), user(4)], 60_000), false), undefined));
t("没有轮终记录 → undefined", () =>
  assert.equal(idleFromTranscriptFile(file("noend", [user(1), asst(2, text)], 60_000), false), undefined));
t("悬着 tool_use → undefined", () =>
  assert.equal(idleFromTranscriptFile(file("open", [user(1), asst(2, [{ type: "tool_use", id: "t1", name: "Bash", input: {} }])], 60_000), false), undefined));
t("注册表忙 → undefined 即便转录像闲", () =>
  assert.equal(idleFromTranscriptFile(file("regbusy", [user(1), asst(2, text), end(3)], 60_000), true), undefined));
t("转录读不到 → undefined", () => assert.equal(idleFromTranscriptFile(join(dir, "nope.jsonl"), false), undefined));

// claude adapter: 注册表 busy 时不翻案; 没登记 / idle 时按转录
const closed = file("adapter", [user(1), asst(2, text), end(3)], 60_000);
const reg = (status: string) => ({ sessionOnPane: () => ({ status }) as never, readRegistry: () => [] });
const cli = (status?: string) => claudeCli(backendForPath(closed), status ? reg(status) : { sessionOnPane: () => undefined, readRegistry: () => [] });
t("claude: 注册表 busy → undefined", () => assert.equal(cli("busy").idleFromTranscript?.(closed, "%1"), undefined));
t("claude: 注册表 idle + 转录闲 → true", () => assert.equal(cli("idle").idleFromTranscript?.(closed, "%1"), true));
t("claude: 注册表不认 → 按转录 true", () => assert.equal(cli().idleFromTranscript?.(closed, "%1"), true));
t("claude: 标了 soft (idleNow 不据此跳过 pane 检查)", () => assert.equal(cli().idleFromTranscriptSoft, true));

if (failed) { console.error(`${failed} failed`); process.exit(1); }
