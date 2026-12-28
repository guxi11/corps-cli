// /api/transcript 的盘上读口: 成员 target → 它用过的会话 (sid 轨迹, 与 peek_peer 的 session 同源) → transcript 字节读口。
// 只认轨迹里有的 sid (+ 克隆的 fork 来源): 读口不是「读本机任意 CLI 会话」的口子 (resolveSid 在路由层再把一道)。
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { pickSessions, type ByteSource } from "../shared/transcript-view.js";
import type { TranscriptReader } from "../shared/chat-http.js";
import { findJsonlBySid, normalizeForPath } from "./session/transcript.js";

export interface TranscriptReaderDeps {
  /** target 用过的 sid, 旧 → 新 (mirrorStore.sidsOf)。 */
  sidsOf: (target: string) => string[];
  /** target 此刻有没有活绑定。 */
  bound: (target: string) => boolean;
  /** 克隆的 fork 来源 sid。 */
  ancestorOf: (target: string) => string | undefined;
}

/** 读 [start, end): 每次开关一次 fd (翻页是低频读, 不值得常驻句柄)。 */
const readRange = (path: string, start: number, end: number): Buffer => {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.max(0, end - start));
    const n = readSync(fd, buf, 0, buf.length, start);
    return n === buf.length ? buf : buf.subarray(0, n);
  } finally { closeSync(fd); }
};

export const createTranscriptReader = (d: TranscriptReaderDeps): TranscriptReader => {
  // sid → 路径: findJsonlBySid 要扫各后端的项目目录; 路径一旦找到不会变, 找不到不缓存 (转录可能还没落盘)。
  const paths = new Map<string, string>();
  const pathOf = (sid: string): string | undefined => {
    const hit = paths.get(sid);
    if (hit) return hit;
    const found = findJsonlBySid(sid);
    if (found) paths.set(sid, found);
    return found;
  };
  return {
    sessions: (target) => pickSessions(d.sidsOf(target), { bound: d.bound(target), ancestor: d.ancestorOf(target) }).map((p) => {
      const path = pathOf(p.sid);
      const st = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
      return { ...p, ...(st ? { at: st.mtimeMs, size: st.size } : {}) };
    }),
    open: (sid): ByteSource | undefined => {
      const path = pathOf(sid);
      const st = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
      if (!path || !st) return undefined;
      return { size: st.size, read: (s, e) => readRange(path, s, e), normalize: (raw) => normalizeForPath(path, raw) };
    },
  };
};
