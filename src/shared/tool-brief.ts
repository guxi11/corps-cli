// corps MCP 工具在步骤详情里的精简视图: 回包是 {ok, room 全 id, steps:[…]} 这类给模型读的 JSON, 人只关心「做成了什么」。
// 纯函数: 只认这五个工具 (别的 corps 工具 / 别人的 MCP 一律不碰); 失败 / 认不出的回包不出摘要 (前端退回原文 —— 失败才展示错误)。
import { isOurMcpTool, stripMcpPrefix } from "./brand-ids.js";
import { roomHash } from "./room.js";
import { clipLine, strOrEmpty } from "./std.js";

export interface ToolBrief {
  /** 入参 (room 全 id 缩成 `#hash8`)。 */
  input: Record<string, unknown>;
  /** 成功摘要一行; 缺省 = 回包不是成功形状, 前端展示原文。 */
  output?: string;
}

const BRIEF_TOOLS = new Set(["room", "chat_ask", "chat_reply", "chat_say", "spawn"]);

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const parse = (s: string | undefined): Record<string, unknown> => { try { return asRecord(JSON.parse(s ?? "")); } catch { return {}; } };

/** room 全 id → `#hash8` (和注入头同一个写法, 工具寻址也认它); 不是 room id 形状的原样。 */
const roomTag = (id: string): string => (/^[a-z][a-z0-9@#-]*:/i.test(id) ? "#" + roomHash(id) : id);
const tagged = (v: unknown): unknown => (typeof v === "string" ? roomTag(v) : Array.isArray(v) ? v.map(tagged) : v);

const woke = (r: Record<string, unknown>): string => {
  const w = Array.isArray(r.woke) ? r.woke.map(strOrEmpty).filter(Boolean) : [];
  return w.length ? ` · 唤醒 ${w.map((n) => (n.startsWith(".") ? n : "." + n)).join(" ")}` : "";
};

const outputOf = (tool: string, input: Record<string, unknown>, r: Record<string, unknown>): string | undefined => {
  if (r.ok !== true) return undefined;
  if (tool === "room") {
    // 新回包只剩 `{ok:true}` (+ 少数调用方不知道的事), 摘要以入参为准; 旧回包 (历史 transcript, 带 steps 数组) 同样成立。
    if (!input.room) return r.room ? `已开 ${roomTag(strOrEmpty(r.room))} ✓` : undefined;
    const title = typeof input.title === "string" ? input.title : undefined, notice = typeof input.notice === "string" ? input.notice : undefined;
    const names = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => strOrEmpty(asRecord(x).who) || strOrEmpty(x)).filter(Boolean) : []);
    const joined = names(r.joined), pending = names(r.pending);
    const parts = [
      title === undefined ? "" : title === "" ? "清除名字" : `改名「${title}」`,
      notice === undefined ? "" : notice === "" ? "清除公告" : "改公告",
      r.skipped ? "(已有显式名字, 未改)" : r.unchanged ? "(无变化)" : "",
      joined.length ? `拉入 ${joined.join(", ")}` : "",
      pending.length ? `待 host 批准: ${pending.join(", ")}` : "",
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") + " ✓" : undefined;
  }
  if (tool === "spawn") {
    const name = strOrEmpty(r.name);
    return name ? ["已起 ." + name.replace(/^\./, ""), strOrEmpty(r.tier), strOrEmpty(r.model), r.queued === true ? "排队中" : ""].filter(Boolean).join(" · ") + " ✓" : undefined;
  }
  const id = strOrEmpty(r.id) || strOrEmpty(r.event);
  if (!id) return undefined;
  const verb = tool === "chat_ask" ? "已派" : tool === "chat_reply" ? "已回" : "已发";
  return `${verb} ${id}${woke(r)} ✓`;
};

/** 入参 + 回包 → 精简视图; 不是上面五个 corps 工具 = undefined。 */
export const briefOfTool = (toolName: string, toolInput: unknown, result: string | undefined): ToolBrief | undefined => {
  if (!isOurMcpTool(toolName)) return undefined;
  const tool = stripMcpPrefix(toolName);
  if (!BRIEF_TOOLS.has(tool)) return undefined;
  const input = asRecord(toolInput);
  const out = result === undefined ? undefined : outputOf(tool, input, parse(result));
  return {
    input: Object.fromEntries(Object.entries(input).map(([k, v]) => [k, k === "room" ? tagged(v) : v])),
    ...(out ? { output: clipLine(out, 160) } : {}),
  };
};
