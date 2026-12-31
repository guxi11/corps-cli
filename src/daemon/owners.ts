// 主人模型的运行期接线: 把纯核 (shared/owner-model.ts) 绑到活配置与成员表上, 给 approval / inbound / room-hub / 路由一个只读视图。
// 配置与成员表每次现读 (cfg 是被热改的同一个对象), 所以 `owners.enforce` 与 allowFrom 的变化下一次判定就生效, 不缓存。
// 没绑 (测试 / 早期启动) = 视图缺省 = 未生效, 一切走现状。
import { isUpstreamOf, operatorsOf, ownerOf, ownersEnforced, windowKeyOf, type OwnerCfg, type OwnerView } from "../shared/owner-model.js";
import { displayName } from "../shared/session-label.js";
import type { WizardStore } from "./wizard.js";

export const makeOwnerView = (cfg: OwnerCfg, store: () => WizardStore | undefined): OwnerView => {
  const recOf = (t: string) => store()?.get(t);
  return {
    enforced: () => ownersEnforced(cfg),
    ownerOf: (t) => ownerOf(t, recOf),
    operators: (kind, account) => operatorsOf(cfg, kind, account),
    nameOf: (t) => recOf(t)?.name || displayName(t),
    isUpstreamOf: (caller, target) => isUpstreamOf(caller, target, recOf),
  };
};

let bound: OwnerView | undefined;
export const bindOwnerView = (v: OwnerView): OwnerView => (bound = v);
/** 没绑 = undefined: 调用方按「未生效」处理。 */
export const ownerView = (): OwnerView | undefined => bound;

/** target → 放行窗口的键 (审批卡 / picker 共用一处): 生效且成员有主 = `owner:<principal>` (按人, 跨群), 否则 = target 自己 (今天按群 / 会话的键, 不变)。 */
export const windowKeyForTarget = (target: string, ov: OwnerView | undefined = ownerView()): string =>
  windowKeyOf(ov?.enforced() ?? false, ov?.ownerOf(target), target);
