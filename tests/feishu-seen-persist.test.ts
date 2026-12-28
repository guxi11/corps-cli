// 飞书 message_id 去重落盘: 重启后重投不重复处理; 处理完才落盘 (处理中被杀的会在重投时再处理); TTL / 上限。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { createFeishuTransport, gcSeen, SEEN_CAP, SEEN_TTL_MS } from "../src/daemon/transport/feishu/transport.js";
import { asMessageEvent, createFakeLark, messageEventFixture } from "./support/fake-lark-client.js";
import type { HumanLine, InboundSink } from "../src/shared/transport.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const CFG = { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu" as const, botName: "" };
const dir = mkdtempSync(join(tmpdir(), "fx-seen-"));
const seenFile = join(dir, "feishu-seen.json");
const NOW = 1_800_000_000_000;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

/** 起一个新的 transport 实例 (= 一次「进程」), 喂一条事件; sinkImpl 决定 sink.message 的返回。 */
const boot = async (now: number, sinkMsg: (l: HumanLine) => void | Promise<void>, send: (fn: (ev: ReturnType<typeof asMessageEvent>) => void) => void) => {
  const fake = createFakeLark();
  const t = createFeishuTransport({ cfg: CFG, log: pino({ level: "silent" }), client: fake.client, inboxDir: join(dir, "inbox"), now: () => now, seenFile });
  await t.start({ message: sinkMsg, action: () => undefined, lifecycle: () => undefined } as unknown as InboundSink);
  send((ev) => fake.handlers()!.message(ev));
  await tick();
  await t.stop();
};
const event = (id: string, createTime: number) => {
  const ev = messageEventFixture() as { event: { message: Record<string, unknown> } };
  ev.event.message.message_id = id;
  ev.event.message.create_time = String(createTime);
  return asMessageEvent(ev);
};

// 1. 处理完 → 落盘 → 「重启」后同一 message_id 不再处理
{
  const got: string[] = [];
  await boot(NOW, (l) => { got.push(l.msgId); }, (s) => s(event("om_a", NOW - 1000)));
  assert.deepEqual(got, ["om_a"]);
  assert.ok(existsSync(seenFile));
  assert.ok("om_a" in JSON.parse(readFileSync(seenFile, "utf8")));
  ok("处理完的 message_id 落盘");
  const again: string[] = [];
  await boot(NOW + 5 * 60_000, (l) => { again.push(l.msgId); }, (s) => s(event("om_a", NOW - 1000))); // 5min 档重投, 仍在 6min 阈值内
  assert.deepEqual(again, []);
  ok("重启后 5min 档重投被落盘去重挡掉 (不重复处理)");
}

// 2. 处理中被杀 (promise 一直没 resolve) → 不落盘 → 重投时再处理一次
{
  const got: string[] = [];
  await boot(NOW, (l) => { got.push(l.msgId); return new Promise<void>(() => undefined); }, (s) => s(event("om_b", NOW - 1000)));
  assert.deepEqual(got, ["om_b"]);
  assert.ok(!("om_b" in JSON.parse(readFileSync(seenFile, "utf8"))));
  const again: string[] = [];
  await boot(NOW + 15_000, (l) => { again.push(l.msgId); }, (s) => s(event("om_b", NOW - 1000)));
  assert.deepEqual(again, ["om_b"]);
  ok("处理未完成就被杀: 不落盘, 重投时再处理 (至少一次)");
}

// 3. 异步 sink 完成后才落盘
{
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const fake = createFakeLark();
  const t = createFeishuTransport({ cfg: CFG, log: pino({ level: "silent" }), client: fake.client, inboxDir: join(dir, "inbox"), now: () => NOW, seenFile });
  await t.start({ message: () => gate, action: () => undefined, lifecycle: () => undefined } as unknown as InboundSink);
  fake.handlers()!.message(event("om_c", NOW - 1000));
  await tick();
  assert.ok(!("om_c" in JSON.parse(readFileSync(seenFile, "utf8"))));
  release();
  await tick();
  assert.ok("om_c" in JSON.parse(readFileSync(seenFile, "utf8")));
  await t.stop();
  ok("异步处理: 完成后才落盘");
}

// 4. 同一进程内并发重复仍由内存集合挡
{
  const got: string[] = [];
  await boot(NOW, (l) => { got.push(l.msgId); return new Promise<void>(() => undefined); }, (s) => { s(event("om_d", NOW - 1000)); s(event("om_d", NOW - 1000)); });
  assert.deepEqual(got, ["om_d"]);
  ok("处理中的重复投递由内存集合挡");
}

// 5. gcSeen: TTL + 上限
{
  const m = { old: NOW - SEEN_TTL_MS - 1, fresh: NOW - 1000, bad: "x" as unknown as number };
  assert.deepEqual(Object.keys(gcSeen(m, NOW)), ["fresh"]);
  const big = Object.fromEntries(Array.from({ length: SEEN_CAP + 50 }, (_, i) => [`k${i}`, NOW - 10_000 + i]));
  const g = gcSeen(big, NOW);
  assert.equal(Object.keys(g).length, SEEN_CAP);
  assert.ok(`k${SEEN_CAP + 49}` in g && !("k0" in g));
  ok("gcSeen: 过期丢弃, 超上限留最新");
}
