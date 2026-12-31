// IM `/new` `/stop` `/kill .远端成员`: 中枢没有它的 pane, 回 REMOTE_OP_REFUSAL 的原话, 不落到桥 (「没有绑定」/ 起 pane 被拒的含糊报错)。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../src/shared/config.js";
import { bindWizardStore, loadWizardStore } from "../src/daemon/wizard.js";
import { installInboundRouter } from "../src/daemon/inbound.js";
import { nodeTargetOf, REMOTE_OP_REFUSAL } from "../src/shared/node-seat.js";

const ROOT = mkdtempSync(join(tmpdir(), "inbound-remote-slash-"));
try {
  const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
  const UID = "w0123456789ab";
  store.upsert(nodeTargetOf("n1", UID), { name: "foo", node: "n1", uid: UID, kind: "worker", owner: "wecom:tester" });
  const handlers = new Map<string, (f: unknown) => Promise<void>>();
  const replies: string[] = [];
  const bridgeCalls: string[] = [];
  const touched = (name: string) => async () => { bridgeCalls.push(name); return { ok: true, killed: true, escOk: true }; };
  const bridge = {
    hasMirrorTarget: () => false,
    status: () => ({ mirrors: [] }),
    getCwd: () => ({ runningCwd: "", pendingCwd: "", defaultCwd: "" }),
    newSession: async () => { bridgeCalls.push("newSession"); return { ok: false, reason: "refused" }; },
    slash: async () => undefined,
    humanLine: async () => { bridgeCalls.push("humanLine"); },
    chatRoster: () => [], peers: async () => [],
    interruptPane: touched("interruptPane"), killPane: touched("killPane"), submitPane: touched("submitPane"),
  };
  const client = {
    on: (e: string, h: (f: unknown) => Promise<void>) => handlers.set(e, h),
    replyStream: async (_f: unknown, _id: string, text: string) => { replies.push(text); },
  };
  const cfg = ConfigSchema.parse({ bot: { botId: "t", secret: "t" }, wrc: { allowFrom: ["user:tester"] }, defaultChat: "user:tester" });
  installInboundRouter(client as never, cfg, pino({ level: "silent" }), bridge as never, join(ROOT, "unused.jsonc"), (() => {}) as never);
  let n = 0;
  const send = async (text: string) => {
    await handlers.get("message.text")!({
      headers: { req_id: "r" + ++n },
      body: { msgid: "m" + n, chattype: "group", chatid: "chat:G", from: { userid: "tester" }, msgtype: "text", text: { content: text }, create_time: 1700000000000 + n },
    });
  };
  for (const cmd of ["/kill", "/stop", "/new"]) {
    const before = replies.length;
    await send(`.foo ${cmd}`);
    assert.equal(replies.length, before + 1, `${cmd}: 回一句`);
    assert.ok(replies.at(-1)!.includes(REMOTE_OP_REFUSAL("foo")), `${cmd}: 回 REMOTE_OP_REFUSAL 原话, 实际: ${replies.at(-1)}`);
  }
  assert.deepEqual(bridgeCalls, [], "不碰桥 (不 Esc / 不 kill / 不起 pane)");
  console.log("inbound-remote-slash: ok");
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
