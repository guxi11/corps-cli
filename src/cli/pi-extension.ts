// corps 的 pi 扩展: corps 起的 pi 进程用 `-e <dist/cli/pi-extension.js>` 加载 (pi 经 jiti 载入, 跑在 pi 自己的 node 里)。
//
// pi 没有 hook 配置 / --mcp-config 这类注入口, 一个扩展替它补三件事:
//   ① 会话身份 + 忙闲: session_start / agent_start / agent_settled 写 `<stateDir>/pi-panes/<pane>.json`
//      (同 codex 的 SessionStart 映射); pi 会话文件名里的时间戳事先推不出, daemon 只认这份映射。
//   ② 审批: tool_call 走 daemon 的 POST /approve (共用 IM 审批引擎), 拒 = `{ block: true }`。
//   ③ MCP: 每个会话的第一轮开始前 (before_agent_start) 把 corps relay 注册成 stdio MCP server (direct 暴露, 不经 codemode)。
//      不在 session_start 注册: 那时 daemon 还没 attach 这个 pane, tools/list 认不出调用方, 受限会话 (引导 / perceptron)
//      会拿到默认工具面并被 pi 缓存下来 (mac 实测: 引导成员看不到 onboard_bind)。第一条注入一定在 attach 之后。
//
// 只在带 CORPS_MANAGED=1 的进程里生效: 人自己开的 pi 不加载这个扩展, 加载了也什么都不做。
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_SERVER } from "../shared/brand-ids.js";
import { codexSelfCallBypass, type ApprovalReply } from "../shared/codex-approval.js";
import { clientSocketPath } from "../shared/daemon-addr.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { envFor, envOf, homeDir } from "../shared/home.js";
import { readHookMode } from "../shared/hook-mode.js";
import { piApprovalRequest, piBlockOf } from "../shared/pi-approval.js";
import { recordPiPaneSession, type PiPaneSession } from "../shared/pi.js";
import { sleep } from "../shared/std.js";

// pi 的扩展 API 只取用到的那一小片 (pi 不是本包依赖, 不引它的类型)。
interface PiSessionManager { getSessionId(): string; getSessionFile(): string | undefined; getCwd(): string }
interface PiCtx { sessionManager: PiSessionManager; cwd: string }
interface ToolCallEvent { toolName: string; toolCallId: string; input: Record<string, unknown> }
interface PiApi {
  on(event: "session_start" | "before_agent_start" | "agent_start" | "agent_settled", handler: (event: unknown, ctx: PiCtx) => unknown): void;
  on(event: "tool_call", handler: (event: ToolCallEvent, ctx: PiCtx) => Promise<{ block: true; reason: string } | undefined>): void;
  registerMcpServer(name: string, config: Record<string, unknown>): void;
}

// 每段断连最多等多久 (daemon reload 的空窗)。
const OUTAGE_MS = 60_000;

const relayEntry = (transport: string): string =>
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp", transport === "stdio" ? "server.js" : "relay.js");

/** daemon 长轮询拿裁决; 断连按 OUTAGE_MS 兜, reload 期间的 retry 带 req_id 续上同一张卡。 */
const requestApproval = async (body: Record<string, unknown>): Promise<ApprovalReply & { unreachable?: boolean }> => {
  const { loadConfig } = await import("../shared/config.js");
  const { config: cfg } = loadConfig();
  if (!cfg.approval.enabled) return { decision: "allow", reason: "approval_disabled" };
  if (readHookMode(cfg.daemon.stateDir) === "cli") return { decision: "allow", reason: "hook_mode_cli" };
  const socketPath = clientSocketPath(cfg);
  const deadline = Date.now() + cfg.approval.hookTimeoutSec * 1000;
  let resumeId: string | undefined;
  let outageSince: number | undefined;
  while (Date.now() < deadline) {
    try {
      const resp = await daemonRequest("POST", "/approve", {
        socketPath,
        body: { ...body, ...(resumeId ? { resume_req_id: resumeId } : {}) },
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      if (resp.status < 200 || resp.status >= 300 || !resp.json) throw new Error(`approval HTTP ${resp.status}`);
      const reply = resp.json as ApprovalReply;
      outageSince = undefined;
      if (reply.decision !== "retry") return reply;
      if (!reply.req_id) throw new Error("reload response has no request id");
      resumeId = reply.req_id;
      await sleep(1000);
    } catch (e) {
      outageSince ??= Date.now();
      const remaining = Math.min(deadline, outageSince + OUTAGE_MS) - Date.now();
      if (remaining <= 0) return { decision: "deny", reason: `approval bridge unavailable (${socketPath}): ${(e as Error).message}`, unreachable: true };
      await sleep(Math.min(1000, remaining));
    }
  }
  return { decision: "deny", reason: "approval timeout" };
};

export default function corpsPiExtension(pi: PiApi): void {
  if (envOf("CORPS_MANAGED") !== "1") return;
  const pane = process.env.TMUX_PANE?.trim() ?? "";
  const stateDir = envOf("CORPS_STATE_DIR");
  let current: PiPaneSession | undefined;

  // 映射写不出来只能吞掉: 扩展抛错会落在 pi 的界面上, 而 daemon 那边会按「认不出 pane 身份」拒绝注入, 不会错投。
  const record = (patch: Partial<PiPaneSession>): void => {
    if (!current) return;
    current = { ...current, ...patch };
    try { recordPiPaneSession(current, stateDir); } catch { /* daemon refuses unverifiable panes */ }
  };

  // 每次换会话 (/new /resume /fork) 都重注册: relay 带着新的会话 id 重连, 名字相同即替换上一份。
  let mcpFor: string | undefined;
  const registerMcp = async (sessionId: string): Promise<void> => {
    const { loadConfig } = await import("../shared/config.js");
    const { config: cfg } = loadConfig();
    pi.registerMcpServer(MCP_SERVER, {
      command: process.execPath,
      args: [relayEntry(cfg.daemon.mcpTransport)],
      env: {
        ...envFor("CORPS_DAEMON_SOCK", clientSocketPath(cfg)),
        ...envFor("CORPS_HOME", homeDir()),
        ...(pane ? { TMUX_PANE: pane } : {}),
        PI_SESSION_ID: sessionId,
      },
      exposure: "direct",
      description: "corps rooms: the only way to talk to people and other members",
    });
    mcpFor = sessionId;
  };

  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const jsonlPath = ctx.sessionManager.getSessionFile() ?? "";
    current = { sessionId, jsonlPath, cwd: ctx.sessionManager.getCwd?.() ?? ctx.cwd, pane, startedAt: Date.now(), pid: process.pid, busy: false };
    record({});
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (mcpFor === sessionId) return undefined;
    try { await registerMcp(sessionId); } catch { /* 没有 corps 工具的一轮照常跑; 下一轮再试 */ }
    return undefined;
  });
  pi.on("agent_start", () => record({ busy: true }));
  pi.on("agent_settled", () => record({ busy: false }));

  pi.on("tool_call", async (event, ctx) => {
    const body = piApprovalRequest(event.toolName, event.input, {
      sessionId: ctx.sessionManager.getSessionId(),
      transcriptPath: ctx.sessionManager.getSessionFile() ?? "",
      cwd: ctx.cwd,
      toolUseId: event.toolCallId,
    });
    if (codexSelfCallBypass({ tool_name: body.tool_name as string, tool_input: body.tool_input })) return undefined;
    try {
      const reply = await requestApproval(body);
      const command = reply.updated_input?.command;
      if (reply.decision === "allow" && typeof command === "string" && event.toolName === "bash") event.input.command = command;
      return piBlockOf(reply);
    } catch (e) {
      return { block: true, reason: `corps: approval failed: ${(e as Error).message}` };
    }
  });
}
