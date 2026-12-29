// 人的 id 的两个共享写法 (纯函数, 无 IO): 进 room id / target key 的无损编码 (meUser), 与 allowFrom 的准入 principal。
// me-room (`me:<enc>`) 与 web 1:1 room (`web:<enc>|<uid>`) 共用同一份编码, inbound 与 web 登录共用同一份 principal 口径。
import { isNamespaced } from "./account-ns.js";

/** 用户 id 进 room id / target key 的写法, **无损可逆**: 本就干净的 id (WeCom userid 一类, ≤32 位的字母数字 _-) 原样;
 *  其余 (飞书 `feishu:ou_…` 带冒号、超长的) 编成 `~` + base64url —— `~` 不在干净字符集里, 所以两种写法不会撞。
 *  旧版一律 normalizeTag (冒号换横线并截 32), 飞书用户的 id 因此丢信息, 出站拿它当 chatid 发企微 → 93006。 */
const CLEAN_USER = /^[\p{L}\p{N}_-]{1,32}$/u;
export const meUser = (userid: string): string => {
  const id = userid.trim();
  return CLEAN_USER.test(id) ? id : "~" + Buffer.from(id, "utf8").toString("base64url");
};
/** meUser 的逆: 还原真实用户 id (认不出的编码原样返回)。 */
export const unmeUser = (enc: string): string => enc.startsWith("~") ? Buffer.from(enc.slice(1), "base64url").toString("utf8") : enc;

/** 人 (账本里的作者 id) 的准入 principal: 带命名空间的 id (飞书 / Slack / 命名企微) 本身就是; 默认企微的裸 userid 套 `user:`。
 *  inbound 的 authPrincipals 与 web 登录 / 写入的 allowFrom 判定同用这一处。 */
export const principalOfHuman = (id: string): string => (isNamespaced(id) ? id : `user:${id}`);

/** 用户的私聊 room (出站兜底: 认不出发生地时回这里): 企微 `user:<id>`; 带传输命名空间的人 id (`feishu:ou_x` / `wecom@b:x` / `slack:U…`) → `<ns>:user:<id>`。 */
export const dmRoomOfUser = (userid: string): string => {
  const id = userid.trim();
  const i = id.indexOf(":");
  return i > 0 ? id.slice(0, i) + ":user:" + id.slice(i + 1) : "user:" + id;
};


/** dmRoomOfUser 的逆: 单聊 room id → 对端那个人的 id (账本里的作者 id); 不是单聊 (群 / 帖子 / dm: / web: …) = undefined。
 *  企微 `user:<id>` → `<id>`; 带命名空间 `<ns>:user:<id>` → `<ns>:<id>` (ns 可含 `@账号`)。 */
export const humanOfDmRoom = (room: string): string | undefined => {
  const t = room.trim();
  const m = /^(?:user:([^:#\s]+)|([a-z][a-z0-9]*(?:@[^:#\s]+)?):user:([^#\s]+))$/.exec(t);
  return m ? (m[1] ?? `${m[2]}:${m[3]}`) : undefined;
};
