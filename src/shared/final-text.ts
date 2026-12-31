// 终句指标 (docs/design/final-text-vs-chat-reply.md §4.4): 一轮里在 room 发过言之后, CLI 终句还写了多少、
// 有多少是把发言复述了一遍。只记不拦 —— 终句生成出来时浪费已经发生, 再 block 一轮只会多付一次上下文。
import type { TurnItem } from "./detail-store.js";
import { isOurMcpTool, stripMcpPrefix } from "./brand-ids.js";

/** 往 room 里说话的工具 (现名 + 别名期的 notify)。 */
const SPEAK = new Set(["chat_reply", "chat_say", "notify"]);
const PUNCT = /[\s`*_#>\-|:：，,。.;；!！?？()（）[\]【】"'“”、/]+/gu;

const bigrams = (s: string): Set<string> => {
  const t = [...s.replace(PUNCT, "")];
  return new Set(t.slice(1).map((c, i) => t[i]! + c));
};

/** a 的字符 bigram 有多大比例落在 b 里 (0..1); a 没有 bigram = 0。跨语言复述测不出来, 所以只当参考, 主指标是字数。 */
export const containment = (a: string, b: string): number => {
  const A = bigrams(a);
  if (!A.size) return 0;
  const B = bigrams(b);
  return [...A].filter((x) => B.has(x)).length / A.size;
};

const spoken = (it: TurnItem): string | undefined => {
  if (it.t !== "tool_use" || !isOurMcpTool(it.toolName) || !SPEAK.has(stripMcpPrefix(it.toolName).replace(/^.*[.]/, ""))) return undefined;
  const text = (it.toolInput as { text?: unknown; markdown?: unknown } | null)?.text ?? (it.toolInput as { markdown?: unknown } | null)?.markdown;
  return typeof text === "string" ? text : "";
};

/** 发过言的轮 → { fl: 终句字数 (最后一次工具调用之后的全部文本), fc: 对本轮发言的包含度 ×100 }; 没发言 = undefined。 */
export const finalTextStat = (items: readonly TurnItem[]): { fl: number; fc: number } | undefined => {
  const said = items.map(spoken).filter((s): s is string => s !== undefined);
  if (!said.length) return undefined;
  let last = -1;
  items.forEach((it, i) => { if (it.t === "tool_use") last = i; });
  const final = items.slice(last + 1).flatMap((it) => (it.t === "text" ? [it.body] : [])).join("\n");
  return { fl: [...final].length, fc: Math.round(containment(final, said.join("\n")) * 100) };
};
