// 按人降权 (六项短板 #6): allowFrom 里的人对 wizard 权力一样大 —— 审批 approvers 只管谁能点卡,
// 不管「谁说的话能触发哪些工具」。这里在 PreToolUse 手闸同处 (steward-guard 先例) 补上这一面:
// chatPolicy.<chat>.principals.<id>.tier = readonly 的人触发的轮, 拒绝写 / 删 / 执行类工具。
// 纯函数: 读哪份 policy、说话人是谁都由调用方传入; 守护进程拦的, 重试结果一样。
import { stripMcpPrefix } from "../shared/brand-ids.js";
import type { ChatPolicy } from "../shared/config.js";
import { kindOf } from "./steward-guard.js";

export type PrincipalTier = "full" | "readonly";

/** readonly 也放行的非 corps 工具: 只读取外部信息 / 只读后台任务输出。其余不认识的 (第三方 MCP 等) 当写处理 —— 宁严勿宽。 */
const READONLY_OK = new Set(["WebFetch", "WebSearch", "TaskOutput", "BashOutput", "TaskList", "TaskGet"]);
/** corps 工具里 readonly 不许碰的: 改配置 (含自己的档位) 与换工作区。派活 / 说话类照常 (领主就靠 chat_ask 办事)。
 *  旧名 (别名期仍调得通) 整个拒; 合并后的工具按参数判写的那一面: config 给了 value / op = 改, handoff 给了 cwd = 换目录。 */
const OURS_DENIED = new Set(["config_set", "set_workspace"]);
const oursWrites = (short: string, input: unknown): boolean => {
  if (OURS_DENIED.has(short)) return true;
  const a = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (short === "config") return a.value !== undefined || a.op !== undefined;
  if (short === "handoff") return typeof a.cwd === "string" && a.cwd.trim() !== "";
  return false;
};

/** 说话人 id 的可能写法: `user:abc` 与 `abc` 等价, 带命名空间的 (`feishu:ou_x`) 原样。 */
const idForms = (who: string): string[] => [who, who.replace(/^user:/, ""), who.startsWith("user:") ? who : `user:${who}`];

/** 这个说话人在本群的档位; 没写 / 认不出说话人 = 本群缺省档 (不放宽)。 */
export const tierOf = (policy: Pick<ChatPolicy, "principals" | "principalTier">, speaker: string | undefined): { tier: PrincipalTier; source: "principal" | "chat-default" | "unknown-speaker" } => {
  const fallback = policy.principalTier ?? "full";
  if (!speaker) return { tier: fallback, source: "unknown-speaker" };
  const hit = idForms(speaker).map((k) => policy.principals?.[k]).find((p) => p !== undefined);
  return hit ? { tier: hit.tier, source: "principal" } : { tier: fallback, source: "chat-default" };
};

/** readonly 下这个调用算不算「写 / 删 / 执行」(要拒)。 */
const mutates = (toolName: string, toolInput: unknown): boolean => {
  if (oursWrites(stripMcpPrefix(toolName), toolInput)) return true;
  const kind = kindOf(toolName, toolInput);
  if (kind === "free") return false;
  if (kind === "hands") return true;
  // look: 非只读的 Bash / REPL (执行), 或不认识的工具 (除 READONLY_OK 外按写处理)。
  return !READONLY_OK.has(toolName);
};

export interface PrincipalReject { reason: string; tier: PrincipalTier; source: string; speaker: string }

const SOURCE_NOTE: Record<string, string> = {
  principal: "他在本群的权限档是 readonly",
  "chat-default": "他没有单独配档, 本群缺省档是 readonly",
  "unknown-speaker": "这一轮认不出说话人, 本群缺省档是 readonly",
};

export const principalGuard = (a: { policy: Pick<ChatPolicy, "principals" | "principalTier">; speaker: string | undefined; chat: string; toolName: string; toolInput: unknown }): PrincipalReject | undefined => {
  const { tier, source } = tierOf(a.policy, a.speaker);
  if (tier !== "readonly" || !mutates(a.toolName, a.toolInput)) return undefined;
  const who = a.speaker ?? "(未识别)";
  return {
    tier, source, speaker: who,
    reason: `这一轮由 ${who} 触发, ${SOURCE_NOTE[source]} (chatPolicy.${a.chat}.${source === "principal" ? "principals" : "principalTier"}) —— 写 / 删 / 执行类工具 (${a.toolName}) 不替只读的人执行。读代码、读类命令和协作工具照常; 这件事要改动请让有权限的人来说, 或请群管理员调整档位。这是守护进程拦的, 重试结果一样。`,
  };
};
