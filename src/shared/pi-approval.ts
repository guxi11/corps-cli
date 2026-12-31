// pi 的 tool_call → corps 审批引擎 (POST /approve) 的入参, 以及裁决 → pi 的 `{ block }` 回包。纯函数。
//
// 审批引擎的危险规则 / 免审窗口 / 卡片渲染都按 Claude 的工具名与入参认 (Bash.command、Write.file_path …),
// 所以 pi 的内置工具在这里改名改形; MCP 工具 pi 本来就叫 `mcp__<server>__<tool>`, 原样透传。
import type { ApprovalReply } from "./codex-approval.js";

const RENAME: Record<string, string> = {
  bash: "Bash", read: "Read", edit: "Edit", write: "Write", grep: "Grep", find: "Glob", ls: "LS",
};

/** 内置工具的 `path` → Claude 的 `file_path` (Read / Edit / Write 的危险规则按它认路径)。 */
const claudeInput = (tool: string, input: Record<string, unknown>): Record<string, unknown> => {
  if (!["read", "edit", "write"].includes(tool) || typeof input.path !== "string") return input;
  const { path, ...rest } = input;
  return { ...rest, file_path: path };
};

export const piApprovalRequest = (
  toolName: string,
  input: Record<string, unknown>,
  s: { sessionId: string; transcriptPath: string; cwd: string; toolUseId?: string },
): Record<string, unknown> => ({
  session_id: s.sessionId,
  hook_event_name: "PreToolUse",
  tool_name: RENAME[toolName] ?? toolName,
  tool_input: claudeInput(toolName, input ?? {}),
  ...(s.toolUseId ? { tool_use_id: s.toolUseId } : {}),
  cwd: s.cwd,
  transcript_path: s.transcriptPath,
  cli_backend: "pi",
});

/** pi 没有原生权限框: 引擎回 `ask` (没有审批人 / 断连 / 出错兜底) 时没有「交回本地」这条路, 只能挡下并说清原因。 */
export const piBlockOf = (reply: ApprovalReply): { block: true; reason: string } | undefined =>
  reply.decision === "allow" ? undefined : { block: true, reason: `corps: ${reply.reason ?? reply.decision ?? "not approved"}` };
