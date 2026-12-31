// 全场 pane 一张表: 一次 `tmux list-panes -a` 同时回答「在不在 / 前台是不是 shell / 最近一次输出 / cwd」,
// 供只读的状态探针与定时器共用, 代替逐 pane 各 spawn 一次 display-message / capture-pane。
// 为什么值得: 每次 tmux spawn 都要 fork 整个 daemon (常驻 ~400MB, 页表拷贝同步堵事件循环 ~20ms);
// 空闲时状态探针 (判忙 / 探活 / 名册) + 哨兵 + 漂移跟随合计 ~3 次/秒, CPU profile 里 spawn 是最大的自耗时。
//
// 新鲜度: 表最多旧 TABLE_TTL_MS (3s = 漂移跟随的节拍: 它每拍取一次, 同一窗口里的判忙 / 名册 / 哨兵都蹭这一份);
// 同一时刻的并发问询共用一次 spawn (in-flight 合并)。daemon 自己建 / 杀 pane 或往 pane 里输入
// (tmuxPaneMutations 计数) 之后第一次问询必重取 —— 旧表不能把刚杀的 pane 报成活着, 也不能让刚投递的那块
// pane 的判忙拿投递前的活动时间去复用旧屏。
// 只给**只读**判断用 (判忙、名册、探活展示); 注入 / 重生 / 收 pane 这类动作照旧现问 tmux。
import { runTmux, tmuxPaneMutations, type ExecResult } from "../spawn-tmux.js";
import { memoAfter, pickerDue, type GateMemo } from "./picker-gate.js";

export interface PaneRow {
  /** window_activity (秒): 这块 pane 所在窗口最近一次有输出的时刻。 */
  act: number;
  /** pane_current_command: 前台进程名 (shell = 里面的 CLI 已退出)。 */
  cmd: string;
  /** pane_current_path。 */
  cwd: string;
}
export interface PaneTable {
  rows: ReadonlyMap<string, PaneRow>;
  /** 表里最大的 pane 号: tmux 在一个 server 生命周期内单调编号、不复用, 号不大于它却不在表里 = 已经没了。 */
  maxId: number;
}

// cwd 放最后: 路径里万一带 tab, 也只会落在最后一列里。
export const PANE_TABLE_FORMAT = "#{pane_id}\t#{window_activity}\t#{pane_current_command}\t#{pane_current_path}";
export const TABLE_TTL_MS = 3_000;

const paneNum = (id: string): number => (/^%\d+$/.test(id) ? Number(id.slice(1)) : NaN);

/** `list-panes -a -F PANE_TABLE_FORMAT` 的 stdout → 表 (坏行丢弃)。 */
export const parsePaneTable = (stdout: string): PaneTable => {
  const rows = new Map<string, PaneRow>();
  let maxId = -1;
  for (const line of stdout.split("\n")) {
    const [id = "", act = "", cmd = "", ...cwd] = line.replace(/\r$/, "").split("\t");
    const n = paneNum(id);
    if (!Number.isInteger(n)) continue;
    rows.set(id, { act: parseInt(act, 10) || 0, cmd, cwd: cwd.join("\t") });
    maxId = Math.max(maxId, n);
  }
  return { rows, maxId };
};

/** 这块 pane 在不在: true 在 / false 确定不在 / undefined 说不准 (非 tmux pane、或号比表新 = 表之后才生的) → 调用方现问。 */
export const presentIn = (t: PaneTable, pane: string): boolean | undefined => {
  if (t.rows.has(pane)) return true;
  const n = paneNum(pane);
  return Number.isInteger(n) && n <= t.maxId ? false : undefined;
};

const SHELL_RE = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh)$/;
/** 前台命令是个 shell = pane 里的 AI 会话已经退出 (或从没起来)。 */
export const isShellCommand = (cmd: string): boolean => SHELL_RE.test(cmd.trim());

export interface PaneTableSource {
  /** 当前的表; tmux 问不出来 = undefined (调用方退回逐 pane 现问)。 */
  get: () => Promise<PaneTable | undefined>;
}

export const createPaneTable = (
  run: (args: string[]) => Promise<Pick<ExecResult, "ok" | "stdout">> = runTmux,
  mutations: () => number = tmuxPaneMutations,
  now: () => number = Date.now,
  ttlMs = TABLE_TTL_MS,
): PaneTableSource => {
  let cur: { at: number; gen: number; p: Promise<PaneTable | undefined> } | undefined;
  return {
    get: () => {
      const t = now(), gen = mutations();
      if (!cur || t - cur.at >= ttlMs || cur.gen !== gen) {
        cur = { at: t, gen, p: run(["list-panes", "-a", "-F", PANE_TABLE_FORMAT]).then((r) => (r.ok ? parsePaneTable(r.stdout) : undefined), () => undefined) };
      }
      return cur.p;
    },
  };
};

/** 按活动时间门控的读屏 (判忙用): 输出没动过 (表里的活动秒数没变、且上回抓时已落定) 的 pane 复用上一次抓到的屏,
 *  再静也每 REFRESH_MS 重抓一次 —— 与 picker 哨兵同一道门 (picker-gate.ts)。空屏 (抓失败) 不记。 */
const GATED_MAX = 512;
export const createGatedCapture = (
  table: PaneTableSource,
  capture: (pane: string, rows: number) => Promise<string>,
  now: () => number = Date.now,
) => {
  const memo = new Map<string, { gate: GateMemo; out: string }>();
  return async (pane: string, rows: number): Promise<string> => {
    const act = (await table.get())?.rows.get(pane)?.act;
    const key = `${pane}|${rows}`;
    const hit = memo.get(key);
    if (hit && act !== undefined && !pickerDue({ memo: hit.gate, act, now: now(), modal: false })) return hit.out;
    const at = now();
    const out = await capture(pane, rows);
    const gate = out ? memoAfter(act, at) : undefined;
    memo.delete(key);
    if (gate) memo.set(key, { gate, out });
    while (memo.size > GATED_MAX) memo.delete(memo.keys().next().value as string);
    return out;
  };
};

/** 进程内共用的那一张。 */
export const paneTable: PaneTableSource = createPaneTable();
