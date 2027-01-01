# duty 延迟 (defer): 成员显式声明「N 分钟后再查」

状态: **研究 / 方案, 未实现** (2026-12-31)。起因: z 在帖 1f50ff13.114 问「设置 duty 时能否带延迟 — member 显式声明这条 duty 转为定时 duty, 比如 10 分钟后再检查; 它可以先 idle / 去做别的事, 依赖链检查不因它 idle 就催」。

与已落地的「死叶子」([contract.md](room/contract.md) §overdue「死叶子」, 提交 `0c776e90`) 同一批代码: 死叶子把「处理人没在跑 (闲着 ∧ 无待投递唤醒 ∧ 无日程)」的叶子 5 分钟即催; 本文要解决的是反过来的合法情形 —— 成员**明说**「我先放一放, 到点再看」, 此时 idle 不该被催。 姊妹篇 [bg-task-wake.md](bg-task-wake.md): 成员以为会被 CLI 的后台任务通知叫醒, 而进程换掉后那条通知不会再来 —— daemon 在重生时补一行 `bg-lost`。

## 1. 现有机制里的近似物与缺口

| 机制 | 能做到 | 做不到 (缺口) |
|---|---|---|
| `chat_reply status:"progress"` | 交代这一轮 (`dutyAnswered`, Stop hook 不再提醒); 把 `lastActivity` 推到这一行 → 重新计时 | 只说「做了点什么」, 不说「什么时候再动」。overdue 仍照 `remindMin` 催 (连催 `maxReminds` 次只换来 progress 才收手) |
| `after` (chat_ask / plan_create step) | 前置 duty 全 done 前不唤醒, 前置 done 后 daemon 补叫一次 (`afterWakeDue`); 未满足的 `after` = `ballElsewhere:"wizard"`, 不发 remind、`queuedSelf` 的自派步骤不算停滞 | 前置只能是**另一条 duty**, 没有「时间」前置; 等 10 分钟没法表达 |
| `schedule_task` | 守护进程级定时 (人话 `when`, 含「20 分钟后」→ `once`), 跨重启; `name`+`fresh:false` 注入已有会话 (忙则等, 至多 30 分钟) | ① **与 duty 无绑定**: 不知道它是替哪条 duty 等的, duty 关了它还在; ② 缺省 `fresh` = 到点新起白板 (无上下文、不是 holder), 要续用须 `name` + `fresh:false`; ③ 投递是一句普通 prompt, 不是账本行 (rolepage 的 duty 树看不到「它在等 14:30」); ④ 每次一个任务文件, 对「10 分钟后看一眼」太重; ⑤ 现有死叶子判据把 target / owner 指向 holder 的任一启用任务都当「在跑」, 粗 —— 且**只**关掉 5 分钟早催, 60 分钟常规 remind 照落 |
| overdue 的 busy / parked 跳过 | 跑着这一轮的 holder 整条不催; 停卡的只落一次 group | 只认「此刻在跑」, 不认「已声明稍后」 |
| hub 唤醒泵 | 失败退避 (30s × 2ⁿ, 封顶 30 分钟, 5 次) | 退避是投递失败用的, 不是调用方可设的延迟; `wake` 行没有「不早于」字段 |
| 字段盘点 | — | `MsgRow` / `Duty` / `task-file` 里没有 `snooze` / `defer` / `until` / `notBefore` (在 `shared/room.ts` / `mcp/tools.ts` / `shared/task-file.ts` / `daemon/room-hub.ts` 里 grep 过; `room_read` 的 `since` / `until` 是读过滤, 无关) |

结论: 缺的是**一个绑在 duty 上、有到期时间、到期有动作、可被审计的「我声明稍后」凭证**。现有部件各拿到一半: `schedule_task` 有计时与持久化没有 duty 绑定; `after` 有 duty 绑定与补唤醒没有时间。

## 2. 外部常见做法 (简述)

- **任务系统的 defer / snooze**: Taskwarrior `wait:` / `scheduled:` (到日子前从待办里隐藏)、Things / Todoist 的 defer-until / start date、邮件 snooze —— 共同点: 用户**显式**给一个绝对时间, 到点任务自己回到眼前。
- **告警系统**: PagerDuty snooze、Alertmanager silence —— 静默**必须带到期时间** (`endsAt`), 有上限, 到期自动恢复告警; 防止「静音后遗忘」。
- **控制器 / 队列**: Kubernetes controller 的 `RequeueAfter`、SQS `DelaySeconds` / visibility timeout、Celery `countdown` / `eta` —— 「过 N 秒再叫我一次」是一等公民, 由调度方持有计时, 不靠 worker 自己醒着。
- **工作流引擎**: Temporal 的 durable `Sleep` / timer、AWS Step Functions 的 `Wait` 状态、Airflow sensor 的 reschedule 模式 —— 等待期间不占 worker, 计时落在引擎的持久状态里; Step Functions 另有 heartbeat (定期心跳作存活凭证) 与 task timeout (超时即失败)。
- **提炼出的四条**: ① 显式 ② 有界 (到期时刻 + 最大时长) ③ 到期**主动**触发 (不是等人想起来) ④ 可审计、可封顶 (连续顺延有上限, 否则就是永久静音)。下面的方案按这四条打分。

## 3. 方案对比

共同前提: 延迟的语义 = 「到点前 holder 视为在跑 (不催, 叶子判定保持压住上游); 到点 daemon 叫醒 holder; 叫醒后仍不动才催」。**必须有主动叫醒** —— 只「不催」而没人叫它, 成员 idle 到点也不会去看, 等于把催办换成了遗忘。

### 方案 A: `chat_reply status:"progress"` 带 `checkAfterMin` (账本行字段)

- 成员回 `chat_reply({re, status:"progress", text:"build 跑着, 等它", checkAfterMin:10})`。judge 在落行时用 `ctx.now` 算出绝对时刻 `MsgRow.defer = now + 10min` (纯、可重放)。
- 折叠: `deferOf(s, duty, holder)` = holder 在这条 duty 上最近一行非 daemon 行的 `defer` (之后任何 holder 新行即覆盖 / 清掉)。
- overdue (纯): `defer` 未到期 → `overdueDue` / `overdueStateOf` 整条不落 remind / group / zombie, 看板不算超时; 到期后空闲计时从 `max(last, defer)` 起算。叶子判定 (`buildDependencyLeaf`) 不用改: 延迟中的叶子仍是「可催的叶子」, 上游照旧压住。
- 到点动作 (daemon): 逾期扫描 (60s 节拍) 发现 `defer` 到期且其后无 holder 行、无 `defer-due` trigger → `hub.append` 一行 `trigger sys:"defer-due" to:[holder] re:[duty]` (不吃唤醒预算, 同 overdue-remind), 泵照常投递, 冷 pane 粘贴即复活。此后 holder 不动 → 死叶子路径 (`deadLeafMin`) 在到期 + 5 分钟催, 即「到点未动再催」。
- 防逃避 (在 judge 里): 单次上限 `rooms.defer.maxMin` (缺省 240); 同一锚点 (最后一条非 progress 实质行, 同 overdue 的 `anchorOf`) 之后最多连续顺延 `rooms.defer.maxDefers` (缺省 3) 次, 超限那次字段被忽略、回包 `note` 说明、当普通 progress 处理; 必须带正文 (写清到点查什么); 只有 holder 能声明 (提问方不能替它延迟); `need` / `done` 等状态带它无意义 → 忽略并 note。
- 改动点 (约 8 处): `shared/room.ts` (`MsgRow.defer` / `Draft.defer`、judge 校验与封顶、`deferOf` 折叠); `mcp/tools.ts` chat_reply schema 加一个可选参数 + 一句描述; `daemon/index.ts` `/room/reply` 透传; `shared/room-overdue.ts` (early return + 有效 last); `daemon/room-overdue.ts` (`defer-due` 写入); `shared/config.ts` (`rooms.defer.*`, hot); rolepage 渲染一个「⏳ 14:30」芯片 (`room-view` / `role-render`); 宪章 / 工具描述各一句; 契约文档与测试。
- 老 pane 兼容: 纯加字段。老 pane 缓存的 schema 没有 `checkAfterMin`, 它们看不到也发不出, 行为不变; 老行没有 `defer`, 读侧容忍缺省; 退回老 daemon 时多出的字段被忽略 (只是不再有「延迟」语义, 退化为常规 progress)。新参数要等成员 `handoff` / 重启换新工具表才可见 (同其他新参数); 过渡期它们仍可走 `schedule_task`。
- 优点: 一处声明、绑 duty、进账本 (人在群里就看得见「延后到 14:30」)、到点主动叫醒、封顶内建。缺点: 动 judge 和账本行格式; 一次声明只覆盖一个 holder 的这几条 `re`。

### 方案 B: `schedule_task` 自动登记为「该 duty 的存活凭证」

- `schedule_task` 加可选 `duty:<msgId>`; 任务文件记 `dutyRef`; 死叶子 / 常规 remind 的 `driven` 改为**按 duty** 判: 只有 `dutyRef` 等于这条 duty 且仍会放枪的任务才算凭证 (顺带收紧现在 target / owner 的粗口径, 也消掉 fresh 白板的假阳性)。到点由既有调度器注入。
- 改动点 (约 7 处): `mcp/tools.ts` schedule_task schema; `/tasks/schedule` 路由; `shared/task-file.ts` (`dutyRef` 读写); `scheduledTargetsOf` → 按 duty; `driven` 签名由 `(uid)` 改 `(uid, msg)` 并贯穿 `overdueDue` / `overdueStateOf` / 看板; duty 关账时清理任务 (新增 onClosed 挂钩); 任务到期后自删 (`once` 已放过) 的收尾。
- 优点: 复用现成的持久化 / 热加载 / gate / `list_tasks` 取消; 能表达「每 2 小时看一眼」这类周期等待。缺点: ① 每次「10 分钟后看一眼」要建一个任务文件, 重; ② 到点只是一句 prompt, **不是账本行**, rolepage 的 duty 树不显示、`pending_items` 不知道; ③ 注入有「忙则等 30 分钟」的时延, 不是准点; ④ 没有内建封顶 —— 周期任务挂着就永久免催, 成了逃避通道, 须另加限制; ⑤ 要把 duty 关账与任务清理联动 (新耦合)。

### 方案 C: duty 上的 `until` / `notBefore` 字段 (创建时声明)

- `chat_ask` / `plan_create` step 带 `notBefore:<分钟 | 时刻>`: judge 在落行时 `wake=[]`, daemon 到点补一条 trigger (复用 `afterWakeDue` 那套「补唤醒」, 把时间当作又一种前置)。语义是**提问方 / 自派方**声明「这条活到点才开始」, 开始前 `ballElsewhere` 式不催。
- 改动点 (约 6 处): `MsgRow` / `Duty` 加 `notBefore`; judge 的 wake 落定; `afterWakeDue` 泛化为「前置 ∧ 时间」; `ballElsewhere` / `queuedSelf` 认它; `chat_ask` / `plan_create` schema; 看板。
- 优点: 对「定时 duty」(明早 9 点做、10 分钟后做) 语义最干净, 与 `after` 对称。缺点: 这是**开账时**的声明, 解决不了 z 问的场景 —— 成员已持有一条在做的 duty, 中途「放一放等 10 分钟」; 要靠 `chat_ask({amend, notBefore})` 改自己的账, 绕且 amend 只允许提问方 / host / 直属 parent。

### 对比

| | A progress+`checkAfterMin` | B schedule_task 凭证 | C `notBefore` |
|---|---|---|---|
| 贴合 z 的场景 (持有中放一放) | ✅ | ✅ (重) | ❌ (开账时) |
| 绑 duty、账本可见 | ✅ | ❌ 须另做 | ✅ |
| 到点主动叫醒 | ✅ daemon trigger | ✅ 调度器 (有 30 分钟忙等时延) | ✅ |
| 内建封顶防逃避 | ✅ 单次 + 连续次数 | ❌ 须另加 | ✅ (单次) |
| 改动面 | 8 处, 动 judge | 7 处, 动签名贯穿 | 6 处, 动 wake 落定 |
| 周期性等待 | ❌ (一次一声明) | ✅ | ❌ |

## 4. 与「叶子没在跑就催」的协同

- 延迟 = 声明的「在跑」: A 里 `defer` 未到期 ⇒ 这条 duty 不落任何级别的提醒 (包括死叶子的 5 分钟早催与 60 分钟常规 remind), 看板不算超时; 叶子被压住的上游照旧不催。
- 到点不动再催 = 现有死叶子路径: `defer-due` trigger 是待投递唤醒 → holder 在送达前算「被驱动」; 送达并读后若仍闲着无新行, 空闲计时自 `max(last, defer)` 起, 满 `deadLeafMin` 即催 (催过一次后回常规退避)。**不新增第二套催办**。
- 防「拿延迟逃避」三道: 单次上限、连续顺延次数上限 (超限字段被忽略, 之后回到常规 remind / group / zombie)、每次必须带正文 (写清到点查什么, 群里可见)。`humanMaxReminds` / 人名下的 duty 不受影响 (延迟只对 wizard holder 生效; 对人开的账不该由 wizard 单方面顺延)。
- parked (停在审批卡 / 确认框) 不受 defer 保护: 卡着等人点不是「稍后再看」, `parkedOverdue` 的 group 行照落。
- 现有 `driven` 里「target / owner 指向 holder 的任务」的粗口径: 在 A 落地后可以保留 (只决定要不要提前催), 也可以顺势收紧为 B 的按 duty 判; 两者不冲突。

## 5. 推荐: 方案 A, 分两步

1. **先落 A** (声明 + 到期叫醒 + 封顶); 默认关得掉 (`rooms.defer.maxMin: 0` = 不接受延迟, 参数被忽略并回 note), hot。
2. 之后如需「开账即定时」(明早 9 点做) 再加 C, 与 A 共用「到点写 trigger」的扫描 (`defer-due` / `notBefore-due`), 不另起计时器。B 不作主线: 周期性等待继续用 `schedule_task`, 只在 A 落地后把 `driven` 收紧到「`dutyRef` 命中」若确有需要。

## 6. 风险

- **逃避**: 成员对每条账都 `checkAfterMin:240` 拖着。缓解: 连续顺延次数上限 + 每次可见的正文; 统计里记 `defer` 事件, 超限次数过多的成员在 rolepage 统计里可见。残余: 在上限内仍可拖 `maxDefers × maxMin` (缺省 12 小时) —— 取舍, 比 1d 僵尸线短。
- **延迟中成员死了 / 会话被回收**: 到点 trigger 走泵, 冷 pane 粘贴即复活; 绑定已删 (`stop_wizard end`) 则走既有 `undelivered` 通知提问者, 并由 end 收账。延迟不会让账比现在更难收。
- **时钟 / 重启**: `defer` 是账本里的绝对时刻, daemon 重启不丢; 到点以扫描节拍 (60s) 为精度, 不保证秒级。
- **泄漏 / 重复叫醒**: `defer-due` 以「defer 行之后已有给该 holder 的 defer-due」去重; holder 在到期前回了新行 (含新 defer) 则旧的作废, 不会双叫。
- **心智负担**: 又一个参数。控制在一句宪章 + 一句工具描述, 且只在「progress + 要等外部时钟」时才用; 不用就没有任何行为变化。
- **兼容**: 纯加字段 + 可选参数; 老 pane 看不到新参数 (需 handoff / 重启换工具表), 老行 / 老 daemon 读到多余字段忽略。判定核心 (`deferOf` / 早返回) 是纯函数, 可单测, 沿用 `tests/room-overdue.test.ts` 的口径。
- **与死叶子的耦合**: 死叶子的 `driven` 目前按 holder 判; A 的 `defer` 是按 duty 的纯账本折叠, 两者各自独立生效, 实现时不要把 defer 塞进 `driven` (会混淆「该不该早催」与「该不该催」两层)。
