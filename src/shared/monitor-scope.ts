// monitor 判断 detail 的输入原文按查看者的可见 room 裁剪 (纯函数)。
// 频道共享 monitor 一轮会读别的 topic room: 唤醒注入 (wakeInput) 与 room_read 等回包 (extraInputs) 都是多 room 的原文,
// 对非全权查看者只留落在其可见 room 里的部分; 认不出归属的一律不给 (宁缺勿漏)。
import { parseInjection, blockRoom } from "./inject-view.js";
import { roomHash } from "./room.js";

export interface MonitorExtra { tool: string; args?: string; text: string }

const hashOf = (ref: string): string => ref.replace(/^#/, "");

/** 可见 room id 集合 → 判某个 room 引用 (全 id / `#hash8` / `hash8`) 是否可见。 */
const refVisible = (visible: ReadonlySet<string>) => {
  const hashes = new Set([...visible].map(roomHash));
  return (ref: string): boolean => !!ref && (visible.has(ref) || hashes.has(hashOf(ref)));
};

/** 唤醒注入原文: 按【房头】块切, 只留可见 room 的块; 不是注入形状 / 一块都不剩 = 空串。 */
export const scopeWakeInput = (raw: string, visible: ReadonlySet<string>): string => {
  const ok = refVisible(visible);
  const blocks = parseInjection(raw);
  if (!blocks) return "";
  return blocks.filter((b) => ok(blockRoom(b, (h) => [...visible].find((r) => roomHash(r) === h) ?? "") || (b.roomHash ?? ""))).map((b) => b.raw).join("\n");
};

/** 额外读取的回包: 只认 room_read 且显式指定了可见的 room; 搜索 / 频道历史 / 名册这类跨 room 回包一律不给。 */
export const scopeExtraInputs = (xs: readonly MonitorExtra[], visible: ReadonlySet<string>): MonitorExtra[] => {
  const ok = refVisible(visible);
  return xs.filter((x) => {
    if (x.tool !== "room_read" || !x.args) return false;
    try {
      const a = JSON.parse(x.args) as { room?: unknown; query?: unknown };
      return typeof a.room === "string" && !a.query && ok(a.room);
    } catch { return false; }
  });
};
