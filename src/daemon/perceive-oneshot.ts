// perceptron 一次性判决的 daemon 外壳 (纯核在 shared/perceive-oneshot.ts)。
//
// 谁调: room-hub 唤醒 perceptron 时 (deliver 的 `perceive` 口子) 不贴 pane, 改调这里: 对这一批里每个 room
// 取「还在等判决的那句人话」(awaitingVerdict, 与 monitor-fallback 同一口径), 拼事实 → 一次 `-p` → 解析 →
// 照 room_activate 的校验落 perceive op。
// 兜底: 调用失败 / 超时 / 解析不出 / 判决被拒 → 直接代写判决交 host (人话不悬空); 但那句话已被判过或已被
// 更新的人话取代时什么都不做 (新的那句有它自己的唤醒)。总是回 "ok": 游标前进, 不在泵上重试 —— 重试由
// monitor-fallback 的 recheck trigger 管 (它再唤醒一次就再判一次)。
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { Logger } from "pino";
import { augmentedPath } from "../shared/exec-path.js";
import { clipLine } from "../shared/std.js";
import type { MsgRow, RoomState } from "../shared/room.js";
import { awaitingVerdict } from "../shared/monitor-fallback.js";
import { FRESH_STREAK, parseVerdict, perceivePrompt, stepStreak, type FailStreak, type PerceiveFacts } from "../shared/perceive-oneshot.js";
import { errText } from "./last-response.js";

export interface OneShotPerceiveDeps {
  log?: Logger;
  now?: () => number;
  stateOf: (room: string) => RoomState | undefined;
  factsOf: (s: RoomState, row: MsgRow) => PerceiveFacts;
  /** 一次性调模型: prompt 进, 原文出; 抛 / 超时 = 失败。 */
  generate: (prompt: string) => Promise<string>;
  /** 照 room_activate 落判决 (refs = 名字 / `host`; 空 = 判不回应)。 */
  activate: (room: string, re: string, refs: readonly string[], why: string) => { ok: true } | { ok: false; reason: string };
  handToHost: (room: string, row: MsgRow, why: string) => boolean;
  /** 全局并发闸 (createLimiter().run): 只包「拼 prompt + 调模型」, 排队时间不计超时。不给 = 不限。 */
  slot?: <T>(f: () => Promise<T>) => Promise<T>;
  /** 设置隔离实际生效时返回要给人看的提示 (shared SETTINGS_HINT), 否则 "" —— 每次失败的 warn 带上它, 连续失败时单独告警一次; 每次现读 (isolateSettings 是热配置)。 */
  settingsHint?: () => string;
  /** 每次判决的输入 / 输出留档 (rolepage 的 monitor 判断详情读它); 不给 = 不留。 */
  record?: (r: PerceiveRun) => void;
}

/** 一次判决的留档: 喂了什么、回了什么、结局。 */
export interface PerceiveRun {
  room: string;
  re: string;
  input: string;
  output?: string;
  outcome: "verdict" | "host" | "skipped";
  why?: string;
  ms: number;
}

export const createOneShotPerceiver = (d: OneShotPerceiveDeps) => {
  const now = (): number => d.now?.() ?? Date.now();
  /** 连续失败状态 (全局一份, 与并发闸互不相干: 闸只管排队, 计数只看结果)。 */
  let streak: FailStreak = FRESH_STREAK;
  const record = (ok: boolean, why: string): string => {
    const hint = d.settingsHint?.() ?? "";
    const r = stepStreak(streak, ok, !!hint);
    streak = r.next;
    if (r.warn) d.log?.warn({ fails: streak.fails, why }, `perceptron: 一次性判决连续失败 ${streak.fails} 次 · ${hint}`);
    return hint;
  };
  /** 判一个 room 的待判人话 (没有就什么都不做)。 */
  const judgeRoom = async (room: string): Promise<void> => {
    const s = d.stateOf(room);
    const row = s ? awaitingVerdict(s, now()) : undefined;
    if (!s || !row) return;
    const t0 = now();
    let output: string | undefined;
    let why: string;
    let hint = "";
    let input: string | undefined; // 排队后现取最新事实拼出的 prompt (留档用)
    const keep = (outcome: PerceiveRun["outcome"], w?: string): void =>
      d.record?.({ room, re: row.id, input: input ?? "", ...(output !== undefined ? { output } : {}), outcome, ...(w ? { why: w } : {}), ms: now() - t0 });
    try {
      // 排队等到名额再拼事实: 等的这段里那句可能已被判过 / 被取代, 那就不白起一个子进程; 事实也取最新的。
      const raw = await (d.slot ?? ((f) => f()))(async () => {
        const cur = d.stateOf(room);
        if (!cur || awaitingVerdict(cur, now())?.id !== row.id) return undefined;
        input = perceivePrompt(d.factsOf(cur, row));
        return d.generate(input);
      });
      if (raw === undefined) return;
      output = raw;
      const v = parseVerdict(raw);
      if (v) {
        const r = d.activate(room, row.id, v.to, v.reason);
        record(true, "");
        if (r.ok) { keep("verdict"); d.log?.info({ room, re: row.id, to: v.to, why: v.reason, ms: now() - t0 }, "perceptron: 一次性判决"); return; }
        why = "判决被拒 (" + r.reason + ")";
      } else { why = "判决输出解析不出"; hint = record(false, why); }
    } catch (e) { why = "一次性判决失败 (" + errText(e).slice(0, 200) + ")"; hint = record(false, why); }
    // 等模型这段时间里它可能已被判过 / 被新人话取代: 那就不再代判。
    const still = d.stateOf(room);
    if (!still || awaitingVerdict(still, now())?.id !== row.id) { keep("skipped", why); return; }
    const ok = d.handToHost(room, row, "perceptron " + why + ", 交 host");
    keep(ok ? "host" : "skipped", why);
    d.log?.warn({ room, re: row.id, why, toHost: ok }, "perceptron: 一次性判决没成, 转 host" + (hint ? " · " + hint : ""));
  };
  return async (rooms: ReadonlyMap<string, readonly MsgRow[]>): Promise<"ok"> => {
    for (const room of rooms.keys()) await judgeRoom(room);
    return "ok";
  };
};

/** 跑一次 CLI 的 `-p` (参数由后端的 oneShotArgs 给): stdout 即原文; 超时 / 非零退出都抛。
 *  cwd 固定在 stateDir 下的专用目录, 免得 CLI 在随机目录建 project 目录。 */
export const runOneShot = (bin: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<string> =>
  new Promise((resolve, reject) => {
    mkdirSync(cwd, { recursive: true });
    const child = execFile(bin, [...args], { cwd, timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...process.env, PATH: augmentedPath(process.env.PATH) } },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message.split("\n")[0]} · exit ${String(err.code)}${err.killed ? " (timeout)" : ""} · ${clipLine(stderr || stdout, 300)}`)) : resolve(stdout)));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
  });
