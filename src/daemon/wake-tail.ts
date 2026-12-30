// 人话唤醒时挂的提醒尾巴: 领主自查 (steward hint) 与点名提示 (mention)。
//
// 它们原先由 inbound 拼好、连同人的原话一起写成账本行 text —— 尾巴于是落进了账本,
// room_read / rolepage 的人话气泡里出现 `<hint>` `<roster>`, 行文本还要和 500 字预算抢位。
// 现在账本行只存人的原话; 尾巴在**唤醒渲染** (room-hub deliver) 那一刻按「被唤醒的 wizard
// + 触发它的人话行」现算, 经 injectText 的 `lead` 挂在这次注入末尾 (与名册增量同一道边界:
// pane 闸放行之后才渲染并记去重; 放行后贴失败 / uncertain 同名册增量, 这次的提示算用掉)。
//
// 人话那几段只在**触发行里有人话**时才挂 (同伴 / 回执 / 定时那几轮不是新来的活, 也没有 `.x` 可点名);
// 普通 room 起名提示例外: 新 room 首条消息可能来自 agent, 没人话行也挂 (roomNamePart)。
import type { Config } from "../shared/config.js";
import { renderOthersMentionHint } from "../shared/mention-filter.js";
import { renderReminder } from "../shared/reminder.js";
import { isBoundRoom, rowText, type MsgRow } from "../shared/room.js";
import { allNames } from "../shared/session-label.js";
import { postNameHintText } from "./channel-post-name.js";
import { roomNameHintText } from "./room-name-hint.js";
import type { SessionDirectory } from "./session/views.js";
import { chatNameOf, isGuideTag, stewardTierOf } from "./chat-name.js";
import type { Part, WakeTail } from "./notices.js";
import { peerMentionPart, renderStewardHint, type PeerMention } from "./peers.js";
import { wizardStore } from "./wizard.js";

// 人话里的 `.x` 可能是在指另一个 wizard (路由用掉的开头那个 `.name` 已在入站时摘走, 账本行存的
// 就是摘过的)。解析走 bridge 自己的 resolvePeerTag —— peer 工具用的同一套 (全局名册),
// 所以标注出来的地址一定是 peek_peer / chat_ask 打得中的; 解析不到的 `.foo` 与自指静默略过。
export const peerMentionsOf = (bridge: Pick<SessionDirectory, "resolvePeerTag" | "getCwd">, cfg: Config) =>
  (who: string, text: string): PeerMention[] => {
    const seen = new Set<string>();
    return allNames(text).flatMap((name): PeerMention[] => {
      const r = bridge.resolvePeerTag(who, name);
      if (!r.ok || r.target === who || seen.has(r.target)) return [];
      seen.add(r.target);
      const { runningCwd, defaultCwd } = bridge.getCwd(r.target);
      return [{
        tag: name,
        target: r.target,
        chat: chatNameOf(cfg, r.target),
        foreign: r.foreign,
        job: wizardStore()?.get(r.target)?.description ?? "",
        cwd: runningCwd || defaultCwd,
      }];
    });
  };

export interface WakeTailPorts {
  /** 被唤醒的 wizard 是不是某个群的领主 (stewardTierOf; 引导化身同吃 router 档但不算领主)。 */
  isSteward: (target: string) => boolean;
  mentionsOf: (who: string, text: string) => PeerMention[];
  /** 收件人自己的工作区: 同工作区的同伴点名行不重复写 cwd。 */
  cwdOf: (target: string) => string;
  /** 这个 room 此刻该不该请 target (它的帖子领主) 起一次短名 (频道帖 ∧ 无名 ∧ 没提示过 ∧ target 是该帖领主)。不给 = 不挂。 */
  postNameDue?: (target: string, room: string) => boolean;
  /** 提示已渲染进这次注入: 落去重标记 (必须异步落账 —— 这时 room-hub 正在投递, 不能在渲染里重入 append)。 */
  markPostNamed?: (room: string) => void;
  /** 这个非帖子 room 此刻该不该请 target (本 room 可改名的成员) 按消息内容起一次名 (无名 ∧ 没提示过 ∧ target 合法成员)。不给 = 不挂。 */
  roomNameDue?: (target: string, room: string) => boolean;
  /** 普通 room 起名提示已渲染进这次注入: 落去重标记 (同上, 异步落账)。 */
  markRoomNamed?: (room: string) => void;
}

const byTarget = (ms: readonly PeerMention[]): PeerMention[] =>
  [...new Map(ms.map((m) => [m.target, m] as const)).values()];

/** 软规则 (飞书, 人 2d2beac6.82): 触发这次唤醒的人话**全部**是「@ 了别人而没 @ 机器人」→ 一句提示 (只提示, 不改唤醒目标; 有一条是冲着 bot 来的就不提示)。 */
export const atOthersPart = (human: readonly MsgRow[]): Part => () => {
  const labels = human.every((r) => r.atOthers?.length) ? [...new Set(human.flatMap((r) => r.atOthers ?? []))] : [];
  return { text: labels.length ? renderReminder({ corps: "hint" }, [renderOthersMentionHint(labels)]) : "", keys: [] };
};

/** 频道帖起短名: 触发这次唤醒的人话落在还没有短名的帖子 room、且被唤醒的是它的领主 → 一次性 hint
 *  (人的话本来就要唤醒领主, 提示顺风车, 不另起一轮、不落给人看的行)。渲染即算用掉, 标记落账本去重。 */
export const postNamePart = (ports: WakeTailPorts, target: string, human: readonly MsgRow[]): Part => () => {
  const rooms = [...new Set(human.map((r) => r.room))].filter((room) => ports.postNameDue?.(target, room) === true);
  rooms.forEach((room) => ports.markPostNamed?.(room));
  return { text: rooms.length ? renderReminder({ corps: "hint" }, rooms.map(postNameHintText)) : "", keys: [] };
};

/** 这次唤醒的触发行落在哪些「还没有名字、还没提示过」的普通 room。 */
const roomNameRooms = (ports: WakeTailPorts, target: string, rows: readonly MsgRow[]): string[] =>
  [...new Set(rows.map((r) => r.room))].filter((room) => ports.roomNameDue?.(target, room) === true);

/** 普通 room (单聊 / 群聊 / agent↔agent dm 等) 起名: 被首条消息唤醒的成员 → 一次性 hint 请它按消息内容起名
 *  (同样搭这次唤醒的顺风车, 不另起一轮; 渲染即算用掉, 标记落账本去重)。 */
export const roomNamePart = (ports: WakeTailPorts, target: string, rows: readonly MsgRow[]): Part => () => {
  const rooms = roomNameRooms(ports, target, rows);
  rooms.forEach((room) => ports.markRoomNamed?.(room));
  return { text: rooms.length ? renderReminder({ corps: "hint" }, rooms.map(roomNameHintText)) : "", keys: [] };
};

/** 触发这次唤醒的行 → 要挂的尾巴; 没有人话行且没有该起名的普通 room = undefined (什么也不挂)。 */
export const humanWakeTail = (ports: WakeTailPorts, target: string, triggers: readonly MsgRow[]): WakeTail | undefined => {
  const human = triggers.filter((r) => r.author.kind === "human");
  if (!human.length) {
    // 新 room 的首条消息可能不是人发的 (agent 派活 / agent↔agent dm): 没人话触发行时, 只要这批触发行
    // 落在该提示起名的普通 room 上, 仍挂上那次注入末尾的一次性起名提示 (其余尾巴仍只管人话)。
    if (!roomNameRooms(ports, target, triggers).length) return undefined;
    return { lead: [roomNamePart(ports, target, triggers)], via: {}, channel: "", speaker: "" };
  }
  const steward: Part = () => ({ text: renderStewardHint(), keys: [] });
  // rowText: 还没投递的老行 text 末尾可能带着旧尾巴 (名册 / hint 里有 `.name`), 不能当成人在点名。
  const mentions = byTarget(human.flatMap((r) => ports.mentionsOf(target, rowText(r))));
  const last = human.at(-1)!;
  return {
    lead: [...(ports.isSteward(target) ? [steward] : []), atOthersPart(human), postNamePart(ports, target, human), roomNamePart(ports, target, triggers), peerMentionPart(mentions, ports.cwdOf(target))],
    // 人在哪个群说的 (账本行所在 room, 绑定 room 的 id 就是群的 base principal)。
    via: { human: { channel: last.room } },
    // 这一轮的出处: 与 turn-opening 读回的同一条「最后一条人话」, dm / adhoc 是私下 ""。live 路径靠它 (reload 才读 transcript)。
    channel: isBoundRoom(last.room) ? last.room : "",
    speaker: "user:" + last.author.id,
  };
};

/** room-hub 唤醒贴进 pane 时的 injectText 选项: 一律 requireIdle; 有尾巴时再带上这一轮的出处
 *  (channel / speaker, 与 reload 后 turnOpening 同规则) —— 没尾巴的唤醒保持缺省 (不传)。 */
export const wakeInjectOpts = (tail: WakeTail | undefined): { requireIdle: true; tail?: WakeTail; channel?: string; speaker?: string } =>
  ({ requireIdle: true, ...(tail ? { tail, channel: tail.channel, speaker: tail.speaker } : {}) });

/** 生产接线: steward 判定 / 点名解析 / 工作区都取自守护进程的真实依赖。 */
export const wakeTailPorts = (cfg: Config, bridge: Pick<SessionDirectory, "resolvePeerTag" | "getCwd">): WakeTailPorts => ({
  isSteward: (t) => !!stewardTierOf(cfg, t) && !isGuideTag(t),
  mentionsOf: peerMentionsOf(bridge, cfg),
  cwdOf: (t) => ((c) => c.runningCwd || c.defaultCwd)(bridge.getCwd(t)),
});
