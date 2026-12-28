// 飞书入站过期丢弃: daemon 重启后飞书重推旧 message_id (内存去重已清空), 不能被当新命令再处理。
import assert from "node:assert/strict";
import pino from "pino";
import { INBOUND_MAX_AGE_MS, inboundAgeMs } from "../src/daemon/transport/feishu/inbound.js";
import { createFeishuTransport } from "../src/daemon/transport/feishu/transport.js";
import { asMessageEvent, createFakeLark, messageEventFixture } from "./support/fake-lark-client.js";
import type { HumanLine, InboundSink } from "../src/shared/transport.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const CFG = { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu" as const, botName: "" };

const NOW = 1_800_000_000_000;
const run = async (createTime: string | undefined, over: { maxInboundAgeMs?: number } = {}): Promise<HumanLine[]> => {
  const fake = createFakeLark();
  const lines: HumanLine[] = [];
  const sink = { message: (l: HumanLine) => { lines.push(l); }, action: () => undefined, lifecycle: () => undefined } as unknown as InboundSink;
  const t = createFeishuTransport({ cfg: CFG, log: pino({ level: "silent" }), client: fake.client, inboxDir: "/tmp/fx-inbox", now: () => NOW, ...over });
  await t.start(sink);
  const ev = messageEventFixture() as { event: { message: Record<string, unknown> } };
  if (createTime === undefined) delete ev.event.message.create_time;
  else ev.event.message.create_time = createTime;
  fake.handlers()!.message(asMessageEvent(ev));
  await t.stop();
  return lines;
};

assert.equal(INBOUND_MAX_AGE_MS, 360_000);
assert.equal((await run(String(NOW - 6 * 3600_000))).length, 0);
ok("过期 (6h) 丢弃");
assert.equal((await run(String(NOW - 5_000))).length, 1);
ok("新鲜 (5s) 放行");
assert.equal((await run(String(NOW - 359_000))).length, 1);
ok("阈值内 (359s, 盖住飞书 5min 重投档) 放行");
assert.equal((await run(String(NOW + 60_000))).length, 1);
ok("create_time 在未来 (时钟偏差) 放行");
assert.equal((await run(undefined)).length, 1);
ok("无 create_time 放行");
assert.equal((await run(String((NOW - 6 * 3600_000) * 1000))).length, 0);
ok("16 位微秒 create_time 同样判过期");
assert.equal((await run(String(NOW - 6 * 3600_000), { maxInboundAgeMs: 0 })).length, 1);
ok("maxInboundAgeMs=0 关闭过滤");
assert.equal(inboundAgeMs(undefined, NOW), undefined);
assert.equal(inboundAgeMs("abc", NOW), undefined);
assert.equal(inboundAgeMs("0", NOW), undefined);
assert.equal(inboundAgeMs(String(NOW - 1000), NOW), 1000);
ok("inboundAgeMs 纯函数");
