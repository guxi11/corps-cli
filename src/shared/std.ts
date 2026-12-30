// Primitives small enough that every module was re-deriving its own copy.
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `e.message` for an Error, `String(e)` for anything else thrown. */
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `e.code` of a Node errno error as a string ("" when absent). */
export const errCode = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? "");

/** Escape regex metacharacters so `s` matches literally inside a `new RegExp`. */
export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** HTML-escape text for element or attribute context (`& < > " '`). */
export const escHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

/** Two-digit zero pad — clock / date fields. */
export const pad2 = (n: number): string => String(n).padStart(2, "0");

/** UTF-8 byte length — the unit chat transports cap messages in. */
export const byteLen = (s: string): number => Buffer.byteLength(s, "utf8");

/** Order-preserving de-duplication. */
export const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

/** `""` for anything that is not a string. */
export const strOrEmpty = (v: unknown): string => (typeof v === "string" ? v : "");

/** Trim, then collapse every whitespace run to one space. */
export const squeeze = (s: string): string => s.trim().replace(/\s+/g, " ");

/** Drop markdown punctuation (`*_~|#>` and backticks) and flatten to one line — for matching, not display. */
export const stripMdMarks = (s: string): string => s.replace(/[`*_~|#>]/g, "").replace(/\s+/g, " ").trim();

/** Cut at `max` chars, marking the cut with an ellipsis. */
export const truncate = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max)}…`);

/** Like `truncate`, but the ellipsis counts toward `max` — the result never exceeds it (cards with a hard field limit). */
export const truncateTo = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Same, but says how much was dropped — for tails a reader may want to chase. */
export const truncateWithCount = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max})`;

/** Flatten to a single line first — for text going into a one-line bubble. */
export const clipLine = (s: string, max: number): string => truncate(s.replace(/\s+/g, " ").trim(), max);

/** `Promise.all(xs.map(f))` 但同时在飞的不超过 `limit` 个。
 *
 *  存在的理由是一次真实事故: 一个 `Promise.all` 铺在几百个 target 上, 每个各自
 *  spawn 两次 tmux —— 七百个并发子进程瞬间打穿 fd 上限, tmux server 被拖垮,
 *  守护进程随后崩进重启循环 (同 CLAUDE.md 记的 launchd fd 那一条)。凡是 f 会
 *  spawn 进程或开文件的, 就不该用裸 Promise.all。
 *  结果顺序与输入一致。 */
export const mapLimit = async <T, R>(
  xs: readonly T[],
  limit: number,
  f: (x: T, i: number) => Promise<R>,
): Promise<R[]> => {
  const out = new Array<R>(xs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < xs.length; i = next++) out[i] = await f(xs[i]!, i);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, xs.length)) }, worker));
  return out;
};

/** 全局并发闸: 同时在跑的 `run` 不超过 `maxOf()` (每次现读, 热配置; ≤0 = 不限); 超限的按到达顺序排队 (FIFO, 不丢不饿死)。
 *  名额在 `f` 结束 (含抛错) 时一定归还 —— 子进程异常退出不会占住名额。 */
export const createLimiter = (maxOf: () => number) => {
  let active = 0;
  const waiting: Array<() => void> = [];
  const pump = (): void => {
    while (waiting.length && (maxOf() <= 0 || active < maxOf())) { active++; waiting.shift()!(); }
  };
  const run = async <T>(f: () => Promise<T>): Promise<T> => {
    await new Promise<void>((go) => { waiting.push(go); pump(); });
    try { return await f(); } finally { active--; pump(); }
  };
  return { run, stats: () => ({ active, queued: waiting.length }) };
};

/** Substitute `{{…}}` refs from a context map. Unknown keys are left verbatim —
 *  a prompt legitimately containing `{{foo}}` shouldn't be silently emptied. */
export const interpolate = (
  template: string,
  ctx: Readonly<Record<string, string>>,
): string =>
  template.replace(/\{\{\s*#?([\p{L}\p{N}_-]+)\s*\}\}/gu, (whole, key: string) =>
    key in ctx ? ctx[key]! : whole,
  );

/** 把异步任务排成一条队: 同一时刻只跑一个, 后来的等前一个结束 (前一个抛错不影响后面)。
 *  给「每个调用都很重」的读路径防并发叠加用 (room_search 解压冷账本)。 */
export const createSerial = (): (<T>(fn: () => Promise<T>) => Promise<T>) => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
};
