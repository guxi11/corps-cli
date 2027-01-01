// 中枢侧上行 (阶段 2 步骤 5, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `write` / `write.res`、A.3、A.6): node-attach 的 frameRoute
// 收到 write 帧时调这里。纯规则在 shared/node-write.ts。
//  - 校验: as 是本节点的远端成员 (名册 rec.node === nodeId) 且是该 room 成员; 草稿按白名单净化, 作者一律按 as 重写。
//  - 幂等: (nodeId, idem) → {sha, verdict, at} 落 `<stateDir>/node-idem.jsonl` (追加一行 + fsync 后才回答); 启动时读入内存,
//    超过 7 天的整理掉 (整文件重写)。同键同内容 = 回原 verdict (带 replay), 不落第二行; 同键不同内容 = error idem-conflict。
//  - 只有 append 给出的 verdict 进表 (成功或 judge 拒都是确定的); 校验不过 (not-seated 之类) 不进表, 重发照样再判。
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import { expandHome } from "../shared/paths.js";
import { whoKey, type Draft, type RoomState, type Verdict } from "../shared/room.js";
import { answerOfVerdict, idemKey, judgeIdem, parseIdemLine, parseWrite, pruneIdem, type IdemEntry } from "../shared/node-write.js";

export const idemFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-idem.jsonl");

export interface HubWriteDeps {
  stateDir: string;
  /** 名册里这个 uid 住哪个节点 (undefined = 不是远端成员)。 */
  nodeOf: (uid: string) => string | undefined;
  roomState: (room: string) => RoomState | undefined;
  /** 走 hub.append (judge / 镜像 / 唤醒与本地成员同一条路); reply canceled 的级联也在这里做。 */
  append: (room: string, draft: Draft) => Verdict;
  log: Logger;
  now?: () => number;
}

const appendLine = (file: string, line: string): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "a", 0o600);
  try { appendFileSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
};

export const createHubWrite = (deps: HubWriteDeps) => {
  const now = deps.now ?? Date.now;
  const file = idemFileOf(deps.stateDir);
  const table = new Map<string, IdemEntry>();
  {
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") deps.log.warn({ file, err: (e as Error).message }, "nodes: 幂等表读不了, 按空表起");
    }
    const lines = text.split("\n").filter((l) => l.trim());
    const all = lines.map(parseIdemLine).filter((e): e is IdemEntry => !!e);
    const kept = pruneIdem(all, now());
    kept.forEach((e) => table.set(idemKey(e.nodeId, e.idem), e));
    if (kept.length !== lines.length) {
      // 整理: 丢掉超期 / 读不懂 / 重复键的行, 原子重写。
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, kept.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
        renameSync(tmp, file);
        deps.log.info({ file, kept: kept.length, dropped: lines.length - kept.length }, "nodes: 幂等表已整理");
      } catch (e) { deps.log.warn({ file, err: (e as Error).message }, "nodes: 幂等表整理失败 (下次启动再试)"); }
    }
  }

  const error = (idem: unknown, code: string, reason: string) => ({ type: "error", ...(typeof idem === "string" ? { idem } : {}), code, reason, retry: false });

  const write = (nodeId: string, f: Record<string, unknown>): Record<string, unknown> => {
    const p = parseWrite(f);
    if (!p.ok) return error(f.idem, p.code, p.reason);
    const { idem, room, as, draft, sha } = p.req;
    if (deps.nodeOf(as) !== nodeId) return error(idem, "not-seated", "as 不是本节点的远端成员");
    const s = deps.roomState(room);
    if (!s) return error(idem, "room-unknown", "中枢没有这个 room");
    if (!s.members.has(whoKey({ kind: "wizard", id: as }))) return error(idem, "not-seated", "这个成员不在该 room");
    const k = idemKey(nodeId, idem);
    const j = judgeIdem(table.get(k), sha);
    if (j.kind === "conflict") {
      deps.log.warn({ nodeId, idem, room }, "nodes: write 幂等键冲突 (同键不同内容)");
      return error(idem, "idem-conflict", "同一个 idem 之前写过不同的内容");
    }
    if (j.kind === "replay") return { type: "write.res", idem, ...j.verdict, replay: true };
    const verdict = answerOfVerdict(deps.append(room, draft));
    const e: IdemEntry = { nodeId, idem, sha, verdict, at: now() };
    // 先落盘再回答: 回答丢了节点按同键重发, 必须能认出来。落不进 = 照样回 (行已落), 记日志 —— 重启前内存表仍挡得住重放。
    try { appendLine(file, JSON.stringify(e) + "\n"); } catch (err) { deps.log.error({ file, err: (err as Error).message }, "nodes: 幂等表写不进去"); }
    table.set(k, e);
    deps.log.info({ nodeId, idem, room, as, kind: p.req.kind, ok: verdict.ok, ...(verdict.ok ? { id: verdict.id } : { reason: verdict.reason }) }, "nodes: write");
    return { type: "write.res", idem, ...verdict };
  };

  return { write, size: (): number => table.size, file };
};
export type HubWrite = ReturnType<typeof createHubWrite>;
