// picker 哨兵的「要不要这一拍抓屏」门: 哨兵每 5s 对每个有 pane 的会话 fork 一次 capture-pane, 43 个 pane 就是
// ~8.6 次/秒同步 fork (CPU profile: spawn 占墙钟 9%, 哨兵一项占其中近一半, 内存紧时单次 fork 100~400ms 堵主线程)。
// 一块没有任何输出的 pane 不可能凭空冒出确认框, 所以: 一次 `list-panes -a` 取全场 window_activity, 活动时间
// 没动、上回判过非 modal、且没到兜底刷新期的 pane 这拍跳过 —— 忙的 pane (spinner 每秒都在写) 照旧每拍抓。
// 纯函数, 状态由调用方持有。
export interface GateMemo { act: number; at: number }

/** 活动时间距「取快照的此刻」不足这么久就不信: window_activity 只有秒精度, 同一秒里后到的输出会让活动时间纹丝不动。 */
export const SETTLE_MS = 2_000;
/** 兜底: 再安静的 pane 也每隔这么久抓一次 (门判错 / tmux 活动时间不可信时的最后保险)。
 *  30s → 90s: 门本身靠得住 (框一弹出就有输出, 下一拍必抓), 兜底只防极少的误判; 30s 时光这一项就是
 *  「活 CLI pane 数 / 30」次/秒的 fork (10 个 pane = 0.33 次/秒), 是空闲 daemon 最大的一笔 spawn。 */
export const REFRESH_MS = 90_000;

/** `list-panes -a -F '#{pane_id}\t#{window_activity}'` 的 stdout → pane id → 活动秒数 (坏行丢弃)。 */
export const parseActivity = (stdout: string): Map<string, number> =>
  new Map(stdout.split("\n").flatMap((l) => {
    const [id = "", act = ""] = l.replace(/\r$/, "").split("\t");
    const n = parseInt(act, 10);
    return /^%\d+$/.test(id) && Number.isInteger(n) && n > 0 ? [[id, n] as const] : [];
  }));

export interface GateInput {
  memo: GateMemo | undefined;
  /** 此刻 tmux 报的活动秒数; undefined = 问不出 (一律抓)。 */
  act: number | undefined;
  now: number;
  /** 上回抓到的是确认框: 框还在就要每拍重读 (发卡失败要重试、本地按掉要作废卡)。 */
  modal: boolean;
}

/** 这拍要不要抓这块 pane。 */
export const pickerDue = ({ memo, act, now, modal }: GateInput): boolean =>
  modal || act === undefined || !memo || memo.act !== act || now - memo.at >= REFRESH_MS;

/** 正在干活的 pane (上回抓到的屏带 spinner 脚注) 抓屏的最长间隔。 */
export const BUSY_REFRESH_MS = 20_000;
/** 「输出还在动」: 最近一次输出距此刻不超过这么久。spinner 每秒刷一次, 但活动时间来自共用 pane 表 (最多旧 3s)
 *  且只有秒精度, 所以窗口要比 SETTLE_MS 宽。 */
export const BUSY_ACTIVE_MS = 6_000;

/** 忙 pane 这拍能不能跳过: 上回抓到 spinner (busyAt = 那次的时刻) 且输出还在动 = 它还在转圈干活。
 *  原生确认框一弹出就顶掉 spinner、屏随之静下来 —— 静过 BUSY_ACTIVE_MS 的那一拍照抓; 再忙也每 BUSY_REFRESH_MS 抓一次,
 *  兜住「框弹着 spinner 还在动」的 CLI。忙 pane 的屏每秒都在变, 不加这道门就是每拍一次 fork。 */
export const busySkip = ({ busyAt, act, now }: { busyAt: number | undefined; act: number | undefined; now: number }): boolean =>
  busyAt !== undefined && act !== undefined && now - act * 1000 < BUSY_ACTIVE_MS && now - busyAt < BUSY_REFRESH_MS;

/** 屏上一直摆着同一只框的 pane 这拍能不能跳过: 上回抓到框后已经处理过 (handled = 去重键已记下: 发了卡 / 判过不碰),
 *  且此后没有任何输出 (活动时间与上回抓时相同), 再抓也是同一屏同一结论。框被本地按掉 / 换了框都会有输出 → 下一拍照抓;
 *  发卡失败会清掉去重键 (handled=false) → 照抓重试。兜底每 REFRESH_MS 抓一次。
 *  (实测有 pane 在原生框上停了十几个小时, 以前它每 5s 一次 fork, 一个 pane 就是 0.2 次/秒。) */
export const modalStill = ({ memo, act, now, handled }: { memo: GateMemo | undefined; act: number | undefined; now: number; handled: boolean }): boolean =>
  handled && !!memo && act !== undefined && memo.act === act && now - memo.at < REFRESH_MS;

/** 抓完后记什么: 活动时间太新 (还没「落定」) 就不记, 下一拍无条件再抓。 */
export const memoAfter = (act: number | undefined, now: number): GateMemo | undefined =>
  act !== undefined && now - act * 1000 >= SETTLE_MS ? { act, at: now } : undefined;
