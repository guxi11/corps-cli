// 手动: 无头驱动对真 claude CLI (花一点订阅额度, 不进常规测试) — 运行: npx tsx tests/manual-headless-real.ts <cwd>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { createHeadlessDriver } from "../src/daemon/session/driver-headless.js";
import { sleep } from "../src/shared/std.js";

const cwd = process.argv[2] ?? process.cwd();
const log = pino({ level: process.env.LOG_LEVEL ?? "info" });
const knobs = { ...ConfigSchema.parse({}).wrc.headless, enabled: true };
const d = createHeadlessDriver({ knobs: () => knobs, log, ackTimeoutMs: 60_000, initTimeoutMs: 45_000 });
const until = async (ok: () => boolean, ms: number, what: string) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (ok()) return;
  throw new Error(`timeout: ${what}`);
};
const sid = randomUUID();
const plan = (resume: boolean) => ({ bin: "claude", argv: [...(resume ? ["--resume", sid] : ["--session-id", sid]), "--model", "haiku", "--allowedTools", "Bash(sleep:*)"], env: {}, cwd, backend: "claude" as const, sessionId: sid, jsonlPath: "", model: "haiku" });
try {
  const t0 = Date.now();
  const s = await d.start(plan(false), "manual:a");
  assert.ok(s.ok, !s.ok ? s.reason : "");
  const pane = s.ok ? s.pane : "";
  console.log("started after", Date.now() - t0, "ms; init", d.info(pane)?.init);
  assert.match(d.info(pane)?.init?.version ?? "", /^\d+\.\d+/);
  const r1 = await d.send(pane, "Remember the word OSPREY-3. Reply with just OK.");
  console.log("send1", r1, "ack after", Date.now() - t0, "ms");
  assert.deepEqual(r1, { ok: true });
  await until(() => d.busy(pane) === false, 90_000, "turn 1 result");
  console.log("turn1 done after", Date.now() - t0, "ms; apiKeySource", d.info(pane)?.apiKeySource, "sid", d.info(pane)?.sessionId);
  assert.equal(d.info(pane)?.sessionId, sid);
  // 打断一条长回答
  // 长工具调用中打断: busy 必须在打断前一直为真 (不然这一段什么也没测到)。
  assert.deepEqual(await d.send(pane, "Use the Bash tool to run exactly: sleep 30 — then reply DONE."), { ok: true });
  await sleep(6000);
  assert.equal(d.busy(pane), true, "still mid-turn before the interrupt");
  const t1 = Date.now();
  assert.equal(await d.interrupt(pane), true, "interrupt confirmed");
  console.log("interrupt + result in", Date.now() - t1, "ms; busy", d.busy(pane));
  assert.equal(d.busy(pane), false);
  assert.ok(Date.now() - t1 < 10_000, "did not just wait out the sleep");
  // 打断后还能接着说
  assert.deepEqual(await d.send(pane, "Reply with just OK2."), { ok: true });
  await until(() => d.busy(pane) === false, 90_000, "turn 3 result");
  await d.stop(pane, "manual");
  assert.equal(d.alive(pane), false);
  // 同 sid --resume: 上下文还在
  const s2 = await d.start(plan(true), "manual:a");
  assert.ok(s2.ok, !s2.ok ? s2.reason : "");
  const p2 = s2.ok ? s2.pane : "";
  assert.deepEqual(await d.send(p2, "What word did I ask you to remember? Reply with the word only."), { ok: true });
  await until(() => d.busy(p2) === false, 90_000, "resume turn");
  console.log("resumed sid", d.info(p2)?.sessionId);
  assert.equal(d.info(p2)?.sessionId, sid, "resume keeps the sid");
  console.log("manual-headless-real: ok");
} finally {
  await d.shutdown();
}
