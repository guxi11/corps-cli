// 远端成员 (rec.node) 的忙闲 / 停卡探针 —— 阶段 2 步骤 6「断链 = 未知, 不是 gone / idle」
// (docs/design/multi-deploy-cochannel.md §8.4)。中枢没有它的 pane, 本地探针 (m.isBusy / parkedNow)
// 对合成 target `node:<id>/<uid>` 只会答「闲 / 没停卡」—— 那会让 overdue 催它、stale-gc 收它的账。
// 这里把 roomWizardOf 的 `remote` 分流掉: 忙闲取节点 `busy` 帧上报的那份 (shared/node-busy.ts 的 freshReport);
// 查不到 (断链 / 节点没报 / 老节点不发这帧 / 过期) = 未知 → 当忙 (跳过), 也不报停卡。
import type { BusyReport } from "../shared/node-busy.js";
import type { ParkKind } from "../shared/room-overdue.js";

export interface RemoteLink { node: string; linkUp: boolean }
type Probed = { target: string; remote?: RemoteLink } | undefined;
/** 远端 uid → 此刻可信的上报 (链路通 + 没过期 + 快照里有它); 没有 = undefined。 */
export type ReportOf = (uid: string, remote: RemoteLink) => BusyReport | undefined;

/** 远端成员算不算忙: 有可信上报就照它, 没有 = 未知 → 忙, 宁可不催。 */
export const remoteBusy = (report: BusyReport | undefined): boolean => report?.busy ?? true;

/** overdue / stale-gc 的 isBusy: 名册没有 = 不忙 (交给 known 判孤儿); 远端查上报; 本地探 pane。 */
export const busyProbe = (wizardOf: (uid: string) => Probed, localBusy: (target: string) => Promise<boolean>, reportOf: ReportOf = () => undefined) =>
  async (uid: string): Promise<boolean> => {
    const w = wizardOf(uid);
    return !w ? false : w.remote ? remoteBusy(reportOf(uid, w.remote)) : localBusy(w.target);
  };

/** overdue 的 isParked: 远端成员取上报的 parked (查不到 = false, 不为它补「停卡」group 行); 本地探 pane。 */
export const parkedProbe = (wizardOf: (uid: string) => Probed, localParked: (target: string) => Promise<ParkKind | false>, reportOf: ReportOf = () => undefined) =>
  async (uid: string): Promise<ParkKind | false> => {
    const w = wizardOf(uid);
    if (!w) return false;
    if (w.remote) return reportOf(uid, w.remote)?.parked ?? false;
    try { return await localParked(w.target); } catch { return false; }
  };
