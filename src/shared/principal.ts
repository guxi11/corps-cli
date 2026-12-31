// 「人」的规范 principal (纯函数): 点击人 / 账本作者 / allowFrom / approvers / 成员的主人互相比较都过这一处。
// 原住 daemon/card-port.ts; 主人模型 (shared/owner-model.ts) 也要它, shared/ 不能反向 import daemon, 所以搬到这里, card-port 再导出。
import { parseNs } from "./account-ns.js";

/** 名单项 / 点击人 id → 带传输命名空间的规范形: 企微裸 userid、`user:x`、`wecom:x` 都是 `wecom:x`; `feishu:` / `slack:` / `weixin:` 原样。
 *  微信用户的 id 就是 chatId `wx_…` (weixin-port 与微信适配器的点击 actor 都是裸 chatId, 没有命名空间): 凡 `wx_` 开头一律归 `weixin:wx_…`,
 *  所以名单里写 `weixin:wx_x` / 裸 `wx_x` / `user:wx_x`, 点击人是裸 `wx_x` 都对得上; 微信一人一个 `chat:wx_x`, 它指的就是这个人, 也认。
 *  `#slot` 与副机器人后缀 `~bN` 剥掉; 其余 `chat:` / `topic:` 这类是发卡去处 (pickApprover 会拿 approvers[0] 当目的地), 不是人 → undefined。 */
export const principalOf = (s: string): string | undefined => {
  const v = (s.trim().split("#")[0] ?? "").replace(/~b\d+$/, "");
  // 发卡去处 / 群容器 (`chat:` `thread:` `topic:`) 在任何传输下都不是人: 飞书 / Slack 的群 id 进 allowFrom 不能被数成一个人。
  const place = (rest: string): boolean => /^(chat|thread|topic):/.test(rest);
  // 命名账号 (`feishu@sales:ou_x`) 带账号段, 原样是规范形 —— 老 `feishu:ou_x` 与它不是同一个人 (open_id 是应用级的)。
  // `<前缀>user:x` 对所有传输都折成 `<前缀>x` (认领时写进 defaultChat 的就是 `feishu:user:ou_x`, 点击人是 `feishu:ou_x`): 命名企微与默认 bot 对称。
  const named = parseNs(v);
  if (named?.rest) {
    if (place(named.rest)) return undefined;
    return named.rest.startsWith("user:") ? `${v.slice(0, v.length - named.rest.length)}${named.rest.slice(5)}` : v;
  }
  const m = /^([a-z]+):(.+)$/.exec(v);
  const [ns, id] = m ? [m[1]!, m[2]!] : ["", v];
  if (!id) return undefined;
  // `user:<id>`: id 本身可带命名空间 (房间唤醒的 speaker 是 `user:` + author.id, 飞书人 = `user:feishu:ou_x`) —— 递归, 与 principalOfHuman 互逆。
  if (ns === "user") return principalOf(id);
  if (ns === "feishu" || ns === "slack" || ns === "weixin") {
    if (place(id)) return undefined;
    return `${ns}:${id.startsWith("user:") ? id.slice(5) : id}`;
  }
  if (ns === "wecom" && id.startsWith("user:")) return principalOf(id);
  if (ns === "" || ns === "wecom") return id.startsWith("wx_") ? `weixin:${id}` : `wecom:${id}`;
  return ns === "chat" && id.startsWith("wx_") ? `weixin:${id}` : undefined;
};

/** 配了名单才拦: 名单里一个「人」都没有 (空 / 只有群目的地) = 不限, 与今天一致。 */
export const approverAllowed = (approvers: readonly string[], actor: string): boolean => {
  const allow = approvers.flatMap((a) => principalOf(a) ?? []);
  const who = principalOf(actor);
  return allow.length === 0 || (who !== undefined && allow.includes(who));
};
