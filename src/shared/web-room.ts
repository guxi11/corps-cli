// web 1:1 room 的 id 编解码 (纯函数): `web:<enc(human)>|<wizardUid>` —— 人 × wizard 实例 uid (改名不换房)。
// 契约 docs/design/web-transport.md §2。enc = user-id.ts 的 meUser (无损可逆, 不含 `|`: 干净 id 字符集里没有, base64url 里也没有)。
import { meUser, unmeUser } from "./user-id.js";

export const WEB_PREFIX = "web:";
export const isWebRoom = (room: string): boolean => room.startsWith(WEB_PREFIX);

export const webRoomId = (human: string, wizardUid: string): string => `${WEB_PREFIX}${meUser(human)}|${wizardUid}`;

/** 认不出 (不是 web room / 缺人 / 缺 uid) = undefined。 */
export const parseWebRoom = (room: string): { human: string; wizardUid: string } | undefined => {
  if (!isWebRoom(room)) return undefined;
  const body = room.slice(WEB_PREFIX.length);
  const i = body.indexOf("|");
  const [enc, uid] = i < 0 ? ["", ""] : [body.slice(0, i), body.slice(i + 1)];
  return enc && uid ? { human: unmeUser(enc), wizardUid: uid } : undefined;
};
