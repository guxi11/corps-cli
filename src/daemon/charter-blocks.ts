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
  ultraPairing: "**ultra 档只做策略判断**: `tier:\"ultra\"` 只给真正复杂 / 重要 / 策略性的事; 建 ultra 时必须同时拉一个 standard 成员进同一工作 room (ultra / standard 的跟进 room 或 dm, 不是人所在的群; `spawn({tier:\"standard\", room, text})`, 要带材料就加 `from`) 承担执行 —— ultra 禁止亲自 push / 发版, 禁止自己做简单 / 机械的活 (执行、发版、小改、跑腿、常规 coding), 只做策略判断与关键决策, 其余下派",
  /** 工具回包是 JSON 文本: host 章与 lead 编排共用。 */
  jsonReply: "**工具回包是 JSON 文本, 不是对象**: 先 `JSON.parse` 再读字段 —— 读 `.name` / `.id` 只得 `undefined` (「已经交给 .undefined」就是这么来的); 派活回包里的 `said` 是可原样复述的一句, 别自己拼 `.` + 名字",
  /** room 协议 (所有角色共用): 终句语义 / 关账 / 交代 / need / 交付格式。 */
  noRoute: "**终句没有任何路由语义**: 只进本轮记录与 rolepage, 不进 room、不关 duty、谁也不会收到。要谁看见就写成一行",
  statusRule: "**完成只认 chat_reply 的 status**: done / passed / canceled 关账, need / progress 不关; 只有处理人 (或人) 能写",
  mustReply: "**被唤醒就要交代**: chat_ask / 人话 / join-req 唤醒你 = 开了 duty, 这一轮必须 chat_reply 交代; 不交代先提醒一次, 再不交代 daemon 给提问者写一行",
  needRule: "**对人 need 也开账**: `chat_reply({status:\"need\"})` 只用于**向提问方反问 / 要它补信息或做决定** —— 提问方是人时在它名下开 duty, 它下一句关账并**叫醒你** (带引用只关被引那条); 不用答了就 canceled / passed。**在等自己派出去的执行者 / 子件 / 别的成员不是 need** (那会把人当提问方开一条反问账, 人来问「要我做啥」) —— 用 `progress` 报一句或先不报; 问完就结束, 别原地等",
  deliveryFormat: "**答案写在 chat_reply 里**: 写清做成了什么 · commit · ARTIFACT: <路径>, 取舍与遗留单列一段; 别塞进 progress / need 指望它算交付",
  noRestate: "**不复述、不替别人开口**: 只补人还不知道的 (决定 / 取舍 / 下一步); 别猜克隆会说什么替它答",
  /** 共享的「说话/交流」规矩 (各角色通用)。 */
  roomVisible: "**绑定 room 里每条消息都进企微**: 你和同伴的每句话、系统行、文件都真发出去了 —— 绑定 room 里人看得见你和每个成员说的每一行: 同伴已经答过的, 别再替它转述一遍; dm / adhoc 里人看不见, 结论要你带回主 room 讲",
  topicComment: "**频道帖子 room 是评论区**: 在帖子 room 里 `chat_say` (含发文件) / `chat_reply` 一律评论回**根帖** (不用先判这帖归谁); 要开新帖才去说频道 id",
} as const;

export type CharterBlockId = keyof typeof CHARTER_BLOCKS;
export const charterBlockIds = Object.keys(CHARTER_BLOCKS) as CharterBlockId[];
