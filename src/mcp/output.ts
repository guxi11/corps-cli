type Row = Record<string, unknown>;

const pick = (row: Row, keys: string[]): Row => Object.fromEntries(keys
  .filter((key) => row[key] !== undefined)
  .map((key) => [key, row[key]]));

const dryRunReason = (row: Row): string => {
  const reason = typeof row.reason === "string" ? row.reason : "";
  const name = typeof row.name === "string" && row.name ? ` ${row.name}` : "";
  if (row.decision === "existing") return reason.startsWith("你点名了")
    ? `按指定目标${name}派发`
    : `复用有相关上下文的成员${name}`;
  if (reason.startsWith("你要了新的")) return "按要求启动新的成员";
  if (reason.startsWith("复杂活:")) return "为复杂任务启动 lead";
  // route.ts 的理由文案可能还是旧词「wizard」, 两种都认
  return /没有哪个已有(?:成员|wizard)/.test(reason)
    ? "没有找到相关的已有成员，采用白板 spawn"
    : "现有成员均不满足复用条件，采用白板 spawn";
};

const wizardBriefs = (value: unknown): unknown => Array.isArray(value)
  ? value.map((item) => item && typeof item === "object" && !Array.isArray(item)
    ? pick(item as Row, ["name", "description", "expertise", "cwd"])
    : item)
  : value;

// 派活回包的 `said`: 模型转述「已交给谁」时唯一该原样抄的一句。起因 (2026-11-25): 在 CodeBuddy
// 的 REPL 里 `await mcp.corps.delegate(...)` 拿到的是**字符串** (实录: d = "{\"ok\":true,\"name\":\"TessDavis\",…}"),
// 模型写 `已经交给 .${d.name}` 就成 .undefined。名字在回包里一直是落定的 (claimSlot 出生前就分配),
// 问题只在读法 —— 所以回包自带一句现成的人话; 名字真缺时也给一句人话, 不再是 undefined / null 拼的句子。
const DISPATCH_TOOLS = new Set(["delegate", "chat_ask", "spawn", "spawn_wizard", "clone_wizard"]);
/** 生成员的工具: 现名 spawn, 别名期还有旧名 spawn_wizard / clone_wizard。 */
const SPAWN_TOOLS: ReadonlySet<string> = new Set(["spawn", "spawn_wizard", "clone_wizard"]);

const namelessSaid = (tool: string): string =>
  SPAWN_TOOLS.has(tool)
    ? "已起了一个新的执行者 (名字稍后出现在名册里)"
    : "已交给一个刚起的执行者 (名字稍后出现在名册里)";

const dispatchSaid = (tool: string, source: Row): string => {
  const raw = [source.name, ...(Array.isArray(source.names) ? source.names : [])];
  const names = [...new Set(raw.filter((x): x is string => typeof x === "string" && x.trim() !== ""))];
  if (!names.length) return namelessSaid(tool);
  const who = names.map((n) => (n.startsWith("human:") ? `人 ${n.slice(6)}` : `.${n}`)).join(", ");
  return SPAWN_TOOLS.has(tool) ? `已起了 ${who}` : `已交给 ${who}`;
};

/** 派活回包补上 `said`; 其余工具原样返回。`source` 是 daemon 的原始回包 (名字没被 pick 掉之前)。 */
const withSaid = (tool: string, picked: Row, source: Row): Row =>
  DISPATCH_TOOLS.has(tool) ? { ...picked, said: dispatchSaid(tool, source) } : picked;

// 回包瘦身: 这些字段对调用方是纯噪声, 每次调用都白烧 token。
//  · `seq`: 消息 id 就是 `<hash8>.<seq>`, 已在 `id` 里;
//  · 空的 `woke` / `names` (没唤醒谁 / 与 `name` 重复): 缺省即「没有」;
//  · `inherited:false` / `dispatched:true`: 默认值 / 有 `event` 就已蕴含。
// 只删这几样; 调用方后续要用的 id / name / said / room / queued 一律保留。
const slimMsg = (row: Row): Row => {
  const { seq, woke, ...rest } = row;
  return {
    ...rest,
    ...(typeof row.id === "string" || seq === undefined ? {} : { seq }),
    ...(Array.isArray(woke) && woke.length === 0 ? {} : woke === undefined ? {} : { woke }),
  };
};
const dropDupNames = (row: Row): Row => {
  const { names, ...rest } = row;
  const redundant = Array.isArray(names) && (names.length === 0 || (names.length === 1 && names[0] === row.name));
  return { ...rest, ...(names === undefined || redundant ? {} : { names }) };
};
const dropSpawnDefaults = (row: Row): Row => {
  const { inherited, dispatched, ...rest } = row;
  return { ...rest, ...(inherited === false || inherited === undefined ? {} : { inherited }), ...(dispatched === true || dispatched === undefined ? {} : { dispatched }) };
};

/** `room` 开新 adhoc 的回包: 只要新 room 的 id (调用方自己给的成员 / 名字不回显; `id` 与 `room` 同值)。 */
export const presentRoomOpened = (row: Row): Row => pick(row, ["ok", "room", "reason"]);

/** `room` 管理已有 room 的回包: 成功 = `{ok:true}` 起步, 只在有「调用方不知道的事」时多一项 ——
 *  没生效的 (已有显式名字被跳过 / 名字、公告本就如此) · 受邀者是直接入座还是转成了待批的 join-req。
 *  不回显 room 全 id、steps 数组、嵌套对象、changed / messageId (调用方已知或无用)。 */
export interface RoomStepRows { name?: Row; invites: { who: string; row: Row }[] }
export const presentRoomManaged = (steps: RoomStepRows, asked: { title?: string; notice?: string }): Row => {
  const n = steps.name;
  const onlyOne = (asked.title !== undefined) !== (asked.notice !== undefined);
  const touched = n === undefined ? {}
    : {
      ...pick(n, ["skipped", "alias", "unchanged"]),
      ...(n.skipped !== undefined && typeof n.reason === "string" ? { reason: n.reason } : {}),
      // /room/name 只在真改了时回 changed:true; 单改一项又没改 = 本就如此 (两项一起改时 changed 混着, 不猜)。
      ...(onlyOne && n.changed !== true && n.skipped === undefined && n.alias === undefined && n.unchanged === undefined ? { unchanged: true } : {}),
    };
  const joined = steps.invites.filter((i) => i.row.joined !== undefined).map((i) => i.who);
  const pending = steps.invites.filter((i) => i.row.joined === undefined)
    .map((i) => ({ who: i.who, ...pick(i.row, ["id", "note"]) }));
  return { ok: true, ...touched, ...(joined.length ? { joined } : {}), ...(pending.length ? { pending } : {}) };
};

export const present = (tool: string, raw: unknown, input?: Row): unknown => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const row = raw as Row;
  if (tool === "delegate") {
    if (row.dryRun === true) return {
      ...pick(row, ["ok", "dryRun", "decision", "name", "tier"]),
      reason: dryRunReason(row),
    };
    const result = pick(row, ["ok", "name", "event", "eventId", "queued", "parked", "after", "decision", "tier", "model", "effort", "planId", "public", "transfer", "warnings", "warning", "modelWarning", "urgentDowngraded", "reUnknown", "gated", "forNote", "advisory"]);
    const fallback = row.diagnostics && typeof row.diagnostics === "object"
      ? (row.diagnostics as Row).deliveryFallback
      : undefined;
    if (typeof fallback === "string" && fallback) result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), fallback];
    return withSaid("delegate", result, row);
  }
  // room 口子: 回包只留调用方接下来要用的 (哪一行、落在哪个 room、有没有降级)。
  // chat_ask 的 `name` / `names` 是 daemon 早已给回来的落定收件人名 (2026-11-25 发现这里一直把它们
  // pick 掉 —— 工具描述说有名字, 回包其实没有, 模型只能自己拼, 于是拼出 .undefined)。
  if (tool === "chat_ask")
    return withSaid("chat_ask", dropDupNames(slimMsg(pick(row, ["ok", "room", "id", "seq", "name", "names", "duplicate", "degraded", "woke", "reason", "forNote", "advisory"]))), row);
  if (tool === "chat_say" || tool === "chat_reply" || tool === "room_watch")
    return slimMsg(pick(row, ["ok", "room", "rooms", "id", "seq", "status", "re", "duplicate", "degraded", "woke", "reason", "note", "cascaded", "cascadeFailed", "queued", "idem"]));
  if (tool === "room") return presentRoomOpened(row);
  if (tool === "room_open" || tool === "room_invite" || tool === "room_join" || tool === "room_approve" || tool === "room_leave" || tool === "room_duty_cancel" || tool === "room_activate" || tool === "notify" || tool === "send_file")
    return pick(row, ["ok", "room", "id", "msg", "to", "who", "members", "holder", "canceled", "woken", "sent", "held", "bytes", "visible", "reason"]);
  if (SPAWN_TOOLS.has(tool)) return withSaid(tool, dropSpawnDefaults(pick(row, ["ok", "name", "cwd", "inherited", "model", "effort", "tier", "modelWarning", "dispatched", "queued", "event", "eventId", "planId", "warnings", "warning", "forNote", "advisory"])), row);
  if (tool === "wizard_identity") {
    const result: Row = { ...pick(row, ["ok", "name", "renamed", "class", "note"]) };
    if (input?.description !== undefined && String(input.description).trim()) result.description = row.description;
    if (input?.expertise !== undefined && String(input.expertise).trim())
      result.expertise = String(input.expertise).trim() === "-" ? "" : row.expertise;
    return result;
  }
  if (tool === "wizard_whoami") return {
    ...pick(row, ["ok", "name", "cwd", "pendingCwd", "model", "cli", "effort", "contextTokens", "handoffSuggested", "peers"]),
    ...(row.clones === undefined ? {} : { clones: wizardBriefs(row.clones) }),
  };
  if (tool === "route_candidates") return typeof row.text === "string"
    ? { text: row.text.replace("; diagnostics 保留全量。", "。") }
    : {};
  // plan_create (steps): 回的是 key → 消息 id 的对照。
  if (tool === "plan_create") return pick(row, ["ok", "room", "for", "steps", "forNote"]);
  if (tool === "schedule_task") return {
    ...pick(row, ["ok", "id", "when", "next", "runIn", "quiet", "file", "error"]),
    ...((row.address ?? row.target) === undefined ? {} : { target: row.address ?? row.target }),
  };
  if (tool === "cancel_task") {
    const removed = row.removed && typeof row.removed === "object"
      ? pick(row.removed as Row, ["id", "when", "next", "lastFired", "note", "runIn", "quiet", "target", "owner", "file", "gate", "lastError", "pending", "loadError"])
      : row.removed;
    return { ...pick(row, ["ok", "id", "file", "error"]), ...(removed === undefined ? {} : { removed }) };
  }
  if (tool === "list_tasks") {
    const tasks = Array.isArray(row.tasks) ? row.tasks.map((item) => {
      if (!item || typeof item !== "object") return item;
      const task = { ...(item as Row) };
      delete task.self;
      delete task.target;
      return task;
    }) : row.tasks;
    return { ...pick(row, ["ok", "dir"]), ...(tasks === undefined ? {} : { tasks }) };
  }
  return raw;
};

export const recovery = (raw: Row): Row => {
  const internal = new Set(["ok", "reason", "error", "diagnostics", "hint", "receipt", "receipts", "target", "sessionId", "tmuxPane", "via", "body"]);
  const result = Object.fromEntries(Object.entries(raw).filter(([key]) => !internal.has(key)));
  if (Array.isArray(raw.candidates)) {
    result.candidates = raw.candidates.slice(0, 5);
    result.candidateTotal = raw.candidates.length;
    result.candidatesTruncated = raw.candidates.length > 5;
  }
  return result;
};
