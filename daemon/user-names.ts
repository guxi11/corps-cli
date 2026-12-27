// 用户名字表的盘上读写口 (纯规则见 shared/user-names.ts)。write-through json, 落 <stateDir>/user-names.json;
// 失败只丢这次写 (loadJsonMap 的容错口径) —— 名字是显示用的, 丢了回落原 id。
import { join } from "node:path";
import { loadJsonMap } from "../shared/json-map-store.js";
import { expandHome } from "../shared/paths.js";
import { normUserName, userKeyOf, userNameOf, type UserNames } from "../shared/user-names.js";

export interface UserNameStore {
  table: () => UserNames;
  nameOf: (id: string) => string;
  /** 设 / 清 (name 空 = 清); 名字不合法 = false, 不落盘。 */
  set: (id: string, name: string) => boolean;
}

export const userNamesFile = (stateDir: string): string => join(expandHome(stateDir), "user-names.json");

export const loadUserNames = (stateDir: string): UserNameStore => {
  const db = loadJsonMap<string>(userNamesFile(stateDir));
  return {
    table: () => db.all(),
    nameOf: (id) => userNameOf(db.all(), id),
    set: (id, name) => {
      const key = userKeyOf(id);
      if (!key) return false;
      if (!name) { db.drop(key); return true; }
      const n = normUserName(name);
      if (!n) return false;
      db.set(key, n);
      return true;
    },
  };
};
