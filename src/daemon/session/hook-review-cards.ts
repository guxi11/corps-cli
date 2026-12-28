import type { Card } from "../../shared/transport.js";

/** Codex hook 信任审查卡 (单选 + 提交); status 是提交按钮上的状态文案。 */
export const hookReviewCard = (id: string, hookCount: number, status = "选择操作"): Card => ({
  id,
  from: { label: "Codex hook 信任审查" },
  title: `${hookCount} 个 Codex hooks 需要审查`,
  choice: {
    name: "action", multi: false,
    submit: { key: `codex-hook-review:${id}:submit`, label: status },
    options: [
      { id: "review", label: "查看 hooks" },
      { id: "trust", label: "精确授信并继续" },
      { id: "skip", label: "不授信并继续" },
    ],
  },
});

/** Codex hook 审查的「处理中」卡 (点击后原卡重置成它); status 是标题。 */
export const hookReviewProgressCard = (id: string, status: string): Card => ({
  id,
  from: { label: "Codex hook 信任审查" },
  title: status,
  choice: {
    name: "status", multi: false,
    submit: { key: `codex-hook-review:${id}:pending`, label: "处理中…" },
    options: [{ id: "pending", label: "请稍候" }],
  },
});
