import { existsSync, readFileSync, renameSync } from "node:fs";
import { expandHome } from "../shared/paths.js";
import type { HttpServer } from "./http.js";
import { json } from "./http.js";

/** plan → duty 统一的一次性迁移: 旧 plans.jsonl 里还没结束的 plan 各给 owner 一条 trigger (列未完成步骤, 让它用
 *  `plan_create({steps})` 重开或放弃), 然后把账本改名 `.retired` (不删)。已结束的不迁。改名即「做过了」, 幂等。 */
interface LegacyTask { id?: string; title?: string; status?: string; dependsOn?: string[]; executor?: string }
export interface LegacyPlan { id: string; owner: string; title: string; state: string; tasks: LegacyTask[] }

/** 日志按 id 折叠成每个 plan 的最新一版; 读不懂的行 (坏行 / 未知 op) 跳过, 不拦迁移。 */
export const foldLegacyPlans = (journal: string): LegacyPlan[] => [...journal.split("\n").reduce((acc, line) => {
  try {
    const plan = (JSON.parse(line) as { plan?: Partial<LegacyPlan> }).plan;
    if (plan && typeof plan.id === "string" && typeof plan.owner === "string") acc.set(plan.id, { id: plan.id, owner: plan.owner, title: String(plan.title ?? ""), state: String(plan.state ?? ""), tasks: Array.isArray(plan.tasks) ? plan.tasks : [] });
  } catch { /* 空行 / 坏行 */ }
  return acc;
}, new Map<string, LegacyPlan>()).values()];

export const unfinishedLegacyPlans = (journal: string): LegacyPlan[] =>
  foldLegacyPlans(journal).filter((p) => p.state === "active" || p.state === "paused");

const STATUS_WORD: Record<string, string> = { pending: "待做", in_progress: "进行中", completed: "已完成", canceled: "已取消" };

/** 一条 trigger 的正文: 哪个 plan、还剩哪些步 (含前置与执行者), 以及怎么处理。 */
export const retireNotice = (p: LegacyPlan): string => {
  const left = p.tasks.filter((t) => t.status !== "completed" && t.status !== "canceled");
  const line = (t: LegacyTask): string => `- [${STATUS_WORD[t.status ?? ""] ?? t.status}] ${t.id}: ${t.title}${t.dependsOn?.length ? ` (前置 ${t.dependsOn.join(", ")})` : ""}${t.executor ? ` (执行者 ${t.executor})` : ""}`;
  return [
    `plan 记录已退役 (步骤 = 账本上的 duty)。你名下这个 plan 还没结束 (${p.state}): 「${p.title}」(${p.id}), 剩 ${left.length}/${p.tasks.length} 步:`,
    ...left.map(line),
    "要继续的: 用 `plan_create({steps:[{key,text,after?,to?}]})` 把这些步重开成 duty (已完成的步不用重开); 不做了就放弃, 不用回复。旧记录已不再读写。",
  ].join("\n");
};

export const RETIRED_SUFFIX = ".retired";

/** 一次性迁移的 IO 端: fire 把 trigger 放进 owner 的 room; 文件不在 = 做过了 / 本机没用过 plan。 */
export const retirePlanJournal = (file: string, fire: (owner: string, text: string, ext: string) => void, log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }): void => {
  const abs = expandHome(file);
  if (!existsSync(abs)) return;
  try {
    const todo = unfinishedLegacyPlans(readFileSync(abs, "utf8"));
    todo.forEach((p) => fire(p.owner, retireNotice(p), `plan-retire:${p.id}`));
    renameSync(abs, abs + RETIRED_SUFFIX);
    log.info({ file: abs, notified: todo.length }, "plan 账本已退役: 未结束的 plan 已通知 owner, 文件改名 .retired");
  } catch (e) {
    log.warn({ file: abs, err: e instanceof Error ? e.message : String(e) }, "plan 账本退役失败, 下次启动再试");
  }
};

/** plan 记录已退役 (plan → duty 统一): 步骤就是账本上的 duty。
 *  这四条路由留作桩, 只为已在跑的 pane —— 它们的 MCP schema 出生时缓存, 仍会调 plan_get / plan_list / plan_update / 旧写法 plan_create。 */
export const PLAN_RETIRED_REASON =
  "plan 记录已退役: 步骤 = 账本上的 duty。立计划用 plan_create({steps:[{key,text,after?,to?}]}); 改某步用 chat_ask({amend:<id>}); 看进度用 pending_items; 不做了用 chat_reply({re, status:\"canceled\"})。";

export const registerPlanRetiredRoutes = (http: HttpServer): void => {
  for (const route of ["create", "get", "list", "update"])
    http.register(`POST /plans/${route}`, (_req, res) => json(res, 410, { ok: false, reason: PLAN_RETIRED_REASON }));
};
