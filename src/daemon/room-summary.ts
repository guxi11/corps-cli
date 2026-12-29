// room 一句话摘要 (chat 对话列表标题的「话题」部分): LLM 生成, daemon 侧缓存, 永不阻塞列表。
//
// 同步读 / 异步写, 和 channel-title.ts 同一个形状: `get` 只读缓存 (facts 是同步拼的), `warm` 把过期 / 没有的 room
// 挂到后台串行生成 —— 生成完的那一轮 facts 不赶趟, 下一轮前端轮询就带上了。没有摘要 (生成中 / 失败 / 没开) = 空串,
// 前端回落到现有标题。摘要随 room 变化适度刷新: 账本 seq 前进且距上次生成满 refreshMs 才重生成, 不是每条消息一次。
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { rowText, type MsgRow, type RoomState, type Who } from "../shared/room.js";
import { augmentedPath } from "../shared/exec-path.js";
import { clipLine, truncate } from "../shared/std.js";
import { loadJsonMap, type JsonMap } from "../shared/json-map-store.js";

export interface SummaryEntry { text: string; /** 生成时账本的最后一条消息 seq。 */ seq: number; at: number }

/** 摘要最长字数 (前端标题里还有成员名, 过长只会被省略号吃掉)。 */
export const SUMMARY_MAX = 24;
const TAIL_ROWS = 14, ROW_CHARS = 160;

/** 送进模型的账本尾部: 最近 TAIL_ROWS 条人 / 成员发的话 (系统 / daemon / 触发行不算对话), 每条压成一行。没有可读的话 = ""。 */
export const summaryInput = (s: Pick<RoomState, "msgs" | "title">, nameOf: (w: Who) => string): string =>
  s.msgs
    .filter((m: MsgRow) => m.author.kind !== "daemon" && m.kind !== "system" && m.kind !== "trigger")
    .slice(-TAIL_ROWS)
    .map((m) => nameOf(m.author) + ": " + clipLine(rowText(m), ROW_CHARS))
    .filter((l) => l.length > 3)
    .join("\n");

export const summaryPrompt = (title: string, input: string): string =>
  (title ? "房间名: " + title + "\n" : "") + "最近的对话:\n" + input +
  `\n\n用不超过 ${SUMMARY_MAX - 6} 个字概括这个房间现在在做什么 (名词短语, 不要主语, 不要句号, 不要引号)。只输出概括本身。`;

/** 模型回的原文 → 一行短摘要: 取第一个非空行, 剥引号 / 项目符号 / 结尾标点, 硬截到 SUMMARY_MAX。空 = 不可用。 */
export const cleanSummary = (raw: string): string => {
  const line = raw.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const bare = line.replace(/^[-*•>\s"'“”‘’「『`]+|["'“”‘’」』`。.!！\s]+$/g, "").replace(/^(概括|摘要|总结)[:：]\s*/, "");
  return truncate(bare, SUMMARY_MAX);
};

/** 要不要 (重新) 生成: 没摘要 → 要; 有摘要但账本前进了且满 refreshMs → 要; 上次尝试失败不满 retryMs → 不要。 */
export const summaryDue = (
  e: SummaryEntry | undefined, lastSeq: number, tried: number | undefined, now: number, refreshMs: number, retryMs: number,
): boolean => {
  if (tried !== undefined && now - tried < retryMs) return false;
  return !e || (lastSeq > e.seq && now - e.at >= refreshMs);
};

export interface RoomSummaries {
  /** 缓存里的摘要; 没有 = ""。 */
  get(id: string): string;
  /** 把这些 room 里该刷新的挂到后台串行生成 (不等, 永不抛; 一次最多排 perPass 个, 最近活跃的先)。 */
  warm(ids: readonly string[]): void;
}

export interface RoomSummariesOpts {
  stateOf: (id: string) => RoomState | undefined;
  nameOf: (w: Who) => string;
  /** 一次性调模型: 入参是完整 prompt, 出参是模型原文; 抛 / 超时 = 这一轮失败。 */
  generate: (prompt: string) => Promise<string>;
  file: string;
  now?: () => number;
  refreshMs?: number;
  retryMs?: number;
  perPass?: number;
  onFail?: (id: string, err: unknown) => void;
}

export const createRoomSummaries = (o: RoomSummariesOpts): RoomSummaries => {
  const now = o.now ?? Date.now, refreshMs = o.refreshMs ?? 10 * 60_000, retryMs = o.retryMs ?? 5 * 60_000, perPass = o.perPass ?? 3;
  const store: JsonMap<SummaryEntry> = loadJsonMap<SummaryEntry>(o.file);
  const tried = new Map<string, number>();
  const queued = new Set<string>();
  let running: Promise<void> = Promise.resolve();
  const lastSeqOf = (s: RoomState | undefined): number => s?.msgs.reduce((m, r) => Math.max(m, r.seq), 0) ?? 0;
  const run = async (id: string, input: string): Promise<void> => {
    try {
      const s = o.stateOf(id);
      if (!s) return;
      const text = cleanSummary(await o.generate(summaryPrompt(s.title ?? s.alias ?? "", input)));
      if (text) { store.set(id, { text, seq: lastSeqOf(s), at: now() }); tried.delete(id); }
    } catch (err) {
      o.onFail?.(id, err);
    } finally { queued.delete(id); }
  };
  return {
    get: (id) => store.get(id)?.text ?? "",
    warm: (ids) => {
      const t = now();
      // 先按判据筛「该刷新」的, 再挑前 perPass 个有话可概括的 (没有可读对话的 room 不占名额, 也不空转一次模型调用)。
      ids.filter((id) => !queued.has(id) && summaryDue(store.get(id), lastSeqOf(o.stateOf(id)), tried.get(id), t, refreshMs, retryMs))
        .flatMap((id) => { const s = o.stateOf(id), input = s ? summaryInput(s, o.nameOf) : ""; if (!input) tried.set(id, t); return input ? [{ id, input }] : []; })
        .slice(0, perPass)
        .forEach(({ id, input }) => {
          queued.add(id); tried.set(id, t);   // 先记一次尝试: 排队期间不重复入队, 失败 / 空串自然进 retryMs
          running = running.then(() => run(id, input));
        });
    },
  };
};

/** 一次性跑 `claude -p` (不落会话、不挂 MCP / skill / 用户 settings 的 hook, 不给工具): 只吃 stdin 的 prompt, 吐一段文字。
 *  cwd 固定在 stateDir 下的专用目录, 免得 CLI 在随机目录建 project 目录; 超时 / 非零退出都抛。 */
export const claudeOneShot = (bin: string, model: string, stateDir: string, timeoutMs = 120_000) => (prompt: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const cwd = join(stateDir, "summary-cwd");
    mkdirSync(cwd, { recursive: true });
    const args = ["-p", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--tools", "", "--setting-sources", "", ...(model ? ["--model", model] : [])];
    const child = execFile(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...process.env, PATH: augmentedPath(process.env.PATH) } },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message.split("\n")[0]} · exit ${String(err.code)}${err.killed ? " (timeout)" : ""} · ${clipLine(stderr || stdout, 300)}`)) : resolve(stdout)));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(prompt);
  });
