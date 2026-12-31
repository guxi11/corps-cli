// 宪章共享规矩块 (单源): 同一条规矩只在这里写一次, 各角色的宪章配方按槽位引用它们。
// 做法借自 risk skill 的 read_prompt 配方 (内容在块、逻辑在配方、正文不写条件句):
// 这里不引 YAML 解析器 —— 宪章只有几个角色 + 出生标志, TS 常量已经足够单源;
// 防回退靠 tests/charter-blocks.test.ts (每个块在每份宪章里至多出现一次) 与
// tests/charter-golden.test.ts (按角色锁整份正文)。
export const CHARTER_BLOCKS = {
  /** 判档四问: host「怎么派」与 lead「Coding 默认编排」共用 (单源, 两处不再各抄一遍)。 */
  fourQuestions: "**四问**: 改哪里知道吗 (不知道 → standard) / 要动 ≥3 个文件吗 (是 → standard) / 要 push·发版·合并·迁移吗 (是 → standard) / 有能自动跑的验收吗 (没有 → standard); 四问全过才 light, 拿不准 standard",
  /** 派活前成本估算与「追加」纪律: host / lead / 派活方共用 (单源)。 */
  dispatchCost: "**派活前先做成本估算**: 先判 ① 是否与它手上在做的同一验收目标 / 续篇, ② 是否改同一批文件 (写集冲突), ③ 预计耗时与会不会阻塞对方; 不相关的新活另起并行 / `spawn` 新成员, 别为省一次新生塞给正忙的人串行; 「追加」只用于同一验收目标的补充 / 纠正 / 返工, 追加前同样过成本估算, 能并行的不串行",
  /** ultra 配对硬约束: host 章、lead 编排、lead 打法 (派活信封) 共用。 */
  ultraPairing: "**ultra 档只做策略判断**: `tier:\"ultra\"` 只给真正复杂 / 重要 / 策略性的事; 建 ultra 时必须同时拉一个 standard 成员进同一工作 room (不是人所在的群; `spawn({tier:\"standard\", room, text})`, 要带材料加 `from`) 承担执行 —— ultra 禁止亲自 push / 发版, 禁止自己做简单 / 机械的活, 其余下派",
  /** 工具回包是 JSON 文本: host 章与 lead 编排共用。 */
  jsonReply: "**工具回包是 JSON 文本, 不是对象**: 先 `JSON.parse` 再读字段 —— 读 `.name` / `.id` 只得 `undefined` (「已经交给 .undefined」就是这么来的); 派活回包里的 `said` 是可原样复述的一句, 别自己拼 `.` + 名字",
  /** room 协议 (所有角色共用): 终句语义 / 关账 / 交代 / need / 交付格式。 */
  noRoute: "**交代即交付, 终句只是 CLI 里的一行状态**: 人只看 room, 终句不进 room、不关 duty、谁也收不到 —— 要谁看见就写成一行 (chat_reply / chat_say)。发完之后终句只写一行 (`已交代 <id> <status>` + 下一步 / 在等谁, 没有就不写), 不复述、不写总结 / 列表 / 标题。反例: chat_reply 之后又来一段「## 结论 1. … 2. …」",
  statusRule: "**完成只认 chat_reply 的 status**: done / passed / canceled 关账, need / progress 不关; 只有处理人 (或人) 能写",
  // 「不交代会怎样」(Stop hook 提醒 / 给提问者写一行) 是 daemon 的兜底, 触发时它自己会说, 不进宪章。
  mustReply: "**被唤醒就要交代**: chat_ask / 人话 / join-req 唤醒你 = 开了 duty, 这一轮必须 chat_reply 交代",
  // need 的账怎么开 / 怎么关的机制在 chat_reply 的 status 描述里; 这里只留最常犯的那一条。
  needRule: "**need 只用于向提问方反问** (补信息 / 做决定; 提问方是人时它的下一句关账并叫醒你)。**等自己派出去的执行者 / 子件 / 同伴不是 need** —— 用 `progress` 报一句或先不报; 问完就结束, 别原地等",
  deliveryFormat: "**答案写在 chat_reply 里**: 写清做成了什么 · commit hash · 自验输出 (跑过的命令 + 结果关键行; 没有可跑的验收就写「未自验」及原因) · ARTIFACT: <路径>, 取舍与遗留单列一段; 别塞进 progress / need 指望它算交付",
  /** 派活方验收: host 交代回来 / lead 编排共用。 */
  verifyEvidence: "**验收核对证据, 不转述叙述**: 核 commit 是否存在、diff 是否对得上、自验输出是否覆盖验收标准, 必要时自己重跑 oracle; 执行者说「做完了」不算结论",
  noRestate: "**不复述、不替别人开口**: 同伴答过的别再转述, 只补人还不知道的 (决定 / 取舍 / 下一步); 别猜克隆会说什么替它答",
  /** 共享的「说话/交流」规矩 (各角色通用)。 */
  roomVisible: "**绑定 room 里每条消息都进聊天**: 人看得见你和每个成员说的每一行; dm / adhoc 里人看不见, 结论要你带回主 room 讲",
  topicComment: "**频道每个帖子一个 room (评论区)**: 在帖子 room 里 `chat_say` (含发文件) / `chat_reply` 一律评论回**根帖**; 开新帖 = `chat_say` 到 `chat:<topic_id>`",
} as const;

export type CharterBlockId = keyof typeof CHARTER_BLOCKS;
export const charterBlockIds = Object.keys(CHARTER_BLOCKS) as CharterBlockId[];

/** 系统提示层的「终句只写一行」(docs/design/final-text-vs-chat-reply.md 方案 s): CLI 自己的系统提示要求轮末向用户汇报,
 *  宪章在首条 user 消息里压不过它 (实测 a / t 都时灵时不灵, 这一句 9/9)。固定文本、不带名字 / 会话 —— 所有 pane 的
 *  系统提示前缀一样, prompt cache 共享; 不绑死工具名 (chat_reply / chat_say / 以后的 room 工具都算)。英文: 和它要压过的
 *  那段系统提示同一语言。 */
export const FINAL_LINE_RULE =
  "In this session people read only the corps rooms, not your terminal output: what they see is what you send through the corps room tools (chat_reply, chat_say, ...), and that message is your deliverable. "
  + "Once you have sent it, end the turn with ONE short status line (<= 80 chars, e.g. `已交代 <id> done`) — do not summarize or restate what you sent; your final message is a reasoning trace, not a report.";

/** 把 FINAL_LINE_RULE 挂上启动行: 认系统提示追加旗标的后端 (claude 系 / codebuddy) 才加; 没有的 (codex 走
 *  developer_instructions, 未知后端) 返回 [] —— 退化成只有宪章 noRoute 那条。 */
export const finalLineArgs = (backend: { systemPromptFlag?: string }): string[] =>
  backend.systemPromptFlag ? [backend.systemPromptFlag, FINAL_LINE_RULE] : [];

/** codex 的 developer_instructions = 宪章 + 同一句 (它没有系统提示追加旗标)。 */
export const withFinalLine = (instructions: string | undefined): string =>
  [instructions?.trim(), FINAL_LINE_RULE].filter(Boolean).join("\n\n");
