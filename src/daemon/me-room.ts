// .me 用户全局克隆 (2026-11-24 人拍板):
// 每个用户一个 me wizard (注册表普通记录, kind "me", 以自己名义) + 一个私有 me-room
// (id `me:<userid>`)。用户在任何地方说 `.me …` 都路由到他自己的 me —— 行只落
// me-room, 发生地 room 零行 (不开、不唤醒 monitor/host、不耗发生地预算);
// me 的回复按发生地 frame 覆盖占位气泡回发 (正文末尾带独立对话标注); 发生地是频道 / 帖子
// (那行带 src) 就评论回原帖, 被拒回退新帖 (人 2026-11-24 拍板); 其余 (群聊 / 主动开口)
// 落用户私聊。me 不进已有 room (wiring B 的 auto-join 对 me 分流到 me-room),
// 找 host / 其他 wizard 走 chat_ask 自动落的 dm/adhoc —— 与普通 wizard 一致。
//
// id 形状: `me:` 不以 dm:/adhoc: 开头 → isBoundRoom = true —— 这是有意的:
// dutiesOpenedBy 只给绑定 room 的人话开 duty, humanCloses / host 兜底 / 唤醒
// 全套照常; 出站不因此走群镜像, roomMirror 的 me 分支接管 (本文件 meRowMirror)。
// 审批卡无需改动: me 会话 target `user:<uid>#me` 在 approval targetChatId
// 剥 #tag 后就是用户 DM chatid。
//
// 2026-12 重定位 (人: 「.me 是自己的长期分身, user 的副本, 看 user 所看, 在 user 所在的 room 说话」):
//   ① 读 = 该用户参与的全部 room (meScopeOf, 含群里别人的话), 超出 user 自己能看到的范围一律不给;
//   ② 说 = 按发生地的传输出站 (行上 src 就是发生地 room id, 所有平台都记), 不再往 me: 的假地址发;
//   ③ 用户 id 无损进 room / target (meUser 可逆编码, 不再被 normalizeTag 截成 32 字符)。
import { dirname } from "node:path";
import { DAEMON, whoKey, type Draft, type FileRef, type MsgRow, type RoomOp, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { allNames, keyOf, normalizeTag } from "../shared/session-label.js";
import { roomBubble } from "./message-format.js";
import type { WizardStore } from "./wizard.js";

/** 保留别名: `.me` / `👮 me` 路由到说话人自己的克隆 (inbound resolve 分流)。 */
export const ME_TAG = "me";
/** me 回复的末尾固定标注: 让人一眼看出这是独立在外的 .me 对话、不进本群记录。 */
export const ME_MARK = "独立对话 · 不入本群记录";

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
export const meRoomId = (userid: string): string => "me:" + meUser(userid);
export const isMeRoom = (room: string): boolean => room.startsWith("me:");
/** me-room 的用户 (真实 id, 与入站人话行的 author.id 同一写法)。 */
export const meUserOf = (room: string): string => unmeUser(room.slice(3));
/** me 会话 target (`user:<编码>#me`) 的用户; 不是 me 的 target → undefined。 */
export const meUserOfTarget = (target: string): string | undefined => {
  const m = /^user:([^#]+)#me$/.exec(target);
  return m ? unmeUser(m[1]!) : undefined;
};
/** 用户的私聊 room (出站兜底: 认不出发生地时回这里): 企微 `user:<id>`; 带传输命名空间的人 id (`feishu:ou_x` / `wecom@b:x` / `slack:U…`) → `<ns>:user:<id>`。 */
export const dmRoomOfUser = (userid: string): string => {
  const id = userid.trim();
  const i = id.indexOf(":");
  return i > 0 ? id.slice(0, i) + ":user:" + id.slice(i + 1) : "user:" + id;
};

/** 这个 room 是不是该用户「看得到」的: 他在座 (人成员) / 他在里面说过话 / 它就是他的单聊。
 *  .me 的读权限边界就是它 —— 超出这条线 (别人的私聊、别的群) 一律不给。纯函数。 */
export const userInRoom = (s: Pick<RoomState, "id" | "members" | "msgs">, user: string): boolean =>
  s.members.has(whoKey({ kind: "human", id: user }))
  || s.id === dmRoomOfUser(user)
  || s.msgs.some((m) => m.author.kind === "human" && m.author.id === user);

/** .me 能读的 room = 该用户看得到的 (userInRoom) + me 自己坐着的 (它与同伴的 dm / adhoc, 自己的 me-room)。 */
export const meScopeOf = <S extends Pick<RoomState, "id" | "members" | "msgs">>(states: Iterable<S>, user: string, me: Who): S[] =>
  [...states].filter((s) => s.members.has(whoKey(me)) || userInRoom(s, user));
/** me 的会话 target: 用户私聊 base 上的 "me" 槽 —— 审批卡/出站剥 #tag 后即用户 DM。 */
export const meTargetOf = (userid: string): string => keyOf("user:" + meUser(userid), ME_TAG);

/** me 的默认工作区 (人 2026-11-24 纠正「不要这个目录, 换成用户 corps 配置目录」): 用户的
 *  corps 配置根 —— 就是 config 的 sourcePath 所在目录 (缺省 `~/.corps`), 不是某条业务仓库。
 *  me 是用户自己的克隆, 不属于任何项目。 */
export const meWorkspaceOf = (sourcePath: string): string => (sourcePath ? dirname(sourcePath) : "");

/** 惰性落 me wizard 记录 (首次 .me 时): 普通记录 + kind "me"、无 parent, 名字
 *  `me-<userid>` 起手 (撞名退 -N), 绝不占保留字 "me"。幂等。返回 target。
 *  `workspace` = me 的默认工作区 (meWorkspaceOf); 存量记录缺它 (旧版本没写) 就补上,
 *  已经有的不动 —— 显式给过的值优先。 */
export const ensureMeWizard = (store: WizardStore | undefined, userid: string, workspace = ""): string => {
  const target = meTargetOf(userid);
  if (!store) return target;
  const prev = store.get(target);
  if (prev) {
    if (workspace && !prev.workspace) store.upsert(target, { workspace });
    return target;
  }
  store.upsert(target, {
    kind: "me",
    identity: target,
    bornAt: Date.now(),
    parent: undefined,
    lead: undefined,
    leadOf: undefined,
    description: "用户的长期分身 (.me, user 的副本): 用户在任何地方说 .me 都路由到这里, 对话只进私有 me-room (每句人话带「发生地」= 他说话的 room); 它能看用户看得到的全部 room (room_read 给 room / room_search), 回复按发生地的传输发回去、署分身名。不进已有 room, 找 host / 其他成员用 chat_ask 开 dm。向用户交代用 chat_reply (re 用户在 me-room 的行)。",
    ...(workspace ? { workspace } : {}),
  });
  store.claim(target, normalizeTag("me-" + userid.trim()) || "me-proxy");
  return target;
};

export interface MeRoomDeps {
  state: (room: string) => RoomState | undefined;
  write: (room: string, ops: readonly RoomOp[]) => void;
  /** me wizard 的 uid (记录已由 ensureMeWizard 落)。 */
  meUid: () => string | undefined;
  now?: () => number;
}

/** me-room 不存在时开出来: open (kind dm, 成员对恰两人) + me (founder, host) +
 *  人 (invite —— me 反问/派活时 chat_ask 点 human:<userid> 要成员资格)。幂等。 */
export const ensureMeRoom = (d: MeRoomDeps, userid: string): string => {
  const room = meRoomId(userid);
  const s = d.state(room);
  const me: Who | undefined = (uid => uid ? { kind: "wizard", id: uid } : undefined)(d.meUid());
  const human: Who = { kind: "human", id: userid.trim() };
  if (s && (!me || s.members.has(whoKey(me))) && s.members.has(whoKey(human))) return room;
  const at = d.now?.() ?? Date.now();
  let ord = s?.nextOrd ?? 1;
  const ops: RoomOp[] = [];
  if (!s) ops.push({ op: "open", at, room, kind: "dm", by: DAEMON });
  if (me && !(s?.members.has(whoKey(me)))) ops.push({ op: "join", at, room, who: me, ord: ord++, via: "founder", by: DAEMON });
  if (!s?.members.has(whoKey(human))) ops.push({ op: "join", at, room, who: human, ord: ord++, via: "invite", by: DAEMON });
  if (ops.length) d.write(room, ops);
  return room;
};

/** 这句里点名了 `.me` 吗 (`.me` / `👮 me` 与 `.名字` 同一套记号)。频道 / 帖子没有
 *  「开头那个 tag 才是路由」的概念 —— 人话整段都在一处, 出现即点名。 */
export const namesMe = (text: string): boolean => allNames(text).includes(ME_TAG);

export interface MeChannelDeps {
  store: WizardStore | undefined;
  /** me 的默认工作区 (meWorkspaceOf(sourcePath))。 */
  workspace?: string;
  state: (room: string) => RoomState | undefined;
  write: (room: string, ops: readonly RoomOp[]) => void;
  append: (room: string, d: Draft) => Verdict;
  /** me 还没起会话时起一个 (与 inbound 派发同一条路: 泵贴不进没有绑定的 pane)。 */
  ensureSession?: (target: string) => void;
}

/** 频道 / 帖子人话点名 `.me` (人 2026-11-24): 没 @ 机器人也直达说话人的 me —— 行只落他的
 *  私有 me-room, **发生地零行** (host / perceptron 看不见这句, 不耗发生地预算), 与群聊里
 *  `.me` 被 resolve 分流到 me-room 是同一条规矩。返回 undefined = 这句不是点 me, 调用方照旧
 *  落发生地 room。text / files 由调用方拼好 (与发生地那一行同一口径: 图片 `@path` 随行)。 */
export const meChannelSay = (
  d: MeChannelDeps,
  e: { author: string; text: string; files?: readonly FileRef[]; src?: string; post?: string },
): Verdict | undefined => {
  if (!e.author || !namesMe(e.text)) return undefined;
  const target = ensureMeWizard(d.store, e.author, d.workspace);
  const uid = d.store?.get(target)?.uid;
  if (!uid) return undefined;
  const room = ensureMeRoom({ state: d.state, write: d.write, meUid: () => uid }, e.author);
  const v = d.append(room, {
    author: { kind: "human", id: e.author.trim() }, kind: "say", text: e.text, origin: "inbound",
    ...(e.src ? { src: e.src } : {}), ...(e.post ? { post: e.post } : {}),
    ...(e.files?.length ? { files: [...e.files] } : {}),
  });
  if (v.ok && !v.duplicate) d.ensureSession?.(target);
  return v;
};

export interface MeMirrorDeps {
  /** wizard uid → 会话 target (气泡作者头)。 */
  authorTargetOf: (uid: string) => string | undefined;
  /** 覆盖发生地的占位气泡 (用户 .me 行的 frame)。 */
  coverBubble: (msgid: string, md: string) => Promise<boolean>;
  sendMedia: (principal: string, f: { path: string; kind: "image" | "file" | "voice" | "video"; name: string; description?: string }) => Promise<{ ok: boolean; reason?: string }>;
  /** 发到一个 room / 私聊 (markdown; 发生地或兜底的用户单聊, 由传输自己选路)。 */
  notify: (principal: string, md: string) => void;
  /** me-room 账本里按 id 取行 —— 用来找被答复的那句人话, 看它有没有 src (发生地)。 */
  rowById?: (room: string, id: string) => MsgRow | undefined;
  /** 那句人话发生在频道 / 帖子 (行上有 src): 答复评论回原帖 (被拒由实现回退发新帖,
   *  带引用标注), 不发私聊。false = 认不出发生地, 照旧走私聊兜底。 */
  replyToSource?: (row: MsgRow, src: MsgRow, md: string) => Promise<boolean>;
}

/** me-room 出站 (roomMirror 的 me 分支): 占位气泡覆盖 > 人话发生在频道/帖子就评论回原帖
 *  (被拒回退新帖) > 发回人话的**发生地** (行上 src, 群 / 单聊 / 飞书话题各走各的传输) > 认不出发生地才回用户单聊。
 *  正文末尾带 ME_MARK 标注。空正文无文件不出站 (与 mirrors() 同口径)。 */
export const meRowMirror = async (row: MsgRow, cover: MsgRow | undefined, d: MeMirrorDeps): Promise<boolean> => {
  const authorTarget = row.author.kind === "wizard" ? d.authorTargetOf(row.author.id) : undefined;
  const text = row.text.trim();
  const files = row.files ?? [];
  if (!text && !files.length) return false;
  const plain = text || (files.length ? "📎 " + files.map((f) => f.name).join(", ") : "");
  const md = roomBubble(authorTarget, plain + "\n\n" + ME_MARK);
  if (cover?.ext && text && await d.coverBubble(cover.ext, md)) return true;
  // 人话是在频道 / 帖子里点的名 (那行带 src): 答复评论回原帖, 被拒回退新帖 (带引用),
  // 不再发私聊 (人 2026-11-24 拍板「评论回原帖」)。私聊只留给认不出发生地的情形。
  const said = (row.re ?? []).map((id) => d.rowById?.(row.room, id)).find((r) => r?.author.kind === "human" && r.src);
  if (said && d.replyToSource && await d.replyToSource(row, said, md)) return true;
  // 发生地 (所有平台都记在人话行 src 上); 认不出才回用户自己的单聊 —— 绝不拿 me: 的编码当 chatid。
  const dest = said?.src || dmRoomOfUser(meUserOf(row.room));
  for (const f of files) {
    const r = await d.sendMedia(dest, { path: f.path, kind: f.kind, name: f.name, ...(text ? { description: row.text } : {}) });
    if (!r.ok) return false;
  }
  if (!text) return true;
  d.notify(dest, md);
  return true;
};
