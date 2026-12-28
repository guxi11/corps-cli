// 判驱动 (wrc.headless) 要的身份事实: 会话层不认识身份层 (wizard 名册 / 领主绑定), 由 index.ts 把这个口子注进 startMirror。
import type { Config } from "../shared/config.js";
import { isInternalKey, tagOfKey } from "../shared/session-label.js";
import type { DriverFactsOf } from "./session/headless-ports.js";
import { isStewardTarget } from "./steward.js";
import { isGuideManifestation } from "./onboarding.js";
import type { WizardStore } from "./wizard.js";

/** 名册里没有的 target (内部会话 / 引导化身 / 还没登记的) 一律不给事实 = 用 tmux。 */
export const driverFactsFrom = (cfg: Config, store: () => WizardStore | undefined): DriverFactsOf => (target) => {
  const s = store();
  const rec = s?.get(target);
  if (!rec || isInternalKey(target) || isGuideManifestation(rec)) return undefined;
  return {
    name: rec.name ?? "",
    steward: isStewardTarget(cfg, s, target),
    defaultSession: !tagOfKey(target),
    spawned: !!rec.parent,
  };
};
