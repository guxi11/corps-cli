// plan_create 的批量语法糖: 一个 plan = owner 开给自己的 N 条 duty。这里只做纯校验 / 归一化, 落账在 daemon 路由。

export interface StepInput { key?: unknown; text?: unknown; after?: unknown; oracle?: unknown }
export interface Step { key: string; text: string; after: string[] }
export const MAX_STEPS = 50;
/** 完整消息 id (`<hash8>.<seq>` / 带 room 前缀的 id) —— 前置可以指外部已有的 duty。 */
const MSG_ID = /^[\w:|@#-]+\.\d+$/;

/** after 只许指前面的步骤 (key) 或已有消息的全 id; 指到自己 / 后面的步骤 = 报错, 所以依赖天然无环。 */
export const planStepsOf = (raw: readonly StepInput[]): { ok: true; steps: Step[] } | { ok: false; reason: string } => {
  if (!raw.length) return { ok: false, reason: "steps 不能为空: 每步 {key, text, after?: [前面步骤的 key], to?}" };
  if (raw.length > MAX_STEPS) return { ok: false, reason: "一次最多 " + MAX_STEPS + " 步, 现在 " + raw.length };
  const steps: Step[] = [];
  const seen = new Set<string>();
  const later = new Set(raw.map((x) => String(x.key ?? "").trim()));
  for (const [i, x] of raw.entries()) {
    const key = String(x.key ?? "").trim();
    const text = String(x.text ?? "").trim();
    const at = "第 " + (i + 1) + " 步" + (key ? " (" + key + ")" : "");
    if (!key || key.length > 60) return { ok: false, reason: at + ": key 必填 (≤60 字), 给 after 引用用" };
    if (seen.has(key)) return { ok: false, reason: at + ": key 重复" };
    if (!text) return { ok: false, reason: at + ": text 必填" };
    const afterRaw = x.after === undefined ? [] : Array.isArray(x.after) ? x.after.map((a) => String(a).trim()) : null;
    if (!afterRaw) return { ok: false, reason: at + ": after 必须是数组 (前面步骤的 key / 已有 duty 的消息 id)" };
    const bad = afterRaw.find((a) => !seen.has(a) && !(MSG_ID.test(a) && !later.has(a)));
    if (bad !== undefined) {
      return { ok: false, reason: at + ": after 里的 " + JSON.stringify(bad) + (later.has(bad) ? " 是自己或后面的步骤 —— after 只许指前面的步骤" : " 认不出 —— 写前面步骤的 key 或已有 duty 的完整消息 id") };
    }
    const oracle = typeof x.oracle === "string" && x.oracle.trim() ? "\n验收: " + x.oracle.trim() : "";
    steps.push({ key, text: text + oracle, after: [...new Set(afterRaw)] });
    seen.add(key);
  }
  return { ok: true, steps };
};
