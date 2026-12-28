// 注册表快照 (WorldFacts) 的内容摘要与「内容没变就沿用旧对象」。
//
// 为什么要: /api/world 的整包缓存 (chat-http.ts) 要判「输入变没变」, facts 是其中最大的一块 (~1.2MB);
// daemon 每 5s 重采一份、svr 每 30s 收一份推送, 内容大多没变却是新对象。摘要按对象身份缓存
// (WeakMap) —— 同一对象只序列化一次; 采集 / 收包处用 stabilize 把「内容相同的新对象」换回旧对象,
// 下游就不必每次重算摘要。正确性只靠内容摘要, 身份稳定纯属省算力。
import { createHash } from "node:crypto";
import type { WorldFacts } from "./world.js";

const digests = new WeakMap<object, string>();

/** 内容摘要 (同一对象只算一次; 键序由构造代码决定, 同一份代码出的同内容必同序)。 */
export const factsDigest = (f: WorldFacts): string => {
  const hit = digests.get(f);
  if (hit) return hit;
  const d = createHash("md5").update(JSON.stringify(f)).digest("base64url");
  digests.set(f, d);
  return d;
};

/** 新快照与上一份内容相同就还旧对象 (身份稳定 → 下游缓存命中), 否则用新的。 */
export const stabilize = (prev: WorldFacts | undefined, next: WorldFacts): WorldFacts =>
  prev && factsDigest(prev) === factsDigest(next) ? prev : next;
