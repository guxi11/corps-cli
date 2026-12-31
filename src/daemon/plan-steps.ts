// plan_create steps 的落账: 幂等 (requestId) + 原子 (先整份预判再落盘)。纯逻辑 + hub 注入, 路由只管解析请求。
import { msgIdOf, sameWho, type RoomState, type Who } from "../shared/room.js";
import type { Step } from "../shared/duty-steps.js";
import type { RoomHub } from "./room-hub.js";

export interface CommitArgs {
  hub: Pick<RoomHub, "append">;
  roomState: (room: string) => RoomState | undefined;
  me: Who;
  room: string;
  steps: readonly Step[];
  /** 与 steps 一一对应的收话人; 缺省 = 自己 (自派步骤)。 */
  tos: ReadonlyArray<readonly Who[] | undefined>;
  forOf?: string;
  requestId?: string;
}
export interface Created { key: string; id: string; to: string; after: string[] }
export type CommitResult =
  | { status: 200; body: { ok: true; steps: Created[]; replayed?: true } }
  | { status: 400 | 403 | 409; body: { ok: false; reason: string; created?: Created[] } };

export const commitPlanSteps = (a: CommitArgs): CommitResult => {
  const { hub, roomState, me, room, steps, tos, forOf } = a;
  const requestId = a.requestId?.trim() ?? "";
  const toOf = (i: number): Who[] => (tos[i]?.length ? [...tos[i]!] : [me]);
  const idsOf = (to: readonly Who[]): string => to.map((w) => w.id).join(",");

  // 幂等: 同 requestId 重放 = 返回原结果, 不再落账 (步骤行的 planId 就是这个键, 账本即记录, 重启不丢)。
  // 落过的行数与步数对不上 = 同一个 requestId 被拿去建了另一份计划, 拒收而不是悄悄合并。
  if (requestId) {
    const prior = (roomState(room)?.msgs ?? []).filter((r) => r.kind === "task" && r.planId === requestId && sameWho(r.author, me));
    if (prior.length) {
      if (prior.length !== steps.length)
        return { status: 409, body: { ok: false, reason: "requestId " + requestId + " 已落过 " + prior.length + " 步, 与这次的 " + steps.length + " 步对不上 — 换一个 requestId" } };
      return { status: 200, body: { ok: true, replayed: true, steps: prior.map((r, i) => ({ key: steps[i]!.key, id: r.id, to: idsOf(r.to ?? []), after: r.after ?? [] })) } };
    }
  }

  const draftOf = (i: number, st: Step, after: string[]) => ({
    author: me, kind: "task" as const, text: st.text, origin: "tool" as const, to: toOf(i),
    ...(after.length ? { after } : {}), ...(forOf ? { for: forOf } : {}), ...(requestId ? { planId: requestId } : {}),
  });
  const refuse = (i: number, st: Step, reason: string, status: 400 | 403 | 409, tail: string, created?: Created[]): CommitResult =>
    ({ status, body: { ok: false, reason: "第 " + (i + 1) + " 步 (" + st.key + ") 落账被拒" + tail + ": " + reason, ...(created ? { created } : {}) } });

  // 原子: 先对全部步骤预判 (dry: judge 不写账) 全过再落盘, 任一步被拒则整份不落。judge 不看前面步骤的行
  // (after 只引用 id), 所以按「下一个 seq 起依次递增」预测前置 id 即可; 真落盘仍用真实 id。
  const baseSeq = roomState(room)?.seq ?? 0;
  const keyIdx = new Map(steps.map((st, i) => [st.key, i] as const));
  for (const [i, st] of steps.entries()) {
    const after = st.after.map((k) => (keyIdx.has(k) ? msgIdOf(room, baseSeq + 1 + keyIdx.get(k)!) : k));
    const pre = hub.append(room, draftOf(i, st, after), {}, { dry: true });
    if (!pre.ok) return refuse(i, st, pre.reason, pre.status, ", 整份计划未落账");
  }

  const created: Created[] = [];
  const idOfKey = new Map<string, string>();
  for (const [i, st] of steps.entries()) {
    const after = st.after.map((k) => idOfKey.get(k) ?? k);
    const v = hub.append(room, draftOf(i, st, after));
    if (!v.ok) return refuse(i, st, v.reason, v.status, "", created);
    idOfKey.set(st.key, v.row.id);
    created.push({ key: st.key, id: v.row.id, to: idsOf(toOf(i)), after });
  }
  return { status: 200, body: { ok: true, steps: created } };
};
