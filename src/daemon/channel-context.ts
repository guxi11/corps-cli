// 频道上下文: 把「这次该让 wizard 看见多少历史」压成一段预算内的文本。
//
// 纯函数 —— 取数 (本地缓存 / 官方接口) 在 channel.ts, 这里只负责选与截断。
// 优先级固定为 当前线程 > 最近 > 搜索命中: 超出预算先丢搜索, 再丢最旧的最近消息;
// 线程几乎总该留下 —— 一条评论脱离父帖就没意义了。
import type { ChannelMsg } from "./channel-store.js";
import { pad2, truncate } from "../shared/std.js";

export interface ChannelContextInput {
  topicId: string;
  postId?: string;
  /** 父帖 + 它最近的评论。 */
  thread?: ChannelMsg[];
  /** 频道最近 N 条帖子。 */
  recent?: ChannelMsg[];
  /** 本地/官方搜索命中。 */
  hits?: ChannelMsg[];
  query?: string;
  /** 感知器的一句话理由。 */
  reason?: string;
  /** 感知器的意图识别: 这条消息想干什么。 */
  intent?: string;
  /** 触发消息本身是评论时的 reply_id; 缺省 = 这次触发的就是帖子本身。 */
  replyId?: string;
  /** 入站帧 id —— 主 agent 靠它指回原始消息 (read_channel / 回复引用)。 */
  msgid?: string;
  /** 本频道最近活跃的其他机器人 (§6 邻居感知): bot:<id> → 条数, 自动机器人已剔除。 */
  bots?: Array<{ id: string; n: number }>;
  budget: number;
}

const LINE_MAX = 300;


const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};


const oneLine = (m: ChannelMsg): string => `${clock(m.at)} ${m.author}: ${truncate(m.text, LINE_MAX)}`;

export const formatChannelContext = (i: ChannelContextInput): string => {
  const sections = [
    i.thread?.length ? { title: "当前线程:", lines: i.thread.map((m, k) => (k === 0 ? "  " : "  └ ") + oneLine(m)) } : undefined,
    i.recent?.length ? { title: "最近:", lines: i.recent.map((m) => "  " + oneLine(m)) } : undefined,
    i.hits?.length ? { title: `搜索命中${i.query ? ` (${truncate(i.query, 40)})` : ""}:`, lines: i.hits.map((m) => "  " + oneLine(m)) } : undefined,
  ].filter((s): s is { title: string; lines: string[] } => !!s);

  const head = `[频道上下文] topic=${i.topicId}${i.postId ? ` post=${i.postId}` : ""}${i.replyId ? ` reply=${i.replyId}` : ""}${i.msgid ? ` msgid=${i.msgid}` : ""}`;
  const out: string[] = [head];
  const tail = (i.reason ? 220 : 0) + (i.intent ? 260 : 0);
  let left = Math.max(300, i.budget - head.length - tail);
  // 邻居感知 (§6): 频道是跨 bot 的总线, 主 wizard 要一眼看到谁也在场 ——
  // 身份只认 bot:<id>, 消息头里的自称名要从历史行里读。
  if (i.bots?.length) {
    const line = `本频道最近活跃的机器人: ${i.bots.map((b) => `${b.id} (${b.n})`).join("、")}`;
    out.push(line);
    left -= line.length + 1;
  }
  for (const s of sections) {
    if (left <= s.title.length) continue;
    out.push(s.title);
    left -= s.title.length + 1;
    let shown = 0;
    for (const line of s.lines) {
      if (line.length + 1 > left) break;
      out.push(line);
      left -= line.length + 1;
      shown += 1;
    }
    if (shown < s.lines.length) out.push(`  …(另 ${s.lines.length - shown} 条没放下)`);
  }
  if (i.reason) out.push(`[感知器] ${truncate(i.reason, 200)}`);
  if (i.intent) out.push(`[感知器] 意图: ${truncate(i.intent, 200)}`);
  return out.join("\n");
};
