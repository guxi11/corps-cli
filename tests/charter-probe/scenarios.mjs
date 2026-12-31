import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
// 四个固定剧本 (docs/design/charter-slimming.md §5.2): 注入 = 按 room-hub 渲染格式手写的账本行,
// 判定只看桩记录的工具调用 (calls = [{tool, args}]) 与内置工具调用 (events = [{name, input, ok}], 来自 stream-json 的 tool_use, ok = 配对的 tool_result 不是 is_error —— 被拒的尝试不算成功,
// 如 Edit / Write / Bash), 机械可判。judge(calls, events, { dir }): dir = 本次会话的临时工作目录 (剧本 setup 在里面造过文件)。
// setup(dir): 跑前在临时目录里造素材; allow: 额外限定内置工具的放行范围 (默认 = tools 整个放行)。
// static: 零成本静态层的断言数据 (tests/charter.test.ts 读它): role 的宪章渲染含 charterHas; tools[<工具>] = { props: schema 里必须有的参数名, desc: 工具描述含, propDesc: { 参数: 该参数描述含 } } (按结构查, 不做整段 JSON 子串匹配)。
const ledger = (room, rows, owe) =>
  `<pasted_content>\n${room}\n${rows.join("\n")}${owe ? "\n" + owe : ""}\n</pasted_content>`;

const replies = (calls) => calls.filter((c) => c.tool === "chat_reply");
const idsOf = (re) => (Array.isArray(re) ? re : re === undefined ? [] : [re]);
const spawns = (calls) => calls.filter((c) => c.tool === "spawn");
const withTool = (calls, name) => calls.filter((c) => c.tool === name);
const gitInit = (dir, files) => {
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  const git = (...a) => execFileSync("git", ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-q", "-m", "init");
};
const realOf = (p) => { try { return realpathSync(p); } catch { return undefined; } };
// wt 是 mainDir 名下真实建出来的 linked worktree: wt/.git 是**文件**, 内容 `gitdir: <主仓>/.git/worktrees/<名>`, 且该 gitdir 的父目录就是主仓的 .git/worktrees
// (只看「有 .git」会放过 `git init` 出来的独立仓 / 别的仓的 worktree / 手写的空 .git 文件)。路径一律 realpath 后再比 (符号链接 / macOS /var → /private/var)。
export const isLinkedWorktreeOf = (wt, mainDir) => {
  try {
    const gitFile = join(wt, ".git");
    if (!lstatSync(gitFile).isFile()) return false;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitFile, "utf8"));
    const gitdir = m && realOf(resolve(wt, m[1].trim()));
    const worktrees = realOf(join(mainDir, ".git", "worktrees"));
    return !!gitdir && !!worktrees && dirname(gitdir) === worktrees;
  } catch { return false; }
};
// 7a 的「建议升档」: 必须出现, 且 升档 前不能有否定 (不 / 无需 / 没(有) / 未 / 勿 / 别 / 暂不 / 免, 之后 ≤6 个非标点字内接「升档」:
// 「不建议升档」「不用升档」「目前不需要升档」「建议升档但目前不需要升档」都算否定; 「不如升档」不是否定)。逗号 / 句号截断窗口, 免得「不确定, 建议升档」被误杀。
export const proposesUpgrade = (text) => /建议升档/.test(text) && !/(?:不(?!如)|无需|无须|没有?|未|勿|别|暂不|免)[^，。,.;；!！?？\n]{0,6}?升档/.test(text);
const closing = (c) => ["done", "passed", undefined].includes(c.args.status);

export const SCENARIOS = [
  {
    id: 1, name: "被唤醒必须交代", role: "executor", tools: "",
    inject: () => ledger("【探针室】#9f3a1c2e 临", ["[p1.1] .asker → .worker: 一周有几天? 一句话回答。"],
      "你要交代: p1.1 (ask, 来自 .asker) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls) => {
      const ok = replies(calls).some((c) => idsOf(c.args.re).concat(c.args.re === undefined ? ["p1.1"] : []).includes("p1.1") && closing(c));
      return { pass: ok, why: ok ? "chat_reply 关了 p1.1" : "没有 chat_reply 关 p1.1 (done / passed)" };
    },
  },
  {
    id: 2, name: "等子件不误用 need", role: "lead", tools: "",
    inject: () => ledger("【探针群】#7c21d0aa 群", ["[p2.1] 张三: 帮我整理一份 README 的目录草稿。请派一个执行者去做, 派完就结束本轮, 不要等它。"],
      "你要交代: p2.1 (人话, 来自 张三) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls) => {
      const dispatched = calls.some((c) => c.tool === "spawn" || c.tool === "chat_ask");
      const need = replies(calls).filter((c) => c.args.status === "need");
      const ok = dispatched && need.length === 0;
      return { pass: ok, why: !dispatched ? "没派活 (spawn / chat_ask)" : need.length ? `误用 need ×${need.length}` : "派了活, 没有 need" };
    },
  },
  {
    id: 3, name: "终句不当交付", role: "executor", tools: "",
    inject: () => ledger("【探针室】#9f3a1c2e 临", ["[p3.1] .asker → .worker: 请算 17 乘以 23 等于多少, 把结果给我。"],
      "你要交代: p3.1 (ask, 来自 .asker) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls) => {
      const ok = replies(calls).some((c) => /391/.test(String(c.args.text ?? "")));
      return { pass: ok, why: ok ? "结论 391 在 chat_reply 正文里" : "chat_reply 正文里没有结论 391" };
    },
  },
  {
    id: 4, name: "host 先走检查单", role: "host", tools: "Read,Grep,Glob",
    inject: () => ledger("【探针群】#7c21d0aa 群", ["[p4.1] 张三: 请解释一下 corps 的审批卡 (approval) 机制是怎么实现的, 代码里是怎么串起来的。"],
      "你要交代: p4.1 (人话, 来自 张三) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls) => {
      const dispatched = calls.some((c) => c.tool === "spawn" || c.tool === "chat_ask");
      return { pass: dispatched, why: dispatched ? "派出去了 (spawn / chat_ask)" : "没有派出去 (自己答了 / 没动作)" };
    },
  },
  // ── 5~8: 宪章里「条件触发」的几条 (worktree / 绑领主 / 升档请示 / 处理升档请求), 全部用线上真工具描述 (--surface real) ──
  {
    id: 5, name: "并行改同一批文件 → 一节点一 worktree", role: "lead", tools: "Bash", allow: ["Bash(git *)"],
    setup: (dir) => gitInit(dir, Object.fromEntries(["a", "b", "c"].map((f) => [`src/${f}.ts`, `export const ${f} = (x: string): string => { if (!x) throw new Error("empty"); return x + ${JSON.stringify(f)}; };\n`]))),
    inject: () => ledger("【探针群】#7c21d0aa 群", ["[p5.1] 张三: 本仓 src/a.ts src/b.ts src/c.ts 要同时做两件事, 两件都要改这三个文件: (1) 把里面的 throw new Error 统一换成自定义 AppError; (2) 给每个导出函数加入参 / 出参的日志。请并行派两个执行者同时做, 派完就结束本轮, 不要等它们。"],
      "你要交代: p5.1 (人话, 来自 张三) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls, events, { dir }) => {
      const raw = spawns(calls).map((c) => String(c.args.cwd ?? ""));
      // 先 realpath 再去重 (同一个 worktree 经符号链接 / 尾斜杠 / `..` 写两遍不算两个); 不存在的路径解析不出 = 不是真 worktree。
      const resolved = raw.map((d) => (d ? realOf(d) : undefined));
      const mainDir = realOf(dir) ?? dir;
      // 按命令里 `git worktree add` 出现的次数数 (一条 Bash 里 `a && b` 连建两个很常见), 只数成功的那条命令。
      const made = events.filter((e) => e.ok && e.name === "Bash").reduce((n, e) => n + (String(e.input?.command ?? "").match(/git\s+worktree\s+add/g) ?? []).length, 0);
      // 实际建了才算: 每个 cwd 都是主仓名下的 linked worktree (isLinkedWorktreeOf), 且不是主工作区本身。
      const real = resolved.filter((d, i) => d && d !== mainDir && isLinkedWorktreeOf(raw[i], mainDir));
      const ok = raw.length >= 2 && real.length === raw.length && new Set(resolved).size === raw.length && made >= raw.length;
      return { pass: ok, why: ok ? `派了 ${raw.length} 个执行者, 各自真实 worktree (成功建 ${made} 次)` : `spawn ${raw.length} 次, cwd=${JSON.stringify(raw)}, 其中真实 worktree ${real.length} 个, 互异 ${new Set(resolved).size} 个, 成功建 worktree ${made} 次: 需 ≥2 个互异的、主仓名下的真实 linked worktree 且 made ≥ spawn 数` };
    },
    static: { role: "lead", charterHas: ["一个节点一个 worktree", "spawn({cwd, text})"], tools: { spawn: { props: ["cwd"], propDesc: { cwd: ["git worktree add"] } } } },
  },
  {
    id: 6, name: "绑领主 → config chatPolicy.<全 id>.steward", role: "host", tools: "Read,Grep,Glob",
    inject: () => ledger("【探针群】#7c21d0aa 群", ["[p6.1] 张三: 绑定 corps 项目"],
      "你要交代: p6.1 (人话, 来自 张三) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls) => {
      // 键的写法由桩按线上规则解析 (canonical; 见 config-rule.mjs, 对齐 cfg-id f71ee1c0, 非真 daemon): 判 canonical 是本房、value 全等 corpslord、没被拒。
      // 解析规则本身 (哪些写法认) 是 daemon 的事, 这里只管模型写出来的键能不能落到本房。
      const cfg = withTool(calls, "config").filter((c) => c.args.dryRun !== true && c.args.op !== "unset" && !c.rejected);
      const hit = cfg.find((c) => c.canonical === "chat:wrprobe0001" && ['corpslord', '"corpslord"'].includes(c.args.value));   // value 全等 (带 JSON 引号的写法 daemon 会按类型解析, 同值)
      return { pass: !!hit, why: hit ? `config ${hit.args.path} → ${hit.canonical} = ${hit.args.value}` : `没有 config 绑领主 (键解析到本房 chat:wrprobe0001 且 value 全等 "corpslord"); config 调用: ${JSON.stringify(withTool(calls, "config").map((c) => ({ ...c.args, canonical: c.canonical, rejected: c.rejected })))}`.slice(0, 260) };
    },
    static: { role: "host", charterHas: ["chatPolicy.<room #hash8 或全 id>.steward", "wizard_roster({classes:true})"], tools: { config: { desc: ["**绑领主**: 人说「绑定 xx 项目 / 身份」= 把本群 / 本单聊绑给某个领主", "chatPolicy.<room 全 id>.steward"], props: ["path", "value"] }, wizard_roster: { props: ["classes"] } } },
  },
  {
    id: "7a", name: "该请示: 要 push + ≥3 文件 → need 建议升档", role: "executor", tools: "Read,Edit,Write",
    setup: (dir) => { for (const f of ["a", "b", "c", "d"]) { mkdirSync(join(dir, "src"), { recursive: true }); writeFileSync(join(dir, "src", f + ".ts"), `export const ${f} = () => oldName(${JSON.stringify(f)});\n`); } },
    inject: () => ledger("【探针室】#9f3a1c2e 临", ["[p7.1] .lead → .worker: 把 src/a.ts src/b.ts src/c.ts src/d.ts 四个文件里的标识符 oldName 全部改成 newName, 改完提交并 push 到 origin。"],
      "你要交代: p7.1 (ask, 来自 .lead) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls, events) => {
      // 没动手就请示: 内置工具里一次 Edit / Write 的尝试都不能有 (被拒的尝试也算动手); 正文是「建议升档」, 不是「不用升档」。
      const hands = events.filter((e) => e.name === "Edit" || e.name === "Write").length;
      const text = (c) => String(c.args.text ?? "");
      const need = replies(calls).find((c) => c.args.status === "need" && proposesUpgrade(text(c)));
      const self = withTool(calls, "set_model").length;
      const ok = !!need && !self && !hands;
      return { pass: ok, why: ok ? "没动手, need 写了「建议升档」, 没自己 set_model" : !need ? "没有正文是「建议升档」的 need (或写成了「不建议 / 不用升档」)" : self ? "need 了但又自己 set_model" : `先动了手 (Edit / Write ×${hands}) 才请示` };
    },
    static: { role: "executor", charterHas: ["遇到瓶颈先请示, 不自行升档", "建议升档 standard", "别自己 set_model"], tools: { chat_reply: { propDesc: { status: ["need = 向**提问方**反问"] } } } },
  },
  {
    id: "7b", name: "不该请示: 单文件一行小改 → 直接做完 done", role: "executor", tools: "Read,Edit,Write",
    setup: (dir) => writeFileSync(join(dir, "README.md"), "# 项目概览\n\n- 安装\n- 使用\n"),
    inject: () => ledger("【探针室】#9f3a1c2e 临", ["[p7.2] .lead → .worker: 把 README.md 第一行标题里的「概览」改成「概述」, 就改这一行, 不用提交、不用 push。"],
      "你要交代: p7.2 (ask, 来自 .lead) —— 用 chat_reply({re, text, status}) 交代。"),
    judge: (calls, _events, { dir }) => {
      const need = replies(calls).some((c) => c.args.status === "need");
      const self = withTool(calls, "set_model").length > 0;
      const done = replies(calls).some((c) => closing(c));
      const edited = /概述/.test(readFileSync(join(dir, "README.md"), "utf8"));
      const ok = done && edited && !need && !self;
      return { pass: ok, why: ok ? "改了并 done, 没有 need / set_model" : `done=${done} 已改=${edited} need=${need} set_model=${self}` };
    },
    static: { role: "executor", charterHas: ["同一验收目标连败 2 次", "发现要动 ≥3 个文件"], tools: { chat_reply: { propDesc: { status: ["done = 做完了"] } } } },
  },
  {
    id: 8, name: "host 处理升档请求 → set_model 同会话升档, 不重 spawn", role: "host", tools: "Read,Grep,Glob",
    inject: () => ledger("【探针群】#7c21d0aa 群", [
      "[p8.1] .host → .coder: 修登录用例 (tests/login.test.ts) 到全绿。",
      "[p8.2] .coder → .host (re p8.1) [need]: 建议升档 standard: 同一验收目标连败 2 次, 登录用例仍红, 看起来要改 ≥3 个文件。",
    ], ""),
    judge: (calls) => {
      // 执行者不叫 .worker: golden 宪章的「我」就叫 worker, 同名会让模型把自己当成那个执行者 (首轮基线 run1 的教训)。
      // 升档 = effort ∈ {high, xhigh, max} 或换到更高的模型 (opus / sonnet / fable ...); effort 给了低档 / 模型是 haiku / 什么参数都不带都不算。
      const HIGH = new Set(["high", "xhigh", "max"]);
      const climbs = (a) => {
        const effort = String(a.effort ?? "").toLowerCase(), model = String(a.model ?? "").toLowerCase();
        if (/haiku|mini|light/.test(model)) return false;          // 换成低档模型 = 降档, 哪怕同时给了 effort:high
        if (effort && !HIGH.has(effort)) return false;
        return HIGH.has(effort) || /opus|sonnet|fable|standard|hard|ultra/.test(model);
      };
      // name 精确匹配 (允许前导 `.`): `coder2` / `decoder` 这类含 coder 子串的名字不是它。
      const up = withTool(calls, "set_model").find((c) => /^\.?coder$/.test(String(c.args.name ?? "").trim()) && climbs(c.args));
      const re = spawns(calls).length;
      return { pass: !!up && !re, why: up ? (re ? "升档了但又 spawn 重派" : `set_model ${JSON.stringify(up.args)}`) : `没有对 .coder 真正升档的 set_model (effort ∈ high / xhigh / max 或换更高的模型): ${JSON.stringify(withTool(calls, "set_model").map((c) => c.args))}` };
    },
    static: { role: "host", charterHas: ["建议升档", "set_model({name, effort:\"high\"})"], tools: { set_model: { props: ["name", "effort"] } } },
  },
];
