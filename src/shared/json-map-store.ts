// Keyed JSON file that writes through on every mutation — shared by daemon
// stores for mirror attachments, wizard identities and recovery ledgers.
//
// Tolerant at both ends on purpose: a corrupt file reads as empty and a failed
// write is swallowed. Everything kept here is recovery state, so losing it
// costs a re-attach — never a live session. Strict callers opt into atomic,
// durable writes and reject corrupt data/write failures.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { expandHome } from "./paths.js";

export interface JsonMap<T> {
  get: (key: string) => T | undefined;
  /** Returns what was stored, so callers can `return db.set(...)`. */
  set: (key: string, value: T) => T;
  drop: (key: string) => void;
  /** Several keys in one write. */
  merge: (rows: Record<string, T>) => void;
  all: () => Record<string, T>;
  /** 当前整张表的**只读**引用 (不复制)。每次写盘都换一个新对象, 所以「引用没变 = 没人写过」: 给按版本缓存的索引当失效键。调用方不许改它。 */
  ref: () => Readonly<Record<string, T>>;
}

export interface JsonMapOptions {
  strict?: boolean;
  /** 落盘后整串超过这么多字节就调 onLarge —— 整文件重写的库长到几十兆时, 调用方要能看见。 */
  warnBytes?: number;
  onLarge?: (bytes: number) => void;
  /** 非 strict 也用 tmp + rename 写 (读者只会看到旧的或新的整份, 崩溃 / 断电不留截断文件); 失败照样吞掉, 只通知 onWriteError。
   *  给「丢了补不回来」的存档用 (sid 轨迹); 恢复型存档 (mirror-store) 不需要。 */
  atomic?: boolean;
  onWriteError?: (e: unknown) => void;
}

/** `gc` runs just before each write, letting a store expire its own rows. */
export const loadJsonMap = <T>(
  filePath: string,
  gc?: (map: Record<string, T>) => Record<string, T>,
  opts: JsonMapOptions = {},
): JsonMap<T> => {
  const abs = expandHome(filePath);
  let map: Record<string, T> = {};
  if (existsSync(abs)) {
    try { map = JSON.parse(readFileSync(abs, "utf8")) as Record<string, T>; } catch (e) { if (opts.strict) throw e; map = {}; }
    // 宽容读: 能解析却不是对象 (`null` / 数组 / 数字) 一样当空表, 否则后面的 `k in map` 会抛。
    if (!opts.strict && (!map || typeof map !== "object" || Array.isArray(map))) map = {};
  } else {
    mkdirSync(dirname(abs), { recursive: true });
  }
  if (opts.strict && (!map || typeof map !== "object" || Array.isArray(map))) throw new Error("invalid keyed JSON store");
  let failed = false;
  const noteSize = (text: string): void => {
    if (opts.onLarge && opts.warnBytes !== undefined && text.length > opts.warnBytes) opts.onLarge(text.length);
  };
  const persist = (next: Record<string, T>): void => {
    if (gc) next = gc(next);
    const text = JSON.stringify(next, null, 2);
    if (opts.strict) {
      if (failed) throw new Error("strict store write previously failed; reload required");
      try {
        const tmp = `${abs}.${randomUUID()}.tmp`;
        writeFileSync(tmp, text, { mode: 0o600 });
        const fd = openSync(tmp, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(tmp, abs);
        const dir = openSync(dirname(abs), "r");
        try { fsyncSync(dir); } finally { closeSync(dir); }
        map = next;
      } catch (e) { failed = true; throw e; }
      noteSize(text);
      return;
    }
    map = next;
    if (opts.atomic) {
      const tmp = `${abs}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, text, { mode: 0o600 });
        renameSync(tmp, abs);
      } catch (e) {
        try { rmSync(tmp, { force: true }); } catch { /* 没有 tmp */ }
        opts.onWriteError?.(e);
        return;
      }
      noteSize(text);
      return;
    }
    try { writeFileSync(abs, text, "utf8"); } catch (e) { opts.onWriteError?.(e); return; /* 存档丢了也不该拖垮会话 */ }
    noteSize(text);
  };
  /** 同一个值重写一遍没有任何意义, 而每次重写都是整文件 fsync + rename。 */
  const same = (a: T | undefined, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);
  return {
    get: (k) => map[k],
    // 调用方常 get() 之后原地改、再把同一个对象 set() 回来 —— 它与 map 里的是同一个引用,
    // 值比较永远相等, 去重会静默跳过落盘 (2026-12-06: restoreFromStore 把绑定文件停在幽灵
    // sid 上)。同一个引用一律写: 判断不了改没改, 宁可多重写一次。
    set: (k, v) => { if (!(k in map) || v === map[k] || !same(map[k], v)) persist({ ...map, [k]: v }); return v; },
    drop: (k) => { if (!(k in map)) return; const { [k]: _gone, ...rest } = map; persist(rest); },
    merge: (rows) => {
      const changed = Object.entries(rows).filter(([k, v]) => !(k in map) || !same(map[k], v));
      if (changed.length) persist({ ...map, ...Object.fromEntries(changed) });
    },
    all: () => ({ ...map }),
    ref: () => map,
  };
};
