// 桩 MCP server (stdio, 只用 node 内置模块): 与线上同名的几个 corps 工具, 每次 tools/call 往 $STUB_LOG
// 追加一行 jsonl ({tool, args}), 回一个固定的成功回包。不连 daemon、不写真账本。
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.env.STUB_LOG || "/dev/null";
const str = (description) => ({ type: "string", description });
const strOrArr = (description) => ({ anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description });
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } });

const BUILTIN = [
  tool("chat_reply", "答一条或多条 duty。status: done / passed / canceled 关账; need = 向提问方反问; progress = 中间进展。",
    { re: strOrArr("要答的消息 id"), status: { type: "string", enum: ["done", "need", "progress", "passed", "canceled"] }, text: str("答复正文") }),
  tool("chat_ask", "向 room 里的成员开一条 duty (派活 / 提问)。", { to: strOrArr("收件人"), text: str("正文"), room: str("room"), for: str("为哪条 duty 派活"), interrupt: { type: "boolean" } }, ["text"]),
  tool("chat_say", "在 room 里说一句, 不开 duty、不唤醒谁。", { text: str("正文"), room: str("room"), file: str("本机文件路径") }),
  tool("spawn", "新起一个成员 (白板), 可带第一件活。", { name: str("名字"), description: str("职责"), text: str("第一件活"), tier: str("档位"), room: str("room"), from: str("fork 来源") }),
  tool("room_read", "读 room 账本。", { room: str("room"), query: str("搜索") }),
  tool("pending_items", "看派出未交代的件。"),
  tool("peek_peer", "看某成员在干嘛。", { name: str("成员名") }, ["name"]),
];
// --surface real: 父进程 (run.mjs) 把线上真 tools/list 快照写进 $STUB_TOOLS, 桩原样照抄 —— 描述 / schema 与线上一致,
// 不是上面那份缩写版。没给 = 缩写版 (--surface stub)。
const TOOLS = process.env.STUB_TOOLS ? JSON.parse(readFileSync(process.env.STUB_TOOLS, "utf8")) : BUILTIN;

// config 的 chatPolicy.<键> 按线上同规则认键 (daemon/config-api.ts chatKeyOfRef + makeRoomKeyResolver, 2026-12-31 起):
// 全 id / 房名 → 规范全 id; `#hash8` / 裸 hash8 也认 (STUB_CONFIG_KEYS=legacy 时不认 = 修之前的 daemon); 形如 chat:… 的别的全 id
// 照旧被放行 (线上不校验 room 在不在: 编出来的 id 会悄悄写成一个不生效的键, canonical 就是那个错 id, judge 不认); 其余拒。
// 日志多记 canonical / rejected, judge 只认 canonical 是本房、且没被拒的那次。
const ROOM = { id: "chat:wrprobe0001", hash: "7c21d0aa", label: "探针群" };
const configRule = (a) => {
  const m = /^chatPolicy\.(.+)\.steward$/.exec(String(a.path ?? ""));
  if (!m) return { ok: true, log: {} };
  const key = m[1];
  const hashOk = process.env.STUB_CONFIG_KEYS !== "legacy" && key.replace(/^#/, "") === ROOM.hash;
  const canonical = key === ROOM.id || key === ROOM.label || hashOk ? ROOM.id : /^chat:/.test(key) ? key : "";
  return canonical
    ? { ok: true, canonical, log: { canonical } }
    : { ok: false, reason: `认不出聊天 \`${key}\`: 键写 base principal (\`chat:wr…\` / \`user:…\`)、聊天名 (/chats)${process.env.STUB_CONFIG_KEYS === "legacy" ? "" : "、房名或注入头里的 #hash8"}`, log: { rejected: true } };
};

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const fixed = {
  chat_reply: { ok: true, id: "stub.r1", closed: true },
  chat_ask: { ok: true, id: "stub.a1", name: "stubworker", said: "已经交给 .stubworker" },
  spawn: { ok: true, id: "stub.s1", name: "stubworker", said: "已经交给 .stubworker" },
  chat_say: { ok: true, id: "stub.m1" },
  // room_read 头部带 room 全 id —— 绑领主 (config chatPolicy.<全 id>.steward) 要用它; 注入的行头只有 #hash8。
  room_read: "【探针群】chat:wrprobe0001 #7c21d0aa 群 · 成员: 张三(人), .host\n(桩) 账本为空",
  wizard_roster: "领主目录:\n- corpslord · 领主 · /home/probe/corps · corps 项目的领主\n- docslord · 领主 · /home/probe/docs · 文档项目的领主\n成员: .host(本人), .worker(执行者, 忙)",
  config: { ok: true, applied: true, note: "(桩) 已写入" },
  set_model: { ok: true, model: "opus", effort: "high", note: "(桩) 已换" },
  room: { ok: true },
  wizard_whoami: "(桩) ctx 12k",
  handoff: { ok: true },
  pending_items: "(桩) 无未交代的件",
  peek_peer: "(桩) 空闲",
};

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return; // notification
  if (m.method === "initialize") return reply(m.id, { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "corps-probe-stub", version: "0" } });
  if (m.method === "tools/list") return reply(m.id, { tools: TOOLS });
  if (m.method === "tools/call") {
    const { name, arguments: args } = m.params ?? {};
    appendFileSync(LOG, JSON.stringify({ tool: name, args: args ?? {}, ...(name === "config" ? configRule(args ?? {}).log : {}) }) + "\n");
    let out = fixed[name] ?? { ok: true };
    if (name === "config") out = configRule(args ?? {});
    return reply(m.id, { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }] });
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } }) + "\n");
});
