// 远端成员 (rec.node) 的忙闲 / 停卡探针 —— 阶段 2 步骤 6「断链 = 未知, 不是 gone / idle」
// (docs/design/multi-deploy-cochannel.md §8.4)。中枢没有它的 pane, 本地探针 (m.isBusy / parkedNow)
// 对合成 target `node:<id>/<uid>` 只会答「闲 / 没停卡」—— 那会让 overdue 催它、stale-gc 收它的账。
// 这里把 roomWizardOf 的 `remote` 分流掉: 断链 = 不知道它在不在干 → 当忙 (跳过); 链路通时本该取
// 节点上报的 busy / parked, 但链路协议里还没有忙闲帧 (现状), 所以通链也当忙、也不报停卡 ——
// 远端成员的 duty 此刻不被逾期 / 陈旧扫描碰; 节点侧的催办由节点上报忙闲接上之后再开。
import type { ParkKind } from "../shared/room-overdue.js";

export interface RemoteLink { node: string; linkUp: boolean }
type Probed = { target: string; remote?: RemoteLink } | undefined;

/** 通链时节点上报的忙闲: 链路协议还没有这帧, 一律「没报过」→ 按忙。接上上报帧后换成按 uid 查表。 */
const UNREPORTED_BUSY = true;

/** 远端成员算不算忙: 断链 = 未知 → 忙; 通链取节点上报 (现状没有 → UNREPORTED_BUSY), 宁可不催。 */
export const remoteBusy = (r: RemoteLink): boolean => (r.linkUp ? UNREPORTED_BUSY : true);

/** overdue / stale-gc 的 isBusy: 名册没有 = 不忙 (交给 known 判孤儿); 远端走 remoteBusy; 本地探 pane。 */
export const busyProbe = (wizardOf: (uid: string) => Probed, localBusy: (target: string) => Promise<boolean>) =>
  async (uid: string): Promise<boolean> => {
    const w = wizardOf(uid);
    return !w ? false : w.remote ? remoteBusy(w.remote) : localBusy(w.target);
  };

/** overdue 的 isParked: 远端成员 = 不知道停没停卡 (断链), 或节点没报 (通链) → false, 不为它补「停卡」group 行。 */
export const parkedProbe = (wizardOf: (uid: string) => Probed, localParked: (target: string) => Promise<ParkKind | false>) =>
  async (uid: string): Promise<ParkKind | false> => {
    const w = wizardOf(uid);
    if (!w || w.remote) return false;
    try { return await localParked(w.target); } catch { return false; }
  };
