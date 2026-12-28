// 引导人给自己设昵称: 某个人头一次对 bot 说话、又还没昵称时, 往**他与 bot 的私聊**发一句一次性的系统提示。
// 判据在 shared/user-names.ts (decideNameAsk / renderNameAsk); 这里只做盘与网: 「问过」表落 <stateDir>/user-name-asks.json
// (write-through, reload 后不重复), 飞书等平台的显示名当默认候选 (取不到 = 静默退回通用问法)。
// 不唤醒任何成员、不进账本、不占模型一轮; 绝不退回群里 —— 发不到私聊就静默跳过: 真打过 API 又失败的记一笔 tried 做 24h 节流 (不写「已问过」)。
import { join } from "node:path";
import { loadJsonMap } from "../shared/json-map-store.js";
import { expandHome } from "../shared/paths.js";
import { askCandidate, decideNameAsk, dmRoomOfHuman, renderNameAsk, userKeyOf, type NameAskRow } from "../shared/user-names.js";
import type { UserNameStore } from "./user-names.js";
import type { TransportRegistry } from "./transports.js";

export interface NameAsker {
  /** 一句授权通过的人话来了: 该问就异步去问 (不等、不抛)。 */
  observe: (a: { id: string; transport?: string }) => void;
}

export const nameAsksFile = (stateDir: string): string => join(expandHome(stateDir), "user-name-asks.json");

interface Log { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }

/** 没有私聊概念 (微信 ClawBot 一个用户就是一个群聊) 的传输: 不问, 也不记。 */
const NO_DM = new Set(["weixin"]);

export const createNameAsker = (d: {
  stateDir: string;
  names: UserNameStore;
  registry: Pick<TransportRegistry, "of" | "send">;
  log: Log;
  now?: () => number;
}): NameAsker => {
  const db = loadJsonMap<NameAskRow>(nameAsksFile(d.stateDir));
  const now = d.now ?? Date.now;
  const inflight = new Set<string>();

  const skipped = (key: string, reason: string): void => {
    db.set(key, { ...db.get(key), tried: now(), reason });
    d.log.info({ who: key, reason }, "user-name-ask: 私聊不可达, 静默跳过 (24h 后再试, 不写已问过)");
  };

  const ask = async (id: string, key: string): Promise<void> => {
    const dm = dmRoomOfHuman(id);
    const t = d.registry.of(dm);
    // 认不出私聊地址 / 此刻连不上: 没打平台 API, 不用节流也不记 —— 下一句话再看。
    if (!t?.addrOf(dm) || !t.reachable(dm)) return;
    // 候选只是锦上添花: 没通讯录权限 / 接口失败 / 名字不合法都退回通用问法。
    const candidate = await Promise.resolve(t.resolveName?.(id)).then(askCandidate, () => "");
    const r = await d.registry.send(dm, { md: renderNameAsk(candidate) });
    if (!r.ok) return skipped(key, r.reason || "send-failed");
    db.set(key, { asked: now() });
    d.log.info({ who: key, candidate: !!candidate }, "user-name-ask: 已私聊问过昵称");
  };

  return {
    observe: ({ id, transport }) => {
      const key = userKeyOf(id);
      if (!key || (transport && NO_DM.has(transport)) || inflight.has(key)) return;
      if (decideNameAsk({ named: !!d.names.nameOf(id), row: db.get(key), now: now() }) !== "ask") return;
      inflight.add(key);
      void ask(id, key)
        .catch((e) => d.log.warn({ who: key, err: (e as Error).message }, "user-name-ask: 失败 (忽略)"))
        .finally(() => inflight.delete(key));
    },
  };
};
