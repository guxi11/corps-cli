// MCP server `corps` (旧名 `wezard`, 旧 pane 仍用它们直到 respawn; daemon 不按 server 名区分): the tool surface, as a factory.
//
// `createCorpsServer()` builds one McpServer with every tool registered; each tool
// just POSTs to the resident daemon over its unix socket — nothing here holds WeCom state.
// Two hosts mount the same surface:
//   - stdio — mcp/server.ts, the full per-pane child (`daemon.mcpTransport:"stdio"`; dist path
//     is load-bearing);
//   - daemon/mcp-http.ts — the daemon's own stateless StreamableHTTP endpoint on the socket,
//     which mcp/relay.ts (the default, node-builtins-only per-pane child) forwards to.
// The caller's identity arrives differently on each (env for stdio, a request header for
// the daemon endpoint), so it lives in `mcpIdentity` and `selfRef()` reads it there.
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BRAND_EMOJI, header } from "../shared/brand-ids.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";
import { EFFORTS } from "../shared/effort.js";
import { TIERS } from "../shared/config.js";
import { present, presentRoomManaged, recovery, type RoomStepRows } from "./output.js";
import { askText, delegateRoute, listArg, spawnText, withNote } from "./args.js";
import { MCP_SERVER } from "../shared/brand-ids.js";

// daemon 内回打自己与 pane 里的 stdio 走同一条路径: resolveSelf 复用, 不改。
// 地址是 unix socket (env CORPS_DAEMON_SOCK, daemon 启动时自己设), 每次调用现读。

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

const fail = (msg: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: msg }],
});

// 回包形状的常驻提醒。MCP 的 text 结果在 CodeBuddy 的 REPL/PTC 里是一段**字符串**,
// 而模型常把它当对象读 (d.name / d.id) —— 读到的是 undefined, 于是写出
// 「已经交给 .undefined」「after:["undefined"]」。失败回包 (isError) 反而是 {error},
// 更让人以为成功也是一个对象; 所以每个会被转述名字的派活工具都要写明这一句。
const RESULT_IS_JSON_TEXT =
  "回包是一段 JSON **文本** (不是对象): 在 REPL / PTC 里先 JSON.parse 再读字段; 直接对回包读 .name / .id 得到的是 undefined。";

// 派活回包自带一句可直接复述的人话 (`said`, 见 mcp/output.ts): 模型取字段失败时也别自己拼名字 ——
// 原样抄这句话, 群里就不会出现「已经交给 .undefined」。
const DISPATCH_SAID_DOC =
  "回包的 `said` 是可直接复述的一句人话 (如「已交给 .TessDavis」; 名字还没落定时是「已交给一个刚起的执行者 (名字稍后出现在名册里)」) —— 对人转述派活结果就**原样复制 `said`**, 别自己拼 `.` + 名字。可能带 `advisory` (对方手上未交代数 / worktree 改动相交), 只供估算; 对方缓存已冷且 ctx 大时默认 409 `cold-wake` 不派, 照回包理由做。";

type Shape = Record<string, z.ZodTypeAny>;

const currentAddressSchema = <T extends Shape>(shape: T) => z.object(shape).strict();

// Accept user-friendly prefixes from the LLM: vid:<id> → user:<id>, chatid:<id> → chat:<id>.

// Pass anything else (already user:/chat:/group:, or empty) through unchanged.
const normalizeTarget = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  if (raw.startsWith("vid:")) return `user:${raw.slice(4)}`;
  if (raw.startsWith("chatid:")) return `chat:${raw.slice(7)}`;
  return raw;
};

// ── wizard ↔ wizard (一个聊天里的同伴) ────────────────────────────────────
// 每个 wizard 有一个全局唯一的名字, 人在群里写 `.fix`、wizard 之间传 `fix` 就叫到它,
// 与它住在哪个群无关; 各自可以跑不同的 CLI / 模型 / 项目。它们互为同伴 (peer): 看得见彼此, 也驱动得动
// 彼此 —— 下面这组工具就是那条通路。本进程只看得见**自己**, 所以任何关于同伴的
// 问题都要问守护进程, 它才是持有全部 attachment 的那个。
//
// 身份: 谁在问。两条来路 ——
//  - stdio (mcp/server.ts): 只能读 env。sessionId 在 MCP 进程起来时就冻住了 (/clear 后过期),
//    TMUX_PANE 在这个 pane 活着期间稳定, 所以两者总有一个能定位。
//  - http (daemon/mcp-http.ts): 一个 daemon 进程同时服务多个客户端, env 是进程级的、读它必然串;
//    所以每个请求在 mcpIdentity.run({sessionId, tmuxPane}) 里跑, 这里优先取它。
export const mcpIdentity = new AsyncLocalStorage<{ sessionId?: string; tmuxPane?: string }>();

const selfRef = (): { sessionId?: string; tmuxPane?: string } => {
  const bound = mcpIdentity.getStore();
  if (bound) return bound;
  const sessionId =
    process.env.CODEX_THREAD_ID ??
    process.env.PI_SESSION_ID ??
    process.env.CODEBUDDY_SESSION_ID ??
    process.env.CLAUDE_CODE_SESSION_ID ??
    process.env.CLAUDE_SESSION_ID;
  const tmuxPane = process.env.TMUX_PANE?.trim();
  return { ...(sessionId ? { sessionId } : {}), ...(tmuxPane ? { tmuxPane } : {}) };
};

interface DaemonReply {
  j: Record<string, unknown>;
  status: number;
}

const asReply = (r: { json: unknown; status: number }): DaemonReply => ({
  j: (r.json && typeof r.json === "object" ? r.json : {}) as Record<string, unknown>,
  status: r.status,
});

// 回环调用的空闲超时 (daemon 多久不回半个字节算超时), 按路由分级。以前一律吃 Node 全局 agent 的 5s
// 默认 (文案还写成 `timeout after undefinedms`): 名册 / 派活要同步读几百份 transcript, 本机就在
// 3.4~5.8s, 超了线路由照跑 (账已落) 而调用方收到错误。慢路由给 60s, 其余 30s; 这只是兜底的上限。
const SLOW_PATHS: ReadonlySet<string> = new Set([
  "/dispatch", "/wizard/roster", "/wizard/route", "/wizard/clone", "/wizard/stop", "/wizard/model", "/wizard/whoami",
  "/wizard/handoff-self", "/handoff", "/mirror/workspace", "/config/set", "/room/file", "/sessions/switch",
]);
const SLOW_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
export const timeoutForPath = (path: string): number => (SLOW_PATHS.has(path) ? SLOW_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);

/** 身份头: 路由侧见到它就忽略体里自报的 target / sessionId / tmuxPane (shared/self-identity.ts), 身份只来自这条 MCP 通路自己认出的 pane / 会话。 */
const identHeaders = (id: { sessionId?: string; tmuxPane?: string }): Record<string, string> =>
  ({ ...(id.tmuxPane ? { [header("pane")]: id.tmuxPane } : {}), ...(id.sessionId ? { [header("session")]: id.sessionId } : {}) });

const daemonPost = async (path: string, body: Record<string, unknown>): Promise<DaemonReply> => {
  const self = selfRef();
  return asReply(await daemonRequest("POST", path, {
    // 口令每次现读: daemon 可能在本进程起来之后才生成它。
    headers: { [DAEMON_TOKEN_HEADER]: readDaemonToken(), ...identHeaders(self) },
    body: { ...body, ...self },
    timeoutMs: timeoutForPath(path),
  }));
};

const daemonGet = async (path: string): Promise<DaemonReply> => asReply(await daemonRequest("GET", path, { timeoutMs: timeoutForPath(path) }));

// Routes answer with either `reason` or `error`; `pick` narrows a payload that
// is nested rather than spread at the top level.
const unwrap = (name: string, { j, status }: DaemonReply, pick?: (j: Record<string, unknown>) => unknown, input?: Record<string, unknown>) =>
  j.ok ? ok(present(name, pick ? pick(j) : j, input)) : fail(`${name} failed: ${(j.reason ?? j.error ?? `http ${status}`) as string}${Object.keys(recovery(j)).length ? `\n${JSON.stringify(recovery(j))}` : ""}`);

/** `unwrap` 的带 note 版: 入参被宽容整形过 (别名 / JSON 字符串数组) 时, 回包多一句 `note` 告诉模型下次怎么写。失败路径不变。 */
const unwrapNoted = (name: string, r: DaemonReply, notes: readonly (string | undefined)[]) => {
  const note = notes.filter((n): n is string => !!n).join(" ");
  return r.j.ok && note ? ok(withNote(present(name, r.j), note)) : unwrap(name, r);
};
/** 并进来的旧动作: 回包按旧工具的形状整理 (`presenter`), 报错仍署现在的工具名。 */
const unwrapVia = (tool: string, presenter: string, r: DaemonReply, input?: Record<string, unknown>) =>
  r.j.ok ? ok(present(presenter, r.j, input)) : unwrap(tool, r);
const UNPACKED_NOTE = (param: string): string => `\`${param}\` 收到的是 JSON 字符串形式的数组, 已按数组收下; 下次直接传数组。`;

// 读侧工具 (名册 / 对话 / 聊天记录) 的回执是守护进程排好的**文本**, 原样交出去:
// 这些东西是给模型读的, 包一层 json 只是让它为字段名和转义的换行多付 token。
const unwrapText = (name: string, r: DaemonReply) =>
  r.j.ok && typeof r.j.text === "string" ? { content: [{ type: "text" as const, text: r.j.text }] } : unwrap(name, r);

const unwrapCandidates = (r: DaemonReply) =>
  r.j.ok && typeof r.j.text === "string"
    ? { content: [{ type: "text" as const, text: r.j.text.replace("; diagnostics 保留全量。", "。") }] }
    : unwrap("route_candidates", r);

// 地址语法只有一套, 每个吃地址的工具都把它原样重述一遍: 模型单看一个 schema
// 时没有别的地方能学到它, 而猜出来的地址会安静地指向另一个 wizard 的终端。
const ADDRESS_DOC =
  "成员的名字 —— 全机唯一, 它就是地址: 写裸名 `'fix'` 即可 (人面前的气泡头显示 `" + BRAND_EMOJI + " fix`, 所有成员同一个 emoji, 不随档位变; 成员之间与 rolepage 都显示裸名; 带 `'.fix'` 前缀也认, 旧的带 emoji 前缀写法同样认), 不分它住在哪个群。`''` = 你这个聊天的默认成员。永远别自己拼 key: wizard_roster / spawn 返回的名字 (或 409 里的 `address`) 原样传回来。";

// 生 wizard 的三个工具共用: 模型名是口语, 落地的是 `/model` 列表里最接近的那一项。
const MODEL_DOC =
  "跑在哪个模型上, 最好写确切的 id ('claude-opus-5.5' / 'deepseek-v4.1-flash')。原样带 `--model` 启动; CLI 不认 (口语名 'opus' / '最新的 opus' 也算) 就不带它重起一次, 再从它 `/model` 列表里挑最接近的一项 —— 多花一次启动, 不丢成员。落地的见返回的 `model`, 走了兜底或对不上时带 `modelWarning` (仍在跑, 对不上则停在默认模型)。省略 = 该 CLI 默认。之后换用 set_model。";

const EFFORT_DOC =
  "推理档位, 启动时就带上 (`--effort`), 之后它每次重启都沿用。判断密集的活给 high 以上, 跑腿的给 low。省略 = 该 CLI 默认 (克隆则跟被克隆者同档)。之后换用 set_model 的 `effort`。";

// ── room: 唯一的沟通对象 ────────────────────────────────────────────────────
// 一个 room 一份账本 (shared/room.ts), 人和 wizard 走同一个 append 口子。这些工具只负责
// 把参数变成一次 HTTP 调用 —— 发言权、status 写入权、覆盖检查、唤醒预算都在 daemon 侧。
// 三条不会变的事实: 完成只认 chat_reply 的 status; 终句没有任何路由语义 (只进 turn store
// 与 rolepage); 被唤醒的 duty 只能用 chat_reply 交代。
const HISTORY_DOC =
  '被拉者入座后第一次被唤醒时能读到的旧话范围: "none" 只看之后的 | 正整数 N 最近 N 条 | "from:<msgId>" 从那条起 | "all" 全部 (缺省)。仍受 ~6000 字未读预算截断; 更早的随时 room_read。';
const historyArg = () => z.union([z.literal("none"), z.literal("all"), z.number().int().min(1), z.string().regex(/^from:.+/)]).optional().describe(HISTORY_DOC);
const ROOM_DOC =
  "room: 绑定了传输的群 / 单聊 / topic 帖写 base principal 原样 (`chat:…` / `user:…`) 或聊天名; " +
  "`dm:…` 是你和某个成员的两人 room, `adhoc:…` 是 room 工具开的临时 room。缺省 = 唤醒你这一轮的那条消息所在的 room; " +
  "本轮由多个 room 一起唤醒时必须显式给 (否则 400)。绑定 room 里每条消息都真的进聊天, dm / adhoc 只在 rolepage。";

const TO_DOC =
  "点名的成员 (裸名, 带 `.` 也认); chat_ask 还可点名本 room 的人 (`human:<userid>`, room_read 的头部能看到)。只认本 room 的成员 —— chat_say 的 `to` 只是指出对谁说, 不唤醒、不开 duty; chat_ask 的每个 `to` 各开一条 duty (人名下的那条由人的下一句话关账, 并唤醒你)。";

const INTERRUPT_DOC =
  "true = 先 Esc 打断对方当前这一轮再投本条 (不拆 pane)。限权: 只有对方的直属 parent、本 room 的 host、或人能用, 其余 403; 计入本 room 的回合预算 (10 分钟 20 次), 超了 409。被打断那一轮的 duty 不关 —— 它下次被唤醒时按游标重投, 只是那一轮白付。";

const FOR_DOC =
  "你在为哪条**你持有的** duty 派这件活: 写那条 duty 的消息 id (不是你自己问出去的件, 不是线程回指)。只作血缘记录, 不参与关账 (完成只认 status); 它让子件的动静算作这条 duty 的活动、并让提醒先落在子件上。缺省 = 本轮唤醒你的那一条 (子件 reply 唤醒你时是它所属的那一条), 通常不用给; 但本轮同时挂着多条未关 duty (多条候选) 时**必须显式传 for**, 否则这次派活会被拒 (spawn / chat_ask 均拒, 回包列出候选 id); 零候选 (自发 / 定时派活) 可省略, 不记血缘。写了不是你持有的开着的 duty 会按本轮唯一候选回落并在回包 forNote 里说明, 落到多候选同样拒派。";

const STATUS_DOC =
  "done = 做完了 · passed = 无需答复 · canceled = 不做了 (这三者关账) · need = 向**提问方**反问 / 要它补信息或做决定 (提问方是人时, 在它名下开一条反问账、叫它来回答 —— 等派出去的执行者 / 子件 / 别的成员不是 need, 那用 progress) · progress = 中间进展 (不关账、不唤醒提问方; 等待期间也可报)。**子件未关时 done 会被拒 (409)**: 这条 duty 的 `for` 血缘下 (跨 room) 还有未关的、处理人仍在册的子件时, 先等子件交代 (回 progress), 或显式 canceled (子件随之级联取消, `keepChildren:true` 保留) / passed (放行, 回包 note 提示子件仍开着); 把活转出去不算这条 duty 的完成。";

const ASK_KIND_DOC =
  "`ask` (默认) 一个问题, `task` 一件活 —— 两者都开 duty, 区别只写在行上给读的人看。";

// 交接只有一个动词: 不点名 = 交接你自己 (你写简报), 点名 = 替别人交接 (守护进程让它写)。
const handoffSelf = (tool: string, brief: string) =>
  daemonPost("/wizard/handoff-self", { brief }).then((r) => unwrap(tool, r));

// delegate 已退役 (人拍板 2026-12-29: 自动选人 40 天零复用, 不修它, 删): 只剩别名给缓存了旧工具表的 pane,
// 带 `to` 转 chat_ask, 其余转 spawn (args.ts `delegateRoute`)。schema 照旧 (strict: 旧调用的每个字段都得认得),
// 描述只给一句 —— 别名不进 tools/list, 没有模型会读到它。
const DELEGATE_SCHEMA = {
  task: z.string().optional(), taskFile: z.string().optional(), params: z.record(z.string()).optional(),
  for: z.string().optional(), name: z.string().optional(), description: z.string().optional(),
  tier: z.enum(TIERS).optional(), to: z.string().optional(), spawn: z.boolean().optional(), force: z.boolean().optional(),
  lead: z.boolean().optional(), planId: z.string().optional(), room: z.string().optional(), dryRun: z.boolean().optional(),
};

const runDelegate = async (a: z.infer<z.ZodObject<typeof DELEGATE_SCHEMA>>) => {
  const r = delegateRoute(a);
  if (!r.ok) return fail(`delegate: ${r.error}`);
  return unwrap(r.tool, await daemonPost(r.path, r.body));
};

const DISPATCH_FORWARD_DOC = "引用转发原话: 冲你说的那条人话 / 成员话的消息 id (可跨 room, 可多条) —— 点名 / 唤醒你的那条, 或你名下 duty 的起点。账本只存引用; 执行者被唤醒时守护进程把那几条**全文原样**展开给它 (换行、@图片路径都在, 不经你转写), 它不在那个 room 也读得到。有了它 `text` 只写你的解读 / 目标 / 验收, **别再把原话抄一遍**。别人之间的往来、系统行、你自己的话不能转; 派活落在绑定 room 时只能转同一个 room 的行。";
// 生一个成员只有一个动词 `spawn`: 不给 `from` = 白板起步 (可去别的目录 `cwd`), 给 `from` = fork 那个成员此刻的
// 上下文 (必须留在它的工作区)。以前拆成 spawn_wizard / clone_wizard 两个工具, 实测 40 天 clone 只调了 2 次 ——
// 「带不带上下文」由一个有名字的参数说清楚, 比两个几乎同形的工具便宜。两者落到同一条路由 (`inherit` = 有没有 from)。
const offspringShape = {
  description: z.string().describe("它负责什么, 一句话。它会写进它的系统提示, 也会出现在名册里让别人看到。"),
  name: z.string().optional().describe("它的名字 (如 'docs'、'fix', 带不带 '.' 都行)。全机唯一。推荐省略，由 daemon 分配中性英文名，职责另存。"),
  text: z.string().optional().describe("就位后立刻开一条 duty 派下去的正文 (等同一次 chat_ask)。省略则它就位待命。要它看人的原话 / 图片就用 `forward` 引用那条消息 (没法引用时才把原话、图片路径如 /Users/zyy/.corps/inbox/… 写在这里), 别为此把它拉进人所在的群。"),
  task: z.string().optional().describe("`text` 的旧名。"),
  chat: z.string().optional().describe("把它生在另一个聊天里 (wizard_roster 里的 home 聊天名)。省略 = 你自己的聊天, 这是绝大多数情况。"),
  tier: z.enum(TIERS).optional().describe("按难度选档, 轻→重 mini / light / standard / hard / ultra, 怎么选见宪章「编排」(四问); 按 wrc.defaultCli 取 `models.backends.<backend>.tiers` 的 model / effort。省略 = CLI 默认 (fork 时继承来源档位); 显式 model / effort 优先, 回包的 via 说明每项来自哪里。"),
  model: z.string().optional().describe(MODEL_DOC),
  effort: z.enum(EFFORTS).optional().describe(EFFORT_DOC),
  forward: z.union([z.string(), z.array(z.string())]).optional().describe("(要配 `text`) " + DISPATCH_FORWARD_DOC),
  planId: z.string().optional().describe("若这件活属于现有plan，指定plan id以关联派活event；plan仍由owner显式更新。"),
  for: z.string().optional().describe(FOR_DOC),
  room: z.string().optional().describe(ROOM_DOC + " 省略 = 自动落你和它的 dm (不拉进你所在的群)。给了就让它在那个 room 里入座 (via spawn, 免审) 并把这件活落在那儿 (你须是该 room 成员; 认不出 / 不是成员在生之前就拒, 派活失败回包 dispatched:false + dispatchError)。**默认不要给**: 只有确实需要人与执行者直接对话时才传人所在的 room; 要它看人的原话 / 图片就用 `forward` 引用那条消息, 另开跟进 room 则先 `room({with, title})` 再传那个 room。"),
};

const FORWARD_DOC = "引用转发: 子件 / 执行者回给你派的活的那条消息 id (可跨 room, 可多条)。账本只存引用; 进聊天时守护进程先把那条原样截取发出 (标明由你转发, 太长截断并指向全文; 已在同一个群里出过的改成引用块), 再发你的 `text` —— 所以 `text` 只写增量 (人还不知道的决定 / 取舍 / 下一步), 没有增量就不写。只能转成员对你派出去的活的回话, 不跨群 / 跨传输; 别把原文再抄一遍。";
const CWD_DOC = "它的工作区绝对路径 (只对白板; 给了 `from` 就留在来源的工作区, 两者同给报错)。省略 = 跟你同一个目录。创建后仍归你管理。并行改同一仓库的执行者用它指向各自的 git worktree: 你先建 (`git worktree add .claude/worktrees/<slug> -b wt/<slug> <基线>`, 基线写明是 HEAD 还是 main), 再把这个绝对路径传来。约定: 执行者只在该目录与分支里改、提交, 不 push、不碰主工作区; **合并与清理归你** —— `node scripts/integrate.mjs wt/<a> wt/<b>…` 在临时 worktree 按序 `merge --no-ff` 并自动跑 typecheck + 受影响测试 (冲突即停、留现场; 看不懂语义就 chat_ask 回原执行者), 报告全绿再加 `--land` 落 main; 之后 `git worktree remove` + `git branch -d`, 并 stop_wizard 它。注意: ① worktree 是干净检出, 没有 node_modules / dist / .env —— 依赖不变时软链主仓的 node_modules, 改了依赖才在里面装; ② 工作区记忆 (读 / `wizard_remember scope=workspace`) 的 key 会把 worktree 折回主仓 (约定位置 `.claude/worktrees/<x>` 或任意 git linked worktree), 所以它读写的就是主仓那份, 正文里不用复述; ③ 本机仅 3.7GB 内存, 同时活着的 worktree 执行者别超过两个, 交差即收。";
const LEAD_DOC = "true = 它负责统筹复杂任务；只创建当前阶段需要的成员，用 plan_create({steps}) 拆步。配 `tier:\"hard\"`。";
const FROM_DOC = "fork 谁此刻的上下文 —— 成员的名字 ('fix' / '.fix'; 写你自己的名字 = fork 你自己)。它开局就拥有来源读过的一切, 来源毫发无损; 仍归你管 (占你的名额), 留在来源的工作区。来源必须已经有会话 (说过话), 否则 409; 来源正在干活时拿到的是它此刻为止的上下文。省略 = 白板, 不带任何人的上下文。";

type Offspring = { lead?: boolean; description: string; name?: string; text?: string; task?: string; forward?: string | string[]; taskFile?: string; params?: Record<string, string>; from?: string; cwd?: string; chat?: string; room?: string; model?: string; effort?: string; tier?: string; planId?: string; for?: string };

/** `inherit` 由调用的那个名字定: `spawn` = 有没有 from; 旧别名 spawn_wizard / clone_wizard 照旧定死。 */
const bear = (tool: "spawn" | "spawn_wizard" | "clone_wizard") => async (a: Offspring) => {
  // 旧别名的 schema 还声明 taskFile / params, 只为显式报错: 出生投递没有模板展开这一站。
  if (a.taskFile !== undefined || a.params !== undefined)
    return fail(`taskFile not supported on ${tool}; 把正文写进 text`);
  const body = spawnText(a);
  if (!body.ok) return fail(`${tool} failed: ${body.error}`);
  const inherit = tool === "clone_wizard" || (tool === "spawn" && !!a.from?.trim());
  if (tool === "spawn" && inherit && a.cwd) return fail("spawn failed: `from` (fork 上下文) 必须留在来源的工作区, 不能同时给 `cwd` —— 要去别的目录就白板 spawn (不给 from)");
  return unwrap(tool, await daemonPost("/wizard/clone", {
    inherit,
    description: a.description,
    ...(a.name ? { name: a.name } : {}),
    ...(body.text ? { task: body.text } : {}),
    ...(a.from ? { from: a.from } : {}),
    ...(a.planId ? { planId: a.planId } : {}),
    ...(a.cwd ? { cwd: a.cwd } : {}),
    ...(a.chat ? { chat: a.chat } : {}),
    ...(a.room ? { room: a.room } : {}),
    ...(a.model ? { model: a.model } : {}),
    ...(a.effort ? { effort: a.effort } : {}),
    ...(a.tier ? { tier: a.tier } : {}),
    ...(a.for ? { for: a.for } : {}),
    ...(listArg(a.forward)?.list.length ? { forward: listArg(a.forward)!.list } : {}),
    ...(a.lead ? { lead: true } : {}),
  }));
};

const OFFSPRING_TAIL =
  "选 `tier:\"ultra\"` 时只给真正复杂 / 重要 / 策略性的事, 并同时拉一个 `tier:\"standard\"` 进同一工作 room (不是人所在的群) 承担执行 (ultra 禁止亲自 push、禁止做简单 / 机械的活)。" +
  "名字全局唯一: 撞上的成员静默超过一天就直接顶掉它、名字归新的; 撞上一个还在的成员返回 409, 附 `alive` / `busy` / `idleForMs` —— 据此分辨它是真在干活 (换个名字) 还是冷绑定 (先 stop_wizard 再同名重生); 返回里的 `name` 是落定的名字。 它自己也能再生成员 (派活的 `for` 血缘最深 5 层, 再深的 chat_ask / spawn 被拒; 整机 pane 总数另有上限 `wrc.spawnGuard.hardMaxPanes`)。" + " " + DISPATCH_SAID_DOC + RESULT_IS_JSON_TEXT;

/** spawn 列出来的入参: 去掉已删的 task (text 的旧名) / planId (plan 记录已退役) —— 它们只作隐藏参数收。 */
const { task: _task, planId: _planId, ...spawnShape } = offspringShape;

/** 旧 spawn_wizard / clone_wizard 的入参 (别名期: 旧调用的每个字段都得认得, strict 才不误拒)。 */
const legacyOffspringShape = {
  ...offspringShape,
  taskFile: z.string().optional(),
  params: z.record(z.string()).optional(),
};

/** 工具面怎么建。daemon 的 http 入口一个请求一个 server, 按请求方法分; stdio 入口进程即会话。
 *  - `aliases`: 这是一次 **tools/call** —— 已摘牌的旧工具名 (别名) 与已删的旧参数 (隐藏参数) 一律照收:
 *    在跑的 pane 开局就缓存了旧工具表 / 旧 schema, zod 是 strict 的, 少认一个字段就是 -32602。
 *  - `face`: **tools/list** 列哪些: 受限会话的白名单 (daemon/tool-face.ts, 由调用方的 pane 认出);
 *    缺省 = 默认面 (不含按角色挂载的 ROLE_TOOLS); `"all"` = 全部 (stdio: 认不出角色, 列与调同源)。
 *  每个列出来的工具 / 参数都占每个会话的上下文, 所以别名与隐藏参数只给 tools/call。 */
export type SurfaceOpts = { aliases?: boolean; face?: ReadonlySet<string> | "all" };

/** 只有某个角色能调的工具 (daemon 侧本来就 403 其余人): 默认面不列, 只列给那个角色的 face。 */
export const ROLE_TOOLS: ReadonlySet<string> = new Set(["room_activate", "onboard_bind"]);

// Every call builds a fresh server: the SDK binds one server to one transport (and
// JSON-RPC ids are per-connection), so a daemon-side http endpoint that serves many
// clients must not share a registry across them.
export const createCorpsServer = (opts: SurfaceOpts = {}): McpServer => {
  const server = new McpServer(
    { name: MCP_SERVER, version: "0.0.1" },
    { capabilities: { tools: {} } },
  );
  const listed = (name: string): boolean =>
    !!opts.aliases || opts.face === "all" || (opts.face ? opts.face.has(name) : !ROLE_TOOLS.has(name));
  const register = ((name: string, ...rest: unknown[]) =>
    listed(name) ? (server.registerTool as (...a: unknown[]) => unknown)(name, ...rest) : undefined) as typeof server.registerTool;
  const registerAlias: typeof server.registerTool =
    opts.aliases ? server.registerTool.bind(server) : ((() => undefined) as never);
  /** 已删的旧参数: tools/call 照收 (旧 schema 缓存在跑 pane 里), tools/list 不列。字段一律 `.optional()`,
   *  所以类型上当它在也成立 (handler 读到的就是 `X | undefined`)。 */
  const legacy = <T extends Shape>(shape: T): T => (opts.aliases ? shape : ({} as T));

  // ── 计划 = 一批自派 duty ─────────────────────────────────────────────────
  register("plan_create", {
    title: "Create a plan (a batch of self-dispatched duties)",
    description: "为复杂任务立计划 = 一次开出 N 条 duty 给自己 (或指定成员): 每步 `{key, text, after?: [前面步骤的 key], to?, oracle?}`, 按序落账, 回 key → 消息 id。`after` 只许指前面的步骤 (或已有 duty 的完整消息 id), 前置全 done 之前该步不唤醒, 前置 done 后 daemon 恰叫醒处理人一次 (「轮到你了」); `to` 缺省 = 你自己 (自派步骤只记账, 不进聊天、不算回合末欠账)。轮到某步时自己做, 或 chat_ask / spawn 派子件 (带 `for=<该步 id>`), 做完 chat_reply done 关该步; 步骤要改就 chat_ask 带 `amend=<id>` 原位改 text / after / to, 不想做了 chat_reply canceled。`for` 缺省 = 本轮唤醒你的那条 duty (这些步骤挂在它名下); `room` 缺省 = 本轮缺省 room。`oracle` 写进该步正文 (判据)。",
    inputSchema: {
      room: z.string().optional().describe(ROOM_DOC),
      for: z.string().optional().describe(FOR_DOC),
      steps: z.array(z.object({
        key: z.string().describe("步骤代号 (本次调用内唯一), 供后面步骤的 after 引用"),
        text: z.string().describe("这一步要做什么 (写清目标与交付)"),
        after: z.array(z.string()).optional().describe("前置: 前面步骤的 key (或已有 duty 的完整消息 id)"),
        to: z.union([z.string(), z.array(z.string())]).optional().describe("执行者; 缺省 = 你自己 (自派步骤)"),
        oracle: z.string().optional().describe("判据: 证明这一步做完的命令或标准"),
      })).optional(),
      requestId: z.string().optional().describe("幂等键 (可选): 同一个 requestId 重放 = 返回原结果、不重复落账; 网络重试 / 重发时带上"),
      force: z.boolean().optional().describe("只在被 409 `cold-wake` 挡回后用: 确认那一步离不开那个冷的大 ctx 成员, 加 `force:true` 重发。"),
    },
  }, async (a) => {
    const { steps, room, for: lineage, requestId, force } = a as { steps?: unknown[]; room?: string; for?: string; requestId?: string; force?: boolean };
    // 旧写法 (title / tasks) 与没给 steps 的调用一并交给桩路由, 回「已退役」+ 新写法指引。
    if (!steps) return unwrap("plan_create", await daemonPost("/plans/create", {}));
    return unwrap("plan_create", await daemonPost("/room/steps", { steps, ...(room ? { room } : {}), ...(lineage ? { for: lineage } : {}), ...(requestId ? { requestId } : {}), ...(force ? { force: true } : {}) }));
  });
  // 退役桩: plan 记录没了 (步骤 = duty)。在跑 pane 的 MCP schema 出生时缓存, 它们还会调 —— 只挂给 tools/call。
  for (const name of ["plan_get", "plan_list", "plan_update"] as const)
    registerAlias(name, {
      title: `${name} (retired)`,
      description: "已退役 (plan 记录并入 duty): 用 plan_create steps / chat_ask amend / pending_items。",
      inputSchema: { planId: z.string().optional(), name: z.string().optional() },
    }, async (a) => unwrap(name, await daemonPost(`/plans/${name.slice(5)}`, a as Record<string, unknown>)));

  // ── chat_* / room_*: room 是唯一的沟通对象 ────────────────────────────────
  // 这组 chat_* / room_* 工具就是全部出站与全部可见性管理 —— 没有「回执」通道, 也没有终句兜底:
  // 要谁收到什么, 就写成一行; 要关一笔账, 就给 chat_reply 的 status。
  register(
    "chat_say",
    {
      title: "Say something (or send a file) in a room",
      description:
        "在一个 (或一组) room 里说一句 (不开 duty、不关账、不唤醒谁)。绑定 room 里这一行就真的进聊天; dm / adhoc 只在 rolepage。派活 ack / 中间进展 / 只是想让别人看见一句话 / 长活跑完通知另一个群, 都用它。`to` 只指出对谁说, 不唤醒、不开 duty —— 要对方交代就用 chat_ask。room 给 `chat:<topic_id>` (已知频道 id; 频道本身没有 room) = 在该频道发新帖: 帖子发出后开 `topic:<频道>/<post_id>` room (你入座); 飞书话题群同理 —— room 给话题群的 id `feishu:chat:<chat_id>` = 在群里开新话题, 开 `feishu:thread:<chat_id>/<根消息 id>` room, 这句话记在新 room 里, 回包带 `room` / `post`; 发帖失败 → 报错、不落行; 发出了但拿不到 post_id → 回包 ok 带 `warning`、没有新 room。除此之外, 帖子 room 里说话一律评论回根帖。\n" +
        "**发文件** = 给 `file` (本机路径): 截图 / 图表 / 报表 / 日志包要给人时用它, 别只在正文里写一个本地路径 (人那边打不开); `text` 作说明先发, 类型按扩展名定 (png/jpg/gif → 图片, mp4 → 视频, amr → 语音, 其余文件; 企微图片 / 视频 ≤10MB、文件 ≤20MB; 飞书图片 ≤10MB、文件 ≤30MB; 超了报错说怎么改), `re` 只把它挂到那条消息的线程上 (不关账)。只能发往有人看得见的 room (绑定的群 / 单聊 / 帖子; dm / adhoc 拒)。",
      inputSchema: currentAddressSchema({
        room: z.union([z.string(), z.array(z.string())]).optional().describe(ROOM_DOC + " 给一组 = 同一句发进每个 room (只给人看: 不能带 `to` / `interrupt` / `file`; 认不出的整条拒绝并列出来, 不会部分送达)。"),
        text: z.string().optional().describe("要说的话 (markdown); 带 `file` 时是文件的说明 (可省)。头 (是谁说的) 由守护进程自动加, 别自己写。"),
        to: z.union([z.string(), z.array(z.string())]).optional().describe(TO_DOC),
        interrupt: z.boolean().optional().describe(INTERRUPT_DOC),
        file: z.string().optional().describe("要发的本机文件绝对路径 (`~` 可用)。"),
        re: z.string().optional().describe("仅配 `file`: 挂到哪条消息的线程上 (消息 id)。"),
        forward: z.union([z.string(), z.array(z.string())]).optional().describe(FORWARD_DOC),
      }),
    },
    async ({ room, text, to, interrupt, file, re, forward }) => {
      const fwd = listArg(forward);
      if (fwd?.list.length && (file !== undefined || Array.isArray(room))) return fail("chat_say failed: `forward` 只对单个 room 的一句话, 不能配 `file` / 一组 room");
      if (file !== undefined) {
        if (Array.isArray(room) || to !== undefined || interrupt) return fail("chat_say failed: 发文件 (`file`) 只对单个 room, 不能带 `to` / `interrupt`");
        return unwrapVia("chat_say", "send_file", await daemonPost("/room/file", {
          ...(room ? { room } : {}), path: file, ...(text?.trim() ? { caption: text } : {}), ...(re ? { re } : {}),
        }));
      }
      if (re !== undefined) return fail("chat_say failed: `re` 只配 `file` (把文件挂到线程上); 要回一条消息用 chat_reply");
      if (!text?.trim() && !fwd?.list.length) return fail("chat_say failed: text required");
      // 多个 room = 原 notify 的落点与权限 (/room/notify: 逐个 room 认、整条要么全落要么全拒)。
      if (Array.isArray(room)) {
        if (to !== undefined || interrupt) return fail("chat_say failed: room 给了一组时只是发给人看, 不能带 `to` / `interrupt` —— 要点名就对单个 room 说");
        return unwrap("chat_say", await daemonPost("/room/notify", { room, markdown: text }));
      }
      const names = listArg(to);
      return unwrapNoted("chat_say", await daemonPost("/room/say", {
        ...(room ? { room } : {}),
        text: text ?? "",
        ...(names?.list.length ? { to: names.list } : {}),
        ...(interrupt ? { interrupt: true } : {}),
        ...(fwd?.list.length ? { forward: fwd.list } : {}),
      }), [names?.unpacked ? UNPACKED_NOTE("to") : undefined, fwd?.unpacked ? UNPACKED_NOTE("forward") : undefined]);
    },
  );
  registerAlias("send_file", { title: "send_file (merged into chat_say({file}))", description: "已并入 chat_say({file})。",
    inputSchema: currentAddressSchema({ room: z.string().optional(), path: z.string(), kind: z.enum(["image", "file", "voice", "video"]).optional(), caption: z.string().optional(), title: z.string().optional(), description: z.string().optional(), re: z.string().optional() }) },
    async ({ room, path, kind, caption, title, description, re }) =>
      unwrap("send_file", await daemonPost("/room/file", {
        ...(room ? { room } : {}), path, ...(kind ? { kind } : {}), ...(caption ? { caption } : {}),
        ...(title ? { title } : {}), ...(description ? { description } : {}), ...(re ? { re } : {}),
      })),
  );
  register(
    "chat_ask",
    {
      title: "Ask a member in a room (opens a duty)",
      description:
        "向 room 里的一个或多个成员开一条 duty —— 派活、提问、催一件没交代的事都走它; 也可点名本 room 的人 (`human:<userid>`) 向人提问 —— 人名下的 duty 不用 chat_reply, 人在本 room 的下一句话就关账 (带引用只关被引用的那条) 并唤醒你, 不需要了就对那条 id chat_reply canceled / passed。对方只能用 chat_reply 交代 (done / passed / canceled 才关账)。缺省 room 的落点: `to` 全是本 room 成员 → 本 room; 单个 `to` 不是成员 → 自动落你和它的 dm room; 多个 `to` 里有不在本 room 的 agent → 按成员集合 {你 + 它们} 复用或新开一个 adhoc (你是 host, 不会把它们拉进缺省群; 这条分支里 `interrupt` 只给被点名者的直属 parent); `to` 里含人且不全在缺省 room → 400, 要先在同一个 room。回包的 `id` 就是这一行的消息 id, 之后可以用 room_read 查、用 chat_reply 答; 回包还带落定的收件人名 (`name` / `names`)。**派新活 / 追加前先做成本估算**: 是否与它手上在做的同一验收目标 / 续篇? 是否改同一批文件 (写集冲突)? 预计耗时与会不会阻塞对方? 不相关的新活另起并行或 spawn 新成员, 别塞给正忙的人串行; 只有同一验收目标的补充 / 纠正 / 返工才追加。" + DISPATCH_SAID_DOC + RESULT_IS_JSON_TEXT,
      inputSchema: currentAddressSchema({
        room: z.string().optional().describe(ROOM_DOC + " 别拿它把执行者拉进人所在的群 —— 需要它看原话 / 图片时用 `forward` 引用那条消息; 默认落点是 dm / adhoc, 见工具描述。"),
        to: z.union([z.string(), z.array(z.string())]).optional().describe(TO_DOC + " 开新 duty 时必填; 带 `amend` 时 = 改派给这一个成员。"),
        amend: z.string().optional().describe("原位修改一条仍开着的 duty (填它的消息 id) —— 不开新账: `text` 换正文、`after` 整份换前置 (无环; 空数组 = 清掉)、`to` 改派给另一个成员, 至少给一样。只有这条 duty 的提问方 / 本 room 的 host / 处理人的直属 parent 能改; 处理人不是你时 daemon 会叫醒它去读新的全文。省去「撤掉重开 + 下游级联重开」。"),
        text: z.string().optional().describe("(开新 duty 时必填) 这件活 / 这一问的正文。写清目标、交付与验收; 对方看不到你这一轮的上下文 —— 但它和你在同一个 room 时人说过的原话它看得到, 别复述 (要指就写那条消息 id); 它看不到那条话 (dm / adhoc / 不在那个 room) 时用 `forward` 引用原话, 这里只写解读; 没法引用 (不是冲你说的) 才把原话 / 图片路径写进来 (别为让它看原话 / 图片就把它拉进人所在的群)。"),
        forward: z.union([z.string(), z.array(z.string())]).optional().describe("(开新 duty 时) " + DISPATCH_FORWARD_DOC),
        after: z.array(z.string()).describe("前置: 这些消息 id 的 duty 全部 done 之前不唤醒它 (跨 room 也行)。省略 = 无前置。").optional(),
        for: z.string().optional().describe(FOR_DOC),
        redo: z.string().optional().describe("返工: 这一条是对一条**已关账**的 ask / task (填它的消息 id, 可跨 room) 的返工 —— 只在账本行上记「返工自哪条」(终态不重开, 旧账不动、不改状态), 让返工可数; 正文仍要自己写清哪里不对、要怎么改。旧账还开着就别用 (改它用 `amend`)。"),
        interrupt: z.boolean().optional().describe(INTERRUPT_DOC),
        force: z.boolean().optional().describe("只在被 409 `cold-wake` 挡回后用 (对方缓存已冷且 ctx 大, 叫醒要整段重写缓存): 先想能不能白板 spawn 新成员 + room_read 搜记录; 确认这件活离不开它那段上下文, 同一调用加 `force:true` 重发。"),
        // 已删: task (text 的旧名) · kind (只是行上的标签) · planId (plan 记录已退役, 早被忽略)。
        ...legacy({ task: z.string().optional(), kind: z.enum(["ask", "task"]).optional(), planId: z.string().optional() }),
      }),
    },
    async (a) => {
      const { room, to, amend, text, after, for: lineage, redo, interrupt, forward, force } = a;
      const { task, kind } = a as { task?: string; kind?: "ask" | "task" };
      if (amend) {
        if (forward !== undefined) return fail("chat_ask failed: amend 不改 forward —— 要换转发的原话就撤掉重派");
        const names = listArg(to);
        return unwrapNoted("chat_ask", await daemonPost("/room/ask", {
          amend,
          ...(force ? { force: true } : {}),
          ...(names?.list.length ? { to: names.list } : {}),
          ...((text ?? task)?.trim() ? { text: (text ?? task)! } : {}),
          ...(after ? { after } : {}),
        }), [names?.unpacked ? UNPACKED_NOTE("to") : undefined]);
      }
      if (!to) return fail("chat_ask failed: to required (开新 duty 要点名; 只改一条已有的 duty 请给 amend)");
      const body = askText({ text, task });
      if (!body.ok) return fail(`chat_ask failed: ${body.error}`);
      const names = listArg(to)!;
      return unwrapNoted("chat_ask", await daemonPost("/room/ask", {
        ...(room ? { room } : {}),
        to: names.list,
        text: body.text,
        ...(kind ? { kind } : {}),
        ...(after?.length ? { after } : {}),
        ...(lineage ? { for: lineage } : {}),
        ...(redo ? { redo } : {}),
        ...(listArg(forward)?.list.length ? { forward: listArg(forward)!.list } : {}),
        ...(interrupt ? { interrupt: true } : {}),
        ...(force ? { force: true } : {}),
      }), [body.note, names.unpacked ? UNPACKED_NOTE("to") : undefined]);
    },
  );
  register(
    "chat_reply",
    {
      title: "Close (or field) a duty — the only completion signal",
      description:
        "答一条或多条 duty。room 由 `re` 定 —— 消息 id 全机唯一, 自带 room, 不用给。status: " + STATUS_DOC +
        " 只有该 duty 的处理人 (或人) 能写 status —— 例外: **提问方撤回自己问出去的 duty = 对它 `status: canceled` (或 passed)**, 不用等对方, 处理人 (若是成员) 会被叫醒知道; **收卡死的账**: 处理人已结束、或逾期过 groupMin 时, 本 room 的 host 也能对它 canceled (正文写理由; 处理人是人的不行) —— 别直写 state/rooms; **join-req** (申请 / 受邀入群) 是 host 名下的 duty: host 回 done = 放进来, canceled = 拒; `re` 数组里任一条不归你 → 整行 403, 理由逐条写明 (已由谁何时关账 / 是 chat_say 或 trigger 不开账 / 处理人是谁), 照着改, 别原样重试、也别再 chat_say 复述一遍。例外: 回别的成员回给你的 need (你派的活它反问了) —— need 不在你名下开账, 用 status 回它不报错, 降级成普通回复转给对方, 回包 `note` 写明「未关账」, 它交代时仍是它关你派的那条。不带 status 且你是处理人 = 有正文记 done、没正文记 passed; 不是处理人 = 普通线程回复 (不关账)。只在真要向提问方反问 / 要它补信息或做决定时用 need (提问方是人时会在它名下开一条反问账、叫它回话; 等自己派出去的执行者 / 子件 / 同伴不是 need, 用 progress 报一句, 不关账不叫醒提问方); progress 用于中间进展 (有新事实如 commit / 产物 / 结论 或等子件期间都可以报)。绑定 room 里同伴说的话人已经看见 —— 关账只补人还不知道的 (commit / 取舍 / 下一步), 别把同伴说过的结论再复述一遍; dm / adhoc 里人看不见, 结论要带回主 room。频道帖子 room (topic room) 里一律评论回根帖 —— 回话 = 评论那个帖子, re 到哪条都一样。",
      inputSchema: currentAddressSchema({
        re: z.union([z.string(), z.array(z.string())]).optional().describe("要答的那些消息 id (信封 / 注入的未读行头部的 `[<id>]`)。省略 = 你此刻唯一欠着的那条 duty; 欠着零条或多条会报错并列出候选 (id + 一句话题), 照着再指定。回外人的 need / 线程回复仍要显式写。"),
        text: z.string().optional().describe("答复正文; 不给 (且你是处理人) = passed。"),
        status: z.enum(["done", "need", "progress", "passed", "canceled"]).optional().describe(STATUS_DOC),
        forward: z.union([z.string(), z.array(z.string())]).optional().describe(FORWARD_DOC),
        keepChildren: z.boolean().optional().describe("只对 `status: canceled`: 缺省 canceled 会沿 `for` 血缘 (跨 room) 把这条 duty 名下仍开着的子件一并取消 (daemon 各落一行 canceled, 子件处理人被叫醒知道; 回包 `cascaded` 列出波及谁); 子件还要留着就写 true。"),
      }),
    },
    async ({ re, text, status, keepChildren, forward }) => {
      const ids = listArg(re);
      const fwd = listArg(forward);
      return unwrapNoted("chat_reply", await daemonPost("/room/reply", {
        ...(ids ? { re: ids.list } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(status ? { status } : {}),
        ...(keepChildren ? { keepChildren: true } : {}),
        ...(fwd?.list.length ? { forward: fwd.list } : {}),
      }), [ids?.unpacked ? UNPACKED_NOTE("re") : undefined, fwd?.unpacked ? UNPACKED_NOTE("forward") : undefined]);
    },
  );

  register(
    "onboard_bind",
    {
      title: "Bind a steward for a brand-new chat (onboarding only)",
      description:
        "**只有新群引导会话能调** (引导期由 daemon 起在 <chat>#guide 的那个), 其余调用 403 —— 已绑过 / 绑定完成就不要再调。"
        + "把本群领主定下来: 给 workspace (目录; 要新建就 create:true —— 只建最后一级, 父目录必须已存在, 且必须在 $HOME 下) 或给 name (已有领主)。"
        + "人一句话里的三件事可以一次办完: workspace + create (目录) + name (给**新**领主起的名字, 与 workspace 同给; 分身会叫 <name>-1) + roomName (本群显示名)。"
        + "成功 = 绑定完成、引导结束: 领主进 room 接手, 人的原话连 duty 一起转给它; 你这一轮到此为止, 不要再说话、不要再调工具。"
        + "失败 = 4xx 带原因 (目录不存在 / 父目录不在 / 名字没认出 / 领主名被占用或非法), 引导继续, 用 chat_reply 向人追问或如实回报。"
        + "绑定之外的任何要求都不要自己做 —— 绑定后连原话一起交给领主。",
      inputSchema: currentAddressSchema({
        workspace: z.string().optional().describe("领主的工作目录 (绝对路径或 ~ 开头)。要建目录就同时给 create:true。"),
        create: z.boolean().optional().describe("workspace 不存在时建它 (只建最后一级; 父目录必须已存在; 必须在 $HOME 下)。"),
        name: z.string().optional().describe("给新领主起的名字 (与 workspace 同给; 领主名, 分身为 <name>-1, 全机唯一); 只给 name 不给 workspace = 绑一个已有领主。"),
        roomName: z.string().optional().describe("顺手把本群起个显示名 (rolepage 用)。"),
        userName: z.string().optional().describe("人给**他自己**起的名字 (1-24 字; 记在本群最近说话的那个人名下, 之后 room / rolepage 显示它而不是一长串 id)。人没给就不要编。"),
      }),
    },
    async ({ workspace, create, name, roomName, userName }) =>
      unwrap("onboard_bind", await daemonPost("/onboarding/bind", {
        ...(workspace ? { workspace } : {}),
        ...(create ? { create: true } : {}),
        ...(name ? { name } : {}),
        ...(roomName ? { roomName } : {}),
        ...(userName ? { userName } : {}),
      })),
  );

  // ── room 管理面 ──────────────────────────────────────────────────────────
  // 开 / 改一个 room 是一个动词: 不给 room = 开新的 adhoc; 给 room = 改它 (拉人 / 申请入群 / 起名 / 公告)。
  // 改的几步仍各走原路由 (权限与 join-req 规则都在 daemon 侧, 与旧 room_invite / room_join / room_name 同一口径)。
  // 工具名就叫 `room` (人 2026-12-30 主群 msg 42 / 82096251.49): 开与管理是一个动词; 旧名 room_open 只挂 tools/call。
  for (const [tool, reg] of [["room", register], ["room_open", registerAlias]] as const) reg(
    tool,
    {
      title: "Open or manage a room",
      description: tool === "room_open" ? "已改名 room (开 / 管理 room)。" :
        "开 / 管理 room。不给 `room` = 开一个 `adhoc:…` 临时 room 并把 `with` 里的人拉进来 (你按 ord=1 入座, 是这个 room 的 host)。多步的活默认开一个跟进 room 把事情关在里面 —— 只有需要人和执行者直接对话时, 才把人拉进主 room。room 没有绑定传输, 消息只在 rolepage 可见。**开 room 请起个名字** (`title`): 写这个 room 在干什么, rolepage 的列表上就显示它; 不给则只显示成员名 (`A·B·C`)。\n" +
        "给 `room` = 管理一个已有 room (拉人 / 申请加入 / 起名 / 发公告都在这里): **起名 / 发公告 = `room({room, title, notice})`**; `with` 拉人进来 (host / 人 / 拉自己直属的子成员时立即入座; 其余转成一条 join-req 等 host 批); `with` 写**你自己** = 申请加入 (`reason` 给 host 看; 批准前你在那里说的话落不成行); `title` 改显示名 (`\"\"` 清掉; 只是别名, 不参与寻址; 本 room 的成员都能改) · `notice` 设群公告 (一句话, 所有成员一直看得到; `\"\"` 清除; 只有 host 能改)。",
      inputSchema: currentAddressSchema({
        room: z.string().optional().describe("要改的已有 room (" + ROOM_DOC + ")。省略 = 开新的 adhoc room。"),
        with: z.array(z.string()).optional().describe("拉进来的成员名 (裸名)。开新 room 时必填; 改已有 room 时写自己 = 申请加入。"),
        title: z.string().optional().describe("room 的名字: 这个 room 在干什么, 一句话 (如「账单迁移 review」), 最多 60 字。开新 room 时强烈建议给; 给了 `room` = 给那个已有 room 改名 (`\"\"` 清掉; 本 room 的成员都能改); 名字只是别名, 寻址仍用 id。"),
        notice: z.string().optional().describe("(只对已有 room) 群公告正文, 最多 500 字; 空串 = 清除 (只有 host 能改)。"),
        reason: z.string().optional().describe("(申请加入时) 为什么需要进来, 一句话。"),
        history: historyArg(),
        auto: z.boolean().optional().describe("(频道帖领主专用) true = title 只写成自动短名, 不碰显式名字。"),
      }),
    },
    async ({ room, with: members, title, notice, reason, history, auto }) => {
      if (!room) {
        if (!members?.length) return fail(`${tool} failed: 开新 room 要给 \`with\` (拉进来的成员); 改已有 room 请给 \`room\``);
        return unwrap(tool, await daemonPost("/room/open", { with: members, ...(title ? { title } : {}) }));
      }
      // 各步的原始回包先收着, 成功时由 presentRoomManaged 压成最短的一句 (失败照旧带错误详情)。
      const steps: RoomStepRows = { invites: [] };
      const done: string[] = [];
      if (title !== undefined || notice !== undefined || auto !== undefined) {
        const r = await daemonPost("/room/name", { room, ...(title !== undefined ? { name: title } : {}), ...(notice !== undefined ? { notice } : {}), ...(auto !== undefined ? { auto } : {}) });
        if (!r.j.ok) return unwrap(tool, r);
        steps.name = r.j;
        done.push("name");
      }
      for (const who of members ?? []) {
        const r = await daemonPost("/room/invite", { room, who, ...(reason ? { reason } : {}), ...(history !== undefined ? { history } : {}) });
        if (!r.j.ok) return fail(`${tool} failed (${who}): ${(r.j.reason ?? r.j.error ?? `http ${r.status}`) as string}${done.length ? "\n前面几步已生效: " + done.join(", ") : ""}`);
        steps.invites.push({ who, row: r.j });
        done.push(who);
      }
      if (!done.length) return fail(`${tool} failed: 给了 \`room\` 却没说改什么 —— 给 \`with\` / \`title\` / \`notice\` 至少一样`);
      return ok(presentRoomManaged(steps, { ...(title !== undefined ? { title } : {}), ...(notice !== undefined ? { notice } : {}) }));
    },
  );
  registerAlias("room_name", { title: "room_name (merged into room({room, title, notice}))", description: "已并入 room({room, title, notice, auto})。",
    inputSchema: currentAddressSchema({ room: z.string(), name: z.string().optional(), notice: z.string().optional(), auto: z.boolean().optional() }) },
    async ({ room, name, notice, auto }) =>
      unwrap("room_name", await daemonPost("/room/name", { room, ...(name !== undefined ? { name } : {}), ...(notice !== undefined ? { notice } : {}), ...(auto !== undefined ? { auto } : {}) })),
  );
  registerAlias("room_invite", { title: "room_invite (merged into room({room, with}))", description: "已并入 room({room, with})。",
    inputSchema: currentAddressSchema({ room: z.string(), who: z.string(), history: historyArg() }) },
    async ({ room, who, history }) => unwrap("room_invite", await daemonPost("/room/invite", { room, who, ...(history !== undefined ? { history } : {}) })),
  );
  registerAlias("room_join", { title: "room_join (merged into room({room, with:[自己]}))", description: "已并入 room({room, with:[自己], reason})。",
    inputSchema: currentAddressSchema({ room: z.string(), reason: z.string() }) },
    async ({ room, reason }) => unwrap("room_join", await daemonPost("/room/join", { room, reason })),
  );
  registerAlias("room_approve", { title: "room_approve (merged into chat_reply)", description: "已并入 chat_reply (join-req 回 done / canceled)。",
    inputSchema: currentAddressSchema({ re: z.string(), accept: z.boolean(), history: historyArg() }) },
    async ({ re, accept, history }) => unwrap("room_approve", await daemonPost("/room/approve", { re, accept, ...(history !== undefined ? { history } : {}) })),
  );
  register(
    "room_leave",
    {
      title: "Leave a room (or remove someone)",
      description:
        "退出 room, 缺省是自己; host / 人可以用 `who` 移出别人。你手上这个 room 未结的 duty 由守护进程写成 canceled 并唤醒提问者 —— 走之前能交代的先 chat_reply 交代。",
      inputSchema: currentAddressSchema({
        room: z.string().describe(ROOM_DOC),
        who: z.string().optional().describe("移出谁 (成员名)。省略 = 自己退出。"),
      }),
    },
    async ({ room, who }) => unwrap("room_leave", await daemonPost("/room/leave", { room, ...(who ? { who } : {}) })),
  );
  registerAlias("room_duty_cancel", { title: "room_duty_cancel (merged into chat_reply canceled)", description: "已并入 chat_reply({re, status:\"canceled\"})。",
    inputSchema: currentAddressSchema({ re: z.string(), reason: z.string().optional() }) },
    async ({ re, reason }) => unwrap("room_duty_cancel", await daemonPost("/room/duty-cancel", { re, ...(reason ? { reason } : {}) })),
  );
  registerAlias("room_members", { title: "room_members (merged into room_read)", description: "已并入 room_read({room}) 的头部。",
    inputSchema: currentAddressSchema({ room: z.string().optional() }) },
    async ({ room }) => unwrapText("room_members", await daemonPost("/room/members", { ...(room ? { room } : {}) })),
  );
  register(
    "room_activate",
    {
      title: "Perceive who should answer the last human message (perceptron only)",
      description:
        "perceptron 的感知判决: 把本 room 最后一条人话在 `to` 名单里**每个成员**名下开成 duty 并唤醒。**判决不写消息行** —— 被激活者只看到人的原话; 名单与理由落在判决记录 (perceive op), rolepage 可见。不给 `to` (或空) = 判不回应: 不开 duty、不投递、不落任何记录。同一条人话只能判一次。只有本 room 的 perceptron 能调, 别的成员一律 403。`to` 里的 `host` 是保留地址 = 本 room 此刻的 host（新帖 room 的 host 刚领号诞生、从没发过言, 账本和名册里都看不到名字: 写 `host`, 不要猜分身名, 更不要填别的 room 的分身）。",
      inputSchema: currentAddressSchema({
        re: z.string().describe("最后一条人话的消息 id (账本行首方括号里的 id)。"),
        to: z.union([z.string(), z.array(z.string())]).optional().describe("应回应的成员名单 (成员名, 可多个; `host` = 本 room 的 host); 省略 / 空 = 不回应。"),
        reason: z.string().optional().describe("一句话理由 (为什么是它们): 记在判决记录里, rolepage 可见。"),
      }),
    },
    async ({ re, to, reason }) => {
      const list = Array.isArray(to) ? to : to ? [to] : [];
      return unwrap("room_activate", await daemonPost("/room/activate", {
        re,
        ...(list.length ? { to: list } : {}),
        ...(reason ? { reason } : {}),
      }));
    },
  );
  // 读 / 搜 / 看成员 / 翻频道是一个动词: 怎么读由参数决定, 分流在 daemon 的 /room/read (频道 id 要问传输才认得出)。
  register(
    "room_read",
    {
      title: "Read or search room ledgers (and channel history)",
      description:
        "读 room 账本, 纯文本, 一行一条 (行首 `[<id>]` 就是可以拿去 chat_reply 的 id), 取最新的 `limit` 条。给 `room` = 读那个 room 的全部消息, 头部列成员 / host / 未决 duty 数 (缺省**不是**唤醒你的那个 room, 也没有「游标之后未读」模式 —— 未读行本来就随唤醒贴给你了); 不给 `room` = 跨你所在的全部 room 合并, 且只留与你相关的 (你说的 / 点名你的 / 回你的), `all:true` 才给这些 room 的全部消息。过滤: `from` 只看某个**作者** (名字 / uid / `human:<id>`, 不是消息 id; 认不出的作者按没给处理), `since` / `until` 按时刻。\n" +
        "`query` = 按关键词搜**全部** room (不限你是不是成员, 含已归档的冷 room; 空格分词都要命中, 新的在前, 每行一截命中片段 —— 要上下文再拿 room 读); 给了 `room` 只搜那一个。\n" +
        "`room` 给**频道** id (企微 `chat:<topic_id>`, 帖子 room 唤醒头上的 `topic=`) 或飞书话题群容器 id (`feishu:chat:<id>`) = 翻 / 搜该频道的聊天历史 (`[HH:MM] 作者: 正文`)。\n" +
        "想读某个成员会话里的原始对话用 peek_peer。",
      inputSchema: currentAddressSchema({
        room: z.string().optional().describe(ROOM_DOC),
        query: z.string().optional().describe("关键词, 空格分开 = 都要命中 (不分大小写; 正文剥掉 system-reminder 后再搜, 附件按文件名也算)。"),
        from: z.string().optional().describe("只看这位作者说的: 名字 (带不带点都行) / uid / `human:<userid>`。不是消息 id。"),
        since: z.string().optional().describe("从什么时候起: `2h` / `30m` / `3d`、`14:30`、`09-30 14:30` 或 ISO 时间。"),
        until: z.string().optional().describe("到什么时候为止 (不含), 写法同 `since`。往回翻页就把回执末行给的时刻传进来。"),
        limit: z.number().optional().describe("最多回多少条 (读: 缺省 50, 上限 500; 搜: 缺省 20, 上限 50)。"),
        all: z.boolean().optional().describe("true = 不给 room 时也读这些 room 的全部消息, 不只与你相关的 (受 limit / 时间窗约束); 给了 room 时无影响。"),
        per: z.number().optional().describe("单条正文最多多少字 (缺省 2000); 超出的标成 `…(+N)`。"),
      }),
    },
    async (a) => {
      const { room, query, from: author, since, until, limit, all, per } = a;
      return unwrapText("room_read", await daemonPost("/room/read", {
        ...(room ? { room } : {}),
        ...(query?.trim() ? { query } : {}),
        ...(author ? { from: author } : {}),
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        ...(limit ? { limit } : {}),
        ...(all ? { all } : {}),
        ...(per ? { per } : {}),
      }));
    },
  );
  registerAlias("room_search", { title: "room_search (merged into room_read({query}))", description: "已并入 room_read({query})。",
    inputSchema: currentAddressSchema({ query: z.string(), name: z.string().optional(), room: z.string().optional(), since: z.string().optional(), until: z.string().optional(), limit: z.number().optional() }) },
    async ({ query, name, room, since, until, limit }) =>
      unwrapText("room_search", await daemonPost("/room/search", {
        query, ...(name ? { name } : {}), ...(room ? { room } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}), ...(limit ? { limit } : {}),
      })),
  );
  registerAlias("read_channel", { title: "read_channel (merged into room_read)", description: "已并入 room_read({room: 频道 id})。",
    inputSchema: { topic: z.string(), query: z.string().optional(), limit: z.number().optional(), since: z.string().optional(), until: z.string().optional() } },
    async ({ topic, query, limit, since, until }) =>
      unwrapText("read_channel", await daemonPost("/channel/read", {
        topic, ...(query ? { query } : {}), ...(limit ? { limit } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}),
      })),
  );
  // 摘牌 (人 z 2026-12-30, 帖 a33fea 1f50ff13.72): 只挂 tools/call, 路由留到下个 minor (T4)。
  registerAlias(
    "room_watch",
    {
      title: "room_watch (delisted)",
      description: "已摘牌 (人 2026-12-30 定): 不在工具表里, 在跑 pane 调用照旧生效; 下个 minor 删。只看一眼用 room_read。",
      inputSchema: currentAddressSchema({
        room: z.string().describe(ROOM_DOC),
        on: z.boolean().describe("true = 订阅, false = 退订。"),
      }),
    },
    async ({ room, on }) => unwrap("room_watch", await daemonPost("/room/watch", { room, on })),
  );
  // 摘牌 (人 z 2026-12-30, 帖 a33fea 1f50ff13.72): 只挂 tools/call, 路由留到下个 minor (T4)。
  registerAlias(
    "room_bind",
    {
      title: "room_bind (delisted)",
      description: "已摘牌 (人 2026-12-30 定): 不在工具表里, 在跑 pane 调用照旧生效 (仍只 host / 人能绑); 下个 minor 删。",
      inputSchema: currentAddressSchema({
        source: z.string().optional().describe("要绑的源 base principal: chat:<群id> (群; 频道帖子不能绑)。省略 = 本 room 最近一条带 src 的人话的源。"),
        room: z.string().optional().describe("绑进哪个 room: 缺省 = 唤醒你这一轮的 room; 显式给别的 room 时只有它的 host / 人能成功。"),
        why: z.string().optional().describe("一句判定理由 (落进 bind 行的 why, 审计用)。"),
        dryRun: z.boolean().optional().describe("true = 只评估不写账本: 返回候选 room + 证据行 (同 asker / 近期接待 / 正文相关 (trigram >= rooms.binding.simMin) / 职责匹配)与 veto (跨机器人 / 没有 host / 死 room / 源已绑别处), 证据强的在前;相关度是语义判断, 由你决定绑哪个 —— daemon 不替你选。"),
      }),
    },
    async ({ source, room, why, dryRun }) =>
      unwrap("room_bind", await daemonPost("/room/bind", { ...(source ? { source } : {}), ...(room ? { room } : {}), ...(why ? { why } : {}), ...(dryRun ? { dryRun: true } : {}) })),
  );
  // 摘牌 (人 z 2026-12-30, 帖 a33fea 1f50ff13.72): 只挂 tools/call, 路由留到下个 minor (T4)。
  registerAlias(
    "room_unbind",
    {
      title: "room_unbind (delisted)",
      description: "已摘牌 (人 2026-12-30 定): 不在工具表里, 在跑 pane 调用照旧生效 (仍只 host / 人能解); 下个 minor 删。",
      inputSchema: currentAddressSchema({
        source: z.string().describe("要解绑的源 base principal (与 room_bind 时给的一样)。"),
        room: z.string().optional().describe("从哪个 room 解: 缺省 = 唤醒你这一轮的 room。"),
        why: z.string().optional().describe("一句理由 (落进 unbind 行)。"),
      }),
    },
    async ({ source, room, why }) =>
      unwrap("room_unbind", await daemonPost("/room/unbind", { source, ...(room ? { room } : {}), ...(why ? { why } : {}) })),
  );

  register(
    "peek_peer",
    {
      title: "Read what another member has been saying",
      description:
        "**不打扰**地读另一个成员的会话: 首行是它此刻的状态 (正在生成 / 空闲 / 停在哪个工具调用上等人点), 下面是它最近 N 个来回的正文 —— `▸` 是别人对它说的, `◂` 是它对这句最新说的一句 (跑完的是终句, 还在跑的是途中最近那句), 最后一条给得最全; 截掉的地方都标了 `…(+N)` / `…(略 N 字)…`。全部从它的 transcript 读: 只有说出来的话, 没有工具调用的过程, 回答「.fix 进展如何」「它卡在哪」, 或者判断要不要推它一把, 都读这里。这是**一个会话**的视角 (它从各处听到的都在里面); 要看**一个 room** 里谁对谁说了什么, 用 room_read。只读, 随便轮询。**默认读它现在的会话**; 想读它 /new、/clear、换会话**之前**的旧会话 (或成员已结束 / 已 forget 后留下的), 给 `session`。",
      inputSchema: currentAddressSchema({
        name: z.string().describe(ADDRESS_DOC),
        turns: z.number().optional().describe("回最近多少个来回 (1-40, 默认 6); 一个来回 = 一句问话 + 它的回答。"),
        session: z.string().optional().describe("读旧会话 (不给 = 现在的会话, 行为不变): `list` 列出它用过的会话 (序号 · sid 前缀 · 最后写入 · 最后一问) / `prev` 或 `1` 上一个、`2` 上上个 (往前数; `0` = 最近一个) / sid 前缀 (≥ 6 位, 来自 list; 也可读克隆的 fork 来源, 成员已 forget 时 name 可随便给、只靠 sid)。只读 corps 起过 / 记过的会话 (`.me` 与外部接待成员不能用 session); 旧会话没有「现在忙不忙」, 首行只标是哪个会话与最后写入时刻。"),
      }),
    },
    async ({ name, turns, session }) => unwrapText("peek_peer", await daemonPost("/peers/peek", { name, ...(turns ? { turns } : {}), ...(session ? { session } : {}) })),
  );

  // notify 并入 chat_say (room 给数组 / 别的 room 走同一条 /room/notify 路由): 只留别名。
  registerAlias("notify", { title: "notify (merged into chat_say)", description: "已并入 chat_say。",
    inputSchema: currentAddressSchema({ room: z.union([z.string(), z.array(z.string())]).optional(), markdown: z.string() }) },
    async ({ room, markdown }) => unwrap("notify", await daemonPost("/room/notify", { ...(room === undefined ? {} : { room: Array.isArray(room) ? room : [room] }), markdown })),
  );

  // 交接只交接自己 (人 2026-12-30 方案: 替别人交接 34 天零调用; 换目录并进来 = 先记下 cwd 再交接)。
  register(
    "handoff",
    {
      title: "Hand your work over to a fresh context",
      description:
        "把你的工作压成简报, 当前轮结束后交给新上下文: 守护进程给这一轮一个短收尾窗口, 到点即打断, 在原 pane 清空上下文并接回简报 (欠着的回执会在新会话里逐笔续答, 不会丢)。简报要写到零上下文的自己仅凭它就能接着干: 总目标 / 已完成与关键决策 / 当前状态 / 有序的下一步 / 关键文件与非显然的坑。\n" +
        "给 `cwd` = 同时换工作区: 这个身份此后的会话都在新目录启动, 这次交接就起一个新 CLI 进程在那里接回简报。",
      inputSchema: currentAddressSchema({
        brief: z.string().optional().describe("必填: 简报全文, 自洽、具体、可执行。"),
        cwd: z.string().optional().describe("顺带换到的工作区 (绝对路径或 ~ 开头)。省略 = 留在原目录。"),
        // 已删: 替别人交接 (name / focus / timeoutSec), 34 天零调用。
        ...legacy({ name: z.string().optional(), focus: z.string().optional(), timeoutSec: z.number().optional() }),
      }),
    },
    async (a) => {
      const { brief, cwd } = a;
      const { name, focus, timeoutSec } = a as { name?: string; focus?: string; timeoutSec?: number };
      if (name) return unwrap("handoff", await daemonPost("/handoff", { name, ...(brief ? { brief } : {}), ...(focus ? { focus } : {}), ...(timeoutSec ? { timeoutSec } : {}) }));
      if (!brief?.trim()) return fail("handoff: 要写 `brief` (零上下文也能接手的简报)");
      if (cwd) {
        const w = await daemonPost("/mirror/workspace", { cwd });
        if (!w.j.ok) return fail(`handoff failed: 换工作区没成 (${(w.j.reason ?? `http ${w.status}`) as string}), 没有交接`);
      }
      return unwrap("handoff", await daemonPost("/wizard/handoff-self", { brief }));
    },
  );
  // v3 §2: 工作区是身份属性 —— 只记录 (pendingCwd), 此后新开的会话在该目录启动。并入 handoff({cwd}), 留别名。
  registerAlias("set_workspace", { title: "set_workspace (merged into handoff({cwd}))", description: "已并入 handoff({brief, cwd})。",
    inputSchema: { cwd: z.string(), target: z.string().optional() } },
    async ({ cwd, target }) => {
      const normalizedTarget = normalizeTarget(target);
      // target 同时以 `claimedTarget` 再送一份: 带 relay 身份头时 `target` 会被 daemon 抹掉 (身份只来自头), 抹掉后不能悄悄落到调用者自己身上 —— 由路由比对, 不一致 403 说明原因。
      const { j } = await daemonPost("/mirror/workspace", { cwd, ...(normalizedTarget ? { target: normalizedTarget, claimedTarget: normalizedTarget } : {}) });
      if (!j.ok) return fail(JSON.stringify({ ok: false, tool: "set_workspace", reason: j.reason ?? "unknown", ...(j.pendingCwd ? { pendingCwd: j.pendingCwd } : {}) }));
      return ok({ ok: true, target: j.target, sessionId: j.sessionId, cwd: j.cwd, ...(j.pendingCwd ? { pendingCwd: j.pendingCwd, appliedTo: "future-sessions" } : {}) });
    },
  );

  // 定时任务 —— 到点把一句话说给一个 wizard 听。和人在群里 at 它说同一句话完全等价:
  // pane 死了会被拉起来, 它干完的活照常出现在群里和详情页。这是 claude/codebuddy 自带
  // 定时器给不了的那一半: 它们的循环活在会话里, 会话一死就没了; 这个活在 daemon 里。
  register(
    "schedule_task",
    {
      title: "Schedule a prompt to run in a member session, on a recurring or one-off schedule",
      description:
        "排一个**到点自动执行**的活, 归在你名下 (rolepage「日程」可见)。用户说「每个工作日晚上 9:30 跑一下 xxx」「每天早上看看 yyy」「每 2 小时同步 zzz」「明早 9 点整理 www」时调它。守护进程级, 跨 CLI 重启仍在。\n" +
        "`when` 用人话原样写, 别翻译成 cron (「每个工作日晚上9:30」「每隔两个小时」「白天每小时」「20 分钟后」「明早 9 点」都认); 解析不出会报错 —— 把原话回给用户让他重说, 别自己猜。\n" +
        "**默认到点新起一个白板成员** (`<你>-task-xxxx`) 执行, 干完自动收掉; 只有用户明说「在 .foo 里继续」才传 `name` 投进那个已有会话 (它到点正忙就等它这一轮结束再投, 等满 30 分钟仍忙才另起白板执行; prompt 本身要求「建成员去干」时也照新建办, 除非显式传 `fresh:false`)。所以 `prompt` 要写成零上下文也能执行的完整指令。\n" +
        "「有新东西才处理」写成任务文件里的 gate (没活这一轮就不放枪), 别让到点起的成员自己看一眼没有就退出 —— 那是每轮空转一个 pane。\n" +
        "成功返回任务 id、实际时间、目标和任务文件位置，不回显 prompt 正文。任务文件可直接编辑以改触发条件、配置 gate 或暂停。存成功后必须把回显的 `when` 和 `next` 念给用户确认。",
      inputSchema: currentAddressSchema({
        when: z.string().describe("什么时候跑, 人话原样传: 「每个工作日晚上9:30」「每天早上9点」「白天每隔一个小时」「工作时间每半小时」「每30分钟」「20分钟后」「明早9点」。时间窗口 (白天 / 工作时间 / 8点到20点) 会被解析成筛子, 窗外的那些枪直接吞掉。"),
        prompt: z.string().describe("到点要说给那个成员听的话。写成自洽的完整指令 (要做什么、在哪个目录/文件上、做完怎么汇报), 别依赖当前对话的上下文。里面可以留 `{{名字}}` 占位, 由任务文件里的 gate 填。"),
        name: z.string().optional().describe(`点名在**哪个已有成员**里跑 —— 只有用户要求「在它那儿继续」时才传。省略 = 到点新建一个白板成员干完就收 (默认, 也是「定时新建成员干 xxx」要的那个)。传了它还想要新建, 再加 \`fresh:true\`: 那时它只当模板, 新成员继承它的聊天/目录/模型。${ADDRESS_DOC}`),
        quiet: z.boolean().optional().describe("true = 有事才说: 到点不在群里预告, 那一轮私下跑, 它看完没事就只回一行 `QUIET`, 什么也不发; 有事守护进程才把它的终句转进群。巡检 / 盯梢类 (「每小时看一眼 CI, 挂了才告诉我」) 用它。没活连枪都不该放的, 写 gate。"),
        fresh: z.boolean().optional().describe("覆盖默认: true = 每次到点新建白板成员执行 (给了 name 时用来表达「在它的目录下新开一个干」), false = 注入 name 指向的已有会话。默认由 name 推断 (给了 name = false, 没给 = true)。"),
        id: z.string().optional().describe("任务 id, 同时也是文件名 (`~/.corps/tasks/<id>.task.mjs`)。省略则从 note/prompt 生成。取个好认的短名 —— 之后你要改这条任务, 改的就是那个文件。"),
        note: z.string().optional().describe("给人看的一句话备注, 在 list_tasks 里回显。"),
      }),
    },
    async ({ when, prompt, name, note, fresh, quiet, id }) =>
      unwrap("schedule_task", await daemonPost("/tasks/schedule", {
        when, prompt, name: name ?? "", note: note ?? "", id: id ?? "",
        ...(fresh === undefined ? {} : { fresh }),
        ...(quiet ? { quiet: true } : {}),
      })),
  );

  register(
    "list_tasks",
    {
      title: "List (or cancel) scheduled tasks on this host",
      description:
        "列出本机所有定时任务: `id`、`when` (人话回显)、`next` (下次触发时刻)、`lastFired`、`runIn` (到点是新建白板成员还是注入已有会话)、目标成员的 `address` 与 `prompt`。用户问「有哪些定时任务」「下次什么时候跑」时调它。`mine:true` 只看排给你自己的。\n" +
        "`file` 是这条任务的源码 (`~/.corps/tasks/<id>.task.mjs`) —— 要改触发条件、加 gate、暂停 (`enabled:false`, 留档) 就 Read/Edit 它, 存盘即生效。`gate` 说明这条任务有没有放枪前的探查以及上一轮的去向 (go 放了 / skip 没活 / error 炸了), `lastError` 与 `loadError` 是它上次为什么没跑成。\n" +
        "`cancel: <id>` = 删掉那条定时连同任务文件 (用户说「取消那个定时」时先列出来跟他确认是哪条再删; 定时的 prompt 要求「没活就停掉这个定时」时, 到点接活的成员自己删)。删的是日程本身, 不影响正在跑的活。",
      inputSchema: {
        mine: z.boolean().optional().describe("true = 只列排给调用方自己的任务。默认列全机。"),
        cancel: z.string().optional().describe("要删的任务 id (从列表里拿)。"),
      },
    },
    async ({ mine, cancel }) => cancel?.trim()
      ? unwrapVia("list_tasks", "cancel_task", await daemonPost("/tasks/cancel", { id: cancel.trim() }))
      : unwrap("list_tasks", await daemonPost("/tasks/list", { mine: mine === true })),
  );
  registerAlias("cancel_task", { title: "cancel_task (merged into list_tasks({cancel}))", description: "已并入 list_tasks({cancel})。",
    inputSchema: { id: z.string() } },
    async ({ id }) => unwrap("cancel_task", await daemonPost("/tasks/cancel", { id })),
  );

  // ── Config ──────────────────────────────────────────────────────────
  // 配置面: 整份 ConfigSchema 渐进式披露。说明 / 类型 / 默认 / 谁能改 / 何时生效都由守护
  // 进程从 schema 读出来渲染, 这里不复述任何一项配置。读与改是一个工具: 不给 value / op 就是读。
  const configGet = async (tool: string, path: string | undefined) => unwrapText(tool, await daemonPost("/config/get", { path: path ?? "" }));
  const configSet = async (tool: string, a: { path: string; value?: unknown; op?: string; dryRun?: boolean }) => {
    const r = await daemonPost("/config/set", {
      path: a.path,
      ...(a.value !== undefined ? { value: a.value } : {}),
      ...(a.op ? { op: a.op } : {}),
      ...(a.dryRun ? { dryRun: a.dryRun } : {}),
    });
    // 软提示 (如「该 room 尚不存在」) 不改 ok 语义, 只挂在正文后面带给模型; 老 daemon 没有这个字段 = 无事。
    const warn = r.j.ok && typeof r.j.text === "string" && typeof r.j.warning === "string" && r.j.warning ? r.j.warning : "";
    return unwrapText(tool, warn ? { ...r, j: { ...r.j, text: `${r.j.text}\n⚠ ${warn}` } } : r);
  };
  register(
    "config",
    {
      title: "Read or change corps config",
      description:
        "读 / 改 corps 守护进程的配置。**读** (不给 value / op): 一层一层展开 —— 不给 path 列各节一行说明; 给 path (点分, 如 'approval.danger' / 'models.backends.claude.tiers.light.model') 列这一层的子项: 类型、当前值、默认值、说明, ✋ (改动要人在卡片上确认) / ↻ (改完要 reload 才生效), * 标出与默认不同的项; `models` 下附各档模型的实际用量。机器人凭据与口令不可见。\n" +
        "**改** (给 value 或 op): 先过 schema 校验 (整份配置一起验), 再写进 config.jsonc (注释保留); `dryRun:true` 只回改前→改后与 diff。✋ 项 (allowFrom、approval.*、CLI 二进制与启动参数、sync、监听 / 外送地址、defaultChat) 推一张确认卡给人, 点了才落盘 —— 约 45 秒没人点就先回 pending, 点了之后自动写, 结果捎在你下一条消息上, 别重发; 其余直接写, 热生效的写完即用, 其余回包会说要 reload。人让你「改个设置」时先读找到确切路径。\n" +
        "**绑领主**: 人说「绑定 xx 项目 / 身份」= 把本群 / 本单聊绑给某个领主 —— `config({path:\"chatPolicy.<room 全 id>.steward\", value:领主名})` (`<room 全 id>` 也可写注入头里的 `#hash8` 或房名, daemon 解析成全 id 再落盘; 撞车会列候选) (领主名从 `wizard_roster({classes:true})` 的领主目录里取; 话题群自动落频道表, 单聊同理; 解绑 = `op:\"unset\"`); 该目录已有领主时**不要换工作区**, 改绑领主; 别回人「没法绑」。Keywords: 设置、配置、cfg、allowFrom、审批、窗口、danger、模型分档、tier。",
      inputSchema: {
        path: z.string().optional().describe("点分路径 (数组项用下标, 'sync.targets.0'); 读时省略 = 顶层各节, 改时必填。"),
        value: z.any().optional().describe("新值, 按该项类型给 JSON (true / 5 / \"opus\" / [\"a\"] / {...}); 写成字符串的也会按类型解析。"),
        op: z.enum(["set", "add", "remove", "unset"]).optional().describe("set (给了 value 时的默认) 整体替换; add / remove 往数组里加 / 删一项; unset 删掉这一项回到默认值 (不给 value)。"),
        dryRun: z.boolean().optional().describe("true = 只看 diff 与校验结果, 不写、不发卡。"),
      },
    },
    async ({ path, value, op, dryRun }) => {
      if (value === undefined && !op) return configGet("config", path);
      if (!path?.trim()) return fail("config failed: 改配置要给 `path`");
      return configSet("config", { path, value, ...(op ? { op } : {}), ...(dryRun ? { dryRun } : {}) });
    },
  );
  registerAlias("config_get", { title: "config_get (merged into config)", description: "已并入 config。",
    inputSchema: { path: z.string().optional() } }, async ({ path }) => configGet("config_get", path));
  registerAlias("config_set", { title: "config_set (merged into config)", description: "已并入 config。",
    inputSchema: { path: z.string(), value: z.any().optional(), op: z.enum(["set", "add", "remove", "unset"]).optional(), dryRun: z.boolean().optional() } },
    async (a) => configSet("config_set", a));

  // ── Wizard: 会话的身份 ─────────────────────────────────────────────────────
  // 一个绑定到聊天的会话就是一个 wizard —— 有名字、有工作区、有职责、有记忆、能生
  // 克隆。这些工具是它认识自己、认识同伴、以及扩编/收编的全部入口。身份本身在
  // spawn 时已经写进了宪章, 所以这里回答的是"此刻"的部分: 上下文用到哪了、
  // 克隆还剩几个、别人是谁。读自己与改身份 (名字 / 职责 / 专长) 是一个工具: 不带参数就是读。
  const identityShape = {
    to: z.string().optional().describe("要改谁: 成员的地址 (分身名 / 领主名, 例如 `corps-2`)。不传 = 改自己; 改别人只有它的直属 parent 或领主分身能改。"),
    name: z.string().optional().describe("新名字, 1-32 位字母/数字/`_`/`-`, 全机唯一。目标是分身时是**新领主名** (该领主全部分身同步改成 新领主名-N; 形如 X-3 的名字直接拒)。"),
    description: z.string().optional().describe("一句话职责, 例如 '盯 corps 主仓的重构与发版'。"),
    expertise: z.string().optional().describe("一句话专长: 熟哪块代码 / 领域 (名册显示它, 派活时据此选人)。传 '-' 清掉。"),
  };
  const setIdentity = async (tool: string, a: { to?: string; name?: string; description?: string; expertise?: string }) =>
    unwrapVia(tool, "wizard_identity", await daemonPost("/wizard/identity", {
      ...(a.to !== undefined ? { to: a.to } : {}),
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.description !== undefined ? { description: a.description } : {}),
      ...(a.expertise !== undefined ? { expertise: a.expertise } : {}),
    }), { name: a.name, description: a.description, expertise: a.expertise });
  register(
    "wizard_whoami",
    {
      title: "Who am I (or change your name / job)",
      description:
        "不带参数 = 读自己此刻的状态: name、cwd / pendingCwd、model、cli、effort、contextTokens、handoffSuggested、clones 与 peers (用户问你在哪、上下文是否该交接、手上有哪些克隆时调用)。" +
        "带 `name` / `description` / `expertise` = 改身份 (不改的别传), 给 `to` 改别人; 返回落定名, 领主改名附领主名与分身清单。",
      inputSchema: currentAddressSchema(identityShape),
    },
    async (a) => (a.to ?? a.name ?? a.description ?? a.expertise) === undefined
      ? unwrap("wizard_whoami", await daemonPost("/wizard/whoami", {}))
      : setIdentity("wizard_whoami", a),
  );
  registerAlias("wizard_identity", { title: "wizard_identity (merged into wizard_whoami)", description: "已并入 wizard_whoami。",
    inputSchema: currentAddressSchema(identityShape) }, async (a) => setIdentity("wizard_identity", a));

  register(
    "wizard_roster",
    {
      title: "Roster pyramid: 在场 → 本群 → 全机",
      description:
        "名册是金字塔, 默认只给 **L0 在场** (≤12 行): 你 + 本群领主 + 本聊天 48h 内动过的化身, 各一行, 尾行全机普查 (N 身份 · M 群 · 忙/闲/冷)。\n" +
        "**升级靠显式参数**: `chat` (聊天名) = **L1 本群** 该聊天全部化身含冷的, 带职责/最近/家谱 (≤40 行); `scope:\"all\"` = **L2 组团** 每个聊天一行名字概览 (≤60 行); 单个成员的详情用 `peek_peer`。\n" +
        "**自动降级**: 你的 ctx 到交接线时只回 L0 并注明 —— 那时候也别拉大表。\n" +
        "`query` 匹配名字/职责/地址, `cwd` 反查工作区, `alive:true` 只看活着的; 这些过滤器对每一层都生效。问了一个名字、它不在本群在场名单里时, L0 尾行会提示升级参数。这是你感知同伴的唯一入口 —— 拿到名字再 chat_ask / peek_peer。",
      inputSchema: {
        query: z.string().optional().describe("在名字 / 职责 / target 里做子串匹配 (不分大小写)。「让懂 X 的那个来看看」就把 X 写在这里。"),
        chat: z.string().optional().describe("升级到 L1: 只看某个聊天的全部化身 (含冷)。聊天名, 或聊天 principal 的一段。「同群有谁」就写你自己的群名。"),
        cwd: z.string().optional().describe("只看工作区路径包含这一段的成员 —— 「谁在 /path 下干活」的反查。"),
        alive: z.boolean().optional().describe("true = 只看 pane 还活着的。默认全给 (冷会话发消息就会被唤醒)。"),
        scope: z.enum(["all"]).optional().describe("升级到 L2: 全机分群概览, 每个聊天一行 (名字串, ≤60 行)。"),
        classes: z.boolean().optional().describe("true = 只列**领主目录** (领主名 · 工作区 · 简述 · 已有分身), 不看成员。人让你把本群 / 本单聊「绑定某个项目 / 身份」时先看它: 已有对应的领主就 `config({path:\"chatPolicy.<本 room 全 id>.steward\", value:领主名})`, 别换工作区。名册行里的「领主 X」是同一个名字。"),
      },
    },
    async ({ query, chat, cwd, alive, scope, classes }) =>
      unwrapText("wizard_roster", await daemonPost("/wizard/roster", {
        ...(query ? { query } : {}),
        ...(chat ? { chat } : {}),
        ...(cwd ? { cwd } : {}),
        ...(alive ? { alive } : {}),
        ...(scope ? { scope } : {}),
        ...(classes ? { classes } : {}),
      })),
  );

  registerAlias("route_candidates", { title: "route_candidates (retired alias)", description: "已摘牌 (下个版本删)。",
    inputSchema: { task: z.string(), cwd: z.string().optional(), tier: z.enum(TIERS).optional(), force: z.boolean().optional(), limit: z.number().optional() } },
    async ({ task, cwd, limit, tier, force }) =>
      unwrapCandidates(await daemonPost("/wizard/route", { task, ...(tier ? { tier } : {}), ...(force !== undefined ? { force } : {}), ...(cwd ? { cwd } : {}), ...(limit ? { limit } : {}) })),
  );

  registerAlias("delegate", { title: "delegate (retired alias)", description: "已退役: 带 to 转 chat_ask, 其余转 spawn。", inputSchema: currentAddressSchema(DELEGATE_SCHEMA) }, runDelegate);
  // 换模型和 spawn 时挑模型是同一条路: 守护进程在目标 pane 里打开 `/model` 列表,
  // 读出这台 CLI 此刻真有的每一项, 挑最接近的, 方向键移过去选中。
  register(
    "set_model",
    {
      title: "Switch a member's model / effort",
      description:
        "给一个**已经在跑**的成员换模型和 / 或推理档位 `effort` (默认你自己, `name` 点名换别人), 只对这个会话生效, 它重启也沿用。口语写要什么 ('opus' / 'sonnet 5' / '最新的 opus'), 守护进程在它的 `/model` 列表里挑最接近的一项; 回包 `model` 是落地的那项, 对不上 (`ok:false`) 时照 `catalog` 重说。换模型会让它的对话缓存整份重读 —— 别来回切。",
      inputSchema: currentAddressSchema({
        model: z.string().optional().describe("要换到哪个模型, 口语化写; 只写家族名 = 那个家族最新的一个。只换 effort 时省略。"),
        effort: z.enum(EFFORTS).optional().describe("顺带 (或只) 换推理档位。"),
        name: z.string().optional().describe("换谁的 —— 成员的名字。省略 = 换你自己。"),
        // 已删: scope:"default" (改全机 CLI 默认归人管 / 走 config)。
        ...legacy({ scope: z.enum(["session", "default"]).optional() }),
      }),
    },
    async (a) => {
      const { model, effort, name } = a;
      const { scope } = a as { scope?: string };
      return unwrap("set_model", await daemonPost("/wizard/model", { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(name ? { name } : {}), ...(scope ? { scope } : {}) }));
    },
  );

  register(
    "spawn",
    {
      title: "Spawn a child 成员 (blank, or forked from a member's context)",
      description:
        "生一个子成员 —— 新的 tmux pane、自己的全局名字 (裸名)、自己的职责, 归你管 (家谱里挂在你名下)。不给 `from` = **白板**, 不继承任何人的上下文, 只拿到身份 (可以去别的目录 `cwd` / 别的聊天); 给 `from` = **fork** 那个成员此刻的上下文, 开局就带着它读过的材料 (公共材料读一次再分出去)。\n" +
        "带上 `text` 就是在它就位的同时开一条 duty (等同一次 chat_ask), 省一次往返; 不带它就位待命, 之后用 chat_ask 找它。已有成员接活不用它, 直接 chat_ask。派新活前先做成本估算: 与在做的同一验收目标 / 续篇、同文件写集冲突、耗时与阻塞; 不相关的新活另起并行 / 新成员, 别塞给正忙的人串行。**默认不带 `room`** (落你和它的 dm / 另开跟进 room); 只有确实需要人与执行者直接对话才传人所在的 room, 需要它看原话 / 图片就用 `forward` 引用那条消息。返回 name、cwd、继承状态、实际模型/档位与警告。" +
        OFFSPRING_TAIL,
      inputSchema: currentAddressSchema({
        ...spawnShape,
        from: z.string().optional().describe(FROM_DOC),
        cwd: z.string().optional().describe(CWD_DOC),
        lead: z.boolean().optional().describe(LEAD_DOC),
        // 已删: task (text 的旧名) · planId (plan 记录已退役)。
        ...legacy({ task: z.string().optional(), planId: z.string().optional() }),
      }),
    },
    bear("spawn"),
  );
  // 旧名 (别名期): 缓存了旧工具表的 pane 仍调得通, 新 pane 看不见 —— 见 createCorpsServer 的 aliases。
  registerAlias("spawn_wizard", { title: "spawn_wizard (renamed: spawn)", description: "已改名 spawn。",
    inputSchema: currentAddressSchema({ ...legacyOffspringShape, cwd: z.string().optional(), lead: z.boolean().optional() }) }, bear("spawn_wizard"));
  registerAlias("clone_wizard", { title: "clone_wizard (merged into spawn({from}))", description: "已并入 spawn({from})。",
    inputSchema: currentAddressSchema({ ...legacyOffspringShape, from: z.string().optional() }) }, bear("clone_wizard"));

  register(
    "pending_items",
    {
      title: "What I dispatched and is still open",
      description:
        "挂起事项全表: 你派出去 (chat_ask / 带 text 的 spawn) 还没了结的每一件 —— 件号、对象、一句话题、为谁派的; 关账只认对方那条 chat_reply 的 status。已交代的、同一对改派了的自动消掉; 不再需要的对那条 id `chat_reply canceled` (提问方撤回)。\n" +
        "领主平时只会在注入尾巴上收到必要的一行增量, 快忘的时候 (交接 / 压缩后、隔了很多轮) 收到一次全表; 其余时候想看就调它。",
      inputSchema: currentAddressSchema({
        name: z.string().optional().describe("看别人的挂起事项 (只读)。省略 = 你自己的。"),
        // 已删: drop / why —— 在 daemon 里就是提问方 chat_reply canceled, 只是换了个入口。
        ...legacy({ drop: z.array(z.string()).optional(), why: z.string().optional() }),
      }),
    },
    async (a) => {
      const { name } = a;
      const { drop, why } = a as { drop?: string[]; why?: string };
      return unwrapText("pending_items", await daemonPost("/pending", { ...(drop?.length ? { drop } : {}), ...(why ? { why } : {}), ...(name ? { name } : {}) }));
    },
  );

  register(
    "stop_wizard",
    {
      title: "Interrupt or end another 成员",
      description:
        "打断或强制结束一个成员。mode='interrupt' 只打断它当前这一轮 (等价于群里的 /stop); mode='end' 强制结束它 (等价于 /kill, 之后再找它是一个空白会话)。加 forget=true 连它的身份记录一起抹掉 (名字、职责、记忆)。撤回你派给它的一件活不用它: 对那条 id `chat_reply canceled`。",
      inputSchema: currentAddressSchema({
        name: z.string().describe(ADDRESS_DOC),
        mode: z.enum(["end", "interrupt"]).optional().describe("'end' 强制结束 (默认); 'interrupt' 只打断当前这一轮。"),
        forget: z.boolean().optional().describe("仅对 end 有效: 连身份记录 (名字/职责/记忆) 一起删除。默认 false —— 身份留着, 下次它回来还是它。"),
        // 已删: turn / force (撤回自己派的那一笔 = chat_reply canceled), 34 天零调用。
        ...legacy({ turn: z.string().optional(), force: z.boolean().optional() }),
      }),
    },
    async (a) => {
      const { name, mode, forget } = a;
      const { turn, force } = a as { turn?: string; force?: boolean };
      return unwrap("stop_wizard", await daemonPost("/wizard/stop", { name, ...(mode ? { mode } : {}), ...(forget ? { forget } : {}), ...(turn ? { turn } : {}), ...(force ? { force } : {}) }));
    },
  );

  register(
    "wizard_remember",
    {
      title: "Write something into your long-term memory",
      description:
        "写一条长期记忆。它不在对话里 —— 每次成员 (重)开会话时重新压进系统提示, 所以能跨 /clear、跨交接、跨重启活下来。作用域: `self` (默认) 只属于你 —— 你若是某个领主的分身 (宪章「我是谁」写着), self 就是**该领主所有分身共享**的长期设定, 该领主每个分身的宪章都带它; `chat` 是**本群共享**的记忆 (这个群里人的习惯、约定), 在这个群出生的每个成员都会读到; `workspace` 是**本工作区共享**的记忆 (这个仓库的硬约束、踩过的坑、'发版前必须更新 CHANGELOG' 这种规矩), 在这个目录下干活的每个成员都会读到; `class` 是**本领主公告** (只限分身): 不是长期记忆, 是要该领主的其他分身**下一条消息**就知道的事, 立即生效、随它们下一次收到的消息带到 (新会话随头一条消息带到), 7 天后自动过期 (只用 note, 不支持 forget)。chat / workspace 存成 markdown (`~/.corps/memory/…`), 人也会直接改; 你写的只是一条**提议**, 由定时的记忆整理者去重、改写、合并 (半小时内), 所以不必先读全文查重, 也别为改一个字反复提交。一条 = 一句规矩 (「什么时候 + 该怎么做」, ≤120 字): 事故经过、排查过程不写, 这次任务的临时状态也不写 (属于交接简报); 没有「下一个成员开局就必须知道」的就不记。选对作用域 —— 属于群/仓库的别只记在自己身上。传 forget (子串匹配) 删掉 / 提议删掉过时的那条。",
      inputSchema: {
        note: z.string().optional().describe("要记住的一句话。"),
        forget: z.string().optional().describe("要忘掉的记忆里的一个子串, 命中的整条删除。"),
        scope: z.enum(["self", "chat", "workspace", "class"]).optional().describe("记在哪: self (默认, 只属于你; 分身 = 该领主所有分身共享设定) / chat (本群共享) / workspace (本工作区共享) / class (本领主公告, 同领主的分身下一条消息收到, 7 天过期)。"),
      },
    },
    async (a) => {
      const { note, forget, scope } = a;
      return unwrap("wizard_remember", await daemonPost("/wizard/remember", {
        ...(scope ? { scope } : {}),
        ...(note ? { note } : {}),
        ...(forget ? { forget } : {}),
      }));
    },
  );

  // 摘牌 (人 z 2026-12-30, 帖 a33fea 1f50ff13.72): 只挂 tools/call, 路由留到下个 minor (T4)。
  registerAlias(
    "user_name_set",
    {
      title: "user_name_set (delisted)",
      description: "已摘牌 (人 2026-12-30 定): 不在工具表里, 在跑 pane 调用照旧生效; 人自己发 /me 设称呼。下个 minor 删。",
      inputSchema: {
        name: z.string().describe("他想被怎么称呼 (1-24 字, 不含换行)。"),
        who: z.string().optional().describe("要改的是谁: 账本行 `[id] 作者: …` 里的作者 id, 或他现在的昵称; 省略 = 你所在 room 里最近说话的人。"),
      },
    },
    async ({ name, who }) => unwrap("user_name_set", await daemonPost("/user/name", { name, ...(who ? { who } : {}) })),
  );

  return server;
};
