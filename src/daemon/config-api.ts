// config_get / config_set: the whole ConfigSchema, progressively disclosed. Everything a
// model reads here — types, defaults, prose, who may change it, when it bites — comes
// from the schema itself (shared/config-meta.ts); this module only renders and plans.
// The card for a `card`-gated write and the actual file write are the caller's (index.ts).
import type { Config } from "../shared/config.js";
import { ConfigSchema, ChatPolicy, TIERS, tiersForBackend, configIssues, parseConfigText, readSecrets, approvalModeMigrationOf, type TierName } from "../shared/config.js";
import type { CliBackendName } from "../shared/cli-backends.js";
import { previewPatch, readJsoncText } from "../shared/config-writer.js";
import {
  childKeys, isBranch, parsePath, resolve, toJsonPath, typeOf, writeGate,
  type Apply, type Gate, type Resolved,
} from "../shared/config-meta.js";
import { z } from "zod";
import { chatBaseOf, isBaseRef } from "./chat-name.js";
import { parseNs } from "../shared/account-ns.js";
import { parseForeignThreadId } from "../shared/topic-room.js";
import { isBoundRoom, roomHash } from "../shared/room.js";
import { truncateTo } from "../shared/std.js";

type Err = { ok: false; reason: string };
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const getIn = (obj: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((acc, k) => (acc && typeof acc === "object" ? (acc as Obj)[k] : undefined), obj);

/** 把 `next` 在 `path` 处的值装进 `obj` (原地): 路上缺的祖先 (记录里的新键、没写过的节) 从最浅的那一层
 *  整段取 `next` 的 —— 连同 schema 默认一起补全; 取到 undefined (unset 掉的记录项) 就删键, 不留一个值为
 *  undefined 的键给 `Object.entries` 读。 */
const putFrom = (obj: Obj, path: readonly string[], next: unknown): void => {
  const depth = path.findIndex((_, i) => i < path.length - 1 && !(isObj(getIn(obj, path.slice(0, i + 1))) || Array.isArray(getIn(obj, path.slice(0, i + 1)))));
  const at = depth < 0 ? path : path.slice(0, depth + 1);
  const parent = getIn(obj, at.slice(0, -1)) as Obj;
  const key = at[at.length - 1]!;
  const value = getIn(next, at);
  if (value === undefined) delete parent[key];
  else parent[key] = value;
};

// 默认值从 schema 解析一份空配置得来, 而不是读字段自己的 default: `models.backends.claude.tiers.light.model`
// 的字段默认是 "", 真默认 "haiku" 写在上一层的 `.default({...})` 里。
let defaults: Obj | undefined;
const defaultsOf = (): Obj => (defaults ??= ConfigSchema.parse({ bot: { botId: "-", secret: "-" } }) as Obj);

/** `path` 处的默认值。记录里的项 (如 `chatPolicy.<chat>.stewardBudget`) 不在空配置里: 取记录值类型对 `{}` 的解析 ——
 *  没写过的聊天读到的正是它 (chatPolicyOf 就这么读)。 */
const defaultAt = (path: readonly string[]): unknown => {
  const hit = getIn(defaultsOf(), path);
  if (hit !== undefined) return hit;
  const i = path.findIndex((_, j) => resolve(ConfigSchema, path.slice(0, j))?.core instanceof z.ZodRecord);
  if (i < 0) return undefined;
  const rec = resolve(ConfigSchema, path.slice(0, i))!.core as z.ZodRecord;
  const v = rec._def.valueType.safeParse({});
  return v.success ? getIn(v.data, path.slice(i + 1)) : undefined;
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const show = (v: unknown): string => (v === undefined ? "—" : JSON.stringify(v));

// ── 可见性 ──────────────────────────────────────────────────────────────
// hidden 两个来源: schema 标的 (bot / 口令), 以及 secrets.json 里实际出现的任何叶子 ——
// 那里的值叠在 config.jsonc 之上, 读出来是泄密, 写进 config.jsonc 也会被它盖掉。
const fromSecrets = (path: readonly string[], secrets: Obj): boolean =>
  path.some((_, i) => { const v = getIn(secrets, path.slice(0, i + 1)); return v !== undefined && !isObj(v); });

const visible = (r: Resolved, secrets: Obj): boolean => r.gate !== "hidden" && !fromSecrets(r.path, secrets);

const APPLY_WORD: Record<Apply, string> = { hot: "热生效", reload: "需 reload" };
const GATE_WORD: Record<Gate, string> = { free: "成员可直接改", card: "改动要人在卡片上确认", hidden: "不可读写" };
const flags = (r: Resolved): string => `${writeGate(r) === "card" ? "✋" : ""}${r.apply === "reload" ? "↻" : ""}`;

const LEGEND = "✋ = 改动要人在卡片上点确认 · ↻ = 改完要 reload (`./cli/corps.sh reload`) 才生效 · * = 当前值不同于默认";

// ── config_get ──────────────────────────────────────────────────────────
// 节 / 记录只报项数: 它们的子项各有各的值、默认与标记, 往下一层看。节上的 ✋ 只在整节都要
// 确认时才挂 (节自己的 gate), 混着的节 (wrc) 由子项各自标。
const row = (cfg: Config, r: Resolved): string => {
  const key = r.path[r.path.length - 1]!;
  const cur = getIn(cfg, r.path);
  const def = defaultAt(r.path);
  const many = isBranch(r.core) || r.core instanceof z.ZodRecord;
  // 记录里没写的项 (cur 为空) 读到的就是默认, 不算改过。
  const star = !many && cur !== undefined && !same(cur, def) ? "*" : " ";
  const size = isBranch(r.core) ? childKeys(r.core).length : isObj(cur) ? Object.keys(cur).length : 0;
  const val = many ? `${size} 项`
    : cur === undefined && def !== undefined ? `= — (没写, 按默认 ${truncateTo(show(def), 40)})`
    : `= ${truncateTo(show(cur), 80)}${star === "*" ? ` (默认 ${truncateTo(show(def), 40)})` : ""}`;
  const mark = isBranch(r.core) ? (r.gate === "card" ? "✋" : "") : flags(r);
  return `${star} ${[`${key}  ${typeOf(r.core)} ${val}`, mark, r.desc].filter(Boolean).join("  ")}`;
};

const leaf = (cfg: Config, r: Resolved): string => [
  r.path.join("."),
  `  说明: ${r.desc || "—"}`,
  `  类型: ${typeOf(r.core)}${r.optional ? " (可不设)" : ""}`,
  `  当前: ${show(getIn(cfg, r.path))}`,
  `  默认: ${show(defaultAt(r.path))}`,
  `  生效: ${r.apply === "hot" ? "热生效, 改完即用" : "需 reload 才生效 (守护进程启动时读一次)"}`,
  `  权限: ${GATE_WORD[writeGate(r)]}`,
].join("\n");

// 记录 / 数组: 子项是数据而不是 schema 字段, 按数据列。
const entries = (cfg: Config, r: Resolved): string[] => {
  const v = getIn(cfg, r.path);
  const pairs: [string, unknown][] = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : isObj(v) ? Object.entries(v) : [];
  return pairs.length ? pairs.map(([k, x]) => `  ${k} = ${truncateTo(show(x), 120)}`) : ["  (空)"];
};

const missing = (path: string[], secrets: Obj): string => {
  const at = [...path.keys()].reverse().map((i) => path.slice(0, i)).find((p) => resolve(ConfigSchema, p));
  const base = resolve(ConfigSchema, at ?? [])!;
  const kids = childKeys(base.core).filter((k) => visible(resolve(ConfigSchema, [...base.path, k])!, secrets));
  return `没有 \`${path.join(".")}\`${kids.length ? `; \`${base.path.join(".") || "<root>"}\` 下有: ${kids.join(", ")}` : ""}`;
};

/** `path` 这一层的文本: 节点自己一行说明, 再逐项列子项 (或叶子详情)。`evidence` 挂额外依据 (用量等)。 */
export const configGet = (
  cfg: Config,
  sourcePath: string,
  path: string | undefined,
  evidence: (path: string[]) => string[] = () => [],
): { ok: true; text: string } | Err => {
  const p = parsePath(path);
  const secrets = readSecrets();
  const r = resolve(ConfigSchema, p);
  if (!r) return { ok: false, reason: missing(p, secrets) };
  if (!visible(r, secrets)) return { ok: false, reason: `\`${p.join(".")}\` 不可读` };
  const extra = evidence(p);
  // 老 danger 布尔 (2026-10-28 收敛进 mode) 的迁移说明: 查根 / approval / approval.mode
  // 时挂一行 —— 硬约束是「config_get 里要能看见迁移成了什么」; 老 key 从盘上清掉后自灭。
  const mig = approvalModeMigrationOf(sourcePath);
  const migLines = mig.note && (p.length === 0
    || (p.length === 1 && p[0] === "approval")
    || (p.length === 2 && p[0] === "approval" && p[1] === "mode"))
    ? [`迁移: ${mig.note.replace(/^config: /, "")}`]
    : [];
  const tail = [...(migLines.length ? ["", ...migLines] : []), ...(extra.length ? ["", "依据:", ...extra.map((l) => `  ${l}`)] : []), "", LEGEND];
  if (!isBranch(r.core)) {
    const body = r.core instanceof z.ZodRecord || r.core instanceof z.ZodArray
      ? [`${p.join(".")}  ${typeOf(r.core)}  ${flags(r)}  ${r.desc}`, ...entries(cfg, r), "", leaf(cfg, r).split("\n").slice(4).join("\n")]
      : [leaf(cfg, r)];
    return { ok: true, text: [...body, ...tail].join("\n") };
  }
  const head = p.length
    ? `${p.join(".")} · ${r.desc}${r.gate === "card" ? "  ✋" : ""}`
    : `corps 配置 (${sourcePath}) —— config({path}) 逐层展开; config({path, value, dryRun:true}) 先看 diff 再改`;
  const kids = childKeys(r.core)
    .map((k) => resolve(ConfigSchema, [...p, k])!)
    .filter((c) => visible(c, secrets))
    .map((c) => row(cfg, c));
  return { ok: true, text: [head, ...kids, ...tail].join("\n") };
};

// ── config_set ──────────────────────────────────────────────────────────
export type Op = "set" | "add" | "remove" | "unset";
export interface SetReq { path?: string; value?: unknown; op?: string; dryRun?: boolean }

export interface Plan {
  ok: true;
  path: string[];
  jsonPath: (string | number)[];
  value: unknown;
  gate: Gate;
  apply: Apply;
  before: unknown;
  after: unknown;
  changed: boolean;
  diff: string;
  /** 改完之后的整份配置 (叠了 secrets) —— 比对「改了会不会动到宪章」时换进去渲染一遍。 */
  next: Config;
}

// 字符串之外的类型收到字符串时先试 JSON.parse —— MCP 那头模型常把 `true` / `5` / `["a"]` 写成字符串。
const coerce = (core: z.ZodTypeAny, v: unknown): unknown => {
  if (typeof v !== "string" || core instanceof z.ZodString || core instanceof z.ZodEnum) return v;
  try { return JSON.parse(v); } catch { return v; }
};

// 行级 diff: 掐掉公共首尾, 中间段前后各留一行上下文。jsonc-parser 的改动总是一段连续区域。
const lineDiff = (a: string, b: string): string => {
  const x = a.split("\n"), y = b.split("\n");
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const ctx = (l: string | undefined): string[] => (l === undefined ? [] : [`  ${l}`]);
  return [
    ...ctx(x[s - 1]),
    ...x.slice(s, x.length - e).map((l) => `- ${l}`),
    ...y.slice(s, y.length - e).map((l) => `+ ${l}`),
    ...ctx(x[x.length - e]),
  ].join("\n");
};

const parseOp = (op: string | undefined): Op | undefined =>
  op === undefined || op === "" ? "set" : (["set", "add", "remove", "unset"] as const).find((o) => o === op);

/** 算一次写入的全部后果而不落盘: 校验 (整份配置过 zod)、改前改后、jsonc diff、gate / apply。 */
export const planSet = (cfg: Config, sourcePath: string, req: SetReq): Plan | Err => {
  const p = parsePath(req.path);
  if (!p.length) return { ok: false, reason: "path 必填, 例如 'models.backends.claude.tiers.light.model'; 不知道有哪些就先 config() 读" };
  const secrets = readSecrets();
  const r = resolve(ConfigSchema, p);
  if (!r) return { ok: false, reason: missing(p, secrets) };
  const gate = writeGate(r);
  if (gate === "hidden" || getIn(secrets, p) !== undefined || fromSecrets(p, secrets)) return { ok: false, reason: `\`${p.join(".")}\` 不可写` };
  const op = parseOp(req.op);
  if (!op) return { ok: false, reason: `op 只能是 set / add / remove / unset, 收到 ${req.op}` };
  if ((op === "set" || op === "add" || op === "remove") && req.value === undefined) return { ok: false, reason: `op=${op} 要带 value` };

  // 改前取盘上那份 (叠 secrets 后解析) 而不是活的 cfg: reload 项写进文件后活值并不跟着变,
  // 拿活值当 before 会把「文件里已经是 X」说成「还是旧值」。
  const text = readJsoncText(sourcePath);
  const onDisk = parseConfigText(text);
  const before = getIn(onDisk.success ? onDisk.data : cfg, p);
  const value = (() => {
    if (op === "unset") return undefined;
    if (op === "set") return coerce(r.core, req.value);
    const el = (r.core as z.ZodArray<z.ZodTypeAny>).element;
    const items = (Array.isArray(req.value) ? req.value : [req.value]).map((x) => coerce(el, x));
    const cur = Array.isArray(before) ? before : [];
    return op === "add"
      ? [...cur, ...items.filter((x) => !cur.some((c) => same(c, x)))]
      : cur.filter((c) => !items.some((x) => same(c, x)));
  })();
  if ((op === "add" || op === "remove") && !(r.core instanceof z.ZodArray)) return { ok: false, reason: `\`${p.join(".")}\` 不是数组, add / remove 用不了` };

  const jsonPath = toJsonPath(ConfigSchema, p);
  const next = previewPatch(text, [{ path: jsonPath, value }]);
  const parsed = parseConfigText(next);
  if (!parsed.success) return { ok: false, reason: `校验没过, 没写:\n${configIssues(parsed.error)}` };
  const after = getIn(parsed.data, p);
  return {
    ok: true, path: p, jsonPath, value, gate, apply: r.apply, before, after,
    changed: next !== text,
    diff: lineDiff(text, next),
    next: parsed.data,
  };
};

/** 计划的文本形态: dryRun 的回包、确认卡的正文、写完的回执共用。 */
export const renderPlan = (pl: Plan): string => [
  `${pl.path.join(".")}: ${truncateTo(show(pl.before), 300)} → ${truncateTo(show(pl.after), 300)}`,
  `${GATE_WORD[pl.gate]} · ${APPLY_WORD[pl.apply]}`,
  ...(pl.changed ? ["", pl.diff] : ["(文件不变)"]),
].join("\n");

/** 落盘之后把新值装进活的 cfg —— 只对 hot 项: reload 项半途换值, 会让启动时抓住旧值的模块与现读的模块各执一词。 */
export const applyHot = (cfg: Config, pl: Plan): void => {
  if (pl.apply === "hot") putFrom(cfg as unknown as Obj, pl.path, pl.next);
};

/** 只装了这一处改动的顶层节 (深拷贝, 不碰活的 cfg) —— 同节里别人手改了、还没生效的 reload 项不跟着进来。 */
export const patchedTop = (cfg: Config, pl: Plan): unknown => {
  const key = pl.path[0]!;
  const box: Obj = { [key]: structuredClone((cfg as unknown as Obj)[key]) };
  putFrom(box, pl.path, pl.next);
  return box[key];
};

// ── config_get 的依据: 各档的实际用量 ───────────────────────────────────
// 口径是「按模型」: transcript 里只记了模型, 没记它是哪一档生的 —— 领主用的 sonnet 也会算进
// standard。各档在用的 wizard 数取名册里的 tier (出生时记的, set_model 换模型后按档位表反查更新)。
export interface UsageTotals { tokens: number; cost: number }
export interface TierUsage { today: Map<string, UsageTotals>; week: Map<string, UsageTotals> }

// 口语模型名的每个词都出现在 id 里就算: 'sonnet 5' ⊂ claude-sonnet-5-5。
const matches = (want: string, id: string): boolean => {
  const words = want.toLowerCase().split(/[\s._-]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => id.toLowerCase().includes(w));
};
const sumFor = (want: string, m: Map<string, UsageTotals>): UsageTotals =>
  [...m].filter(([id]) => matches(want, id)).reduce((a, [, x]) => ({ tokens: a.tokens + x.tokens, cost: a.cost + x.cost }), { tokens: 0, cost: 0 });

export const tierEvidence = (
  cfg: Config,
  path: string[],
  usage: () => TierUsage,
  holders: (tier: TierName) => number,
  fmt: { tokens: (n: number) => string; cost: (usd: number) => string },
): string[] => {
  if (path[0] !== "models") return [];
  const backend = path[1] === "backends" ? path[2] : undefined;
  if (path[1] === "backends" && !backend) return [];
  if (backend && !resolve(ConfigSchema, ["models", "backends", backend])) return [];
  const tiers = tiersForBackend(cfg, backend as CliBackendName | undefined);
  const tierPath = backend ? path.slice(3) : path.slice(1);
  const want = backend
    ? tierPath[0] === "tiers" && tierPath[1] ? [tierPath[1]] : tierPath.length === 0 || tierPath[0] === "tiers" ? [...TIERS] : []
    : tierPath.length === 0 ? [...TIERS] : tierPath[0] === "router" ? [cfg.models.router] : [];
  const rows = want.filter((n): n is TierName => (TIERS as readonly string[]).includes(n));
  if (!rows.length) return [];
  const u = usage();
  const line = (name: TierName): string => {
    const spec = tiers[name];
    const label = `${spec.model || "CLI 默认"}${spec.effort ? `·${spec.effort}` : ""}${name === cfg.models.router ? " · 领主档" : ""}`;
    if (!spec.model) return `${name} (${label}): 用的是 CLI 默认模型, 按模型统计不出来`;
    const w = sumFor(spec.model, u.week), d = sumFor(spec.model, u.today);
    return `${name} (${label}): 本周 ${fmt.tokens(w.tokens)} tok ${fmt.cost(w.cost)} · 今日 ${fmt.tokens(d.tokens)} tok ${fmt.cost(d.cost)} · 名册里记作这一档的 ${holders(name)} 个`;
  };
  return [...rows.map(line), "(用量按模型统计, 同一模型的档外用量也算在内)"];
};

// ── 按聊天的配置键 ──────────────────────────────────────
// chatPolicy 的键一律落成 base principal: 聊天名会改, 拿它当键一改名策略就悄悄失效。写名字照收,
// 换成它此刻指向的 principal; 认不出的拒写 (写错的键静默无效, 比报错难查)。unset 一个盘上原样存在的
// 键不换 —— 留给清理老写法 / 失效的键。
//
// 话题群 (飞书 / Slack): 领主绑定的粒度是容器 (频道表 wrc.channel.steward.<容器键>), chatPolicy 的读侧按精确键读、
// 读不到话题键。所以 `chatPolicy.<话题 room 键 | 话题容器键>.steward` 改写到频道表 —— 写的人 (wizard) 只知道自己
// 所在 room 的 id, 不必知道这条内部分表。容器键是否话题群由调用方告知 (hasThreads: 账本里有它的话题 room)。
// 容器键 = 带命名空间 (含命名账号 feishu@sales:) 的群键, 不含 slot / 话题段; 前缀判断走 account-ns, 不手写。
const isForeignContainer = (key: string): boolean => /^chat:[^#/]+$/.test(parseNs(key)?.rest ?? "");
const channelKeyOfChatKey = (key: string, hasThreads: (container: string) => boolean): string =>
  parseForeignThreadId(key)?.channel ?? (isForeignContainer(key) && hasThreads(key) ? key : "");

/** room 参数 (#hash8 / 房名) → 全 id; 不是这个形状 / 认不出 = undefined; 歧义 / 不是群 = error。 */
export type RoomKeyResolver = (ref: string) => { room: string } | { error: string } | undefined;

/** 注入头给的只有 `#hash8` (全 id 47 字符太贵), 房名也是人 / 模型最顺手的写法: 聊天键认不出时再按 room 解析,
 *  落盘的键永远是规范全 id。**只在调用者看得见的 room 里找** (`visible`: 调用者是该 room 成员; 人 / 终端
 *  调用方恒真) —— hash / 房名 / 撞车候选都按此过滤, 命不中 (不存在 / 不是成员 / 过滤后为空) 一律 undefined,
 *  上层统一回「认不出聊天」, 不泄露别的 room 存在与否, 也不列出全 id。hash 大小写不敏感 (统一小写)。
 *  可见范围内撞车 = 报错并列候选, 绝不猜; 单聊 / 临时 room 没有 chatPolicy。 */
export const makeRoomKeyResolver = (d: {
  ids: () => readonly string[];
  visible: (room: string) => boolean;
  labelOf: (room: string) => string;
}): RoomKeyResolver => (ref) => {
  const raw = (ref ?? "").trim();
  const m = /^#?([0-9a-f]{8})$/.exec(raw.toLowerCase());
  const bound = (room: string) => isBoundRoom(room) ? { room } : { error: `${raw} 是私 / 临 room (没绑传输), 没有 chatPolicy; 绑领主要在企微 / 飞书群里做` };
  const list = (rooms: readonly string[]) => rooms.slice(0, 8).map((id) => `#${roomHash(id)} ${id}`).join(" · ");
  if (m) {
    const hits = d.ids().filter((id) => roomHash(id) === m[1] && d.visible(id));
    if (hits.length === 1) return bound(hits[0]!);
    if (hits.length > 1) return { error: `hash ${m[1]} 歧义 (你所在的 ${hits.length} 个 room 同 hash), 请用完整 room id: ${list(hits)}` };
  }
  const key = raw.replace(/^#/, "").toLowerCase();
  if (!key) return undefined;
  const hits = d.ids().filter((id) => isBoundRoom(id) && d.visible(id) && d.labelOf(id).trim().toLowerCase() === key);
  if (hits.length === 1) return { room: hits[0]! };
  if (hits.length > 1) return { error: `房名「${raw}」有 ${hits.length} 个 room, 写其中一个的 #hash8 或全 id: ${list(hits)}` };
  return undefined;
};

/** chatPolicy 键的规范化: 聊天名 / 全 id / 话题键原样放行 (旧行为), 认不出的再问 room 解析 (#hash8 / 房名)。
 *  undefined = 谁也不认; error = 认到了但有歧义 / 不是群。`id` = 键本身就是 base principal / 话题键 (不是别名、不是简写),
 *  幻觉 id 软提示只看这一类。 */
export const chatKeyOfRef = (cfg: Config, key: string, viaRoom?: RoomKeyResolver): { key: string; id?: true; room?: true } | { error: string } | undefined => {
  if (parseForeignThreadId(key) || isForeignContainer(key)) return { key, id: true };
  const base = chatBaseOf(cfg, key);
  if (base) {
    // 与 chats 别名同形的 8 位 hex 不得悄悄盖过真 hash: 两边都认得 (且不是同一个群) = 歧义, 不猜。
    // 注意 `#` 前缀挡不住别名 (normChatName 会剥掉), 所以只能让写的人换全 id。
    const r = /^#?[0-9a-f]{8}$/i.test(key.trim()) ? viaRoom?.(key) : undefined;
    if (r && "room" in r && r.room !== base) return { error: `\`${key}\` 既是聊天名 (chats 别名, 指向 ${base}) 又是你所在 room ${r.room} 的 hash, 有歧义: 请直接写全 id` };
    return isBaseRef(key) ? { key, id: true } : { key };
  }
  const r = viaRoom?.(key);
  return r ? ("room" in r ? { key: r.room, room: true } : r) : undefined;
};

/** 写 chatPolicy 时「幻觉 id」的软提示: 全 id 形的键 (不是别名 / hash / 房名解析来的) 既不在 room 账本 / chats 表里,
 *  也没有同容器的话题 room —— 照旧放行 (群可能先绑后有消息, 不得拒写), 但让写的人再看一眼有没有打错。
 *  多个未知键合并成一条; unset 不提示 (正在删它)。 */
export const unknownChatKeyWarning = (
  cfg: Config,
  req: SetReq,
  known: (key: string) => boolean,
  viaRoom?: RoomKeyResolver,
): string | undefined => {
  const p = parsePath(req.path);
  if (p[0] !== "chatPolicy" || req.op === "unset") return undefined;
  const raw = p.length === 1
    ? (req.value && typeof req.value === "object" && !Array.isArray(req.value) ? Object.keys(req.value as object) : [])
    : p[1] ? [p[1]] : [];
  const bad = raw.filter((k) => { const r = chatKeyOfRef(cfg, k, viaRoom); return !!r && "id" in r && !known(r.key); });
  return bad.length ? `${bad.map((k) => `\`${k}\``).join("、")}: 该 room 尚不存在, 请确认没打错 (已照写; 群可能先绑后有消息)` : undefined;
};

/** 全 id 形的聊天键「已知」: room 账本 (含归档) 有它 / chats 表指向它 / 已有 chatPolicy / 默认聊天 / 它的容器下已有话题 room。 */
export const chatKeyKnownOf = (cfg: Config, d: { roomExists: (id: string) => boolean; hasThreads: (container: string) => boolean }) =>
  (key: string): boolean =>
    d.roomExists(key) || Object.values(cfg.chats).includes(key) || key in cfg.chatPolicy || cfg.defaultChat === key
    || d.hasThreads(parseForeignThreadId(key)?.channel ?? key);

/** chatPolicy 下合法的子项名 (房名含 `.` 时路径会被拆开, 靠它认出「拆出来的不是子项」)。 */
const POLICY_FIELDS: readonly string[] = Object.keys(ChatPolicy.shape);

export const pinChatKeys = (
  cfg: Config,
  req: SetReq,
  hasThreads: (container: string) => boolean = () => false,
  viaRoom?: RoomKeyResolver,
): SetReq | { ok: false; reason: string } => {
  const p = parsePath(req.path);
  const bad = (k: string) => ({ ok: false as const, reason: `认不出聊天 \`${k}\`: 键写 base principal (\`chat:wr…\` / \`user:…\`)、聊天名 (/chats)、你所在群的房名或注入头里的 #hash8` });
  if (p[0] !== "chatPolicy") return req;
  if (p.length === 1) {
    if (req.value === undefined || typeof req.value !== "object" || Array.isArray(req.value)) return req;
    const pairs = Object.entries(req.value as Record<string, unknown>).map(([k, v]) => [k, chatKeyOfRef(cfg, k, viaRoom), v] as const);
    const miss = pairs.find(([, c]) => !c || "error" in c || !chatBaseOf(cfg, c.key));
    if (miss) { const c = miss[1]; return c && "error" in c ? { ok: false, reason: c.error } : bad(miss[0]); }
    return { ...req, value: Object.fromEntries(pairs.map(([, c, v]) => [chatBaseOf(cfg, (c as { key: string }).key), v])) };
  }
  const ref = chatKeyOfRef(cfg, p[1]!, viaRoom);
  if (ref && "error" in ref) return { ok: false, reason: ref.error };
  // 第 3 段不是 chatPolicy 子项时三种可能, 文案要分清: ① 房名真带 `.` (路径被拆成「前半当房名 + 后半当子项」, 会写出垃圾键) →
  // 整段 (含点) 是个看得见的房名, 指给它的 #hash8; ② 子项名压根不存在 (打错 / 想写别的配置) → 列出有哪些; ③ 子项存在但话题 room
  // 只认 steward → 见下面 thread 那句。全 id 键 (企微 / 飞书群) 不走这里: 它们没有被拆的问题, 旧行为不变。
  if (p.length >= 3 && !POLICY_FIELDS.includes(p[2]!) && (!ref || "room" in ref || parseForeignThreadId(ref.key))) {
    const dotted = p.slice(2).map((_, i) => p.slice(1, p.length - i).join(".")).filter((s) => s.includes("."))
      .map((s) => viaRoom?.(s)).find((r): r is { room: string } => !!r && "room" in r);
    if (dotted) return { ok: false, reason: `房名里带「.」, 路径会被拆开写出垃圾键: 请改写 \`#${roomHash(dotted.room)}\` (或全 id) 代替房名` };
    if (ref) return { ok: false, reason: `chatPolicy.<键> 下没有子项 \`${p[2]}\` (有: ${POLICY_FIELDS.join(" / ")}); 别的配置项不在 chatPolicy 下, 用它自己的路径` };
  }
  // unset 一个盘上原样存在的键不换 (见上): 认不出时仍落到下面的原样判断。
  const key = ref ? ref.key : p[1]!;
  const channel = p.length === 3 && p[2] === "steward" ? channelKeyOfChatKey(key, hasThreads) : "";
  if (channel) return { ...req, path: `wrc.channel.steward.${channel}` };
  if (req.op === "unset" && p.length === 2 && key in cfg.chatPolicy) return req;
  const thread = parseForeignThreadId(key);
  if (thread) return { ok: false, reason: `话题 room 的领主绑在频道表, 只有 \`.steward\` 能写 (落 wrc.channel.steward.${thread.channel}); ${p.length > 2 ? `\`.${p[2]}\` ` : "整条策略 "}这类子项请对容器键 \`${thread.channel}\` 写 (chatPolicy.${thread.channel}.<子项>)` };
  const base = chatBaseOf(cfg, key);
  return base ? { ...req, path: ["chatPolicy", base, ...p.slice(2)].join(".") } : bad(key);
};

