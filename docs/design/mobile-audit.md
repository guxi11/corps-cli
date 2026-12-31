# 移动端 UI 盘点 (mobile-audit)

> 范围: `src/web/chat.js` · `src/web/chat.css` · `src/shared/chat-render.ts` 渲染出的 chat 页 / chat detail / rolepage / 「我」面板 (`#me`) / 统计 / 依赖树 (右侧抽屉) / 长消息 · 代码块 · 表格 · 图片。
> 只盘点、不修。基线 `main e6ee06bf` (分支 `wt/mob-audit`)。已有几波修复 (`94774cd1 fdefcd59 091fdcd0 f3562fcf 6c1db460 2c919be1 b6e0ac42 50cd665c 11f3468a`) 不重复报: 已交代卡头 / 小控件 `::after` 热区 / 右栏改右抽屉 / 右滑完成勾子 / 「对谁说」换行 / room sheet 空条 / 点已选中 item 补返回栈, 均已在截图里确认生效。

## 0. 方法与证据说明

- 视口: **390×844** (iPhone 14)、**360×780** (小屏 Android)、**844×390** (横屏)。UA = iOS Safari, `isMobile + hasTouch`。
- `scripts/shot.mjs` 新增 `--viewport WxH` (独立提交 `6ec2d929`; 宽 ≤900 自动按移动端), 复现: `node scripts/shot.mjs --role corps-44 --as <principal> --viewport 360x780 --click 'button.back'`。
- 量尺寸用的是 `--eval` 同款脚本 (一次浏览器会话里串行跑完多个场景, 临时脚本未入库): 横向溢出 `getBoundingClientRect().right > innerWidth`、可点元素 < 40px、可见文本 < 12px、输入框 < 16px、`.scrollWidth > .clientWidth`。
- 下文提到的 `audit-*.json` 是批量脚本的临时输出 (未入库), 其中的数值已原样摘进各条「证据」; 截图都在 `~/.corps/shots/` (本机路径, 下文只写文件名): `audit-m390-*` / `audit-m360-*` / `audit-land-*` (真实守护进程, 登录人 = admin, 只看得到自己的 room); `audit-f390-*` / `audit-f360-*` (夹具页: 真 `chat-http` 路由 + 真 `chat.js`, 合成一条带工具步骤 / 表格 / 代码块 / 长 URL 的进行中 turn —— 登录人的可见范围里没有 turn 记录, 过程框只能这样看); `audit-mod390-modal-*` (搜索 / 创建军团); `audit-sh2-sheet-duties.png` (抽屉依赖树)。
- **局限 (诚实写在前面)**: headless chromium 没有软键盘、没有 iOS 地址栏收缩、没有 WebKit; 键盘 / `visualViewport` / `100vh` / 安全区 / 边缘返回手势只能**读代码 + 读 `visualViewport` 与布局视口的值**判断, 下文标「静态」的条目需真机复核。`env(safe-area-inset-*)` 在 headless 恒为 0。
- 好消息 (无需修): 390 / 360 两档 `documentElement.scrollWidth == innerWidth`, 所有页 (列表 / room / 抽屉 / 统计 / 我) **没有页面级横向溢出**; 输入区 textarea 已是 16px (不触发 iOS 自动缩放); 抽屉 / 返回栈 / 热区补丁在竖屏下行为正确; 长 URL / 长行内代码在 390 与 360 都能换行、不撑破气泡。

## 1. 问题清单

编号 `M-xx`; 优先级按「agent 体验」: **P1** 发话输入 · **P2** 看流式过程 / 工具步骤 / agent 输出可读性 · **P3** 审批 / need 一键回复 · **P4** 切换会话 / room · **P5** 未读与置顶 · **P6** 其余。下文 `chat.css` / `chat.js` 行号是基线 `e6ee06bf` 的。

### P1 — 发话输入

#### M-01 · P1 · 软键盘弹起没有真正的布局应对 (静态, 需真机)
- **现象**: 手机上点输入框后键盘盖住输入区 / 顶栏被顶出屏幕, 是移动端最常见的「发不了话」。当前只有一个 `.kb-up` 类用来去掉 safe-area 垫高, 没有让整页跟着可视区缩放。
- **证据**: `meta viewport` 无 `interactive-widget`; headless 下 `visualViewport` = 布局视口 = 390×844 (`audit-m390-*.json` 的 `vv:[390,844,1]`), 无法触发键盘, 故按代码判。`body { height:100dvh }` 在 iOS Safari / Android Chrome 都**不随键盘收缩** (`dvh` 只跟地址栏)。
- **根因**: `chat-render.ts:102` (viewport meta 缺 `interactive-widget=resizes-content`); `chat.css:52` (`body{height:100vh;height:100dvh}`); `chat.js:6663-6668` (`kbSync` 只监听 `visualViewport` 的 **resize**, 只 `toggle('kb-up')`; 不监听 `scroll` —— iOS 键盘弹起时是 `offsetTop` 变而不是 `height` 变; 也不把 `.thread` 滚到底、不把 textarea 滚入视野)。
- **建议修法**: ① viewport meta 加 `interactive-widget=resizes-content` (Chrome/Android 直接让布局视口随键盘缩); ② iOS: `visualViewport` 的 resize + scroll 里把 `--vvh = vv.height` 写到 `:root`, `body{height:var(--vvh,100dvh)}`, 并用 `vv.offsetTop` 抵消 iOS 把页面推上去的位移; ③ focus / kb-up 时 `thread.scrollTop = scrollHeight` (若原本在底部) 并 `composer.scrollIntoView({block:'end'})`; ④ kb-up 时收起顶栏第二行 (见 M-04)。
- **涉及**: `chat-render.ts` `<head>`; `chat.css` `body` (52) + `.web-composer` / `.kb-up` (962, 1746-1750); `chat.js` 输入区初始化 `initComposer` 尾部 (6655-6670)。

#### M-02 · P1 · 横屏手机 (宽 ≥761px) 落入桌面三栏, 输入框被挤没
- **现象**: 844×390 横屏: 左栏 (`width:max(332px,40vw)`) + 中栏 + (点开后) 右栏并排; 点输入框后中栏只剩 ~210px, **textarea 宽度为 0, 只剩「发送」**, 消息列 94px 宽、逐字换行。
- **证据**: `audit-land-composer.png`; `--eval` 结果 `div.rv-tx sw=1511 cw=94` (`audit-land.json` composer 场景); 同图 composer 高 178 / thread 高 81。`audit-land-room.png`: 横屏点 chat item 不进入「阅读」态, 中栏空白。
- **根因**: 所有窄屏适配都键在 `@media (max-width: 760px)` (`chat.css` 102, 257, 444, 521, 544, 719, 801, 811, 877, 961, 1198, 1404, 1408, 1525, 1663, 1714, 1744, 1756, 1798, 1803, 1825, 1884, 1902, 2115, 2249 共 25 处) 与 JS `narrow()` / `isNarrow()` (`chat.js:1637`, `2573`); 横屏手机宽 > 760 → 走桌面布局, 但高度只有 390。
- **建议修法**: 把「窄屏」定义改成 `(max-width:760px), (pointer:coarse) and (max-height:500px)`: CSS 25 处机械替换 + JS 两处 `matchMedia` 同步 (最好抽成一个 `NARROW_MQ` 常量, JS 用它, CSS 只能字面量重复)。另: 平板竖屏 768 仍是桌面三栏, 属可接受, 不在本条。
- **涉及**: `chat.css` 全部 `@media (max-width:760px)` 开头 (**跨全文件的机械替换, 与其他 CSS 批次冲突面最大, 须串行 —— 见 §3**); `chat.js` `narrow` (1637) / `isNarrow` (2573)。

#### M-03 · P1 · 手机软键盘的回车 = 发送, 无法输入换行
- **现象**: 软键盘没有 Shift; `keydown Enter` 且 `!shiftKey` 即 `sendWeb()` —— 手机上写不了多行消息 (回车直接把半句话发出去)。
- **证据 (静态)**: `chat.js:6659-6662`。textarea 无 `enterkeyhint`。
- **根因**: 桌面快捷键约定直接用到触屏。
- **建议修法**: `matchMedia('(pointer:coarse)')` 为真时 Enter 不拦截 (换行), 靠「发送」钮发; textarea 加 `enterkeyhint="enter"` (触屏) / 桌面 `send`。「发送」钮已有 (有输入才出现, 58×36), 可顺手升到 40 高 (M-05)。
- **涉及**: `chat.js` `initComposer` keydown (6658-6662) 与 textarea HTML (6639 附近)。

#### M-04 · P1 · 输入区 + 顶栏吃掉可视高度, 键盘弹起后 thread 只剩几行
- **现象**: 竖屏空闲时 composer ≈ 90px (「对谁说」独占一行 + 输入气泡); 长文本撑到 `max-height:150px` 时 composer 224px (`audit-m390-composer.png` geom: composer 224 / thread 543); 顶栏两行 (标题 + 头像 / 人数 / 类型) 常驻 77px。键盘 (~300-340px) 弹起后: 844 − 336 − 77 − 224 ≈ 200px 给消息, 横屏更差 (M-02)。
- **根因**: `chat.css:891` (`.wc-bub textarea{max-height:150px}` 固定 px); `chat.css:961-968` 「对谁说」独占行; 顶栏两行无 kb-up 收起。
- **建议修法**: `kb-up` 时 ① 「对谁说」收成输入气泡左侧一枚小 chip; ② textarea `max-height:min(150px, 28dvh)`; ③ 顶栏第二行 (`.ch-who` 的成员条) 隐藏。
- **涉及**: `chat.css` `.web-composer` / `.wc-row` / `.wc-bub textarea` (880-975, 1744-1750) 与 `.chathead` (1404-1410); `chat.js` `kbSync` (6665)。

#### M-05 · P1 · 输入区按钮 36px (低于 40)
- **证据**: `--eval`: `button.wc-to 169x36`、`button.wc-img-btn 40x36`、`button.wc-send 58x36`、`.wc-dsel` 28 (`audit-m390.json` composer.small)。
- **根因**: `chat.css:1773-1780` (`.wc-send{height:36px}` / `.wc-img-btn{width:40px;height:36px}` / `.wc-to{min-height:36px}`) —— 上一波只把热区补到 36。
- **建议修法**: 触屏下统一 `min-height:40px` (发送钮 44×40); 气泡 `min-height` 随之 44。
- **涉及**: `chat.css` 1773-1780 段, 与 M-04 同一区域, 合批。

### P2 — 看流式过程 / 工具步骤 / agent 输出可读性

#### M-06 · P2 · 过程框折叠条 20px、步骤行 28px, 且没有 40px 热区
- **现象**: 「5 步 · 读 1 · 搜 1 …」折叠条是整个过程框的开关, 高 20px、字 11.5px; 展开后每个步骤行 28px (`.px-row`) 点开看工具详情。
- **证据**: 夹具 `audit-f390-wiz-top.png`; `--eval`: `button.rv-tproc-bar 338x20`、`div.px-row 320x28 ×6`、`li.px-step 320x28`。
- **根因**: `chat.css:2232` (`.rv-tproc-bar{min-height:20px}`); `chat.css:1425` (`.px-row{min-height:28px}`); 上一波 `chat.css:1752-1762` 的 `::after` 热区清单里**没有** `.rv-tproc-bar` / `.px-row` / `.steps-head`。
- **建议修法**: 触屏下 `.rv-tproc-bar{min-height:36px}` (视觉不变用 `::after inset:-8px`); `.px-row{min-height:40px}`; 展开态步骤的结果区 `<details><summary>` (`chat.css:1469` 字 10.5px) 同样加高。
- **涉及**: `chat.css` `.rv-tproc*` (2231-2249)、`.rv-inproc .px-*` (1425-1470); `chat.js` 过程块 HTML (3900-3905) 不必动。

#### M-07 · P2 · 只读视图 / 「正在」条常驻吃 ~100px
- **现象**: 进行中的 turn 底部同时有「alice 正在: Bash git push …」(40px) 和「这里是只读视图。要在 web 里说话, 请打开本机 daemon 的 chat …」两行说明 (≈44px), 竖屏 100px 常驻, 且「正在」条里命令被截成 `git push origin wt/…`。
- **证据**: `audit-f390-wiz-top.png` / `-mid.png`。
- **根因**: `chat.js:6171` (只读说明常驻); `chat.css:1509` + 1790-1793 (`.rv-typing` 条)。
- **建议修法**: 只读说明窄屏收成单行小字或首次后可收起 (localStorage); 「正在」条与过程块的 live 标签合并一处显示。
- **涉及**: `chat.js` `wcNote` 一带 (6165-6175); `chat.css` `.wc-note` (884) + `.thread-box .rv-typing` (1509, 1790)。

#### M-08 · P2 · markdown 表格没有横向滚动容器, 列被挤成逐字换行
- **现象**: 5 列表格在 390 上单元格内 `daemon/room-hub.ts` 被拆成 `daemo / n/roo / m- / hub.ts`; 列再多只会更碎, 数据对不上表头。
- **证据**: `audit-f390-wiz-top.png` / `-mid.png` (表格那一段); 360 档同样。
- **根因**: `detail-render.ts:515` (`.md-body table{border-collapse:collapse}` 无 `display:block; overflow-x:auto`); 气泡带 `overflow-wrap:anywhere` 所以 `min-content` 被压到一个字符宽。
- **建议修法**: `.md-body table{display:block;max-width:100%;overflow-x:auto;white-space:nowrap}` (或 `th,td{overflow-wrap:normal; min-width:5em}` + 外层可滚动); `-webkit-overflow-scrolling:touch`; 右缘加渐隐提示可横滑。
- **涉及**: `shared/detail-render.ts` `.md-body` CSS (505-520); 若 `chat.js` 的 markdown-it 渲染 (168-200) 愿意包一层 `<div class="tbl-w">` 更稳。

#### M-09 · P2 · 代码块 / 正文里 `& < > " '` 被双重转义成字面 `&gt;` `&#39;` (非移动端特有, 顺带发现)
- **现象**: wizard 页的气泡里代码 `=>` 显示成 `=&gt;`、`'` 显示成 `&#39;`、URL 里的 `&` 显示成 `&amp;`。
- **证据**: `audit-f390-wiz-mid.png` 的代码块与链接 (`x=1&amp;y=2`); 夹具里 `text` 原文是 `=>` / `'` / `&`。
- **根因**: `detail-render.ts:1135` 把 `escHtml(body)` 放进 `<script type="text/plain" class="md-src">`; `<script>` 内容是原始文本、不做实体解码, `chat.js:197-200` `fillMd` 读 `src.textContent` 得到的仍是 `&gt;` …, markdown-it 再把 `&` 转义一次。
- **建议修法**: 不转义 (改成只处理 `</script` 序列, 如 `body.replace(/<\/(script)/gi,'<\\/$1')`) 或改用 `data-` 属性 / `<template>`。**这是正确性 bug, 手机上尤其刺眼 (代码 / URL 多)**。需读侧同时改 (`fillMd`) 或服务端单改。
- **涉及**: `shared/detail-render.ts:1135`; 读侧 `chat.js:191-207` `fillMd`。写集独立于移动端 CSS。

#### M-10 · P2 · 代码块靠 `pre-wrap` 折行, 缩进被打散
- **现象**: 长代码行折到下一行没有缩进标识, 窄屏上看不出哪是续行 (`audit-f390-wiz-mid.png`: `...inj.tails].filter(Boolean).join(&#39;` 被折成两行)。
- **根因**: `detail-render.ts:510-513` (`.md-body pre{white-space:pre-wrap;overflow-wrap:anywhere}`, `pre code.hljs` 同)。
- **建议修法**: 触屏下 `.md-body pre{white-space:pre;overflow-x:auto}` (与 M-08 同思路: 保结构, 允许横滑), 或折行时加 `text-indent:-2ch;padding-left:2ch` 悬挂缩进。取舍: 代码保真优先于免滑动, 建议横滑。
- **涉及**: `shared/detail-render.ts` `.md-body pre` (510-513), 与 M-08 合批。

### P3 — 审批 / need 一键回复

#### M-11 · P3 · need 回复入口是 11px 的「↩ 回复」, 没有一键回复
- **现象**: 成员向人 `need` 的消息只有一枚 11px 灰字「↩ 回复」(可视 40×20, 靠 `::after` 外撑到 ~52×40), 点了才把引用带进输入框; 没有「同意 / 否 / 选项」快捷回复, 也没有对 need 行的醒目主按钮。每条消息一个 (`×60`), 与「需要回复」标签 (11px) 混在一排。
- **证据**: `audit-m390-room.png`; `--eval`: `button.rv-rep 40x20 ×60`, 字号 11px; `chat.js:3721` 行类 `st-need`, `chat.js:1696` 文案「需要回复」。
- **根因**: `chat.css:975` (`.rv-rep{font-size:11px}`), `chat.js:6888` (`rv-rep` 按钮); 无 need 专属操作条。
- **建议修法**: `st-need` 的消息底部加整宽主按钮「回复」(≥44px, 点击 = 带引用聚焦输入框), need 正文里有「A/B/是否」候选时渲染成 chip 一点即发; 非 need 的「↩ 回复」保持小字但升到 12px。
- **涉及**: `chat.js` 消息行渲染 (3721 附近) + `rv-rep` (6885-6890); `chat.css` `.st-need` / `.rv-rep` (975, 1752)。

#### M-12 · P3 · web 上看得到「等审批」但无法批 (产品缺口, 需 daemon 路由)
- **现象**: 过程框里待审批步骤只有琥珀色「等审批」徽标, 手机上要去企微卡片点 ✅/❌; 在 web 里只能干等。
- **证据**: `audit-f390-wiz-top.png` (`Bash git push origin wt/mob-audit  等审批`)。
- **根因**: 审批卡由 daemon 直推 IM (`daemon/approval.ts`), web 无对应 action 路由 (read-only 设计)。
- **建议修法**: UI 层先做 deep-link / 「去企微批」提示 (零后端); 真正在 web 批需要 daemon 新路由 + 鉴权, 不属纯 UI 适配, 单列需求。
- **涉及**: `chat.js` 步骤渲染 `px-st` 一带 (过程块 3181-3430); 后端另议。

### P4 — 切换会话 / room

#### M-13 · P4 · 从列表点进 room 后顶栏没有返回箭头
- **现象**: 窄屏点 chat item 进 room, `#tb-back` 被隐藏, 顶栏只有标题 + 「成员」+ 头像; 只能靠系统返回手势 / 浏览器后退。企微 / 飞书内置 WebView 的返回在外壳上, iOS「添加到主屏」独立窗口则**没有任何返回**。
- **证据**: `audit-m390-room.png` (顶栏最左是标题 `wezard dev`, 无 ←); 对照 `audit-m390-me.png` / `-stats.png` 有 ←; `audit-f390-wiz-top.png` (深链进入) 有 ←。
- **根因**: `chat.js:1425` / `1439` 点 chat item 时 `S.tbBackOff = true` (设计意图: 侧栏点选是「平级切换」不显示 ←, 见 `5256-5280` 注释), `syncTbBack` (`5280`) `tbb.hidden = S.tbBackOff`。该设计对桌面三栏成立, 对窄屏 (单栏, 列表被 `.reading` 隐藏) 不成立。
- **建议修法**: `narrow()` 时 `syncTbBack` 在 `.reading` 下恒显示 ← (点击 = `history.back()` 或 `setReading(false)`); `tbBackOff` 只在宽屏生效。
- **涉及**: `chat.js` `syncTbBack` (5280) 与 `bindRoomItem` 里的两处 `S.tbBackOff = true` (1425, 1439) —— **同在导航区, 与 M-16 合批**。

#### M-14 · P4 · 输入框字号 < 16px 触发 iOS 自动放大 (搜索 / 创建军团 / 改名)
- **现象**: 聚焦这些输入框后 iOS Safari 会把整页放大; 本页 `body{overflow:hidden}` + 无缩放控件, 用户很难缩回。
- **证据**: `--eval`: `#sk-q fs=15px`、`.wm-filter fs=14px` (`audit-mod390.json` modals), 改名框 inline `font-size:14px`; 截图 `audit-mod390-modal-search.png` / `-create.png`。
- **根因**: `chat.js:5837` (搜索框, 样式 15px); `chat.js:6705` + `.wm-filter` (`chat.css:1002`, 14px); `chat.js:2300` (改名 `<input style="font-size:14px">`); 兑换码 `.wm-in` (6348) 同。
- **建议修法**: 触屏 `input,textarea,select{font-size:16px}` 一条兜底 (`@media (pointer:coarse)`); 去掉 `chat.js:2300` 内联字号。
- **涉及**: `chat.css` `.wm-in` / `.wm-filter` / `.sk-in input` (664-672, 980-1010); `chat.js:2300`。

#### M-15 · P4 · 详情顶栏小控件 20×20 且相邻
- **现象**: 标题旁「改名 ✎」「monitor 👁」各 20×20、间距 4px, 触屏极易点错; `‹ 更早` 59×25。
- **证据**: `--eval`: `button#rv-ttl-edit 20x20`, `button#rv-mon 20x20`, `button#rv-older 59x25` (`audit-m390.json` room.small); `audit-m390-room.png` 顶栏。
- **根因**: `chat.css:1814` (`.rv-ttl-edit`) / `1844` (`.rv-ttl-mon`) / `2116` (`.rv-older`) 都不在 `chat.css:1752-1762` 的热区清单内。
- **建议修法**: 触屏下三者各 `::after inset:-10px` (保持视觉, 热区 ≥40); 两个小图标间距拉到 ≥8px 或移到成员抽屉里。
- **涉及**: `chat.css` 1814-1850、2116; 与 M-05 / M-06 同类 (热区清单), 但写在不同区域。

### P5 — 未读与置顶

#### M-16 · P5 · 置顶 / 完成只能右滑露出, 不可发现, 且与 iOS 边缘返回手势冲突 (静态)
- **现象**: 窄屏列表的 📌 / ✓ 平时隐藏, 只有行内右滑才露出 (`.ci.swiped`); 没有长按菜单 / 可见入口; 右滑从行内任意位置起算 (`dx>36`), 从屏幕左缘 (iOS 边缘返回区 ≈ 20px) 起手会同时触发系统返回。
- **证据**: `audit-m390-list.png` 列表里没有任何置顶 / 完成入口; 代码 `chat.js:1459-1477` (`touchstart/move`, 无起点边距判断); `chat.css:1794-1815` (`.ci.swiped`)。
- **根因**: 上一波 (`f3562fcf`, `2c919be1`) 把右滑做对了、热区做大了, 但入口只有这一个手势。
- **建议修法**: ① 长按 (`contextmenu` / 500ms) 弹出 action sheet: 置顶 / 标记完成 / 标已读 (≥48px 行); ② 右滑起点距左缘 < 24px 时不接管 (让系统返回); ③ 首次进入列表给一次「右滑可置顶」的提示。
- **涉及**: `chat.js` `bindRoomItem` 手势段 (1445-1480); `chat.css` `.ci.swiped` (1794-1815)。与 M-13 同一函数, 合批。

#### M-17 · P5 · 未读角标 10.5px / 他人未读 9px; 页签标题不带未读数
- **证据**: `--eval`: `b.ub 10.5px ×3`; `chat.css:312-322` (`.ub` 16px 高、`.nm .pub` 9px)。`document.title` 只在切 role 时更新 (`chat.js:4892`, `4968`), 无未读前缀; 本页不是 PWA, 后台标签 / 桌面图标上无未读提示。
- **根因**: 角标尺寸为桌面密度设计。
- **建议修法**: 触屏下 `.ub{min-width:18px;height:18px;font-size:12px}`, `.pub` ≥ 11px; 可选: `document.title = '(N) ' + BASE_TITLE` 与 `navigator.setAppBadge`。
- **涉及**: `chat.css` `.ub` / `.pub` (312-330); `chat.js` 标题更新 (4892, 4968) 与 `markSeen`。

### P6 — 其余

#### M-18 · P6 · 依赖树 (抽屉) 一屏只有 ~8 张卡, 默认「全部 60」, 过滤页签 18px
- **现象**: 右抽屉先是 12 行成员 (每行 46px), 依赖树在其后; 默认「全部」(60 张, 其中 41 张「已交代」) 与「进行中 0」两个页签 (59×18 / 62×18) 小到点不准; 每张卡 ≈ 80px, 已交代的卡与进行中的卡同权重。
- **证据**: `audit-m390-sheet.png` (成员区占满首屏), `audit-sh2-sheet-duties.png` (依赖卡); `--eval`: `button.on 59x18`, `button 62x18`, `div.du-m 11px ×60`。
- **根因**: 抽屉内容 `chat.js` `gbody` 渲染; 依赖页签 `chat.css` `.dg-*` / `.rv-act` 无触屏加高。
- **建议修法**: 窄屏抽屉改「成员 / 依赖」两个页签 (顶栏 sticky), 依赖默认选「进行中」(有未交代才有标), 页签 40px 高; 已交代卡折叠成一行。
- **涉及**: `chat.js` 右栏渲染 (`renderSide` / gbody, 2733-2780 附近 + 依赖树渲染段); `chat.css` `.gside.sheet` (1525-1545, 1663-1720, 2115)。

#### M-19 · P6 · 统计 / 我 面板: 顶栏重复返回 + 3 行标题; 统计图只响应鼠标
- **现象**: 左上圆形 `‹` 与右侧「‹ 对话」两个返回并存; 副标题折成 2 行, 顶栏 104px 高; 统计图的十字光标 / tooltip 只绑 `mousemove` / `mouseleave`, 手机上读不到具体数值; 表格最后一列被裁断 (「缓…」) 无渐隐提示; 坐标轴字 10.5px。
- **证据**: `audit-m390-stats.png`, `audit-m390-me.png`; `chat.js:4490-4494`。
- **根因**: `chat.js` 统计面板 `charts.forEach(c => c.onmousemove…)` (4488-4494); 面板顶栏: `header()` 自带「‹ 对话」`#rv-back` (`chat.js:4521` / `4644`, 绑定 `2402`), 而 `#tb-back` 在列表直达面板时仍显示。
- **建议修法**: 窄屏只留一个返回; 副标题单行省略 (可点开); 图表改 `pointerdown/pointermove` (`touch-action:pan-y`) 点按显示, 表格 `.st-tblw` 右缘加渐隐。
- **涉及**: `chat.js` 统计 / 我面板段 (4092-4110, 4488-4500); `chat.css` `.st-*` / `.me-*` (734-830)。

#### M-20 · P6 · 全局 hover 在触屏上粘住; 无 `touch-action: manipulation`; `<head>` 缺移动端元信息
- **现象**: `chat.css` 有 **131** 条 `:hover`, 只有 3 个 `@media (hover:hover)` 块 —— iOS 点一下后 `:hover` 保持, 例如 `.web-talk:hover` 整钮变实心绿 (`chat.css:972`)、`.rv-tproc-bar:hover` (2233)、`.du-dep:hover`; 无 `touch-action:manipulation` (双击按钮会触发双击缩放); 全局无 `-webkit-tap-highlight-color` (灰闪); `<head>` 无 `theme-color` (地址栏 / 状态栏色)、`apple-mobile-web-app-capable`、`apple-touch-icon`。
- **证据**: `grep -c ':hover' chat.css = 131` / `grep -c 'hover: hover' = 3`; `chat-render.ts:101-106`。
- **根因**: hover 规则按桌面写, 上一波只对 `.ci` 做了 `hover:hover` 收口 (`2c919be1`)。
- **建议修法**: 机械地把所有 `:hover` 规则包进 `@media (hover:hover)` (131 处, 跨全文件 → 与 M-02 同属「全文件机械改」); `html{touch-action:manipulation}`; head 加 `theme-color` (跟 `--paper`) / `apple-touch-icon`。
- **涉及**: `chat.css` 全文件 (机械); `chat-render.ts` `<head>` (101-106)。

#### M-21 · P6 · 字号地板: 大量 10–11.5px 元信息
- **证据**: `--eval` 汇总 (room, 390): `button.rv-rep 11px ×60`、`b.du-w 11px ×27`、`span.rv-st 11px ×16`、`i.du-ic 11px ×22`、`span.du-x 11px`、`span.wc-car 10px`、`span.av-x.xs 11px`; 列表: `i.lf-n 10.5px`、`span.ci-nm 11.5px`、`span.ts 11.5px` (实测, 与 `chat.css:295` 写的 12px 不一致, 另有覆盖规则)、`b.ub 10.5px`; 统计: `text 10.5px ×35` (轴)、`th 11.5px`。对比度: `.ci .pv` 色 `#898b8e` 对白底 **3.42:1** (选中行 `#e7f4ec` 上 **3.02:1**), 低于 4.5:1 (`chat.css:296, 1256`)。
- **根因**: 桌面密度。
- **建议修法**: 触屏下元信息地板 12px (徽标 / 轴例外 11px), `.ci .pv` 改 `var(--faint)`(`#626c7b`, 5.3:1)。
- **涉及**: `chat.css` 多处 (合到各区域批次里顺手改, 不单开批)。

#### M-22 · P6 · 列表里 lord 头像内的文字 6–7px
- **现象**: 42px 方块头像里 `lisct-remote` / `P3b 线上验证…` 的字号被 `terrLayout` 缩到 6–7px, 不可读 (装饰性, `aria-hidden`)。
- **证据**: `audit-m390-list.png`; `--eval`: `span.ln 7px ×10`, `span.ln 6px ×16`。
- **根因**: `chat.js:1107` (`font-size:L.fs`, 由最长不可断片段缩放), `chat.css:1318-1320`。
- **建议修法**: 触屏下字号地板 9px, 超长名截成前 4 字 + 色块, 或改用首字。
- **涉及**: `chat.js` `terrLayout` (1095-1110) + `chat.css` `.av.lord` (1318)。

#### M-23 · P6 · 图片: 灯箱用 `100vh`、无缩放 / 下滑关闭; 室内图片出现 2×2px 占位 (待复核)
- **现象**: `.img-dlg{width:100vw;height:100vh}` + `.img-dlg-img{max-height:90vh}` 在 iOS Safari 上 `vh` 含地址栏, 图下沿被工具栏盖住; 无捏合缩放、无下滑关闭、无 safe-area。room 里 `a.rv-imgw 2x2 ×2` 说明两张图片在渲染时尺寸塌成 2×2 (可能是图源已清理 / 未加载, 缺占位 / 失败态)。
- **证据**: `chat.css:2005-2008`; `--eval` 结果 `a.rv-imgw 2x2 ×2` (`audit-m390.json` room.small); `.rv-img` 上限 240px (`chat.css:917`)。
- **建议修法**: `dvh` + `env(safe-area-inset-*)`; 灯箱容器 `touch-action:pinch-zoom`, 下滑关闭; 缩略图加 `min-height` 占位与加载失败态。
- **涉及**: `chat.css` `.img-dlg*` (2005-2010) / `.rv-img` (916-917); `chat.js` 灯箱 (7038 附近)。

#### M-24 · P6 · 其它小项 (低优, 顺带)
- 列表 `button.nav-tool 22×32` / `span.ci-pin-ic 22×22` 平时不可点 (右滑后才 40×40, 已按 `f3562fcf` 设计) —— 仅记录。
- 抽屉 (`.gside.sheet`) 左缘只露 32px 遮罩 (390) / 28px (360), 点遮罩可关, 已被 `6c1db460` 覆盖; 无新问题。
- `chat.css:2115` 的旧 `max-height:72vh` 底部 sheet 规则在抽屉改版后已被覆盖 (computed `max-height:none`), 疑为死代码 (未逐条验证, 删除前需确认)。
- 360 档: 与 390 档对比未发现新增溢出 / 换行 (`audit-m360-*`); 列表 `.ci .ts` 与标题在 360 上被省略更多, 可接受。

## 2. 统计

- 共 **24 条**: P1 **5** (M-01 ~ M-05) · P2 **5** (M-06 ~ M-10) · P3 **2** (M-11, M-12) · P4 **3** (M-13 ~ M-15) · P5 **2** (M-16, M-17) · P6 **7** (M-18 ~ M-24, 其中 M-24 是合并的杂项)。
- **P1~P3 合计 12 条**。
- 标「静态 / 需真机」: M-01, M-03, M-16 (及 M-23 的 `100vh` 部分)。其余有截图或 `--eval` 数值作证。
- 非移动端特有但在移动端最刺眼的: M-09 (双重转义, 正确性 bug)。
- 需后端配合: M-12 (web 内审批); 其余均为纯前端 / 渲染层。

## 3. 按写集分批 (给统筹用)

规则: 「区域」= 同一文件里互不重叠的函数 / 选择器段。同一文件的不同区域可并行 (各自在独立 worktree 上, 最后 rebase 合并, 文本合并不冲突); **同一区域必须串行**。`CHANGELOG.md` 每批都要加条目 → 统一由统筹在合并时拼, 避免 N 个批次改同一行。

| 批 | 内容 | 写集 (文件 · 区域) | 并行? |
|---|---|---|---|
| **A0** (屏障, 先做) | M-02 窄屏定义 (横屏) + M-20 的 `:hover` → `@media (hover:hover)` 机械改 | `chat.css` **全文件** (25 处 `@media (max-width:760px)` + 131 处 `:hover`) · `chat.js:1637, 2573` | **必须独占**: 它碰 chat.css 的每一段, 先合入再放其余批次开工 (或最后做, 但每个批次都要 rebase 一次大 diff, 不推荐) |
| **B1** 输入 / 键盘 | M-01, M-03, M-04, M-05 | `chat-render.ts` `<head>` meta (102) · `chat.css` body (52) + 输入区 (880-980, 1744-1781) + `.chathead` (1404-1410) · `chat.js` `initComposer` (6630-6700) + `kbSync` | A0 之后; 与 B2~B6 写集不相交 (见下) → **可并行** |
| **B2** 过程框 / 流式 | M-06, M-07 | `chat.css` `.rv-inproc .px-*` (1425-1470) · `.rv-tproc*` (2231-2249) · `.rv-typing` (1509, 1790) · `.wc-note` (884) · `chat.js` 过程块 (3181-3430, 3900) + `wcNote` (6165-6175) | **可与 B1 并行** (只有 `.wc-note` 一处与 B1 的输入区相邻, 约定归 B2); B2 与 B4 同动 `chat.js:3700-3990` 消息行渲染 → **B2 → B4 串行** |
| **B3** 渲染内容 (表格 / 代码 / 转义 / 图片) | M-08, M-09, M-10, M-23 | `shared/detail-render.ts` (`.md-body` CSS 505-520, `md-src` 1135) · `chat.js` `fillMd` (168-207) + 灯箱 (7038) · `chat.css` `.rv-img` / `.img-dlg*` (916, 2005) | **可并行** (写集与 B1/B2/B4/B5/B6 都不相交); M-09 是正确性 bug, 建议最先出 |
| **B4** 消息行: need 回复 / 小热区 / 字号 | M-11, M-15, M-17 的 `.pub`, M-21 | `chat.js` 消息行渲染 (3700-3990) + `rv-rep` (6885) · `chat.css` 消息行 (975-980, 1198-1210) + 顶栏小控件 (1814-1850, 2116) | 与 B2 **串行** (同在 chat.js 消息渲染区); 与 B1/B3/B5/B6 并行 |
| **B5** 导航 / 列表 / 未读 / 置顶 | M-13, M-16, M-17 (`.ub` + 标题), M-22 | `chat.js` `bindRoomItem` (1395-1480) + 返回栈 (5262-5345) + `terrLayout` (1095) + 标题 (4892, 4968) · `chat.css` 列表 `.ci*` / `.ub` (283-330, 1198-1330, 1794-1815) | **可并行** (chat.js 导航区与其他批次不重叠); B5 内部 (M-13 / M-16) 同函数, 不要拆给两人 |
| **B6** 抽屉 / 依赖树 / 面板 | M-18, M-19 | `chat.js` 右栏渲染 (2733-2780 + 依赖树渲染) + 统计 / 我 (4092-4110, 4488-4500) · `chat.css` `.gside.sheet` (1525-1545, 1663-1720, 2115) + `.st-*` / `.me-*` (734-830) | **可并行**; 需先确认 B5 不动 `gside` (B5 只改 `bindRoomItem`) |
| **B7** 输入框字号 / 弹框 | M-14 | `chat.css` `.wm-in` / `.wm-filter` / `.sk-in input` (664-672, 980-1010) · `chat.js:2300, 5837, 6348, 6705` | **可并行**, 写集小而独立 |
| **B8** 后端配合 | M-12 | `daemon/approval.ts` + 新 web 路由 + `chat.js` `px-st` | 独立需求, 不排在 UI 适配里 |

并行 / 串行总结:
- **先 A0 (独占), 再并行 B1 ‖ B3 ‖ B5 ‖ B6 ‖ B7**; **B2 → B4 串行** (都动 chat.js 消息行渲染区), B2 可与上面那批并行。
- 建议人力: 3 路并行 —— ① B1 → B7 (输入相关, 顺序做); ② B3 (含 M-09 优先) → B6; ③ B2 → B4 → B5。A0 由统筹自己或第 4 路在最前面做完。
- 每批收尾: `npm run build` + 真机或 `shot.mjs --viewport 390x844 / 360x780 / 844x390` 复拍对照本文截图; 涉及键盘 / 安全区 (M-01 / M-03 / M-23) 必须真机复核, headless 无法证明。
