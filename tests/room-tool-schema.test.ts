// 工具面契约: chat_reply 的 re 可选 (旧客户端显式给 re 照常通过); room_read 的描述与实现对齐
// (from 是作者而不是消息 id; 没有「游标之后未读」模式; 缺省 = 跨 room 合并)。
// 运行: npx tsx tests/room-tool-schema.test.ts
import assert from "node:assert/strict";
import { createCorpsServer } from "../src/mcp/tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const server = createCorpsServer();
const client = new Client({ name: "probe", version: "0" }, { capabilities: {} });
const [t1, t2] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(t1), client.connect(t2)]);
const tools = (await client.listTools()).tools;
const tool = (n: string) => tools.find((x) => x.name === n)!;

// ① chat_reply: re 不在 required 里 (省略 = 唯一欠着的 duty), 但仍是合法属性 (旧客户端显式给照常)
{
  const schema = tool("chat_reply").inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  assert.ok(schema.properties && "re" in schema.properties, "re 仍是属性");
  assert.ok(!(schema.required ?? []).includes("re"), "re 可选");
}

// ② room_read 描述与实现一致
{
  const t = tool("room_read");
  const d = t.description ?? "";
  assert.ok(!/游标之后你还没读过/.test(d), "描述不再声称有「游标之后未读」模式: " + d);
  assert.ok(/不给 `room` = 跨你所在的全部 room/.test(d), "描述写明缺省 = 跨 room 合并");
  const props = (t.inputSchema as { properties: Record<string, { description?: string }> }).properties;
  assert.ok(/作者/.test(props.from!.description ?? "") && /不是消息 id/.test(props.from!.description ?? ""), "from 是作者");
  assert.ok(!/消息 id 之后/.test(props.from!.description ?? ""));
  assert.ok(/上限 500/.test(props.limit!.description ?? ""), "limit 上限与 LIMIT_MAX 一致");
}

console.log("room-tool-schema: ok");
