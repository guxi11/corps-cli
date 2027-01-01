// pi (@earendil-works/pi-coding-agent) 后端的数据层: 转录方言、会话文件布局、pane → 会话映射。
//
// 会话布局 (实测 1.12.0): `<sessions>/--<cwd 去掉开头的分隔符, / \ : 换成 ->--/<ISO 时间>_<sid>.jsonl`。
// 文件名里的时间戳由 pi 起会话时现定, 事先推不出来 —— 所以 pane 上是哪份会话只认 corps 扩展
// (cli/pi-extension.ts) 在 session_start 里报的映射 (同 codex 的 SessionStart 映射), 不按目录猜。
// 忙闲也由扩展按 agent_start / agent_settled 写进同一份映射: pi 的 TUI 读屏没有可靠的 spinner 判据。
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NormalizedContentBlock, NormalizedTranscriptLine } from "./cli-backends.js";
import { homeRef } from "./home.js";
import { expandHome } from "./paths.js";

export interface PiPaneSession {
  sessionId: string;
  jsonlPath: string;
  cwd: string;
  pane: string;
  startedAt: number;
  /** pi 进程 pid: 映射说「忙」时先核对进程还在 (崩掉的进程留下的 busy 不算数)。 */
  pid: number;
  /** agent_start → true, agent_settled → false。 */
  busy: boolean;
}

let stateDir = homeRef("state");
export const bindPiStateDir = (dir: string): void => { stateDir = dir; };

const PANE_RE = /^%\d+$/;
const mapPath = (dir: string, pane: string): string => join(expandHome(dir), "pi-panes", `${pane.slice(1)}.json`);

/** 扩展在 session_start / agent_start / agent_settled 时调: 原子写, 读侧永远看不到半份。 */
export const recordPiPaneSession = (session: PiPaneSession, dir = stateDir): void => {
  if (!PANE_RE.test(session.pane)) return;
  const path = mapPath(dir, session.pane);
  mkdirSync(join(expandHome(dir), "pi-panes"), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(session));
  renameSync(temp, path);
};

export const piSessionForPane = (pane: string, dir = stateDir): PiPaneSession | undefined => {
  if (!PANE_RE.test(pane)) return undefined;
  try {
    const s = JSON.parse(readFileSync(mapPath(dir, pane), "utf8")) as PiPaneSession;
    return s.pane === pane && typeof s.sessionId === "string" && typeof s.jsonlPath === "string"
      && typeof s.cwd === "string" && typeof s.startedAt === "number" ? s : undefined;
  } catch { return undefined; }
};

/** cwd → 项目目录段: `/Users/zyy` → `--Users-zyy--`。 */
export const encodePiProjectDir = (absCwd: string): string =>
  `--${absCwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;

/** 头一行 `{"type":"session","id":…}` 里的会话 id (文件名不合 `<ts>_<sid>` 时才读)。 */
const headerId = (path: string): string | undefined => {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(4096);
      const line = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8").split("\n", 1)[0]!;
      const h = JSON.parse(line) as { type?: string; id?: unknown };
      return h.type === "session" && typeof h.id === "string" ? h.id : undefined;
    } finally { closeSync(fd); }
  } catch { return undefined; }
};

/** `<ts>_<sid>.jsonl` → sid; `--session <任意路径>` 起的会话文件名不合格式, 退回读头。 */
export const piSessionIdOf = (path: string, name: string): string | undefined =>
  /^[^_]+_(.+)\.jsonl$/.exec(name)?.[1] ?? headerId(path);

/** 一个项目目录下的全部会话。 */
export const piSessionsIn = (dir: string): Array<{ sessionId: string; jsonlPath: string }> => {
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { return []; }
  return names.flatMap((n) => {
    const jsonlPath = join(dir, n);
    const sessionId = piSessionIdOf(jsonlPath, n);
    return sessionId ? [{ sessionId, jsonlPath }] : [];
  });
};

/** 转录根下 sid 的候选路径 (全部项目目录里 `*_<sid>.jsonl`)。 */
export const piFindSession = (root: string, sid: string): string[] => {
  let dirs: string[];
  try { dirs = readdirSync(root); } catch { return []; }
  return dirs.flatMap((d) => {
    try { return readdirSync(join(root, d)).filter((n) => n.endsWith(`_${sid}.jsonl`)).map((n) => join(root, d, n)); }
    catch { return []; }
  });
};

// ── 转录方言 → Claude TranscriptLine ─────────────────────────────────
// 每行一个树节点 (id / parentId); message 节点的 role: user | assistant | toolResult | system |
// custom | bashExecution | branchSummary | compactionSummary。assistant 的 content 是
// text / thinking / toolCall{id,name,arguments}; stopReason: stop | length | toolUse | error | aborted。

type PiBlock = { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown };

const textOf = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? (content as PiBlock[]).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("") : "";

const blockOf = (b: PiBlock): NormalizedContentBlock[] => {
  if (b?.type === "text") return b.text ? [{ type: "text", text: b.text }] : [];
  if (b?.type === "thinking") return b.thinking ? [{ type: "thinking", thinking: b.thinking }] : [];
  if (b?.type === "toolCall") return [{ type: "tool_use", id: b.id, name: b.name, input: b.arguments ?? {} }];
  return [];
};

// stop / length / aborted 之后不会再有这一轮的输出 = 硬轮终。error 可能被 pi 自动重试接上, 只算软收口。
const HARD_END = new Set(["stop", "length", "aborted"]);

const usageOf = (u: Record<string, unknown> | undefined) => u && {
  input_tokens: Number(u.input ?? 0),
  output_tokens: Number(u.output ?? 0),
  cache_read_input_tokens: Number(u.cacheRead ?? 0),
  cache_creation_input_tokens: Number(u.cacheWrite ?? 0),
};

export const normalizePi = (raw: unknown): NormalizedTranscriptLine | null => {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;
  if (r.type !== "message" || !r.message || typeof r.message !== "object") return null;
  const m = r.message as Record<string, any>;
  const base = { uuid: r.id as string | undefined, parentUuid: (r.parentId ?? undefined) as string | undefined, timestamp: r.timestamp as string | undefined };
  if (m.role === "user") return { ...base, type: "user", message: { role: "user", content: textOf(m.content) } };
  if (m.role === "assistant") {
    const stop = m.stopReason as string | undefined;
    return {
      ...base,
      type: "assistant",
      ...(typeof m.thinkingLevel === "string" ? { effort: m.thinkingLevel } : {}),
      ...(stop === "error" ? { softTurnEnd: true } : {}),
      message: {
        role: "assistant",
        content: (Array.isArray(m.content) ? m.content as PiBlock[] : []).flatMap(blockOf),
        id: (m.responseId ?? r.id) as string | undefined,
        model: m.model as string | undefined,
        usage: usageOf(m.usage),
        ...(stop && HARD_END.has(stop) ? { stop_reason: "end_turn" } : stop === "toolUse" ? { stop_reason: "tool_use" } : {}),
      },
    };
  }
  if (m.role === "toolResult")
    return { ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: textOf(m.content) }] } };
  // system (提示词 / 工具表快照) · custom (扩展注入) · bashExecution (人敲的 `!`) · 摘要类: 不是对话轮。
  return null;
};
