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
import { SIGIL_SRC } from "../shared/brand-ids.js";
import { DAEMON, PROXY_HEAD_LABEL, stripProxyHead, whoKey, type Draft, type FileRef, type MsgRow, type RoomOp, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { allNames, keyOf, nameTokenRe, normalizeTag, unlinkTags } from "../shared/session-label.js";
import { dmRoomOfUser, meUser, unmeUser } from "../shared/user-id.js";
import { roomBubble } from "./message-format.js";
import type { WizardStore } from "./wizard.js";

/** 保留别名: `.me` / `👮 me` 路由到说话人自己的克隆 (inbound resolve 分流)。 */
export const ME_TAG = "me";
/** me 回复的末尾固定标注文字 (括号内): 强调这是 .me 的独立会话、不是本人在说。 */
export const ME_MARK = "独立会话";
/** 代发头标文字 (方括号内); 定义在 shared/room.ts (读侧去重也要认它)。 */
export const ME_PROXY_LABEL = PROXY_HEAD_LABEL;

/** 旁注 (标注): 一律全角括号纯文本 `（…）` —— 不再按方言套斜体 (人 z 消息 2d2beac6.169: 不再使用斜体)。 */
export const meNote = (text: string): string => "（" + text + "）";
/** 回复末尾标注 (与正文空一行由调用方拼)。 */
export const meMark = (): string => meNote(ME_MARK);
/** 去掉正文末尾已有的标注 (全角括号 / 旧版斜体 `_（…）_`, 可连续多个): 模型会照着旧行把标注抄进自己的正文, 出站再拼一次就成了两遍。 */
export const stripMeMark = (text: string): string =>
  text.replace(new RegExp("(?:\\s*_?（" + ME_MARK + "）_?)+\\s*$"), "").trimEnd();

export { dmRoomOfUser, meUser, unmeUser };
export const meRoomId = (userid: string): string => "me:" + meUser(userid);
export const isMeRoom = (room: string): boolean => room.startsWith("me:");
/** me-room 的用户 (真实 id, 与入站人话行的 author.id 同一写法)。 */
export const meUserOf = (room: string): string => unmeUser(room.slice(3));
/** me 会话 target (`user:<编码>#me`) 的用户; 不是 me 的 target → undefined。 */
export const meUserOfTarget = (target: string): string | undefined => {
  const m = /^user:([^#]+)#me$/.exec(target);
  return m ? unmeUser(m[1]!) : undefined;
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
    description: "用户的长期分身 (.me, user 的副本): 用户在任何地方说 .me 都路由到这里, 对话只进私有 me-room (每句人话带「发生地」= 他说话的 room); 它能看用户看得到的全部 room (room_read 给 room / 给 query 搜), 回复按发生地的传输发回去、署分身名。不进已有 room, 找 host / 其他成员用 chat_ask 开 dm。向用户交代用 chat_reply (re 用户在 me-room 的行)。",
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

// ── 代发 (.me 在用户所在的 room 里替他开口) ─────────────────────────────────────
// 默认保守 (人 2026-12-28 「代发前须有用户授权, 默认先给用户草稿确认」): me 的 chat_say({room}) 先落一条
// 草稿到 me-room (用户在自己的单聊里看得到), 用户回一句肯定 (「发」/ ok …) 后 me 用同一段文字再说一次才真发;
// `me.proxyRooms` 里的 room 免确认直发 (config 门: card, 默认 ["*"] = 全部, 见 PROXY_ALL)。授权判据全在账本里 (草稿行 + 草稿之后用户自己的
// 肯定行 + 没发过), 不信 me 自己的断言 —— 群里别人的话进不了 me-room 的人话行, 注入不到这条线。
/** 代发头标: 纯文本 `[.me 代发]` —— 不用旁注样式 (斜体), 各方言一致; 群里的人靠它分得出这句是分身代发。
 *  (人 z 经 .me 单聊消息 48: 品牌 emoji 回复头只属于「回复」, 代发不带。) */
export const proxyHead = (): string => "[" + ME_PROXY_LABEL + "]";
/** 代发正文开头点的那个 `.name` (没点名 = ""): 与入站 parseTag 同一把尺子 (只认开头一个)。 */
export const proxyAddressee = (text: string): string => {
  const m = nameTokenRe().exec(unlinkTags(stripProxyHead(text)).replace(/^[\s\u200b-\u200d\u2060\ufeff]+/u, ""));
  return m && m.index === 0 ? (m[2] ?? "") : "";
};
/** 代发要落进目标 room 账本的那一行 (作者记用户, via:"me-proxy" —— judge 据此把人话独有的权限降级; 正文就是发出去的那段 (带头标), `ext` = 发出消息的传输 id)。
 *  `to` 只放**已在座**的被点名成员: .me 不能借点名把别的成员拉进用户所在的 room。 */
export const proxyRow = (user: string, text: string, sentId: string | undefined, to: Who | undefined): Draft => ({
  author: { kind: "human", id: user }, kind: "say", text: proxyBody(text), origin: "inbound", via: "me-proxy",
  ...(sentId ? { ext: sentId } : {}), ...(to ? { to: [to] } : {}),
});
/** 代发正文 = 头标 + 原文: **没有品牌 emoji 回复头** (调用方直接交 registry.send, 不过 roomBubble; 无头的正文 withMessageFooter 原样放过, 所以也没有署名尾链接)
 *  也**没有尾注** (人 z 消息 46: 代发就是直接代他说话; `（独立会话）` 尾注只留给 me-room / 单聊里的回复)。 */
export const proxyBody = (text: string): string => proxyHead() + " " + stripProxyHead(text).trim();

const DRAFT_HEAD = "📝 草稿 (待你确认) → ";
const DRAFT_TAIL = "(回「发」我就按这段发出去; 要改就直接告诉我)";
/** me-room 里草稿行的正文: 第一行带目的 room 的 id (方括号), 其后到尾注之前是待发原文。 */
export const draftText = (label: string, room: string, text: string): string =>
  DRAFT_HEAD + label.replace(/[\[\]\n]/g, " ") + " [" + room + "]\n" + text.trim() + "\n\n" + DRAFT_TAIL;
/** draftText 的逆; 不是草稿行 → undefined。 */
export const parseDraft = (text: string): { room: string; text: string } | undefined => {
  if (!text.startsWith(DRAFT_HEAD) || !text.endsWith("\n\n" + DRAFT_TAIL)) return undefined;
  const body = text.slice(0, text.length - DRAFT_TAIL.length - 2);
  const nl = body.indexOf("\n");
  const m = nl > 0 ? /\[([^\[\]]+)\]$/.exec(body.slice(0, nl)) : null;
  return m ? { room: m[1]!, text: body.slice(nl + 1) } : undefined;
};
const SENT_HEAD = "已代发 ";
/** 一条草稿发出去后 me-room 里留的记录行 (一稿一发的闸靠它)。 */
export const sentText = (draftId: string, label: string, text: string): string => SENT_HEAD + draftId + " → " + label + ": " + text.trim();

/** 开头的 `.me` / `<记号> me` 点名 (记号认 brand-ids 的 SIGIL_SRC: 品牌 / 各档位 / 旧 mage, 不只一个); 名字后接逗号也剥。 */
const ME_LEAD = new RegExp(`^(?:\\.|${SIGIL_SRC}[ \\t]?)me(?![\\p{L}\\p{N}_-])[\\s,，:：]*`, "iu");

/** 用户这一句是不是「发吧」: 去掉开头的 me 点名后, 整句只是一个肯定词。
 *  整句匹配 (不是包含): 「别发」「先别发」「发之前改一下」都不算。 */
export const isAffirm = (text: string): boolean =>
  /^(?:发|发吧|发出去|发送|确认|确认发送|可以|可以发|好|好的|行|没问题|ok|okay|yes|y|send|send it|go|👍|✅)[\s!！。.~]*$/i
    .test(text.trim().replace(ME_LEAD, "").trim());

/** `me.proxyRooms` 里的通配项: 用户能发言的全部 room 免确认 (范围仍由路由侧 userInRoom + 传输可直发把关)。 */
export const PROXY_ALL = "*";

export type ProxyVerdict =
  | { kind: "send"; via: "auto" | "confirmed"; draft?: string }
  | { kind: "draft" };

/** 这句代发能不能直接发: room 在免确认名单 (或名单含 PROXY_ALL) → 发; 否则要 me-room 里有一条同 room 同正文、尚未发过的草稿,
 *  且草稿之后用户自己说过肯定句 (inbound 人话行)。纯函数。 */
export const proxyVerdict = (
  meRoom: Pick<RoomState, "msgs"> | undefined, user: string, room: string, text: string, autoRooms: readonly string[],
): ProxyVerdict => {
  if (autoRooms.includes(PROXY_ALL) || autoRooms.includes(room)) return { kind: "send", via: "auto" };
  const msgs = meRoom?.msgs ?? [];
  const want = text.trim();
  const spent = (id: string): boolean => msgs.some((m) => m.text.startsWith(SENT_HEAD + id + " "));
  const hit = msgs.find((m) => {
    if (m.author.kind !== "wizard") return false;
    const d = parseDraft(m.text);
    return !!d && d.room === room && d.text.trim() === want && !spent(m.id)
      && msgs.some((a) => a.seq > m.seq && a.author.kind === "human" && a.author.id === user && a.origin === "inbound" && isAffirm(a.text));
  });
  return hit ? { kind: "send", via: "confirmed", draft: hit.id } : { kind: "draft" };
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
  /** me-room 里最近一句带发生地 (src) 的人话行 —— 答复 / 主动发言没有 re 到人话行时的发生地回退。 */
  latestSaid?: (room: string) => MsgRow | undefined;
  /** 那句人话发生在频道 / 帖子 (行上有 src): 答复评论回原帖 (被拒由实现回退发新帖,
   *  带引用标注), 不发私聊。false = 认不出发生地, 照旧走私聊兜底。 */
  replyToSource?: (row: MsgRow, src: MsgRow, md: string) => Promise<boolean>;
}

/** me-room 出站 (roomMirror 的 me 分支): 占位气泡覆盖 > 人话发生在频道/帖子就评论回原帖
 *  (被拒回退新帖) > 发回人话的**发生地** (行上 src, 群 / 单聊 / 飞书话题各走各的传输) > 认不出发生地才回用户单聊。
 *  正文末尾带 meMark 标注。空正文无文件不出站 (与 mirrors() 同口径)。 */
/** me-room 账本里最近一句带发生地 (src) 的人话行; 没有 → undefined。纯函数。 */
export const latestSaidOf = (msgs: readonly MsgRow[] | undefined): MsgRow | undefined =>
  [...(msgs ?? [])].reverse().find((m) => m.author.kind === "human" && !!m.src);

export const meRowMirror = async (row: MsgRow, cover: MsgRow | undefined, d: MeMirrorDeps): Promise<boolean> => {
  const authorTarget = row.author.kind === "wizard" ? d.authorTargetOf(row.author.id) : undefined;
  const text = row.text.trim();
  const files = row.files ?? [];
  if (!text && !files.length) return false;
  const plain = text || (files.length ? "📎 " + files.map((f) => f.name).join(", ") : "");
  // 发生地: re 到的人话行 > me-room 最近一句人话行 (定时 / 主动发言没有 re, 人当前在哪就回哪) > 下面回用户单聊。
  // 例外: 无 re 且 `to` 点名了用户本人 = 主动简报 / 每日摘要, 发到他的单聊 (不查最近的发生地: 那常是他随口 .me 过的某个帖, 简报发进去等于丢了)。
  // 仍是 me 自己的话 (本函数出站, 不进单聊账本): 不是 z 的话, 也不唤醒单聊里的 host。
  const toUser = !row.re?.length && (row.to ?? []).some((t) => t.kind === "human" && t.id.trim() === meUserOf(row.room));
  const said = toUser ? undefined : (row.re ?? []).map((id) => d.rowById?.(row.room, id)).find((r) => r?.author.kind === "human" && r.src)
    ?? d.latestSaid?.(row.room);
  // 标注只在这里加一次; 正文里模型自己抄进来的先剥掉 (stripMeMark)。
  const md = roomBubble(authorTarget, (stripMeMark(plain) || plain) + "\n\n" + meMark());
  if (cover?.ext && text && await d.coverBubble(cover.ext, md)) return true;
  // 人话是在频道 / 帖子里点的名 (那行带 src): 答复评论回原帖, 被拒回退新帖 (带引用),
  // 不再发私聊 (人 2026-11-24 拍板「评论回原帖」)。私聊只留给认不出发生地的情形。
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
