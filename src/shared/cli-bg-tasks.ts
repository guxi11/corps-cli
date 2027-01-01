// 成员自己起的后台任务账 —— 从它的 transcript 认出来, 不要成员登记 (设计 docs/design/bg-task-wake.md)。
//
// CLI 的后台任务 (Bash run_in_background / 超时自动转后台、Agent 异步派发、Monitor) 的完成通知
// (`<task-notification>`) 是**那个 CLI 进程**自己发给自己的: 进程一换 (pane 死了被 --resume 重生、
// 被回收、daemon 重启丢了 headless 子进程), 没等到通知的任务就永远等不到了, 而模型的上下文里还写着
// 「你会被通知」—— 它会闲着干等。这里是纯折叠 (起了哪些、哪些已收到通知 / 被停掉) 与几条纯判定;
// 进程边界 (重生那一刻) 与写账本由 daemon/bg-lost.ts 接线。认不出的格式 (Codex / CodeBuddy) 折出空账, 退回死叶子催办。
import { SYSTEM_HEAD } from "./brand-ids.js";
import { holderOf, openDuties, sameWho, type RoomState, type Who } from "./room.js";
import { clipLine } from "./std.js";

export type BgKind = "bash" | "agent" | "monitor";
export interface BgTask { id: string; kind: BgKind; at: number; label: string; outputFile?: string }

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const blocksOf = (o: Json): Json[] => {
  const c = obj(o.message)?.content;
  return Array.isArray(c) ? c.map(obj).filter((b): b is Json => !!b) : [];
};

const NOTIF_ID_RE = /<task-notification>[\s\S]*?<task-id>([^<\s]+)<\/task-id>/g;
/** CLI 自己插进来的通知所在的文本 (排队行 / 排队附件 / 老版本的 user 纯文本); 不看 tool_result —— 那里引用的通知原文不是通知。 */
const notifTextOf = (o: Json): string => {
  if (o.type === "queue-operation") return str(o.content) ?? "";
  const att = obj(o.attachment);
  if (att?.type === "queued_command") return str(att.prompt) ?? "";
  if (o.type !== "user") return "";
  const c = obj(o.message)?.content;
  if (typeof c === "string") return c;
  return blocksOf(o).filter((b) => b.type === "text").map((b) => str(b.text) ?? "").join("\n");
};

/** 一条 tool_result 是不是「起了一个后台任务」: 三种 CLI 回包形状 (实测 claude 2.x transcript)。 */
const startOf = (r: Json, use: { name: string; input: Json } | undefined): Omit<BgTask, "at"> | undefined => {
  const input = use?.input ?? {};
  const desc = str(input.description);
  const bash = str(r.backgroundTaskId);
  if (bash) return { id: bash, kind: "bash", label: clipLine(desc ?? str(input.command) ?? "", 80), ...(str(r.backgroundOutputPath) ? { outputFile: str(r.backgroundOutputPath) } : {}) };
  const agent = r.status === "async_launched" ? str(r.agentId) : undefined;
  if (agent) return { id: agent, kind: "agent", label: clipLine(str(r.description) ?? desc ?? "", 80), ...(str(r.outputFile) ? { outputFile: str(r.outputFile) } : {}) };
  const mon = use?.name === "Monitor" ? str(r.taskId) : undefined;
  if (mon) return { id: mon, kind: "monitor", label: clipLine(desc ?? str(input.command) ?? "", 80) };
  return undefined;
};

/** 折一段 transcript (jsonl 原文, 可以是尾巴: 首行残缺丢掉) → 还没收到完成通知、也没被 TaskStop / KillShell 停掉的后台任务, 按起的先后。 */
export const openBgTasks = (raw: string): BgTask[] => {
  const uses = new Map<string, { name: string; input: Json }>();
  const open = new Map<string, BgTask>();
  for (const line of raw.split("\n")) {
    if (!line.includes("{")) continue;
    let o: Json;
    try { o = JSON.parse(line) as Json; } catch { continue; }
    const at = Date.parse(str(o.timestamp) ?? "") || 0;
    for (const b of blocksOf(o)) {
      if (b.type !== "tool_use") continue;
      const input = obj(b.input) ?? {};
      uses.set(str(b.id) ?? "", { name: str(b.name) ?? "", input });
      if (b.name === "TaskStop" || b.name === "KillShell" || b.name === "KillBash") {
        const id = str(input.task_id) ?? str(input.shell_id) ?? str(input.id);
        if (id) open.delete(id);
      }
    }
    const r = obj(o.toolUseResult);
    if (r) {
      const useId = blocksOf(o).find((b) => b.type === "tool_result")?.tool_use_id;
      const t = startOf(r, uses.get(str(useId) ?? ""));
      if (t) open.set(t.id, { ...t, at });
    }
    const text = notifTextOf(o);
    if (text.includes("<task-notification>")) for (const m of text.matchAll(NOTIF_ID_RE)) open.delete(m[1]!);
  }
  return [...open.values()];
};

export const SYS_BG_LOST = "bg-lost";

/** 输出文件此刻的样子 (daemon 现 stat): 还在长 = 进程可能还活着 (孤儿), 没了 = 只能重跑。 */
export interface OutputFacts { size: number; mtimeMs: number }
const KIND_LABEL: Record<BgKind, string> = { bash: "bash", agent: "agent", monitor: "monitor" };
const ago = (now: number, t: number): string => `${Math.max(0, Math.round((now - t) / 60_000))} 分钟前`;

/** 一行 bg-lost 清单: `- <kind> <id> · <描述> · 起于 N 分钟前 · 输出 <路径> (…)`。`reportedBgIds` 按同一格式读回 (账本去重)。 */
const taskLine = (t: BgTask, now: number, facts: (path: string) => OutputFacts | undefined): string => {
  const f = t.outputFile ? facts(t.outputFile) : undefined;
  const out = !t.outputFile ? "" : ` · 输出 ${t.outputFile} (${f ? `${f.size} 字节, 最后写入 ${ago(now, f.mtimeMs)}` : "文件已不在"})`;
  return `- ${KIND_LABEL[t.kind]} ${t.id} · ${t.label || "(无描述)"} · 起于 ${ago(now, t.at)}${out}`;
};

/** bg-lost trigger 行的正文: 点明通知不会再来、该怎么收拾 (看输出 → 没跑完就重跑 → 照常交代这条 duty)。 */
export const bgLostText = (duty: string, tasks: readonly BgTask[], now: number, facts: (path: string) => OutputFacts | undefined): string =>
  [
    `${SYSTEM_HEAD}你的会话进程换过了 (pane 重生), 之前起的这些后台任务在旧进程里没等到完成通知, 重生后也没有补报 —— 通知只发给起它的那个进程, **不会再来了**, 别再等:`,
    ...tasks.map((t) => taskLine(t, now, facts)),
    `先读输出文件看结果 (还在增长 = 旧进程的子进程可能还在跑, 用 run_in_background 起一个等它的命令); 没跑完 / 文件没了就重跑。然后照常推进 ${duty}: 有新事实 chat_reply progress, 做完 done。`,
  ].join("\n");

const LINE_ID_RE = /^- (?:bash|agent|monitor) (\S+) · /gm;
/** 账本里已经告诉过的任务 id (bg-lost 行正文里的清单): 同一任务只报一次, 下一次重生不再报。 */
export const reportedBgIds = (texts: Iterable<string>): Set<string> =>
  new Set([...texts].flatMap((t) => [...t.matchAll(LINE_ID_RE)].map((m) => m[1]!)));

/** 账本里给 holder 的 bg-lost 行正文 (所有 room): `reportedBgIds` 的输入。 */
export const bgLostTextsTo = (states: Iterable<RoomState>, holder: Who): string[] =>
  [...states].flatMap((s) => s.msgs.filter((r) => r.kind === "trigger" && r.sys === SYS_BG_LOST && (r.to ?? []).some((t) => sameWho(t, holder))).map((r) => r.text));

/** 重生那一刻丢掉的: 起于重生之前 (`before`)、不早于 `floor` (回看窗口 / 成员出生 —— 克隆的 transcript 以父亲的历史开头)、没报过。 */
export const lostAtRespawn = (tasks: readonly BgTask[], o: { before: number; floor: number; reported: ReadonlySet<string> }): BgTask[] =>
  tasks.filter((t) => t.at < o.before && t.at >= o.floor && !o.reported.has(t.id));

/** 活着的 pane 里有没有「它在等的」后台任务: 起于 `since` 之后 (等待窗口 / 成员出生, 取晚的)、没报过丢失的
 *  (--resume 把旧任务整段复制进新 jsonl, 报过的扣掉; 克隆继承的父亲历史早于出生)。 */
export const waitingOnBg = (tasks: readonly BgTask[], o: { since: number; reported: ReadonlySet<string> }): boolean =>
  tasks.some((t) => t.at >= o.since && !o.reported.has(t.id));

/** bg-lost 行挂在哪条 duty 上: holder 名下开着的 ask / task / 人话 duty 里最近开的那条 (join-req / need 不是它在做的活)。没有 = 没人在等它交代, 不写。 */
export const dutyToNudge = (states: Iterable<RoomState>, holder: Who): { room: string; msg: string } | undefined => {
  let best: { room: string; msg: string; at: number } | undefined;
  for (const s of states) {
    for (const d of openDuties(s)) {
      if (d.kind === "join-req" || d.kind === "need" || !sameWho(holderOf(s, d), holder)) continue;
      if (!best || d.at > best.at) best = { room: s.id, msg: d.msg, at: d.at };
    }
  }
  return best && { room: best.room, msg: best.msg };
};
