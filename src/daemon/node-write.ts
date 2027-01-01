// 中枢侧上行 (阶段 2 步骤 5, 契约 docs/design/multi-deploy-cochannel.md 附录 A.2 `write` / `write.res`、A.3、A.6): node-attach 的 frameRoute
// 收到 write 帧时调这里。纯规则在 shared/node-write.ts。
//  - 校验: as 是本节点的远端成员 (名册 rec.node === nodeId) 且是该 room 成员; 草稿按白名单净化, 作者一律按 as 重写。
//  - 幂等: (nodeId, idem) → {sha, verdict, at} 落 `<stateDir>/node-idem.jsonl` (追加一行 + fsync 后才回答); 启动时读入内存,
//    超过 7 天的整理掉 (整文件重写)。同键同内容 = 回原 verdict (带 replay), 不落第二行; 同键不同内容 = error idem-conflict。
//  - 只有 append 给出的 verdict 进表 (成功或 judge 拒都是确定的); 校验不过 (not-seated 之类) 不进表, 重发照样再判。
//  - 幂等先于入座校验: 已落行、回答丢了、期间被移出 room 的重发要回原 verdict, 不是 not-seated。
//  - 账本是第二份记录: 落的行带 `idem: <nodeId>|<idem>`; 幂等表查不到 (账本 fsync 了、幂等行没落就崩) 时按它在该 room 里认。
//  - 常驻时每 PRUNE_EVERY_MS 也整理一次 (不只启动时), 表不会无限长。
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "pino";
import { expandHome } from "../shared/paths.js";
import { whoKey, type Draft, type RoomState, type Verdict } from "../shared/room.js";
import { REPLICA_RESEAT_REFUSAL } from "../shared/node-seat.js";
import { answerOfVerdict, idemKey, judgeIdem, judgeIdemRow, parseIdemLine, parseWrite, pruneIdem, type IdemEntry } from "../shared/node-write.js";

export const idemFileOf = (stateDir: string): string => join(expandHome(stateDir), "node-idem.jsonl");
/** 常驻时整理幂等表的间隔。 */
export const PRUNE_EVERY_MS = 6 * 60 * 60_000;

export interface HubWriteDeps {
  stateDir: string;
  /** 名册里这个 uid 住哪个节点 (undefined = 不是远端成员)。 */
  nodeOf: (uid: string) => string | undefined;
  roomState: (room: string) => RoomState | undefined;
  /** 走 hub.append (judge / 镜像 / 唤醒与本地成员同一条路); reply canceled 的级联也在这里做。 */
  append: (room: string, draft: Draft) => Verdict;
  /** 本部署作为节点拿到的只读副本 (一跳、不传递信任: 下游写不进来, 不走到 hub.append 的副本闸)。 */
  isReplica?: (room: string) => boolean;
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
  let prunedAt = now();
  /** 丢掉超期 / 读不懂 / 重复键的行, 原子重写 (tmp + fsync + rename)。 */
  const compact = (kept: readonly IdemEntry[], dropped: number): void => {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      const fd = openSync(tmp, "w", 0o600);
      try { writeFileSync(fd, kept.map((e) => JSON.stringify(e) + "\n").join("")); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file);
      deps.log.info({ file, kept: kept.length, dropped }, "nodes: 幂等表已整理");
    } catch (e) { deps.log.warn({ file, err: (e as Error).message }, "nodes: 幂等表整理失败 (下次再试)"); }
  };
  {
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") deps.log.warn({ file, err: (e as Error).message }, "nodes: 幂等表读不了, 按空表起");
    }
    const lines = text.split("\n").filter((l) => l.trim());
    const all = lines.map(parseIdemLine).filter((e): e is IdemEntry => !!e);
    const kept = pruneIdem(all, now());
    kept.forEach((e) => table.set(idemKey(e.nodeId, e.idem), e));
    if (kept.length !== lines.length) compact(kept, lines.length - kept.length);
  }
  /** 常驻整理: 距上次超过 PRUNE_EVERY_MS 且有超期的才重写。 */
  const maybePrune = (): void => {
    if (now() - prunedAt < PRUNE_EVERY_MS) return;
    prunedAt = now();
    const kept = pruneIdem([...table.values()], now());
    if (kept.length === table.size) return;
    const dropped = table.size - kept.length;
    table.clear();
    kept.forEach((e) => table.set(idemKey(e.nodeId, e.idem), e));
    compact(kept, dropped);
  };
  const record = (e: IdemEntry): void => {
    // 先落盘再回答: 回答丢了节点按同键重发, 必须能认出来。落不进 = 照样回 (行已落, 行上也带 idem), 记日志。
    try { appendLine(file, JSON.stringify(e) + "\n"); } catch (err) { deps.log.error({ file, err: (err as Error).message }, "nodes: 幂等表写不进去"); }
    table.set(idemKey(e.nodeId, e.idem), e);
  };

  const error = (idem: unknown, code: string, reason: string) => ({ type: "error", ...(typeof idem === "string" ? { idem } : {}), code, reason, retry: false });

  const write = (nodeId: string, f: Record<string, unknown>): Record<string, unknown> => {
    const p = parseWrite(f);
    if (!p.ok) return error(f.idem, p.code, p.reason);
    const { idem, room, as, draft, sha } = p.req;
    maybePrune();
    const k = idemKey(nodeId, idem);
    // 幂等先于入座校验 (键本身按 nodeId 隔开, 别的节点撞不到)。
    const s = deps.roomState(room);
    const hit = table.get(k);
    const j = hit ? judgeIdem(hit, sha) : judgeIdemRow(s?.msgs ?? [], k, as, draft.text);
    if (j.kind === "conflict") {
      deps.log.warn({ nodeId, idem, room }, "nodes: write 幂等键冲突 (同键不同内容)");
      return error(idem, "idem-conflict", "同一个 idem 之前写过不同的内容");
    }
    if (j.kind === "replay") {
      if (!hit) { record({ nodeId, idem, sha, verdict: j.verdict, at: now() }); deps.log.info({ nodeId, idem, room }, "nodes: write 幂等表里没有, 按账本行上的 idem 认出重发"); }
      return { type: "write.res", idem, ...j.verdict, replay: true };
    }
    if (deps.nodeOf(as) !== nodeId) return error(idem, "not-seated", "as 不是本节点的远端成员");
    if (deps.isReplica?.(room)) return error(idem, "room-refused", REPLICA_RESEAT_REFUSAL);
    if (!s) return error(idem, "room-unknown", "中枢没有这个 room");
    if (!s.members.has(whoKey({ kind: "wizard", id: as }))) return error(idem, "not-seated", "这个成员不在该 room");
    const verdict = answerOfVerdict(deps.append(room, { ...draft, idem: k }));
    record({ nodeId, idem, sha, verdict, at: now() });
    deps.log.info({ nodeId, idem, room, as, kind: p.req.kind, ok: verdict.ok, ...(verdict.ok ? { id: verdict.id } : { reason: verdict.reason }) }, "nodes: write");
    return { type: "write.res", idem, ...verdict };
  };

  return { write, size: (): number => table.size, file };
};
export type HubWrite = ReturnType<typeof createHubWrite>;
