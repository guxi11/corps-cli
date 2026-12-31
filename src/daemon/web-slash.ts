// Web 端斜杠命令 (web 1:1 / 成员对话 / web 输入框所在的 room):
// 与 wecom/mirror 通道对齐 —— 会话类命令直接由 daemon 执行, CLI 原生斜杠命令透传到当前会话,
// 未知/不可用命令回一条明确系统回执, 不再当成普通消息塞给模型。
import type { Logger } from "pino";
import type { Config } from "../shared/config.js";
import { resolveCliBackend } from "../shared/cli-backends.js";
import { parseWebRoom } from "../shared/web-room.js";
import { computeAuditReport } from "./audit.js";
import { isUsageCommand, parseNewCommand, renderHelp, renderModelReply } from "./inbound.js";
import { captureQuota, renderQuotaReport, type QuotaReport } from "./quota.js";
import { computeUsage, renderUsageReport } from "./usage.js";
import { SYSTEM_HEAD } from "../shared/brand-ids.js";

export interface WebSlashBridge {
  newSession: (target: string, windowName?: string, opts?: { model?: string; silent?: boolean }) => Promise<{ ok: boolean; reason?: string; cwd?: string; model?: string; modelWarning?: string }>;
  getCwd: (target: string) => { runningCwd: string; pendingCwd: string; defaultCwd?: string };
  sessionInfo: (target: string) => { cli: string; model: string; effort: string; jsonlPath: string } | undefined;
  usageOnPane: (target: string) => Promise<{ ok: true; report: QuotaReport } | { ok: false; reason: string }>;
  status: () => { mirrors: Array<{ target: string; sessionId: string; jsonlPath: string }> };
  killPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  interruptPane: (target: string, opts?: { teardown?: boolean }) => Promise<{ ok: boolean; reason?: string; torndown?: number; escOk?: boolean; escReason?: string }>;
  submitPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  revealPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
}

export interface WebSlashDeps {
  cfg: Config;
  log: Logger;
  room: string;
  target: string;
  wizardName: string;
  human: string;
  bridge: WebSlashBridge;
  /** 往当前 room 落一条 daemon 系统回执 (rolepage/web 账本可见)。 */
  reply: (md: string) => void;
  /** `/new <首句>`: 新会话就绪后把首句作为人话落进 room (由唤醒泵送进新会话)。 */
  appendHuman?: (text: string) => void;
  /** CLI 原生斜杠命令透传 (mirror-bridge dispatch 的 web 适配); 省略 = 不可用。 */
  dispatchSlash?: (o: { target: string; text: string; room: string; speaker: string }) => Promise<{ ok: boolean; reason?: string }>;
  /** 本人能否对这个 room 的 target 发改动会话的命令 (/new /clear /kill /stop)。缺省 = 不能 (失败即关): 调用方必须显式放行, 见 mayControlPane。 */
  canControl?: boolean;
  /** `/audit <名字>` 解析目标成员 (调用方负责只解析查看者 view-scope 内的成员); 省略 = 只认当前 target。 */
  resolveTarget?: (name: string) => { target: string; name?: string } | undefined;
  isApprentice?: (target: string) => boolean;
  /** 测试注入: /usage 的独立会话兜底。 */
  captureQuota?: typeof captureQuota;
}

/** 会改动 / 终结目标会话的命令: web 的 room 写权 (在群里说过话即可) 不足以放行, 要先过 mayControlPane。 */
export const CONTROL_SLASHES: ReadonlySet<string> = new Set(["new", "clear", "kill", "stop"]);

/** 本人对这个 room 的成员会话有控制权吗: 自己的 web 1:1 (对方就是这个 wizard), 或自己的 IM 单聊 room。
 *  别的 room (群 / 话题帖) 里「点名成员或 host」是别人的会话, 一句话的写权不等于管理权 —— 没有「人 host」也没有管理员名单, 一律不放。 */
export const mayControlPane = (room: string, human: string, ownDm: string): boolean => {
  const web = parseWebRoom(room);
  return web ? web.human === human : room === ownDm;
};

/** `.name /cmd` 点名的成员能不能管: 本人自己的 me 可以; 其余只有「本人 web 1:1 里的那位对方」(= mayControlPane 本来放行的那个成员), 不放宽。 */
export const mayControlNamed = (o: { own: boolean; room: string; human: string; ownDm: string; targetUid: string }): boolean => {
  if (o.own) return true;
  const web = parseWebRoom(o.room);
  return !!web && mayControlPane(o.room, o.human, o.ownDm) && web.wizardUid === o.targetUid;
};

export const isSlashText = (text: string): boolean => text.trimStart().startsWith("/");

export interface ParsedWebSlash { name: string; args: string; text: string }
const SLASH_RE = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/;

/** 把一行解析成 { name, args, text }; 不以 "/" 开头 = undefined。 */
export const parseWebSlash = (raw: string): ParsedWebSlash | undefined => {
  const text = raw.trim();
  if (!text.startsWith("/")) return undefined;
  const m = SLASH_RE.exec(text);
  return { name: (m?.[1] ?? "").toLowerCase(), args: (m?.[2] ?? "").trim(), text };
};

/** 已知可由 CLI 原生/技能处理的斜杠命令 (透传给当前会话)。daemon 自己实现的不在此表。 */
export const CLI_SLASHES: ReadonlySet<string> = new Set([
  "context", "compact", "status", "config", "permissions", "memory", "mcp", "init",
  "review", "export", "resume", "rewind", "agents", "hooks", "add-dir", "bashes", "bug",
  "doctor", "login", "logout", "release-notes", "output-style", "vim", "terminal-setup",
  "todos", "plan", "goal", "pr-review", "security-review", "skill", "skills", "theme",
]);

const WEB_UNSUPPORTED: Record<string, string> = {
  chat: "web 端已登录, 不需要 /chat",
  me: "web 端暂不支持 /me (请在网页上设置显示名)",
  notice: "web 端暂不支持 /notice",
  peers: "web 端暂不支持 /peers",
  sessions: "web 端暂不支持 /sessions",
  session: "web 端暂不支持 /sessions",
  cfgsync: "web 端暂不支持 /cfgsync",
  sync: "web 端暂不支持 /cfgsync",
  use: "web 端暂不支持 /use",
  wx: "web 端暂不支持 /wx",
};

const WEB_HELP_TOP = [
  "▎web 端斜杠命令",
  "`/new` 新开当前成员的会话 · `/clear` 清空上下文 · `/usage` 真实额度 · `/cost` token/成本估算 · `/audit` 本会话明细",
  "`/model` 当前模型/effort · `/pwd` 当前项目路径 · `/stop` 打断当前生成 · `/kill` 结束会话 · `/n` 回车 · `/reveal` 切到 tmux · `/help` 本帮助",
  "其余 CLI 原生斜杠命令 (如 `/context` `/compact` `/status`) 透传到当前会话; 未知/不支持的命令会明确回执。",
  "",
].join("\n");

const stripDot = (s: string): string => s.trim().replace(/^\./, "");

/** 执行一条 web 斜杠命令。返回 true = 已处理 (含明确拒绝回执), false = 不是斜杠命令。 */
export const runWebSlash = async (deps: WebSlashDeps, raw: string): Promise<boolean> => {
  const parsed = parseWebSlash(raw);
  if (!parsed) return false;
  const { name, args, text } = parsed;
  const { bridge, target } = deps;
  const reply = (md: string): void => deps.reply(md.trim() ? md : "(空回执)");
  const appendHuman = (p: string): void => { deps.appendHuman?.(p); };

  if (!name) {
    reply(SYSTEM_HEAD + "未知命令: / · 发 `/help` 看可用命令");
    return true;
  }
  if (name === "help" || name === "?" || name === "h") {
    reply(WEB_HELP_TOP + "\n" + renderHelp());
    return true;
  }
  if (CONTROL_SLASHES.has(name) && deps.canControl !== true) {
    reply(`${SYSTEM_HEAD}/${name} 已拦: 这个 room 里的成员会话不归你管 (只有自己的 web 1:1 / 单聊能用)`);
    return true;
  }
  if (name === "new") {
    const nu = parseNewCommand(text);
    if (!nu) { reply("用法: `/new` · `/new <模型>` · `/new [模型] <首句>`"); return true; }
    if (deps.isApprentice?.(target)) {
      reply("[系统] /new 已拦: 学徒是连续身份、唯一会话, 不换会话。请整理记忆后在原会话继续; 上下文紧张用 handoff 压简报。");
      return true;
    }
    const r = await bridge.newSession(target, deps.wizardName || target, { silent: true, ...(nu.model ? { model: nu.model } : {}) });
    if (!r.ok) { reply(`${SYSTEM_HEAD}/new failed: ${r.reason ?? "unknown"}`); return true; }
    const bits = ["🌱 新会话已就绪"];
    if (r.cwd) bits.push("📂 " + r.cwd);
    if (r.model) bits.push(r.model);
    if (r.modelWarning) bits.push("⚠️ " + r.modelWarning);
    reply(bits.join(" · "));
    if (nu.prompt) appendHuman(nu.prompt);
    return true;
  }
  if (name === "clear") {
    if (args) { reply("用法: `/clear` (不带参数)"); return true; }
    const cwd = bridge.getCwd(target);
    const pending = cwd.pendingCwd || "";
    if (pending && pending !== cwd.runningCwd) {
      // 与 IM /clear 同口径: 有待切目录时 /clear 升级为 /new (换进程/换目录)。
      const r = await bridge.newSession(target, deps.wizardName || target, { silent: true });
      if (!r.ok) { reply(`${SYSTEM_HEAD}/clear failed: ${r.reason ?? "unknown"}`); return true; }
      reply(`🗑️ 已切换目录并新开会话${r.cwd ? " · 📂 " + r.cwd : ""}`);
      return true;
    }
    if (!deps.dispatchSlash) { reply(SYSTEM_HEAD + "/clear 暂不可用"); return true; }
    const r = await deps.dispatchSlash({ target, text: "/clear", room: deps.room, speaker: deps.human });
    if (!r.ok) reply(`${SYSTEM_HEAD}/clear failed: ${r.reason ?? "unknown"}`);
    // 成功时 mirror 的 cleared 回执经 web 传输落到账本 (见 index.ts 的 web onSend)。
    return true;
  }
  if (name === "usage") {
    if (!isUsageCommand(text)) { reply("用法: `/usage` (不带参数)"); return true; }
    try {
      const onPane = await bridge.usageOnPane(target);
      let report: QuotaReport;
      if (onPane.ok) report = onPane.report;
      else {
        reply(`⏳ ${onPane.reason}, 改用独立会话查询 /usage 真实额度…`);
        report = await (deps.captureQuota ?? captureQuota)(deps.cfg, deps.log);
      }
      reply("```\n" + renderQuotaReport(report) + "\n```");
    } catch (e) {
      reply(`${SYSTEM_HEAD}/usage failed: ${(e as Error).message}`);
    }
    return true;
  }
  if (name === "cost") {
    if (args) { reply("用法: `/cost` (不带参数)"); return true; }
    try { reply(renderUsageReport(computeUsage())); } catch (e) { reply(`${SYSTEM_HEAD}/cost failed: ${(e as Error).message}`); }
    return true;
  }
  if (name === "audit") {
    const want = stripDot(args);
    const tgt = want ? deps.resolveTarget?.(want)?.target : target;
    const mirror = tgt ? bridge.status().mirrors.find((m) => m.target === tgt) : undefined;
    if (!want && !mirror) { reply(`${SYSTEM_HEAD}/audit: 未找到 ${target} 绑定的 Agent 会话`); return true; }
    if (want && !tgt) { reply(SYSTEM_HEAD + "/audit: 未找到 `." + want + "` 对应的 Agent 会话"); return true; }
    if (!mirror) { reply(SYSTEM_HEAD + "/audit: 未找到 `." + want + "` 对应的 Agent 会话"); return true; }
    try { reply(computeAuditReport({ sessionId: mirror.sessionId, jsonlPath: mirror.jsonlPath })); }
    catch (e) { reply(`${SYSTEM_HEAD}/audit failed: ${(e as Error).message}`); }
    return true;
  }
  if (name === "model") {
    reply(renderModelReply(text, target, bridge.sessionInfo(target), resolveCliBackend(deps.cfg.wrc).name));
    return true;
  }
  if (name === "pwd") {
    if (args) { reply("用法: `/pwd` (不带参数)"); return true; }
    reply(bridge.getCwd(target).runningCwd);
    return true;
  }
  if (name === "id") {
    reply(`${SYSTEM_HEAD}发送者: ${deps.human} · 会话: ${deps.room}`);
    return true;
  }
  if (name === "stop") {
    const r = await bridge.interruptPane(target, { teardown: true });
    if (!r.ok) reply(`${SYSTEM_HEAD}/stop failed: ${r.reason ?? "unknown"}`);
    else if (!r.escOk) {
      const td = r.torndown ? ` · 已收口 ${r.torndown} 个挂起气泡` : "";
      reply(`⚠️ Esc 未送达（${r.escReason ?? "unknown"}）${td} · 保活已暂停`);
    } else reply("⏹ 已打断当前生成");
    return true;
  }
  if (name === "kill") {
    if (deps.isApprentice?.(target)) { reply("学徒是连续身份, 不可 /kill —— 要停它这一轮用 /stop。"); return true; }
    const r = await bridge.killPane(target);
    reply(r.ok ? "🗑️ 会话已结束，pane 已移除" : `${SYSTEM_HEAD}/kill failed: ${r.reason ?? "unknown"}`);
    return true;
  }
  if (name === "n") {
    const r = await bridge.submitPane(target);
    reply(r.ok ? "Enter sent" : `${SYSTEM_HEAD}/n failed: ${r.reason ?? "unknown"}`);
    return true;
  }
  if (name === "reveal") {
    const r = await bridge.revealPane(target);
    reply(r.ok ? "✅ 已切到本会话的 tmux 窗口" : `${SYSTEM_HEAD}/reveal failed: ${r.reason ?? "unknown"}`);
    return true;
  }
  if (WEB_UNSUPPORTED[name]) {
    reply(SYSTEM_HEAD + WEB_UNSUPPORTED[name] + " · 发 `/help` 看可用命令");
    return true;
  }
  if (CLI_SLASHES.has(name)) {
    if (!deps.dispatchSlash) { reply(`${SYSTEM_HEAD}/${name} 暂不可用`); return true; }
    const r = await deps.dispatchSlash({ target, text, room: deps.room, speaker: deps.human });
    if (!r.ok) reply(`${SYSTEM_HEAD}/${name} 未发送: ${r.reason ?? "unknown"}`);
    else reply(`⚙️ /${name} 已发送到会话`);
    return true;
  }
  reply(SYSTEM_HEAD + "未知命令: /" + name + " · 发 `/help` 看可用命令");
  return true;
};
