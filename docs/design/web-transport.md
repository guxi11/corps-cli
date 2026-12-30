# chat: web 接入点 (web transport) —— 契约

> 来源: 人 (帖 d430e2 消息 [1]; 群消息 4bb20c4c.8 / 4bb20c4c.9), 派活 `.corps-4` → `.AliceNash0` (5e4910c9.1)。
> 方案往返: 5e4910c9.2 (初稿) · .5 (登录改为「IM 取凭据 → 页面输入」) · .6 (权限 = allowFrom)。本文件是实现的唯一依据。

## 0. 一句话

rolepage 改称 **chat**: 「corps 的 web 接入点 —— 看全部 room 与成员, 也能以自己的 IM 身份在里面说话」。
IM 消息尾巴里那条链接叫 **chatlink** (就是现在的 `/role?id=…` 只读票据链接)。
只改 UI 文案 / 文档 / CHANGELOG; **代码标识符、`/role` 路由、`?id=` 票据一律不动**。

## 1. 模型

- **人 = 他在某个 IM 上的身份**。web 不发明新账号: 会话绑定一个签发人 `{human, transport, account?}`,
  `human` 就是该人在账本里的作者 id (`Who {kind:"human", id}`: 默认企微 = 裸 userid; 飞书 / Slack / 命名企微 = 带命名空间的 id)。
  他的准入 principal = `isNamespaced(id) ? id : "user:" + id` (与 `inbound.ts` `authPrincipals` 的 sender 同一口径; 实现时抽一个共享纯函数, 别本地再写一遍)。
- **web 写入 = 一条人话行**, 走与 IM 入站同一扇门: `hub.append(room, {author:{kind:"human",id}, kind:"say", text, origin:"inbound", via:"web", ext:<客户端 nonce>, re?})`。
  - 新增 MsgRow 可选字段 **`via?: "web"`** (不新增 MsgOrigin): 所有把 `origin === "inbound"` 当「人话」的读侧 (wake / duty / humanWakeTail / openingOf / perceptron / stats …, 共 ~18 处) 原样成立, 无需逐处补。
  - 镜像规则 `mirrors()` 改为: `origin ∉ {inbound, migrate}` **或 `via === "web"`** (其余条件不变)。即 web 发进绑定 IM room 的话由 bot 代发到该 IM; IM 来的人话照旧不回发。
  - 镜像正文头: `[web] <显示名>：<正文>` (`webSayHead`, `shared/brand-ids.ts`; 显示名 = `/me` 设的用户名表, 没有就用 id)。**记号在前、名字永远不在行首** —— 否则名字 `🫡 corps-4：` 会拼出 session-label 的 `SIGIL name：` 回复头, 被认成成员的气泡 (引用路由 / 署名反解); 同时 `normUserName` 拒掉 SIGIL emoji / 半全角冒号 / 系统作者名 (`corps` 等)。不加 emoji。不开占位气泡。
  - 去重: 客户端每条带 `nonce` (uuid) 落 `ext`; judge 对 inbound 的 ext 去重已存在 (同 room 内同 ext 返回 duplicate)。
- **成员的回复**不需要任何新逻辑: 绑定 room 照常镜像进 IM, web 靠轮询账本看到 (现有 4s tick; 发话成功后立即刷新一次)。

## 2. web 1:1 room (与任一成员对话)

- id: **`web:<enc(human)>|<wizardUid>`**。`enc` = `me-room.ts` 的 `meUser` (无损可逆; 把它挪进 shared 供两处共用)。用成员的实例 uid, 改名不换房。
- kind: `direct` (KIND_SPECS 现成: bound、无点名人话交 host)。`kindOfId` 认 `web:` → `direct`; **`transportOfRoomId` 认 `web:` → `"web"`** (否则现在会落到 wecom 兜底 —— 这是本次最危险的一处, 测试钉死)。
- 开房 / 复用: `POST /api/web/open {to}` → daemon 以 DAEMON 身份 open (title `web · <人名> ↔ .<wizard>`) 并让成员、人入座 (幂等; 已有就直接返回 id)。该成员是房里除人以外唯一的成员 = host。
- 它是账本里的一等 room: duty / 关账 / overdue / stale-gc / rolepage / 搜索照常; 成员用 `chat_reply` / `chat_say` 答, 行 `mirrors()` 为真 → `registry.send` → web 适配器 (no-op ok)。
- 审批卡 / ask 卡按「本轮频道」落在 web 1:1 room: 本轮发生在 `web:…` 时 `cardChannel` 让 `roomOf(key)` 指向该 web room, web 传输把 Card 写成账本 `card` op (同 Card.id 覆盖 = 改卡); `/api/room` 回包带 `cards[]`; 网页渲染并把点击 POST 到 `/api/web/card` → 合成 `CardAction{transport:"web"}` 进同一审批 / ask 链。非 web 轮次的卡仍落成员 home IM。

## 3. web transport 适配器 (`daemon/transport/web/`)

- `TransportId` 加 `"web"`; `owns(room) = room.startsWith("web:")`; `send` 由 daemon 落账本系统行, `sendCard` / `updateCard` 由 daemon 写账本 `card` op, 都不往外部推 (账本就是通道); caps: markdown `plain`、无 placeholder / cards:"native" / cardUpdateWindowMs null / threads false / media "none" / history false。
- 没有入站事件流 (`start` 立即 resolve): web 的写入是 HTTP 路由直接调 humanLine 同款落行函数, 不经 InboundSink (那条路要造 WeCom 形帧, 不值得)。
- `registry` 注册它 (总开关关了也注册 —— 保证 `web:` room 永远不会兜底到企微; 关只是拒绝写路由)。

## 4. 鉴权

### 4.1 凭据 (登录码)

- 取: 人在 IM **单聊**里发 `/chat` (群里发: 回「请在单聊里发 /chat」不签发); 或本机 `corps chat code [--as <principal>]` (控制面 socket + daemon token; 缺省签发人 = 全局 `defaultChat` 若是 `user:` principal, 否则报错要求 `--as`, 且 `--as` 的 principal 必须在某实例 allowFrom 里)。
- 签发前提 (⚑1): 签发人**本人 principal** 在该实例 `allowFromOf(cfg, transport, account)` 里 (或含 `all`)。只靠群放行的人拿不到 (他在 IM 里也没法和 bot 单聊)。
- 形态: **短码** 10 位 Crockford base32 (去 I L O U), 显示 `XXXXX-XXXXX`, 兑换时忽略大小写 / 空格 / 连字符; 外加同批一张 **长码** (32 字节 base64url) 只用于带码 chatlink。两张互为一批: 兑任一张, 整批作废。
- 一次性、**5 分钟**过期; 同一签发人新签一批 → 旧批作废。只存内存 (sha256 hash → 记录), reload 后全部作废 (可接受: 再发一次 `/chat`)。
- 单聊回执: 短码 + 带码 chatlink `<base>/role?id=<该人可用的票据>#c=<长码>` + 一句「页面地址应为 <host:port>, 不是就别输入」+ 有效期。`linkCode:false` 时不给带码链接。
- 兑换失败 (错码 / 过期 / 已用) 一律同一个 401 文案, 不区分原因。

### 4.2 防爆破 (纯判定 `shared/web-auth.ts`, 状态在 daemon 内存)

- 每来源 IP: 每分钟失败 ≤ 5, 超了该 IP 429 到窗口滑过。
- 全局: 每分钟失败 ≤ 20, 超了**暂停兑换 60s 且作废当时全部未兑换的码**, 并给每个受影响签发人的单聊发一行告警。
- 每签发人每小时签发 ≤ 10 批。
- 带码 chatlink 的长码同样计入失败计数。

### 4.3 会话

- `POST /api/web/login {code}` 成功 → `Set-Cookie: corps_chat=<32 字节随机>; HttpOnly; SameSite=Strict; Path=/; Max-Age=<sessionDays>` (+ `Secure` 当请求经 https 反代, 见 4.5)。
- 存 `<stateDir>/web/sessions.json` (目录 0700 / 文件 0600 / 原子写), 每项 `{hash: sha256(cookie), human, transport, account?, issuedAt, expires, lastSeen}`; 不存 cookie 原文。
- 会话身份**只取自凭据签发人**, 与打开页面用的哪张 `?id=` 票据无关: 票据只给读, 有效会话在任何票据的页面上都能显示输入框。
- `POST /api/web/logout` 删本会话; IM 单聊 `/chat logout` 作废该人全部会话。

### 4.4 每次写入重校验 (⚑2 / ⚑3)

写路由 (`say` / `open`) 每次现算, 任一不过 → 403 (正文写明哪一条):
1. 会话有效未过期;
2. 签发人本人 principal 仍在其实例 allowFrom (或 `all`) —— 不在了: 403 **并作废他的全部会话**;
3. 目标 room:
   - **绑定 IM room**: (a) `authPrincipals` 口径任一命中该 room 所属实例的 allowFrom (room principal / 话题容器 / 本人), **且** (b) 此人以人作者身份在该 room 账本里出现过 (**只认他在 IM 里亲口说的 `origin:"inbound"` 且非 `via:"web"` 的行; 「是成员」不算** —— host 能 `room({room, with})` 拉任意 human 入座), 或该 room 就是他自己的单聊 (`user:<id>` / 命名空间等价)。(b) 防止代发进他不在的群; 人在不同传输上 id 不同, (b) 也天然把他限制在自己那个传输。
   - **web 1:1 room**: room id 里的 `enc(human)` 必须等于本人 (别人的 1:1 不可写); 对方成员 uid 必须在名册上。
   - **dm / adhoc / me / container**: 本期一律 403。
4. 正文 1..8000 字; 每会话每分钟 ≤ `perMinute` (缺省 20) 条。

### 4.5 传输安全门槛 (每请求判)

写路由 (含 login) 只在以下之一成立时受理, 否则 403 「明文 HTTP 不受理写入 (见 transports.web.allowPlainHttp)」:
- 请求来自 loopback (含同机 https 反代);
- 请求来自 tailscale 地址 (100.64.0.0/10 / fd7a:115c:a1e0::/48 —— wireguard 已加密);
- `transports.web.allowPlainHttp: true` (**默认 true**: 大多数用户在本地回环或自己的服务器上用, 默认放行局域网 / 公网明文写入; 明文可被嗅探登录码与会话, 需要收紧时显式设 `false`, 只受理前两条)。

**「请求来自」的地址从哪来** (门槛、`clientIpOf` 限流键、`Secure` 判断都按同一个地址):
- 请求直接打到 daemon 的**视图口 TCP**: 就是 TCP 对端地址 (`req.socket.remoteAddress`)。
- 请求来自**控制 socket** (daemon/http.ts 按 listener 给请求打标 `markControlRequest`, 不看 `remoteAddress`; 视图口 TCP 的请求永远不读下面的头, 对端地址取不到 = `unknown` 当公网): 本机进程 (`corps` CLI / 测试) 视同 loopback; **svr 转发来的**请求带 `x-corps-web-client: <浏览器到 svr 的 TCP 对端地址>` (头名走 `shared/brand-ids.ts` 的 `WEB_CLIENT_SUFFIX`, 写 `x-corps-web-client`, 读侧 `headerFrom` 认旧代), daemon 取它当对端地址。**daemon 只在请求来自控制 socket 时才读这个头; 来自视图口 TCP 的一律忽略** (浏览器能随便发头, 控制 socket 才是 0600 的信任边界)。svr 转发时先丢掉浏览器自带的同名头再写真实对端地址; svr 取不到对端地址 = `unknown`, daemon 当公网处理 (不是 loopback / tailscale)。
- 同机反代: 对端地址是 loopback 时 `x-forwarded-for` 取最后一项当限流用的来源 IP、`x-forwarded-proto: https` 决定 `Secure` (规则仍是 `clientIpOf` 那一套; svr 把这两个头原样转给 daemon, svr 自己前面有同机反代时对端 = 反代 = loopback, 与直连 daemon 同口径)。
- 因此 svr 转来的公网明文请求, `allowPlainHttp: false` 时仍是 403; 默认 `true` 时直接受理 (要禁止公网明文 chatlink 登录后发话, 显式设 `allowPlainHttp: false`)。

### 4.6 CSRF / 来源

- 写路由必须带 `x-corps-web: 1` 头 (跨站表单发不出自定义头), 且 `Origin` (若有) 的 host 必须等于请求 `Host`。
- cookie `SameSite=Strict`。

### 4.7 路由面

- 视图端口白名单新增 `WEB_WRITE_ROUTES` (单一来源常量, 与 `CHAT_ROUTE_KEYS` 并列): `GET /api/web/me`, `POST /api/web/login`, `POST /api/web/logout`, `POST /api/web/say`, `POST /api/web/open`, `POST /api/web/room/rename`。
- **服务只在 daemon** (控制面 socket 与视图口都注册)。**svr 把 `WEB_WRITE_ROUTES` 原样转发给同机 daemon 的控制 socket, 鉴权全在 daemon** (svr 不做任何校验 / 不存任何状态): 目标 socket 用 `shared/daemon-addr.ts` 按 svr 所读配置里 daemon 的 stateDir (`daemon.socket` / env `CORPS_DAEMON_SOCK` 优先) 推出, 可用 `--daemon-sock` 覆盖; 方法 / 路径 / body (≤64KB, 超了 413) / `Cookie` / `Host` / `Origin` / `x-corps-web` / `x-forwarded-for` / `x-forwarded-proto` / `content-type` 原样带过去, 其余头 (含 svr 的 bearer、浏览器夹带的控制面凭据) 不带; 状态码 / 响应头 (含 `Set-Cookie`) / body 原样带回。真实客户端地址见 §4.5。daemon 不在 / socket 不通: `GET /api/web/me` → **404** (前端据此退回只读, 显示一行「在 svr 上只读」), 写路由 → **502**。
- 控制面另加 `POST /web/code` (guarded, 给 `corps chat code`)。
- 只读 `?id=` 票据持有者: 没有 cookie → 写路由 401; 只读路由行为不变。

### 4.8 配置 `transports.web` (gate 跟随 transports = hidden; 热生效)

```jsonc
"web": {
  "enabled": true,          // false = 写路由一律 403 (适配器仍注册, 见 §3)
  "sessionDays": 7,
  "allowPlainHttp": true,
  "linkCode": true,         // /chat 回执是否附带码 chatlink
  "autoLoginLink": true,    // 发给本人单聊的 chatlink 自带一次性登录码 (§4.9)
  "perMinute": 20,
  "devNoAuth": false        // 开发期自动登录: 认证层把缺省签发人 (defaultChat 的人) 当作已登录会话, 任何来源都免登录码 / Cookie / ?id= 票据; 默认关, 生产别开
}
```
`instanceCfgOf(cfg, "web")` 必须返回 undefined (web 没有自己的 allowFrom / approvers —— 权限永远是签发人原 IM 实例的)。

### 4.10 开发期热更新 (`transports.web.devNoAuth`, 默认关)

开发时改 `src/web/chat.js` / `chat.css` 刷新浏览器就要看见真页面, 不想每次都走 `/chat` 取登录码 / 带 cookie / 等票据过期:
- **前端资源本来就按 mtime 读盘**: `/chat/app.js` / `app.css` (`shared/web-assets.ts` + `shared/chat-http.ts` 的 `asset` 路由) 每次请求 stat 文件, 变了就重读; ETag 带 mtime, `cache-control: no-cache` —— 改文件刷新即生效, 不必 reload daemon。
- **自动登录是认证层的一条规则, 下游不认 dev 标记**: 登录人只有一处判定 (`daemon/web-chat.ts` `sessionOf` = 有效 Cookie 会话 ?? 自动登录会话)。`devNoAuth: true` 时没有有效 Cookie 的请求以**缺省签发人**的普通会话对待 —— 缺省签发人 = 全局 `defaultChat` 解析出的那个人 (与 `corps chat code` 缺省 `--as` 共用 `defaultIssuer()`; 不是人的 principal / 不在本人实例 allowFrom = 不启用, 与正常登录同一张准入表)。不限来源 (视图口直连 / 控制 socket / 经 svr 转来的 10.x 地址都算, 人 z: 10.35.24.80:17891 也要自动登录); 合成会话与 Cookie 会话同形 (同一 `WebSession` / 限流键), 不落 `sessions.json`; `viewerOf` / `GET /web/who` / `setViewAuthn` 不带任何额外标记, 可见范围仍按登录人的 view-scope 裁。
- **缺 / 失效 `?id=` 的落地是通用规则**: 票据只定位不授权, 任何登录人 (不只 dev 模式) 缺 `?id=` 或 id 失效时都落空票据 (落到登录人自己的页面); `/detail` 闸 `canView` 仍要求有效票据 (无票 404)。未登录一律 401。
- **传输门槛**: 明文门槛防的是明文里的凭证 (登录码 / Cookie); 自动登录模式没有任何可被嗅探的凭证, 写路由的 `judgeTransport` 等价 `allowPlainHttp: true` (`allowPlainHttp || devNoAuth`); CSRF / `judgeRoomWrite` 照旧。`enabled:false` 时自动登录一并失效。
- **svr 路径不再有特判**: `src/svr/view-auth.ts` 只是把 Cookie 转给认证的唯一权威 daemon `GET /web/who` —— 不解释 Cookie、也不假设无 Cookie 即未登录 (无 Cookie 也照问); 默认关时 daemon 回 `{ok:false}` → svr 照旧 401。

### 4.9 链接直接登录 (人 2d2beac6.156「不是说直接登陆吗？直接登就完了」)

bot 发给**某个人本人单聊**的消息, 尾部 `/role` chatlink 自带一张一次性登录码: `<base>/role?id=<票据>#l=<长码>`。点开 → 前端抹掉 fragment → `POST /api/web/login {code}` 换 cookie → 重载取数; 之后同一浏览器再点任何链接不再提示。

- **只发给本人**: 出站中间件 `daemon/login-link.ts` (排在 chat-gate 之后) 只认 `ctx.addr.kind === "direct"` 且 room id 能还原出对端那个人 (`humanOfDmRoom`, `dmRoomOfUser` 的逆: `user:<id>` / `<ns>:user:<id>`)。群 / 帖子 / dm / adhoc 里别人也能点, 带码 = 冒用身份, **连码都不签**; 群链接仍走原来的「需要先登录」提示。
- **码**: 32 字节随机长码, 只存 sha256, 同 `/chat` 一张表一个兑换口 (`redeemCode`; 错码 / 过期 / 已用同一个 401, 计入同样的失败限流)。区别只有: 10 分钟 (`LINK_TTL_MS`) · 一条链接一张 (多入口 / 超长分页的每页各签一张, 一张用一次就废) · **不顶掉**该人手里 `/chat` 的批、也不占 `/chat` 的每小时签发额 · 每人同时有效的封顶 50 张 (超了作废最旧的) · 没有短码 (只能靠链接兑)。签发前提同 ⚑1: 本人 principal 在其实例 allowFrom 里 (不在 = 链接照发, 只是不带码)。
- **绑定签发人**: 会话身份取自签发时绑定的人 (单聊对端), 与 `?id=` 票据无关 —— 码不放宽 view-scope, 登录后能看到什么仍由 `shared/view-scope.ts` 按这个人裁。
- **码在 fragment 里**: 不进服务端日志 / Referer; IM 的链接预览不跑 JS, 不会把码「预览」掉。出站正文里带码的版本只存在于最后一跳 —— 账本、`last-response` 去重键、分页都只见无码的正文。码有效期内仍在聊天记录里: 它等价于「10 分钟内拿到这条消息的人可以登录成他」, 与 `/chat` 回执里的带码链接同一个暴露面。
- **前端**: `#l=` 与 `#c=` 的区别只在已登录时 —— `#c=` 弹框确认换身份 (登录 CSRF 防线), `#l=` (每条出站链接都带) 已登录就静默丢掉 (不换身份, 也不每点一条弹一次框)。兑换失败 (过期 / 已用) 回到现有的登录提示。
- **限制 (遗留)**: 只覆盖走 `registry.send` 的文本 (飞书 / Slack / 命名企微 / 房间镜像等); 默认企微 bot 的占位气泡走 WS 流 (`last-response` 老补丁) 与审批卡里的 `/detail` 链接 (服务端渲染的纯文本 401 页, 没有 JS 能兑码) 暂不带码。reload 后内存里的码全部作废 (再点只是回到登录提示)。关: `transports.web.autoLoginLink:false`。

## 5. HTTP API (前后端契约)

所有写路由: 请求头 `x-corps-web: 1`、`content-type: application/json`; 回包 `{ok:boolean, reason?:string, ...}`。

| 路由 | 请求 | 成功回包 | 失败 |
|---|---|---|---|
| `GET /api/web/me` | (cookie) | `{ok:true, who:{id, name, transport, account?}, rooms:[<可写的绑定 room id>…], anyAgent:true, perMinute}`; 无会话 `{ok:false}` 200 | daemon 不可达时 (svr 转发) 404 |
| `POST /api/web/login` | `{code}` (短码或长码) | `{ok:true, who:{…}}` + Set-Cookie | 401 统一文案 / 429 / 403 (门槛) |
| `POST /api/web/logout` | `{}` | `{ok:true}` + 清 cookie | — |
| `POST /api/web/say` | `{room, text, re?: string, nonce}` | `{ok:true, id:<行 id>, duplicate?:true}` | 401 / 403 (原因) / 429 / 400 |
| `POST /api/web/open` | `{to: <wizard 名或 uid>}` | `{ok:true, room:<web:… id>}` | 401 / 403 / 404 (名册无此人) |
| `POST /api/web/room/rename` | `{room, name}` | `{ok:true, room, name, cleared?:true, changed, messageId?}` | 401 / 403 (不在可见范围) / 404 / 400 (名字太长) |
| `POST /api/web/card` | `{room, card, key, selections?: [{question, ids}]}` | `{ok:true}` (交给审批 / ask / mirror 的 CardAction 处理器) | 401 / 403 (不是自己的 web 对话 / 来源) / 404 (room 或卡片不存在) / 400 |

`GET /api/room` 的回包另带 `cards: [Card & {room, at, updatedAt}]` —— 本 room 及并进来的 web room 的账本 card op (同一 Card.id 只留最新一张)。

`rooms` 是 4.4 ⚑2 的结果快照 (给前端决定在哪些 room 显示输入框); 服务端写入时仍逐条重校验, 前端快照只是 UX。

## 6. 前端 (web/chat.js / chat.css)

- 启动时 `GET /api/web/me`。fragment `#c=…` 存在 → 先 `history.replaceState` 抹掉 fragment (无论成功与否), 再 `POST /api/web/login`; **已登录时不自动兑换** (带码链接可能是别人发来的 = 登录 CSRF): 弹框写明会替换当前身份, 点「确认登录」才兑换 (服务端不预览码属于谁, 所以框里只写得出当前身份)。
- 无会话: 顶栏一个「输入凭据」入口 (弹框: 输入短码, 提示「在 IM 单聊里发 /chat 获取」)。404 (svr 连不上 daemon) → 不显示入口, room 视图底部一行只读说明。
- 有会话: 顶栏显示「以 <名字> 身份 · 退出」; room 视图 (当前 room ∈ `rooms` 或是本人的 `web:` room) 底部出现输入框 (Enter 发送 / Shift+Enter 换行, 发送中禁用, 失败原样显示 reason, 成功后立即重拉该 room)。
- 成员卡片 / 名片上加「对话」按钮 → `POST /api/web/open` → 跳进返回的 room。
- 引用回复: 消息行上「回复」把该行 id 填进 `re` (可选, 不阻塞)。
- 文案改名: 页面标题 / 顶栏 / 说明里的 rolepage / 角色页 → chat; 链接称呼 → chatlink。

### 6.1 输入区的说话对象 (人 4bb20c4c.33)

输入框的对象由当前画面决定, 只有三种; **一律不改写权判定** (每次写仍走 §4.4 的逐条重校验):

| 画面 | 对象 | 规则 |
|---|---|---|
| room, 我能直接发话 (`webCan`) | room 本身 | 里面有 ≥2 位成员 → 输入框同行左侧「对谁说」: 缺省 = host (不选交给 host), 可改选成员 → `say.to`; 没有 host 必须选。monitor 不列 |
| room, 我不能直接写 (dm / adhoc / 没放行 / 容器…) 但里面有成员 | 「我和 ta 的 web 对话」 | 不再写「这个 room 不开放 web 发话」; 改成「私聊」: 缺省 host, 可选成员 → `POST /api/web/open {to}` 再 `say` 进那个 web 1:1 (写权 = 它本来就是我的 room); 发完 toast「已发给 X」+「打开」 |
| 成员的「全部聊天记录」 | 落点行 (chat-workbench §7 P3b) | 默认我和 ta 的 web 1:1, 可切到我有写权且 ta 在座的 room (点名 ta) |

没登录 / 只读部署照旧显示提示; 已登录却没有可说话的对象 (room 里没有成员) = 不画输入框、也不写「不开放」。

**返回 / 退出**: 欠 / 被欠 (右栏) 里的链接 (跳到账所在那一行 / 换到对象的视角) 都压返回栈, 顶栏出「‹ 返回」(= 浏览器后退); 选中着 room 时头右侧有「‹ 全部记录」, 一键清掉 room 选中回到视角成员的全部聊天记录。

## 7. 测试 (tests/, `npx tsx`)

- `tests/web-auth.test.ts` (纯): 短码生成 / 规范化 / 字母表; 一次性 + 过期 + 批作废; 三层限流边界; 4.4 判定 (allowFrom 本人 / 群放行 / `all` / 未出现过的群 / 别人的 web room / dm·adhoc 403); 传输安全门槛 (loopback / tailscale / LAN / allowPlainHttp, 默认 true)。
- `tests/web-transport.test.ts`: `transportOfRoomId("web:…") === "web"`、`kindOfId === "direct"`、`registry.of("web:…")` 是 web 适配器而**不是**企微; `mirrors()` 对 `via:"web"` 为真、对普通 inbound 为假; web 1:1 id 编解码可逆。
- 路由级 (起 http handler, 不起真 daemon 亦可): 只读票据无 cookie 打写路由 401; 缺 `x-corps-web` 403; 错 Origin 403; 登录成功后 say 落行带 via:"web"; 移出 allowFrom 后 say 403 且会话作废。

## 8. 不在本期

跨 IM 人话互相镜像 (同 room 绑飞书 + 企微源); SSE 推送; dm / adhoc 插话。

**遗留 (安全审查 2026-12-28, 人拍板不做)**: N1 `trustProxy` —— 明文门槛与限流键看的是「最后一跳」: peer 是 loopback / tailscale 就放行、不看 `x-forwarded-proto`, 同机明文反代 / frp / ssh -R 隧道后面的公网明文写入照样过门槛 (`allowPlainHttp:false` 形同没开), 纯 TCP 隧道不追加 XFF 时每 IP 限流可用换 XFF 绕过 (全局 20 次那层仍兜住)。要收紧需显式配置 `trustProxy` (loopback 带 XFF 时要求 `x-forwarded-proto: https` 才算加密); 现在会开 `allowPlainHttp` 的部署不受影响。
