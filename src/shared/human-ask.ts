// 「欠着人的提问」的两处出站文案 (纯函数, 账本里存的正文一字不改, 只改渲染出去的那份):
//   humanAskHead — 人名下 need / ask 首次发进群时, 正文头加一行醒目前缀 + @ 被问的人;
//   humanRemindText — 逾期催办行: @ 谁、谁在等、问的是什么 (duty-title 的一句话题, 不是第一行)、等了多久、怎么答。
// 各 transport 都没有出站原生 @, 所以 @ 写成 `@显示名` 文本; nameOf 由调用方注入 (有昵称映射时它优先给昵称)。
import { dutyTitle } from "./duty-title.js";
import type { MsgRow, Who } from "./room.js";
import { SYSTEM_HEAD } from "./brand-ids.js";

/** 人名下开账的 wizard 行: need 回复, 或点名了人的 ask / task。 */
export const humanAsked = (row: Pick<MsgRow, "kind" | "status" | "author" | "to">): Who[] =>
  row.author.kind === "wizard" && (row.kind === "ask" || row.kind === "task" || (row.kind === "reply" && row.status === "need"))
    ? (row.to ?? []).filter((t) => t.kind === "human")
    : [];

const atOf = (ws: readonly Who[], nameOf: (w: Who) => string): string => ws.map((w) => "@" + nameOf(w)).join(" ");

/** 首次发出的提问前缀; 不是欠人的提问返回空串。 */
export const humanAskHead = (row: Pick<MsgRow, "kind" | "status" | "author" | "to">, nameOf: (w: Who) => string): string => {
  const humans = humanAsked(row);
  return humans.length ? `🙋 需要你处理 ${atOf(humans, nameOf)}\n` : "";
};

/** 「已等」: 不到一小时写分钟, 之后写小时 + 分钟。 */
export const waited = (min: number): string =>
  min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时${min % 60 ? ` ${min % 60} 分钟` : ""}`;

export interface HumanRemind {
  holder: string; asker: string; msg: string; text: string; minutes: number;
  /** 第几次; final = 之后不再催。 */
  reminds: number; final?: boolean;
  /** 提问所在的 room 标签 (行已在该 room 时不写)。 */
  where?: string;
}

export const humanRemindText = (r: HumanRemind): string =>
  `${SYSTEM_HEAD}⏰ @${r.holder} 第 ${r.reminds} 次提醒 · ${r.asker} 在等你处理: 「${dutyTitle(r.text) || "(无正文)"}」(${r.msg}${r.where ? ", 在 " + r.where : ""})`
  + ` · 已等 ${waited(r.minutes)} —— 直接回复这条消息即可${r.final ? " (这是最后一次提醒, 之后不再催)" : ""}`;
