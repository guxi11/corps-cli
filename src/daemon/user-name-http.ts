// 「记住用户名字」的 daemon 路由: 人在 room 里说「以后叫我 X」, 成员调 MCP user_name_set 落到 user-names 表 (与 `/me` 同一张表)。
// 只许改**调用者所在 room 里说过话的人**的名字 —— 成员不能给没见过的人起名; 判定与落盘分开 (setUserName 纯, 路由只认调用者 / 回包)。
import type { IncomingMessage } from "node:http";
import { whoKey, type RoomState, type Who } from "../shared/room.js";
import { lastHumanOf, normUserName, resolveUserRef, userKeyOf, USER_NAME_MAX } from "../shared/user-names.js";
import type { HttpServer } from "./http.js";
import { json } from "./http.js";
import type { UserNameStore } from "./user-names.js";

export type SetUserNameResult = { status: number; body: { ok: boolean; reason?: string; user?: string; name?: string; was?: string } };

/** 调用者 `me` 所在的 room (rooms 已按成员过滤) 里, 把 who 指的那个人的名字设成 name。who 缺省 = 这些 room 里最近说话的人。 */
export const setUserName = (a: {
  names: UserNameStore;
  rooms: ReadonlyArray<Pick<RoomState, "msgs">>;
  who?: string;
  name: unknown;
}): SetUserNameResult => {
  const name = normUserName(a.name);
  if (!name) return { status: 400, body: { ok: false, reason: `名字不合法 (1-${USER_NAME_MAX} 个字, 不含换行)` } };
  const known = [...new Set(a.rooms.flatMap((s) => s.msgs.filter((m) => m.author.kind === "human").map((m) => userKeyOf(m.author.id))))];
  const ref = (a.who ?? "").trim();
  const latest = lastHumanOf(a.rooms);
  const user = ref ? resolveUserRef(a.names.table(), known, ref) : latest ? userKeyOf(latest) : undefined;
  if (!user) return { status: 404, body: { ok: false, reason: ref ? `你所在的 room 里没有这个人说过话: ${ref} (who 写他在账本行里的 id 或他现在的昵称)` : "你所在的 room 里还没有人说过话, 没法判断给谁起名; 带上 who" } };
  const was = a.names.nameOf(user);
  if (!a.names.set(user, name)) return { status: 503, body: { ok: false, reason: "名字没存上, 稍后再试" } };
  return { status: 200, body: { ok: true, user, name, ...(was && was !== name ? { was } : {}) } };
};

export const registerUserNameRoutes = (http: HttpServer, o: {
  names: UserNameStore;
  read: (req: IncomingMessage) => Promise<{ self: string; body: { who?: unknown; name?: unknown } }>;
  /** 调用者本人 (成员身份); 认不出 = undefined。 */
  whoOf: (self: string) => Who | undefined;
  /** 调用者是成员的所有 room 的账本状态。 */
  roomsOf: (me: Who) => ReadonlyArray<RoomState>;
}): void => {
  http.register("POST /user/name", async (req, res) => {
    const { self, body } = await o.read(req);
    const me = self ? o.whoOf(self) : undefined;
    if (!me) { json(res, 400, { ok: false, reason: "cannot resolve caller session" }); return; }
    const rooms = o.roomsOf(me).filter((s) => s.members.has(whoKey(me)));
    const r = setUserName({ names: o.names, rooms, ...(typeof body.who === "string" ? { who: body.who } : {}), name: body.name });
    json(res, r.status, r.body);
  });
};
