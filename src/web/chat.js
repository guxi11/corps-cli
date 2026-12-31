// Rolepage SPA —— room 模型之后的一页 IM。
//
//   左栏  对话列表 (领主树; 顶部状态筛选 tabs 固定不滚动, 置顶区与列表一起滚动);
//         顶行 = 标题 + 「创建军团」入口 + 搜索 (图标 + 快捷键 ⌘K) + 登录态; 筛选行右端是「统计」面板钮。
//   右栏  room 历史 (author / to / re / status 都是账本行上的显式字段, 点一条消息可以展开
//         产出它的那一轮的过程框), 或一个 wizard 与它相关的消息 (它说的 / 点名它的 / 回它那几条的)。
//
// 数据面 (全部 GET, ?id= 是票据): /api/world · /api/room · /api/wizard · /api/tool
// 视角状态 (room / role / all) 全在 URL 里。
//
// 无构建步骤: 保持 var / function 写法, 直接被浏览器加载。
(function () {
  var qs = new URLSearchParams(location.search);
  var TOKEN = qs.get('id') || '';
  var ROOM = qs.get('room') || '';
  var ROLE = qs.get('role') || '';
  var MROOMS = (qs.get('mrooms') || '').split(',').filter(Boolean);
  var TICK_MS = 4000, WORLD_MS = 6000;

  var $ = function (s) { return document.querySelector(s); };
  var convsEl = $('#convs'), thread = $('#thread'), inner = $('#thread-in');
  var gside = $('#gside'), chWho = $('#ch-who'), chActs = $('#ch-acts');

  var W = { at: 0, rooms: [], webMerged: {}, nodes: [], channels: [], uidTargets: {}, chatNames: {}, names: {}, degraded: false };
  var D = { mode: '', roomId: '', role: '', uid: '', at: 0, msgs: [], notes: [], total: 0, earlier: '', room: null, label: '', members: [], duties: [], verdicts: {}, monitorRounds: [], monitorShared: false, wizard: null, sessions: [], session: 'all', ledger: true, schedules: [], charterBrief: null, charters: null, stream: null, streamOld: [], streamMore: false, streamSess: '', streamSig: '', stats: null };
  var S = { charter: null, selKey: '', charterTop: null, charterMap: {}, memberRoom: null, hlSel: '' };
  var BASE_TITLE = document.title;   // 服务端注入的「Corps v<版本>」; 各 role 页签标题挂在它前面, 不在前端写死版本
  // 页签标题 = (未读总数) + 正文; 正文记在 S.titleBase, 未读数 (S.unTotal, renderList 累计) 变了只重拼前缀
  var setTitle = function (base) {
    if (base !== undefined) S.titleBase = base;
    var n = S.unTotal || 0;
    document.title = (n > 0 ? '(' + (n > 99 ? '99+' : n) + ') ' : '') + (S.titleBase || BASE_TITLE);
  };
  // 侧栏列表 = 全部 room, 按最近动静降序 (不再有时间窗筛选)。
  // room 的「最近动静」时刻: 最后一行的时刻; 还没有任何行 (刚建的空 chat) 回落到开房时刻 (服务端只在没有 last 时给 openedAt) —— 不沉到列表底。
  var roomAt = function (r) { return r ? (r.last ? r.last.at || 0 : r.openedAt || 0) : 0; };
  var scopedRooms = function () {
    return (W.rooms || []).slice().sort(function (a, b) { return roomAt(b) - roomAt(a); });
  };

  // 打开时的 #锚 (#stats / #me 直达面板): URL 同步 (syncUrl) 会在启动途中把 fragment 抹掉, 所以先记下来。
  var BOOT_HASH = location.hash;
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  // 稳定哈希 → 8 色之一 (人头像底色 / 帖子 room 头像底色, 同一个名字 / id 永远同一色)。
  var hueOf = function (s) { var h = 0; s = String(s == null ? '' : s); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 8; };
  var abortErr = function () { try { return new DOMException('Aborted', 'AbortError'); } catch (e) { var x = new Error('Aborted'); x.name = 'AbortError'; return x; } };
  // 同一 URL 的 GET 在飞时共用一发: 4s 轮询 / 人点开 / 预取常撞在一起, 服务端慢时叠发只会把它压得更慢。
  // 每个调用方拿自己的一份 promise —— 自己的 signal 取消只让自己 reject AbortError, 不连累共享的那发;
  // 所有带 signal 的调用方都走了 (且没有不带 signal 的) 才真掐掉。掐的判定推迟一个微任务: 「取消旧的、同步发同 URL 的新一发」(loadWizard) 直接接上, 不重发。
  var inflight = {};
  var apiShared = function (url) {
    var f = inflight[url];
    if (f) return f;
    var ctl = window.AbortController ? new AbortController() : null;
    f = inflight[url] = { n: 0, ctl: ctl, p: apiFetch(url, ctl && ctl.signal) };
    var done = function () { if (inflight[url] === f) delete inflight[url]; };
    f.p.then(done, done);
    return f;
  };
  var api = function (path, params, signal) {
    var p = new URLSearchParams();
    if (TOKEN) p.set('id', TOKEN);
    Object.keys(params || {}).forEach(function (k) { if (params[k] !== undefined && params[k] !== null && params[k] !== '') p.set(k, params[k]); });
    var url = path + '?' + p.toString();
    if (signal && signal.aborted) return Promise.reject(abortErr());
    var f = apiShared(url);
    f.n++;
    if (!signal) return f.p;
    return new Promise(function (resolve, reject) {
      var left = false;
      var leave = function () { left = true; signal.removeEventListener('abort', onAbort); };
      var onAbort = function () {
        if (left) return;
        leave(); reject(abortErr());
        if (--f.n > 0) return;
        Promise.resolve().then(function () { if (f.n > 0 || !f.ctl) return; if (inflight[url] === f) delete inflight[url]; f.ctl.abort(); });
      };
      signal.addEventListener('abort', onAbort);
      f.p.then(function (j) { if (!left) { leave(); resolve(j); } }, function (e) { if (!left) { leave(); reject(e); } });
    });
  };
  var apiFetch = function (url, signal) {
    return fetch(url, { cache: 'no-store', signal: signal }).then(function (r) {
      // 反代 / 网关在 svr 重启空窗里回的 502 / 503 / 504 (多半不是 JSON): 与连不上同一种失败, 不当业务错误画出来。
      if (r.status === 502 || r.status === 503 || r.status === 504) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      netUp();
      // 数据路由没有登录会话一律 401 {login:true}: 弹「输入凭据」, 登录成功后整页重载 (needLogin 在 web 段里, 见下)。
      if (j && j.login && typeof needLogin === 'function') needLogin();
      return j;
    }, function (e) {
      if (!(e && e.name === 'AbortError')) netDown();   // 被新一发取消不算断线
      throw e;
    });
  };
  // ── 本地缓存 (IndexedDB) ─────────────────────────────────────────────
  // 很薄的一层 kv: 一个库一张表, 值按结构化克隆存 (不经 JSON, 也不像 localStorage 那样开页同步解析)。打不开 (无痕 / 被禁 / 老浏览器) 时
  // 每个操作都静默落空 (get → undefined), 调用方退回只用内存, 不报错。键带类别前缀 (`<cache>|…`), s7 设置页按前缀列 / 估算 / 清理。
  var IDB = (function () {
    var NAME = 'corps.web', STORE = 'kv', dbp = null;
    var open = function () {
      if (dbp) return dbp;
      dbp = new Promise(function (res) {
        try {
          if (!window.indexedDB) { res(null); return; }
          var rq = indexedDB.open(NAME, 1);
          rq.onupgradeneeded = function () { rq.result.createObjectStore(STORE); };
          rq.onsuccess = function () { var db = rq.result; db.onversionchange = function () { db.close(); dbp = null; }; res(db); };
          rq.onerror = rq.onblocked = function () { res(null); };
        } catch (e) { res(null); }
      });
      return dbp;
    };
    // 一次事务: fn(store) 返回 IDBRequest 就取它的 result; 失败 / 不可用 = undefined。
    var run = function (mode, fn) {
      return open().then(function (db) {
        if (!db) return undefined;
        return new Promise(function (res) {
          try {
            var t = db.transaction(STORE, mode), rq = fn(t.objectStore(STORE));
            t.oncomplete = function () { res(rq ? rq.result : undefined); };
            t.onerror = t.onabort = function () { res(undefined); };
          } catch (e) { res(undefined); }
        });
      });
    };
    var inRange = function (prefix) { return prefix ? IDBKeyRange.bound(prefix, prefix + '\uffff') : undefined; };
    return {
      get: function (k) { return run('readonly', function (st) { return st.get(k); }); },
      set: function (k, v) { return run('readwrite', function (st) { return st.put(v, k); }); },
      del: function (k) { return run('readwrite', function (st) { return st.delete(k); }); },
      keys: function (prefix) { return run('readonly', function (st) { return st.getAllKeys(inRange(prefix)); }).then(function (ks) { return ks || []; }); },
      delPrefix: function (prefix) { return run('readwrite', function (st) { return st.delete(inRange(prefix)); }); },
      clear: function () { return run('readwrite', function (st) { return st.clear(); }); },
      // 估算字节数 (JSON 长度 ×2 ≈ UTF-16): 只给设置页偶尔用, 不在热路径上。
      size: function (prefix) {
        return run('readonly', function (st) { return st.getAll(inRange(prefix)); }).then(function (vs) {
          return (vs || []).reduce(function (n, v) { try { return n + JSON.stringify(v).length * 2; } catch (e) { return n; } }, 0);
        });
      },
    };
  })();
  // 缓存登记表: 每类一个名字 / 说明 (设置页显示) / 开关键 (localStorage, '0' = 关; 关了不读不写, 关的那一刻清掉已存的)。
  // 存 IndexedDB 的带键前缀; 只在内存里的 (预取) 带 mem: { stat() → {n, bytes}, clear() }, 由持有那份数据的代码挂上。
  // 设置页 (profile 浮层「本地缓存」, openCachePanel) 按这张表逐类列出, 新加一类只要在这里登记。
  var CACHES = {
    world: { name: '对话列表快照 (世界)', hint: '开页先画上次的列表, 网络回来再对账', prefix: 'world|', flag: 'corps.cache.world' },
    tree: { name: '对话树快照 (duties 树)', hint: '列表里的上下游树', prefix: 'tree|', flag: 'corps.cache.tree' },
    detail: { name: '过程摘要 (卡片详情)', hint: '列表行上「在做什么」的摘要', prefix: 'detail|', flag: 'corps.cache.detail' },
    prefetch: { name: '预取 (内存)', hint: '悬停 / 按下对话时先拉的消息、空闲时先拉的领主列表; 关页即失', flag: 'corps.cache.prefetch', mem: null },
  };
  var cacheOn = function (kind) { try { return localStorage.getItem(CACHES[kind].flag) !== '0'; } catch (e) { return true; } };
  var idbKinds = function () { return Object.keys(CACHES).filter(function (k) { return !!CACHES[k].prefix; }); };
  // 快照归属: (登录人 × 视角 × 来源)。登录人在 /api/web/me 回来前未知, 先用上次确认过的 (WHO_KEY; null = 从没确认过, '' = 未登录却能读数据的部署);
  // 对不上时 noteWho 清掉旧人的快照。来源 = 本页的 origin + 路径 (同一 svr 背后多 daemon 时分不开, 见 web.md)。
  var WHO_KEY = 'corps.web.who';
  var lastWho = (function () { try { return localStorage.getItem(WHO_KEY); } catch (e) { return null; } })();
  // 此刻确认过的登录人: authed = 他的 id, anon = '', 还没问到 / 只读部署 = null (不落盘)。
  var confirmedWho = function () { var st = typeof WEB !== 'undefined' ? WEB.state : 'unknown'; return st === 'authed' && WEB.me && WEB.me.who ? WEB.me.who.id : st === 'anon' ? '' : null; };
  var CACHE_SRC = location.origin + location.pathname;
  var cacheKey = function (kind, who, rest) { return CACHES[kind].prefix + CACHE_SRC + '|' + who + (rest !== undefined ? '|' + rest : ''); };
  // 某人的快照全清 (登出 / 401 / 换人): IndexedDB 里的各类都按人分键。
  var dropCachesOf = function (who) {
    if (who === null || who === undefined) return;
    idbKinds().forEach(function (k) { IDB.delPrefix(CACHES[k].prefix + CACHE_SRC + '|' + who + '|'); IDB.del(cacheKey(k, who)); });
  };
  // 连接中断 (svr 重启 / 网络抖动): 页面不白屏、不清数据 (轮询失败本来就静默), 只挂一条「连接中断, 自动重连…」提示, 并每 1.5s 重取一拍 (世界 + 当前视图),
  // 第一发成功就收掉提示、立刻补一拍 —— 不用等 4s / 6s 的常规轮询, 也不用人去刷新。重启空窗 ≈1~3s, 人通常只看到提示条一闪。
  var NET = { down: false, timer: 0, bar: null };
  var netBar = function (on) {
    if (on && !NET.bar) { NET.bar = document.createElement('div'); NET.bar.className = 'net-bar'; NET.bar.setAttribute('role', 'status'); NET.bar.textContent = '连接中断, 自动重连…'; document.body.appendChild(NET.bar); }
    if (NET.bar) NET.bar.classList.toggle('on', on);
  };
  var netDown = function () {
    if (NET.down) return;
    NET.down = true;
    netBar(true);
    NET.timer = setInterval(function () { if (typeof tick === 'function') tick(); if (typeof loadWorld === 'function') loadWorld(); }, 1500);
  };
  var netUp = function () {
    if (!NET.down) return;
    NET.down = false;
    clearInterval(NET.timer); NET.timer = 0;
    netBar(false);
    // 掉线期间攒下的变化 (新消息 / 世界) 马上补: 不等下一拍常规轮询。
    setTimeout(function () { if (typeof tick === 'function') tick(); }, 0);
  };
  var syncUrl = function () {
    // role (视角) 只要已知就写; room (选中态) 永远写, 没选中写空串: 缺省 = 用票据落点, 空 = 明确不选 (刷新后不会被落点重新选中)。
    var p = new URLSearchParams(location.search);
    if (D.role) p.set('role', D.role);
    p.set('room', D.roomId || '');
    var mrRaw = !D.roomId && S.memberRoom && S.memberRoom.role && (S.memberRoom.role === D.role || isRoleId(S.memberRoom.role));
    var mrooms = mrRaw && S.memberRoom.rooms && S.memberRoom.rooms.length ? S.memberRoom.rooms : [];
    if (mrooms.length) p.set('mrooms', mrooms.join(',')); else p.delete('mrooms');
    p.delete('all');   // 「全部消息」已删: 老链接里的 all=1 在第一次同步时抹掉
    history.replaceState(null, '', location.pathname + '?' + p.toString());
  };
  // 站在谁的位置上: 这个 id 是不是当前视角 (规范身份 / uid 形态都认; 名片还没跟上新 role 时不拿旧名片的 id 充数)。
  var isRoleId = function (id) {
    if (!id || !D.role) return false;
    if (id === D.role) return true;
    if (D.wizard && D.cardRole === D.role && id === D.wizard.id) return true;
    if (!D.uid || D.cardRole !== D.role) return false;
    // role 是 uid 形态 (只在 room 里露过面的 wizard) 时, 别处的节点 id 是它的注册 target: 经名册对回 uid 再比。
    return id === 'uid:' + D.uid || (id.indexOf('uid:') !== 0 && id.indexOf('human:') !== 0 && nodeOf(id).uid === D.uid);
  };
  var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
  var fmtDay = function (ts) {
    if (!ts) return '';
    var d = new Date(ts), t = new Date();
    var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    return d.toDateString() === t.toDateString() ? hm : pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
  };
  var fmtClock = function (ts) {
    var d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  var fmtAgo = function (ts) {
    if (!ts) return '';
    var s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  };
  var fmtTok = function (n) {
    if (!n) return '0';
    if (n < 1000) return String(n);
    if (n < 1e6) { var v = n / 1000; return (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '')) + 'k'; }
    return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
  };
  // 完整时刻 YYYY-MM-DD HH:MM:SS (与服务端 fmtTs 同口径; 断点条的 .s 用它)。
  var fmtTs = function (ms) {
    var d = new Date(ms || 0);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  };
  // ── 结构化数据的渲染: 本轮的账 chips / reminder 折叠块 / 断点条 ──────────
  // 服务端只下发数据 (meta: {model, modelLabel, modelAlt, tier, ctx, done, since, ms}; rems: [{label, machine, raw}];
  // 断点: {cut, at, ...}) —— HTML 由这里拼, 与服务端遗留渲染同结构 (类名一字不差)。
  // 中间过渡: 老服务端仍给 HTML 字符串时原样透传, 新前端不会画花。
  var metaHTML = function (u) {
    if (!u) return '';
    if (typeof u === 'string') return u;
    var out = '';
    if (u.model) out += '<span class="chip model" title="' + esc(u.model) + '">' + esc(u.modelLabel || u.model) + (u.modelAlt ? '<span class="alt"> +' + esc(u.modelAlt) + '</span>' : '') + '</span>';
    if (u.tier) out += '<span class="chip tier">' + esc(u.tier) + '</span>';
    if (u.ctx) out += '<span class="tg-tok" title="上下文峰值">ctx ' + esc(fmtTok(u.ctx)) + '</span>';
    if (u.done) out += '<span class="tg-dur">' + esc(fmtDur(u.ms || 0)) + '</span>';
    else out += '<span class="tg-dur live" data-since="' + esc(u.since) + '"></span>';
    return out;
  };
  var remsHTML = function (list) {
    if (!list) return '';
    if (typeof list === 'string') return list;
    if (!list.length) return '';
    return '<div class="rems">' + list.map(function (r) {
      return '<div class="rem' + (r.machine ? ' rem-m' : '') + '" title="点击展开 / 收起"><span class="rem-tag">&lt;' + esc(r.label) + '&gt;</span>' +
        '<pre class="rem-raw">' + esc(String(r.raw == null ? '' : r.raw).trim()) + '</pre></div>';
    }).join('') + '</div>';
  };
  var CUT_TEXT = { clear: '上下文已清空 · /clear', new: '新会话 · /new', 'switch': '会话已轮换' };
  var markHTML = function (id, cut, at) {
    return '<div class="tg-mark cut-' + esc(cut) + '" data-key="' + esc(id) + '"><span class="l">' +
      esc(CUT_TEXT[cut] || '') + '</span><span class="s">' + esc(fmtTs(at)) + '</span></div>';
  };
  var shortCwd = function (p) {
    var seg = String(p || '').split('/').filter(Boolean);
    return seg.length <= 2 ? (p || '') : '…/' + seg.slice(-2).join('/');
  };
  var copyText = function (t) {
    try { if (navigator.clipboard) navigator.clipboard.writeText(t); } catch (e) { /* 忽略: 复制失败不影响看 */ }
  };
  var mdInst = function () {
    if (!window.markdownit) return null;
    if (!mdInst._i) {
      mdInst._i = window.markdownit({ html: false, linkify: true, breaks: true,
        highlight: function (str, lang) {
          if (window.hljs) {
            try {
              return lang
                ? window.hljs.highlight(str, { language: lang, ignoreIllegals: true }).value
                : window.hljs.highlightAuto(str).value;
            } catch (e) { /* 退回落语言的高亮 */ }
          }
          return '';
        } });
      // 表格自带横滑容器 (M-08): 只有 .tbl-w 滚, 页面不横向溢出; 样式在 shared/detail-render.ts SHARED_CSS。
      var rules = mdInst._i.renderer.rules;
      rules.table_open = function (tk, idx, opts, env, self) { return '<div class="tbl-w">' + self.renderToken(tk, idx, opts); };
      rules.table_close = function (tk, idx, opts, env, self) { return self.renderToken(tk, idx, opts) + '</div>'; };
    }
    return mdInst._i;
  };
  var md = function (text) {
    var i = null;
    try { i = mdInst(); } catch (e) { /* 退回纯文本 */ }
    if (i) return i.render(String(text || ''));
    return '<p>' + esc(text).replace(/\n/g, '<br>') + '</p>';
  };
  // 服务端渲染的 turn 片段把正文原文以 JSON 字符串放在 <script class=md-src> 里 (shared/detail-render.ts mdSrc;
  // 不做 HTML 实体转义 —— script 内容不会被解码, 转义了就是双重转义), 由页面 JSON.parse 还原后填进 .md-body —— 711353b 换读侧时把这一步丢了, 气泡只剩空壳。
  var mdSrcText = function (src) {
    var raw = src.textContent || '';
    try { var v = JSON.parse(raw); if (typeof v === 'string') return v; } catch (e) { /* 老格式: 原文直放 */ }
    return raw;
  };
  var fillMd = function (scope) {
    var i = null;
    try { i = mdInst(); } catch (e) { return; }
    if (!i || !scope) return;
    scope.querySelectorAll('.bubble').forEach(function (b) {
      var src = b.querySelector('script.md-src'), body = b.querySelector('.md-body');
      if (!src || !body || body.dataset.rendered === '1') return;
      var lead = body.querySelector(':scope > .to-in');
      body.innerHTML = i.render(mdSrcText(src));
      if (lead) {
        var p = body.firstElementChild;
        (p && p.tagName === 'P' ? p : body).prepend(lead, ' ');
      }
      body.dataset.rendered = '1';
    });
  };

  // ── 局部更新: 按节点键复用 DOM, 只替换真的变了的块 ─────────────────────
  // 轮询回包变了就整段 innerHTML = html, 会把用户正开着的过程面板 / 工具详情 / 展开的引用 / 选区一起重置。
  // 这里按稳定键对齐新旧节点 (data-id / data-card-id / data-ip / data-use …): 内容没变的旧节点原样留着
  // (连同它里面的展开态、滚动位置、已填好的 markdown), 只有真的变了的那一块才换掉; 换之前把用户改过的
  // 内部状态 (details 展开 / rem 原文 / 系统气泡展开 / 引用「等 N 条」) 搬到新节点上。
  var nodeKeyOf = function (el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.hasAttribute('data-id')) return 'id:' + el.getAttribute('data-id');
    if (el.hasAttribute('data-card-id')) return 'card:' + el.getAttribute('data-card-id');
    if (el.hasAttribute('data-ip')) return 'ip:' + el.getAttribute('data-ip');
    if (el.hasAttribute('data-use')) return 'use:' + el.getAttribute('data-use');
    if (el.id) return 'gid:' + el.id;
    return 'cls:' + el.tagName + '.' + (el.getAttribute('class') || '');
  };
  var detKeyOf = function (d) {
    var s = d.querySelector(':scope > summary');
    return (d.className || '') + '|' + (s ? s.textContent.trim().slice(0, 80) : '');
  };
  var carryNodeState = function (oldEl, newEl) {
    if (!oldEl || !newEl || oldEl.nodeType !== 1 || newEl.nodeType !== 1) return;
    // details 展开态: 同序按「class + 摘要文字」配对搬过去 (新节点还没进文档, 改 open 不触发 toggle 请求)。
    var oldDets = oldEl.querySelectorAll('details'), newDets = newEl.querySelectorAll('details');
    if (oldDets.length && newDets.length) {
      var used = [];
      Array.prototype.forEach.call(newDets, function (d) {
        var k = detKeyOf(d);
        for (var i = 0; i < oldDets.length; i++) {
          if (used[i] || detKeyOf(oldDets[i]) !== k) continue;
          used[i] = 1;
          if (oldDets[i].open) d.open = true;
          break;
        }
      });
    }
    // 提醒标签 ⟨rem⟩ 的「看原文」、系统气泡的展开、引用「等 N 条」的展开
    oldEl.querySelectorAll('.rem.raw').forEach(function (r, i) { var n = newEl.querySelectorAll('.rem')[i]; if (n) n.classList.add('raw'); });
    if (oldEl.classList.contains('open') && newEl.classList.contains('by-sys')) newEl.classList.add('open');
    var oldQ = oldEl.querySelectorAll('.rv-quote'), newQ = newEl.querySelectorAll('.rv-quote');
    oldQ.forEach(function (q, i) {
      var rest = q.querySelector('.rq-rest'), n = newQ[i];
      if (!rest || rest.hidden || !n) return;
      var nr = n.querySelector('.rq-rest'), nb = n.querySelector('.rq-more');
      if (nr) nr.hidden = false;
      if (nb) { nb.setAttribute('aria-expanded', 'true'); nb.classList.add('on'); }
    });
    newEl.querySelectorAll('details.tool-call[open]').forEach(function (d) { loadTool(d); });
  };
  // opts.same(oldEl, newEl): 容器自己判「这个节点内容没变」 (节点可能被用户在本地展开/填过, 不能只比 _src)。
  var patchChildren = function (container, html, opts) {
    var tpl = document.createElement('template');
    tpl.innerHTML = html;
    var fresh = Array.prototype.slice.call(tpl.content.childNodes);
    var oldNodes = Array.prototype.slice.call(container.childNodes);
    var oldByKey = {};
    oldNodes.forEach(function (n) { if (n.nodeType === 1 && n._k) oldByKey[n._k] = n; });
    var baseCount = {}, next = [];
    fresh.forEach(function (n) {
      if (n.nodeType !== 1) { next.push(n); return; }
      var base = nodeKeyOf(n), idx = baseCount[base] = (baseCount[base] || 0) + 1;
      var k = idx > 1 ? base + '#' + idx : base;
      var src = n.outerHTML;
      var old = oldByKey[k];
      if (old && old.tagName === n.tagName && ((old._src === src) || (opts && opts.same && opts.same(old, n)))) { next.push(old); oldByKey[k] = null; return; }
      if (old) carryNodeState(old, n);
      n._k = k; n._src = src;
      next.push(n);
    });
    oldNodes.forEach(function (o) {
      if (next.indexOf(o) >= 0) return;
      if (o.parentNode === container) container.removeChild(o);
    });
    for (var i = 0; i < next.length; i++) {
      var cur = container.childNodes[i];
      if (cur !== next[i]) container.insertBefore(next[i], cur || null);
    }
    while (container.childNodes.length > next.length) container.removeChild(container.lastChild);
  };

  // ── 名字 / 节点 ────────────────────────────────────────────────────
  var nodeIdOf = function (who) {
    if (!who) return '';
    if (who.kind === 'wizard') return W.uidTargets[who.id] || ('uid:' + who.id);
    if (who.kind === 'human') return 'human:' + who.id;
    return '';
  };
  // 名册还没到 (svr 刚重启, 下一次推送最长 30s 才来) / 名字取不到时, 服务端会拿 id 当名字: 会话 key、uid、room id 永远不是名字。
  // 与 shared/session-label.ts 的 displayName 同一条回落: 有 `#slot` 就用 slot, 否则宁可显示省略号占位也不露 id。
  var ID_LIKE = /^(?:uid|user|chat|group|wezard|dm|adhoc):|^w[0-9a-f]{12}$/;
  // 没设显示名的外传输用户, 名字是 `me-feishu-ou_5062c0…` 这类由 open id 拼出来的东西: 永不露原始 id, 取不到名字就只留 4 位短 hash (全 id 在服务端 / tooltip)。
  var OPENID = /(?:[a-z]+-)*(?:ou|oc|om)_([0-9a-f]{6,})[0-9a-f]*/gi;
  var safeName = function (s) {
    s = String(s == null ? '' : s).replace(/^(?:feishu|slack|wecom|weixin)(?:@[^:]+)?:(?:user|chat|thread):/i, '').replace(OPENID, function (_, h) { return '用户 ' + h.slice(0, 4); });
    if (!ID_LIKE.test(s)) return s;
    var h = s.indexOf('#');
    return h >= 0 && h < s.length - 1 ? s.slice(h + 1) : '…';
  };
  // W.nodes 一次拉一份新数组: 按引用建一张 target → node 表, 列表 31 行 × 4 头像不再各扫一遍 57 个节点。
  var nodeIdx = null, nodeIdxOf = null;
  var nodeOf = function (id) {
    if (nodeIdxOf !== W.nodes) { nodeIdxOf = W.nodes; nodeIdx = {}; W.nodes.forEach(function (n) { if (!(n.target in nodeIdx)) nodeIdx[n.target] = n; }); }
    if (nodeIdx[id]) return nodeIdx[id];
    var uid = id.indexOf('uid:') === 0 ? id.slice(4) : '';
    var human = id.indexOf('human:') === 0;
    var name = uid ? (W.names[uid] || uid) : human ? (W.names[id.slice(6)] || id.slice(6)) : id;
    return { target: id, kind: human ? 'human' : 'wizard', name: safeName(name), label: human ? '👤' : WZ.tierEmoji(), rels: [] };
  };
  // room 的名字 = 它的显示名 (host 起的 title > 聊天名 > 没起名的 dm / adhoc 用成员名 > 一个短代号)。
  // 不再有「私聊」「临时 room」兜底: 认不出是哪件事。成员名拼法与 shared/room-label.ts 同口径。
  var memberNames = function (r) {
    var ns = (r && r.members || []).map(function (m) { return safeName(m.name); }).filter(function (n, i, a) { return n && a.indexOf(n) === i; });   // 同名只算一位 (与 shared/room-label.ts 同口径)
    if (ns.length <= 1) return ns[0] || '';
    if (ns.length === 2) return ns.join(' ↔ ');
    return ns.slice(0, 3).join('·') + (ns.length > 3 ? ' 等' + ns.length + '人' : '');
  };
  // 图上的频道名四级: 服务端真名 (channels[].name / 频道 room 的人起 title) > chatNames['chat:<id>']
  // 的兜底名 (cwd 仓目录名, 有信息量: 频道就是这个项目) > id 前 8 位。写 wrc.channel.name 就落在第一级。
  var channelName = function (id, name) {
    // 服务端占位 (`chat:<id>` / 外传输容器的裸 id) 不算名字。顺序: 服务端真名 (人起的名 > 群标题 > 聊天名) > 聊天名表 > 企微频道 id 前 8 位;
    // 外传输容器 (飞书话题群) 都没有时写「未命名话题群」, 不拿 id 前缀充数。聊天名表的键: 企微 `chat:<id>`, 外传输容器就是它的 id。
    var real = name && name !== 'chat:' + id && name !== id ? name : '';
    var foreign = /^[a-z]+(@[^:]+)?:chat:/.test(id);
    var auto = W.chatNames[foreign ? id : 'chat:' + id] || '';
    return real || (auto && auto !== 'chat:' + id ? auto : foreign ? '未命名话题群' : String(id).slice(0, 8));
  };
  // room 的种类 / 传输 / 种类词全由服务端下发 (shared/room-class.ts): kind = group | direct | thread | container | me | dm | adhoc,
  // transport = wecom | weixin | feishu | slack (dm / adhoc 没有), kindLabel = 给人看的种类词; 前端不从 id 前缀猜。
  var isThread = function (r) { return !!r && r.kind === 'thread'; };
  var isContainer = function (r) { return !!r && r.kind === 'container'; };
  var isPrivateRoom = function (r) { return !!r && (r.kind === 'dm' || r.kind === 'adhoc'); };
  // 单聊 (语义 kind dm / direct): 默认名 = 设置的 room 名 > 首条消息缩略 > 聊天名 > 成员名; 与后端 isSingleChatRoom 同口径。
  var isSingleChat = function (r) { return !!r && (r.kind === 'dm' || r.kind === 'direct'); };
  // 帖子 room 的帖号尾 6 位: 服务端给 rootPost (新 / 旧帖子 room 都带); 没有就取 id 末 6 位 (新 id `topic:<T>/<P>` 末段正是帖号)。
  var postTail = function (r) { return String(r.rootPost || r.id).slice(-6); };
  // 帖子 room 的可读名: 频道名已在频道框标题 / 侧栏分组上, 这里不再重复「频道名 · 帖 xxxxxx」。
  // 优先级 = 显式 title > 领主总结的自动短名 alias > 首条人话缩略 firstAsk (服务端, 读账本算) > 旧的聊天名 > 「帖 xxxxxx」。
  // firstAsk 排在自动聊天名之前: 帖子 room 的 chatNames 是从频道 / 工作目录派生的自动名 (形如「cc-wecom」), 会把首条人话挡住。
  var topicBase = function (r) { return r.title || r.alias || r.firstAsk || W.chatNames[r.id] || ('帖 ' + postTail(r)); };
  // 同一频道里两个帖子撞名 (比如同一句话开了两帖) 时追加「· 帖xxxxxx」消歧; 不撞名不追加。
  var topicName = function (r) {
    var b = topicBase(r);
    var dup = (W.rooms || []).some(function (o) { return o.id !== r.id && isThread(o) && o.channel && r.channel && o.channel.id === r.channel.id && topicBase(o) === b; });
    // 撞名时只追加帖号, 正文原样保留 (不压到 8 字): 首条人话开头若是日志名 / 文件名这种长 token,
    // 8 字截断后 (「wecom-ag…」) 读起来就像个自动名, 正是「名字不是用户说的第一句」的观感。
    return dup ? b + ' · 帖' + postTail(r) : b;
  };
  // 没名字可显时的短代号: 「群 …abc123」; 种类短词 (群 / 单聊 / 帖子 / 微信 / room) 由服务端给 (kindShort), 没有 room 数据就只剩 id 尾。
  var shortRoom = function (id, r) {
    var s = String(id || '');
    var kind = (r && r.kindShort) || 'room';
    var tail = s.replace(/^[a-z-]+:/, '').slice(-6);
    return tail ? kind + ' …' + tail : (s || 'room');
  };
  // 「关联」只有一个口径 —— room 的成员表: role 在 room 里 = 有关联, 否则没有。
  var roomHasRole = function (r, isRole) {
    return !!r && (r.members || []).some(function (m) { return isRole(nodeIdOf(m.who), m.who); });
  };
  // 一个对话一个 item: 同一对 (人, 成员) 的 web 1:1 在读侧并进它们已有的两人对话 (服务端 webMerged: web room id → 主 room id)。
  // 任何拿着 web room id 来的入口 (深链 / 搜索命中 / 事项跳转 / 提示里的「打开」) 都先换成主 room, 列表里就只有那一条。
  var canonRoom = function (id) { return (W.webMerged && W.webMerged[id]) || id; };
  var roomById = function (id) {
    id = canonRoom(id);
    for (var i = 0; i < W.rooms.length; i++) if (W.rooms[i].id === id) return W.rooms[i];
    return null;
  };
  /** 没有 room 数据 (只剩消息上带的 label) 才认服务端 label; 有就按 title > 聊天名 > 成员名 > 短代号。
   *  绑定的群没起名也没有聊天名时不拿成员拼 (成员是侧栏的事), 只给短代号。 */
  var roomNameOf = function (r, fallback) {
    if (!r) return fallback || shortRoom(fallback);
    if (isThread(r) && r.channel) return topicName(r);
    if (r.title) return r.title;
    if (isSingleChat(r) && r.firstAsk) return r.firstAsk;
    if (W.chatNames[r.id]) return W.chatNames[r.id];
    return (isPrivateRoom(r) && memberNames(r)) || shortRoom(r.id, r);
  };
  var roomLabelOf = function (r) {
    return r ? roomNameOf(r, r.label) : '';
  };
  // 帖子 (thread) 的图标: 全站单一来源 (roomIcon / roomIconOf / 图例), 换图标只改这里。
  var POST_ICON = '📄';
  // room 图标: 多人群聊 👥 / 人与 wizard 的单聊 💬 / 频道 #️⃣ / 帖子 📄 / 只有 wizard 的 room 用 standard 档的人物 emoji (WZ.tierEmoji(), 与 wizard 默认头像同一个)。
  // 先分「有没有人参与」(isPeopleRoom, 与列表的「群聊 / 会话」分组、搜索的 group 同一口径: 绑定传输的 room (群 / 单聊 / 帖子) 不管有没有人发过话都算有人);
  // 频道 (container) 与帖子 (thread) 各有一个专属图标, 与群聊 / 单聊一眼分开 —— 它们是传输形态, 比成员数更能说明「这是什么 room」。
  // 其余有人的再分单聊 / 群聊: 单聊 = 恰好两位参与者、其中一位是人、且不是群 / 帖子 (即绑定的 direct 那种: 一个人 + 一个 wizard) —— 这是唯一保留 💬 的特例;
  // 剩下有人的 (群 / 多人 adhoc / 人 + 多个 wizard …) 一律 👥。类型文字仍在 tooltip (服务端的 kindLabel)。
  var isSoloChat = function (r) {
    var ms = r.members || [];
    return ms.length === 2 && ms.filter(function (m) { return m.who && m.who.kind === 'human'; }).length === 1 &&
      r.kind !== 'group' && r.kind !== 'thread';
  };
  var roomIcon = function (r) {
    if (!isPeopleRoom(r)) return WZ.tierEmoji();
    if (isContainer(r)) return '#️⃣';
    if (isThread(r)) return POST_ICON;
    return isSoloChat(r) ? '💬' : '👥';
  };
  // 搜索命中带 id + group (+ kind): 能在 W.rooms 里找到就走同一套, 找不到 (没拉到的老 room) 按 kind / group 退回。
  var roomIconOf = function (id, group, kind) {
    var r = roomById(id);
    if (r) return roomIcon(r);
    return kind === 'container' ? '#️⃣' : kind === 'thread' ? POST_ICON : group ? '👥' : WZ.tierEmoji();
  };
  var roomKindWord = function (r) { return (isPeopleRoom(r) ? '群聊' : '会话') + ' · ' + (r.kindLabel || r.kind || ''); };
  var cssEsc = function (s) { return String(s).replace(/(["\\])/g, '\\$1'); };

  // 节点状态 (wizard), 五选一 + 一个叠加属性:
  //  starting 刚创建 / 启动中 —— pane 还没拉起, 而且还没有过会话 (服务端 starting 事实); 不是休眠。
  //  asleep  pane 不在 —— 休眠, 下一句话会由 daemon 重新拉起。
  //  blocked 轮没结束却停在审批上等人点 —— 本地审批框 / 弹窗 (服务端 parked) 或企微审批卡 (服务端 waiting): 在等人, 不在干活。
  //  working 真在跑。有注册表事实的 (known) 只认服务端的 busy (registry status / pane 转圈, 已排除 parked);
  //          只有没有事实的 (只在 room / 轮次里露过面的) 才退回转录推算的 runningUntil —— 它静默久了会误熄、也会因悬着的轮误亮。
  //  idle    pane 在、没在跑。
  //  冷 (coldOfNode) 不是状态而是叠加在 idle / asleep 上的属性: 提示缓存已超 TTL, 下一句要整段重写缓存 —— 节点填充变白 (空闲且冷 = 白底实线, 休眠且冷 = 白底虚线);
  //          working / blocked 不受影响 (它们正在用缓存 / 刚用过)。
  var stateOfNode = function (n) {
    if (n.kind === 'human') return '';
    if (n.starting) return 'starting';
    if (!n.alive) return 'asleep';
    // parked 只认「registry idle + 悬着工具调用」(本地弹窗); 企微审批卡挂着 PreToolUse hook, registry 一直报 busy,
    // 那种只能看 daemon 手里的 pending (waiting) —— 漏了它, 卡在审批卡上的节点就画成「工作中」。
    if (n.parked || (n.waiting && n.waiting.length)) return 'blocked';
    var busy = n.known ? n.busy : (n.busy || (n.runningUntil && n.runningUntil > Date.now()));
    return busy ? 'working' : 'idle';
  };
  // 与 wizard_roster / chat_ask 冷门控同一口径 (服务端 cacheCold)。服务端只给 pane 在的 wizard 报 cacheCold; 休眠的没有这个事实,
  // 退回前端估计: 最近动静 (lastTs) 超过 5 分钟 (提示缓存最短的 TTL) 或根本没有动静记录 = 冷。
  var COLD_MS = 5 * 60000;
  var coldOfNode = function (n) {
    var st = stateOfNode(n);
    if (st !== 'idle' && st !== 'asleep') return false;
    if (n.cacheCold !== undefined) return !!n.cacheCold;
    return st === 'asleep' && (!n.lastTs || Date.now() - n.lastTs > COLD_MS);
  };
  var ST_WORD = { working: '工作中', blocked: '等人审批 (停在审批框)', idle: '空闲', starting: '启动中 (刚创建, pane 还没拉起)', asleep: '休眠 (pane 不在, 下一句会重新拉起)' };
  var COLD_WORD = '缓存已冷 (下一句要重写缓存)';
  // 未读 = 「查看者未读」: 登录人 / 视角自己在每间 room 的游标 (localStorage 按 viewer 存; web 登录人另经
  // GET/POST /api/web/seen 落服务端, 跨浏览器持久)。点开该 room 时推进游标并上报 (markSeen); 正开着的 room 恒为 0。
  // 首次见到某间 room 时用服务端旧口径未读数 (r.unread / r.unreadBy[uid]) 反推起点 (迁移), 之后只认查看者游标。
  var SEEN_KEY = 'corps.role.seenSeq.v2';
  var SEEN_LEGACY_KEY = 'corps.role.seenSeq';
  var readJsonStore = function (k) { try { var o = JSON.parse(localStorage.getItem(k) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } };
  var seenStore = readJsonStore(SEEN_KEY);
  var legacySeen = readJsonStore(SEEN_LEGACY_KEY);
  var seenViewerKey = function () { var w = webWho(); return w ? 'human:' + w.id : 'role:' + (D.role || ''); };
  var saveSeenStore = function () { try { localStorage.setItem(SEEN_KEY, JSON.stringify(seenStore)); } catch (e) { /* 无痕 */ } };
  var seenMap = function () {
    var k = seenViewerKey(), m = seenStore[k];
    if (!m || typeof m !== 'object' || Array.isArray(m)) m = seenStore[k] = {};
    return m;
  };
  var seenPush = null, seenPushT = 0;
  var flushSeenPush = function () {
    var batch = seenPush; seenPush = null;
    if (!batch || !webWho()) return;
    Object.keys(batch).forEach(function (id) { webCall('POST', 'api/web/seen', { room: id, seq: batch[id] }); });
  };
  var scheduleSeenPush = function (id, seq) {
    if (!webWho()) return;
    if (!seenPush) seenPush = {};
    if (!(id in seenPush) || seq > seenPush[id]) seenPush[id] = seq;
    clearTimeout(seenPushT); seenPushT = setTimeout(flushSeenPush, 400);
  };
  var markSeen = function (id) {
    // 缓存态 (列表画的是上次的快照): 快照里的 last.seq 是旧的, 记下来等新鲜的世界到了再标。
    if (W.cached) { (S.seenLater = S.seenLater || {})[id] = 1; return; }
    var r = roomById(id), q = r && r.last ? r.last.seq : 0;
    if (!(q > 0)) return;
    var m = seenMap();
    if (q > (m[id] || 0)) { m[id] = q; saveSeenStore(); scheduleSeenPush(id, q); }
  };
  // 登录后拉一次服务端的查看者游标 (跨浏览器), 与本地取高水位。
  var seenLoadedFor = '';
  var loadServerSeen = function () {
    var w = webWho();
    if (!w || seenLoadedFor === w.id) return;
    seenLoadedFor = w.id;
    webCall('GET', 'api/web/seen').then(function (r) {
      if (!(r.body && r.body.ok && r.body.seen && typeof r.body.seen === 'object')) return;
      var m = seenMap(), changed = false;
      Object.keys(r.body.seen).forEach(function (id) { var q = Number(r.body.seen[id]) || 0; if (q > (m[id] || 0)) { m[id] = q; changed = true; } });
      if (changed) { saveSeenStore(); renderList(); }
    });
  };
  // 视角不在这间 room 里就没有「未读」: 服务端对非成员的游标是 0, 会把整本账都数成未读 (别人的 dm 也一屏红点), 前端只认视角自己是成员的 room。
  var viewerIn = function (r) {
    return (r.members || []).some(function (m) { return isRoleId(nodeIdOf(m.who)); });
  };
  var unreadOf = function (r, uid) {
    if (D.roomId === r.id) { markSeen(r.id); return 0; }
    if (!uid && !viewerIn(r)) return 0;
    var seq = r.last ? r.last.seq : 0;
    if (!(seq > 0)) return 0;
    var m = seenMap();
    if (!(r.id in m)) {
      // 首次见到这间 room (本查看者还没游标): 用服务端旧口径未读数反推起点并落档; 之后只认查看者游标。
      var n0 = 0;
      if (uid && r.unreadBy) n0 = r.unreadBy[uid] || 0;
      else if (r.unread) n0 = r.unread || 0;
      n0 = Math.max(0, Math.min(n0, seq));
      var base = seq - n0;
      if (legacySeen[r.id] > base) base = Math.min(seq, legacySeen[r.id]);
      // 不带 uid 的调用 (图 / 选中) 看不到成员自己的数: room 里有成员未读比这个数大时先不落盘, 否则起点被定成 seq,
      // 之后列表里带 uid 的那一行 (领主 / 成员) 就永远取不到自己的 unreadBy。
      var memMax = uid || !r.unreadBy ? 0 : Math.max.apply(null, [0].concat(Object.keys(r.unreadBy).map(function (k) { return r.unreadBy[k] || 0; })));
      if (memMax > n0) return seq - base;
      m[r.id] = base; saveSeenStore(); scheduleSeenPush(r.id, base);
      return seq - base;
    }
    var d = seq - m[r.id];
    return d > 0 ? d : 0;
  };
  // 当前 detail 正在展示哪些 room 的消息 (顶层对话 / 成员页的时间轴, 或 room 详情的消息):
  // 这些消息已经摆在眼前, 对应的 chat item 不再重复计未读。窄屏列表与 detail 二选一, 只有 list 不在眼前 (reading) 才算;
  // 日程 / 统计等非消息栏 (S.pane !== 'msgs') 不算。
  var detailShownRooms = function () {
    var out = {};
    if (D.mode !== 'room' && D.mode !== 'wizard') return out;
    if ((S.pane || 'msgs') !== 'msgs') return out;
    if (narrow() && appEl && !appEl.classList.contains('reading')) return out;
    var add = function (id) { if (!id) return; out[id] = 1; var c = canonRoom(id); if (c) out[c] = 1; };
    if (D.roomId) add(D.roomId);
    (D.msgs || []).forEach(function (m) { if (m && m.room && !hlSysMsg(m)) add(m.room); });
    (D.streamOld || []).concat(D.stream || []).forEach(function (f) {
      if (!f || hlSysRow(f)) return;
      if (f.room) add(f.room);
      if (f.row && f.row.room && !hlSysMsg(f.row)) add(f.row.room);
      if (f.said) f.said.forEach(function (m) { if (m && m.room && !hlSysMsg(m)) add(m.room); });
    });
    return out;
  };
  var unreadIn = function (id, uid, shown) {
    if (shown && (shown[id] || shown[canonRoom(id)])) return 0;
    var r = roomById(id);
    return r ? unreadOf(r, uid) : 0;
  };
  // ── 查看者与「等我」 (chat-workbench P2) ──
  // 查看者 = web 登录人; 没登录 = 当前视角 (人或成员)。「等我」= 球在查看者手里的 room: 服务端 room 快照的 `ball` (whoKey → 他手上未决 duty 件数) 里有查看者。
  // 老 daemon / svr 推来的 world 没有 ball: 查不到 = 0, 没有「等我」组也不报错。
  // 登录人 = /api/web/me 的 who: 服务端只给 {id, name, transport}, **没有 kind** (登录人恒是人; id = 账本里人类作者的 id)。
  // 以前这里拿 who.kind 去比 (恒 undefined), 于是 isWebMe 永远为假: 登录人说的话落到左边、viewerKey 也成了 "undefined:<id>"。
  var webWho = function () { return typeof WEB !== 'undefined' && WEB.state === 'authed' && WEB.me && WEB.me.who ? { kind: 'human', id: WEB.me.who.id, name: WEB.me.who.name } : null; };
  var isWebMe = function (who) { var w = webWho(); return !!w && !!who && who.kind === w.kind && who.id === w.id; };
  var viewerKey = function () {
    var w = webWho();
    if (w) return w.kind + ':' + w.id;
    if (/^human:/.test(D.role || '')) return D.role;
    var uid = D.uid || (D.role ? nodeOf(D.role).uid : '');
    return uid ? 'wizard:' + uid : '';
  };
  var ballOf = function (r) { var k = viewerKey(); return k && r.ball ? (r.ball[k] || 0) : 0; };
  // 多边形外接圆半径 (smartsIcon 的小图标沿用这套几何)。
  var NODE_R = 10;

  // 聪明程度 (服务端 shared/smarts.ts 按档位 tier 折好的 1~5 级) → 边数: 1 级三角形 · 2 级四边形 · 3 级五边形 · 4 级六边形 · 5 级 (ultra) 圆 = 边数的极限 (0 = 画圆)。
  // 没有档位 (老快照 / 模型不在档位表里) = 五边形 (中号, 与以前「都没有 = 中号」同口径); 聪明度不看模型家族。
  var polySides = function (p) {
    var lv = p.smarts && p.smarts.level;
    return lv >= 1 && lv <= 4 ? lv + 2 : lv === 5 ? 0 : 5;
  };
  // 正 n 边形顶点串: 奇数边尖朝上, 偶数边平顶朝上 (四边形 = 正放的方块, 不是菱形), 外接圆半径 r。
  var polyPts = function (n, r) {
    var off = n % 2 ? -90 : -90 + 180 / n;
    return Array.apply(null, Array(n)).map(function (_, i) {
      var a = (off + 360 * i / n) * Math.PI / 180;
      return (r * Math.cos(a)).toFixed(1) + ',' + (r * Math.sin(a)).toFixed(1);
    }).join(' ');
  };
  // 多边形元素串 (图 / 图例 / profile / 成员栏共用): sides=0 画圆; cls 可空。
  var polyEl = function (sides, r, cls) {
    var c = cls ? ' class="' + cls + '"' : '';
    return sides ? '<polygon' + c + ' points="' + polyPts(sides, r) + '"/>' : '<circle' + c + ' r="' + r + '"/>';
  };
  // 行内小图标: 聪明程度 = 边数, 无 smarts 同图规则画五边形; 档位文字 (+ 状态文字) 进 title。
  // 节点几何 (半径 NODE_R 的 .sh 多边形, viewBox 按节点坐标系, 20px ≈ 节点原尺寸) 且同一份 CSS 规则 (.smi.st-* .sh): 休眠虚线 / 填充 / 描边随比例一致。st / cold 给了就着色: 成员栏用它取代原来的状态点; 不给 (profile facts 行) 就是中性灰。
  var smartsIcon = function (sm, st, cold, extra) {
    var t = [extra, smartsWord(sm)].filter(Boolean).join(' · ');
    var cls = 'smi' + (st ? ' st-' + st : '') + (cold ? ' cold' : '') + (st === 'working' ? ' go' : '');
    return '<svg class="' + cls + '" viewBox="-11.5 -11.5 23 23" width="20" height="20" role="img"' + (t ? ' aria-label="' + esc(t) + '"' : '') + '>' + (t ? '<title>' + esc(t) + '</title>' : '') + polyEl(polySides({ smarts: sm }), NODE_R, 'sh') + '</svg>';
  };
  // 聪明程度 1~5 = 档位 (tier) 折出的等级; 悬停写中性的「档位 · 聪明程度 n/5」, 不另造比喻。档位定义仍在 shared/smarts.ts, 这里只管展示。
  // 聪明度只认档位 tier; 实际模型 (sm.note, 服务端附上) 只作附注, 不参与定级。
  var smartsWord = function (sm) { return sm && sm.tier && sm.level ? '档位 ' + sm.tier + ' · 聪明程度 ' + sm.level + '/5' + (sm.note ? ' · 模型 ' + sm.note : '') : ''; };
  // 没有档位就说「档位未知」并带上实际模型 —— 不猜档位。
  var smartsTip = function (nd) { return smartsWord(nd && nd.smarts) || (nd && nd.model ? '档位未知 · 模型 ' + nd.model : '档位未知'); };
  // 侧栏第二行预览: 换行 / 制表等空白折成单个空格 (单行省略前先压平, 不靠 CSS 吞)。
  var flatText = function (t) { return String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); };
  var clipText = function (t, n) { t = String(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  var gearOf = function (steward, host, lead) { return steward ? 'lord' : host || lead ? 'captain' : ''; };
  // 身份全集 (tooltip / 侧栏 / 名片共用一句): 领主 · 队长 (host / lead) —— 帽子只画一顶, 兼有的身份靠这行说清。
  var rankTip = function (steward, host, lead) {
    var cap = [host ? 'host' : '', lead ? 'lead' : ''].filter(Boolean).join(' / ');
    return [steward ? '👑 领主' : '', cap ? '队长 (' + cap + ')' : ''].filter(Boolean).join(' · ');
  };
  // 帽子素材 (hat-lord.svg / hat-captain.svg, viewBox 0 0 64 64) 内联成 path, 颜色全在 CSS class 里 (lb/lj/lr = 领主冠 · cd/cs/cb/cv/cg/cx = 队长帽)。
  // 领主冠: 金色皇冠 + 三颗珠 + 红宝石; 队长帽: 制帽 (绿帽身 / 高光 / 深绿帽带 / 深色帽檐 / 金徽章 + 星)。
  var CROWN_PARTS = '<path class="lb" d="M10 46L7 20L21 31L32 12L43 31L57 20L54 46Z"/><rect class="lb" x="9" y="46" width="46" height="9" rx="2.5"/><circle class="lj" cx="7" cy="18" r="3.4"/><circle class="lj" cx="32" cy="10" r="3.8"/><circle class="lj" cx="57" cy="18" r="3.4"/><circle class="lr" cx="32" cy="50.5" r="2.4"/>';
  var CAP_PARTS = '<path class="cd" d="M9 38C9 19 20 12 32 12C44 12 55 19 55 38Z"/><path class="cs" d="M16 30C17 22 23 18 30 17"/><rect class="cb" x="8" y="36" width="48" height="9" rx="2"/><path class="cv" d="M14 45H50C53 45 54 47 54 49.5C54 55 44 57 32 57C20 57 10 55 10 49.5C10 47 11 45 14 45Z"/><circle class="cg" cx="32" cy="29" r="6.4"/><polygon class="cx" points="32,24.4 33.1,27.5 36.4,27.6 33.8,29.6 34.7,32.7 32,30.9 29.3,32.7 30.2,29.6 27.6,27.6 30.9,27.5"/>';
  // bottom = 帽子最低点 (含描边) 在素材坐标里的 y, s = 图上的缩放 (帽宽约 12~13px, 固定像素), hw = 素材半宽 (算帽底两角落在圆弧哪里), vb = 小图标的裁切框。
  var HATS = {
    lord: { cls: 'rv-lord', parts: CROWN_PARTS, bottom: 56.2, s: 0.22, hw: 29.4, vb: '2 4 60 53' },
    captain: { cls: 'rv-captain', parts: CAP_PARTS, bottom: 58, s: 0.24, hw: 25.2, vb: '6 10 52 49' },
  };
  var gearIcon = function (kind, cls, h) {
    var t = HATS[kind], v = t.vb.split(' ').map(Number), hh = h || 11;
    return '<svg class="' + cls + ' ' + t.cls + '" viewBox="' + t.vb + '" width="' + (hh * v[2] / v[3]).toFixed(1) + '" height="' + hh + '" aria-hidden="true">' + t.parts + '</svg>';
  };
  // 成员栏的身份角标: host 一律戴皇冠 (与图一致), 其余领主冠 > 队长帽; title 保留身份全集与 host 语义提示; host 时带 .gs-host 供样式 / 测试定位。
  var gearBadge = function (steward, host, lead) {
    var g = host ? 'lord' : gearOf(steward, host, lead);
    if (!g) return '';
    var tip = host
      ? [steward ? '👑 领主' : '', lead ? '队长 (lead)' : '', 'host: 本 room 里加入序最小的成员; 没点名的人话先唤醒它'].filter(Boolean).join(' · ')
      : rankTip(steward, host, lead);
    return '<span class="gs-gear' + (host ? ' gs-host' : '') + '" title="' + esc(tip) + '">' + gearIcon(g, 'gs-ico', 11) + '</span>';
  };
  // ══ 关系图 (统计旁的面板, 与统计共用正文窗口) ══
  var graphEl = $('#graph-in');
  // ── 二部图 ─────────────────────────────────────────────────────────
  var participants = function (rooms) {
    var seen = {};
    (rooms || []).forEach(function (r) {
      (r.members || []).forEach(function (m) {
        if (m.role === 'monitor') return;   // 兜底: monitor 不当成员画进图 (新数据已在服务端从 members 里排除)
        var id = nodeIdOf(m.who);
        if (id) seen[id] = true;
      });
    });
    // 画在图上的 room, 它的成员一个都不能缺: 以前这里按活跃度 / 时间窗再筛一遍成员,
    // 被筛掉的成员没有节点, room 的成员边画不出来, 两人 dm 就剩一个孤零零的 room 胶囊。
    // room 本身已经按时间窗 / 未决 duty 取舍过, 成员跟着 room 走。
    return Object.keys(seen).map(nodeOf);
  };
  // ── 力导向图 ───────────────────────────────────────────────────────
  //  room = 胶囊, 人 = 方块, wizard = 圆点 (填色 / 外圈示意 working · idle · warm · cold)。
  //  边三种: 成员 (细灰) / host → room (橙色加粗) / 两个 wizard 的 dm 收成的直连线 (点线 = 打开那个 room)。
  //  布局 = stress majorization (无依赖, 见 gStep): 初次出图从径向树起点一次排到收敛,
  //  之后在帧循环里继续松弛; 拖节点会升温, 邻居跟着走, 松手后放开它继续排布。
  //  数据刷新只做增量: 节点对象 (坐标 / 速度) 常驻在 S.gnodes, 新来的落在邻居旁, 没了的删掉,
  //  其余只改样式 / 文字 —— 不整图重建、不重排; 只有节点或边真的增减才给模拟补一点热量。
  // 有人 (human) 的 room 始终画 room 节点; 只有恰好两个 wizard 才收成直连线。
  var directPair = function (r, people) {
    if (r.channel) return null;   // 频道名下的 room (帖子 / 存档) 必须留成 room 节点: 它要被画进频道框, 收成直连线就出框了
    var ids = {}, human = false;
    (r.members || []).forEach(function (m) {
      if (m.role === 'monitor') return;   // monitor 不是成员, 不参与「两人 wizard 收成直连线」的判断
      var id = nodeIdOf(m.who);
      if (!id) return;
      ids[id] = true;
      if (m.who.kind !== 'wizard') human = true;
    });
    var ks = Object.keys(ids);
    if (human || ks.length !== 2) return null;
    var have = {};
    people.forEach(function (p) { have[p.target] = true; });
    return have[ks[0]] && have[ks[1]] ? ks : null;
  };
  // 刚结束: 空闲 (busy→idle) 后 FADE_MS 内, 节点从醒目色渐变回常态色。结束时刻 = 名册的 lastTs (空闲时它就是最后一次写盘, 即那一轮收口),
  // 所以页面重载 / 晚开页也能按「已过多久」补算剩余 fade, 不重播满程; 不另记状态、不给每个节点挂 JS 定时器 ——
  // 动画是 CSS (负 animation-delay 对齐进度), 世界视图 6s 一拍的重画顺带摘掉过期的 class。只认有注册表事实的 (known): 占位节点的 lastTs 是 room 动静, 不是收口。
  var FADE_MS = 180000;
  var fadeAtOf = function (n) {
    if (n.kind === 'human' || !n.known || !n.lastTs || stateOfNode(n) !== 'idle') return 0;
    var el = srvNow() - n.lastTs;
    return el >= 0 && el < FADE_MS ? n.lastTs : 0;
  };
  var SVGNS = 'http://www.w3.org/2000/svg';
  var nodeR = function (p) { return NODE_R; };

  // 帽子要戴的「头顶」半径: 奇数边是尖 (外接圆半径), 偶数边是平顶 (内切圆半径 = r·cos(π/n)), 圆就是圆。
  var topR = function (n, r) { return n && n % 2 === 0 ? r * Math.cos(Math.PI / n) : r; };
  // 图上 room 胶囊里的字: 帖子 room 在频道框里, 名字本来就不带频道名 (见 topicName); 完整名在 tooltip。
  // 旧的频道 room (kind=channel) 现在只是只读存档, 名字前冠「存档 · 」(再配 .arch 的弱化样式)。
  var graphLabel = function (r) {
    var l = roomLabelOf(r);
    return isContainer(r) ? '存档 · ' + l : l;
  };
  // ── 频道框 ──
  // 频道不是 room, 但图上要把它名下的 room (topic room / 旧帖子 room / 存档频道 room) 框在一起。框 = 每个在**这个窗口里真有 room** 的频道一个
  // (窗口内一个 room 都没有的频道整框不出, 连标题一起隐藏); 里面只装「窗口内画出来的」room; 人 (wizard / 用户) 不进框, 布局时被推到框外。框不是节点: 它由一个看不见的 hub 节点 (id `c:<topic_id>`, 用虚拟边连着框内每个 room) 把
  // 一个频道的 room 聚在一起, 再按框内 room 的包围盒现算矩形 (gFrameBox); hub 不画、不参与碰撞, 虚拟边 (virt) 不画、不参与交叉 / 让点。
  var channelFrames = function (rooms) {
    var by = {}, order = [];
    var touch = function (id, name, host) {
      if (!by[id]) { by[id] = { id: 'c:' + id, cid: id, name: '', host: null, rooms: [] }; order.push(id); }
      var f = by[id];
      // 服务端的原始占位 (`chat:<id>`) 不算名字: 后面哪个来源有真名就用它。
      if (name && name !== 'chat:' + id && (!f.name || f.name === 'chat:' + id)) f.name = name;
      if (host && !f.host) f.host = host;
      return f;
    };
    (W.channels || []).forEach(function (c) { touch(c.id, c.name, c.host); });
    // room.channel.name 是读时算的 (可能已掺进 chatNames 的 cwd 自动名): 只把频道**自己那个 room 的人起 title**
    // 当名字用 (room_name 过的才算人起的名字); 帖子 room 的 title 是帖子名, 不能拿来命名频道。
    rooms.forEach(function (r) { if (r.channel && r.channel.id) touch(r.channel.id, isContainer(r) ? r.title : '', r.channel.host).rooms.push(r.id); });
    return order.filter(function (id) { return by[id].rooms.length; }).sort().map(function (id) {
      var f = by[id]; f.name = channelName(f.cid, f.name);
      return f;
    });
  };
  // 文字宽的估值 (12px 粗体): 汉字 / 全角 12.5, emoji 15, 其余 7。
  var textW = function (t) {
    return Array.from(String(t)).reduce(function (w, ch) { var c = ch.codePointAt(0); return w + (c > 0xffff ? 15 : c >= 0x2e80 ? 12.5 : 7); }, 0);
  };
  // 胶囊里 13px 字的宽度 (px): 汉字 / 全角 13, emoji 15, 其余 7.2。
  var gCharW = function (ch) { var c = ch.codePointAt(0); return c > 0xffff ? 15 : c >= 0x2e80 ? 13 : 7.2; };
  var gTextW = function (t) {
    return Array.from(String(t == null ? '' : t)).reduce(function (w, ch) { return w + gCharW(ch); }, 0);
  };
  // 胶囊每行名字的像素预算 (不含图标): 窄屏 ~9 个汉字, 宽屏 ~12 个汉字; 折两行合计比原来的单行上限更长。
  var gRoomLineW = function () { return (panelBox().w || 332) <= 420 ? 122 : 170; };
  // 名字折成至多两行 (按真字宽折断): 放得下一行就一行, 否则找让较长一行最短的折点 (两行尽量均衡,
  // 胶囊不会为第一行撑到满宽); 两行还放不下就第二行末尾截断加省略号。完整名留在 tooltip (<title>)。
  var roomLabelLines = function (label) {
    var maxW = gRoomLineW();
    var cs = Array.from(String(label == null ? '' : label));
    var totalW = gTextW(cs.join(''));
    if (totalW <= maxW || cs.length < 2) return [cs.join('')];
    var best = 0, bestMax = Infinity, w1 = 0;
    for (var k = 1; k < cs.length; k++) {
      w1 += gCharW(cs[k - 1]);
      if (w1 > maxW) break;
      var w2 = totalW - w1, mm = Math.max(w1, w2);
      if (w2 <= maxW && mm < bestMax) { bestMax = mm; best = k; }
    }
    if (best) return [cs.slice(0, best).join(''), cs.slice(best).join('')];
    var line = '', w = 0, i = 0;
    while (i < cs.length) { var cw = gCharW(cs[i]); if (w + cw > maxW && line) break; line += cs[i]; w += cw; i++; }
    var l2 = [], w2 = 0, ew = gCharW('…');
    while (i < cs.length) { var c2 = gCharW(cs[i]); if (w2 + c2 + ew > maxW) break; l2.push(cs[i]); w2 += c2; i++; }
    return [line, l2.join('') + '…'];
  };
  // 框的标题: 频道名 + 领主冠 + 「领主」名 (频道绑的 host 身份就是领主; 没绑显示「未绑领主」; 冠是 FT_CROWN 占位字的位置上叠的小 svg, 见 syncFrameCrown) ; 窄屏截得更短 (monitor 不在标题里, 它是 room 节点旁的小节点, 见 graphModel)。w = 标题像素宽 (框宽 minW 按它兜底)。
  var FT_CROWN = '\u3000';   // 全角空格: 标题文字里给领主冠留的位置 (测它的起点放冠)
  var frameTitle = function (f) {
    var narrow = (panelBox().w || 332) <= 420;
    var name = clipText(f.name, narrow ? 8 : 14);
    var host = f.host && f.host.name ? clipText(f.host.name, narrow ? 7 : 12) : '';
    var tail = host ? ' · ' + FT_CROWN + ' 领主 ' + host : ' · 未绑领主';
    return { name: name, tail: tail, bound: !!host, w: textW(name + tail) };
  };
  var FR_PAD = 12, FR_HEAD = 26;   // 框离框内 room 的边距 / 顶部标题条高
  // 框的矩形: 框内 room 的包围盒 (胶囊 ±3 / ±16) 外扩 FR_PAD, 顶上多留标题条, 宽不小于标题 (框一定有 room: 空频道不出框)。
  // X / Y 把布局坐标映成屏幕坐标 (布局里传恒等), 边距是固定像素, 不随视野缩放。
  var gFrameBox = function (f, X, Y) {
    var minW = frameTitle(f).w + 24;
    var x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    f.nodes.concat(f.mons || []).forEach(function (p) {
      var hh = (p.h || 26) / 2 + 3, hw = p.w / 2 + 3, x = X(p), y = Y(p);
      x0 = Math.min(x0, x - hw); x1 = Math.max(x1, x + hw); y0 = Math.min(y0, y - hh); y1 = Math.max(y1, y + hh);
    });
    x0 -= FR_PAD; x1 += FR_PAD; y0 -= FR_PAD + FR_HEAD; y1 += FR_PAD;
    return { x0: x0, x1: Math.max(x1, x0 + minW), y0: y0, y1: y1 };
  };
  // 这一轮想画的图 (纯数据, 不碰坐标): 节点 + 边, 边按身份去重。
  var graphModel = function (rooms, people, directs) {
    var nodes = [], links = [], seen = {}, have = {};
    rooms.forEach(function (r) {
      // 胶囊按真实字宽估 (13px: 汉字 13 / emoji 15 / ASCII 7.2), 名字折两行 (见 roomLabelLines);
      // 选中的 room 名字加粗 (见 CSS .rv-room.on > text), 字宽再 ×1.14, 胶囊跟着撑开, 免得字溢出边框 / 压到两侧 chevron.
      // 图标 (emoji / #️⃣) + 空格按 ~22px 估, 实际图标在 nodeHtml 里画。
      var label = graphLabel(r);
      var lines = roomLabelLines(label);
      var sel = !!D.roomId && D.roomId === r.id;
      var lineW = lines.reduce(function (m, l) { return Math.max(m, gTextW(l)); }, 0) * (sel ? 1.14 : 1);
      var w = Math.max(64, 8 + 22 + lineW + 10);
      var h = lines.length > 1 ? 40 : 26;
      nodes.push({ id: 'r:' + r.id, ref: r, label: label, lines: lines, isRoom: true, w: w, h: h, r: Math.max(w, 22) / 2 });
    });
    people.forEach(function (p) {
      have['p:' + p.target] = true;
      nodes.push({ id: 'p:' + p.target, ref: p, isRoom: false, w: 0, r: nodeR(p) });
    });
    var add = function (l) { if (!seen[l.key]) { seen[l.key] = true; links.push(l); } };
    rooms.forEach(function (r) {
      (r.members || []).forEach(function (m) {
        var pid = 'p:' + nodeIdOf(m.who);
        // host 边方向 = room → host (线从 room 出发, 箭头落在 host 的圆点边上); 普通成员边无向、同样粗细。
        if (have[pid]) add({ key: 'm|' + r.id + '|' + pid, a: 'r:' + r.id, b: pid, room: r.id, host: !!m.host });
      });
    });
    // 频道框: 每个频道一个 hub + 连向框内各 room 的虚拟边 (不画)。归属由框表达, 不再有「帖子 → 频道 room」的弱连线。
    var frames = channelFrames(rooms);
    frames.forEach(function (f) {
      nodes.push({ id: f.id, hub: true, ref: f, isRoom: false, w: 0, r: 0 });
      f.rooms.forEach(function (rid) { add({ key: 'f|' + f.id + '|' + rid, a: f.id, b: 'r:' + rid, room: rid, virt: true }); });
    });
    // 框与框之间再串一条虚拟边: 否则没有真实边连着的框 (只有孤立 host 的频道) 会被当成不连通块甩到图的远处。
    frames.forEach(function (f, i) { if (i) add({ key: 'f|' + frames[i - 1].id + '|' + f.id, a: frames[i - 1].id, b: f.id, room: '', virt: true }); });
    // 节点级 host: 在任一 room 里是 host 就戴礼帽 (边上不再有箭头)。
    var hostIds = {};
    links.forEach(function (l) { if (l.host) hostIds[l.b] = true; });
    nodes.forEach(function (n) { if (hostIds[n.id]) n.host = true; });
    (directs || []).forEach(function (d) {
      add({ key: 'd|' + d.room.id, a: 'p:' + d.pair[0], b: 'p:' + d.pair[1], room: d.room.id, direct: true, unread: unreadOf(d.room) > 0 });
    });
    return { nodes: nodes, links: links, frames: frames };
  };
  // 把 model 并进常驻节点表: 已有的沿用对象 (坐标 / 速度 / 钉子都在), 新的落在已就位邻居的旁边。
  // 图所在面板的尺寸: 每次 reconcile / viewBox 都现读 clientWidth 会把刚改的 DOM 强制同步排版一遍 (点 room 一次两趟, 24~116ms)。
  // 缓存一份, 由 ResizeObserver (尺寸真变了才触发) 刷新; 还没有缓存时读一次。
  var panelBox = function () {
    if (!S.panelBox) S.panelBox = { w: graphEl.clientWidth, h: graphEl.clientHeight };
    return S.panelBox;
  };
  // 图例的高度: 窄屏上它折成两行, 写死的余量会让第二行 (lead / 大小) 被压到底栏下面。量一次缓存, 面板尺寸变了 (panelBox 作废) 再量。
  var legendH = function () {
    if (S.lgBox !== S.panelBox || !S.lgH) {
      var e = graphEl.querySelector('.rv-legend');
      S.lgH = e ? e.offsetHeight : 0; S.lgBox = S.panelBox;
    }
    return S.lgH || 24;
  };
  var reconcileGraph = function (model) {
    var old = S.gnodes || {}, next = {}, fresh = [];
    var nb = {};
    model.links.forEach(function (l) { (nb[l.a] = nb[l.a] || []).push(l.b); (nb[l.b] = nb[l.b] || []).push(l.a); });
    model.nodes.forEach(function (n) {
      var o = old[n.id];
      if (o) { o.ref = n.ref; o.label = n.label; o.lines = n.lines; o.w = n.w; o.h = n.h; o.r = n.r; next[n.id] = o; } else { next[n.id] = n; fresh.push(n); }
    });
    var panelW = Math.max(240, (panelBox().w || 332) - 12);
    var panelH = Math.max(300, (panelBox().h || 620) - 30);
    var hw = Math.max(104, Math.min(panelW * 0.46, Math.sqrt(model.nodes.length) * 26));
    var hh = hw * Math.max(1.4, Math.min(2.2, panelH / panelW));
    fresh.forEach(function (n, i) {
      var ps = (nb[n.id] || []).map(function (id) { return next[id]; }).filter(function (p) { return p && p.x !== undefined; });
      var ang = (Object.keys(old).length + i) * 2.39996;
      if (ps.length) {
        var cx = 0, cy = 0;
        ps.forEach(function (p) { cx += p.x; cy += p.y; });
        n.x = cx / ps.length + Math.cos(ang) * 42; n.y = cy / ps.length + Math.sin(ang) * 42;
      } else { n.x = Math.cos(ang) * hw * 0.85; n.y = Math.sin(ang) * hh * 0.85; }
    });
    var gone = Object.keys(old).filter(function (id) { return !next[id]; }).length;
    S.gnodes = next;
    var links = model.links.map(function (l) { l.s = next[l.a]; l.t = next[l.b]; return l; });
    var lsig = links.map(function (l) { return l.key; }).sort().join(',');
    var changed = fresh.length > 0 || gone > 0 || lsig !== S.glsig;
    S.glsig = lsig;
    // 框: 每轮的 frame 对象是新的, 把 hub / 框内 room 解析成常驻节点 (坐标在节点上)。
    var frames = (model.frames || []).map(function (f) {
      f.hub = next[f.id];
      f.nodes = f.rooms.map(function (rid) { return next['r:' + rid]; }).filter(Boolean);
      f.set = {};
      f.nodes.forEach(function (n) { f.set[n.id] = true; });
      return f;
    });
    return { g: { nodes: model.nodes.map(function (n) { return next[n.id]; }), links: links, frames: frames, hw: hw, hh: hh }, changed: changed };
  };
  // 布局 = stress majorization (局部 SMACOF, 即 Graphviz neato 的做法): 任意两点的目标距离 = 图上的带权最短路,
  // 每一步把每个点挪到「让它与所有点的距离最接近目标」的位置 (权 1/d², 近处的关系说了算)。比之前的
  // 斥力 + 弹簧 + 交叉力 + 椭圆墙 + 随机多起点 (几项互相打架, 真实拓扑上 10~30 条交叉、叶子叠成一团、每次增量整图挪动)
  // 少了所有调不平的魔数: 一份确定的起点 (径向树) 跑到收敛就是结果, 增量从当前位置接着收敛, 只动该动的。
  // 节点不重叠由一个包围盒碰撞项单独负责 (含名字标签, 按缩放后的字号算)。
  var GK = 70;   // 一条普通边的目标长度 (像素, 间距倍数 S.gs = 1 时): 名字是 16px 字, 一个名字 ~70~100px 宽, 边要比它长一截
  var gDeg = function (g) {
    if (g._deg) return g._deg;
    var d = {};
    g.links.forEach(function (l) { if (l.virt) return; d[l.s.id] = (d[l.s.id] || 0) + 1; d[l.t.id] = (d[l.t.id] || 0) + 1; });
    return (g._deg = d);
  };
  // 边的目标长度: 枢纽的边要长到一圈放得下它所有的邻居 (每个邻居约占 44px 弧长, 名字上下错开), 否则叶子只能叠在一起;
  // room 胶囊比圆点宽, 边从胶囊中心出发, 补上胶囊的半宽; host 边略短, 让 host 贴着自己的 room。
  var gLen = function (g, l) {
    // 框内 room 到 hub 的虚拟边: 短, 让一个频道的 room 聚成一团 (不随间距倍数放大, 框才紧凑)。
    if (l.virt) return l.s.isRoom || l.t.isRoom ? (l.s.isRoom ? l.s : l.t).w * 0.3 + 28 : 120;
    var dg = gDeg(g), m = Math.max(dg[l.s.id] || 1, dg[l.t.id] || 1);
    var ex = (l.s.isRoom ? l.s.w / 2 - 10 : 0) + (l.t.isRoom ? l.t.w / 2 - 10 : 0);
    return (Math.max(GK, m * 44 / (2 * Math.PI)) * (l.host ? 0.85 : 1) + ex) * (S.gs || 1);
  };
  // 目标距离矩阵 (Floyd, n ≤ 一两百时几毫秒): 拓扑或 room 宽度没变就沿用上一份。不连通的块按「比最远还远一点」摆在旁边。
  var gPrep = function (g) {
    if (g._D) return g._D;
    var ns = g.nodes, n = ns.length, ix = {}, i, j, k;
    var key = ns.map(function (p) { return p.id + ':' + (p.w || 0) + ':' + (p.h || 0); }).join('|') + '#' + S.glsig + '@' + (S.gs || 1);
    if (S.gD && S.gD.key === key) return (g._D = S.gD.D);
    var D = new Float64Array(n * n).fill(Infinity);
    ns.forEach(function (p, i) { ix[p.id] = i; D[i * n + i] = 0; });
    g.links.forEach(function (l) {
      var a = ix[l.s.id], b = ix[l.t.id], L = gLen(g, l);
      if (a !== b && L < D[a * n + b]) { D[a * n + b] = L; D[b * n + a] = L; }
    });
    var E = D.slice();   // 直接相连的两点
    for (k = 0; k < n; k++) for (i = 0; i < n; i++) {
      var dik = D[i * n + k];
      if (dik === Infinity) continue;
      for (j = 0; j < n; j++) { var v = dik + D[k * n + j]; if (v < D[i * n + j]) D[i * n + j] = v; }
    }
    // 相连的两点按自己那条边的长度, 不让最短路改短: 否则 A–B 的边比 A–C–B 绕路还长时, 目标距离会被压成
    // 「C 正好在 A、B 连线上」, 三角形塌成一条线, 两条边叠在第三条上。
    for (i = 0; i < n * n; i++) if (E[i] !== Infinity && E[i] > D[i]) D[i] = E[i];
    var mx = 0;
    for (i = 0; i < n * n; i++) if (D[i] !== Infinity && D[i] > mx) mx = D[i];
    for (i = 0; i < n * n; i++) if (D[i] === Infinity) D[i] = mx * 0.6 + GK * 2;
    S.gD = { key: key, D: D };
    return (g._D = D);
  };
  // 布局坐标就是屏幕像素 (视野缩放 k = 1 时): 节点半径、名字字号都是固定像素 (人 / wizard 名字 GFS = 12px, room 胶囊 13px, 字号在 CSS .rv-nm / .rv-room text, 名字基线 y 见 nodeHtml),
  // 不随画布缩放; 画布大小只改变间距 —— 首排按面板大小把目标边长整体乘 S.gs (gFitScale)。
  var GFS = 12;
  var gNameMax = function () { return (panelBox().w || 332) <= 420 ? 9 : 11; };   // 名字最多几个字, 再长省略号 (窄屏更短)
  // 包围盒 [半宽, 半高, 中心下移] (像素): 人 = 圆点 + 下方名字, 圆点上方留 4 (选中环 / 视角箭头在左右); room = 胶囊 (单行 26 高 / 两行 40 高)。
  var gBox = function (p) {
    if (p.hub) return [0, 0, 0];
    if (p.isRoom) return [p.w / 2 + 3, (p.h || 26) / 2 + 3, 0];
    var hw = Math.max(p.r + 12, Math.min(gNameMax(), String((p.ref && p.ref.name) || '').length) * 0.29 * GFS + 3);
    var top = p.r + 4, bot = p.r + 5 + GFS;
    return [hw, (top + bot) / 2, (bot - top) / 2];
  };
  // 碰撞: 两个包围盒相交就沿穿透最浅的轴各退一半 (被钉住的不动, 另一个退全程)。
  var gCollide = function (g, s) {
    var ns = g.nodes, n = ns.length;
    var bs = ns.map(gBox);
    for (var a = 0; a < n; a++) for (var b = a + 1; b < n; b++) {
      var p = ns[a], q = ns[b], A = bs[a], B = bs[b];
      var dx = q.x - p.x, dy = (q.y + B[2]) - (p.y + A[2]);
      var ox = A[0] + B[0] - Math.abs(dx), oy = A[1] + B[1] - Math.abs(dy);
      if (ox <= 0 || oy <= 0) continue;
      var fp = p.fx == null, fq = q.fx == null;
      if (!fp && !fq) continue;
      var wp = fp && fq ? 0.5 : fp ? 1 : 0;
      if (ox < oy) { var mx = ox * s * (dx < 0 ? -1 : 1); p.x -= mx * wp; q.x += mx * (1 - wp); }
      else { var my = oy * s * (dy < 0 ? -1 : 1); p.y -= my * wp; q.y += my * (1 - wp); }
    }
  };
  // 框的碰撞 (只在有频道框时): ① 不属于某框的节点 (别的 room / 人 / wizard) 的包围盒压进了这个框, 沿「出框最近」的方向推出去 (被钉住的不动);
  // ② 两个框的矩形相交, 沿穿透最浅的轴把两边框内的 room 各退一半。框没有自己的坐标, 矩形每步由框内 room 现算 (gFrameBox)。
  var gFrameCollide = function (g, s) {
    var fs = g.frames;
    if (!fs || !fs.length) return;
    var ix = function (p) { return p.x; }, iy = function (p) { return p.y; };
    var rs = fs.map(function (f) { return gFrameBox(f, ix, iy); });
    // 视野缩到 1 以下 (窄屏塞频道框) 时, 节点形状 (圆的半径 / 名字宽度) 不跟着缩: 判「压进框」要按屏幕尺寸
    // 把节点包围盒放大 1/k, 否则框边会切掉一点圆点 (图上看是人贴/压在虚线上)。
    var vk = Math.max(0.5, Math.min(1, (S.gvNow && S.gvNow.k) || 1)), ik = 1 / vk;
    fs.forEach(function (f, i) {
      var R = rs[i];
      g.nodes.forEach(function (p) {
        if (p.hub || p.fx != null || f.set[p.id]) return;
        var b = gBox(p), cy = p.y + b[2], l = p.x - b[0] * ik, r = p.x + b[0] * ik, t = cy - b[1] * ik, d = cy + b[1] * ik;
        if (r <= R.x0 || l >= R.x1 || d <= R.y0 || t >= R.y1) return;
        // 只推到框边 (m = 穿透), 不额外加固定 10px 空隙: 加了它会每帧过冲 —— 这一帧被推出框 10px, 下一帧 gCollide
        // 把邻居推回来又被整段推出 20px, 60fps 下就是 +-10~20px 的抖动 (拖动时最明显)。不阻尼: 阻尼会让被两个
        // 约束夹住的人停在框内十几到几十像素 (实测 q50 12px), 全推反而每帧停在框边上 (实测 q50 1px)。
        var ex = [r - R.x0, R.x1 - l, d - R.y0, R.y1 - t], k = ex.indexOf(Math.min.apply(null, ex)), m = ex[k] * s;
        if (k === 0) p.x -= m; else if (k === 1) p.x += m; else if (k === 2) p.y -= m; else p.y += m;
      });
    });
    for (var a = 0; a < fs.length; a++) for (var c = a + 1; c < fs.length; c++) {
      var A = rs[a], B = rs[c];
      var ox = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0), oy = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
      if (ox <= 0 || oy <= 0) continue;
      // 窄长的面板 (手机 / 左栏) 优先上下错开、宽面板优先左右错开: 框很大, 沿面板的短边排会把图撑出画布。
      var horiz = g.hh >= g.hw ? ox < oy * 0.4 : ox < oy * 2.5, sg = horiz ? ((A.x0 + A.x1) < (B.x0 + B.x1) ? -1 : 1) : ((A.y0 + A.y1) < (B.y0 + B.y1) ? -1 : 1), m2 = (horiz ? ox : oy) * s / 2;
      var mv = function (f, dir) {
        f.nodes.concat(f.mons || []).forEach(function (p) { if (p.fx == null) { if (horiz) p.x += dir * m2; else p.y += dir * m2; } });
      };
      mv(fs[a], sg); mv(fs[c], -sg);
    }
  };
  // 边让点: 一个点离一条不以它为端点的边太近 (投影在线段内部) 就沿法线推到够远 —— stress 只管点对点的距离,
  // 不管点压在边上; 三角形挤扁时第三个点会躺在对边上, 边和点完全重叠看不出连着谁。只推点, 不动边的两端:
  // 枢纽是几十条边的端点, 每条都让它退一点会把整张图推着走。正好共线 (距离 0) 时按点的序号奇偶定往哪边推, 保持确定性。
  // 推离一条边可能又推到另一条边上 (点夹在两条边之间): 最多来回三遍, 直到一遍里没人再动。
  var gEdgeClear = function (g) {
    var ns = g.nodes, ls = g.links, moved = true;
    for (var pass = 0; pass < 3 && moved; pass++) {
      moved = false;
      for (var li = 0; li < ls.length; li++) {
        var l = ls[li], A = l.s, B = l.t, vx = B.x - A.x, vy = B.y - A.y, L2 = vx * vx + vy * vy;
        if (l.virt || L2 < 1) continue;
        var Ln = Math.sqrt(L2), nx = -vy / Ln, ny = vx / Ln;
        for (var i = 0; i < ns.length; i++) {
          var p = ns[i];
          if (p === A || p === B || p.fx != null || p.hub) continue;
          var t = ((p.x - A.x) * vx + (p.y - A.y) * vy) / L2;
          if (t <= 0.03 || t >= 0.97) continue;
          var d = (p.x - A.x - t * vx) * nx + (p.y - A.y - t * vy) * ny;
          var gap = (p.isRoom ? (p.h || 26) / 2 : p.r) + 6 - Math.abs(d);
          if (gap <= 0) continue;
          var m = gap * (d > 0.01 ? 1 : d < -0.01 ? -1 : (i % 2 ? 1 : -1));
          p.x += nx * m; p.y += ny * m; moved = true;
        }
      }
    }
  };
  // 一步: 每个点一次局部 SMACOF 更新 (Gauss–Seidel, 就地), alpha 决定这一步走多远; 被钉住 (拖动中) 的 fx/fy 不动。
  // g.anchor (拖动时): 每个点额外拴在拖动开始时的位置上, 权重 = 它全部 stress 权重 —— 离被拖点越远越不动;
  // 不拴的话 stress 只认相对距离, 拖一个点整张图会跟着平移。cs = 碰撞力度 (缺省随 alpha); rough = 不做边让点 (首排的粗排阶段, 先让 stress 把大形状排开, 早推会把点推过别的边)。返回这一步最大的位移, 供收敛判断。
  var gStep = function (g, alpha, cs, rough) {
    var ns = g.nodes, n = ns.length, mv = 0;
    if (n < 2) return 0;
    var D = gPrep(g), t = Math.min(1, alpha * 2.5), an = g.anchor;
    for (var i = 0; i < n; i++) {
      var p = ns[i];
      if (p.fx != null) { p.x = p.fx; p.y = p.fy; continue; }
      var sx = 0, sy = 0, sw = 0;
      for (var j = 0; j < n; j++) {
        if (j === i) continue;
        var q = ns[j], d = D[i * n + j], w = 1 / (d * d);
        var dx = p.x - q.x, dy = p.y - q.y, e = Math.sqrt(dx * dx + dy * dy);
        if (e < 0.01) { dx = 0.5 - Math.random(); dy = 0.5 - Math.random(); e = Math.sqrt(dx * dx + dy * dy); }
        sx += w * (q.x + d * dx / e); sy += w * (q.y + d * dy / e); sw += w;
      }
      if (an && an[p.id]) { sx += sw * an[p.id][0]; sy += sw * an[p.id][1]; sw *= 2; }
      var mx = (sx / sw - p.x) * t, my = (sy / sw - p.y) * t;
      p.x += mx; p.y += my;
      mv = Math.max(mv, Math.abs(mx), Math.abs(my));
    }
    gCollide(g, cs == null ? 1 : cs);
    gFrameCollide(g, cs == null ? 1 : cs);
    // 边让点是硬约束 (每步把压边的点整段推出去), 不随热量衰减: 软的话热量小时 stress 每帧往回拉一点, 又慢慢压回边上。
    if (!rough) gEdgeClear(g);
    return mv;
  };
  // 径向树起点: 每个连通块从度数最大的点 BFS, 子树按叶子数分扇区、按目标边长外推 —— 树上零交叉, stress 只需微调。
  var gRadialInit = function (g) {
    var ns = g.nodes, dg = gDeg(g), adj = {}, done = {}, offX = 0;
    g.links.forEach(function (l) { (adj[l.s.id] = adj[l.s.id] || []).push(l); (adj[l.t.id] = adj[l.t.id] || []).push(l); });
    var other = function (l, u) { return l.s === u ? l.t : l.s; };
    ns.slice().sort(function (a, b) { return (dg[b.id] || 0) - (dg[a.id] || 0) || (a.id < b.id ? -1 : 1); }).forEach(function (root) {
      if (done[root.id]) return;
      var kids = {}, q = [root], comp = [], leaves = {}, R = 0;
      done[root.id] = true;
      while (q.length) {
        var u = q.shift();
        comp.push(u); kids[u.id] = [];
        (adj[u.id] || []).slice().sort(function (a, b) { return (dg[other(a, u).id] || 0) - (dg[other(b, u).id] || 0); }).forEach(function (l) {
          var v = other(l, u);
          if (done[v.id]) return;
          done[v.id] = true; kids[u.id].push({ v: v, len: gLen(g, l) }); q.push(v);
        });
      }
      var count = function (u) { var k = kids[u.id]; return (leaves[u.id] = k.length ? k.reduce(function (s, c) { return s + count(c.v); }, 0) : 1); };
      var place = function (u, a0, a1, rad) {
        var at = a0;
        kids[u.id].forEach(function (c) {
          var w = (a1 - a0) * leaves[c.v.id] / leaves[u.id], mid = at + w / 2, r = rad + c.len;
          c.v.x = Math.cos(mid) * r; c.v.y = Math.sin(mid) * r; R = Math.max(R, r);
          place(c.v, at, at + w, r); at += w;
        });
      };
      count(root);
      root.x = 0; root.y = 0;
      place(root, -Math.PI, Math.PI, 0);
      comp.forEach(function (p) { p.x += offX + R; });
      offX += 2 * R + GK * 2;
    });
    var cx = 0;
    ns.forEach(function (p) { cx += p.x; });
    cx /= ns.length || 1;
    ns.forEach(function (p) { p.x -= cx; });
  };
  // 主轴转到面板的长边方向: 只转不缩, 距离一概不变 (左栏竖条 / 宽屏都填得满)。
  var gAlign = function (g) {
    var ns = g.nodes, n = ns.length;
    if (n < 3) return;
    var cx = 0, cy = 0, sxx = 0, syy = 0, sxy = 0;
    ns.forEach(function (p) { cx += p.x; cy += p.y; });
    cx /= n; cy /= n;
    ns.forEach(function (p) { var x = p.x - cx, y = p.y - cy; sxx += x * x; syy += y * y; sxy += x * y; });
    var rot = (g.hh >= g.hw ? Math.PI / 2 : 0) - 0.5 * Math.atan2(2 * sxy, sxx - syy), c = Math.cos(rot), s = Math.sin(rot);
    ns.forEach(function (p) { var x = p.x - cx, y = p.y - cy; p.x = x * c - y * s; p.y = x * s + y * c; });
  };
  // 图的画布 (像素): 面板减去标题行与图例 (legendH 量图例实际高度: 窄屏折两行时第二行不被压到底栏下)。
  var gPanel = function () {
    return { w: Math.max(240, (panelBox().w || 332) - 12), h: Math.max(260, (panelBox().h || 620) - 38 - legendH()) };
  };
  // 要多大的缩放才能把整张图 (节点中心 ± 各自的像素包围盒) 放进画布: 节点大小不缩, 只缩中心之间的距离。
  var gFitK = function (g, pn) {
    var x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, el = 0, er = 0, et = 0, eb = 0;
    g.nodes.forEach(function (p) {
      var b = gBox(p);
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      el = Math.max(el, b[0]); er = el; et = Math.max(et, b[1] - b[2]); eb = Math.max(eb, b[1] + b[2]);
    });
    if (!g.nodes.length) return { k: 1, cx: 0, cy: 0 };
    // 有频道框时按「节点包围盒 + 框矩形」的真实外框来定中心与缩放 (框在节点之外还有一圈边距和标题条, 只按节点中心算会让框被画布边切掉)。
    if ((g.frames || []).length) {
      var X0 = 1e9, X1 = -1e9, Y0 = 1e9, Y1 = -1e9, ix = function (p) { return p.x; }, iy = function (p) { return p.y; };
      g.nodes.forEach(function (p) {
        var b = gBox(p);
        X0 = Math.min(X0, p.x - b[0]); X1 = Math.max(X1, p.x + b[0]); Y0 = Math.min(Y0, p.y + b[2] - b[1]); Y1 = Math.max(Y1, p.y + b[2] + b[1]);
      });
      g.frames.forEach(function (f) { var b = gFrameBox(f, ix, iy); X0 = Math.min(X0, b.x0); X1 = Math.max(X1, b.x1); Y0 = Math.min(Y0, b.y0); Y1 = Math.max(Y1, b.y1); });
      return { k: Math.max(0.05, Math.min((pn.w - 28) / Math.max(1, X1 - X0), (pn.h - 28) / Math.max(1, Y1 - Y0))), cx: (X0 + X1) / 2, cy: (Y0 + Y1) / 2 };
    }
    var pad = 14, kx = (pn.w - 2 * pad - el - er) / Math.max(1, x1 - x0), ky = (pn.h - 2 * pad - et - eb) / Math.max(1, y1 - y0);
    return { k: Math.max(0.05, Math.min(kx, ky)), cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  };
  // 间距随画布: 把整张图 (连同目标边长) 按「恰好放满画布」等比缩放, 夹在 0.8~2 倍之间 —— 再小就宁可让图溢出画布 (拖背景平移),
  // 也不把点挤到名字压在一起; 节点本身不缩放。
  var gFitScale = function (g) {
    var f = gFitK(g, gPanel()), s0 = S.gs || 1, s1 = Math.max(0.8, Math.min(2, s0 * f.k)), r = s1 / s0;
    if (Math.abs(r - 1) < 0.02) return false;
    g.nodes.forEach(function (p) { p.x = f.cx + (p.x - f.cx) * r; p.y = f.cy + (p.y - f.cy) * r; });
    S.gs = s1; g._D = null;
    return true;
  };
  // 首次出图: 径向树起点 → stress 跑到收敛 → 主轴对齐面板 → 按估计的标签尺寸再收一段 (碰撞跟上)。确定性, 同一张图每次一样。
  var gLayout = function (g) {
    if (g.nodes.length < 2) { g.nodes.forEach(function (p) { p.x = 0; p.y = 0; }); return; }
    S.gs = 1; g._D = null;
    gRadialInit(g);
    for (var i = 0; i < 300; i++) if (gStep(g, 0.4, undefined, true) < 0.05 && i > 20) break;
    gAlign(g);
    // 按画布定间距: 缩放 → 带碰撞排一段 (碰撞会把图撑大) → 再按画布缩放, 来回三轮, 让「放满画布」时名字不压在一起。
    for (var it = 0; it < 3; it++) {
      gFitScale(g);
      for (var k = 0; k < 60; k++) gStep(g, 0.4 * Math.pow(0.95, k), 0.5);
    }
    // 收尾: stress 步子逐渐收小, 碰撞保持全力 —— 最后由碰撞说了算, 名字标签不压在一起。
    for (var j = 0; j < 80; j++) gStep(g, 0.4 * Math.pow(0.95, j), 0.5);
  };
  // 常驻循环: alpha 逐帧衰减, 衰减到几乎为 0 就停帧; 拖动时 gtarget 把热量吊在 0.3 上。
  // 视野是否还是「整张图」(没缩放 / 平移过): 是的话 drawPos 每帧让视野跟着内容走 (见 gView)。
  var gUntouched = function () { return (S.gzoom || 1) === 1 && !S.gpx && !S.gpy; };
  var gLoop = function () {
    S.graf = 0;
    var g = S.g;
    if (!g || !S.gdom) return;
    gStep(g, Math.max(S.galpha || 0, S.gtarget || 0));
    S.galpha = (S.galpha || 0) * 0.97;
    drawPos(g);
    if (S.galpha > 0.012 || S.gtarget) S.graf = requestAnimationFrame(gLoop);
  };
  var gKick = function (alpha, hold) {
    S.galpha = Math.max(S.galpha || 0, alpha);
    if (hold) S.gtarget = alpha;
    if (!S.graf && S.gdom) S.graf = requestAnimationFrame(gLoop);
  };
  // 换到列表 / 离开图: 停帧, DOM 引用作废; 节点坐标留在 S.gnodes, 回到图时接着用。
  var gStop = function () {
    if (S.graf) cancelAnimationFrame(S.graf);
    S.graf = 0; S.gtarget = 0; S.gdom = null; S.gdrag = '';
  };
  var nodeOn = function (n) {
    if (n.hub) return false;
    return n.isRoom ? (!!D.roomId && D.roomId === n.ref.id) : isRoleId(n.ref.target);
  };
  var nodeCls = function (n) {
    if (n.isRoom) return 'rv-node rv-room' + (isContainer(n.ref) ? ' arch' : '') + (nodeOn(n) ? ' on' : '');
    var human = n.ref.kind === 'human';
    return 'rv-node rv-person ' + (human ? 'human' : 'wizard st-' + stateOfNode(n.ref) + (coldOfNode(n.ref) ? ' cold' : '') + (fadeAtOf(n.ref) ? ' fade' : '')) + (nodeOn(n) ? ' on' : '') + (n.ref.ghost ? ' ghost' : '');
  };
  // 名字过长用省略号收尾 (全名在节点 <title> 悬停里), 不再硬截成 `DavidDavi` 这种半截词。
  var clipName = function (t, n) { t = String(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  // 帽子底边 y: 戴在「节点圆本身」(不是选中环) 头上 —— 底边两角落在圆弧上 (x = 半宽, 夹在 0.8r 内防小圆开方为负), 中段略陷进圆里, 所以按每个节点自己的半径算、无缝隙。
  var gearY = function (rr, hw) {
    var x = Math.min(hw, rr * 0.8);
    return -Math.sqrt(rr * rr - x * x);
  };
  // 一顶帽子的 <g>: 底边中点落在 (x, y) —— 素材先平移到自己的底边中点, 再缩放。
  var hatAt = function (kind, x, y, s) {
    var h = HATS[kind];
    return '<g class="' + h.cls + '" transform="translate(' + x.toFixed(1) + ' ' + y.toFixed(1) + ') scale(' + (s || h.s) + ') translate(-32 -' + h.bottom + ')">' + h.parts + '</g>';
  };
  // 节点头顶: 底边贴圆上沿 (gearY), 略陷进圆里 .6px 无缝; 画在 .rv-body 外面, 不跟呼吸动画缩放。
  var headGear = function (rr, steward, host, lead) {
    var g = gearOf(steward, host, lead);
    return g ? hatAt(g, 0, gearY(rr, HATS[g].hw * HATS[g].s) + 0.6) : '';
  };
  var nodeHtml = function (n) {
    if (n.isRoom) {
      var r = n.ref;
      var un = unreadOf(r);
      var lines = n.lines && n.lines.length ? n.lines : [String(n.label != null ? n.label : roomLabelOf(r))];
      var h = n.h || 26, top = -h / 2, left = -n.w / 2 + 8;
      var icon = roomIcon(r);
      var iconW = gTextW(icon + ' ');
      var two = lines.length > 1;
      var spans = lines.map(function (line, i) {
        var x = i === 0 ? left : left + iconW;
        var y = two ? (i === 0 ? -3.5 : 12.5) : 4.7;
        return '<tspan x="' + x.toFixed(1) + '" y="' + y + '">' + esc((i === 0 ? icon + ' ' : '') + line) + '</tspan>';
      }).join(' ');
      var dot = un ? '<g class="rv-un"><circle cx="' + (n.w / 2 - 2).toFixed(1) + '" cy="' + top.toFixed(1) + '" r="' + (un > 9 ? 8 : 7) + '"/><text x="' + (n.w / 2 - 2).toFixed(1) + '" y="' + (top + 3).toFixed(1) + '" text-anchor="middle">' + (un > 99 ? '99+' : un) + '</text></g>' : '';
      return '<title>' + esc(roomLabelOf(r) + ' · ' + roomKindWord(r) + (isContainer(r) ? ' · 旧频道 room (只读存档)' : '') + (r.channel ? ' · 频道 ' + channelName(r.channel.id, r.channel.name) : '') + (un ? ' · 未读 ' + un + ' 条' : '') + (r.openDuties ? ' · 未决 duty ' + r.openDuties + ' 件' : '')) + '</title>' +
        '<rect x="' + (-n.w / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + n.w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="9"/>' +
        '<text x="' + left.toFixed(1) + '" y="' + (two ? -3.5 : 4.7) + '">' + spans + '</text>' + dot;
    }
    var p = n.ref, human = p.kind === 'human', st = stateOfNode(p), rr = n.r;
    var sides = human ? 0 : polySides(p);
    // 本体 (sh) 按聪明程度画 n 边形 (n=0 → 圆), 填色 / 虚线 / 白底都走同一个 .sh 样式, 与形状无关; 选中不再有圆环也不改描边, 只靠名字蓝色加粗 (.on)。
    var shape = function (cls, grow) {
      return polyEl(sides, rr + grow, cls);
    };
    // 命中区: 形状本身只有 14~20px, 用户按的是「这个节点」而不是那个小多边形 —— 再垫一个透明圆,
    // 否则点在图形与名字之间的空隙只落到 svg 上 (被当成拖背景), 看着就是「点不动」。
    var tap = '<circle class="rv-tap" r="' + (rr + 8) + '"/>';
    // 用户不画圆: 一个 👤 emoji + 名字 (多位用户靠名字分辨); 选中与否只靠名字蓝色加粗 (.on)。
    if (human) return '<title>' + esc(p.name + ' · 用户') + '</title>' + tap +
      '<g class="rv-body"><text class="rv-emo" y="5.5" text-anchor="middle">👤</text></g>' +
      '<text class="rv-nm" y="' + (rr + 13) + '" text-anchor="middle">' + esc(clipName(p.name, gNameMax())) + '</text>';
    var tip = [p.name, ST_WORD[st], coldOfNode(p) ? COLD_WORD : '', fadeAtOf(p) ? '刚结束 (' + Math.ceil((FADE_MS - (srvNow() - fadeAtOf(p))) / 60000) + ' 分钟内渐隐)' : '', rankTip(p.steward, n.host, p.lead), smartsTip(p)].filter(Boolean).join(' · ');
    return '<title>' + esc(tip) + '</title>' + tap +
      '<g class="rv-body">' + shape('sh', 0) + '</g>' + headGear(topR(sides, rr), p.steward, n.host, p.lead) +
      '<text class="rv-nm" y="' + (rr + 13) + '" text-anchor="middle">' + esc(clipName(p.name, gNameMax())) + '</text>';
  };
  // 选中 room 时只有「当前 role → 该 room」那条 (直连线则是它自己) 是 .on.sel; 该 room 的其余成员边保持普通灰, 不抢「哪条是选中的 edge」。
  // role 不是成员 (旧链接) 时没有这条边, 只有 room 节点 .on。
  var edgeCls = function (l) {
    var sel = !!D.roomId && D.roomId === l.room && (l.direct || isRoleId(String(l.b).slice(2)));
    return 'rv-edge' + (l.host ? ' host' : '') + (l.direct ? ' direct' : '') + (l.direct && l.unread ? ' unread' : '') +
      (sel ? ' on sel' : '');
  };
  // 频道框配色: 对频道 id 做稳定 hash 取色相 —— 同一频道每次加载颜色不变, 不同频道可辨;
  // 填充压到 7% 不压住框内胶囊与虚线, 描边 50% 够分辨。
  var channelTint = function (cid) {
    var h = 0;
    for (var i = 0; i < cid.length; i++) h = (h * 31 + cid.charCodeAt(i)) >>> 0;
    // 黄金角散布: 相近的 id 也会落到相隔很远的色相上 (直接取模会挤在相邻的绿/黄)。
    var hue = Math.round((h * 137.508) % 360);
    return { fill: 'hsla(' + hue + ', 62%, 62%, .07)', stroke: 'hsla(' + hue + ', 46%, 52%, .5)' };
  };
  // 频道框的 tooltip 与矩形 (标题文字在上层, 见 syncGraphDom); 矩形的坐标每帧由 drawPos 设。
  var frameHtml = function (f) {
    return '<title>' + esc('频道 ' + f.name + (f.host && f.host.name ? ' · 领主 ' + f.host.name : ' · 未绑领主') + ' · ' + f.nodes.length + ' 个 room') + '</title>' +
      '<rect rx="14"/>';
  };
  // 增量同步 DOM: 没了的删, 新的建, 其余只在内容 / class 变了时才写。
  var syncGraphDom = function (svg, g) {
    var dom = S.gdom;
    var layer = function (c) { return svg.querySelector('.' + c); };
    var ids = {}, ks = {}, fids = {};
    // hub 节点与虚拟边只参与布局, 不进 DOM; 频道框单独一层 (rv-gframes), 画在最底下。
    var nodes = g.nodes.filter(function (n) { return !n.hub; }), links = g.links.filter(function (l) { return !l.virt; });
    nodes.forEach(function (n) { ids[n.id] = true; });
    links.forEach(function (l) { ks[l.key] = true; });
    (g.frames || []).forEach(function (f) { fids[f.id] = true; });
    Object.keys(dom.frames).forEach(function (id) { if (!fids[id]) { dom.frames[id].remove(); dom.frames[id]._tx.remove(); if (dom.frames[id]._cr) dom.frames[id]._cr.remove(); delete dom.frames[id]; } });
    // 框 = 底层的一个 <g> (矩形 + tooltip) + 标题文字另放在边的上面一层 (rv-gftl): 边穿过标题时字不被线划掉, 字带一圈底色描边。
    (g.frames || []).forEach(function (f) {
      var e = dom.frames[f.id];
      if (!e) {
        e = document.createElementNS(SVGNS, 'g');
        e.setAttribute('data-channel', f.cid);
        var tint = channelTint(f.cid);
        e.style.setProperty('--cf', tint.fill);
        e.style.setProperty('--cs', tint.stroke);
        e._tx = document.createElementNS(SVGNS, 'text');
        layer('rv-gframes').appendChild(e);
        layer('rv-gftl').appendChild(e._tx);
        dom.frames[f.id] = e;
      }
      if (e.getAttribute('class') !== 'rv-frame') e.setAttribute('class', 'rv-frame');
      var h = frameHtml(f), t = frameTitle(f);
      if (e._h !== h) { e._h = h; e.innerHTML = h; e._rc = e.querySelector('rect'); }
      var th = '<tspan class="fn">' + esc(t.name) + '</tspan><tspan class="fh' + (t.bound ? '' : ' none') + '">' + esc(t.tail) + '</tspan>';
      if (e._tx._h !== th) { e._tx._h = th; e._tx.setAttribute('class', 'rv-ftl'); e._tx.innerHTML = th; }
      // 领主冠: 绑了领主才有; 与标题文字同层, 位置每帧跟着文字走 (见 drawPos)。
      if (t.bound && !e._cr) { e._cr = document.createElementNS(SVGNS, 'g'); e._cr.setAttribute('class', 'rv-ftcrown'); e._cr.innerHTML = hatAt('lord', 0, 0, 0.2); layer('rv-gftl').appendChild(e._cr); }
      if (!t.bound && e._cr) { e._cr.remove(); e._cr = null; }
    });
    Object.keys(dom.nodes).forEach(function (id) { if (!ids[id]) { dom.nodes[id].remove(); delete dom.nodes[id]; } });
    Object.keys(dom.edges).forEach(function (k) {
      if (ks[k]) return;
      dom.edges[k].ln.remove(); if (dom.edges[k].hit) dom.edges[k].hit.remove();
      delete dom.edges[k];
    });
    links.forEach(function (l) {
      var d = dom.edges[l.key];
      if (!d) {
        d = { ln: document.createElementNS(SVGNS, 'line'), hit: null };
        layer('rv-gedges').appendChild(d.ln);
        // 每条边 (成员边 / 直连线) 都叠一条透明粗线当点击区: 点边 = 切换这个 room 的选中 (选中的再点 = 取消选中)。
        d.hit = document.createElementNS(SVGNS, 'line');
        d.hit.setAttribute('class', 'rv-hit');
        d.hit.setAttribute('data-link', l.room);
        d.hit.setAttribute('data-edge', l.key);
        d.hit.onclick = function () { if (S.gmoved) return; graphOpenRoom(l.room); };
        layer('rv-ghits').appendChild(d.hit);
        dom.edges[l.key] = d;
      }
      d.l = l;
      var c = edgeCls(l);
      if (d.ln.getAttribute('class') !== c) d.ln.setAttribute('class', c);
    });
    nodes.forEach(function (n) {
      var e = dom.nodes[n.id];
      if (!e) {
        e = document.createElementNS(SVGNS, 'g');
        if (n.isRoom) { e.setAttribute('data-room', n.ref.id); e.onclick = function () { if (S.gmoved) return; graphOpenRoom(n.ref.id); }; }
        else { e.setAttribute('data-node', n.ref.target); e.onclick = function () { if (S.gmoved) return; setPane('msgs'); goRole(n.ref.target); }; }
        layer('rv-gnodes').appendChild(e);
        dom.nodes[n.id] = e;
      }
      var c = nodeCls(n);
      if (e.getAttribute('class') !== c) e.setAttribute('class', c);
      // fade 的进度 = 结束时刻到现在已过多久 (负 delay); 新一轮收口 (fadeAt 变了) 才重设, 平时不碰样式。
      var fa = n.isRoom ? 0 : fadeAtOf(n.ref);
      if (e._fa !== fa) {
        e._fa = fa;
        if (fa) e.style.setProperty('--fd', '-' + Math.max(0, srvNow() - fa) + 'ms'); else e.style.removeProperty('--fd');
      }
      var h = nodeHtml(n);
      if (e._h !== h) { e._h = h; e.innerHTML = h; }
    });
    // 选中的节点 (含它两侧的 < >) 提到最上层: 邻近节点名字的白色描边 (paint-order: stroke) 否则会盖住 chevron 的一截。
    // 只在有选中节点后面还跟着别的节点时才挪 (新节点按创建顺序排在后面), 平时不动 DOM。
    var nodesLayer = layer('rv-gnodes'), picked = nodes.filter(nodeOn).map(function (n) { return dom.nodes[n.id]; }).filter(Boolean);
    var buried = picked.some(function (e) { var nx = e.nextElementSibling; return !!nx && picked.indexOf(nx) < 0; });
    if (buried) picked.forEach(function (e) { nodesLayer.appendChild(e); });
  };
  var bindGraph = function (svg) {
    if (!svg) return;
    // 指针 → 布局坐标: drawPos 的逆 (viewBox 与像素 1:1, 只需扣掉 svg 的位置)。
    var toWorld = function (e) {
      var v = S.gvNow, rc = svg.getBoundingClientRect();
      if (!v) return { x: 0, y: 0 };
      return { x: (e.clientX - rc.left - v.ox) / v.k + v.cx, y: (e.clientY - rc.top - v.oy) / v.k + v.cy };
    };
    var start = null;
    svg.onpointerdown = function (e) {
      var el = e.target.closest ? e.target.closest('[data-node],[data-room]') : null;
      var node = el && el.getAttribute('data-node'), room = el && el.getAttribute('data-room');
      // monitor 卫星节点 (同一个 monitor 可在多个 room 旁各有一个): data-node 是 monitor 的 target, 节点 id 另带在 data-nid。
      start = { id: el && el.getAttribute('data-nid') || (node ? 'p:' + node : room ? 'r:' + room : ''), el: el,
        x: e.clientX, y: e.clientY, px: S.gpx || 0, py: S.gpy || 0 };
      S.gmoved = false;
      S.gdrag = start.id;
      // 不能在这里 capture: 指针捕获会把随后的 click 改派给 svg, 节点上的点开就失灵了。
      // 等真的开始拖了再捕获。
    };
    svg.onpointermove = function (e) {
      if (!start) return;
      var dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!S.gmoved && dx * dx + dy * dy < 16) return;
      if (!S.gmoved) {
        try { svg.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器 */ }
        // 拖节点: 其余点拴在此刻的位置上 (见 gStep 的 anchor), 只有近邻被带着走。
        if (start.id && S.g) { var an = {}; S.g.nodes.forEach(function (p) { an[p.id] = [p.x, p.y]; }); S.g.anchor = an; }
      }
      S.gmoved = true;
      // 拖动期间只改这一处, 不重建 DOM —— 重建会把指针捕获和这次拖拽一起丢掉。
      if (start.id) {
        var w = toWorld(e);
        // 抓住的节点钉在指针上, 热量吊在 0.3: 邻居被弹簧 / 斥力带着走; 松手后放开它继续松弛。
        var node = S.gnodes && S.gnodes[start.id];
        if (node) {
          node.x = w.x; node.y = w.y; node.fx = w.x; node.fy = w.y;
          gKick(0.3, true);
        }
      } else {
        // 平移: 像素直接加到平移量上 (viewBox 与像素 1:1)。
        S.gpx = start.px + dx || 0.001;   // 拖回原点也算动过 (0 会被当成「没平移」, 视野又开始跟内容)
        S.gpy = start.py + dy;
        if (S.g) drawPos(S.g);
      }
    };
    var stop = function (e) {
      var held = start && start.id && S.gnodes && S.gnodes[start.id];
      start = null;
      S.gdrag = '';
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* 已释放 */ }
      // 放开钉子, 热量不再吊着: 它和邻居在力的作用下自然落定。
      if (held) { held.fx = null; held.fy = null; }
      if (S.g) S.g.anchor = null;
      S.gtarget = 0;
      gKick(0.15);
    };
    svg.onpointerup = stop;
    svg.onpointercancel = stop;
    svg.onwheel = function (e) {
      e.preventDefault();
      var z = Math.max(0.35, Math.min(4, (S.gzoom || 1) * (e.deltaY < 0 ? 1.12 : 0.89)));
      // 以画布中点为不动点缩放: 平移量跟着同比缩放。只缩放中心之间的距离, 节点 / 字号不变。
      var f = z / (S.gzoom || 1);
      S.gzoom = z; S.gpx = (S.gpx || 0) * f; S.gpy = (S.gpy || 0) * f;
      if (S.g) drawPos(S.g);
    };
    // 双击 = 复位视野并整图重排 (拖乱了 / 增量攒多了时回到确定的那一份)。
    svg.ondblclick = function () { S.gzoom = 1; S.gpx = 0; S.gpy = 0; S.gfit = true; S.grelayout = true; renderGraph(); };
    svg.onclick = function () { setTimeout(function () { S.gmoved = false; }, 0); };
  };
  // 视野: svg 的 viewBox 恒等于它的像素尺寸 (1 单位 = 1 像素), 节点半径 / 名字字号 / 线宽 / 箭头都是固定像素;
  // 视野缩放 (k) 与平移只作用在节点中心的坐标上 —— 屏幕坐标 = (布局坐标 − 中心) × k + 画布中点 + 平移。
  // 取景只在首次出图 / 双击重排 / 画布尺寸变化时算一次, 之后不再跟着内容跑 (否则谁动一下整张图就重新居中, 看着像自己往左滑)。
  // k 夹在 0.95~1: 不放大, 也几乎不缩 ——
  // 节点和字是固定像素, 再缩只会把名字压到一起; 画布实在放不下 (手机上三十几个节点) 就溢出, 拖背景平移看其余部分;
  // 例外: 有频道框时下限放到 0.8 —— 一个框刚好比画布宽一点时宁可按比例缩进画布, 也别把虚线框切在画布边上 (框是频道边界, 切一半看着像少个频道);

  // 视野 = 取景 (v0) 叠加用户的缩放 (S.gzoom) 与平移 (S.gpx / S.gpy, 像素): 平移永远由用户拖背景决定, 图不会自己滑。
  // 以前是「没缩放/平移过就每帧按内容重算」: 布局还在收敛时包围盒每帧都变 → 中心与缩放跟着变, 整张图自己在滑。
  var gViewFit = function (f, pn, frames, rescue) {
    // 窄屏 (手机 / 左栏) 上的频道框: 宁可缩到 0.8 也要整个框进画布 (不让虚线框被画布边切掉); 宽屏不变。
    // rescue = 兜底修正 (见 gRescueView): 内容确实放不下时允许再缩一些, 也要让框 (和它的标题条) 整个进画布。
    var kmin = rescue ? 0.55 : ((frames || []).length && pn.w < 420 ? 0.8 : 0.95);
    return { k: Math.max(kmin, Math.min(1, f.k)), cx: f.cx, cy: f.cy };
  };
  // 取景只做一次 (首次出图 / 双击重排 / 画布尺寸变了): 不再按内容每帧重算 —— 以前谁动一下 (拖节点、来一条新消息)
  // 整张图就跟着重新居中/缩放, 看起来就是自己在往左滑。现在视野由用户拖背景平移 (S.gpx / S.gpy) 与滚轮缩放控制。
  var gView = function (g) {
    var pn = gPanel();
    if (!S.gv0) S.gv0 = gViewFit(gFitK(g, pn), pn, g.frames);
    var v0 = S.gv0;
    return { w: pn.w, h: pn.h, k: v0.k * (S.gzoom || 1), cx: v0.cx, cy: v0.cy, ox: pn.w / 2 + (S.gpx || 0), oy: pn.h / 2 + (S.gpy || 0) };
  };
  // 取景兜底: 首帧取的景是那一刻的包围盒, 之后布局还在收敛 / 又来了 room 或频道框, 内容就长出了画布 ——
  // 最上面那个框的标题条 (连着 👁 chip) 被推到画布上边界之外, 既看不见也点不到。
  // 这里只做一次性修正: 发现框出了画布就按当前内容重新取一次景; 用户自己平移 / 缩放过就完全不动 (视野归用户)。
  // 不动「每帧按内容重算视野」—— 那会让整张图自己在滑 (见 gViewFit 上面的注释)。
  var gRescueView = function (g) {
    if (S.gpx || S.gpy || (S.gzoom || 1) !== 1) return false;
    var pn = gPanel(), v = gView(g);
    var X = function (p) { return (p.x - v.cx) * v.k + v.ox; }, Y = function (p) { return (p.y - v.cy) * v.k + v.oy; };
    var cut = false;
    (g.frames || []).forEach(function (f) {
      var b = gFrameBox(f, X, Y);
      if (b.x0 < -1 || b.y0 < -1 || b.x1 > v.w + 1 || b.y1 > v.h + 1) cut = true;
    });
    if (!cut) return false;
    S.gv0 = gViewFit(gFitK(g, pn), pn, g.frames, true);
    return true;
  };
  var drawPos = function (g) {
    var dom = S.gdom, svg = graphEl.querySelector('.rv-graph');
    if (!dom || !svg) return;
    if (!S.gdrag) gRescueView(g);   // 正在拖节点时不动视野
    var v = gView(g), box = '0 0 ' + v.w + ' ' + v.h;
    if (svg.getAttribute('width') !== String(v.w)) svg.setAttribute('width', v.w);
    if (svg.getAttribute('height') !== String(v.h)) svg.setAttribute('height', v.h);
    if (svg.getAttribute('viewBox') !== box) svg.setAttribute('viewBox', box);
    S.gvNow = v;
    var X = function (p) { return (p.x - v.cx) * v.k + v.ox; }, Y = function (p) { return (p.y - v.cy) * v.k + v.oy; };
    g.nodes.forEach(function (p) {
      var e = dom.nodes[p.id];
      if (e) e.setAttribute('transform', 'translate(' + X(p).toFixed(1) + ' ' + Y(p).toFixed(1) + ')');
    });
    (g.frames || []).forEach(function (f) {
      var e = dom.frames[f.id];
      if (!e || !e._rc) return;
      var b = gFrameBox(f, X, Y);
      e._rc.setAttribute('x', b.x0.toFixed(1)); e._rc.setAttribute('y', b.y0.toFixed(1));
      e._rc.setAttribute('width', (b.x1 - b.x0).toFixed(1)); e._rc.setAttribute('height', (b.y1 - b.y0).toFixed(1));
      e._tx.setAttribute('x', (b.x0 + 11).toFixed(1)); e._tx.setAttribute('y', (b.y0 + 18).toFixed(1));
      if (e._cr) {
        // 冠落在占位字的位置上: 量占位字的起点 (字体 / 缩放不同, 量比估准); 量不到 (还没排版) 就先藏起来。
        var at = e._tx.textContent.indexOf(FT_CROWN), pos = null;
        try { pos = at >= 0 ? e._tx.getStartPositionOfChar(at) : null; } catch (er) { pos = null; }
        if (pos) { e._cr.removeAttribute('display'); e._cr.setAttribute('transform', 'translate(' + (pos.x + 6.5).toFixed(1) + ' ' + (b.y0 + 19).toFixed(1) + ')'); }
        else e._cr.setAttribute('display', 'none');
      }
    });
    Object.keys(dom.edges).forEach(function (k) {
      var d = dom.edges[k], l = d.l;
      if (!l || !l.s || !l.t) return;
      var sx = X(l.s), sy = Y(l.s), ex = X(l.t), ey = Y(l.t);
      [d.ln, d.hit].forEach(function (ln) {
        if (!ln) return;
        ln.setAttribute('x1', sx.toFixed(1)); ln.setAttribute('y1', sy.toFixed(1));
        ln.setAttribute('x2', ex.toFixed(1)); ln.setAttribute('y2', ey.toFixed(1));
      });
    });
  };
  // 面板尺寸变了 (窗口缩放 / 旋转屏 / 左栏宽度变): 画布跟着撑满, 间距按新画布重定 (gFitScale, 节点大小不变),
  // 补一点热量让碰撞 / 边让点重新落定; 不重排、不重建。
  var fitToPanel = function (g) {
    var pn = gPanel(), key = pn.w + 'x' + pn.h;
    if (S.gpanel === key) return false;
    var had = !!S.gpanel;
    S.gpanel = key;
    S.gv0 = null;   // 画布尺寸变了: 取景重算一次 (唯一的「自己动」的合法时机之外, 视野不跟着内容跑)
    if (had && gFitScale(g)) gKick(0.2);
    return true;
  };
  var GRAPH_LEGEND = '<div class="rv-legend">' +
    '<span><i class="lg wz working"></i>工作中</span><span title="停在审批框 / 弹窗上等人点"><i class="lg wz blocked"></i>等审批</span>' +
    '<span><i class="lg wz idle"></i>空闲</span><span title="工作刚结束 (busy→idle): 3 分钟内从橙色渐变回空闲色"><i class="lg wz fresh"></i>刚结束</span><span title="pane 不在, 下一句话会重新拉起"><i class="lg wz asleep"></i>休眠</span>' +
    '<span title="叠加属性: 提示缓存已超 TTL, 下一句要重写缓存。空闲 / 休眠的节点都会变白 (休眠的服务端不报缓存, 按最近动静超过 5 分钟估); 工作中 / 等审批不受影响"><i class="lg wz cold"></i>缓存冷</span>' +
    '<span><span class="lgemo">👤</span>用户</span><span title="room 图标: 多人群聊 (绑定的群 / 多人 room, 有人参与)"><span class="lgemo">👥</span>群聊</span><span title="room 图标: 人与 agent 的单聊 (绑定的单聊)"><span class="lgemo">💬</span>单聊</span><span title="虚线框 = 一个频道: 框住它名下的 room (帖子 room / 存档频道 room); 标题 = 频道名 + 领主冠 + 领主 (频道没有自己的 room, 只绑一个领主身份)"><i class="lg frm"></i>频道</span><span title="room 图标: 帖子 (频道下某个 topic 帖的评论区, 一帖一个 room)"><span class="lgemo">' + POST_ICON + '</span>帖子</span><span title="旧频道 room: 改造前的频道 room, 现为只读存档 (淡色虚线胶囊), 画在频道框里"><span class="lgemo">#️⃣</span>存档</span><span title="room 图标: 只有 agent 的 room (dm / 临时多人)"><span class="lgemo">' + WZ.tierEmoji() + '</span>agent room</span><span title="领主冠: 绑定一块领地 (项目目录) 的那一位 —— 所在聊天此刻的领主分身; 一个节点只戴一顶, 领主优先 (即使它同时是队长)">' + gearIcon('lord', 'lglord') + '领主</span>' +
    '<span title="队长帽: 本 room 的 host (加入序最小的 agent; 没点名的人话先唤醒它) 或被派来领一件复杂活的 lead (daemon 在 lead 派活时记下, 不能自封); 两者兼有也只戴这一顶">' + gearIcon('captain', 'lgcap') + '队长 (room host / lead)</span>' +
    '<span title="host 边: room → 它的 host 那条线画成粗线 (host = 本 room 里加入序最小的 agent); 领主兼 host 时, 节点上只戴领主冠, room 胶囊上不画帽子"><svg class="lgedge" viewBox="0 0 22 8" width="22" height="8" aria-hidden="true"><line class="rv-edge host" x1="1" y1="4" x2="21" y2="4"/></svg>host 边</span>' +
    '<span title="聪明程度 = 档位 (tier): 三角形 mini · 四边形 light · 五边形 standard · 六边形 hard · 圆 ultra; 档位记在名册里 (出生时按 spawn 的档位, set_model 换模型后按档位表反查更新), 实际模型只作附注; 没有档位 = 五边形"><svg class="lgpoly" viewBox="-6 -6 12 12" width="12" height="12" aria-hidden="true">'+polyEl(3,5.2)+'</svg><svg class="lgpoly" viewBox="-6 -6 12 12" width="12" height="12" aria-hidden="true">'+polyEl(0,5.2)+'</svg>边数 = 聪明程度</span>' +
    '</div>';
  // 选中的 role 不在任何可见 room 里 (时间范围把它所有 room 都筛掉了, 或点进了一个只在隐藏 room 里的人 / 只剩一间过期两人 dm 的 wizard) 时,
  // 图里仍要有它 —— 视角总得在图上看得见 (👁 标记照常按 isRoleId 画): 作为没有任何边的孤立节点补进 people。
  // 只补名册里有的 (W.nodes) 或 human: / uid: 形态的 id; 认不出的 id 不凭空造节点。
  var povLoneNode = function (people) {
    if (!D.role || people.some(function (p) { return isRoleId(p.target); })) return null;
    var hit = (W.nodes || []).filter(function (n) { return isRoleId(n.target); })[0];
    if (hit) return hit;
    return /^(human|uid):/.test(D.role) ? nodeOf(D.role) : null;
  };
  // 展示模式 (只有图用), 两个正交的开关, 都记在 localStorage (切视图再回来 / 刷新都不丢):
  //  · 时间范围: 按 room 最后一条消息切 —— 1h / 2h / 6h / 1d / 7d / 全部; 正在看的 room 滑出窗口也不从眼前消失。默认 1d。
  //  · 相关: 只留与「当前选中」相关的 room (及随 room 带出的成员) —— 选中 room = 只有它; 选中 member = 该成员所在的 room; 没选中任何一个时不裁剪 (标题行提示)。
  var GWIN_KEY = 'corps.role.graphWinMin', GREL_KEY = 'corps.role.graphRel';
  var GWINS = [[60, '1h'], [120, '2h'], [360, '6h'], [1440, '1d'], [10080, '7d'], [0, '全部']];
  var GWIN = 1440, GREL = false;
  try {
    var gws = localStorage.getItem(GWIN_KEY); if (gws !== null && GWINS.some(function (w) { return String(w[0]) === gws; })) GWIN = +gws;
    GREL = localStorage.getItem(GREL_KEY) === '1';
  } catch (e) { /* 隐私模式 */ }
  var gInWin = function (ts) { return !GWIN || (!!ts && ts >= srvNow() - GWIN * 60000); };
  // 「相关」的种子 = 此刻选中的对象: room 页 → 这个 room; 成员页 → 这个成员 (D.role); 其余 (无选中) → null。
  var gRelSeed = function () {
    if (D.mode === 'room' && D.roomId) return { room: canonRoom(D.roomId), name: roomNameOf(roomById(D.roomId), D.roomId) };
    if (D.mode === 'wizard' && D.role) return { role: D.role, name: roleNodeName() };
    return null;
  };
  var gRelKeep = function (seed, r) { return !seed || (seed.room ? r.id === seed.room : roomHasRole(r, isRoleId)); };
  // 图的标题行 (计数 + 模式) 单独成件: 定时刷新只换它, svg 不动。
  var graphHead = function (label) {
    return '<div class="rv-gh"><span>' + esc(label) + '</span><span class="rv-gctl">' +
      '<button type="button" class="rv-grel' + (GREL ? ' on' : '') + '" data-grel="1" aria-pressed="' + GREL + '" title="只显示与当前选中的 member / room 相关的节点和边">相关</button>' +
      '<span class="rv-gwin" role="group" aria-label="图的时间范围">' + GWINS.map(function (w) {
        return '<button type="button" class="' + (w[0] === GWIN ? 'on' : '') + '" data-gwin="' + w[0] + '" aria-pressed="' + (w[0] === GWIN) + '">' + w[1] + '</button>';
      }).join('') + '</span></span></div>';
  };
  var bindGraphHead = function () {
    var again = function () { S.gfit = true; S.grelayout = true; renderGraph(); };
    graphEl.querySelectorAll('[data-gwin]').forEach(function (b) {
      b.onclick = function () {
        GWIN = +b.getAttribute('data-gwin');
        try { localStorage.setItem(GWIN_KEY, String(GWIN)); } catch (e) { /* 隐私模式 */ }
        again();
      };
    });
    graphEl.querySelectorAll('[data-grel]').forEach(function (b) {
      b.onclick = function () {
        GREL = !GREL;
        try { localStorage.setItem(GREL_KEY, GREL ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
        again();
      };
    });
  };
  // 点 room: 图占着正文窗口, 要看它的历史就得先让位 —— 关面板再打开 (点人同理, 见 syncGraphDom)。
  var graphOpenRoom = function (id) {
    if (D.roomId !== id && D.role && !roomHasRole(roomById(id), isRoleId)) adoptRole(pickRoleForRoom(id, { id: D.role, uid: D.uid }));
    setPane('msgs');
    return goRoom(id);
  };
  var renderGraph = function () {
    if (S.gdrag || !graphEl) return;    // 正在拖: 定时刷新别来动节点
    var seed = GREL ? gRelSeed() : null;
    // 相关的种子换了 (点了别的 room / 成员再回到图): 取景 + 布局重来一次, 不沿用上一批节点的位置。
    var rk = GREL ? (seed ? (seed.room || '') + '|' + (seed.room ? '' : seed.role) : '*') : '';
    if (S.grelKey !== rk) { if (S.grelKey !== undefined) { S.gfit = true; S.grelayout = true; } S.grelKey = rk; }
    var rooms = (W.rooms || []).filter(function (r) { return (gInWin(r.last && r.last.at) || (!!D.roomId && D.roomId === r.id)) && gRelKeep(seed, r); });
    var people = participants(rooms).sort(function (a, b) { return (b.lastTs || 0) - (a.lastTs || 0) || (a.name < b.name ? -1 : 1); });
    var lone = seed && seed.room ? null : povLoneNode(people);
    if (lone) people.push(lone);
    var directs = [];
    rooms = rooms.filter(function (r) {
      var pair = directPair(r, people);
      if (pair) directs.push({ room: r, pair: pair });
      return !pair;
    });
    var rec = reconcileGraph(graphModel(rooms, people, directs));
    var g = rec.g;
    S.g = g;
    var label = (rooms.length + directs.length) + ' 个 room · ' + people.length + ' 位参与者' +
      (!GREL ? '' : seed ? ' · 相关: ' + seed.name : ' · 未选中 member / room, 显示全部');
    var head = graphHead(label);
    var svg = graphEl.querySelector('.rv-graph');
    var first = !svg || !S.gdom;
    if (first) {
      graphEl.innerHTML = head +
        // 层序 (下 → 上): 框 < 边 < 命中线 < 节点 < 标题 (标题只是字, 不接指针, 在节点之上免得被线 / 节点盖住)。
        '<svg class="rv-graph"><g class="rv-gframes"></g><g class="rv-gedges"></g><g class="rv-ghits"></g><g class="rv-gnodes"></g><g class="rv-gftl"></g></svg>' + GRAPH_LEGEND;
      graphEl._gh = head;
      svg = graphEl.querySelector('.rv-graph');
      S.gdom = { nodes: {}, edges: {}, frames: {} };
      bindGraphHead();
      bindGraph(svg);
    } else if (graphEl._gh !== head) {
      // 只换标题行 (时间窗 / 计数变了), 图原样不动。
      graphEl._gh = head;
      var h = graphEl.querySelector('.rv-gh');
      if (h) { h.outerHTML = head; bindGraphHead(); }
    }
    syncGraphDom(svg, g);
    // 整图排一次只在还没排过时 (首次出图 / 双击重排); 从别的面板切回沿用常驻坐标, 拖过的位置不丢。
    var lay = first && !S.glaid || S.grelayout;
    if (lay) { gLayout(g); S.glaid = true; S.grelayout = false; S.gpanel = gPanel().w + 'x' + gPanel().h; }
    else fitToPanel(g);
    if (first || S.gfit) { S.gv0 = null; S.gfit = false; }
    drawPos(g);
    if (lay) gKick(0.02);
    else if (rec.changed) gKick(0.35);
    else if (first) gKick(0.05);
  };
  // 面板尺寸变了 (窗口缩放 / 旋转屏 / 左栏宽度变): 画布撑满, 间距按新画布重定; 面板隐藏时 clientWidth 为 0, 不算。
  if (window.ResizeObserver && graphEl) {
    var gRoTimer = 0;
    new ResizeObserver(function () {
      if (!graphEl.clientWidth) return;
      S.panelBox = { w: graphEl.clientWidth, h: graphEl.clientHeight };
      clearTimeout(gRoTimer);
      gRoTimer = setTimeout(function () { if (S.pane === 'graph' && S.gdom && S.g) renderGraph(); }, 80);
    }).observe(graphEl);
  }

  // ── 左栏: 对话列表 ─────────────────────────────────────────────────
  var isDirectRoom = function (r) { return !isPeopleRoom(r) && (r.members || []).length === 2; };
  var isPeopleRoom = function (r) {
    return !!r.bound || !isPrivateRoom(r) ||
      (r.members || []).some(function (m) { return m.who && m.who.kind === 'human'; });
  };
  // 筛选行右端是面板钮「统计」「我」(原时间筛选器的位置): goNav 打开 / 关闭面板, 面板开着时对应按钮亮着。
  // 占满正文区的面板 (统计 / 我) 与日程: 开着时消息面板的各种重画 / 取数都要让路。
  var isPanel = function (v) { return v === 'stats' || v === 'me' || v === 'graph'; };
  var inPane = function () { return isPanel(S.pane) || S.pane === 'plan'; };
  // 「创建军团」入口 (+ 图标钮): 住在左栏顶行、搜索左侧 (见 sbox); 登录后才显示 (renderWebSess 同步 hidden)。
  var newChatBtn = function () {
    return '<button type="button" class="c-new" data-web="new-chat" aria-label="创建军团" title="创建军团"' + (typeof WEB !== 'undefined' && WEB.state === 'authed' ? '' : ' hidden') + '>' +
      '<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg></button>';
  };
  var goNav = function (v) {
    if (!isPanel(v)) return;
    if (S.pane === v) { setPane('msgs'); return; }   // 再点一次 = 关面板
    pushNav();   // 窄屏从列表进面板 = 压一格 'list' (系统返回 / 顶栏 ‹ 回列表, 而不是把人带出页面); 已在 detail 里 (reading) 时 pushNav 自己什么都不做
    setReading(true); setPane(v);
  };
  // 颜色按「等没等」分两类 (等待都是人的黄, 靠图标分: 等人 = 人形 · 等同伴 = 沙漏; 侧栏把「谁在等谁」画成黄色树线 + 指向被等方头像的箭头, 见 renderList 的 rows): 等待 = 球在别人手里、要等对方交代 (human 反问 / 打在人名下; peer 反问了提问者或派出的子 duty 还开着) = 人的黄 (--st-wait); 其余没在等的 (闲着 / 休眠 / 启动中) 都只是进行中但没在跑 = 中性灰 --st-off, 靠形状分 不用蓝 (z: 蓝不像「歇着」); 在跑 = 绿; 审批卡 = 橙。
  // 一张卡此刻「卡在谁」(服务端 shared/duty-tree.ts blockerOf 的结果): [词, 色, 说明]。列表行的状态点 / 「卡住」过滤读它。
  var BK = {
    human: ['等人', 'var(--st-wait)', '球在人手里: 人话还没回, 或成员反问了人'],
    approval: ['卡审批', '#e8743b', '停在审批卡 / 提问卡上, 等人点'],
    starting: ['启动中', 'var(--st-off)', '刚创建 / 正在起 pane, 还没有过会话 —— 不是休眠'],
    cold: ['休眠', 'var(--st-off)', '持有人的 pane 不在 (下一句才会重新拉起), 没人在跑它'],
    idle: ['闲着', 'var(--st-off)', '持有人在线但没在跑, 名下这条账没有进展'],
    peer: ['等同伴', 'var(--st-wait)', '在等同伴: 反问了提问者, 或它派出的子活还开着'],
    running: ['在跑', '#2da44e', '持有人正在生成'],
    stale: ['陈年', '#8c959f', '静默超过 24 小时, 或持有人已不在名册 (只折叠显示, 账仍开着)'],
    done: ['已交代', 'var(--st-ok)', '处理人以 done 关账'],
    dropped: ['已取消', 'var(--st-off)', '以 canceled / passed 关账'],
  };
  // 与 duty-tree.ts BLOCKER_RANK 同序: 越靠前越该被看到。子树 / 一组卡的汇总 = 取最靠前的那个。
  var BK_ORDER = ['human', 'approval', 'cold', 'idle', 'peer', 'running', 'starting', 'stale', 'done', 'dropped'];
  var BK_STUCK = ['human', 'approval', 'cold', 'idle'];   // 球卡在人 / 审批卡 / 没人在跑: 「卡住」过滤与琥珀色的口径
  var bkWorst = function (a, b) { return !a ? b : !b ? a : BK_ORDER.indexOf(b) < BK_ORDER.indexOf(a) ? b : a; };
  var durText = function (ms) {
    var m = Math.floor(Math.max(0, ms) / 60000);
    if (m < 1) return '不到 1 分钟';
    if (m < 60) return m + ' 分钟';
    if (m < 1440) return Math.floor(m / 60) + ' 小时';
    return Math.floor(m / 1440) + ' 天' + (Math.floor((m % 1440) / 60) ? ' ' + Math.floor((m % 1440) / 60) + ' 小时' : '');
  };
  // 列表筛选 = 按状态 (全部 / 进行中 / 卡住 / 已完成): 只记在当前窗口内存里, 不进 localStorage (冷启动一律「全部」; 老版本写下的值启动时抹掉, 否则新开窗口会被别处留下的「进行中」档悄悄筛掉子项)。列表只有一种结构 —— 领主树 (见 renderList)。
  // 状态是树的状态: 一棵树 (一次对话) 里还有没交代的事项 = 进行中 (其中球卡在人 / 审批 / 没人在跑的另归「卡住」), 都交代了 = 已交代, 开着的全都陈年 (静默超 24 小时 / 持有人已不在名册) = 陈年 (置灰, 收在列表底)。
  var LF_KEY = 'corps.role.listFilter';
  var LFS = [['all', '全部', '所有对话 (不含陈年, 陈年收在列表底部)'], ['run', '进行中', '还有事项没交代的对话'], ['stuck', '卡住', '球卡在人 / 审批卡 / 没人在跑的对话: 等人 · 卡审批 · 休眠 · 闲着'], ['completed', '已完成', '手动标记为已完成的对话 (不再在其它筛选里显示)']];
  S.lf = 'all';
  try { localStorage.removeItem(LF_KEY); } catch (e) { /* 隐私模式 */ }
  // 已完成 / pin 置顶: 按查看者分桶的偏好 (room id → 基线/时刻), 本地 localStorage 缓存 + 服务端 /api/web/list-prefs 持久化。
  // done 的值是标记完成那一刻的最后消息基线 {at, seq}: 新消息不自动取消已完成, 只由人手动再点取消。
  // pin 的值是置顶时刻 {at}; 只改同桶内排序, 不改变筛选 / 陈年折叠的归属。
  var DONE_KEY = 'corps.role.listDone';             // 旧版全局已完成键 (迁移用, 迁完删)
  var DONE_MIGRATED_KEY = 'corps.role.listDone.v2';
  var PREFS_KEY = 'corps.role.listPrefs.v1';        // { "<viewerKey>": { done:{}, pin:{} } }
  var prefsStore = (function () { try { var o = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } })();
  var legacyDone = (function () { try { if (localStorage.getItem(DONE_MIGRATED_KEY) === '1') return {}; var o = JSON.parse(localStorage.getItem(DONE_KEY) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } })();
  var savePrefsLocal = function () { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefsStore)); } catch (e) { /* 隐私模式 */ } };
  var lastOfRoom = function (id) { var r = roomById(id); return r && r.last ? { at: r.last.at || 0, seq: r.last.seq || 0 } : { at: 0, seq: 0 }; };
  var prefsViewerKey = function () { var w = webWho(); return w ? 'human:' + w.id : ('role:' + (D.role || '')); };
  var curPrefs = function () {
    var k = prefsViewerKey();
    if (!k || k === 'role:') return { done: {}, pin: {} };
    var p = prefsStore[k];
    if (!p || typeof p !== 'object') p = prefsStore[k] = { done: {}, pin: {} };
    if (!p.done || typeof p.done !== 'object' || Array.isArray(p.done)) p.done = {};
    if (!p.pin || typeof p.pin !== 'object' || Array.isArray(p.pin)) p.pin = {};
    // 迁移旧版全局 doneMap: 归到第一个见到的查看者名下, 只迁一次; 本地已有同 room 标记时保留本地。
    if (Object.keys(legacyDone).length) {
      Object.keys(legacyDone).forEach(function (id) {
        if (p.done[id]) return;
        var b = legacyDone[id];
        p.done[id] = b && typeof b === 'object' ? { at: Number(b.at) || 0, seq: Number(b.seq) || 0 } : lastOfRoom(id);
      });
      legacyDone = {};
      try { localStorage.setItem(DONE_MIGRATED_KEY, '1'); localStorage.removeItem(DONE_KEY); } catch (e) { /* 隐私模式 */ }
      savePrefsLocal();
    }
    return p;
  };
  // 服务端 prefs 同步: GET 合并 (高水位: done 取 seq 大者, pin 取更早置顶) → 本地即整体推 merge;
  // POST 失败 (daemon 不可达 / svr 502 / 网络断) 进队列退避重推; 4xx 丢弃 (不让坏请求卡死队列)。
  var prefsLoadedFor = '', prefPushQ = [], prefPushBusy = false, prefPushTimer = 0, prefPushDelay = 1000;
  var schedulePrefsPush = function (item) {
    var k = prefsViewerKey();
    if (!k || k === 'role:') return;
    prefPushQ.push({ key: k, body: item });
    flushPrefsPush();
  };
  var flushPrefsPush = function () {
    if (prefPushBusy || !prefPushQ.length) return;
    var it = prefPushQ.shift(), w = webWho();
    if (!w && it.key.indexOf('role:') !== 0) { prefPushQ.unshift(it); return; }
    prefPushBusy = true;
    var body = Object.assign({}, it.body);
    if (!w) body.viewer = it.key;   // 未登录 role 视角: 服务端只允许写这个 role key 自己的 prefs
    webCall('POST', 'api/web/list-prefs', body).then(function (r) {
      prefPushBusy = false;
      var st = r && r.status || 0;
      if (r && r.body && r.body.ok) { prefPushDelay = 1000; if (prefPushQ.length) flushPrefsPush(); return; }
      if (st >= 400 && st < 500 && st !== 429) { if (prefPushQ.length) flushPrefsPush(); return; }   // 4xx 丢弃
      prefPushQ.unshift(it);
      clearTimeout(prefPushTimer);
      prefPushTimer = setTimeout(function () { prefPushDelay = Math.min(prefPushDelay * 2, 30000); flushPrefsPush(); }, prefPushDelay);
    });
  };
  var applyServerPrefs = function (remote) {
    if (!remote || typeof remote !== 'object') return;
    var p = curPrefs(), changed = false;
    if (remote.done && typeof remote.done === 'object') Object.keys(remote.done).forEach(function (id) {
      var d = remote.done[id]; if (!d || typeof d !== 'object') return;
      var rd = { at: Number(d.at) || 0, seq: Number(d.seq) || 0 }, cur = p.done[id];
      if (!cur || rd.seq > (Number(cur.seq) || 0) || (rd.seq === (Number(cur.seq) || 0) && rd.at > (Number(cur.at) || 0))) { p.done[id] = rd; changed = true; }
    });
    if (remote.pin && typeof remote.pin === 'object') Object.keys(remote.pin).forEach(function (id) {
      var x = remote.pin[id]; if (!x || typeof x !== 'object') return;
      var rp = { at: Number(x.at) || 0 }, cur = p.pin[id];
      if (!cur || rp.at < (Number(cur.at) || 0)) { p.pin[id] = rp; changed = true; }
    });
    if (changed) savePrefsLocal();
    if (Object.keys(p.done).length || Object.keys(p.pin).length) schedulePrefsPush({ op: 'merge', prefs: { done: p.done, pin: p.pin } });
    if (changed) renderList();
  };
  var loadServerPrefs = function () {
    var k = prefsViewerKey();
    if (!k || k === 'role:') return;
    if (prefsLoadedFor === k) return;
    prefsLoadedFor = k;
    var w = webWho();
    var path = 'api/web/list-prefs' + (w ? '' : '?viewer=' + encodeURIComponent(k));
    webCall('GET', path).then(function (r) {
      if (r && r.status === 0) { prefsLoadedFor = ''; return; }   // 网络不通: 下次再试
      if (r && r.body && r.body.ok && r.body.prefs) applyServerPrefs(r.body.prefs);
    });
  };
  // 已完成标记的键 = <成员, room>: 嵌套项 (子会话 chat item) 用 「<成员 target> » <room>」, 与是否顶层无关地各自独立标记 / 取消。
  // 顶层行沿用老键 = 裸 room id (老数据继续可读, 不迁移; room id 里没有空格, 与新键不会撞)。
  var DKEY_SEP = ' » ';
  var doneKeyOf = function (t, isTop) {
    if (isTop) return t.room || '';
    var m = (t.node && t.node.target) || (t.holder && t.holder.id) || '';
    return m && t.room ? m + DKEY_SEP + t.room : '';
  };
  var roomOfDoneKey = function (k) { var i = k.indexOf(DKEY_SEP); return i < 0 ? k : k.slice(i + DKEY_SEP.length); };
  var chatDone = function (key) { return !!key && !!curPrefs().done[key]; };
  // 「已完成」记的是 room 当下的 last (基线): 缓存态里那是旧值, 不拿它写。
  var cachedBlock = function () { if (!W.cached) return false; webToast('列表还在刷新, 稍等再试'); return true; };
  var toggleChatDone = function (id) {
    if (!id || cachedBlock()) return;
    var p = curPrefs();
    if (p.done[id]) { delete p.done[id]; schedulePrefsPush({ op: 'done', room: id, value: null }); }
    else { p.done[id] = lastOfRoom(roomOfDoneKey(id)); schedulePrefsPush({ op: 'done', room: id, value: p.done[id] }); }
    savePrefsLocal();
  };
  // 嵌套项的已完成: 带标记的下游从各自的树里摘出 (连同它的子树), 只在「已完成」里以平铺行出现。
  var isDoneKid = function (k) { return chatDone(doneKeyOf(k, false)); };
  var cutDoneKids = function (kids) { return kids.filter(function (k) { return !isDoneKid(k); }).map(function (k) { return Object.assign({}, k, { kids: cutDoneKids(k.kids) }); }); };
  var doneKidsOf = function (kids) { return kids.reduce(function (a, k) { return a.concat(isDoneKid(k) ? [k] : doneKidsOf(k.kids)); }, []); };
  // profile 浮层里的批量整理: 最后动静在 2 天前的顶层对话标记为已完成 —— 先确认 (带数量), 做完给「撤销」。
  // 候选规则 (纯函数, tests/bulk-done.test.ts 按这两行标记把它抠出来直接跑): 只要「没有任何未结 duty (st=done)」「没有已完成标记」「没置顶」「有消息且最后动静早于 cut」的顶层行;
  // st=run / stale 都还有账开着, 置顶是人明说要留在眼前的, 都不动。
  // <bulk-done-pure>
  var bulkDoneCandidates = function (tops, cut, prefs, atOf) {
    return tops.filter(function (t) {
      var at = atOf(t);
      return !!t.room && t.st === 'done' && !!at && at < cut && !prefs.done[t.room] && !prefs.pin[t.room];
    });
  };
  // </bulk-done-pure>
  var BULK_DONE_MS = 2 * 86400000;
  var bulkDoneModal = null;
  var closeBulkDoneModal = function () { if (bulkDoneModal) { bulkDoneModal.remove(); bulkDoneModal = null; } };
  var openBulkDoneConfirm = function (n, go) {
    closeBulkDoneModal();
    var m = document.createElement('div');
    m.className = 'web-modal';
    m.innerHTML = '<div class="wm-card" role="alertdialog" aria-modal="true" aria-labelledby="wm-bd">' +
      '<h3 id="wm-bd">标记 ' + n + ' 个对话为已完成？</h3>' +
      '<p class="wm-hint">这 ' + n + ' 个对话最后一条消息都在 2 天前、名下没有未结的 duty。已置顶的、仍有 duty 开着的对话不会动。标完可以在提示条上撤销。</p>' +
      '<div class="wm-btns"><button type="button" class="wm-cancel">取消</button><button type="button" class="wm-ok">标记 ' + n + ' 个</button></div></div>';
    document.body.appendChild(m);
    bulkDoneModal = m;
    m.querySelector('.wm-cancel').onclick = closeBulkDoneModal;
    m.querySelector('.wm-ok').onclick = function () { closeBulkDoneModal(); go(); };
    m.addEventListener('mousedown', function (e) { if (e.target === m) closeBulkDoneModal(); });
    m.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); closeBulkDoneModal(); } });
    m.querySelector('.wm-cancel').focus();   // 默认焦点落在「取消」: 误按 Enter 不会批量改
  };
  var markOldChatsDone = function () {
    if (cachedBlock()) return;
    var cut = srvNow() - BULK_DONE_MS;
    var tops = TG.data ? topsOf(tgRoots(), scopedRooms()) : [];
    var cands = bulkDoneCandidates(tops, cut, curPrefs(), lastAtOf);
    if (!cands.length) { webToast('没有可标记的对话 (2 天前、没有未结 duty、未置顶)'); return; }
    openBulkDoneConfirm(cands.length, function () {
      var p = curPrefs(), marks = {};
      cands.forEach(function (t) { if (!p.done[t.room]) { marks[t.room] = p.done[t.room] = lastOfRoom(t.room); } });
      var ids = Object.keys(marks);
      savePrefsLocal();
      schedulePrefsPush({ op: 'merge', prefs: { done: p.done, pin: p.pin } });
      convsEl._html = '';
      renderList();
      webToast('已标记 ' + ids.length + ' 个 2 天前的对话为已完成', { label: '撤销', go: function () {
        var q = curPrefs();
        ids.forEach(function (id) {
          var cur = q.done[id];
          if (!cur || cur.at !== marks[id].at || cur.seq !== marks[id].seq) return;   // 期间被人重新标过 / 取消过的不碰 (按值比: 服务端回灌会换对象)
          delete q.done[id];
          schedulePrefsPush({ op: 'done', room: id, value: null });
        });
        savePrefsLocal();
        convsEl._html = '';
        renderList();
        webToast('已撤销, ' + ids.length + ' 个对话恢复');
      } });
    });
  };
  var chatPinned = function (id) { return !!curPrefs().pin[id]; };
  var togglePin = function (id) {
    if (!id) return;
    var p = curPrefs();
    if (p.pin[id]) { delete p.pin[id]; schedulePrefsPush({ op: 'pin', room: id, value: null }); }
    else { p.pin[id] = { at: srvNow() }; schedulePrefsPush({ op: 'pin', room: id, value: p.pin[id] }); }
    savePrefsLocal();
  };
  // 渲染前补齐旧版只存 1 的标记 (补记当前基线); 已过的标记不再因新消息删除 (见上)。
  var pruneDone = function () {
    if (W.cached) return;
    var p = curPrefs(), changed = false;
    Object.keys(p.done).forEach(function (id) {
      var b = p.done[id];
      if (!b || typeof b !== 'object') { p.done[id] = lastOfRoom(roomOfDoneKey(id)); changed = true; }
    });
    if (changed) savePrefsLocal();
  };
  // 筛选行 = 轻量文字筛选 (无底色 / 无胶囊): 选中 = 强调色 + 下划线, 每项后跟该状态下的对话数 (灰, 0 不写)。
  // 右侧是「统计」按钮 (原时间筛选器的位置): 图标 + 短标签, aria-pressed, 再点一次关面板回消息区。
  var listFilter = function (cnt) {
    var toolBtn = function (id, title, label, svg) {
      var open = S.pane === id;
      return '<button type="button" class="nav-tool' + (open ? ' on' : '') + '" aria-pressed="' + open + '" data-nav="' + id + '" title="' + esc(title) + '" aria-label="' + label + '">' + svg + '</button>';
    };
    var statBtn = toolBtn('graph', '关系图: room 与成员的二部图 (点 room / 成员进它的历史)', '关系图',
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.6 5 7 11.3M11.4 5 9 11.3M5.6 4h4.8"/><circle cx="3.6" cy="4" r="1.7" fill="currentColor" stroke="none"/><circle cx="12.4" cy="4" r="1.7" fill="currentColor" stroke="none"/><circle cx="8" cy="12.4" r="1.7" fill="currentColor" stroke="none"/></svg>') +
      toolBtn('stats', '统计: 按模型的用量 (tokens/分钟)、调用耗时与 tok/s、并行数', '统计',
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2.5 13.5h11M4.5 11V8M8 11V4M11.5 11V6.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/></svg>') +
      toolBtn('me', '我: 我的分身学到的规则、待我点头的候选、以及它对我答复的预测与对账 (只有本人看得到)', '我',
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="5.5" r="2.6" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M2.8 13.5c.6-2.6 2.6-4 5.2-4s4.6 1.4 5.2 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/></svg>');
    return '<div class="lf"><span class="lf-seg" role="group" aria-label="按状态筛选">' + LFS.map(function (x) {
      return '<button type="button" class="' + (x[0] === S.lf ? 'on' : '') + (cnt[x[0]] ? '' : ' zero') + '" data-lf="' + x[0] + '" aria-pressed="' + (x[0] === S.lf) + '" title="' + esc(x[2]) + '">' + x[1] + (cnt[x[0]] ? '<i class="lf-n">' + cnt[x[0]] + '</i>' : '') + '</button>';
    }).join('') + '</span>' + statBtn + '</div>';
  };
  var bindHead = function () {
    convsEl.querySelectorAll('[data-nav]').forEach(function (b) { b.onclick = function () { goNav(b.getAttribute('data-nav')); }; });
    convsEl.querySelectorAll('[data-lf]').forEach(function (b) {
      b.onclick = function () {
        S.lf = b.getAttribute('data-lf');
        convsEl._html = '';
        renderSide();
      };
    });
    convsEl.querySelectorAll('[data-stale]').forEach(function (b) { b.onclick = function () { S.staleOpen = !S.staleOpen; convsEl._html = ''; renderList(); }; });
    convsEl.querySelectorAll('[data-tgmore]').forEach(function (b) { b.onclick = function () {
      if (tgMoreBusy() || TG.busy) return;
      loadMoreTree();
      convsEl._html = '';
      renderList();   // 立刻显示「加载中」, 不等 1-2s 的回包
    }; });
  };
  // 头像照 main 的群头像: 前 4 位成员的头像拼成一块 (单人 room 就是那一位)。
  // 例外: 频道 / 帖子是传输形态, 列表里也要一眼认出 —— 头像换成它们自己的图标 (成员拼块认不出「这是频道还是群」)。
  var memberLabel = function (m) { return m.who && m.who.kind === 'human' ? '👤' : (nodeOf(nodeIdOf(m.who)).label || WZ.tierEmoji()); };
  // 帖子 / 频道: 标题前两字 + 由 room id 稳定哈希出的 8 色底 (取代千篇一律的文档图标); 其余 room 仍是前 4 位成员头像拼成的一块。
  var roomLetter = function (r) {
    var t = Array.from(roomTitle(r) || '#');
    var cs = t.filter(function (c) { return /[\p{L}\p{N}]/u.test(c); });
    return (cs.length ? cs.slice(0, 2).join('') : t[0] || '#').toUpperCase();   // 前两个字: 只一个字时同字同色的帖子分不开
  };
  // 底色: id 哈希给起点; 同样两个字、同一色的帖子 (「bind host…」「bind workspace…」) 按 id 序顺延到下一个空色, 保证两两可区分。
  // 对全部 room 算一遍 (不是只对当前列表), 换筛选 / 时间窗不会让颜色跳。
  var tileHues = function () {
    if (S.tileFor === W.rooms) return S.tileHue;
    var used = {}, out = {};
    (W.rooms || []).filter(function (r) { return isContainer(r) || isThread(r); }).sort(function (a, b) { return a.id < b.id ? -1 : 1; }).forEach(function (r) {
      var key = roomLetter(r), taken = used[key] || (used[key] = {}), h = hueOf(r.id), i = 0;
      while (taken[h] && i++ < 8) h = (h + 1) % 8;
      taken[h] = true; out[r.id] = h;
    });
    S.tileFor = W.rooms; S.tileHue = out;
    return out;
  };
  var roomAvatar = function (r) {
    if (isContainer(r) || isThread(r)) { var th = tileHues()[r.id]; return '<span class="av tile t' + (th === undefined ? hueOf(r.id) : th) + '" aria-hidden="true">' + esc(roomLetter(r)) + '</span>'; }
    var ms = (r.members || []).slice(0, 4);
    if (!ms.length) return '<span class="av">' + esc(roomIcon(r)) + '</span>';
    return '<span class="av mosaic n' + ms.length + '" aria-hidden="true">' + ms.map(function (m) { return '<i>' + esc(memberLabel(m)) + '</i>'; }).join('') + '</span>';
  };
  // 未读数角标: 头像右上角 (样式 .ub, 定位相对 .ci)。
  var unreadBadge = function (un) {
    return un ? '<b class="ub" title="' + esc('未读 ' + un + ' 条') + '">' + (un > 99 ? '99+' : un) + '</b>' : '';
  };
  // ── 对话列表 = 领主树 ──
  // 顶层 = 一次对话, 属于一位领主: 标题是领主给这次对话起的名字 (room 名), 头像 = 领地 (领主的工作目录) 名前两字, 底色是领主名的稳定哈希 (每位领主一色, 互相拉开);
  // 它之下 = 领主派出去、与其他成员打的交道: 一位成员一行, 头像是那位成员, 标题是领主第一次派给 ta 的那句话 (后续往返留在 ta 的记录里)。
  // 点顶层 = 这次对话的 room; 点成员行 = 这位成员的全部对话记录 (消息之间的工具调用也在里面, 默认折叠、点开看)。
  // 有下游的行把折叠图标放在时间左边。折叠态记 localStorage (只存人点过的; 没点过一律默认开, 不随会话结束自动收起, 由人手动折叠)。
  // 数据 = /api/duties?tree=1 (服务端已按 for 血缘把 duty 串成森林; 看板视图已删, 这是它唯一的前端读者); 老 daemon 没有 tree 时顶层退回「有人参与的 room」平铺。
  // 刷新间隔: 平时 15s; 树里有在跑的账 (行上挂着「正在: …」) 时 6s。
  // 成本控制: 服务端只补前 30 张卡的过程摘要 (enrich=30), 其余点开 / 展开时按 keys 小批补; 本地缓存树快照 (按时间范围/票据分桶, stale-while-revalidate)
  // 与卡片详情缓存 (dg 长期有效, live 只在近 2 分钟内可用), 首屏先生效缓存再后台刷新。
  var TG_KEY = 'corps.role.listTreeFold', TG_MS = 15000, TG_LIVE_MS = 6000;
  // 树快照 / 卡片详情在 IndexedDB (CACHES.tree / CACHES.detail, 开页由 cacheBoot 读回内存); 旧版存在 localStorage 的这两个键开页时迁一次就删。
  var TG_CACHE_KEY = 'corps.role.listTreeCache.v1';
  var TG_DETAIL_KEY = 'corps.role.listTreeDetail.v1', TG_DETAIL_MAX = 600, TG_LIVE_FRESH_MS = 120000;
  var TG_ENRICH_N = 30, TG_TREE_STEP = 60, TG_PAGE_MAX = 200;   // 分页拉取: 已加载的根数可远超 200, 但服务端单页封顶 200 (TREE_LIMIT_MAX), 刷新要按页回放 (tgFetchTree)
  var TG = { data: null, total: 0, live: false, at: 0, tryAt: 0, win: null, since: undefined, busy: false, moreBusy: false, moreAt: 0, moreTok: 0, seq: 0, fold: {},
    bucket: '', treeLimit: TG_TREE_STEP, lazy: false, detailBusy: {}, rows: {}, cards: {}, extra: { roots: [], at: 0, sig: '', busy: false },
    cache: { v: 1, buckets: {} }, detail: { v: 1, map: {} } };
  // 「加载更多」在途: 超过 TG_MORE_TIMEOUT_MS 仍没回包 (fetch 挂死) 就不再算 —— 按钮恢复可点、刷新放行; 迟到的回包按 TG.seq / 归属令牌 (moreAt) 丢弃。
  var TG_MORE_TIMEOUT_MS = 30000;
  var tgMoreBusy = function () { return TG.moreBusy && Date.now() - TG.moreAt < TG_MORE_TIMEOUT_MS; };
  // 写盘合并成一拍 (树 15s / 详情随点随补, 都不必每次都写): 只写当前桶, 且只在登录人已确认、就是这个桶的主人时写; 否则只留内存。
  var tgSaveT = 0, tgDetailT = 0;
  var tgSaveCache = function () {
    clearTimeout(tgSaveT);
    tgSaveT = setTimeout(function () {
      tgSaveT = 0;
      var b = TG.bucket, who = tgWhoOf(b), snap = TG.cache.buckets[b];
      if (snap && who === confirmedWho() && cacheOn('tree')) IDB.set(cacheKey('tree', who), snap);
    }, 300);
  };
  var tgSaveDetail = function () {
    var ks = Object.keys(TG.detail.map).sort(function (a, b) { return (TG.detail.map[b].at || 0) - (TG.detail.map[a].at || 0); });
    if (ks.length > TG_DETAIL_MAX) { var keep = {}; ks.slice(0, TG_DETAIL_MAX).forEach(function (k) { keep[k] = TG.detail.map[k]; }); TG.detail.map = keep; }
    clearTimeout(tgDetailT);
    tgDetailT = setTimeout(function () {
      var who = confirmedWho();
      if (who !== null && cacheOn('detail')) IDB.set(cacheKey('detail', who), TG.detail);
    }, 500);
  };
  var tgValidTree = function (t) { return !!(t && Array.isArray(t.roots) && typeof t.total === 'number'); };
  var tgWalkCards = function (tree, fn) {
    var walk = function (n) { if (!n || !n.card) return; fn(n.card); (n.children || []).forEach(walk); };
    ((tree && tree.roots) || []).forEach(walk);
  };
  var tgRecordTreeDetails = function (tree) {
    var hit = 0, now = Date.now();
    tgWalkCards(tree, function (c) {
      if (!c.key || (c.dg === undefined && c.live === undefined)) return;
      var d = TG.detail.map[c.key] || {};
      if (c.dg !== undefined) d.dg = c.dg;
      // 服务端补过这张卡 (有 dg) 却没给 live = 这一轮已收口: 清掉缓存里的旧「正在」, 否则 d.at 随 dg 每拍刷新, 旧 live 永远「新鲜」被 tgApplyDetail 贴回去。
      if (c.live !== undefined) d.live = c.live; else delete d.live;
      d.at = now; d.tried = 1; TG.detail.map[c.key] = d; hit++;
    });
    if (hit) tgSaveDetail();
  };
  var tgApplyDetail = function (tree) {
    var now = Date.now();
    tgWalkCards(tree, function (c) {
      if (!c.key) return;
      var d = TG.detail.map[c.key];
      if (!d) return;
      if (d.dg && c.dg === undefined) c.dg = d.dg;
      if (d.live && c.live === undefined && c.blocker === 'running' && now - (d.at || 0) < TG_LIVE_FRESH_MS) c.live = d.live;   // 只给持有人此刻在跑的卡
    });
  };
  // 桶 = (范围 × 登录人): 登录人确认前用上次那位 (lastWho; 从没确认过 = '?', 不落盘), 换人 / 登出后桶跟着换, 旧人的树不拿来充数。
  var tgBucketOf = function (since) {
    var who = confirmedWho();
    if (who === null) who = lastWho === null ? '?' : lastWho;
    return (since === '' || since === 0 || since === '0' ? 'all' : 'win') + '|' + who;
  };
  var tgWhoOf = function (bucket) { return String(bucket || '').split('|').slice(1).join('|'); };
  var tgHasLive = function (roots) { var walk = function (n) { return !!n.card.live || n.children.some(walk); }; return (roots || []).some(walk); };
  // 折叠表在窗口之间共享 (同源 localStorage), 不能只在加载时读一次、点击时整表覆盖 (后写的窗口会抹掉别的窗口的折叠): 读 = 现取现解析, 写 = 先重读再只改被点的那一个键, 其它窗口的写经 storage 事件进来。
  var tgReadFold = function () {
    try { var o = JSON.parse(localStorage.getItem(TG_KEY) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; }   // 隐私模式 / 坏值
  };
  TG.fold = tgReadFold();
  var tgOpen = function (t) { return t.key in TG.fold ? !!TG.fold[t.key] : true; };
  var tgSave = function (live, key) {
    var cur = tgReadFold();
    if (key !== undefined) cur[key] = TG.fold[key];
    if (Object.keys(cur).length > 300) cur = Object.keys(cur).reduce(function (o, k) { if (live[k]) o[k] = cur[k]; return o; }, {});
    TG.fold = cur;
    try { localStorage.setItem(TG_KEY, JSON.stringify(cur)); } catch (e) { /* 隐私模式 */ }
  };
  window.addEventListener('storage', function (ev) {
    if (ev.key !== TG_KEY && ev.key !== null) return;   // key === null = 别的窗口 clear() 了
    TG.fold = tgReadFold();
    if (typeof renderList === 'function') { convsEl._html = ''; renderList(); }
  });
  // 不再有时间窗: 树请求不带 since (全量树), 列表也不按窗口筛 room。
  var tgSince = function () { return ''; };
  // 切桶 (时间范围 / 票据 / 置顶是否在窗外) 时: 有该桶快照就立刻摆上来 (乐观首屏), 没有就清掉旧桶数据, 不拿别的范围充数。
  var tgHydrate = function (bucket, since) {
    if (TG.bucket === bucket) return;
    // 登录人确认前 (桶里没有人) 取到 / 迁来的那份就是这位登录人的: 改记到他名下, 不因换桶清掉重取。
    var carry = tgWhoOf(TG.bucket) === '?' && TG.cache.buckets[TG.bucket] && !TG.cache.buckets[bucket] ? TG.cache.buckets[TG.bucket] : null;
    if (tgWhoOf(TG.bucket) === '?') delete TG.cache.buckets[TG.bucket];
    if (carry) TG.cache.buckets[bucket] = carry;
    TG.bucket = bucket; TG.since = since;
    if (carry) tgSaveCache();
    TG.lazy = false; TG.detailBusy = {}; TG.busy = false; TG.moreBusy = false; TG.tryAt = 0; TG.at = 0;
    var snap = TG.cache.buckets[bucket];
    if (snap && tgValidTree(snap.tree)) {
      TG.data = snap.tree; TG.total = snap.tree.total || 0; TG.live = tgHasLive(snap.tree.roots);
      TG.treeLimit = Math.max(TG_TREE_STEP, snap.treeLimit || TG_TREE_STEP);   // 已加载的根数 (可超过 200)
      TG.lazy = snap.lazy !== false;   // 缓存快照也要记住「服务端支持按需详情」: 否则 reload 后 15s 内点 31+ 行不会补
      TG.at = snap.at || 0;
      TG.extra = { roots: Array.isArray(snap.extra) ? snap.extra : [], at: 0, sig: '', busy: false };
      tgApplyDetail(TG.data); tgApplyDetail({ roots: TG.extra.roots });
    } else { TG.data = null; TG.total = 0; TG.live = false; TG.treeLimit = TG_TREE_STEP; TG.lazy = false; TG.extra = { roots: [], at: 0, sig: '', busy: false }; }
  };
  // 取前 n 棵根: 每页 ≤ TG_PAGE_MAX (服务端封顶), 逐页按 treeOffset 取、按 card.key 去重拼起来; 首页带 enrich, 后页 enrich=0 (详情点开时再按 keys 补)。
  // 任何一页失败 = 整次刷新作废 (返回 null, 调用方保留手上的旧数据, 不拿半截树顶掉); 老 daemon 不认 treeOffset 会重复回首页 —— 拼不出新根就收手。
  var tgFetchTree = function (since, n) {
    var ask = function (off) {
      return api('api/duties', { since: since, tree: '1', limit: 1, enrich: off ? 0 : TG_ENRICH_N, treeLimit: Math.min(TG_PAGE_MAX, n - off), treeOffset: off });
    };
    var ok = function (r) { return !!(r && r.ok && r.tree); };
    var more = function (head, off) {
      if (off >= n || off >= (head.tree.total || 0)) return Promise.resolve(head);
      return ask(off).then(function (r) {
        if (!ok(r)) return null;
        var have = {};
        head.tree.roots.forEach(function (x) { if (x && x.card) have[x.card.key] = 1; });
        var page = r.tree.roots || [];
        var fresh = page.filter(function (x) { return !(x && x.card && have[x.card.key]); });
        if (!fresh.length) return head;
        return more(Object.assign({}, head, { tree: Object.assign({}, head.tree, { roots: head.tree.roots.concat(fresh) }) }), off + page.length);
      });
    };
    return ask(0).then(function (r) { return ok(r) ? more(r, (r.tree.roots || []).length) : r; });
  };
  var loadSideTree = function () {
    var since = tgSince();
    var bucket = tgBucketOf(since);
    tgHydrate(bucket, since);
    var last = Math.max(TG.at || 0, TG.tryAt || 0);
    if (TG.busy || Date.now() - last < (TG.live ? TG_LIVE_MS : TG_MS)) return;
    // 「加载更多」在途时不发刷新: 它按旧长度重取, 落地会把刚追加的页顶掉 (缩回); 在途超过 30s 视为挂死, 放行 (落地时按序号丢弃)。
    if (tgMoreBusy()) return;
    TG.busy = true; TG.tryAt = Date.now();
    var limit = TG.treeLimit;
    var seq = ++TG.seq;   // 刷新 / 加载更多共用一把请求序号: 发起时取号, 落地前比对, 过期的丢弃 —— 两个方向的互相覆盖都堵住
    // 刷新按「已加载的根数」逐页回放 (offset 0 / 200 / …) 拼回同样长, 不让已翻开的页在轮询后缩回一页; 更早的根由 loadMoreTree 按 offset 追加。
    tgFetchTree(since, limit).then(function (r) {
      TG.busy = false;
      if (TG.bucket !== bucket) return;   // 回包时已切范围: 丢弃旧范围结果
      if (seq !== TG.seq) return;   // 期间有更新的请求发起 (加载更多 / 更新一轮刷新): 这份是旧长度的树, 不能覆盖它
      if (!r || !r.ok || !r.tree) return;
      TG.data = r.tree; TG.total = TG.data.total || 0;
      TG.lazy = typeof r.enriched === 'number';   // 老 daemon 不认 enrich / keys, 回的是全量补好的树, 不走按需补
      TG.live = tgHasLive(TG.data.roots);
      TG.at = Date.now();
      tgRecordTreeDetails(TG.data);
      tgApplyDetail(TG.data);
      TG.cache.buckets[bucket] = { at: TG.at, treeLimit: limit, lazy: TG.lazy, tree: TG.data, extra: TG.extra.roots };
      tgSaveCache();
      renderList();
    }).catch(function () { TG.busy = false; });
  };
  // 列表的顶层来自全部可见 room (W.rooms), 树却按根分页 (首屏 60 棵): 一间热群几百条根账就能把别的对话的根挤到已加载页之外,
  // 那些对话照样作为顶层露出来, 但走 topsOf 的平铺兜底 (kids: []) —— 「刷新后子项没了」就是这样来的 (刷新只回放已加载的页)。
  // 所以列表上露出来、却没有任何已加载根落在它名下的对话, 按 room 另取它们的树 (treeRooms=), 与分页的树合并着画 (TG.extra, 不计入分页偏移)。
  // 已加载页里有根落在它名下 = 算已覆盖; 但后面还有页时, 页尾那间对话多半被页界切开 (同一对话的根排序时刻相同、挨在一起), 不算覆盖。
  var tgCovered = function () {
    var o = {}, rs = (TG.data && TG.data.roots) || [], tail = TG.total > rs.length && rs.length ? rs[rs.length - 1].card : null;
    rs.forEach(function (r) { if (r && r.card) { o[r.card.room] = 1; if (r.card.topRoom) o[r.card.topRoom] = 1; } });
    if (tail) { delete o[tail.room]; if (tail.topRoom) delete o[tail.topRoom]; }
    return o;
  };
  var tgRoots = function () {
    var main = (TG.data && TG.data.roots) || [], have = {};
    main.forEach(function (r) { if (r && r.card) have[r.card.key] = 1; });
    return main.concat(TG.extra.roots.filter(function (r) { return r && r.card && !have[r.card.key]; }));
  };
  var tgEnsureRooms = function (ids) {
    // 登录态还没回来时已完成标记 (按人分桶) 还读不到, 这时的「露出来的顶层」是全部 room —— 等它回来再问, 免得开局白拉一大包。
    if (!TG.data || TG.extra.busy || typeof WEB === 'undefined' || !WEB || WEB.state === 'unknown') return;
    var cov = tgCovered(), seen = {};
    var want = ids.filter(function (id) { if (!id || cov[id] || seen[id]) return false; seen[id] = 1; return true; }).slice(0, 80).sort();
    var sig = want.join(',');
    if (!want.length) { if (TG.extra.roots.length) { TG.extra = { roots: [], at: 0, sig: '', busy: false }; } return; }
    if (sig === TG.extra.sig && Date.now() - TG.extra.at < (TG.live ? TG_LIVE_MS : TG_MS)) return;
    var bucket = TG.bucket;
    TG.extra.busy = true;
    api('api/duties', { since: tgSince(), tree: '1', limit: 1, enrich: 0, treeRooms: sig }).then(function (r) {
      TG.extra.busy = false;
      if (TG.bucket !== bucket) return;
      if (!r || !r.ok || !r.tree || !Array.isArray(r.tree.roots)) { TG.extra.at = Date.now(); TG.extra.sig = sig; return; }   // 老 daemon / 失败: 本轮不再问, 下一拍再说
      TG.extra = { roots: r.tree.roots, at: Date.now(), sig: sig, busy: false };
      TG.live = TG.live || tgHasLive(TG.extra.roots);
      tgRecordTreeDetails(r.tree);
      tgApplyDetail(r.tree);
      var snap = TG.cache.buckets[bucket];
      if (snap) { snap.extra = TG.extra.roots; tgSaveCache(); }
      convsEl._html = '';
      renderList();
    }).catch(function () { TG.extra.busy = false; TG.extra.at = Date.now(); TG.extra.sig = sig; });
  };
  // 加载更多: 按 offset 拉下一页 (每次 TG_TREE_STEP 棵), 追加到已加载的 roots 后面; 老 daemon 不认 treeOffset 会回第一页, 检测到重复就整页替换兜底。
  var loadMoreTree = function () {
    if (tgMoreBusy() || TG.busy || !TG.data || !TG.data.roots) return;
    if (TG.data.roots.length >= TG.total) return;
    var bucket = TG.bucket, base = TG.data, off = base.roots.length;
    var tok = ++TG.moreTok;   // 本次加载更多的归属令牌: 只有持令牌者能释放 moreBusy (迟到的旧请求不会误放新的)
    TG.moreBusy = true; TG.moreAt = TG.tryAt = Date.now();
    var seq = ++TG.seq;   // 同 loadSideTree: 落地前比对, 过期 (期间有别的刷新落地过) 就丢弃, 免得用旧 base 把新结果顶掉
    var release = function () { if (TG.moreTok === tok && TG.moreBusy) { TG.moreBusy = false; renderList(); } };
    setTimeout(function () { if (TG.bucket === bucket) release(); }, TG_MORE_TIMEOUT_MS + 50);   // fetch 挂死: 到点把「加载中」放开 (renderList 才会重画按钮)
    api('api/duties', { since: tgSince(), tree: '1', limit: 1, enrich: TG_ENRICH_N, treeLimit: TG_TREE_STEP, treeOffset: off }).then(function (r) {
      if (TG.bucket !== bucket) return;
      if (seq !== TG.seq || TG.moreTok !== tok) { release(); return; }
      if (!r || !r.ok || !r.tree) { release(); return; }
      var got = r.tree.roots || [];
      var have = {};
      base.roots.forEach(function (n) { if (n && n.card) have[n.card.key] = 1; });
      var fresh = got.filter(function (n) { return !(n && n.card && have[n.card.key]); });
      if (got.length && !fresh.length) {
        // 老 daemon 忽略 treeOffset: 回的是第一页 → 当作旧版「整树替换」兜底
        TG.data = r.tree; TG.total = r.tree.total || 0;
        TG.treeLimit = Math.max(TG.treeLimit, TG.data.roots.length);
      } else {
        TG.data = Object.assign({}, base, { roots: base.roots.concat(fresh), total: r.tree.total || base.total });
        TG.total = TG.data.total;
        TG.treeLimit = TG.data.roots.length;
      }
      TG.live = TG.live || tgHasLive(fresh);
      TG.at = Date.now();
      TG.moreBusy = false;
      tgRecordTreeDetails(TG.data);
      tgApplyDetail(TG.data);
      TG.cache.buckets[bucket] = { at: TG.at, treeLimit: TG.treeLimit, lazy: TG.lazy, tree: TG.data, extra: TG.extra.roots };
      tgSaveCache();
      renderList();
    }).catch(function () { release(); });
  };
  // 一张卡是否还缺过程摘要 (服务端只补了前 30 张): 已取过且空的卡不再反复要; 开着的卡 60s 后允许重取 (live 会变)。
  var tgMissingDetail = function (c) {
    if (!TG.lazy || !c || !c.key) return false;
    if (c.dg !== undefined || c.live !== undefined) return false;
    var d = TG.detail.map[c.key];
    if (d && d.tried) {
      var closed = c.closedAt !== undefined || c.blocker === 'done' || c.blocker === 'dropped';
      if (closed || Date.now() - (d.at || 0) < 60000) return false;
    }
    return true;
  };
  // 点行 / 展开时按需拉这几张卡的详情 (小批一次请求)。新 daemon 回 details 精简地图; 老 daemon 忽略 keys 回整棵树, 从树里取。
  var tgEnsureDetail = function (keys) {
    if (!TG.lazy) return;
    var want = [], seen = {};
    (keys || []).forEach(function (k) {
      if (!k || seen[k] || TG.detailBusy[k]) return;
      var c = TG.cards && TG.cards[k];
      if (c) { if (!tgMissingDetail(c)) return; }
      else { var d0 = TG.detail.map[k]; if (d0 && d0.tried) return; }
      seen[k] = 1; want.push(k);
    });
    if (!want.length) return;
    want = want.slice(0, 80);
    want.forEach(function (k) { TG.detailBusy[k] = 1; });
    var bucket = TG.bucket;
    // 新 daemon 按 keys 在整片森林里找 (不看 treeLimit, 目标卡在第 200 棵之后也行); treeLimit 只给老 daemon (它回整棵树, 要够大才含目标)。
    api('api/duties', { since: tgSince(), tree: '1', limit: 1, keys: want.join(','), enrich: TG_ENRICH_N, treeLimit: Math.max(TG_TREE_STEP, TG.treeLimit) }).then(function (r) {
      want.forEach(function (k) { delete TG.detailBusy[k]; });
      if (TG.bucket !== bucket) return;
      var got = {};
      if (r && r.ok && r.details && typeof r.details === 'object') {
        want.forEach(function (k) { var d = r.details[k]; got[k] = d && (d.dg !== undefined || d.live !== undefined) ? d : { tried: 1 }; });
      } else if (r && r.ok && r.tree) {
        tgWalkCards(r.tree, function (c) {
          if (c.key && seen[c.key]) got[c.key] = { dg: c.dg, live: c.live };
        });
        want.forEach(function (k) { if (!got[k]) got[k] = { tried: 1 }; });
        if (typeof r.enriched !== 'number') TG.lazy = false;
      } else return;
      var now = Date.now();
      want.forEach(function (k) {
        var d = TG.detail.map[k] || {}, g = got[k] || { tried: 1 };
        if (g.dg !== undefined) d.dg = g.dg;
        if (g.live !== undefined) d.live = g.live; else delete d.live;
        d.at = now; d.tried = 1; TG.detail.map[k] = d;
      });
      tgSaveDetail();
      if (TG.data) { tgApplyDetail(TG.data); renderList(); }
    }).catch(function () { want.forEach(function (k) { delete TG.detailBusy[k]; }); });
  };
  var tgRowKeys = function (t, withKids) {
    var out = (t.ck || []).slice();
    if (withKids) (t.kids || []).forEach(function (k) { out = out.concat(tgRowKeys(k, true)); });
    return out;
  };
  var tgEnsureRow = function (key, withKids) {
    var t = TG.rows && TG.rows[key];
    if (t) tgEnsureDetail(tgRowKeys(t, withKids));
  };
  // 一张 duty 卡收口了没有 (done / canceled 都算交代完): 看 closedAt, 不看逾期 / 冷热等「还开着」的细分。
  var cardDone = function (c) { return !!c.closedAt || c.blocker === 'done' || c.blocker === 'dropped'; };
  var nodeByUid = function (uid) { var ns = W.nodes || []; for (var i = 0; i < ns.length; i++) if (ns[i].uid === uid) return ns[i]; return null; };
  var holderNode = function (who) { return who && who.kind === 'wizard' ? nodeByUid(who.id) : null; };
  // 领地名 = 领主工作目录的最后一段 (没有 cwd 才退回领主名); 头像里展示它的全部内容, 换行与字号由下面的 terrLayout 算。
  var terrName = function (lord) { var seg = String(lord && lord.cwd || '').split('/').filter(Boolean); return seg.length ? seg[seg.length - 1] : safeName(lord && lord.name || '') || '?'; };
  // 领地名排进 36×36 头像 (内容框 30px, 四周各留 3px 不贴圆角边): 换行只发生在「词边界」—— 连字符之后 / 空格处, 汉字逐字可断; 绝不在英文词中间断。
  // 字号 = 能放下的最大值 (13 → 6px, 半像素一档): 最长不可断片段要一行放得下, 行数 × 行高也要放得下; 汉字名按行数均分 (5 字 3+2, 不留单字孤行)。
  // 返回 {fs, lines}; 宽度是按字形估的 em 数 (略偏宽, 宁小勿溢), 真实排版由 dom 测试量。
  var FULLW = /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;
  var isFull = function (c) { return FULLW.test(c) || c.codePointAt(0) > 0xffff; };
  var glyphEm = function (c) {
    return isFull(c) ? 1 : /[iljtf.,;:'|!1I]/.test(c) ? .38 : c === '-' ? .42 : c === 'r' ? .46 : /[mwMW@%]/.test(c) ? .95 : /[A-Z0-9]/.test(c) ? .7 : .6;
  };
  // 宽度优先用 canvas 按页面真字体量 (列表在窄屏是隐藏的, DOM 里量不到); 没有 canvas 才退回上面的字形估值。letter-spacing -.03em 按字扣。
  // 字族在第一次量时取一次 (getComputedStyle + 设 font 都不便宜, terrLayout 每个字号档每片都要量), 同一片字只量一次。
  var emCtx, emMemo = Object.create(null);
  var measureEm = function (txt) {
    if (emCtx === undefined) { try { emCtx = document.createElement('canvas').getContext('2d'); emCtx.font = '600 100px ' + getComputedStyle(document.body).fontFamily; } catch (e) { emCtx = null; } }
    if (!emCtx) return null;
    return txt in emMemo ? emMemo[txt] : (emMemo[txt] = emCtx.measureText(txt).width / 100 - .03 * Array.from(txt).length);
  };
  var TERR_W = 29, TERR_H = 29, TERR_LH = 1.05;   // (窄屏头像 42px: terrLayout 开头按 narrow() 改成 35 / 35, 字号地板 8px —— 6~7px 在手机上读不出)   // 36px 头像 − 2×3px 内边距 − 1px 余量: 文字离圆角方块的边留 ≥ 3px
  var termEm = function (t) { var x = t.trim(), m = measureEm(x); return m === null ? Array.from(x).reduce(function (n, c) { return n + glyphEm(c); }, 0) : m; };
  // 可断片段: 汉字各自一片; 英文 / 数字一段, 连字符归前一片 (「lisct-」「remote」), 空白只做分隔。
  var terrTokens = function (name) {
    var out = [], cur = '', flush = function () { if (cur) out.push(cur); cur = ''; };
    Array.from(name).forEach(function (c) {
      if (isFull(c)) { flush(); out.push(c); }
      else if (/\s/.test(c)) { if (cur) { cur += ' '; flush(); } else if (out.length && !/ $/.test(out[out.length - 1])) out[out.length - 1] += ' '; }   // 空格留在前一片末尾: 只是断点, 文字内容不丢
      else { cur += c; if (c === '-') flush(); }
    });
    flush();
    return out;
  };
  var terrFit = function (tokens, fs) {
    var cap = TERR_W / fs, full = tokens.every(function (t) { return isFull(t.trim()); });
    var lines;
    if (full) {   // 纯汉字: 先定行数, 再均分
      var per = Math.max(1, Math.floor(cap)), n = Math.ceil(tokens.length / per), at = 0;
      lines = []; for (var i = 0; i < n; i++) { var k = Math.floor(tokens.length / n) + (i < tokens.length % n ? 1 : 0); lines.push(tokens.slice(at, at + k)); at += k; }
    } else {      // 混排: 贪心装行; 末行只剩一个汉字时从上一行借一片, 不留孤字
      lines = [[]]; var w = 0;
      tokens.forEach(function (t) {
        var tw = termEm(t); if (w && w + tw > cap) { lines.push([]); w = 0; }
        lines[lines.length - 1].push(t); w += tw;
      });
      var last = lines[lines.length - 1], prev = lines[lines.length - 2];
      if (prev && last.length === 1 && isFull(last[0]) && prev.length > 1 && isFull(prev[prev.length - 1])) last.unshift(prev.pop());
    }
    var lone = full && tokens.length > 1 && lines.some(function (l) { return l.length === 1; });   // 汉字名宁可再缩字号, 也不留孤字
    var ok = !lone && tokens.every(function (t) { return termEm(t) <= cap; }) && lines.length * fs * TERR_LH <= TERR_H;
    return { ok: ok, fs: fs, lines: lines.map(function (l) { return l.join(''); }) };
  };
  // 同一个名字 + 框在一页里要排很多遍 (列表每画一次每个领主行一次, 开页要画好几遍; canvas 量字是大头): 按 名字|框|窄屏 记住结果。
  // 字体只有系统字族 (chat.css 没有 @font-face), 量出来的宽度不会因字体晚到而变。
  var terrMemo = Object.create(null);
  var terrLayout = function (name, box) {
    var mk = String(name) + '|' + (box || 0) + '|' + (narrow() ? 1 : 0);
    return terrMemo[mk] || (terrMemo[mk] = terrLayout0(name, box));
  };
  var terrLayout0 = function (name, box) {
    // 窄屏头像是 42px (宽屏 36px): 排版框随之放大, 字号地板抬到 8px (9px 会把 8 个字母的英文词 delegate 这类挤到拆行); 放不下的超长名截断 (装饰性, aria-hidden, 全名在 title / 行内文字里)
    // box = 显式给的内框边长 (别处的领地 avatar, 见 terrAvatarHTML): 字号地板 6px, 放不下同样截断。
    var phone = narrow(), minFs = box ? 6 : phone ? 8 : 6, clip = !!box || phone;
    TERR_W = TERR_H = box || (phone ? 35 : 29);
    var tokens = terrTokens(String(name || '?').trim()), res = null;
    for (var fs = 13; fs >= minFs && !(res && res.ok); fs -= .5) res = terrFit(tokens, fs);
    if (res.ok) return res;
    // 地板字号仍放不下 (超长单词): 最后手段才在词内硬切, 按每行放得下的字数切开; 窄屏再按框高截行数, 末行以 … 收尾。
    var chars = Array.from(tokens.join('')), out = [], cur = '', w = 0;
    chars.forEach(function (c) { var cw = c === ' ' ? 0 : glyphEm(c) * minFs; if (cur && w + cw > TERR_W) { out.push(cur); cur = ''; w = 0; } cur += c; w += cw; });
    if (cur) out.push(cur);
    var maxLines = Math.max(1, Math.floor(TERR_H / (minFs * TERR_LH)));
    if (clip && out.length > maxLines) { out = out.slice(0, maxLines); out[maxLines - 1] = Array.from(out[maxLines - 1]).slice(0, -1).join('') + '…'; }
    return { fs: minFs, lines: out };
  };
  var terrFace = function (cls, col, L, attrs) {
    return '<span class="' + cls + '" style="--lc:' + col + ';font-size:' + L.fs + 'px"' + (attrs || '') + ' aria-hidden="true"><span class="tx">' + L.lines.map(function (l) { return '<span class="ln">' + esc(l) + '</span>'; }).join('') + '</span></span>';
  };
  var terrAvatar = function (name, col) { return terrFace('av lord', col, terrLayout(name)); };
  // 领主副本 (node.steward) 在 rolepage 任何地方的头像 = 领地 avatar: 与对话列表顶层 .av.lord 同一个样子 (领地名排字 + 领地色底, 白字), 尺寸随所在处。
  // px = 该处 CSS 定的头像边长; ≥ 26px 按 terrLayout 排全名 (字号地板 6px); 更小 (24px 小标 / 20px 叠放) 排不下可读的全名, 只放领地名首字 (全名在 title)。
  var terrAvatarHTML = function (node, px, cls, attrs) {
    var terr = terrName(node), col = terrColorOf(terr);
    var L = px >= 26 ? terrLayout(terr, px - 7) : { fs: Math.round(px * .55), lines: [(Array.from(terr.replace(/^[.@]/, ''))[0] || '?').toUpperCase()] };
    return terrFace((cls ? cls + ' ' : '') + 'tav' + (px >= 26 ? '' : ' one'), col, L, (attrs || '') + ' title="' + esc('领地 ' + terr) + '"');
  };
  var isLordNode = function (node) { return !!node && !!node.steward && !meFaceOf(node); };
  // 领地色: 一张固定色表 (8 色色相散开: 蓝 · 青 · 绿 · 琥珀 · 橘 · 玫红 · 紫 · 石板, 每一色与白字对比度 ≥ 4.5), 按领地名归色 —— 同一领地的所有领主同一色, 不同领地尽量不同色。
  // 领地名的稳定哈希给起点, 按名字序依次占色、撞了顺延到下一个空色 (≤ 表长个领地时两两不同; 同一批领地在任何机器 / 刷新下颜色不变)。
  var TERR_COLORS = ['#2f6fde', '#0f8a7e', '#3d8b37', '#b7791f', '#d2552a', '#c23a5a', '#8b4fd1', '#5b6b82'];
  var strHash = function (nm) { var h = 0; for (var i = 0; i < nm.length; i++) h = (h * 131 + nm.charCodeAt(i)) >>> 0; return h; };
  var terrColors = function (names) {
    var key = names.join('\u0001');
    if (S.terrKey === key) return S.terrColor;
    var used = {}, out = {};
    names.slice().sort().forEach(function (nm) {
      var i = strHash(nm) % TERR_COLORS.length, k = 0;
      while (used[i] && k++ < TERR_COLORS.length) i = (i + 1) % TERR_COLORS.length;
      used[i] = true; out[nm] = TERR_COLORS[i];
    });
    S.terrKey = key; S.terrColor = out;
    return out;
  };
  // 一行顶层的领地色: 有领主按领地名查色表, 没有领主的 room 按 room id 稳定哈希; 它名下的副本行头像用同一个值。
  // 一块领地的颜色: 与对话列表同一张配色表 (S.terrNames; 列表还没画过时退回所有领主节点的领地)。
  var terrColorOf = function (terr) {
    var names = S.terrNames || (W.nodes || []).filter(function (n) { return n.steward; }).map(terrName).filter(function (x, i, a) { return a.indexOf(x) === i; });
    return terrColors(names)[terr] || TERR_COLORS[strHash(terr) % TERR_COLORS.length];
  };
  var lordColorOf = function (t, roomName) {
    var cols = terrColors(S.terrNames || []), terr = t.node ? terrName(t.node) : roomName;
    return t.node && cols[terr] ? cols[terr] : TERR_COLORS[strHash(t.room) % TERR_COLORS.length];
  };
  // 一组卡 (+ 它名下已成行的下游) → 这一行的状态事实, 列表的状态点 / 静默 / 过滤都读它:
  // bk = 最该被看到的 blocker (含下游); st = 由它定的三态 (done 全交代 / stale 开着的都陈年 / run); idle = 开着且没在跑的账里最近一次动静距今 (没有 = 0);
  // late = 其中有逾期的 —— 持有人在跑的不算 (那是在干活, 不是欠着, 红色按 blocker 判); live / dg = 自己名下在跑的「正在…」与过程摘要 (下游的留在下游行)。
  var factsOf = function (cards, kids) {
    var open = cards.filter(function (c) { return !cardDone(c); });
    var bk = cards.reduce(function (a, c) { return bkWorst(a, c.blocker); }, '');
    bk = kids.reduce(function (a, k) { return bkWorst(a, k.bk); }, bk);
    var quiet = open.filter(function (c) { return c.blocker !== 'running' && c.blocker !== 'stale' && c.idleMs !== undefined; });
    var idles = quiet.map(function (c) { return c.idleMs; }).concat(kids.filter(function (k) { return k.idle; }).map(function (k) { return k.idle; }));
    var lv = cards.filter(function (c) { return c.live && c.blocker === 'running'; }).pop();   // 「正在」只认持有人在跑的卡: 空闲 / 休眠的显示最后一条消息
    return {
      bk: bk, st: bk === 'done' || bk === 'dropped' ? 'done' : bk === 'stale' ? 'stale' : 'run',
      idle: idles.length ? Math.min.apply(null, idles) : 0,
      late: quiet.some(function (c) { return c.column === 'overdue'; }) || kids.some(function (k) { return k.late; }),
      live: lv ? lv.live : null, dg: cards.map(function (c) { return c.dg; }).filter(Boolean).pop() || '',
    };
  };
  var holderKeyOf = function (n) { return n.card.holder ? n.card.holder.kind + ':' + n.card.holder.id : n.card.room; };
  // 一棵树 (顶层下的成员子树) 里每位成员只占一行: kidsOf 只并同一层的兄弟, 成员给自己派的步骤 (plan 步骤 for = 它自己那条账) 会在它自己那一行下
  // 再长出一行它, 两位提问方各派一件给同一人时它会挂在两处。每次出现记一条候选边「父成员 → 它」(父 = 最近一个持有人不同的祖先, 没有 = 顶层),
  // 按「开着的优先, 再按开账时刻新的优先」逐条收, 每位成员只收第一条、会成环的不收 (A 派给 B、B 又问回 A: 收最新那条, 另一头改挂), 一条没收成的挂顶层。
  // 再按收下的边重排: 同一成员的全部账并成一组 (kidsOf 并成一行), 下游只剩父成员是它的那些。顶层持有人不在这里 (顶层行是 room 本身, 它仍可作下游的成员行)。
  var soleHolders = function (ns) {
    var occ = [], order = [], parent = Object.create(null), groups = Object.create(null);
    var walk = function (n, par, upHk) {   // upHk = 树上直接父账的持有人: 与 hk 相同 = 自派的步骤, 不是一条「父成员 → 它」的边
      var hk = holderKeyOf(n);
      if (!groups[hk]) { groups[hk] = []; order.push(hk); }
      groups[hk].push(n);
      occ.push({ n: n, hk: hk, par: par, direct: upHk !== hk, open: cardDone(n.card) ? 0 : 1, at: n.card.openedAt || 0 });
      n.children.forEach(function (c) { walk(c, holderKeyOf(c) === hk ? par : hk, hk); });
    };
    ns.forEach(function (n) { walk(n, '', ''); });
    var cycles = function (p, hk) { for (var i = 0; p && i <= order.length; i++) { if (p === hk) return true; p = parent[p]; } return false; };
    occ.slice().sort(function (a, b) { return b.open - a.open || b.at - a.at; }).forEach(function (o) {
      if (!(o.hk in parent) && !cycles(o.par, o.hk)) parent[o.hk] = o.par;
    });
    var under = function (p) { return order.filter(function (hk) { return (parent[hk] || '') === p; }); };
    // 领头账 = 收下的那条边上 (父成员相同、不是自派步骤) 最早的一张: 行的标题 / room / 已完成键跟它走, 不取挪来之前别的父派的那张。
    var leadOf = function (hk) {
      var on = occ.filter(function (o) { return o.hk === hk && o.direct && o.par === (parent[hk] || ''); });
      return on.length ? on.reduce(function (m, o) { return o.at < m.at ? o : m; }).n : null;
    };
    var nodesOf = function (hk) {
      var kids = under(hk).reduce(function (a, k) { return a.concat(nodesOf(k)); }, []), lead = leadOf(hk);
      return groups[hk].map(function (n, i) { return Object.assign({}, n, { children: i ? [] : kids, lead: n === lead }); });
    };
    return under('').reduce(function (a, hk) { return a.concat(nodesOf(hk)); }, []);
  };
  // 在等人回话 (need 了提问的人: 卡的 blocker human、持有人是成员、提问方是人): 那个人本来不在侧栏 —— 给它补一行「人」子行 (ask), 红色等待边指向它。
  // 同一个人只补一行; 它已是这一层的持有人行 (成员 chat_ask 过它) 就不补。rooms 留空: 未读 / 已读都记在持有人那一行, 人行不重复计。
  var askRowsOf = function (cards, path, depth, kids) {
    var seen = {};
    kids.forEach(function (k) { if (k.holder && k.holder.kind === 'human') seen[k.holder.id] = 1; });
    return cards.filter(function (c) { return !cardDone(c) && c.blocker === 'human' && c.holder && c.holder.kind === 'wizard' && c.asker && c.asker.kind === 'human'; }).reduce(function (a, c) {
      if (seen[c.asker.id]) return a;
      seen[c.asker.id] = 1;
      var rm = roomById(c.room);
      return a.concat([{ key: path + '>ask:' + c.asker.id, depth: Math.min(depth, 2), holder: c.asker, name: c.askerName || '', node: null, room: c.room, title: c.title || c.summary || '',
        ownBk: '', ask: true, rooms: [], ck: [], kids: [], at: rm && rm.last ? rm.last.at : c.openedAt || 0, bk: 'human', st: 'run', idle: 0, late: false, live: null, dg: '' }]);
    }, []);
  };
  // 一组并列的子 duty (同一父下) → 成员行: 按处理人合并, 一位一行; 标题 / room = 领头账 (soleHolders 标的 lead; 没标 = 最早那张, 领主首次派的话); 它们各自派出去的活是下一层。
  var kidsOf = function (ns, depth, path) {
    var order = [], by = {};
    ns.forEach(function (n) {
      var hk = holderKeyOf(n);
      if (!by[hk]) { by[hk] = []; order.push(hk); }
      by[hk].push(n);
    });
    return order.map(function (hk) {
      var grp = by[hk].slice().sort(function (a, b) { return (a.card.openedAt || 0) - (b.card.openedAt || 0); });
      var c = (grp.filter(function (n) { return n.lead; })[0] || grp[0]).card, key = path + '>' + hk;
      var kids = kidsOf(grp.reduce(function (a, n) { return a.concat(n.children); }, []), depth + 1, key);
      var fx = factsOf(grp.map(function (n) { return n.card; }), kids);
      var at = grp.reduce(function (m, n) { var rm = roomById(n.card.room); return Math.max(m, n.card.closedAt || n.card.openedAt || 0, rm && rm.last ? rm.last.at : 0); }, 0);
      var ownBk = grp.reduce(function (a, n) { return bkWorst(a, n.card.blocker); }, '');   // 自己卡在哪 (只看本组卡, 不含下游): 等待箭头读它
      return Object.assign({ key: key, depth: Math.min(depth, 2), holder: c.holder, name: c.holderName || '', node: holderNode(c.holder), room: c.room, title: c.title || c.summary || '',
        ownBk: ownBk, rooms: grp.map(function (n) { return n.card.room; }), ck: grp.map(function (n) { return n.card.key; }), kids: kids.concat(askRowsOf(grp.map(function (n) { return n.card; }), key, depth + 1, kids)), at: at }, fx);
    });
  };
  var allRooms = function (t) { return [t.room].concat(t.rooms || [], (t.kids || []).reduce(function (a, k) { return a.concat(allRooms(k)); }, [])); };
  // 森林 + 可见 room 表 → 顶层 (领主对话) 列表。同一 room 里的几棵树并成一条 (同一次对话); 不在任何树里的、有人参与的 room 作为没有下游的顶层兜底。
  // 同一个 room 只出现一次: 服务端的森林只按 `for` 串, 一条没有 `for` 的根账 (比如人在群里点名 ta 的话) 与另一棵树里挂在领主下的子账可能落在同一个 room ——
  // 两者各画一遍就是「领主行下挂着成员行, 顶层又有一行同一个 room」。顶层只留领主的对话: 这样的根整棵 (连同它自己的下游) 嫁接到那条子账下面,
  // 同一处理人的两条账随后由 kidsOf 并成一行。嫁接在副本上做 (TG.data 每次重画都会再读, 不能改它); 子账不能落在根自己的子树里 (不成环)。
  var copyNode = function (n) {
    var kids = n.children.map(copyNode);
    return Object.assign({}, n, { children: kids,
      descendants: kids.reduce(function (a, k) { return a + 1 + k.descendants; }, 0),
      closed: kids.reduce(function (a, k) { return a + (cardDone(k.card) ? 1 : 0) + k.closed; }, 0) });
  };
  var subtreeOf = function (n) { return [n].concat(n.children.reduce(function (a, k) { return a.concat(subtreeOf(k)); }, [])); };
  var recount = function (n) {
    n.children.forEach(recount);
    n.descendants = n.children.reduce(function (a, k) { return a + 1 + k.descendants; }, 0);
    n.closed = n.children.reduce(function (a, k) { return a + (cardDone(k.card) ? 1 : 0) + k.closed; }, 0);
  };
  // 子树里 (先序) 第一个「有一条子账落在 room、且不在 mine 里」的账; 找到即停, 不摊平子树。
  var hostIn = function (p, room, mine) {
    for (var i = 0; i < p.children.length; i++) if (p.children[i].card.room === room && !mine.has(p.children[i])) return p;
    for (var j = 0; j < p.children.length; j++) { var h = hostIn(p.children[j], room, mine); if (h) return h; }
    return null;
  };
  // 嫁接成「那条子账的兄弟」(挂在它的父账下): 同一处理人的两条账是同一层的兄弟, kidsOf 按处理人并成一行, r2 自己的下游随之并进这一行。
  // 只嫁接自成另一条顶层的根 (topOf 不同): 同一间 bound room 里人话各开一条自己的根账, 它们的 top 是同一个 room, 本来就并进同一条顶层 ——
  // 再按 room 相等互相挂只会把它们串成一条链, 同一个 member 在同一棵树上重复出现。
  var graftDup = function (roots, topOf) {
    var rs = roots.map(copyNode);
    // 开页时列表要画好几遍, 这里是 根² × 子树 的扫描: 每个根的 top 只算一次; 先记下每个 room 里的子账落在哪些 top 的树里 ——
    // 没有一棵 top 不同的树在 r2 的 room 里有子账, 就不可能有宿主, 跳过扫描。嫁接过一次树就变了, 之后老老实实全扫 (嫁接很少见)。
    var tops = new Map(rs.map(function (r) { return [r, topOf(r.card)]; }));
    var kidTops = Object.create(null), grafted = false;
    var noteKids = function (n, top) { n.children.forEach(function (k) { (kidTops[k.card.room] = kidTops[k.card.room] || {})[top] = 1; noteKids(k, top); }); };
    rs.forEach(function (r) { noteKids(r, tops.get(r)); });
    rs.slice().forEach(function (r2) {
      var kt = kidTops[r2.card.room];
      if (!grafted && !(kt && Object.keys(kt).some(function (t) { return t !== tops.get(r2); }))) return;
      var idx = rs.indexOf(r2), mine = new Set(subtreeOf(r2)), host = null;   // host = 收留 r2 的父账
      var top2 = tops.get(r2);
      for (var i = 0; i < rs.length && !host; i++) if (rs[i] !== r2 && tops.get(rs[i]) !== top2) host = hostIn(rs[i], r2.card.room, mine);
      if (host) { host.children = host.children.concat([r2]); rs.splice(idx, 1); grafted = true; }
    });
    rs.forEach(recount);
    return rs;
  };
  // 行涉及的 room 里最新的消息时刻 (与行上显示的时间同源)。
  var lastAtOf = function (t) { return allRooms(t).reduce(function (m, id) { return Math.max(m, roomAt(roomById(id))); }, 0); };
  var topsOf = function (roots, rooms) {
    var byId = rooms.reduce(function (o, r) { o[r.id] = r; return o; }, {}), claimed = {}, tops = [], at = {};
    // 仍在初始化的会话 (帖子 room 起短名 trigger 已落、领主还没起名也没开口): 不进对话列表。
    var initing = function (id) { return !!(byId[id] && byId[id].initializing); };
    // 归并到链顶: 服务端给的 topRoom = 这条账沿 re / for 往上 (跨 room) 到链顶那行所在的 room (dm 里的活 → 最初说起它的那间群 / 单聊)。
    // 链顶 room 不在这批可见 room 里 (出了时间窗 / 没权限) 就退回自己所在的 room, 不凭空丢账。归过去的根不再是顶层本身, 而是它名下的一位成员行。
    // 顶层 key 一律是读侧主 room (canonRoom): web 1:1 已并进 me-room / 两人对话时, 落在 web room 里的账归到主 room 那一条, 不自成第二条同名顶层。
    var topOf = function (c) { var t = canonRoom(c.topRoom || ''); return canonRoom(t && byId[t] ? t : c.room); };
    graftDup(roots || [], topOf).forEach(function (root) {
      if (initing(root.card.room)) return;
      var top = topOf(root.card), i = at[top];
      if (initing(top)) return;
      if (i === undefined) { at[top] = tops.length; tops.push({ room: top, roots: [], moved: [] }); }
      tops[at[top]][top === canonRoom(root.card.room) ? 'roots' : 'moved'].push(root);
    });
    var out = tops.map(function (g) {
      // 顶层的「成员」: 优先取本 room 的 host (它在原生根里的话); 否则有原生根 = 第一个根的持有人; 全是归并来的 = host (没有就取归并账的提问者)。
      var rm = roomById(g.room), host = rm && rm.host && rm.host.kind === 'wizard' ? rm.host : null;
      var sameWho = function (a, b) { return !!a && !!b && a.kind === b.kind && a.id === b.id; };
      var hostRoot = host ? g.roots.filter(function (r) { return sameWho(r.card.holder, host); })[0] : null;
      var asker = g.moved[0] && g.moved[0].card.asker && g.moved[0].card.asker.kind === 'wizard' ? g.moved[0].card.asker : null;
      var holder = hostRoot ? hostRoot.card.holder : g.roots[0] ? g.roots[0].card.holder : host || asker;
      // 同一 room 里没有 for 血缘、各自成根的账 (如 reload 后派活丢了 for): 持有人不同于顶层的根也当成员行, 不静默丢。
      var rest = g.roots.filter(function (r) { return !sameWho(r.card.holder, holder); });
      // 作成员行的根 (rest) 连同它自己的下游整棵交给 kidsOf: 这里只展开「持有人 = 顶层持有人」的根的下游, 否则 rest 根的子树会被画两遍 (一次在顶层下, 一次在它自己那一行下)。
      var own = g.roots.filter(function (r) { return rest.indexOf(r) < 0; });
      var kids = kidsOf(soleHolders(own.reduce(function (a, r) { return a.concat(r.children); }, []).concat(g.moved, rest)), 1, g.room);
      var ownBk = own.reduce(function (a, r) { return bkWorst(a, r.card.blocker); }, '');
      var asks = askRowsOf(own.map(function (r) { return r.card; }), g.room, 1, kids);
      return Object.assign({ key: g.room, depth: 0, room: g.room, rooms: [], ck: g.roots.map(function (r) { return r.card.key; }), kids: kids.concat(asks), holder: holder, node: holderNode(holder), ownBk: ownBk },
        factsOf(g.roots.map(function (r) { return r.card; }), kids));
    }).filter(function (t) {
      var seen = allRooms(t).filter(function (id) { return byId[id]; });
      seen.forEach(function (id) { claimed[id] = 1; });
      return !!seen.length && !!roomById(t.room);
    });
    var other = rooms.filter(function (r) { return !claimed[r.id] && isPeopleRoom(r) && !r.initializing; }).map(function (r) {
      var h = r.host && r.host.kind === 'wizard' ? r.host : null;
      return { key: r.id, depth: 0, room: r.id, rooms: [], ck: [], kids: [], holder: h, node: holderNode(h), st: r.openDuties > 0 || ballOf(r) ? 'run' : 'done', bk: '', idle: 0, late: false, live: null, dg: '' };
    });
    // 列表按树里最新的消息时刻从新到旧 (与行上显示的时间同源), 不按 duty 的开/关账 (工具调用) 时刻。
    // 置顶不在这里改序: 只在「全部」视图里由 renderList 抽成独立的置顶区 (pin.at 新的在前)。
    var all = out.concat(other), last = new Map(all.map(function (t) { return [t, lastAtOf(t)]; }));
    return all.sort(function (a, b) {
      return last.get(b) - last.get(a) || (a.room < b.room ? 1 : a.room > b.room ? -1 : 0);
    });
  };
  var kidCount = function (t) { return t.kids.reduce(function (n, k) { return n + 1 + kidCount(k); }, 0); };
  // 一行涉及的 room: 自己的 + t.rooms; withKids (收起时未读并到本行) 连下游一起。
  var nodeRoomIds = function (t, withKids) {
    var out = [t.room].concat(t.rooms || []);
    if (withKids) t.kids.forEach(function (k) { out = out.concat(nodeRoomIds(k, true)); });
    return out.filter(function (x, i, a) { return !!x && a.indexOf(x) === i; });
  };
  var kidUnread = function (t, shown) { return t.kids.reduce(function (n, k) { var uid = k.holder && k.holder.kind === 'wizard' ? k.holder.id : ''; return n + k.rooms.reduce(function (m, id) { return m + unreadIn(id, uid, shown); }, 0) + kidUnread(k, shown); }, 0); };
  // 折叠图标 (在时间左边): 外层是 <button class="ci">, 里面不能再嵌 button, 用 span[role=button]; 点它只折叠 / 展开该行的下游, 不开 room / 成员。
  var foldIcon = function (f) {
    return '<span class="ci-fold' + (f.open ? ' open' : '') + '" role="button" tabindex="0" data-tfold="' + esc(f.key) + '" data-open="' + (f.open ? 1 : 0) + '" aria-expanded="' + f.open +
      '" title="' + esc((f.open ? '收起' : '展开') + '下游 ' + f.kids + ' 位成员') + '"><i></i></span>';
  };
  // 在等 (await): 这一行自己卡在等人 / 等同伴 / 卡审批, 或顶层 room 的球在查看者手里 (等你)。第二行不再挂状态 (闲着 / 休眠等看时间就够),
  // 词只进行的 title / data-await; 画出来的只有侧栏里看得见的等待边 (等待方 → 被等方, 见 renderList 的 rows), 被等方不在侧栏 (人 / 审批卡 / 你 / 折叠) 时不画。
  var AWAIT_BK = ['human', 'peer', 'approval'];
  var awaitOf = function (t, r) {
    if (r && ballOf(r)) return { k: 'you', word: '等你', tip: '球在你手里: 有 ' + ballOf(r) + ' 件事等你交代 / 回复' };
    return t.st === 'run' && AWAIT_BK.indexOf(t.ownBk) >= 0 ? { k: t.ownBk, word: BK[t.ownBk][0], tip: BK[t.ownBk][2] } : null;
  };
  // 在跑的账的「正在: 工具 对象 · 多久前」(同一份服务端 live 行, 来自持有人最近一次工具调用): 行的第三行, 浅绿底的执行说明块。
  // 块内是 flex (chat.css .ci-live): 只有对象 (code) 会缩、省略号落在它自己末尾; 「· 多久前」恒在块尾 —— 整块截断时省略号按字形截留下的尾部空白就没了。
  var liveHTML = function (l) {
    return '<span class="l3"><span class="ci-live"><i class="bt-pulse" aria-hidden="true"></i><span class="lv-w">正在 <b>' + esc(l.tool) + '</b></span>' +
      (l.target ? '<code>' + esc(clipText(l.target, 40)) + '</code>' : '') + '<span class="lv-t">· ' + esc(fmtAgo(l.at)) + '</span></span></span>';
  };
  // 接入点徽标: 这个 room 由哪些传输承载 (服务端 access: 自身 id / 副源 sources / 并进来的 web 1:1; 老数据没有 access 时按 transport + merged 兜底)。
  var ACCESS_WORD = { wecom: '企微', weixin: '微信', feishu: '飞书', slack: 'Slack', web: 'web' };
  var accessListOf = function (r) {
    if (!r) return [];
    if (Array.isArray(r.access)) return r.access;
    var out = [];
    if (r.transport) out.push({ transport: r.transport, account: r.account });
    var web = (r.merged || []).some(function (id) { return /^web:/.test(id); }) || /^web:/.test(r.id || '');
    if (web && !out.some(function (a) { return a.transport === 'web'; })) out.push({ transport: 'web' });
    return out;
  };
  var accessWordOf = function (a) { return (ACCESS_WORD[a.transport] || a.transport) + (a.account ? '·' + a.account : ''); };
  // 树线 (VSCode 缩进线式): guides[j] = 第 j+1 层的祖先 (含自己) 后面还有没有兄弟。
  // 祖先层: 还有兄弟 → 竖线贯穿本行; 自己这层: 竖线到行中 (最后一个) 或贯穿 (后面还有), 再拐一道横线指向头像。线只画在行的左内边距里, 不占布局。
  // stub = 本行自己带着展开的下游: 在头像下面接一小段竖线 (x = 自己头像中线), 把父行和第一个子行连上。
  // w = 等待边 (rows 算好): wb[j] = 第 j 层的竖线在本行以下是否还通向被等的行; up = 自己这层竖线的上半段 (到拐角) 是否在等待路径上;
  // self = 本行就是被等方 (拐角横线变色, 末端一枚指向头像的箭头); stub = 本行自己在等它展开的下游 (头像下那段竖线变色)。
  // 每段的值是等待的种类: 'p' 等同伴 (黄: wu 上半 / wd 下半 / wh 横线) · 'h' 等人回话 (红: ru / rd / rh, 箭头 .aw.r) · '' 不在等待路径上; 一段同时通向两种时取红 (rows 的 worstFrom)。
  // 颜色只分段换 (chat.css), 线的形状不变。
  var treeGuides = function (g, stub, w) {
    g = g || []; w = w || {};
    var wb = w.wb || [];
    var seg = function (k, part) { return k ? ' ' + (k === 'h' ? 'r' : 'w') + part : ''; };
    var lines = g.map(function (more, j) {
      var own = j === g.length - 1;
      var cls = own ? 'g own' + (more ? ' f' : '') + seg(w.up, 'u') + seg(wb[j], 'd') + seg(w.self, 'h')
        : more ? 'g f' + seg(wb[j], 'u') + seg(wb[j], 'd') : '';
      return cls ? '<i class="' + cls + '" style="--j:' + j + '"></i>' : '';
    }).join('') + (stub ? '<i class="g stub' + seg(w.stub, 'd') + '" style="--j:' + g.length + '"></i>' : '') +
      (w.self && g.length ? '<i class="aw' + (w.self === 'h' ? ' r' : '') + '" style="--j:' + (g.length - 1) + '"></i>' : '');
    return lines ? '<span class="tr" aria-hidden="true">' + lines + '</span>' : '';
  };
  var itemHTML = function (t, isTop, meta, isSel, guides, wait) {
    var r = roomById(t.room), uid = t.holder && t.holder.kind === 'wizard' ? t.holder.id : '';
    var shown = S.detailShown || {};
    var un = t.ask ? 0 : unreadIn(t.room, uid, shown) + (t.rooms || []).filter(function (id) { return id !== t.room; }).reduce(function (n, id) { return n + unreadIn(id, uid, shown); }, 0);
    var f = t.kids.length ? { key: t.key, open: tgOpen(t), kids: kidCount(t) } : null;
    if (f && !f.open) un += kidUnread(t, shown);   // 收起时下游的未读并到这一行上
    if (isTop) S.unAcc = (S.unAcc || 0) + un;
    var markRooms = nodeRoomIds(t, !!f && !f.open);   // 点这一行要标已读的 room (含收起时并进来的下游)
    // 选中的这一行 = 正在看 (开着的 room, 或选中行的成员页): 角标恒为 0 并推进它的游标 —— 新到的消息不再在选中行上冒未读。
    if (isSel) { markRooms.forEach(function (id) { markSeen(id); }); un = 0; }
    var lordName = t.node ? safeName(t.node.name) : '', title, av, pv, pvHtml, tip, attrs, land = '', roomTip = '', memName = '';
    if (isTop) {
      var roomName = r ? roomTitle(r) : t.room;
      // 没有领主的 room (没挂在任何 duty 树上、room 也没有 wizard host): 头像退回标题前两字 (用 room 名, 不用会变的摘要), 底色由 room id 稳定哈希。
      var terr = t.node ? terrName(t.node) : roomName, col = lordColorOf(t, roomName);
      // 顶层头像按「领主 = 这行的持有人节点」画, 不是按工作区: 领主是「我」的分身 (tag==='me', 主人是用户) 就用主人的头像 (首字 + 金底, 同 human, 圆角方块), 领地头像只给普通领主 / 没有领主的 room。
      // 判据只有 meFaceOf(t.node) 一条: 普通领地行的 node 不带 tag==='me', 不会被误伤; 领地名仍进 S.terrNames 配色表 (其他领地的颜色不因 me 行而挪位)。
      var mf = meFaceOf(t.node);
      av = mf ? '<span class="av lord av-me" aria-hidden="true">' + esc(mf.ch) + '</span>' : terrAvatar(terr, col);
      // title = 「成员：话题」: 成员 = 点这行默认看的那位 (领主的分身, 普通文本色), 话题 = room 的一句话摘要 (daemon 侧 LLM 生成并缓存; 没有 / 失败 = 回落 room 标题)。
      // 点整行 = 看这位成员, 点话题部分 = 开这个 room (bindRoomItem 认 data-pick="room"); 没有成员的 room 只有话题, 点哪都是 room。
      // 显式起过名的 room 用名字 (改名后侧栏要立刻看得见新名); 没显式 title 才用 LLM 摘要话题, 再回落 roomName。
      title = (r && r.title) ? roomName : ((r && (r.summary || '').trim()) || roomName);
      memName = t.node ? lordName : '';
      land = t.node ? '<span class="ci-mem" data-pick="member" title="' + esc('成员 ' + lordName + ' · 领地 ' + terr + ' · 点击只选该成员 (自动补全全部 rooms)') + '">' + esc(lordName) + '</span><span class="ci-sep">：</span>' : '';
      // 第二行 = 最近一句的正文, 不再带说话人 (说话人是谁看成员名 / 点进去看); 在跑的「正在…」是第三行, 不顶掉它。
      pv = r && r.last ? lastPv(r.last) : '';
      pvHtml = esc(pv);
      roomTip = roomName;
      tip = (lordName ? lordName + '：' : '') + title + ' · room ' + roomName + ' · 领地 ' + terr + (t.dg ? ' · 做: ' + t.dg : '') + ' · 点整行看成员, 点话题打开 room';
      // 顶层 = 领主的分身: 点它看这位分身的全部记录 (同成员行); data-room 留着给选中态 / 未读 / 测试定位。
      attrs = ' data-room="' + esc(t.room) + '"' + (t.node && t.node.target ? ' data-role="' + esc(t.node.target) + '"' : '');
    } else {
      var node = t.node, nid = node ? node.target : '';
      var rm = roomById(t.room), lastp = rm && rm.last ? lastPv(rm.last) : '';
      // 子会话 chat item 同样: 显式 room 名优先, 没起名才回落到 duty 标题。
      title = (rm && rm.title) || t.title || '(没有标题)';
      var human = !!(t.holder && t.holder.kind === 'human'), mf = human ? null : meFaceOf(node);
      var hch = human ? Array.from(safeName(t.name || W.names[t.holder.id] || t.holder.id || '?').replace(/^[.@]/, ''))[0] || '?' : '';
      // 领主副本 (node.steward: 领主 class 的分身) = 领地 avatar (terrAvatarHTML); 人 = 它自己的头像 (名字首字 + 人的金底圆, 同消息行 avatarHTML); 执行者 / me 分身保持原样 (emoji 浅底 / 金底)。
      av = isLordNode(node) && !human ? terrAvatarHTML(node, narrow() ? 32 : 28, 'av mem') : '<span class="av mem' + (mf ? ' av-me' : human ? ' av-h' : '') + '" aria-hidden="true">' + esc(mf ? mf.ch : human ? hch.toUpperCase() : (node && node.label) || WZ.tierEmoji()) + '</span>';
      // 成员行同一个读法: 「成员：标题」(标题 = 领主首次派给 ta 的那句话, 本来就是这件事的一句话; 点它开这件事所在的 room), 第二行同顶层: 始终是这个 room 最后一条消息。
      var kn = safeName(t.name || (node && node.name) || '');
      memName = kn;
      land = kn ? '<span class="ci-mem" data-pick="member" title="' + esc('点击只选该成员 ' + kn + ' (自动补全全部 rooms)') + '">' + esc(kn) + '</span><span class="ci-sep">：</span>' : '';
      roomTip = rm ? roomNameOf(rm, t.room) : t.room;
      pvHtml = lastp ? esc(clipText(lastp, 80)) : '';
      tip = kn + '：' + title + ' · room ' + roomTip + (t.st === 'done' ? ' · 已交代' : t.st === 'stale' ? ' · 陈年' : ' · 进行中' + (BK[t.bk] ? ' (' + BK[t.bk][0] + ')' : '')) + (t.dg ? ' · 做: ' + t.dg : '') + ' · 点整行看成员, 点话题打开 room';
      attrs = ' data-room="' + esc(t.room) + '"' + (nid ? ' data-role="' + esc(nid) + '"' : '');
    }
    var at = isTop ? roomAt(r) : t.at;
    var aw = awaitOf(t, isTop ? r : null);
    if (aw) tip += ' · ' + aw.word + ': ' + aw.tip;
    // 详情区标题照抄选中 item 的标题 (成员：summary), 记下这里算好的文案与对应 room 供 renderRoom / renderWizard 用。
    if (meta) meta[t.key] = { key: t.key, room: t.room, role: (t.node && t.node.target) || '', mem: memName, topic: title, top: !!isTop };
    // 已标记完成 / 未标记都是同一枚勾子, 悬停行才显. 状态随 chatDone 走, 点勾子取消 / 标记后重新渲染即回显。
    var dkey = t.ask ? '' : doneKeyOf(t, isTop);
    var doneOn = chatDone(dkey);
    var pinOn = isTop && chatPinned(t.room);
    // 置顶 + 完成勾子所有顶层对话行都显示 (任何状态都能标记完成 / 置顶)。
    // 置顶 pin 图标: 经典图钉; 未置顶 = 细线描边空心, 已置顶 = 实心 + 主题色 (两态一眼可分)。
    var pinSvg = pinOn
      ? '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round" d="M5.7 2.7h4.6l-.45 2.7 1.65 2v1.05H4.5V7.4l1.65-2-.45-2.7Z"/><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M8 8.45V13.4"/></svg>'
      : '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.7 2.7h4.6l-.45 2.7 1.65 2v1.05H4.5V7.4l1.65-2-.45-2.7Z"/><path d="M8 8.45V13.4"/></svg>';
    var pinIc = '<span class="ci-pin-ic' + (pinOn ? ' on' : '') + '" role="button" tabindex="0" data-cpin="1" title="' + esc(pinOn ? '取消置顶' : '置顶') + '" aria-label="' + esc(pinOn ? '取消置顶' : '置顶') + '"><i aria-hidden="true">' + pinSvg + '</i></span>';
    var doneIc = '<span class="ci-done-ic' + (doneOn ? ' on' : '') + '" role="button" tabindex="0" data-cdone="1" title="' + esc(doneOn ? '取消已完成' : '标记为已完成') + '" aria-label="' + esc(doneOn ? '取消已完成' : '标记为已完成') + '"><i aria-hidden="true">✓</i></span>';
    // 置顶只给顶层; 完成勾子顶层 / 嵌套项都有 (嵌套项键 = <成员, room>, 找不到成员就不给勾子)。
    var doneBtn = dkey ? '<span class="ci-done' + (doneOn ? ' on' : '') + '"><span class="ci-acts">' + (isTop ? pinIc : '') + doneIc + '</span></span>' : '';
    // 第三行 (.l3) 不在 .b 里: 它是整行的第二条 flex 行 (chat.css .ci.has-l3), 头像只对前两行居中, 不随它下移。
    return '<button class="ci ' + (isTop ? 'top' : 'kid') + ' st-' + t.st + (f ? ' root' : '') + (t.live ? ' has-l3' : '') + '" style="--lv:' + (guides || []).length + '" data-k="' + esc(t.key) + '" data-rooms="' + esc(markRooms.join(' ')) + '"' + (dkey ? ' data-dkey="' + esc(dkey) + '"' : '') + (aw ? ' data-await="' + aw.k + '"' : '') + (wait && wait.self ? ' data-awaited="1"' : '') + attrs + ' title="' + esc(tip) + '">' + treeGuides(guides, !!f && f.open, wait) + av + unreadBadge(un) + '<span class="b">' +
      '<span class="l1"><span class="t' + (land ? ' has-mem' : '') + '">' + land + '<span class="nm" data-pick="room" title="' + esc('打开 room：' + roomTip) + '">' + esc(title) + '</span></span>' + (f ? foldIcon(f) : '') + '<span class="ts">' + esc(at ? fmtAgo(at) : '') + '</span></span>' +
      '<span class="l2"><span class="pv">' + pvHtml + '</span></span></span>' + (t.live ? liveHTML(t.live) : '') + doneBtn + '</button>';
  };
  // 点成员行: 清掉 room 选中, 看这位成员的全部对话记录 (goRole 在 ta 是选中 room 的成员时会留着 room, 这里要的恰恰相反)。
  // fromRoom (单个 room id 或数组): 从 room / chat item 点成员进来时记下来源 room(s): 正文仍是成员全部记录,
  // 这些 room 的消息块高亮 (组合 <member, [room1, room2]>, 标题「成员：room1、room2」, html title 同)。
  var openMember = function (target, fromRoom, roomLabels) {
    pushNav(); setReading(true);
    if (D.roomId) S.roomGen = (S.roomGen || 0) + 1;   // 在路上的 room 刷新作废; 旧视图 / 右栏先留着, 等新回包到了再换
    var froms = fromRoom ? (Object.prototype.toString.call(fromRoom) === '[object Array]' ? fromRoom : [fromRoom]) : [];
    S.memberRoom = froms.length ? Object.assign({ role: target, rooms: froms }, roomLabels && Object.keys(roomLabels).length ? { labels: roomLabels } : {}) : null;
    S.hlSel = ''; syncHLSideBar('');
    adoptRole(target);
    // 不调 showSwitching(): 不清空正文 (先不要白屏)。有本地缓存就由 loadWizard 立刻画出来, 没有就压淡旧视图等回包。
    var q = loadWizard(target);
    if (!cardFresh(target)) loadCard();
    return q;
  };
  // 只选成员本身 (不带 room 子集): 已有全量 wizard 数据时原地清掉显式组合/过滤并重画; 否则走 openMember 不带 fromRoom。
  var openMemberOnly = function (target) {
    target = target || D.role;
    if (!target) return;
    if (D.mode === 'wizard' && !D.roomId && isRoleId(target)) {
      if (!S.memberRoom && !S.hlSel) { setReading(true); return; }
      pushNav(); setReading(true);
      S.memberRoom = null; S.hlSel = ''; syncHLSideBar('');
      syncUrl(); paintMemberHL(); refreshDetailTitle();
      return;
    }
    return openMember(target);
  };
  // 列表项长按菜单 (底部 action sheet): 置顶 / 标记完成 / 标已读。动作直接复用行上的勾子 / 图钉处理器, 与右滑露出的按钮同一条路。
  var EDGE_BACK_PX = 24, LONGPRESS_MS = 500, lpDone = false;
  // 返回栈: 窄屏下 sheet 占一格历史 ({k:'rowsheet'}, 同抽屉 / 灯箱的做法), 系统返回 / 边缘返回只关 sheet 不退页面。
  // 关闭的每条路径 (遮罩 / 取消 / Esc / 选了动作) 都走 closeRowSheet → history.back(), popstate 里以 'pop' 收尾; 返回手势本身直接以 'pop' 进来 (格已经退了, 不再 back)。
  var rsHist = false;
  var closeRowSheet = function (how) {
    var x = document.getElementById('row-sheet'); if (x) x.remove();
    document.removeEventListener('keydown', rowSheetKey);
    if (!rsHist || how === 'swap') return;   // swap: 马上要换一张新的, 历史格原地留给它 (back 是异步的, 紧跟着 pushState 会把新格当成旧格弹掉)
    rsHist = false;
    if (how !== 'pop') history.back();
  };
  var rowSheetKey = function (ev) { if (ev.key === 'Escape') closeRowSheet(); };
  var openRowSheet = function (row) {
    var pn = row.querySelector('[data-cpin]'), dn = row.querySelector('[data-cdone]'), nmEl = row.querySelector('.t .nm');
    var markIds = (row.getAttribute('data-rooms') || row.getAttribute('data-room') || '').split(/\s+/).filter(Boolean);
    var noEv = { stopPropagation: function () {}, preventDefault: function () {} };
    var acts = [];
    if (pn && pn.onclick) acts.push([pn.classList.contains('on') ? '取消置顶' : '置顶', function () { pn.onclick(noEv); }]);
    if (dn && dn.onclick) acts.push([dn.classList.contains('on') ? '取消已完成' : '标记为已完成', function () { dn.onclick(noEv); }]);
    if (row.querySelector('.ub') && markIds.length) acts.push(['标为已读', function () { markIds.forEach(function (id) { markSeen(id); }); renderList(); }]);
    if (!acts.length) return false;   // 先算 acts 再收旧 sheet: 新行没动作就整个不动, 旧 sheet 与它的历史格保持一致 (先收再 return 会留下僵尸格)
    if (document.getElementById('row-sheet')) closeRowSheet('swap');   // 遮罩挡着理论上不会再长按第二行; 万一, 同步收掉上一张, 它占的历史格 + 栈项沿用给新的 (不异步 back)
    var m = document.createElement('div');
    m.id = 'row-sheet'; m.className = 'ras';
    m.innerHTML = '<div class="ras-scrim"></div><div class="ras-card" role="dialog" aria-modal="true" aria-label="列表项操作"><div class="ras-t">' + esc(nmEl ? nmEl.textContent : '') + '</div>' +
      acts.map(function (a, i) { return '<button type="button" class="ras-b" data-i="' + i + '">' + esc(a[0]) + '</button>'; }).join('') + '<button type="button" class="ras-b ras-x">取消</button></div>';
    m.querySelector('.ras-scrim').onclick = function () { closeRowSheet(); };
    m.querySelector('.ras-x').onclick = function () { closeRowSheet(); };
    m.querySelectorAll('.ras-b[data-i]').forEach(function (b) { b.onclick = function () { closeRowSheet(); acts[Number(b.getAttribute('data-i'))][1](); }; });
    document.body.appendChild(m);
    document.addEventListener('keydown', rowSheetKey);
    if (narrow() && !rsHist) { rsHist = true; S.stack.push({ k: 'rowsheet' }); history.pushState({ nav: S.stack.length, rs: 1 }, '', location.href); }
    return true;
  };
  var bindRoomItem = function (e) {
    // 点 / 触到右滑行以外的地方: 收起已露出的完成勾子 (只挂一次)
    if (!bindRoomItem._swBind) {
      bindRoomItem._swBind = 1;
      document.addEventListener('touchstart', function (ev) {
        var tg = ev.target;
        if (tg && tg.closest && tg.closest('.ci.swiped')) return;
        convsEl.querySelectorAll('.ci.swiped').forEach(function (x) { x.classList.remove('swiped'); });
      }, { passive: true });
    }
    var role = e.getAttribute('data-role');
    // 预取: 指针停在「会开 room」的位置上 ~80ms (pointerover 随子元素换目标, 判定与 onclick 同一条) 或按下时, 先把 /api/room 发出去, 点下去直接接上。
    var pfT = 0;
    var pfRoom = function (ev) { return !role || !!(ev.target && ev.target.closest && ev.target.closest('[data-pick="room"]')) ? e.getAttribute('data-room') : ''; };
    e.addEventListener('pointerover', function (ev) { clearTimeout(pfT); var rid = pfRoom(ev); if (rid) pfT = setTimeout(function () { prefetchRoom(rid); }, 80); });
    e.addEventListener('pointerleave', function () { clearTimeout(pfT); });
    e.addEventListener('pointerdown', function (ev) { clearTimeout(pfT); var rid = pfRoom(ev); if (rid) prefetchRoom(rid); });
    // 点话题 (摘要) = 这个 room; 点行的其余部分 = 这位成员 (没有成员的行本来就开 room)。
    // 选中态挂在「被点的那一行」(data-k → S.selKey): 同一成员可能有多行, 只有点的那行亮 (见 syncListSel)。
    e.onclick = function (ev) {
      // 刚滑完手指抬起, 浏览器补发的 click: 吞掉 (否则会把刚露出的 ✓ 又收回去)
      if (swFired && Date.now() - swFired < 500) { swFired = 0; return; }
      if (lpDone) { lpDone = false; return; }   // 长按弹出了操作菜单: 手指抬起补发的 click 不再进 room
      // 行处于右滑态时点行: 收起勾子, 但照常选中 / 进 room (不吞掉这一下点击)
      if (e.classList.contains('swiped')) { e.classList.remove('swiped'); clearSwipe(e); }
      else clearSwipe(e);
      // 三种入口: 整行 = 组合 <member,[room]>; 点话题 ([data-pick="room"]) = 开 room; 点成员 (.ci-mem) = 只选 member 本身。
      // 各自记「这个入口当前选中的是不是同一目标」: 重复点同一目标不触发跳转 / 请求 / 重画; 三种状态互相独立 (组合/成员都无 D.roomId, 必须分开判)。
      var k = e.getAttribute('data-k') || '';
      tgEnsureRow(k, false);   // 点开这一行: 缺过程摘要 (前 30 条之外) 才按需补
      var rid = canonRoom(e.getAttribute('data-room') || '');
      var toMemberOnly = !!(ev && ev.target && ev.target.closest && ev.target.closest('.ci-mem, [data-pick="member"]'));
      if (toMemberOnly && role) {
        if (ev.stopPropagation) ev.stopPropagation();   // 成员元素只选 member itself, 不触发整行 <member,[room]> 跳转
        var alreadyMember = D.mode === 'wizard' && !D.roomId && D.role === role && !S.memberRoom && !S.hlSel;
        if (alreadyMember) { if (appEl && !appEl.classList.contains('reading')) { pushNav(); setReading(true); } return; }
        S.tbBackOff = true; syncTbBack();
        S.selKey = k;
        var moIds = (e.getAttribute('data-rooms') || e.getAttribute('data-room') || '').split(/\s+/).filter(Boolean);
        moIds.forEach(function (id) { markSeen(id); });
        openMemberOnly(role);
        if (moIds.length && k) renderList();
        return;
      }
      var toRoom = !role || !!(ev && ev.target.closest && ev.target.closest('[data-pick="room"]'));
      var mr = S.memberRoom;
      var alreadyCombo = D.mode === 'wizard' && !D.roomId && D.role === role && !!mr && mr.role === role &&
        (mr.rooms || []).length === 1 && canonRoom(mr.rooms[0]) === rid;
      var alreadyRoom = D.mode === 'room' && canonRoom(D.roomId || '') === rid;
      if ((toRoom && alreadyRoom) || (!toRoom && alreadyCombo)) { if (appEl && !appEl.classList.contains('reading')) { pushNav(); setReading(true); } return; }
      S.tbBackOff = true; syncTbBack();
      S.selKey = k;
      // 点这一行 = 查看者已看: 把该行涉及的 room (含收起时并进来的下游) 都标已读, 并立即重画让角标当场消失。
      var markIds = (e.getAttribute('data-rooms') || e.getAttribute('data-room') || '').split(/\s+/).filter(Boolean);
      markIds.forEach(function (id) { markSeen(id); });
      if (toRoom) goRoom(e.getAttribute('data-room'));
      else {
        // 整行组合: 打开的 room 名 = chat item 上展示的名字 (meta.topic); 不另取 roomNameOf 的名字。
        var it = S.selItems && S.selItems[k], labels = {};
        if (rid && it && it.topic) labels[rid] = it.topic;
        openMember(role, e.getAttribute('data-room'), labels);
      }
      if (markIds.length && k) renderList();
    };
    // 窄屏右滑 item: 露出宽屏同款的完成勾子 (.ci.swiped); 左滑或点别处收起。
    // 真机要点: 手指一开始常带竖分量 (抖动), 方向要等走够 8px 再判, 别一上来就按竖滑放弃;
    // 判定横滑后 touchmove 用 passive:false 并 preventDefault, 别让浏览器把手势抢去 (iOS 回退/横滚);
    // CSS .ci 上有 touch-action: pan-y, 竖向滚动仍归浏览器。
    var clearSwipe = function (keep) { convsEl.querySelectorAll('.ci.swiped').forEach(function (x) { if (x !== keep) x.classList.remove('swiped'); }); };
    var swx = 0, swy = 0, swAxis = '', swFired = 0, lpT = 0;
    var lpCancel = function () { clearTimeout(lpT); lpT = 0; };
    e.addEventListener('touchstart', function (ev) {
      clearSwipe(e); lpCancel(); lpDone = false;
      if (ev.touches.length !== 1) { swAxis = 'v'; return; }   // 多指 (捏合等) 不接
      var t = ev.touches[0]; swx = t.clientX; swy = t.clientY; swAxis = '';
      // 从屏幕左缘起手 (iOS 边缘返回区 ≈20px) 是系统返回手势: 右滑 / 长按都不接管, 否则一次手势同时触发两件事
      if (swx < EDGE_BACK_PX) { swAxis = 'v'; return; }
      // 长按 = 操作菜单 (置顶 / 标记完成 / 标已读): 右滑露出按钮不可发现, 长按是移动端列表的通行入口; 没走动才算
      lpT = setTimeout(function () {
        lpT = 0;
        if (!openRowSheet(e)) return;
        lpDone = true; swFired = Date.now(); swAxis = 'v';
        try { if (navigator.vibrate) navigator.vibrate(10); } catch (x) { /* 无震动 */ }
      }, LONGPRESS_MS);
    }, { passive: true });
    // Android 长按会补发 contextmenu (原生菜单): 触屏上拦掉, 走上面的计时器; 桌面右键不动
    e.addEventListener('contextmenu', function (ev) { if (coarse()) ev.preventDefault(); });
    e.addEventListener('touchmove', function (ev) {
      if (swAxis === 'v') return;
      if (!ev.touches.length) return;
      var t = ev.touches[0], dx = t.clientX - swx, dy = t.clientY - swy;
      if (lpT && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) lpCancel();   // 手指走动 = 滑动 / 滚动, 不是长按
      if (!swAxis) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;       // 还没定方向, 等指头走一点
        swAxis = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
        if (swAxis === 'v') return;                              // 竖滑是滚列表, 不抢
      }
      if (ev.cancelable) ev.preventDefault();
      if (dx > 36) { clearSwipe(e); e.classList.add('swiped'); swFired = Date.now(); swAxis = 'v'; }
      else if (dx < -36) { e.classList.remove('swiped'); swFired = Date.now(); swAxis = 'v'; }
    }, { passive: false });
    e.addEventListener('touchend', function () { swAxis = ''; lpCancel(); if (lpDone) setTimeout(function () { lpDone = false; }, 700); }, { passive: true });   // 长按后浏览器可能不补 click (iOS): 吞 click 的标记只留一小会儿, 不留到下一次点击
    e.addEventListener('touchcancel', function () { swAxis = ''; lpCancel(); }, { passive: true });
    var dn = e.querySelector('[data-cdone]');
    if (dn) {
      var toggleDone = function (ev) {
        ev.stopPropagation(); ev.preventDefault();
        toggleChatDone(e.getAttribute('data-dkey') || e.getAttribute('data-room'));
        convsEl._html = '';
        renderList();
      };
      dn.onclick = toggleDone;
      dn.onkeydown = function (ev) { if (ev.key === 'Enter' || ev.key === ' ') toggleDone(ev); };
    }
    var pn = e.querySelector('[data-cpin]');
    if (pn && narrow() && coarse() && !lsGet('corps.hint.rowact')) {   // 只提示一次: 置顶 / 完成平时看不见, 靠长按 (或右滑) 进
      setTimeout(function () {   // 列表正在眼前才提示 (深链直接落在 room 里时不弹, 留到下次看到列表)
        if (typeof webToast !== 'function' || !appEl || appEl.classList.contains('reading') || lsGet('corps.hint.rowact')) return;
        lsSet('corps.hint.rowact', '1'); webToast('小提示: 长按列表项可置顶 / 标记完成');
      }, 800);
    }
    if (pn) {
      var togglePn = function (ev) {
        ev.stopPropagation(); ev.preventDefault();
        togglePin(e.getAttribute('data-room'));
        convsEl._html = '';
        renderList();
      };
      pn.onclick = togglePn;
      pn.onkeydown = function (ev) { if (ev.key === 'Enter' || ev.key === ' ') togglePn(ev); };
    }
    var f = e.querySelector('[data-tfold]');
    if (!f) return;
    var flip = function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      var tfk = f.getAttribute('data-tfold'), willOpen = f.getAttribute('data-open') !== '1';
      TG.fold[tfk] = willOpen ? 1 : 0;
      if (willOpen) tgEnsureRow(tfk, true);   // 展开才把下游行的详情拉下来
      tgSave((S.lordKeys || []).reduce(function (o, k) { o[k] = 1; return o; }, {}), tfk);
      convsEl._html = '';
      renderList();
    };
    f.onclick = flip;
    f.onkeydown = function (ev) { if (ev.key === 'Enter' || ev.key === ' ') flip(ev); };
  };
  var LIST_CHUNK = 16;   // 侧栏列表每块的行数 (≈ 一屏), 见 renderList 的 grp
  // 整张重建要保住滚动位置: 视口外的块按估算高度占位 (content-visibility), 按 scrollTop 像素复原会错位 ——
  // 记视口里第一行 (key + 离列表顶的距离), 重建后把同一行摆回原处。没滚动就什么都不读: 读几何会强制同步排版整张列表。
  var listAnchor = function (rl) {
    if (!rl || !rl.scrollTop) return null;
    var top = rl.getBoundingClientRect().top;
    var below = function (e) { return e.getBoundingClientRect().bottom > top; };
    // 先按块找 (视口外的块不排版, 对它的行量几何会逼它排版), 再在那一块里找行
    var g = Array.prototype.find.call(rl.querySelectorAll('.tg-c'), below);
    var row = g && Array.prototype.find.call(g.querySelectorAll('.ci[data-k]'), below);
    return { top: rl.scrollTop, k: row ? row.getAttribute('data-k') : '', dy: row ? row.getBoundingClientRect().top - top : 0 };
  };
  var restoreAnchor = function (rl, a) {
    if (!rl || !a) return;
    rl.scrollTop = a.top;
    var row = a.k && rl.querySelector('.ci[data-k="' + cssEsc(a.k) + '"]');
    if (!row) return;
    var seat = function () { if (row.isConnected) rl.scrollTop += row.getBoundingClientRect().top - rl.getBoundingClientRect().top - a.dy; };
    seat();
    // 新块要到下一帧才按视口决定排不排版, 视口附近的块换成真实高度后行会挪 (浏览器的滚动锚定不补这一下, 实测):
    // 块尺寸一变就再摆一次 (ResizeObserver 在排版后、绘制前回调, 不闪), 人自己滚了或过 1s 就撒手。
    if (typeof ResizeObserver !== 'function') return;
    var ro = new ResizeObserver(seat);
    var HANDS = ['wheel', 'pointerdown', 'keydown'];   // 人接手滚动的信号
    var stop = function () { ro.disconnect(); HANDS.forEach(function (t) { rl.removeEventListener(t, stop); }); };
    rl.querySelectorAll('.tg-c').forEach(function (c) { ro.observe(c); });
    HANDS.forEach(function (t) { rl.addEventListener(t, stop, { passive: true }); });
    setTimeout(stop, 1000);
  };
    var renderList = function () {
    loadServerPrefs();
    loadSideTree();
    var rooms = scopedRooms();
    var roots = TG.data ? tgRoots() : [];
    TG.cards = {};
    tgWalkCards({ roots: roots }, function (c) { if (c.key) TG.cards[c.key] = c; });
    var allTops = topsOf(roots, rooms);
    // 嵌套项的已完成标记 (键 <成员, room>): 带标记的下游从树里摘出, 平铺进「已完成」(与它的上游是否顶层 / 是否已完成无关)。
    var nestedDone = doneKidsOf(allTops.reduce(function (a, t) { return a.concat(t.kids); }, [])).map(function (k) { return Object.assign({}, k, { nested: true }); });
    var tops = allTops.map(function (t) { return t.kids.length ? Object.assign({}, t, { kids: cutDoneKids(t.kids) }) : t; });
    // 领地名册 (配色按它): 所有标了领主的节点的领地 + 这一批顶层的领主的领地。
    var names = {};
    (W.nodes || []).forEach(function (n) { if (n.steward) names[terrName(n)] = 1; });
    tops.forEach(function (t) { if (t.node) names[terrName(t.node)] = 1; });
    S.terrNames = Object.keys(names);
    var live = {};
    var mark = function (t) { live[t.key] = 1; t.kids.forEach(mark); };
    tops.forEach(mark); S.lordKeys = Object.keys(live);
    // 手工标记已完成的对话单独归一类: 不进其它筛选, 只在「已完成」里显示 (陈年与否不再区分, 新消息也不自动取消)。
    pruneDone();
    var doneTops = tops.filter(function (t) { return chatDone(doneKeyOf(t, true)); });
    var rest = tops.filter(function (t) { return !chatDone(doneKeyOf(t, true)); });
    // 「已完成」= 所有带标记的项 (顶层 + 嵌套), 按最近动静从新到旧。
    var doneAll = doneTops.concat(nestedDone).sort(function (a, b) { return lastAtOf(b) - lastAtOf(a); });
    // 陈年的对话不进「全部」「进行中」「卡住」的计数与主列表, 收在列表底的折叠条里; 已交代与陈年互斥。
    var stuck = function (t) { return t.st === 'run' && BK_STUCK.indexOf(t.bk) >= 0; };
    var fresh = rest.filter(function (t) { return t.st !== 'stale'; }), stale = rest.filter(function (t) { return t.st === 'stale'; });
    var cnt = { all: fresh.length, run: fresh.filter(function (t) { return t.st === 'run'; }).length, stuck: fresh.filter(stuck).length, completed: doneAll.length };
    var pred = { run: function (k) { return k.st === 'run'; }, stuck: function (k) { return BK_STUCK.indexOf(k.bk) >= 0 && k.st === 'run'; } };
    // 置顶区只在「全部」视图: 从 fresh 里抽出已置顶的顶层行, 按 pin.at 降序 (最近 pin 的在最前);
    // 未置顶的照旧按 lastAt desc / room id。已完成 / 陈年折叠的分桶不动。
    var pins = curPrefs().pin;
    var pinAt = function (t) { var p = pins[t.room]; return p ? Number(p.at) || 0 : 0; };
    var pinned = S.lf === 'all' ? fresh.filter(function (t) { return !!pins[t.room]; }).sort(function (a, b) {
      return pinAt(b) - pinAt(a) || lastAtOf(b) - lastAtOf(a) || (a.room < b.room ? 1 : a.room > b.room ? -1 : 0);
    }) : [];
    var unpinned = S.lf === 'all' ? fresh.filter(function (t) { return !pins[t.room]; }) : fresh;
    var shown = S.lf === 'completed' ? doneAll : S.lf === 'all' ? unpinned : fresh.filter(function (t) { return pred[S.lf](t); });
    // 露出来的顶层里, 根不在已加载页的对话: 按 room 补树 (筛选按树的状态判, 所以问的是整个 fresh, 不只是当前档命中的)。
    tgEnsureRooms(pinned.concat(fresh, S.staleOpen ? stale : [], S.lf === 'completed' ? doneTops : []).map(function (t) { return t.room; }));
    var its = {}, keys = [], meta = {}, collected = [];
    // 等待边 = 等待方 → 被等方, 都在侧栏里才画: 这一行自己在等同伴 (ownBk peer: 不在跑、派出的子活还开着) → 它展开着的、仍开着的成员行 (黄);
    // 等的是人 —— 它 chat_ask 的人 (人持有的子行) 或它 need 了的提问人 (askRowsOf 补的人行) —— 边是红的。
    // wb / me 见 treeGuides; 被等方折叠 / 不在树里 (审批卡、你) 不画线, 只留 title / data-await。
    var waitKind = function (t, k) {
      if (k.st !== 'run') return '';
      if (k.ask) return 'h';
      if (k.holder && k.holder.kind === 'human') return t.ownBk === 'peer' || t.ownBk === 'human' ? 'h' : '';
      return t.ownBk === 'peer' ? 'p' : '';
    };
    var rows = function (t, isTop, guides, wb, me) {
      var kids = t.kids.length && tgOpen(t) ? t.kids : [];
      var waited = kids.map(function (k) { return waitKind(t, k); });
      var worstFrom = function (i) { var ks = waited.slice(i); return ks.indexOf('h') >= 0 ? 'h' : ks.indexOf('p') >= 0 ? 'p' : ''; };
      collected.push({ t: t, isTop: isTop, guides: guides, wait: { wb: wb || [], up: (me && me.up) || '', self: (me && me.self) || '', stub: worstFrom(0) } });
      if (!kids.length) return [t];
      return [t].concat(kids.reduce(function (a, k, i) {
        return a.concat(rows(k, false, (guides || []).concat([i < kids.length - 1]), (wb || []).concat([worstFrom(i + 1)]), { up: worstFrom(i), self: waited[i] }));
      }, []));
    };
    var pinGroups = pinned.map(function (t) { return rows(t, true, []); });
    var groups = shown.map(function (t) { return rows(t, !t.nested, []); });
    // 陈年折叠条 (只在「全部」「进行中」下出): 展开后按同一种行画, 行置灰 (.st-stale)。
    var showStale = (S.lf === 'all' || S.lf === 'run') && stale.length > 0;
    var staleGroups = showStale && S.staleOpen ? stale.map(function (t) { return rows(t, true, []); }) : [];
    // 选中行的 key (与 syncListSel 同一口径: 开着的 room → 顶层行; 成员页 → S.selKey 匹配当前 role 的行, 否则第一行匹配的)。
    var selKey = '';
    if (!D.roomId) {
      var matchRole = function (t) { var role = (t.node && t.node.target) || ''; return !!role && !!D.role && isRoleId(role); };
      var hit = S.selKey ? collected.filter(function (x) { return x.t.key === S.selKey && matchRole(x.t); })[0] : null;
      var selRow = hit || collected.filter(function (x) { return matchRole(x.t); })[0];
      selKey = selRow ? selRow.t.key : '';
    }
    TG.rows = {}; S.unAcc = 0;
    // 当前 detail 已经展示的 room 视为看过 (推进游标), 这些 room 不再给任何 chat item 计未读。
    S.detailShown = detailShownRooms();
    Object.keys(S.detailShown).forEach(function (id) { markSeen(id); });
    collected.forEach(function (x) {
      TG.rows[x.t.key] = x.t;
      var isSel = D.roomId ? (x.isTop && x.t.room === D.roomId) : (x.t.key === selKey);
      its[x.t.key] = itemHTML(x.t, x.isTop, meta, isSel, x.guides, x.wait);
      keys.push(x.t.key);
    });
    S.unTotal = S.unAcc; setTitle();   // 页签标题带未读总数 (后台标签 / 桌面图标上也看得到)
    var staleBar = showStale ? '<button type="button" class="tg-stale" data-stale="1" aria-expanded="' + !!S.staleOpen + '" title="' + esc(BK.stale[2]) + '">' + (S.staleOpen ? '▾' : '▸') + ' 陈年 <b>' + stale.length + '</b></button>' : '';
    // 进展树按最新优先分页: 首屏取最靠前的 60 棵, 超出的给「加载更多」(每次按 offset 追下一页 60 棵, 不封顶)。
    var cut = TG.data && TG.total > TG.data.roots.length
      ? (TG.moreBusy
        ? '<div class="rv-foot tg-cut" aria-busy="true">' + TG.data.roots.length + '/' + TG.total + ', 加载中…</div>'
        : '<button type="button" class="rv-foot tg-cut" data-tgmore="1">' + TG.data.roots.length + '/' + TG.total + ', 加载更多</button>')
      : '';
    var NONE = '<div class="rv-none">这个范围里没有对话 —— 换个状态筛选看看。</div>';
    var wrap = function (item) {
      // 行按 LIST_CHUNK 一块 (.tg-c) 包起来: 块在视口外时不排版 (chat.css 的 content-visibility), 按行数 --n 估高度占位。
      // 一棵树可能挂着几百行 (home 群下的全部成员), 所以按块切而不是按组; 小组本身就是一块, 不多包一层。
      var chunk = function (rs) { return rs.map(function (t) { return item(t.key); }).join(''); };
      var grp = function (g) {
        if (g.length <= LIST_CHUNK) return '<div class="tg tg-c" style="--n:' + g.length + '">' + chunk(g) + '</div>';
        var cs = [];
        for (var i = 0; i < g.length; i += LIST_CHUNK) cs.push(g.slice(i, i + LIST_CHUNK));
        return '<div class="tg">' + cs.map(function (c) { return '<div class="tg-c" style="--n:' + c.length + '">' + chunk(c) + '</div>'; }).join('') + '</div>';
      };
      var pinHtml = pinGroups.length ? '<div class="rv-pinned" data-pinned="1">' + pinGroups.map(grp).join('') + '<div class="rv-pin-sep" aria-hidden="true"></div></div>' : '';
      return listFilter(cnt) + '<div class="rv-list">' + pinHtml + (groups.map(grp).join('') || (pinGroups.length ? '' : NONE)) + staleBar + staleGroups.map(grp).join('') + cut + '</div>';
    };
    var html = wrap(function (k) { return its[k]; });
    // 骨架 = 标题 / 开关 / 行的顺序, 条目内容留空: 骨架没变时只有个别条目的内容 (未读角标 / 预览 / 时间) 变了。
    var skel = wrap(function (k) { return '\u0001' + k + '\u0002'; });
    // 没变就不碰 DOM: 定时刷新会把列表的滚动与焦点蹭掉。
    if (convsEl._html !== html) {
      // 骨架没变就逐条比 (_html 被清空 = 「重新比一遍」, 不是「整张重建」): 详情 / 标记回包只改了几行的内容。
      if (convsEl._skel === skel && convsEl._its) {
        // 换视角时未读数跟着换, 但只波及几个行: 逐条换掉变了的, 不整张重建。
        keys.forEach(function (k) {
          if (convsEl._its[k] === its[k]) return;
          var el = convsEl.querySelector('.ci[data-k="' + cssEsc(k) + '"]');
          if (!el) return;
          el.outerHTML = its[k];
          var ne = convsEl.querySelector('.ci[data-k="' + cssEsc(k) + '"]');
          if (ne) bindRoomItem(ne);
        });
      } else {
        var anchor = listAnchor(convsEl.querySelector('.rv-list'));
        convsEl.innerHTML = html;
        restoreAnchor(convsEl.querySelector('.rv-list'), anchor);
        bindHead();
        convsEl.querySelectorAll('.ci').forEach(bindRoomItem);
      }
      convsEl._html = html; convsEl._skel = skel; convsEl._its = its;
    }
    S.selItems = meta; S.selOrder = keys;
    syncListSel();
    refreshDetailTitle();
  };
  var syncListSel = function () {
    var rows = Array.prototype.slice.call(convsEl.querySelectorAll('.ci'));
    var matches = function (e) { var r = e.getAttribute('data-role'); return !!r && !!D.role && isRoleId(r); };
    // 没选中 room = 在看某成员的全部记录: 高亮挂在被点的那一行 (S.selKey), 不是所有同成员的行。
    // 深链 / 刷新没有 selKey, 或残留的 selKey 已不属于当前 role (从图 / 搜索 / 链接跳来): 回落第一行匹配的 —— 永远只亮一行。
    var sel = S.selKey ? rows.filter(function (e) { return matches(e) && e.getAttribute('data-k') === S.selKey; })[0] : null;
    if (!sel) sel = rows.filter(matches)[0] || null;
    rows.forEach(function (e) {
      var top = e.classList.contains('top'), room = e.getAttribute('data-room');
      // 顶层同时认两种选中: 打开着它的 room (D.roomId), 或在看它那位领主 / 成员分身的全部记录 (S.selKey 那一行)。
      var on = D.roomId ? (top && room === D.roomId) : (e === sel);
      if (e.classList.contains('on') !== on) e.classList.toggle('on', on);
    });
  };
  // ── 侧栏宽度: 拖右缘调 (localStorage wz.sbw.list); 双击恢复默认; 窄屏不启用。
  // 「窄屏」唯一定义: 宽 ≤760, 或横屏手机 (矮 + 粗指针)。chat.css 里每处窄屏 @media (及其补集 min-width:761px) 必须写同一串。
  var NARROW_MQ = '(max-width: 760px), (max-height: 500px) and (pointer: coarse)';
  // MediaQueryList 的 matches 是活的: 建一次留着 (列表一画要问几百次, 每次 matchMedia 都重新解析查询串)。
  var narrowMql = null;
  var narrow = function () {
    if (!narrowMql && window.matchMedia) narrowMql = window.matchMedia(NARROW_MQ);
    return !!(narrowMql && narrowMql.matches);
  };
  // 主指针是粗指针 (手指): 软键盘的回车 = 换行, 发送只走「发送」钮 (桌面保持 Enter 发 / Shift+Enter 换行)。每次按键现判, 外接键盘 / 平板切换后不用重载。
  var coarse = function () { return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); };
  var SBW_MIN = 220, SBW_MAX = 0.7;
  var sbwKey = function () { return 'wz.sbw.list'; };
  var sbwClamp = function (w) { return Math.round(Math.max(SBW_MIN, Math.min(w, window.innerWidth * SBW_MAX))); };
  var sbwStored = function () { try { return Number(localStorage.getItem(sbwKey())) || 0; } catch (e) { return 0; } };
  var sideEl = document.querySelector('.side');
  var applySbw = function () {
    if (!sideEl) return;
    var w = sbwStored();
    sideEl.style.width = w && !narrow() ? sbwClamp(w) + 'px' : '';
  };
  if (sideEl && !sideEl.querySelector('.sb-rs')) {
    var rs = document.createElement('div');
    rs.className = 'sb-rs'; rs.title = '拖动调整宽度 · 双击恢复默认'; rs.setAttribute('role', 'separator'); rs.setAttribute('aria-orientation', 'vertical');
    sideEl.appendChild(rs);
    rs.onpointerdown = function (e) {
      if (narrow()) return;
      e.preventDefault();
      var x0 = e.clientX, w0 = sideEl.getBoundingClientRect().width;
      rs.setPointerCapture(e.pointerId); rs.classList.add('drag'); document.body.classList.add('sb-dragging');
      rs.onpointermove = function (ev) { sideEl.style.width = sbwClamp(w0 + ev.clientX - x0) + 'px'; };
      var done = function () {
        rs.onpointermove = rs.onpointerup = rs.onpointercancel = null;
        rs.classList.remove('drag'); document.body.classList.remove('sb-dragging');
        try { localStorage.setItem(sbwKey(), String(Math.round(sideEl.getBoundingClientRect().width))); } catch (er) { /* 无痕 */ }
      };
      rs.onpointerup = rs.onpointercancel = done;
    };
    rs.ondblclick = function () { try { localStorage.removeItem(sbwKey()); } catch (e) { /* 无痕 */ } applySbw(); };
    window.addEventListener('resize', applySbw);
  }
  var renderSide = function () {
    var app = $('#app');
    if (app) app.classList.add('side-list');
    applySbw();
    renderList();
    if (S.pane === 'graph') renderGraph();   // 图开着: 世界快照一到 (6s 一拍) 跟着增量刷新
  };

  // ── 右侧 ───────────────────────────────────────────────────────────
  var chip = function (text, cls) { return text ? '<span class="rv-chip' + (cls ? ' ' + cls : '') + '">' + esc(text) + '</span>' : ''; };
  var ST_CLS = { done: 'ok', passed: 'ok', canceled: 'warn', need: 'ask', progress: 'go', error: 'bad' };
  var KIND_TAG = { ask: '问', task: '派', reply: '答', file: '文件', 'join-req': '申请入群', system: '系统', trigger: '定时' };

  // ═══ duty 统一组件 (chat-workbench §4.5) ═══
  // 一件 duty 在哪儿出现都读这一张表: 状态词 / 图标字 / 颜色 (颜色在 chat.css 的 .du-pill.st-* 与 --st-* token, 与这里的状态键一一对应)。
  // 三种形态共用它: pill (列表行 · 成员行 · 派活行头 · 派活行下的账 chip), card (右栏事项 · 成员模式的欠 / 被欠), 交代卡 (消息流里的关账回复)。
  // 判据只用服务端已有字段: open / status / at / ball (球不在处理人手里: 处理人是人, 或处理人反问了提问方 → dutyBall)。不改账本。
  // 「逾期」只认服务端的 late (dutyFacts / DutyMark / 依赖图节点上, 口径 = daemon 催办: 看无动静时长, 子件血缘上的活动算数, 处理人忙着不算) ——
  // 前端不再按「开账多久」自己猜: 没有 late 就是「进行中」(蓝), 不画红框。
  var DU = {
    doing: { word: '进行中', hint: '球在处理人手里, 正在做' },
    wait: { word: '等', ico: 'person', hint: '球在人手里: 处理人是人, 或成员反问了人' },
    peer: { word: '等', ico: 'hourglass', hint: '球在同伴手里: 处理人反问了提问方, 等对方回话' },
    queue: { word: '排队中', hint: '前置 (after) 还没交代, 暂未轮到' },
    late: { word: '逾期', hint: '处理人这条账已久无动静 (按催办口径, 由服务端判定)' },
    ok: { word: '已交代', ic: '✓', hint: '处理人已 done 关账' },
    passed: { word: '无需答复', ic: '⊘', hint: '处理人以 passed 关账: 这件事无需答复 (不算交付)' },
    off: { word: '已取消', ic: '⊘', hint: '处理人以 canceled 关账' },
    // 一条 need (成员反问人) 自己的两态: 它在人名下开的账还开着 = 仍在等人 (琥珀); 人已回 (账已关) = 中性灰。duState 不产出它们, 由 needSt 按账本读。
    need: { word: '需要回复', ico: 'person', hint: '成员在等你回复这一条 (它在你名下开的账还开着)' },
    replied: { word: '已回复', hint: '你已经回复过这一条 (账已关)' },
  };
  // o = { open, status, at, late, ball: { who, name } | null }; 已关: canceled → off, passed → passed (无需答复, 单列不与已交代同词), 其余 → ok。球在人手里恒是 wait (逾期也不盖掉: 人才是要动的那个)。
  var duState = function (o) {
    if (!o.open) return o.status === 'canceled' ? 'off' : o.status === 'passed' ? 'passed' : 'ok';
    var b = o.ball;
    if (b && b.who && b.who.kind === 'human') return 'wait';
    if (o.blocked) return 'queue';
    if (o.late) return 'late';
    return b ? 'peer' : 'doing';
  };
  var duIsMe = function (b) { var k = viewerKey(); return !!(k && b && b.who && b.who.kind + ':' + b.who.id === k); };
  var duWord = function (st, o) {
    var b = o && o.ball, nm = b && b.name ? safeName(b.name) : '';
    if (st === 'wait') return o && (o.me || duIsMe(b)) ? '等你' : '等 ' + (nm || '人');
    if (st === 'peer') return '等 ' + (nm || '同伴');
    return DU[st].word;
  };
  // 状态词本体: 三种形态里同一状态的这一段文字必须一字不差 (dom 测试按 .du-w 比)。
  var duWordHTML = function (st, o) {
    return (DU[st].ico ? '<i class="du-ic ico-' + DU[st].ico + '" aria-hidden="true"></i>' : DU[st].ic ? '<i class="du-ic" aria-hidden="true">' + DU[st].ic + '</i>' : '') + '<b class="du-w">' + esc(duWord(st, o)) + '</b>';
  };
  // pill: opt.x = 词后的一小段补充 (谁 · 多久); opt.n = 件数; opt.cls = 额外 class; opt.attrs 给了就画成 button。
  var duPill = function (o, opt) {
    opt = opt || {};
    var st = o.st || duState(o), tag = opt.attrs ? 'button type="button"' : 'span';
    return '<' + tag + ' class="du-pill st-' + st + (opt.cls ? ' ' + opt.cls : '') + '" data-du="' + st + '" title="' + esc(opt.title || DU[st].hint) + '"' + (opt.attrs || '') + '>' +
      duWordHTML(st, o) + (opt.n ? '<em class="du-n">' + opt.n + '</em>' : '') + (opt.x ? '<span class="du-x">' + esc(opt.x) + '</span>' : '') + '</' + (opt.attrs ? 'button' : 'span') + '>';
  };
  // 数据源 → 统一模型: room 事项 (dutyFacts) / 派活行的标 (DutyMark) / 依赖图节点 (duOfNode) / 关账标 (CloseMark)。
  var duOfFact = function (d) { return { open: true, late: !!d.late, at: d.at, ball: d.ball || null, msg: d.msg, room: D.roomId, title: d.title || d.summary, askerName: d.askerName, holderName: d.holderName, holder: d.holder, kind: d.kind, seq: d.seq }; };
  var duOfClose = function (c, closeMsg, room) {
    return { open: false, status: c.status, at: c.at, closedAt: c.closedAt, msg: c.ask, closeMsg: closeMsg, room: room, title: c.title, askerName: c.askerName, holderName: c.holderName };
  };
  // 谁 → 谁: 跨 room 的卡 (成员模式) 把「对方」做成可点的名字 (换到 ta 的视角)。
  var duWho = function (o) {
    var nm = function (name, nid, self) {
      var t = esc(safeName(name || '?'));
      if (self) return '<span class="du-wh self">' + t + '</span>';
      return nid ? '<button type="button" class="du-wh" data-node="' + esc(nid) + '" title="看 ' + t + ' 的全部聊天记录">' + t + '</button>' : t;
    };
    // 成员右栏的账卡 (只有对方是「别人」): 当前成员已在名片上, 这里只写对方是谁, 不再「当前成员 → 对方」重复一遍。
    if (o.onlyOther) return nm(o.otherName, o.otherNid, o.otherSelf);
    return nm(o.askerName, o.askerNid) + ' <span class="du-arr">→</span> ' + nm(o.holderName, o.holderNid);
  };
  var duAge = function (o) { return o.open ? '已 ' + durText(srvNow() - o.at) : '用时 ' + durText((o.closedAt || o.at) - o.at); };
  // card: 标题 (点它 = 跳到派活那一行) · 状态 pill · 谁 → 谁 · 已多久; opt.room = 带上所在 room 名 (跨 room 的成员模式); 已关的另带一枚「交代」跳到关账行。
  // 标题与名字是各自的 button, 不嵌套: 卡片其余地方的点击由 bindDutyJumps 转给标题。
  var duCard = function (o, opt) {
    opt = opt || {};
    var st = duState(o), tip = (o.kind ? (DUTY_KIND[o.kind] || o.kind) + ' · ' : '') + (o.roomLabel ? o.roomLabel + ' · ' : '') + '点击定位到派活那一行';
    // 成员模式的账卡 (onlyOther): 具体 member 名放在事项前面, 冒号分隔, 名字与事项内联流动 (不左右分块); 不再展示 room 名 (它是 workspace 名)。
    // 标题用 span (button 在浏览器里恒为 inline-block, 接在名字后面会另起一行): 点击仍走 [data-jump-msg] 绑定。
    var main = o.onlyOther
      ? '<span class="du-main" role="button" tabindex="0" data-jump-msg="' + esc(o.msg) + '" data-jump-room="' + esc(o.room || '') + '" title="' + esc(tip) + '"><span class="du-t">' + (esc(o.title) || '<i>(无正文)</i>') + '</span></span>'
      : '<button type="button" class="du-main" data-jump-msg="' + esc(o.msg) + '" data-jump-room="' + esc(o.room || '') + '" title="' + esc(tip) + '"><span class="du-t">' + (esc(o.title) || '<i>(无正文)</i>') + '</span></button>';
    var head = o.onlyOther ? '<div class="du-hd">' + duWho(o) + '<span class="du-sep">：</span>' + main + '</div>' : main;
    var who = o.onlyOther ? '' : '<span class="du-who">' + duWho(o) + '</span>';
    return '<div class="du-card st-' + st + (o.isMe ? ' is-me' : '') + '" data-du-card="' + esc(o.msg) + '" data-du-holder="' + esc(o.holder ? o.holder.kind + ':' + o.holder.id : '') + '">' +
      '<div class="du-body">' +
        head +
        '<div class="du-m">' + duPill(o) + who + (opt.born && o.at ? '<span class="du-born" title="创建于 ' + esc(fmtDay(o.at)) + '">建于 ' + esc(fmtDay(o.at)) + '</span>' : '') + (o.open ? '<span class="du-age">' + esc(duAge(o)) + '</span>' : '') + '</div>' +
        (opt.room && o.roomLabel && !o.onlyOther ? '<span class="du-rm">' + esc(o.roomLabel) + '</span>' : '') +
      '</div>' + '</div>';
  };
  var dutyCardsHTML = function (list, opt) { return list.map(function (o) { return duCard(o, opt); }).join(''); };

  // ── 账的两端互指 + 过程摘要条 ──
  // 派活行说「开着 / 已交代」, 回复行说「交代了哪件事」: 数据是服务端从 duty 事实读出来挂在消息上的 (m.duties / m.closed), 不进账本。
  // 过程摘要 (m.dg) 是一行人话: 几次调用 / 改了哪些文件 / commit / 耗时 —— 收起态就看得出做了什么, 点开才是原始日志。
  var duOfMark = function (d) { return { open: d.open, late: !!d.late, status: d.status, at: d.at, closedAt: d.closedAt, ball: d.ball || null }; };
  var dutyTail = function (m, shown) {
    var out = '', ds = m.duties || [];
    var open = ds.filter(function (d) { return d.open; }), closed = ds.filter(function (d) { return !d.open; });
    var nm = function (d) { return safeName(d.holderName || '?'); };
    var now = srvNow();
    if (ds.length === 1) {
      var d = ds[0], o = duOfMark(d);
      var hide = !!(d.holder && shown && shown.who && shown.who.some(function (w) { return w && w.kind === d.holder.kind && w.id === d.holder.id; }))
        || !!(shown && shown.name && !(shown.who && shown.who.length) && nm(d) === shown.name);
      var ip = { cls: 'dt', x: (hide ? '' : nm(d) + ' · ') + duAge({ open: d.open, at: d.at, closedAt: d.closedAt }), title: (d.open ? '这条账还开着: ' : '这条账已关: ') + nm(d) + ' · ' + DU[duState(o)].hint };
      if (!d.open && d.closeMsg) {
        ip.cls = 'dt dt-jump';
        ip.title += ' · 点击跳到' + nm(d) + '交代的那一行';
        ip.attrs = ' data-qid="' + esc(d.closeMsg) + '" data-qroom="' + esc(m.room || '') + '"';
      }
      out += duPill(o, ip);
    } else if (ds.length > 1) {
      if (closed.length) out += duPill({ open: false, status: 'done' }, { cls: 'dt', x: closed.length + '/' + ds.length, title: closed.map(nm).join(', ') + ' 已交代' });
      if (open.length) {
        var oldest = Math.min.apply(null, open.map(function (d) { return d.at; }));
        var worst = open.map(duOfMark).sort(function (a, b) { return DU_RANK.indexOf(duState(a)) - DU_RANK.indexOf(duState(b)); })[0];
        out += duPill(Object.assign({}, worst, { at: oldest }), { cls: 'dt', x: open.slice(0, 2).map(nm).join(', ') + (open.length > 2 ? ' 等 ' + open.length + ' 人' : ''), title: open.map(nm).join(', ') + ' 还没交代' });
      }
    }
    (m.closed || []).forEach(function (c) {
      var o = duOfClose(c, m.id, m.room);
      out += duPill(o, { cls: 'dt dt-jump', x: (c.title ? clipText(c.title, 22) + ' · ' : '') + duAge(o), title: '关掉的是 ' + (c.askerName || '?') + ' 派的这件事 · 点击跳到派活那一行',
        attrs: ' data-qid="' + esc(c.ask) + '" data-qroom="' + esc(m.room || '') + '"' });
    });
    return out;
  };
  // 多个处理人时挑「最该被看到」的状态: 等人 → 逾期 → 等同伴 → 进行中。
  var DU_RANK = ['wait', 'late', 'peer', 'doing', 'queue', 'ok', 'passed', 'off'];
  var GEAR_SVG = '<svg class="rv-gear" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.6v1.8M8 12.6v1.8M1.6 8h1.8M12.6 8h1.8M3.5 3.5l1.3 1.3M11.2 11.2l1.3 1.3M12.5 3.5l-1.3 1.3M4.8 11.2l-1.3 1.3"/></svg>';
  // 过程块 = 当前 member 一段工具调用的背景 (与消息解耦): 按时刻插进消息流, 一段一块, 默认收起 (键 w:<turn>:<from>)。
  // 段 = 服务端按「写账本的调用」切开的时间窗 [from, to) (procWindowsOf); p = { turn, at (= from), to?, line, live?, room? }。
  // 点开取 /api/steps?turn&from&to —— 只有这一段; 别的成员的过程不画 (它们的话只是当前 member 收到的输入)。
  var winKey = function (p) { return 'w:' + p.turn + ':' + p.at; };
  var winProcHTML = function (p) {
    var key = winKey(p), open = !!IP.open[key], label = (p.line || '过程') + (p.at ? ' · ' + fmtClock(p.at) : '');
    return '<div class="rv-tproc rv-wproc' + (open ? ' open' : '') + (p.live ? ' live' : '') + '" data-ip="' + esc(key) + '" data-turn="' + esc(p.turn) + '" data-from="' + esc(String(p.at)) + '"' +
      (p.to !== undefined && p.to !== null ? ' data-to="' + esc(String(p.to)) + '"' : '') + (p.room ? ' data-hl-room="' + esc(p.room) + '"' : '') + '>' +
      '<button type="button" class="rv-tproc-bar" aria-expanded="' + (open ? 'true' : 'false') + '" title="' + esc((open ? '收起' : '展开') + '过程: ' + label) + '">' +
        (p.live ? '<span class="rv-tpb-live">进行中</span>' : '') +
        diffBtnHTML(p.turn, p.line) + '<span class="rv-tpb-dg">' + esc(label) + '</span><i class="rv-och" aria-hidden="true"></i></button>' +
      (open ? '<div class="rv-inproc" data-ip="' + esc(key) + '"></div>' : '') + '</div>';
  };
  // 过程块摘要里有 commit (activityLine 写成 `commit <sha> <sha>`) = 触发条里加一枚「diff」: 点它开 diff 弹层, 不展开 / 收起过程块 (捕获阶段截走)。
  var diffShasOf = function (line) {
    var m = /(?:^| )commit ((?:[0-9a-f]{7,40})(?: [0-9a-f]{7,40})*)(?: |$)/.exec(String(line || ''));
    return m ? m[1].split(' ') : [];
  };
  var diffBtnHTML = function (turn, line) {
    var shas = diffShasOf(line);
    return turn && shas.length ? '<span class="rv-tpb-diff" role="button" tabindex="0" data-diff-turn="' + esc(turn) + '" data-diff-sha="' + esc(shas.join(' ')) + '" title="看这段提交的 diff (' + esc(shas.join(', ')) + ')">diff</span>' : '';
  };
  // 过程块 → IP.open 的参数: 时间窗块带 from / to; 老的整轮块 (data-turns) 照旧按轮取。
  var blkOpt = function (blk) {
    var from = blk.getAttribute('data-from');
    if (from) { var to = blk.getAttribute('data-to'); return { turn: blk.getAttribute('data-turn') || '', from: Number(from), to: to ? Number(to) : undefined }; }
    var ts = (blk.getAttribute('data-turns') || '').split(',').filter(Boolean);
    return { turn: ts[0], turns: ts };
  };
  var isBlkKey = function (key) { return /^[tw]:/.test(key); };

  // 右栏头只管「这是哪个窗口」: detail = f(选中的 room, 当前 role)。
  //   只有 role   → 「<role 名> 的全部聊天记录」;
  //   选中 room   → room 名; 有 role 时同一行写成「room 名 × 👁 role 名」: × 夹在两者之间, 语义是「消除前者」(只清掉 room、保留 role), 淡色「👁 role 名」是视角的体现 (不另起副行);
  // 属于这个 role 的入口 (宪章 / 会话) 都在左上名片。取消选中 room 的入口: 这个 ×, 以及再点一次选中的 room (列表 / 图节点 / 图上的边)。
  var CLR_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  // 详情区标题: 选中了对话列表的 item = 用该 item 的标题「成员：summary」加粗显示, summary 可点进它对应的 room;
  // 没有选中条目 (列表没画 / 被筛掉 / 空态) 才回落到原来的 room 名 /「全部聊天记录」。
  var selectedListItem = function () {
    var meta = S.selItems || {}, order = S.selOrder || [], i, it;
    if (D.roomId) {
      var hit = S.selKey && meta[S.selKey];
      if (hit && hit.room === D.roomId) return hit;
      for (i = 0; i < order.length; i++) { it = meta[order[i]]; if (it && it.top && it.room === D.roomId) return it; }
      return null;
    }
    var sel = S.selKey && meta[S.selKey];
    if (sel && sel.role && isRoleId(sel.role)) return sel;
    for (i = 0; i < order.length; i++) { it = meta[order[i]]; if (it && it.role && isRoleId(it.role)) return it; }
    return null;
  };
  // roomOnly: chatdetail 展示的是 room 时只给 room 标题 (不带「成员：」前缀 —— 副行已经有成员头像与人数)。
  var itemTitleHTML = function (it, roomOnly) {
    var mem = roomOnly ? '' : it.mem;
    var ttl = (mem ? mem + '：' : '') + it.topic;
    return (mem ? '<span class="rv-ttl-mem" role="button" tabindex="0" data-member-only="' + esc(it.role || '') + '" title="' + esc('点击只选成员 ' + mem + ' (自动补全全部 rooms)') + '">' + esc(mem) + '</span><span class="rv-ttl-sep">：</span>' : '') +
      '<span class="rv-ttl-sum" role="button" tabindex="0" data-room-go="' + esc(it.room) + '" title="' + esc(ttl + ' · 点击进入对应的 room') + '">' + esc(it.topic) + '</span>';
  };
  var EDIT_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.3l2.5 2.5-7.9 7.9-3 .5.5-3z"/><path d="M9.6 3.9l2.5 2.5"/></svg>';
  // 改名对象: room 视图 = 当前 room; 组合视图 <member,[room]> = 标题上那个 room (S.memberRoom 的第一个 room);
  // 成员视图 (没选中 room) = 侧栏当前 chat item 携带的 room (selItemRoom, 与输入框的缺省落点同一口径), 没有就不给改名入口。
  var renameRoomId = function () {
    if (D.mode === 'room') return D.roomId || '';
    var mrm = S.memberRoom;
    if (mrm && mrm.role && mrm.rooms && mrm.rooms.length && (isRoleId(mrm.role) || D.role === mrm.role)) return canonRoom(mrm.rooms[0]);
    return memberView() ? selItemRoom() : '';
  };
  var roomEditBtn = function (rid) {
    var t = '改名: 点开输入新名字' + (D.mode === 'room' ? '' : ' (room「' + roomNameOf(roomById(rid), rid) + '」)');
    return '<button type="button" class="rv-ttl-edit" id="rv-ttl-edit" title="' + esc(t) + '" aria-label="改名">' + EDIT_SVG + '</button>';
  };
  // 成员 + room 组合 (<member, [room1, room2]>): 成员的全量记录为底, rooms 决定高亮哪些 room 的消息。
  // 只有 member (没有显式 room 组合) 时自动补全该成员的全部 room: 名册里在场的 room + 完整历史里出现过的 room。
  // 旧形态 { role, room } 仍兼容。标题 = 成员名：room1、room2 (每个 room 带与消息高亮同色的底色, 可点回该 room)。
  // 成员高亮固定色表: 一个 room 固定取一色 (按补全/传入顺序取模), 标题底色与消息高亮共用同一 RGB + 透明度。
  var HL_PALETTE = ['255, 196, 0', '64, 158, 255', '52, 199, 89', '175, 82, 222', '255, 120, 0', '255, 80, 140', '0, 188, 212', '244, 67, 54', '139, 195, 74', '121, 85, 255', '0, 150, 136', '161, 136, 127'];
  var HL_COLORS = HL_PALETTE.length;
  var hlRgb = function (idx) { return HL_PALETTE[((idx % HL_COLORS) + HL_COLORS) % HL_COLORS]; };
  // 选中某 room 时把 detail 列左分界线 (.side 的 border-right) 染成该 room 的 bar 色; 传空串恢复默认 var(--line)
  var syncHLSideBar = function (rgb) {
    if (!sideEl) return;
    if (rgb) sideEl.style.setProperty('--hl-side', rgb);
    else sideEl.style.removeProperty('--hl-side');
  };
  // 系统消息 (author.kind=system/daemon, by-sys 那类 / 系统通知行): 算「历史包含几个 room」时不算,
  // 免得多出一条系统提醒就把成员判成跨 room 或引入假 room。
  var hlSysAuthor = function (m) { return !!(m && m.author && (m.author.kind === 'system' || m.author.kind === 'daemon')); };
  var hlSysMsg = function (m) { return !!m && (hlSysAuthor(m) || m.kind === 'system'); };
  var hlSysFrom = function (f) { return !!f && typeof f.from === 'string' && /^system:/.test(f.from); };
  var hlSysRow = function (f) {
    if (!f) return false;
    if (f.kind === 'note' || f.kind === 'mark') return true;
    if (hlSysFrom(f)) return true;
    if (f.row && hlSysMsg(f.row)) return true;
    return false;
  };
  var memberAllRooms = function () {
    var out = [], seen = {};
    var add = function (id) {
      if (!id) return;
      var r = roomById(id);
      if (!r || seen[r.id]) return;
      seen[r.id] = 1; out.push(r.id);
    };
    // 相关 room: 名册里该成员在场的 room (顺序稳定, 不随历史分页变)
    (W.rooms || []).forEach(function (r) { if (roomHasRole(r, isRoleId)) add(r.id); });
    // 完整历史里出现过的 room (含账本行 / 过程块 / 气泡 / 流里的行); 系统消息不算
    (D.msgs || []).forEach(function (m) { if (m && m.room && !hlSysMsg(m)) add(m.room); });
    (D.streamOld || []).concat(D.stream || []).forEach(function (f) {
      if (!f || hlSysRow(f)) return;
      if (f.room) add(f.room);
      if (f.row && f.row.room && !hlSysMsg(f.row)) add(f.row.room);
      if (f.said) f.said.forEach(function (m) { if (m && m.room && !hlSysMsg(m)) add(m.room); });
    });
    return out;
  };
  var memberRoomState = function () {
    var m = S.memberRoom;
    if (m && m.role && !isRoleId(m.role) && D.role !== m.role) return null;
    var raw = m ? (m.rooms && m.rooms.length ? m.rooms : (m.room ? [m.room] : [])) : [];
    if (!raw.length) {
      if (D.mode !== 'wizard' || D.roomId) return null;
      raw = memberAllRooms();
    }
    if (!raw.length) return null;
    var out = [], labels = (m && m.labels) || {};
    raw.forEach(function (id) {
      var r = roomById(id);
      if (!r) return;
      if (out.some(function (x) { return x.roomId === r.id; })) return;
      // 从 chat item 点整行进组合时, 打开的这一项用 chat item 上展示的名字 (labels), 不用另一个来源的名字。
      // 例外: room 起过显式名 (title) 时 chat item 本来就显示它 —— 用实时的名字, 别让快照把之后的改名 (成员 / 别的标签页改的) 挡在旧名上。
      out.push({ roomId: r.id, roomName: (r.title ? '' : labels[r.id]) || roomNameOf(r, r.id) });
    });
    if (!out.length) return null;
    return { role: m ? m.role : D.role, rooms: out, roomId: out[0].roomId, roomName: out[0].roomName };
  };
  // 只有 member 的记录里同时包含多于一个 room 才高亮; 记录只有单个 room 时不高亮 (标题也不上底色)。
  // 注意按成员完整记录的 rooms 判 (memberAllRooms), 不是按本次选中的 rooms 数: <member,[room]> 选中一个 room 也应高亮该 room。
  var memberHLOff = function (mr) { return !mr || memberAllRooms().length <= 1; };
  // 当前被选中 (点击高亮区域进入过滤视图) 的 room id; '' = 未选中。选中态 = 只展示该 room 的消息内容 + 加深该 room 标题底色, 不改其他 room 的样式。
  var hlSelectedRoom = function (mr) {
    var sel = S.hlSel ? canonRoom(S.hlSel) : '';
    if (!sel || !mr || !mr.rooms.length) return '';
    return mr.rooms.some(function (x) { return x.roomId === sel; }) ? sel : '';
  };
  var memberRoomTitleHTML = function () {
    var mr = memberRoomState();
    if (!mr) return '';
    var hlOn = !memberHLOff(mr);
    var sel = hlOn ? hlSelectedRoom(mr) : '';
    var html = '<span class="rv-ttl-mem" role="button" tabindex="0" data-member-only="" title="' + esc('点击只选成员 ' + safeName(roleNodeName()) + ' (自动补全全部 rooms)') + '">' + esc(safeName(roleNodeName())) + '</span><span class="rv-ttl-sep">：</span>' +
      mr.rooms.map(function (rm, idx) {
        var cls = 'rv-ttl-sum' + (hlOn ? ' room-ttl-hl hl-c' + (idx % HL_COLORS) + (sel && rm.roomId === sel ? ' room-ttl-sel' : '') : '');
        var style = hlOn ? ' style="--hl-rgb:' + hlRgb(idx) + '"' : '';
        return '<span class="' + cls + '"' + style + ' role="button" tabindex="0" data-room-go="' + esc(rm.roomId) + '" title="' + esc('点击进入 ' + rm.roomName) + '">' + esc(rm.roomName) + '</span>';
      }).join('<span class="rv-ttl-sep">、</span>');
    // 组合视图 <member,[room]>: 标题上的 room name 旁保留改名入口 (改名对象 = 该 room); 成员视图 (无显式 room 组合) 维持原样。
    if (S.memberRoom && S.memberRoom.rooms && S.memberRoom.rooms.length) {
      var rid = renameRoomId();
      if (rid) html += roomEditBtn(rid);
    }
    return html;
  };
  var memberHLRooms = function () {
    if (D.mode !== 'wizard' || D.roomId) return null;
    var mr = memberRoomState();
    return memberHLOff(mr) ? null : mr.rooms;
  };
  var hlMotionOff = function () { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); };
  // 记录每个高亮块上次可见时的 rect: 取消过滤恢复显示时, 原被隐藏的块从屏幕上的旧位置做 FLIP 淡入回原位 (与选中时淡出层用同一份旧 rect)。
  var hlLastRects = typeof WeakMap === 'function' ? new WeakMap() : null;
  var hlElVisible = function (el) {
    if (!el || !el.getBoundingClientRect) return false;
    if (el.classList && el.classList.contains('hl-filter-off')) return false;
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    var b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0;
  };
  // 过滤/恢复前后让锚点 (点击的那条消息) 在视口里的 top 保持不变: 先清掉旧补偿, 再按差值调 scrollTop / 补 top/bottom spacer。
  var keepHLAnchor = function (anchor, oldTop) {
    if (!anchor || !thread || !inner) return;
    inner.style.paddingTop = '';
    inner.style.paddingBottom = '';
    var cur = anchor.getBoundingClientRect().top;
    var diff = oldTop - cur;
    if (diff > 0.5) {
      var up = Math.min(diff, thread.scrollTop);
      if (up > 0) thread.scrollTop -= up;
      diff -= up;
      if (diff > 0.5) inner.style.paddingTop = Math.ceil(diff) + 'px';
    } else if (diff < -0.5) {
      var need = -diff;
      var maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
      var missing = Math.max(0, thread.scrollTop + need - maxScroll);
      if (missing > 0.5) inner.style.paddingBottom = Math.ceil(missing) + 'px';
      thread.scrollTop += need;
    }
  };
  // 高亮块 / 分组输入区里「点到的是不是背景」的统一判定: 从点中元素往上走到 root, 路上任一层是内容就不是背景。
  // 内容 = 可交互 / 媒体元素 · 行内元素 (盒子即内容) · 自己画了底色 / 底图 / 边框 / 阴影的盒子 (气泡、卡片、胶囊) · 点在它自己的字上;
  // 其余是透明的排版容器 (rv-body / rv-hd / 行 flex …) —— 气泡左右的空白点中的就是它们, 算背景。不逐个列选择器。
  var HL_CONTENT_TAG = /^(a|button|input|textarea|select|option|label|summary|img|svg|video|audio|canvas|iframe)$/i;
  var HL_CONTENT_ROLE = /^(button|link|option|checkbox|radio|switch|tab|menuitem|textbox)$/;
  var hlPainted = function (cs) {
    if (cs.backgroundImage !== 'none' || cs.boxShadow !== 'none') return true;
    var bg = (cs.backgroundColor || '').match(/[\d.]+/g);
    if (bg && (bg.length < 4 || +bg[3] > 0)) return true;
    return ['Top', 'Right', 'Bottom', 'Left'].some(function (s) { return parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none'; });
  };
  var hlOnOwnText = function (el, x, y) {
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType !== 3 || !/\S/.test(n.nodeValue)) continue;
      var r = document.createRange(); r.selectNodeContents(n);
      var rs = r.getClientRects();
      for (var i = 0; i < rs.length; i++) if (x >= rs[i].left && x <= rs[i].right && y >= rs[i].top && y <= rs[i].bottom) return true;
    }
    return false;
  };
  var hlBlankHit = function (e, root) {
    var el = e.target;
    for (; el && el !== root; el = el.parentElement) {
      if (HL_CONTENT_TAG.test(el.tagName) || el.isContentEditable || HL_CONTENT_ROLE.test(el.getAttribute('role') || '')) return false;
      var cs = getComputedStyle(el);
      if (/^inline/.test(cs.display) || hlPainted(cs)) return false;
      if (el === e.target && hlOnOwnText(el, e.clientX, e.clientY)) return false;
    }
    return el === root && !String(window.getSelection() || '');
  };
  var toggleMemberHL = function (rid, anchorEl) {
    var rooms = memberHLRooms();
    if (!rooms || !rooms.length) return;   // 点击逻辑通用: 只要该块被高亮, 单 room 也进入过滤视图
    rid = canonRoom(rid);
    if (!rooms.some(function (r) { return r.roomId === rid; })) return;
    var anchor = anchorEl || null;
    var oldTop = anchor ? anchor.getBoundingClientRect().top : 0;
    var kids = (inner && inner.children) || [], before = [];
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      if (!el.getAttribute || !el.getAttribute('data-hl-room')) continue;
      var eb = el.getBoundingClientRect(), ev = hlElVisible(el);
      before.push({ el: el, vis: ev, rect: eb, old: hlLastRects ? hlLastRects.get(el) : null });
      if (ev && hlLastRects) hlLastRects.set(el, eb);
    }
    var reduce = hlMotionOff();
    S.hlSel = hlSelectedRoom({ rooms: rooms }) === rid ? '' : rid;
    if (S.hlSel) WEB.dest = { role: D.role, room: S.hlSel };   // 只看某个 room 时, 输入框也对着它 (webDest 仍按候选校验)
    // 过滤时被隐藏的其它 room 高亮块: 先克隆一份固定定位的淡出层 (真实块立刻 display:none, 剩余块照常 FLIP)。
    var leaving = [];
    if (!reduce && S.hlSel) {
      var tr0 = thread ? thread.getBoundingClientRect() : null;
      before.forEach(function (o) {
        if (!o.vis || !o.el.getAttribute) return;
        var raw = o.el.getAttribute('data-hl-room');
        if (!raw || canonRoom(raw) === S.hlSel) return;
        leaving.push({ rect: o.rect, clone: o.el.cloneNode(true), clip: tr0 });
      });
    }
    paintMemberHL();
    if (typeof refreshDetailTitle === 'function') refreshDetailTitle();
    keepHLAnchor(anchor, oldTop);
    leaving.forEach(function (g) {
      var gh = g.clone, r = g.rect, tr = g.clip;
      // 淡出层只画原块在 thread 可见区内的部分 (原块被滚动裁到标题栏后面的区域不再重画, 否则会盖住 chat detail 标题)。
      var vl = tr ? Math.max(r.left, tr.left) : r.left;
      var vt = tr ? Math.max(r.top, tr.top) : r.top;
      var vr = tr ? Math.min(r.right, tr.left + thread.clientWidth) : r.right;
      var vb = tr ? Math.min(r.bottom, tr.top + thread.clientHeight) : r.bottom;
      if (vr - vl <= 0.5 || vb - vt <= 0.5) return;
      if (gh.querySelectorAll) gh.querySelectorAll('[id]').forEach(function (x) { x.removeAttribute('id'); });
      gh.removeAttribute('id');
      gh.removeAttribute('data-id');
      gh.removeAttribute('data-hl-room');
      gh.setAttribute('aria-hidden', 'true');
      gh.style.cssText += ';position:absolute;left:' + (r.left - vl) + 'px;top:' + (r.top - vt) + 'px;width:' + r.width + 'px;height:' + r.height + 'px;margin:0;box-sizing:border-box;pointer-events:none;';
      var wrap = document.createElement('div');
      wrap.className = 'hl-ghost';
      wrap.setAttribute('aria-hidden', 'true');
      wrap.style.cssText = 'position:fixed;left:' + vl + 'px;top:' + vt + 'px;width:' + (vr - vl) + 'px;height:' + (vb - vt) + 'px;overflow:hidden;pointer-events:none;z-index:40;';
      wrap.appendChild(gh);
      document.body.appendChild(wrap);
      var drop = function () { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); };
      if (wrap.animate) {
        var an = wrap.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease-out', fill: 'forwards' });
        an.onfinish = drop;
      }
      setTimeout(drop, 500);
    });
    before.forEach(function (o) {
      var visNow = hlElVisible(o.el);
      if (!visNow) return;
      if (!o.vis) {
        if (reduce || !o.el.animate) return;
        var nrApp = o.el.getBoundingClientRect(), dxApp = 0, dyApp = 0;
        if (o.old) {
          dxApp = o.old.left - nrApp.left;
          dyApp = o.old.top - nrApp.top;
        }
        if (Math.abs(dxApp) > 0.5 || Math.abs(dyApp) > 0.5) {
          o.el.animate([{ opacity: 0, transform: 'translate(' + dxApp + 'px,' + dyApp + 'px)' }, { opacity: 1, transform: 'translate(0,0)' }],
            { duration: 240, easing: 'cubic-bezier(.2,.7,.2,1)' });
        } else {
          o.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
        }
        return;
      }
      var nr = o.el.getBoundingClientRect();
      var dx = o.rect.left - nr.left, dy = o.rect.top - nr.top;
      if (!reduce && (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) && o.el.animate) {
        o.el.animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'translate(0,0)' }],
          { duration: 240, easing: 'cubic-bezier(.2,.7,.2,1)' });
      }
    });
  };
  // detail 底部留白的染色 (rgb 串; '' = 不染)。挂在 .thread 上, 各视图共用 —— room 视图没有分组高亮, 进来要清掉 (否则沿用上一个成员视图的色带)。
  var setTailTint = function (rgb) {
    if (!thread || !thread.classList) return;
    thread.classList.toggle('tail-tint', !!rgb);
    if (rgb) thread.style.setProperty('--tail-rgb', rgb); else thread.style.removeProperty('--tail-rgb');
  };
  // 给当前时间轴里属于组合 rooms 的消息块挂高亮 class; 相邻同 room 的连成一片 (hl-cont-top / hl-cont-bot)。
  // 选中某 room 时: 只展示该 room 的消息块 (其余直接子块挂 hl-filter-off 隐藏), 不使用加深底色的选中态。
  // 系统消息 (data-hl-sys): 本身不计入 room / 不高亮; 若前后最近的非系统消息都是有高亮且同 room, 并入该 room 连续块 (data-hl-merged)。
  // 例外 data-hl-own (改名行): 属于自己的 room, 按该 room 上色 / 过滤, 与普通消息同等。
  var paintMemberHL = function () {
    var rooms = memberHLRooms(), map = {};
    if (rooms) rooms.forEach(function (r, i) { map[canonRoom(r.roomId)] = i; });
    var sel = hlSelectedRoom(rooms ? { rooms: rooms } : null);
    var selIdx = sel && map[sel] !== undefined ? map[sel] : -1;
    syncHLSideBar(selIdx >= 0 ? 'rgb(' + hlRgb(selIdx) + ')' : '');
    // 聚合过滤视图: 发送行只留发送人 (时间 / 状态等尾巴照旧), room 与收件人/去向整段隐藏 (CSS .hl-filtered .rv-rt-go)。
    if (inner && inner.classList) inner.classList.toggle('hl-filtered', !!sel);
    if (!sel && inner && inner.style && (inner.style.paddingTop || inner.style.paddingBottom)) { inner.style.paddingTop = ''; inner.style.paddingBottom = ''; }
    var kids = (inner && inner.children) || [], info = [];
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      var raw = el.getAttribute ? el.getAttribute('data-hl-room') : '';
      var rid = raw ? canonRoom(raw) : '';
      var sys = !!(el.getAttribute && el.getAttribute('data-hl-sys') && !el.getAttribute('data-hl-own'));
      var idx = (!sys && rid && map[rid] !== undefined) ? map[rid] : -1;
      info.push({ el: el, sys: sys, rid: sys ? '' : rid, idx: idx, merged: false });
    }
    for (var i = 0; i < info.length; i++) {
      if (!info[i].sys) continue;
      var pr = '';
      for (var p = i - 1; p >= 0; p--) {
        if (info[p].sys) continue;
        if (info[p].idx >= 0) pr = info[p].rid;
        break;   // 只认同侧最近的非系统消息; 它没高亮就没有同色邻居
      }
      if (!pr) continue;
      var nr = '';
      for (var n = i + 1; n < info.length; n++) {
        if (info[n].sys) continue;
        if (info[n].idx >= 0) nr = info[n].rid;
        break;
      }
      if (nr && nr === pr) { info[i].rid = pr; info[i].idx = map[pr]; info[i].merged = true; }
    }
    var prev = '', prevEl = null;
    for (var i = 0; i < info.length; i++) {
      var o = info[i], el = o.el;
      if (el.classList) {
        el.classList.remove('room-hl', 'hl-cont-top', 'hl-cont-bot', 'hl-filter-off', 'hl-selected');
        for (var c = 0; c < HL_COLORS; c++) el.classList.remove('hl-c' + c);
      }
      if (el.style) el.style.removeProperty('--hl-rgb');
      if (el.removeAttribute) el.removeAttribute('data-hl-merged');
      if (sel && o.rid !== sel) {
        el.classList.add('hl-filter-off');
        prev = ''; prevEl = null;
        continue;
      }
      if (o.idx < 0) { prev = ''; prevEl = null; continue; }
      el.classList.add('room-hl', 'hl-c' + (o.idx % HL_COLORS));
      if (sel) el.classList.add('hl-selected');
      if (el.style) el.style.setProperty('--hl-rgb', hlRgb(o.idx));
      if (o.sys && o.merged) el.setAttribute('data-hl-merged', o.rid);
      if (prev === o.rid) { el.classList.add('hl-cont-top'); if (prevEl) prevEl.classList.add('hl-cont-bot'); }
      prev = o.rid; prevEl = el;
    }
    // detail 底部留白跟着最后一条 (未被过滤掉的) 消息块的底色走: 它是高亮块且没处在选中态 (选中态块底色透明) 才染。
    var last = null;
    for (var j = info.length - 1; j >= 0 && !last; j--) if (!(info[j].el.classList && info[j].el.classList.contains('hl-filter-off'))) last = info[j];
    setTailTint(last && last.idx >= 0 && !sel ? hlRgb(last.idx) : '');
    if (webEl) syncComposer();   // 分组视图的缺省落点看时间轴最后一条消息: 正文画完再对一次 (落点 / 染色)
  };
  var detailTitle = function (plain, roomOnly) {
    var it = selectedListItem();
    // room 视图: 顶栏就是那个 room 的显示名 (选中条目的「话题」是成员 / duty 的标题, 不能盖掉 room 名,
    // 否则改了 room 名顶栏看着没变); 成员视图的子会话顶栏: 该 room 起过显式名 (title) 时话题也用它,
    // 否则子会话 chat detail 里改名只看得到 duty 标题、看着没生效。
    var html;
    if (it && !(D.mode === 'room' && roomOnly)) {
      var rm = D.mode !== 'room' && it.room ? roomById(it.room) : null;
      var shown = rm && rm.title ? Object.assign({}, it, { topic: roomNameOf(rm, it.topic) }) : it;
      html = itemTitleHTML(shown, roomOnly);
    } else html = plain;
    var rid = renameRoomId();
    return rid ? html + roomEditBtn(rid) : html;
  };
  // monitor (感知器) 判断入口: 只有本 room 有 monitor 时, 在标题旁显示一个 👁 按钮; 点开切到 monitor 判断 detail。
  var curRoomMonitor = function () {
    if (!D.roomId) return null;
    var r = D.room && D.room.id === D.roomId ? D.room : null;
    if (r && r.monitor) return r.monitor;
    var w = roomById(D.roomId);
    if (w && w.monitor) return w.monitor;
    // 兜底: 频道共享 monitor (服务端已给 channel 兄弟 room 归并; 老快照 / 缓存未含时从前端世界表里找同频道)。
    var ch = r && r.channel && r.channel.id ? r.channel.id : (w && w.channel && w.channel.id) || '';
    if (!ch) return null;
    var sib = (W.rooms || []).find(function (x) { return x.monitor && x.channel && x.channel.id === ch; });
    return (sib && sib.monitor) || null;
  };
  var monOpenOf = function (rid) { return !!(rid && S.monOpen && S.monOpen[rid]); };
  // 与标题旁改名铅笔同款的小 icon (同 13px 线描 / 同 stroke / 同 hover 底色)。
  var MON_EYE_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4z"/><circle cx="8" cy="8" r="1.7"/></svg>';
  var monBtnHTML = function () {
    var mo = curRoomMonitor(); if (!mo) return '';
    var on = monOpenOf(D.roomId);
    return '<button type="button" class="rv-ttl-mon' + (on ? ' on' : '') + '" id="rv-mon" aria-pressed="' + (on ? 'true' : 'false') + '" title="' + esc('monitor 判断 (' + (mo.name || 'monitor') + '): 只展示每一轮的输入与判决' + (on ? ' · 点击回到对话' : '')) + '" aria-label="monitor 判断">' + MON_EYE_SVG + '</button>';
  };
  var bindMonBtn = function (root) {
    var b = root && root.querySelector('#rv-mon'); if (!b) return;
    b.onclick = function (ev) {
      ev.stopPropagation(); if (!D.roomId) return;
      S.monOpen = S.monOpen || {};
      S.monOpen[D.roomId] = !S.monOpen[D.roomId];
      if (D.mode === 'room' && D.roomId) renderRoom();
    };
  };
  var monVerdictHTML = function (v) {
    if (!v) return '<div class="mon-out st-pending"><span class="mon-lbl">判决</span><div class="mon-vbox"><div class="mon-vline"><span class="mon-vmain st-none">未判 / 等待 monitor 判决</span></div></div></div>';
    var hasTo = !!(v.toNames && v.toNames.length);
    var main = hasTo
      ? '<span class="mon-vmain st-to">判给 <b>' + v.toNames.map(function (s) { return esc(s); }).join('、') + '</b></span>'
      : '<span class="mon-vmain st-none">判不回应</span>';
    var by = v.byDaemon ? '<span class="mon-vby st-daemon" title="不是 monitor 自己判的: 判决兜底由 daemon 代为落判决">daemon 兜底</span>' : '';
    return '<div class="mon-out ' + (hasTo ? 'st-to' : 'st-none') + '">' +
      '<span class="mon-lbl">判决</span>' +
      '<div class="mon-vbox"><div class="mon-vline">' + main + by + '<time title="' + esc(fmtDay(v.at)) + '">' + esc(fmtClock(v.at)) + '</time></div>' +
      (v.why ? '<div class="mon-why"><span class="mon-why-k">理由</span>' + esc(v.why) + '</div>' : '') +
      '</div></div>';
  };
  var monExtraHTML = function (xs) {
    return (xs || []).map(function (e) {
      var args = e.args ? ' <code>' + esc(e.args) + '</code>' : '';
      return '<details class="mon-extra" open><summary><span class="mon-extra-t">补充读取 · ' + esc(e.tool) + '</span>' + args + '</summary><pre class="mon-extra-b">' + esc(e.text || '') + '</pre></details>';
    }).join('');
  };
  // 一次性判决 (oneshot) 的附注: 模型 · 用时; 结局不是「判决已落」时写明为什么。
  var monOneShotMeta = function (o) {
    var bits = [o.model ? esc(o.model) : '', typeof o.ms === 'number' ? (o.ms / 1000).toFixed(1) + 's' : ''].filter(Boolean);
    return bits.length ? ' · ' + bits.join(' · ') : '';
  };
  var monOneShotOut = function (o) {
    var fail = o.outcome === 'verdict' ? '' : '<div class="mon-noraw">' + (o.outcome === 'host' ? '模型没给出可用判决, 已交 host' : '模型没给出可用判决, 那句已被判过 / 被新人话取代, 未代判') + (o.why ? ': ' + esc(o.why) : '') + '</div>';
    var out = o.output !== undefined
      ? '<details class="mon-extra" open><summary><span class="mon-extra-t">模型原样回复</span></summary><pre class="mon-extra-b">' + esc(o.output || '（空）') + '</pre></details>'
      : '';
    return out + fail;
  };
  // 没有输入记录时说清是哪种「没有」: daemon 兜底代判本来就没有 monitor 输入; 其余是记录过了 24h 详情窗口 (或判决早于留档)。
  var monNoRawText = function (x) {
    if (!x.verdict) return '尚未判决 — 只列出触发它的账本行。';
    if (x.verdict.byDaemon) return '这一轮由 daemon 兜底代判 (monitor 没给出判决), 没有 monitor 输入记录 — 只列出触发它的账本行。';
    return '没找到这一轮的判决输入记录 (留档只保留 24 小时, 或判于留档上线之前) — 只列出触发它的账本行。';
  };
  var monitorDetailHTML = function () {
    var mo = curRoomMonitor() || {};
    var rs = D.monitorRounds || [];
    var head = '<div class="mon-head"><span class="mon-head-ic" aria-hidden="true">👁</span>' +
      '<div class="mon-head-tx"><b>monitor 判断详情</b><span class="mon-head-sub">' + esc(mo.name || 'monitor') + ' · 只展示每一轮的输入与判决, 不展示工具调用过程' + (D.monitorShared ? ' · 本 room 暂无自身判决, 展示频道共享 monitor 的记录' : '') + '</span></div>' +
      '<span class="mon-head-tag">特殊视角</span></div>' +
      '<div class="mon-note">输入 = 一次性判决 (oneshot) 喂给模型的完整 prompt 原文与模型原样回复; 旧的常驻 pane 判决则是它这一轮收到的唤醒注入原文 + 额外读取的 room_read / read_channel / wizard_roster 回包 (宪章等固定系统提示每轮相同, 不重复列)。</div>';
    if (!rs.length && D.sideFor !== D.roomId) return '<div class="mon-detail">' + head + LOADING_HTML + '</div>';
    if (!rs.length) return '<div class="mon-detail">' + head + '<div class="mon-empty">还没有 monitor 判断记录 —— 本 room 里没点名的人话交给 monitor 判后, 每一轮的输入与判决会出现在这里。</div></div>';
    var cards = rs.map(function (x) {
      var kindW = x.kind === 'trigger' ? '触发' : '人话';
      var sub = x.kind === 'trigger' && x.sys ? x.sys : '';
      var extras = monExtraHTML(x.extraInputs);
      var inbox = x.wakeInput && x.oneshot
        ? '<div class="mon-inbody"><div class="mon-inh">一次性判决输入 <span>喂给模型的 prompt 原文' + monOneShotMeta(x.oneshot) + '</span></div><div class="mon-tx mon-raw">' + esc(x.wakeInput) + '</div>' + monOneShotOut(x.oneshot) + '</div>'
        : x.wakeInput
        ? '<div class="mon-inbody"><div class="mon-inh">实际注入原文 <span>monitor 这一轮看到的完整上下文</span></div><div class="mon-tx mon-raw">' + esc(x.wakeInput) + '</div>' + extras + '</div>'
        : '<div class="mon-inbody"><div class="mon-tx">' + esc(x.text || '（空）') + '</div><div class="mon-noraw">' + monNoRawText(x) + '</div>' + extras + '</div>';
      return '<article class="mon-round' + (x.verdict ? '' : ' pending') + '" data-round="' + esc(x.id) + '">' +
        '<div class="mon-rhead"><span class="mon-kind k-' + esc(x.kind) + '">' + kindW + (sub ? ' · ' + esc(sub) : '') + '</span>' +
        '<span class="mon-au">' + esc(safeName(x.authorName || '')) + '</span>' +
        (x.room && x.room !== D.roomId ? '<span class="mon-room" title="' + esc('这条输入来自 room ' + (x.roomLabel || x.room)) + '">' + esc(x.roomLabel || x.room) + '</span>' : '') +
        '<time title="' + esc(fmtDay(x.at)) + '">' + esc(fmtDay(x.at)) + '</time>' +
        (x.re && x.re !== x.id ? '<span class="mon-re" title="' + esc('这一轮重判人话 ' + x.re) + '">↩ 重判</span>' : '') + '</div>' +
        '<div class="mon-in"><span class="mon-lbl">输入</span>' + inbox + '</div>' +
        '<div class="mon-arrow" aria-hidden="true">↓</div>' +
        monVerdictHTML(x.verdict) + '</article>';
    }).join('');
    return '<div class="mon-detail">' + head + '<div class="mon-timeline">' + cards + '</div></div>';
  };
  // room 改名的提示 (点标题旁 ✎ 图标打开弹框直接改): 登录后任何可见 room 都能改, 不是 host 专属。
  var roomRenameHint = function (rid) {
    var which = D.mode === 'room' ? '本 room' : 'room「' + roomNameOf(roomById(rid), rid) + '」';
    return '改名：点标题旁的 ✎ 图标，输入新名字保存即可（改 ' + which + '）。名字写这个 room 在干什么，一句话（如「账单迁移 review」），最多 60 字，多余空白会合并；留空 = 清掉名字。改名会在这个 room 里由系统写一条改名消息。room 名只是显示别名，寻址仍用 id。';
  };
  var renameModal = null;
  var closeRenameModal = function () { if (renameModal) { renameModal.remove(); renameModal = null; } };
  // 改名成功后立即回写本地状态并重画 (不等下一次 /api/world: svr 整包构建要耗时, 30s 才推一次时更久):
  // 否则顶栏 / 侧栏 / 右栏房间名片会停在旧名。S.roomTitles 是短时覆盖表 (20s): 在途的旧 world / room 回包
  // 落下来时不让它把新名盖回去; 只按 TTL 过期 (不能按「值相同」清: 同一个 W.rooms 对象会被本地改名改过,
  // 下一拍 same 复用时会被误判成服务端确认而提前清掉覆盖)。
  // 把一个 room 对象 (W.rooms 条目 / D.room / roomCache 快照) 的 title 对齐改名覆盖表。
  var applyRoomTitleOverride = function (r) {
    if (!r || !r.id || !S.roomTitles) return;
    var x = S.roomTitles[r.id];
    if (!x) return;
    if (Date.now() - x.at > 20000) { delete S.roomTitles[r.id]; return; }
    r.title = x.name;
  };
  var applyRoomTitleOverrides = function () {
    (W.rooms || []).forEach(applyRoomTitleOverride);
  };
  // 发话后的侧栏 last (chatitem 的预览 / 时间 / 排序都读它): say 回包一到就用这一行改写, 不等下一拍 world (6s, 在途那发还是旧的就再等一拍)。
  // world 追上 (它的 last 不早于这一行) 或 20s 后作废; 换成新对象, 不改 world 分块缓存里的那份 (same:[rooms] 会原样补回它)。
  var lastCovers = function (have, mine) {
    return !!have && (have.seq && mine.seq ? have.seq >= mine.seq : (have.at || 0) >= mine.at);
  };
  var applyRoomLastOverrides = function () {
    var xs = S.roomLasts;
    if (!xs || !Object.keys(xs).length) return;
    W.rooms = (W.rooms || []).map(function (r) {
      var x = r && xs[r.id];
      if (!x) return r;
      if (Date.now() - x.set > 20000 || lastCovers(r.last, x.last)) { delete xs[r.id]; return r; }
      return Object.assign({}, r, { last: x.last });
    });
  };
  var setRoomLastLocal = function (rid, last) {
    S.roomLasts = S.roomLasts || {};
    var x = { last: last, set: Date.now() };
    [rid, canonRoom(rid)].forEach(function (id) { if (id) S.roomLasts[id] = x; });
    applyRoomLastOverrides();
    renderSide();
    // 账本对齐: 在途的 world 是发话前发出的, 等它落地再取一发新的。
    Promise.resolve(worldReq).then(function () { loadWorld(); });
  };
  // 我刚说的这一行在侧栏上的样子 (与服务端 buildRoomFact 的 last 同口径: 无正文的附件行 = 📎 文件名)。
  var myLast = function (body, text, files) {
    var who = WEB.me && WEB.me.who ? WEB.me.who : null;
    var preview = (text ? flatText(text) : files.length ? '📎 ' + files.map(function (f) { return f.name; }).join(', ') : '').slice(0, 80);
    return { seq: body.seq || 0, at: body.at || Date.now(), author: { kind: 'human', id: who ? who.id : '' }, authorName: who ? (who.name || who.id) : '', preview: preview };
  };
  var setRoomTitleLocal = function (rid, name) {
    var cid = canonRoom(rid), at = Date.now(), title = name || '';
    S.roomTitles = S.roomTitles || {};
    [rid, cid].forEach(function (id) { if (id) S.roomTitles[id] = { name: title, at: at }; });
    var match = function (r) { return r && (r.id === rid || r.id === cid); };
    (W.rooms || []).forEach(function (r) { if (match(r)) r.title = title; });
    if (match(D.room)) D.room = Object.assign({}, D.room, { title: title });
    // 组合视图 <member,[room]> 点击时记下的 chat item 名字快照 (memberRoomState 里优先于实时 room 名): 改名后必须丢掉, 否则顶栏停在旧名。
    if (S.memberRoom && S.memberRoom.labels) {
      S.memberRoom = Object.assign({}, S.memberRoom, { labels: Object.keys(S.memberRoom.labels).reduce(function (o, k) {
        if (!match({ id: k }) && canonRoom(k) !== cid) o[k] = S.memberRoom.labels[k];
        return o;
      }, {}) });
    }
    Object.keys(roomCache).forEach(function (k) {
      var x = roomCache[k];
      if (x && x.room && match(x.room)) roomCache[k] = Object.assign({}, x, { room: Object.assign({}, x.room, { title: title }) });
    });
    renderSide();
    if (D.mode === 'room' && D.roomId && (D.roomId === rid || D.roomId === cid)) {
      var st = scrollState(); renderRoom(); restore(st);
    } else if (D.mode === 'wizard') {
      renderWizard(true); rolebar(); refreshDetailTitle();
    } else {
      rolebar(); refreshDetailTitle();
    }
  };
  // 点改名: 弹框输入新名字, 直接 POST /api/web/room/rename (daemon 以系统身份在目标 room 写 name op + 改名消息)。
  // 不再预填消息发给 host / 当前成员: 嵌套子对话 / 子 room 里写不进目标 room 也不会建「自己 ↔ 成员」的 dm。
  var openRenameModal = function (rid) {
    if (!rid || renameModal) return;
    if (WEB.state !== 'authed' || !WEB.me) {
      if (WEB.state === 'anon') openLoginModal('改名需要先登录。在 IM 单聊里发 /chat 获取登录码。');
      else webToast('当前是只读视图，不能改名');
      return;
    }
    var rm = roomById(rid) || (rid === D.roomId ? D.room : null) || {};
    var shown = roomNameOf(roomById(rid), rid);
    var m = document.createElement('div');
    m.className = 'web-modal';
    m.innerHTML = '<div class="wm-card" role="dialog" aria-modal="true" aria-labelledby="wm-tr">' +
      '<h3 id="wm-tr">给 room 改名</h3>' +
      '<p class="wm-hint">' + esc(shown) + ' —— 名字写这个 room 在干什么，一句话（如「账单迁移 review」），最多 60 字，多余空白会合并；留空 = 清掉名字。改名会在这个 room 里由系统写一条改名消息。</p>' +
      '<input class="wm-in wm-plain" style="text-transform:none;letter-spacing:normal;font-family:inherit" type="text" maxlength="80" placeholder="新名字（留空 = 清除）" value="' + esc(rm.title || '') + '" aria-label="新名字" autocomplete="off" spellcheck="false">' +
      '<div class="wm-err" role="alert" hidden></div>' +
      '<div class="wm-btns"><button type="button" class="wm-cancel">取消</button><button type="button" class="wm-ok">保存</button></div></div>';
    document.body.appendChild(m);
    renameModal = m;
    var inp = m.querySelector('.wm-in'), ok = m.querySelector('.wm-ok'), errEl = m.querySelector('.wm-err'), busy = false, comp = false;
    var fail = function (t) { errEl.textContent = t || ''; errEl.hidden = !t; };
    var close = function () { if (renameModal === m) closeRenameModal(); };
    var submit = function () {
      if (busy) return;
      busy = true; ok.disabled = true; inp.readOnly = true; fail('');
      webCall('POST', 'api/web/room/rename', { room: rid, name: inp.value }).then(function (r) {
        if (r.body && r.body.ok) {
          close();
          webToast(r.body.name ? '已改名为「' + r.body.name + '」' : '已清掉名字');
          setRoomTitleLocal(rid, r.body.name || '');
          S.worldTag = null; S.worldSec = null;
          loadWorld();
          if (D.mode === 'room' && D.roomId === rid) loadRoom(rid, ROOM_PAGE, false, true);
          else if (D.mode === 'wizard' && !S.wizBusy) loadWizard(D.role, true, true);
          return;
        }
        busy = false; ok.disabled = false; inp.readOnly = false;
        fail(webReason(r)); inp.focus(); inp.select();
        if (r.status === 401 || r.status === 403) refreshMe();
      });
    };
    ok.onclick = submit;
    m.querySelector('.wm-cancel').onclick = close;
    m.addEventListener('mousedown', function (e) { if (e.target === m) close(); });
    inp.addEventListener('compositionstart', function () { comp = true; });
    inp.addEventListener('compositionend', function () { comp = false; });
    inp.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && !comp && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); }
    });
    setTimeout(function () { inp.focus(); inp.select(); }, 0);
  };
  var bindRoomEdit = function (root) {
    var eb = root && root.querySelector('#rv-ttl-edit'), hint = $('#rv-ttl-hint');
    if (!eb) return;
    // 说明框缺了就现补: 成员视图的改名对象 (selItemRoom) 要等列表 tree 回包才有, 首次画头时没有 icon 也就没插说明框, 回包后 refreshDetailTitle 只补 icon。
    // 以前这里缺 hint 直接 return, icon 在却没绑 handler, 点了没反应。
    if (!hint) {
      var tr = root.querySelector('.rv-trow');
      if (!tr) return;
      tr.insertAdjacentHTML('afterend', '<div class="rv-ttl-hint" id="rv-ttl-hint" hidden></div>');
      hint = $('#rv-ttl-hint');
    }
    eb.onclick = function (ev) {
      ev.stopPropagation(); hint.hidden = !hint.hidden; eb.classList.toggle('on', !hint.hidden);
      if (hint.hidden) return;
      // 目标 room 点开时才定 (成员视图里侧栏选中项会变), 说明也现算。
      var rid = renameRoomId();
      hint.textContent = roomRenameHint(rid);
      if (rid) openRenameModal(rid);
    };
  };
  var bindTitleLinks = function (root) {
    root.querySelectorAll('[data-room-go]').forEach(function (s) {
      var go = function (ev) {
        if (ev && ev.type === 'keydown') { if (ev.key !== 'Enter' && ev.key !== ' ') return; ev.preventDefault(); }
        var id = s.getAttribute('data-room-go');
        if (!id || D.roomId === id) return;
        goRoom(id);
      };
      s.onclick = go;
      s.onkeydown = go;
    });
    root.querySelectorAll('[data-member-only]').forEach(function (s) {
      var go = function (ev) {
        if (ev && ev.type === 'keydown') { if (ev.key !== 'Enter' && ev.key !== ' ') return; }
        if (ev) { ev.preventDefault(); ev.stopPropagation(); }
        openMemberOnly(s.getAttribute('data-member-only') || '');
      };
      s.onclick = go;
      s.onkeydown = go;
    });
  };
  // 列表条目数据变了 (tree 回包 / 摘要刷新) 只换标题文字, 不重画正文。
  var refreshDetailTitle = function () {
    if (inPane()) return;
    var el = chWho.querySelector('.rv-ttl');
    if (!el) return;
    var rr = roomById(D.roomId) || D.room || { id: D.roomId, kind: 'group', members: [], openDuties: 0 };
    var html = D.roomId ? detailTitle(esc(roomTitle(rr)), true) + monBtnHTML()
      : (memberRoomTitleHTML() || detailTitle(esc(roleNodeName()) + ' 的全部聊天记录'));
    if (el._html === html) return;
    el._html = html; el.innerHTML = html;
    bindTitleLinks(el);
    bindRoomEdit(chWho);
    bindMonBtn(chWho);
  };
  var header = function (title, sub, acts, clearRoomBtn, pov) {
    chWho.innerHTML = '<div class="rv-trow"><div class="rv-ttl">' + title + '</div>' +
      (clearRoomBtn ? '<button type="button" class="rv-clr" id="rv-clr" title="取消选择 room" aria-label="取消选择 room">' + CLR_SVG + '</button>' : '') + (pov || '') + '</div>' +
      (sub ? '<div class="rv-sub">' + sub + '</div>' : '');
    var ttlEl = chWho.querySelector('.rv-ttl');
    if (ttlEl) { ttlEl._html = title; bindTitleLinks(ttlEl); }
    bindRoomEdit(chWho);
    bindMonBtn(chWho);
    chActs.innerHTML = acts || '';
    var b = $('#rv-back'); if (b) b.onclick = function () { setPane('msgs'); };
    // 统计 / 我 面板: 窄屏副标题只占一行 (CSS 省略), 点一下展开全文 / 再点收起; 不绑别的视图的副标题 (里头可能有链接)。
    var subEl = isPanel(S.pane) ? chWho.querySelector('.rv-sub') : null;
    if (subEl) { subEl.classList.add('pane-sub'); subEl.onclick = function () { subEl.classList.toggle('open'); }; }
    var x = $('#rv-clr'); if (x) x.onclick = function () { if (D.roomId) toggleRoom(D.roomId); };
    syncComposer();   // web 输入区的显隐跟着「画的是哪个 room」走
  };
  var nodeNameOf = function (who) {
    if (!who) return '';
    for (var i = 0; i < D.members.length; i++) if (D.members[i].id === who.id) return D.members[i].name;
    return nodeOf(nodeIdOf(who)).name || who.id;
  };
  var viaText = function (m) {
    var via = { founder: '建群', invite: '被邀请', approve: '批准入群', mention: '被点名', spawn: '派生', transfer: '移交', inbound: '从聊天加入', migrate: '迁移' }[m.via] || m.via;
    return m.name + ' · ' + via + ' · ' + fmtDay(m.since) + (m.className ? ' · ' + m.className : '');
  };
  // 点开一个 room: 整页最右 (chat detail 右边) 多一列成员。
  // 只有 room 视图有成员表; 看某个 wizard 时整列收起, 把宽度还给 chat detail。
  // 每成员: 名字 · 角色 (领主冠 / 队长帽 / 人 / 成员) · 状态 (忙 / 闲 / 冷 / 等审批) ; 下一行 聪明度 · 最近发言;
  // 名下有「待交代」(= 本 room 账本里 chat_ask / 派活 / 人话开出、他还没 chat_reply done|passed|canceled 的 duty) 的挂一枚可展开的红标。
  // 窄屏 (见 NARROW_MQ) 没有第三列的位置: detail 头右侧一个「成员 N」入口, 把同一份 HTML 当底部抽屉铺出来。
  var GS_WORD = { working: '工作中', blocked: '等审批', idle: '空闲', starting: '启动中', asleep: '休眠' };
  var DUTY_KIND = { ask: '问', task: '派', human: '人话', need: '反问', 'join-req': '入群申请' };
  S.gsOpen = S.gsOpen || {}; S.gsNotice = S.gsNotice || {}; S.gsSheet = false;
  var memberKey = function (m) { return m.kind + ':' + m.id; };
  // 状态与图同口径 (stateOfNode); 名册还没到的占位节点没有 alive, 退回成员视图自带的 alive / busy。
  var memberState = function (m, nd) {
    if (m.kind === 'human') return '';
    if (nd && nd.alive !== undefined) return stateOfNode(nd);
    return m.busy ? 'working' : m.starting ? 'starting' : m.alive ? 'idle' : 'asleep';
  };
  var memberCold = function (m, nd) { return m.kind !== 'human' && !!nd && nd.alive !== undefined && coldOfNode(nd); };
  // 右栏正文只在内容真变了才重写 (4s / 6s 轮询来回重画同样的 HTML 不动 DOM: 事项里展开的折叠 / 滚动位置 / 悬停都不丢)。
  // 返回 true = 写了新 DOM, 调用方要重新挂监听。切到过程模式 / 面板收起时 _k 清空, 回来必写。
  var putBody = function (mode, html) {
    var k = mode + '\0' + html;
    if (gbody._k === k && gbody._mode === mode) return false;
    // 回复的 html 变了 (成员状态 / 「做」的摘要 / 事项状态) 时保住右栏滚动位置, 不把人拽回顶部。
    // 空栏 / 没滚动就不读写 scrollTop: 读写都会强制同步排版 (连同刚换的消息流), 开页这一拍能省几十 ms。
    var top = gbody.firstChild ? gbody.scrollTop : 0;
    gbody._k = k; gbody.innerHTML = html;
    if (top) gbody.scrollTop = top;
    return true;
  };
  // 「事项」段 = 与成员名片同一棵依赖树 (dagHTML): 范围 = 本 room 的 duty, for / after 沿线补室外上下文 (服务端 /api/room 的 graph, 画淡)。
  // 老 daemon 没有 graph 时, 用本 room 的 duty 事实合成一张无上下文的图 (for 指向本 room 里的 duty 就挂上), 渲染仍是同一份。
  var factGraph = function (facts) {
    var keyOf = {};
    facts.forEach(function (f) { keyOf[f.msg] = f.key || f.msg; });
    // 老 daemon 回落: 与服务端 dutyGraphOf 同一规则 (新的在上), dagHTML 按数组顺序画。
    return { after: [], total: facts.length, nodes: facts.slice().sort(function (a, b) { return (b.at || 0) - (a.at || 0) || (b.seq || 0) - (a.seq || 0); }).map(function (f) {
      var n = { id: f.key || f.msg, msg: f.msg, room: D.roomId, roomLabel: '', title: f.title || f.summary, kind: f.kind, at: f.at, open: true, ball: f.ball || null, late: !!f.late,
        holder: f.holderName || '', holderWho: f.holder || null, asker: f.askerName || '', askerWho: f.asker || { kind: 'system', id: '' }, focus: true };
      if (f['for'] && f['for'] !== f.msg && keyOf[f['for']]) n.parent = keyOf[f['for']];
      return n;
    }) };
  };
  var dutySectionHTML = function () {
    var g = D.roomGraph || factGraph(D.duties || []);
    if (!g || !g.nodes || !g.nodes.length) return '';   // 没有任何账时不画空分区 (成员段结束即止)
    return dagHTML(g, { id: 'cx-duties', clean: '没有未决事项' });
  };
  // 点卡 / 「交代」: 消息流滚到那一行并高亮 (jumpRow 同一条路径); 窄屏先收起 sheet。
  // 右栏在 .main 之外: 从这里发起的跳转要显式标成「从 detail 区发起」(S.fromMain), 才会压返回栈、顶栏才有「返回」。
  var bindDutyJumps = function () {
    gside.querySelectorAll('[data-jump-msg]').forEach(function (el) {
      el.onclick = function () { S.fromMain = true; setGsSheet(false, 'nav'); jumpRow({ id: el.getAttribute('data-jump-msg'), room: el.getAttribute('data-jump-room') || D.roomId }); };
      if (el.tagName !== 'BUTTON') el.onkeydown = function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); el.click(); } };
    });
    gside.querySelectorAll('button.du-wh[data-node]').forEach(function (el) {
      el.onclick = function () { S.fromMain = true; setGsSheet(false, 'nav'); goRole(el.getAttribute('data-node')); };
    });
    gside.querySelectorAll('.du-card').forEach(function (c) {
      c.onclick = function (e) { if (e.target.closest && e.target.closest('button, [data-jump-msg]')) return; var m = c.querySelector('.du-main'); if (m) m.click(); };
    });
  };
  // <group-break>: 成员栏 human / wizard 两组之间的分割线落在哪一行 (= 第一个 wizard 的下标); 两组有一组为空就没有分割线 (-1)。
  // 人在前、wizard 在后 (见排序), 所以只要首位是人、且后面有 wizard, 才有「两侧」。
  var groupBreak = function (ordered) {
    var firstWz = -1;
    ordered.forEach(function (m, i) { if (firstWz < 0 && m.kind !== 'human') firstWz = i; });
    return firstWz > 0 ? firstWz : -1;
  };
  // </group-break>
  // 「房间」模式的内容 (壳见 renderGraphSide): 公告 · 绑定 · 成员 (事项段是 P4)。
  var drawRoomPanel = function () {
    var duties = D.duties || [], byHolder = {};
    duties.forEach(function (d) { if (d.holder) (byHolder[d.holder.kind + ':' + d.holder.id] = byHolder[d.holder.kind + ':' + d.holder.id] || []).push(d); });
    var held = 0;
    // 排序: 人在前; wizard 按 host → 在干活 (忙 / 等审批) → 最近发言 → 名字。人与 wizard 之间一条细线分组, 不另写组标题。
    var wzRank = function (m) {
      var st = memberState(m, nodeOf(nodeIdOf({ kind: m.kind, id: m.id })));
      return (m.host ? 0 : 4) + (st === 'working' || st === 'blocked' ? 0 : 2);
    };
    var ordered = D.members.slice().sort(function (a, b) {
      if ((a.kind === 'human') !== (b.kind === 'human')) return a.kind === 'human' ? -1 : 1;
      if (a.kind === 'human') return (b.lastAt || 0) - (a.lastAt || 0) || (a.name < b.name ? -1 : 1);
      return wzRank(a) - wzRank(b) || (b.lastAt || 0) - (a.lastAt || 0) || (a.name < b.name ? -1 : 1);
    });
    var firstWz = groupBreak(ordered), curSel = curMember();
    var rows = ordered.map(function (m, idx) {
      // 成员视图里的 id 是 uid / userid; 点击 / 选中用的是节点 id (target / uid:… / human:…)。
      var nid = nodeIdOf({ kind: m.kind, id: m.id }), me = !!curSel && curSel({ kind: m.kind, id: m.id }), nd = nodeOf(nid), st = memberState(m, nd), cold = memberCold(m, nd);
      var mine = byHolder[memberKey(m)] || [];
      held += mine.length;
      var cls = 'gs-mem ' + m.kind + (m.busy ? ' busy' : m.alive ? ' alive' : '') + (m.host ? ' host' : '') + (me ? ' me' : '') + (m.gone ? ' gone' : '');
      // 一行: 头像 · 全名 (+ 视角 / host / lead 小标) · 状态词 (带状态色点) · 最近发言。档位 / 后端 / 入群方式进 tooltip; 只留「待交代」小标, 不再放「名片」「对话」按钮。
      var badges = gearBadge(nd.steward, m.host, nd.lead);
      var stWord = st ? (ST_WORD[st] || '') + (cold ? ' · ' + COLD_WORD : '') : '';
      var tip = [stWord, smartsTip(nd)].filter(Boolean).join(' · ');
      var tipAll = viaText(m) + (tip ? '\n' + tip : '') + (me ? '\n本 room 当前成员' : '');
      var lead = avatarHTML({ kind: m.kind }, m.name, nid, 'sm');
      var stLine = m.kind === 'human' ? '<span class="gs-sw human">人</span>' : '<span class="gs-sw st-' + esc(st || 'idle') + (cold ? ' cold' : '') + '"><i></i>' + esc(GS_WORD[st] || '') + '</span>';
      var ago = '<span class="gs-ago' + (m.lastAt ? '' : ' none') + '" data-node="' + esc(nid) + '" title="' + (m.lastAt ? '本 room 最近一条发言: ' + esc(fmtDay(m.lastAt)) : '还没发言') + '">' + (m.lastAt ? esc(fmtAgo(m.lastAt).replace(' ', '')) : '') + '</span>';
      var worst = mine.map(duOfFact).sort(function (a, b) { return DU_RANK.indexOf(duState(a)) - DU_RANK.indexOf(duState(b)); })[0];
      var due = mine.length ? duPill(worst, { cls: 'gs-due', n: mine.length, title: '本 room 里开给 ta、ta 还没交代的 duty ' + mine.length + ' 件 · 点击在事项里找到它们', attrs: ' data-due="' + esc(memberKey(m)) + '"' }) : '';
      return '<div class="gs-item' + (idx === firstWz ? ' grp' : '') + '">' +
        '<div class="gs-row"><button class="' + cls + '" data-node="' + esc(nid) + '" title="' + esc(tipAll) + '">' + lead +
        '<span class="gs-tx"><span class="gs-l1"><span class="nm">' + esc(m.name) + (m.foreign ? ' ↗' : '') + '</span>' + badges + stLine + ago + '</span></span></button>' +
        (due ? '<span class="gs-acts">' + due + '</span>' : '') + '</div></div>';
    }).join('');
    var orphan = duties.length - held;
    // 群公告 (host / 人 /notice 写的): 默认最多两行, 点开展开全文; 空的不显示。
    var rf = roomById(D.roomId), notice = String((D.room && D.room.notice) || (rf && rf.notice) || '').trim();
    var noticeOpen = !!S.gsNotice[D.roomId];
    // 绑定 (multi-source-binding): 本 room 承载的副源 (群 / 频道帖)。解绑后账本不再折出它们, 这里自然消失。
    var srcs = (D.room && D.room.sources) || (rf && rf.sources) || [];
    var srcEl = srcs.length ? '<div class="gs-srcs" title="本 room 绑定的信息源: 它们的消息落这本账, 回话按源回出去">' +
      '<span class="gs-sbt">绑定 ' + srcs.length + '</span>' +
      srcs.map(function (s) {
        var post = s.kind === 'post', known = !!roomById(s.id), tag = known ? 'button' : 'span';
        return '<' + tag + (known ? ' type="button"' : '') + ' class="gs-src' + (post ? ' post' : '') + '"' + (known ? ' data-src-room="' + esc(s.id) + '"' : '') +
          ' title="' + esc((post ? '频道帖' : '群') + ' · ' + s.id + (known ? ' · 点击打开' : '')) + '">' +
          (post ? '📝' : '💬') + ' ' + esc(s.name) + '</' + tag + '>';
      }).join('') + '</div>' : '';
    var noticeEl = notice ? '<button type="button" class="gs-notice' + (noticeOpen ? ' on' : '') + '" id="gs-notice" aria-expanded="' + (noticeOpen ? 'true' : 'false') + '" title="群公告 · 点击' + (noticeOpen ? '收起' : '展开全文') + '"><span class="gs-np">📌</span><span class="gs-nt">' + esc(notice) + '</span></button>' : '';
    // 窄屏抽屉: 「成员 / 依赖」两个页签 (顶栏 sticky, CSS 只在窄屏显示它并按 data-gtab 收起另一段) —— 依赖不再被 N 行成员挤到屏幕下半截。
    // 缺省页签: 有开着的事就落在「依赖」, 否则「成员」; 人点过一次后按人的选择 (S.gsTab)。
    var gtab = S.gsTab || (duties.length ? 'duties' : 'members');
    if (gtab === 'duties' && !duties.length) gtab = 'members';   // S.gsTab 跨 room 记忆: 选过「依赖」后进了没有 duty 的 room, 不能落在空白页签上
    var tabsEl = '<div class="gs-tabs" role="tablist" aria-label="抽屉内容">' + [['members', '成员', D.members.length], ['duties', '依赖', duties.length]].map(function (t) {
      return '<button type="button" role="tab" class="gs-tab' + (gtab === t[0] ? ' on' : '') + '" data-gstab="' + t[0] + '" aria-selected="' + (gtab === t[0]) + '">' + t[1] + ' <b>' + t[2] + '</b></button>';
    }).join('') + '</div>';
    // 自上而下: 成员 → 事项 (依赖) → 公告 / 绑定 (低频, 在底部)。不再画「房间」标题行。
    var html = tabsEl + '<div class="cx-sec cx-members"><h3 class="cx-sh">成员 <b>' + D.members.length + '</b></h3><div class="gs-list">' + rows + '</div>' +
      (orphan > 0 ? '<div class="gs-meta"><span>另有 ' + orphan + ' 条在已离开的成员名下</span></div>' : '') + '</div>' +
      dutySectionHTML() +
      ((noticeEl || srcEl) ? '<div class="cx-sec cx-foot">' + noticeEl + srcEl + '</div>' : '');
    gbody.setAttribute('data-gtab', gtab);
    if (putBody('room', html)) {
      gside.querySelectorAll('[data-gstab]').forEach(function (b) { b.onclick = function () { S.gsTab = b.getAttribute('data-gstab'); renderGraphSide(); gbody.scrollTop = 0; }; });
      gside.querySelectorAll('[data-node]').forEach(function (el) {
        el.onclick = function () {
          setGsSheet(false, 'nav');
          var nid = el.getAttribute('data-node');
          // room 里点成员: 按「只有 member」打开该成员的全量记录 (离开 room, 不再带来源 room; 视图自动补全其全部 rooms 高亮)。
          if (D.roomId && el.closest && el.closest('.gs-mem')) { openMember(nid); return; }
          goRole(nid);
        };
      });
      gside.querySelectorAll('[data-due]').forEach(function (el) {
        el.onclick = function () {
          var k = el.getAttribute('data-due'), cards = gside.querySelectorAll('.du-card[data-du-holder="' + cssEsc(k) + '"]');
          if (!cards.length) return;
          cards[0].scrollIntoView({ block: 'nearest' });
          cards.forEach(function (c) { c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash'); });
        };
      });
      bindDutyJumps();
      gside.querySelectorAll('[data-dagf]').forEach(function (b) { b.onclick = function () { setDagF(b.getAttribute('data-dagf')); }; });
      gside.querySelectorAll('[data-src-room]').forEach(function (el) { el.onclick = function () { setGsSheet(false, 'nav'); goRoom(el.getAttribute('data-src-room')); }; });
      var gn = $('#gs-notice'); if (gn) gn.onclick = function () { S.gsNotice[D.roomId] = !S.gsNotice[D.roomId]; renderGraphSide(); };
    }
    return '';
  };
  // ═══ 右栏 = 上下文面板的壳 (chat-workbench §4.4) ═══════════════════════════
  // 两种模式共用一个壳: 房间 (选中了 room) · 成员 (没选 room、聚焦一位 wizard)。工具调用 (过程) 不在这里: 只在 chat detail 的消息流里内联展开 (见下方 IP)。
  // 壳的规矩: 收起 / 展开共用标题栏右侧的把手 (#cx-handle, 侧栏边缘小按钮; 带未决事项数), 头部 bar 里不另放收起按钮; 收起态记 localStorage; 窄屏 = 全屏 sheet (S.gsSheet)。
  var CX_KEY = 'corps.role.ctxCollapsed';
  var lsGet = function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } };
  var lsSet = function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式 */ } };
  // 右栏 (房间 / 成员) 默认展开; 收起一次后记住人的选择 (`corps.role.ctxCollapsed = 1`)。把手上带未决数。
  S.cx = { collapsed: lsGet(CX_KEY) === '1', scroll: {} };
  var gbody = $('#cx-body'), ghead = $('#cx-head'), ghandle = $('#cx-handle');
  var ctxMode = function () {
    if (inPane()) return '';
    if (D.roomId && (D.members || []).length) return 'room';
    if (!D.roomId && D.role && D.wizard && D.cardRole === D.role && !/^human:/.test(D.role)) return 'member';
    return '';
  };
  // 成员依赖图里它手上 / 它派出的开着的账: focus = 它持有; 不是 focus 也不是 ctx = 它派出的 (duty-graph.ts); ctx 只是沿 for 补进来的上下文, 不算。
  var memberOpen = function () { return ((D.graph && D.graph.nodes) || []).filter(function (n) { return n.open && !n.ghost && (n.focus || !n.ctx); }); };
  // 把手上的数: 房间 = 本 room 开着的 duty; 成员 = 依赖图里它手上 + 派出的开着的账。
  var ctxCount = function (mode) {
    if (mode === 'room') return (D.duties || []).length;
    return mode === 'member' ? memberOpen().length : 0;
  };
  var CX_TITLE = { room: '房间', member: '成员' };
  // 「成员」模式 (chat-workbench §4.4): 不重复左上名片 (名片只留一行, 详情在名片的展开态) —— 这里只画它的依赖图 (名片的 graph, 跨 room)。
  // 不再渲染「正在做什么 / 此刻空闲」那张状态卡 (线程底部与过程气泡里的「正在」仍保留)。
  // ── 右栏的 duty 依赖图 = 一棵缩进的卡片树 (桌面 / 窄屏同一套) ──
  // 只有一个概念: 「A 依赖 B = A 要等 B 做完」。子卡 = 它依赖的 duty (for 派出去的子件, 缩进一级带竖线); after 前置列在卡下面一行「↳ 等 …」(点一行跳过去)。
  // 根 (最上) 写一行「来自 <提问者>」; 看不到的上层 (view-scope 外) 只写一行灰字「不可见的上层」。当前成员自己持有的 duty 轻微高亮, 别人的账淡一档。
  // 数据 = 名片 graph (服务端 dutyGraphOf, 已按 view-scope 裁过): nodes 每条 duty 带 parent = for 父 (看不见 = ghost), after = 横向前置 (from 要等 to)。
  // 两个 tab: 「全部」(默认) 含近 7 天已交代; 「进行中」= 开着的 + 通向它们的路径上的已关祖先 (不然断成孤点)。
  // tab 选择记 localStorage (`corps.role.dagFilter` = all | open)，刷新/重开 rolepage 后保持上次选的 tab; 缺省/非法回落 all (老存 open 仍认)。
  var DAGF_KEY = 'corps.role.dagFilter';
  var dagFSaved = lsGet(DAGF_KEY);
  // 窄屏 (手机) 没人选过时默认「进行中」: 抽屉一屏装不下 60 张, 已交代的占掉大半; 选过一次就按人的选择。
  S.dagF = dagFSaved === 'all' || dagFSaved === 'open' ? dagFSaved : narrow() ? 'open' : 'all';
  var setDagF = function (f) { S.dagF = f === 'open' ? 'open' : 'all'; lsSet(DAGF_KEY, S.dagF); renderGraphSide(); };
  var dagVisible = function (g, mode) {
    var nodes = g.nodes || [], byId = {};
    nodes.forEach(function (n) { byId[n.id] = n; });
    if (mode !== 'open') return nodes;
    var keep = {};
    nodes.forEach(function (n) {
      if (!n.open || n.ghost) return;
      for (var c = n, i = 0; c && !keep[c.id] && i < 100; c = byId[c.parent], i++) keep[c.id] = true;
    });
    return nodes.filter(function (n) { return keep[n.id]; });
  };
  var duOfNode = function (n, self) {
    var nid = !self && n.holderWho ? nodeIdOf(n.holderWho) : '';
    var cur = curMember();
    var isMe = !!cur && !!n.holderWho && cur(n.holderWho);
    return { open: n.open, late: !!n.late, blocked: !!n.blocked, status: n.status, at: n.at, closedAt: n.closedAt, closeMsg: n.closeMsg, ball: n.ball || null, holder: n.holderWho, msg: n.msg, room: n.room, roomLabel: n.roomLabel, title: n.title, kind: n.kind,
      askerName: n.asker, holderName: n.holder, onlyOther: true, otherName: n.holder, otherNid: nid, otherSelf: !!self, isMe: isMe, down: [], after: [] };
  };
  var dagHTML = function (g, opt) {
    opt = opt || {};
    var all = (g.nodes || []).filter(function (n) { return !n.ghost; }), open = all.filter(function (n) { return n.open; });
    var nodes = dagVisible(g, S.dagF), byId = {}, kids = {}, roots = [], pre = {}, seen = {};
    nodes.forEach(function (n) { byId[n.id] = n; kids[n.id] = []; });
    // 根 / 兄弟的顺序 = g.nodes 的数组顺序 (服务端 dutyGraphOf 已排好: 新的在上), 这里不再排。
    nodes.forEach(function (n) { if (n.parent && byId[n.parent]) kids[n.parent].push(n); else roots.push(n); });
    // 窄屏一屏只装得下几张卡: 子树里有「我」持有的账的根排前面 (分区, 各自保持服务端顺序); 成员面板 (self) 里全是它自己的账, 不动。
    var cur = narrow() && !opt.self ? curMember() : null;
    if (cur) {
      var hasMine = function (n, depth) { return !!n && depth < 20 && ((!n.ghost && !!n.holderWho && cur(n.holderWho)) || (kids[n.id] || []).some(function (c) { return hasMine(c, depth + 1); })); };
      roots = roots.filter(function (r) { return hasMine(r, 0); }).concat(roots.filter(function (r) { return !hasMine(r, 0); }));
    }
    // 前置: 已经是它的子卡的不再重复列
    (g.after || []).forEach(function (e) {
      var a = byId[e.from], b = byId[e.to];
      if (a && b && b.parent !== a.id) (pre[a.id] = pre[a.id] || []).push(b);
    });
    var seg = '<span class="dag-seg" role="group" aria-label="筛选">' + [['all', '全部', all.length], ['open', '进行中', open.length]].map(function (f) {
      return '<button type="button" class="' + (S.dagF === f[0] ? 'on' : '') + '" data-dagf="' + f[0] + '" aria-pressed="' + (S.dagF === f[0]) + '">' + f[1] + ' <b>' + f[2] + '</b></button>';
    }).join('') + '</span>';
    var hd = '<h3 class="cx-sh" title="依赖图: 一件事依赖的事缩进在它下面, 要等它们做完">依赖' + seg + '</h3>';
    var sec = '<div class="cx-sec"' + (opt.id ? ' id="' + opt.id + '"' : '') + '>';
    if (!nodes.length) return sec + hd + '<p class="dg-empty">' + (S.dagF === 'open' ? opt.clean || '手上没有未交代的事' : '近 7 天没有账') + '</p></div>';
    var item = function (n, top) {
      if (seen[n.id]) return '';
      seen[n.id] = 1;
      var sub = kids[n.id].map(function (c) { return item(c, false); }).join('');
      if (n.ghost) return '<div class="dg-i"><p class="dg-gh" title="这条账的上层在你看不到的 room 里 (内容不外露)">' + esc(n.title) + '</p>' + (sub ? '<div class="dg-k">' + sub + '</div>' : '') + '</div>';
      var from = top ? '<p class="dg-from">来自 <b>' + esc(safeName(n.asker || '?')) + '</b></p>' : '';
      var refs = (pre[n.id] || []).map(function (t) {
        return '<span class="dg-pre" role="button" tabindex="0" data-jump-msg="' + esc(t.msg) + '" data-jump-room="' + esc(t.room || '') + '" title="前置: 它做完这件才轮到 · ' + esc(t.title) + '"><i aria-hidden="true">↳</i>' +
          duPill(duOfNode(t)) + '<span class="dg-pt">' + (t.holder ? esc(safeName(t.holder)) + '：' : '') + esc(t.title) + '</span></span>';
      }).join('');
      return '<div class="dg-i' + (n.focus ? ' focus' : n.ctx ? ' ctx' : '') + '">' + from + duCard(duOfNode(n, opt.self && n.focus), { born: true }) + refs + (sub ? '<div class="dg-k">' + sub + '</div>' : '') + '</div>';
    };
    var out = roots.map(function (r) { return item(r, true); }).join('') + nodes.map(function (n) { return item(n, true); }).join('');   // 后一段 = 环 (账本里手写 for 互指) 的残余: 当根补画
    return sec + hd + '<div class="dg">' + out + '</div>' +
      (g.truncated ? '<p class="cx-more">图已截断 (共 ' + g.total + ' 条, 只画最近的一部分)</p>' : '') + '</div>';
  };
  var drawMemberPanel = function () {
    // 成员身份只画一次 (右侧名片 rolebar); 这里只画依赖图, 没有账 (新会话) 也是依赖段的空态。
    if (putBody('member', dagHTML(D.graph || { nodes: [] }, { self: true }))) {
      bindDutyJumps();
      gbody.querySelectorAll('[data-dagf]').forEach(function (b) { b.onclick = function () { setDagF(b.getAttribute('data-dagf')); }; });
    }
    return '';
  };
  // 壳: 决定画不画、画哪种、收没收起; 内容由各模式的 draw* 写进 #cx-body。
  var renderGraphSide = function () {
    if (!gside) return;
    var mode = ctxMode();
    if (!mode) { ghandle.hidden = true; gside.hidden = true; gside.className = 'gside'; gbody.innerHTML = ''; gbody._mode = ''; gbody._k = ''; ghead.innerHTML = ''; if (S.gsSheet) setGsSheet(false, 'nav'); return; }
    gside.hidden = false;
    var collapsed = S.cx.collapsed && !narrow();   // 窄屏没有把手, 面板是 sheet
    gside.className = 'gside ctx-' + mode + (collapsed ? ' collapsed' : '') + (S.gsSheet ? ' sheet' : '');
    var n = ctxCount(mode);
    // 把手住在中间 view 的标题栏右侧 (chat-render), 展开 / 收起都露面: 图标是右侧栏 (sidebar) 形: 展开时右栏内侧加粗, 收起时只剩线框; 有底色。
    ghandle.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M10 3v10"/>' + (collapsed ? '' : '<path d="M11.4 6.4v3.2" stroke-width="2.2"/>') + '</svg>' + (n ? '<b class="cx-hn" title="未决事项">' + n + '</b>' : '');
    ghandle.hidden = narrow();   // 窄屏是 sheet, 没有把手
    ghandle.title = (collapsed ? '展开' : '收起') + CX_TITLE[mode] + (n ? ' · 未决 ' + n : '');
    ghandle.setAttribute('aria-label', (collapsed ? '展开' : '收起') + '上下文面板');
    if (collapsed) return;   // 收起: 只剩把手, 内容不用画 (展开时再画)
    var prev = gbody._mode, switched = prev !== mode;
    if (switched && prev) S.cx.scroll[prev] = gbody.scrollTop;
    var title = mode === 'room' ? drawRoomPanel() : drawMemberPanel();
    gbody._mode = mode;
    var btns = '<button type="button" class="gs-x" id="gs-x" aria-label="关闭面板">✕</button>';
    ghead.innerHTML = '<div class="gs-head cx-' + mode + '">' + title + '<span class="gs-hbtns">' + btns + '</span></div>';
    var el;
    if ((el = $('#gs-x'))) el.onclick = function () { setGsSheet(false); };
    // 首画 (prev 空 = 栏刚清空 / 藏起过, 本来就在顶上) 且要回到 0 时不写: 写 scrollTop 会强制同步排版。
    if (switched && (prev || S.cx.scroll[mode])) gbody.scrollTop = S.cx.scroll[mode] || 0;
  };
  // ── 右栏宽度: 拖左缘调 (localStorage wz.gsw), 双击恢复 300px; 窄屏 = sheet 不启用。宽度走 CSS 变量 --gs-w, 收起时不被盖住 (收起仍是 0 宽)。
  var GSW_MIN = 240, GSW_MAX = 0.5, GSW_DEF = 300;
  var gswClamp = function (w) { return Math.round(Math.max(GSW_MIN, Math.min(w, window.innerWidth * GSW_MAX))); };
  var applyGsw = function () {
    var w = Number(lsGet('wz.gsw')) || 0;
    if (w && !narrow()) gside.style.setProperty('--gs-w', gswClamp(w) + 'px'); else gside.style.removeProperty('--gs-w');
  };
  if (gside && !gside.querySelector('.gs-rs')) {
    var grs = document.createElement('div');
    grs.className = 'gs-rs'; grs.title = '拖动调整宽度 · 双击恢复默认'; grs.setAttribute('role', 'separator'); grs.setAttribute('aria-orientation', 'vertical');
    gside.appendChild(grs);
    grs.onpointerdown = function (e) {
      if (narrow()) return;
      e.preventDefault();
      var x0 = e.clientX, w0 = gside.getBoundingClientRect().width;
      grs.setPointerCapture(e.pointerId); grs.classList.add('drag'); document.body.classList.add('sb-dragging');
      // 右栏在右侧: 手柄在它的左缘, 往左拖 = 变宽。
      grs.onpointermove = function (ev) { gside.style.setProperty('--gs-w', gswClamp(w0 - (ev.clientX - x0)) + 'px'); };
      var done = function () {
        grs.onpointermove = grs.onpointerup = grs.onpointercancel = null;
        grs.classList.remove('drag'); document.body.classList.remove('sb-dragging');
        lsSet('wz.gsw', String(Math.round(gside.getBoundingClientRect().width)));
      };
      grs.onpointerup = grs.onpointercancel = done;
    };
    grs.ondblclick = function () { try { localStorage.removeItem('wz.gsw'); } catch (e) { /* 无痕 */ } applyGsw(); };
    window.addEventListener('resize', applyGsw);
    applyGsw();
  }
  ghandle.addEventListener('click', function () { S.cx.collapsed = !S.cx.collapsed; lsSet(CX_KEY, S.cx.collapsed ? '1' : '0'); renderGraphSide(); });
  // 窄屏 sheet = 右侧抽屉: 开着时盖一层遮罩 (点遮罩 / ✕ / Esc / 右滑 / 系统返回都关)。
  // 抽屉在返回栈里占一格 ({k:'sheet'} + 一条浏览器历史): 系统返回手势只关抽屉, 不把页面带出聊天。
  // how: 缺省 = 用户关 (走 history.back, 由 popstate 收尾); 'pop' = popstate 里调的收尾; 'nav' = 抽屉里点了跳转 (历史格交给紧接着的 pushNav 复用)。
  var gscrim = document.createElement('div');
  gscrim.className = 'gs-scrim'; gscrim.id = 'gs-scrim'; gscrim.hidden = true;
  document.body.appendChild(gscrim);
  var setGsSheet = function (on, how) {
    on = !!on;
    if (on === !!S.gsSheet && !(S.sheetHist && !on)) return;
    S.gsSheet = on;
    if (gside) gside.classList.toggle('sheet', on);
    gscrim.hidden = !on;
    if (on) {
      if (!S.sheetHist && narrow()) { S.sheetHist = true; S.stack.push({ k: 'sheet' }); history.pushState({ nav: S.stack.length, sheet: 1 }, '', location.href); }
      return;
    }
    if (!S.sheetHist) return;
    if (how === 'pop') { S.sheetHist = false; return; }
    if (how === 'nav') { releaseSheetEntry(); return; }
    history.back();   // 弹出这一格, popstate 里再以 'pop' 收尾
  };
  // 抽屉里点了跳转: 这格历史要么被紧接着的 pushNav 改写成跳转的那一格 (replaceState), 要么没人接 —— 下一拍退掉 (skipPop: 这次 popstate 不弹栈)。
  var releaseSheetEntry = function () {
    if (!S.sheetHist) return;
    S.sheetHist = false; S.stack.pop(); S.reuseHist = true;
    setTimeout(function () { if (S.reuseHist) { S.reuseHist = false; S.skipPop = (S.skipPop || 0) + 1; history.back(); } }, 0);
  };
  gscrim.addEventListener('click', function () { setGsSheet(false); });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && S.gsSheet) setGsSheet(false); });
  // 右滑关闭: 方向迟滞 (走够 10px 才判, 横分量要明显大于竖分量才算) —— 竖滑滚内容、起点在可横向滚动的元素里 (代码块 / 宽表) 都不抢; 只读不 preventDefault。
  if (gside) (function () {
    var x0 = 0, y0 = 0, axis = '', dxm = 0;
    var hscroll = function (t) { for (var n = t; n && n !== gside; n = n.parentNode) { if (n.scrollWidth > n.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowX)) return true; } return false; };
    gside.addEventListener('touchstart', function (ev) {
      if (!S.gsSheet || ev.touches.length !== 1) { axis = 'x'; return; }
      var t = ev.touches[0]; x0 = t.clientX; y0 = t.clientY; dxm = 0; axis = hscroll(ev.target) ? 'x' : '';
    }, { passive: true });
    gside.addEventListener('touchmove', function (ev) {
      if (axis === 'x' || !ev.touches.length) return;
      var t = ev.touches[0], dx = t.clientX - x0, dy = t.clientY - y0;
      if (!axis) { if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return; axis = Math.abs(dx) > Math.abs(dy) * 1.5 ? 'h' : 'x'; }
      dxm = dx;
    }, { passive: true });
    gside.addEventListener('touchend', function () { if (axis === 'h' && dxm > 70 && S.gsSheet) setGsSheet(false); axis = ''; }, { passive: true });
    gside.addEventListener('touchcancel', function () { axis = ''; }, { passive: true });
  })();

  // ── 过程 (工具调用) 内联: 只住在 chat detail 里, 没有另设的面板 ──────────────────────────
  // 消息头上的活动条 (data-turn) 点开, 就在那条消息的头与气泡之间摊出这一轮的全部步骤 (一步不落, 一步一行), 再点收起;
  // 线程底部「正在」指示点开 = 摊出该成员此刻这一轮 (按 uid 让服务端现判)。数据 = /api/steps (结构化: 类别 · 工具名 · 参数摘要 · 耗时 · 状态);
  // 点一步才取正文 (/api/tool 懒加载)。room 工具 (chat_reply / chat_say / notify) 也是一步 —— 一轮的全部调用都列出来。
  // 过程只画当前 member 的, 且与消息解耦: 一段一块独立插在消息流里 (winProcHTML, key = w:<turn>:<from>, /api/steps 带 from / to)。
  // 展开的步骤按 use id 记在 PX 里, 摊开的块按 key (w: / t: / live:uid) 记在 IP 里: 4s 轮询整段重画后按它们回填。
  var PX = { open: {}, body: {}, more: {} };   // 展开的步骤 / 已取到的正文 HTML / 「显示全部」已点开的步骤
  var IP = { open: {}, data: {}, closed: {}, timer: 0, scope: '' };
  var KIND_WORD = { read: 'Read', edit: 'Edit', run: 'Run', search: 'Search', dispatch: 'Dispatch', other: 'Other' };
  // 耗时 / 状态两枚小件: 进行中的一步没有 ms, 写「已用时」走 1s 的 .tg-dur.live 计时器。
  var stepDur = function (s) {
    // 进行中的那一步耗时不在 html 里写死 (每次渲染都不一样 → 4s 轮询会把整块过程面板当成"变了"重建),
    // 留空由 paintDurs 按 data-since 走表。
    return s.ms !== undefined ? '<span class="px-ms">' + esc(fmtDur(s.ms)) + '</span>'
      : s.state === 'run' && s.ts ? '<span class="px-ms tg-dur live" data-since="' + esc(s.ts) + '"></span>' : '';
  };
  var stepSt = function (s) {
    return s.state === 'wait' ? '<span class="px-st wait">等审批</span>' : s.state === 'fail' ? '<span class="px-st fail">失败</span>'
      : s.state === 'run' ? '<span class="px-st run">进行中</span>' : '<span class="px-st ok" aria-label="完成">✓</span>';
  };
  // 一步 = 两种形状: 工具调用 (一行, 点开 = INPUT / OUTPUT 平铺) · say (调用之间的 CLI 原话, 含收尾那句; 直接可读, 不用点)。
  var stepHTML = function (s) {
    if (s.kind === 'say') return '<li class="px-say" data-use="' + esc(s.id) + '"><div class="px-saytx">' + md(s.text || '') + '</div></li>';
    var dur = stepDur(s), st = stepSt(s), kk = s.kind;
    var main = s.kind === 'dispatch'
      ? '<span class="px-tx"><span class="px-nm">' + esc(s.name || 'dispatch') + ' → ' + esc(s.to || '?') + '</span>' + (s.target ? '<span class="px-tg" title="' + esc(s.full || s.target) + '">: ' + esc(s.target) + '</span>' : '') + '</span>'
      : '<span class="px-tx"><span class="px-nm">' + esc(s.name) + '</span>' + (s.target ? '<span class="px-tg" title="' + esc(s.full || s.target) + '">' + esc(s.target) + '</span>' : '') + '</span>';
    var go = s.kind === 'dispatch' && s.room && s.msg ? '<button type="button" class="px-go" data-room="' + esc(s.room) + '" data-msg="' + esc(s.msg) + '" title="打开派活的那个 room">↗</button>' : '';
    var open = !!PX.open[s.id];
    var bodyHtml = open ? (PX.body[s.id] !== undefined ? PX.body[s.id] : '<div class="rv-none">加载中…</div>') : '';
    return '<li class="px-step k-' + esc(kk) + ' st-' + esc(s.state) + (open ? ' open' : '') + '" data-use="' + esc(s.id) + '"' + (s.turn ? ' data-turn="' + esc(s.turn) + '"' : '') + '>' +
      '<div class="px-row" role="button"' + (s.full ? ' title="' + esc(s.full) + '"' : '') + ' tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '"><span class="px-k" role="img" title="' + esc(KIND_WORD[kk] || '') + '" aria-label="' + esc(KIND_WORD[kk] || '') + '"></span>' + main + dur + st + go + '</div>' +
      '<div class="px-bodywrap"' + (open ? '' : ' hidden') + '><div class="px-body">' + bodyHtml + '</div></div></li>';
  };
  var ipSum = function (d) { var n = (d.steps || []).filter(function (s) { return s.kind !== 'say'; }).length; return d.live ? '<span class="px-live">进行中</span> · ' + n + ' 步' : (d.line ? esc(d.line) : n + ' 步'); };
  var ipHTML = function (d, key) {
    if (!d || d.state === 'loading') return '<div class="rv-none">加载中…</div>';
    if (d.state === 'err') return '<div class="rv-none">' + esc(d.err) + '</div>';
    if (d.state === 'pending') return '<div class="rv-none">' + esc(d.why || '正在向服务端取这一轮的步骤…') + '</div>';
    var steps = d.steps || [];
    var none = d.seg ? '这一段没有过程。' : d.live ? '这一轮还没有工具调用。' : '这一轮没有工具调用 (只有对话)。';
    return '<div class="px-sum">' + ipSum(d) + '</div>' +
      (steps.length ? '<ol class="px-steps">' + steps.map(stepHTML).join('') + '</ol>' : '<div class="rv-none">' + none + '</div>');
  };
  // ── 工具正文 (GET /api/tool): 纯数据 + 前端渲染 ───────────────────────────────
  // 展示原则 (过程详情重做): 无框无卡无二级折叠 —— 点开一步, INPUT / OUTPUT 两段平铺, 各自按内容类型着色排版,
  // 长度由页面自己撑开 (不开内部滚动框; 只有极长的输出裁到 TB_CLIP 行并给一个就地「显示全部」)。
  // 服务端只给 ToolBodyData (toolName / input / result / diffs[].hunks / resultDiffs); 着色一律走随包的 highlight.js
  // (/chat/vendor.js, 离线, 37 种语言), 它缺席 (或语言不认识) 时退回 shared 注入的同一份 WZ 小 tokenizer / ANSI。
  // 旧服务端仍只回 {ok, html} 时 (缓存没刷新的前端/过渡) 直接透传 html。
  var wzHl = function (s, lang) {
    return (typeof WZ !== 'undefined' && WZ.highlightCode) ? WZ.highlightCode(String(s), lang) : esc(String(s));
  };
  var wzAnsi = function (s) {
    return (typeof WZ !== 'undefined' && WZ.ansiToHtml) ? WZ.ansiToHtml(String(s)) : esc(String(s));
  };
  var wzLang = function (p) {
    return (typeof WZ !== 'undefined' && WZ.langFromPath) ? WZ.langFromPath(String(p || '')) : undefined;
  };
  var TB_CLIP = 160;   // 超过这么多行的输出先只摊开前 TB_CLIP 行 (点「显示全部」就地摊完, 不滚动)
  var TB_MAX_PARSE = 200000;
  var HL_EXT = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    py: 'python', pyi: 'python', rb: 'ruby', rs: 'rust', go: 'go', kt: 'kotlin', cs: 'csharp', h: 'c', hpp: 'cpp', cc: 'cpp', cxx: 'cpp',
    sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', toml: 'ini', conf: 'ini', cfg: 'ini', md: 'markdown', mdx: 'markdown',
    html: 'xml', htm: 'xml', svg: 'xml', vue: 'xml', xml: 'xml', json: 'json', jsonc: 'json', json5: 'json', patch: 'diff', diff: 'diff', mk: 'makefile'
  };
  var HL_OLD = { typescript: 'ts', javascript: 'ts', python: 'py', go: 'go', rust: 'rust', bash: 'bash' };   // hljs 缺席时 WZ tokenizer 认得的名字
  var tbHljs = function () { return typeof window !== 'undefined' && window.hljs ? window.hljs : null; };
  var tbLangOfPath = function (p) {
    var s = String(p || ''), base = s.split('/').pop() || '';
    if (/^makefile$/i.test(base)) return 'makefile';
    var m = /\.([A-Za-z0-9]+)$/.exec(base);
    if (!m) return '';
    var l = HL_EXT[m[1].toLowerCase()] || m[1].toLowerCase(), h = tbHljs();
    return !h || h.getLanguage(l) ? l : '';
  };
  // 着色: hljs 认得就用 hljs, 否则退回小 tokenizer, 再退回纯转义。
  var tbHl = function (text, lang) {
    var t = String(text == null ? '' : text), h = tbHljs();
    if (lang && h && h.getLanguage(lang)) {
      try { return h.highlight(t, { language: lang, ignoreIllegals: true }).value; } catch (e) { /* 退回 */ }
    }
    return lang && HL_OLD[lang] ? wzHl(t, HL_OLD[lang]) : esc(t);
  };
  var tbJsonText = function (v) {
    try { var s = JSON.stringify(v, null, 2); return s == null ? 'null' : s; } catch (e) { return String(v); }
  };
  var tbParseContainer = function (raw) {
    var t = String(raw == null ? '' : raw).trim();
    if (t.length > TB_MAX_PARSE || !/^[{[]/.test(t)) return undefined;
    try {
      var v = JSON.parse(t);
      return v !== null && typeof v === 'object' ? v : undefined;
    } catch (e) { return undefined; }
  };
  var tbLines = function (t) { return String(t).split('\n').length; };
  var tbPre = function (inner, cls) { return '<pre class="tb-pre' + (cls ? ' ' + cls : '') + '"><code>' + inner + '</code></pre>'; };
  // 极长内容: 只裁高度 (overflow:hidden, 不是滚动框), 按钮就地摊完; 展开态按 data-use 记在 PX.more 里 (见 ipClick / 回填)。
  var tbClip = function (html, nLines) {
    return nLines > TB_CLIP
      ? '<div class="tb-clip" data-n="' + nLines + '">' + html + '</div><button type="button" class="tb-more">显示全部 ' + nLines + ' 行</button>'
      : html;
  };
  var tbSec = function (label, inner, extra) {
    return '<div class="tb-sec"><div class="tb-lb">' + esc(label) + (extra ? '<span class="tb-lx">' + extra + '</span>' : '') + '</div>' + inner + '</div>';
  };
  var tbJsonBlock = function (v) { return tbPre(tbHl(tbJsonText(v), 'json'), 'tb-json'); };
  // 一个入参值: 短标量内联, 多行 / 长串 / 容器各占一块 (JSON 串展开成缩进 JSON)。
  var tbKVValue = function (v) {
    if (v === null || v === undefined) return { blk: false, html: '<span class="tb-nil">' + (v === null ? 'null' : 'undefined') + '</span>' };
    if (typeof v === 'number' || typeof v === 'boolean') return { blk: false, html: '<span class="tb-num">' + esc(String(v)) + '</span>' };
    if (typeof v === 'string') {
      var parsed = tbParseContainer(v);
      if (parsed !== undefined) return { blk: true, html: tbJsonBlock(parsed) };
      if (v.indexOf('\n') >= 0 || v.length > 100) return { blk: true, html: tbPre(esc(v), 'tb-str') };
      return { blk: false, html: '<span class="tb-s">' + esc(v) + '</span>' };
    }
    var flat = tbJsonText(v);
    if (flat.length <= 90 && flat.indexOf('\n') < 0) return { blk: false, html: '<code class="tb-inl">' + tbHl(flat, 'json') + '</code>' };
    return { blk: true, html: tbJsonBlock(v) };
  };
  var tbKV = function (obj, skip) {
    var keys = Object.keys(obj).filter(function (k) { return !skip || skip.indexOf(k) < 0; });
    if (!keys.length) return '';
    return '<div class="tb-kvs">' + keys.map(function (k) {
      var r = tbKVValue(obj[k]);
      return '<div class="tb-kv' + (r.blk ? ' blk' : '') + '"><span class="tb-k">' + esc(k) + '</span>' + (r.blk ? r.html : '<span class="tb-v">' + r.html + '</span>') + '</div>';
    }).join('') + '</div>';
  };
  var tbIsObj = function (v) { return v !== null && typeof v === 'object' && !Array.isArray(v); };
  // unified diff: 单列行号 (增 / 上下文 = 新行号, 删 = 旧行号) + 符号 + 逐行着色; 行宽自己折行, 不横滚。
  var tbRenderHunks = function (d) {
    var adds = 0, dels = 0, lang = tbLangOfPath(d.path) || '';
    var rows = (d.hunks || []).map(function (h) {
      var oa = h.oldStart, nb = h.newStart;
      var body = (h.lines || []).filter(function (ln) { return ln.charAt(0) !== '\\'; }).map(function (ln) {
        var sign = ln.charAt(0) || ' ', text = ln.slice(1);
        var tag = sign === '+' ? 'add' : sign === '-' ? 'del' : 'eq';
        var num = tag === 'del' ? oa : nb;
        if (tag !== 'add') oa++;
        if (tag !== 'del') nb++;
        if (tag === 'add') adds++; else if (tag === 'del') dels++;
        return '<div class="tb-dr ' + tag + '"><span class="tb-ln">' + num + '</span><span class="tb-sg">' + (tag === 'eq' ? '' : esc(sign)) + '</span><span class="tb-tx">' + (text === '' ? '&nbsp;' : tbHl(text, lang)) + '</span></div>';
      }).join('');
      return '<div class="tb-dh">@@ -' + h.oldStart + ',' + h.oldLines + ' +' + h.newStart + ',' + h.newLines + ' @@</div>' + body;
    }).join('');
    var head = '<div class="tb-dt">' + (d.path ? '<span class="tb-path">' + esc(d.path) + '</span>' : '') + (d.label ? '<span class="tb-lx">' + esc(d.label) + '</span>' : '') +
      '<span class="tb-add">+' + adds + '</span><span class="tb-del">−' + dels + '</span></div>';
    return '<div class="tb-diff">' + head + tbClip('<div class="tb-dbody">' + rows + '</div>', adds + dels) + '</div>';
  };
  // Read 的回包 (`  12\t行内容`): 行号列 + 按文件扩展名着色的正文。
  var tbRenderRead = function (text, filePath) {
    var lang = tbLangOfPath(filePath);
    var lines = String(text).split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    var rows = lines.map(function (line) {
      var m = /^\s*(\d+)\t(.*)$/.exec(line);
      var content = m ? m[2] : line;
      return '<div class="tb-dr eq"><span class="tb-ln">' + (m ? m[1] : '') + '</span><span class="tb-tx">' + (content === '' ? '&nbsp;' : tbHl(content, lang)) + '</span></div>';
    }).join('');
    return '<div class="tb-diff tb-read">' + tbClip('<div class="tb-dbody">' + rows + '</div>', lines.length) + '</div>';
  };
  var tbIsRepl = function (name) { return /^(?:functions[._])?(?:exec|REPL)$/.test(name || ''); };
  var tbCaption = function (t) { return t ? '<div class="tb-cap">' + esc(t) + '</div>' : ''; };
  // INPUT: 按工具类型挑最可读的形状; 改文件的入参 = 它的 diff (old_string / new_string 不再原样重复一遍)。
  var tbInputHTML = function (toolName, input, diffs) {
    if (diffs.length) {
      var rest = tbIsObj(input) ? tbKV(input, ['file_path', 'old_string', 'new_string', 'content', 'edits', 'replace_all']) : '';
      return diffs.map(tbRenderHunks).join('') + rest;
    }
    if (toolName === 'Bash' && tbIsObj(input) && typeof input.command === 'string' && input.command) {
      return tbCaption(typeof input.description === 'string' ? input.description : '') + tbPre(tbHl(input.command, 'bash'), 'tb-cmd') + tbKV(input, ['command', 'description']);
    }
    if (tbIsRepl(toolName) && tbIsObj(input) && typeof input.code === 'string' && input.code) {
      return tbCaption(typeof input.description === 'string' ? input.description : '') + tbPre(tbHl(input.code, 'javascript'), 'tb-cmd') + tbKV(input, ['code', 'description']);
    }
    if (tbIsObj(input)) return tbKV(input) || '<div class="tb-none">(无参数)</div>';
    if (input === null || input === undefined) return '<div class="tb-none">(无参数)</div>';
    if (typeof input === 'string') return tbPre(esc(input), 'tb-str');
    return tbJsonBlock(input);
  };
  var TB_FAIL = /^\s*(?:<tool_use_error>|Exit code [1-9]\d*\b|Error:)/;
  var tbLooksDiff = function (t) { return /^(?:diff --git |--- .+\n\+\+\+ )/m.test(t) && /^@@ /m.test(t); };
  // OUTPUT: Read = 行号代码; 补丁 = diff; JSON = 缩进着色; 其余 = ANSI 终端文本 (颜色保留, 折行不滚动)。
  var tbOutputHTML = function (toolName, input, rawResult, data) {
    if (!rawResult) return '<div class="tb-none">(尚未捕获)</div>';
    if (toolName === 'Read') return tbRenderRead(rawResult, tbIsObj(input) && typeof input.file_path === 'string' ? input.file_path : '');
    if ((data.resultDiffs || []).length) return data.resultDiffs.map(tbRenderHunks).join('');
    var structured = tbParseContainer(rawResult);
    if (structured !== undefined) return tbClip(tbJsonBlock(structured), tbLines(tbJsonText(structured)));
    var n = tbLines(rawResult), bad = TB_FAIL.test(rawResult) ? ' tb-err' : '';
    return tbClip(tbPre(tbLooksDiff(rawResult) ? tbHl(rawResult, 'diff') : wzAnsi(rawResult), 'tb-out' + bad), n);
  };
  var tbBodyHTML = function (data) {
    var toolName = data.toolName || '', input = data.input, rawResult = data.result == null ? '' : String(data.result);
    var diffs = data.diffs || [];
    // corps 工具 (room / chat_ask / spawn …): 服务端给了精简视图 → 入参里 room 全 id 已缩成 #hash8, 成功回包压成一行;
    // 没有 brief.output (失败 / 认不出的回包) = 照旧展示原文, 错误不吞。
    var br = data.brief;
    if (br && tbIsObj(br.input)) {
      return '<div class="tb">' + tbSec('Input', tbKV(br.input) || '<div class="tb-none">(无参数)</div>') +
        tbSec('Output', br.output ? '<div class="tb-brief">' + esc(br.output) + '</div>' : tbOutputHTML(toolName, input, rawResult, data)) + '</div>';
    }
    return '<div class="tb">' + tbSec('Input', tbInputHTML(toolName, input, diffs)) + tbSec('Output', tbOutputHTML(toolName, input, rawResult, data)) + '</div>';
  };
  // /api/tool 回包: 优先 data (纯数据 → 前端渲染); 过渡期老回包只有 html 时透传。
  var toolBodyFromResp = function (r) {
    if (r && r.data) return tbBodyHTML(r.data);
    return (r && r.html) || '';
  };
  // ── 工具正文的后处理 ──────────────────────────────────────────────────────────
  // 展开的「显示全部」按 use id 记在 PX.more 里: 4s 轮询复用 DOM 时不丢; 新填进来的正文按它回填。
  var applyMore = function (root, id) {
    if (!root || !root.querySelectorAll || !PX.more[id]) return;
    root.querySelectorAll('.tb-clip').forEach(function (c) { openClip(c); });
  };
  var openClip = function (c) {
    c.classList.add('all');
    var b = c.nextElementSibling;
    if (b && b.classList.contains('tb-more')) b.remove();
  };
  var loadStepBody = function (li, turnId) {
    var id = li.getAttribute('data-use'), turn = li.getAttribute('data-turn') || turnId;
    if (PX.body[id] !== undefined) return;
    api('api/tool', { turn: turn, use: id }).then(function (r) {
      PX.body[id] = r.ok ? toolBodyFromResp(r) : '<div class="rv-none">' + esc(r.error || '取不到') + '</div>';
      document.querySelectorAll('.px-step[data-use="' + cssEsc(id) + '"] .px-body').forEach(function (el) { if (PX.open[id]) { el.innerHTML = PX.body[id]; applyMore(el, id); } });
    }).catch(function () { delete PX.body[id]; });
  };
  // 「正在」指示的步骤住在线程底部独立的一块 (轮询重画消息流碰不到它): 在 drawTyping 之前定义, 它与消息里的 host 同一套 ipRender。
  var liveEl = document.createElement('div');
  liveEl.className = 'rv-live'; liveEl.hidden = true;
  // 独立的过程块 (key = w:<turn>:<from> 一段 / t:<首轮 turn id> 老的整轮块): 不在任何 .rv-msg 里。
  var ipTurnBlk = function (key) { return inner.querySelector('.rv-tproc[data-ip="' + cssEsc(key) + '"]'); };
  var ipAnchor = function (key) { return isBlkKey(key) ? ipTurnBlk(key) : null; };
  // host = 步骤清单的容器: 「正在」的在 liveEl 里, 过程块的在 .rv-tproc 里。没有就建。
  var ipHost = function (key) {
    if (/^live:/.test(key)) {
      var h = liveEl.querySelector('.rv-inproc[data-ip="' + cssEsc(key) + '"]');
      if (!h) { h = document.createElement('div'); h.className = 'rv-inproc'; h.setAttribute('data-ip', key); liveEl.appendChild(h); }
      return h;
    }
    var blk = isBlkKey(key) && ipTurnBlk(key);
    if (!blk) return null;
    var bh = blk.querySelector('.rv-inproc');
    if (!bh) { bh = document.createElement('div'); bh.className = 'rv-inproc'; bh.setAttribute('data-ip', key); blk.appendChild(bh); }
    return bh;
  };
  // 流式刷新 (4s ipTick) 会让过程块长高 / 变矮: 不带滚动护栏的话, 贴底的用户看不到新步骤, 上滑看别处的用户被拽走
  // (消息列 overflow-anchor:none, 浏览器不帮忙)。每次画前取一次滚动态、画完按它还原: 贴底 → 跟到底; 否则按首个可见行对齐。
  var ipRender = function (key) { var st = scrollState(); ipRenderRaw(key); restore(st); };
  var ipRenderRaw = function (key) {
    var o = IP.open[key], host = o && ipHost(key);
    if (!host) return;
    var html = ipHTML(IP.data[key], key);
    if (host._h === html) return;   // 没变: 不碰 DOM (展开的正文 / 滚动位置)
    var data = IP.data[key];
    var stepSig = {}, stepList = data && data.state === 'ok' && data.steps ? data.steps : [];
    stepList.forEach(function (s) { stepSig[s.id] = JSON.stringify(s); });
    // 逐条步骤复用 DOM: 步骤列表本身也是按步骤键对齐的 —— 服务端这一条的数据没变就原样留着
    // (连同里面展开的正文 / 详情 / 滚动位置); 用户在本地点开的步骤 html 跟首次渲染不同, 所以按
    // 步骤数据指纹比, 不比 _src。
    var tpl = document.createElement('template');
    tpl.innerHTML = html;
    var freshOl = tpl.content.querySelector('ol.px-steps'), oldOl = host.querySelector('ol.px-steps');
    var freshSum = tpl.content.querySelector('.px-sum'), oldSum = host.querySelector('.px-sum');
    if (freshOl && oldOl && freshSum && oldSum) {
      if (oldSum.innerHTML !== freshSum.innerHTML) oldSum.innerHTML = freshSum.innerHTML;
      // 先给旧的 li 补上键 (首次/整块换过后它们可能还没记), 再按步骤键对齐
      Array.prototype.forEach.call(oldOl.children, function (li) {
        var u = li.getAttribute && li.getAttribute('data-use');
        if (u && !li._k) { li._k = 'use:' + u; li._src = li.outerHTML; }
      });
      patchChildren(oldOl, freshOl.innerHTML, { same: function (oldEl, newEl) {
        var u = newEl.getAttribute('data-use');
        return !!(u && oldEl.getAttribute('data-use') === u && oldEl._stepSig && oldEl._stepSig === stepSig[u]);
      } });
    } else {
      patchChildren(host, html);
    }
    host._h = html;
    host.querySelectorAll('li[data-use]').forEach(function (li) {
      var u = li.getAttribute('data-use');
      if (stepSig[u] !== undefined) li._stepSig = stepSig[u];
    });
    host.querySelectorAll('.px-step .px-body').forEach(function (el) {
      var st = el.closest('.px-step');
      if (st) applyMore(el, st.getAttribute('data-use'));
    });
    paintDurs(host);
    var turn = o.turn || (IP.data[key] && IP.data[key].turn) || '';
    host.querySelectorAll('.px-step.open').forEach(function (li) { loadStepBody(li, turn); });
  };
  var apiSteps = function (o, i) {
    var turn = o.turns ? o.turns[i || 0] : o.turn;
    var q = o.uid ? { uid: o.uid } : o.from !== undefined ? { turn: turn, from: o.from, to: o.to === undefined ? '' : o.to } : { turn: turn };
    return api('api/steps', q).catch(function () { return { ok: false, error: '取不到这一轮' }; });
  };
  var ipFetch = function (key) {
    var o = IP.open[key];
    if (!o) return;
    if (o.turns && o.turns.length > 1) {
      Promise.all(o.turns.map(function (t, i) { return apiSteps(o, i); })).then(function (rs) {
        if (IP.open[key] !== o) return;
        var good = rs.filter(function (r) { return r.ok; });
        if (!good.length) {
          IP.data[key] = { state: 'err', err: rs[0].error || '取不到这几轮', steps: [] };
        } else {
          var steps = [], lines = [], live = false;
          rs.forEach(function (r, i) {
            if (!r.ok) return;
            live = live || !!r.live;
            if (r.line) lines.push(r.line);
            (r.steps || []).forEach(function (s) { steps.push(Object.assign({}, s, { turn: r.turn || o.turns[i] })); });
          });
          IP.data[key] = { state: 'ok', turns: o.turns, steps: steps, line: lines.join(' · '), live: live };
        }
        ipRender(key);
        if (!(IP.data[key] && IP.data[key].live)) drawTyping();
      }).catch(function () { /* 下一拍再试 */ });
      return;
    }
    apiSteps(o).then(function (r) {
      if (IP.open[key] !== o) return;
      var d = IP.data[key];
      if (!r.ok) {
        if (!o.uid) IP.data[key] = { state: 'err', err: r.error || '取不到这一轮', steps: [] };
        else if (r.why === 'idle' && d && d.state === 'ok') IP.data[key] = Object.assign({}, d, { live: false, line: d.steps.length + ' 步 · 已结束' });   // 看着看着这一轮收口了: 定格已有步骤
        else IP.data[key] = { state: 'pending', why: r.error || '', steps: [] };
      } else {
        IP.data[key] = { state: 'ok', turn: r.turn, steps: r.steps, line: r.line, live: r.live, seg: !!r.seg };
      }
      ipRender(key);
      if (!(IP.data[key] && IP.data[key].live)) drawTyping();
    });
  };
  // 4s 一拍: 只追还没收口的轮 (进行中 / 按 uid 现判的 / 还没取到的); 全都收口且没有「正在」就停表。
  var ipTick = function () {
    var keys = Object.keys(IP.open);
    keys.forEach(function (k) { var d = IP.data[k]; if (!d || d.state !== 'ok' || d.live || IP.open[k].uid) ipFetch(k); });
    if (!keys.length) { clearInterval(IP.timer); IP.timer = 0; }
  };
  var ipSync = function (key) {
    var on = !!IP.open[key];
    var blk = isBlkKey(key) && ipTurnBlk(key);
    if (!blk) return;
    blk.classList.toggle('open', on);
    var tb = blk.querySelector('.rv-tproc-bar');
    if (tb) tb.setAttribute('aria-expanded', on ? 'true' : 'false');
  };
  // 点活动条 / 「正在」/ 独立进程块: 摊开 ⇄ 收起。
  var ipToggle = function (key, o) {
    if (IP.open[key]) {
      delete IP.open[key]; delete IP.data[key];
      IP.closed[key] = 1;   // 人手动收起: 进行中也不再强开 (独立过程块 / 消息里的过程摘要都记)
      var host = /^live:/.test(key) ? liveEl.querySelector('.rv-inproc[data-ip="' + cssEsc(key) + '"]')
        : (ipTurnBlk(key) || document).querySelector('.rv-inproc[data-ip="' + cssEsc(key) + '"]');
      if (host) host.remove();
      ipSync(key); drawTyping();
      return;
    }
    IP.open[key] = o; IP.data[key] = { state: 'loading', steps: [] };
    delete IP.closed[key];
    ipRender(key); ipSync(key); ipFetch(key); drawTyping();
    if (!IP.timer) IP.timer = setInterval(ipTick, 4000);
    var art = ipAnchor(key);
    if (art) requestAnimationFrame(function () { art.scrollIntoView({ block: 'nearest' }); });
  };
  var ipClick = function (e) {
    var go = e.target.closest && e.target.closest('.px-go');
    if (go) { e.stopPropagation(); jumpRow({ id: go.getAttribute('data-msg'), room: go.getAttribute('data-room') }); return; }
    var more = e.target.closest && e.target.closest('.tb-more');
    if (more) {
      e.stopPropagation();
      var mli = more.closest('.px-step, .tool-call');
      var mid = mli && mli.getAttribute('data-use');
      if (mid) PX.more[mid] = true;
      if (more.previousElementSibling) openClip(more.previousElementSibling);
      return;
    }
    var row = e.target.closest && e.target.closest('.px-row');
    if (!row) return;
    var li = row.parentNode, id = li.getAttribute('data-use'), now = !PX.open[id];
    PX.open[id] = now;
    li.classList.toggle('open', now);
    row.setAttribute('aria-expanded', now ? 'true' : 'false');
    var body = li.querySelector('.px-body');
    var wrap = body && body.parentNode && body.parentNode.classList.contains('px-bodywrap') ? body.parentNode : body;
    wrap.hidden = !now;
    if (!now) return;
    var host = li.closest('.rv-inproc'), key = host && host.getAttribute('data-ip'), o = key && IP.open[key], d = key && IP.data[key];
    body.innerHTML = PX.body[id] !== undefined ? PX.body[id] : '<div class="rv-none">加载中…</div>';
    if (PX.body[id] !== undefined) applyMore(body, id); else loadStepBody(li, (o && o.turn) || (d && d.turn) || '');
  };
  var ipKey = function (e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('px-row')) { e.preventDefault(); e.target.click(); }
  };
  inner.addEventListener('click', ipClick); liveEl.addEventListener('click', ipClick);
  inner.addEventListener('keydown', ipKey); liveEl.addEventListener('keydown', ipKey);
  // 线程底部「正在」指示 (IM 的「正在输入」): 本 room 里此刻有轮次在跑的成员 + 它最近一次调用 + 已跑多久; 点开 = 摊出这一轮的步骤 (liveEl, 在它上方)。
  // 独立于消息流的 DOM (在 .thread-box 里 #thread 之下), 轮询重画消息流碰不到它; 已跑时长走 1s 的 .tg-dur.live 计时器。
  var typingEl = document.createElement('div');
  typingEl.className = 'rv-typing'; typingEl.hidden = true;
  if (thread.parentNode) { thread.parentNode.appendChild(liveEl); thread.parentNode.appendChild(typingEl); }
  // 「正在」指示的数据源: 房间视图 = 本 room 此刻在跑的成员 (/api/room 的 live[]);
  // 成员「全部聊天记录」视图没有 room, 取名片里的 D.doing (同一判据: 服务端 liveOf 只给在跑的轮) —— 只有本人一位。
  var liveNow = function () {
    if (inPane()) return [];
    if (D.roomId) return D.live || [];
    var d = D.mode === 'wizard' ? D.doing : null;
    return d && D.uid ? [{ who: D.uid, name: (D.wizard && D.wizard.name) || D.role, tool: d.tool, target: d.target, since: d.since, turn: d.turn || '' }] : [];
  };
  var drawTyping = function () {
    var live = liveNow();
    // 成员收工 / 换了 room: 它那块「正在」的步骤清单一并收起。
    Object.keys(IP.open).filter(function (k) { return /^live:/.test(k) && !live.some(function (l) { return 'live:' + l.who === k; }); }).forEach(function (k) {
      delete IP.open[k]; delete IP.data[k];
      var h = liveEl.querySelector('.rv-inproc[data-ip="' + cssEsc(k) + '"]'); if (h) h.remove();
    });
    liveEl.hidden = !liveEl.querySelector('.rv-inproc');
    if (!live.length) { typingEl.hidden = true; typingEl._html = ''; return; }
    var html = live.slice(0, 2).map(function (l) {
      var on = !!IP.open['live:' + l.who];
      return '<button type="button" class="ty-one" data-live="' + esc(l.who) + '" aria-expanded="' + on + '" aria-label="' + esc(safeName(l.name)) + ' 正在做的事 (点开看这一轮的步骤)" title="点开看这一轮的步骤">' + avatarHTML({ kind: 'wizard', id: l.who }, l.name, l.who, 'xs') + '<b>' + esc(safeName(l.name)) + '</b> ' + (l.tool ? '正在: ' + esc(l.tool) : '正在处理') + (l.target ? ' <code>' + esc(l.target) + '</code>' : '') +
        (l.since ? ' · 已 <span class="tg-dur live" data-since="' + esc(l.since) + '">' + esc(fmtDur(Math.max(0, Date.now() - l.since))) + '</span>' : '') + '</button>';
    }).join('') + (live.length > 2 ? '<span class="ty-more">等 ' + live.length + ' 位</span>' : '');
    typingEl.hidden = false;
    if (typingEl._html !== html) { typingEl.innerHTML = html; typingEl._html = html; }
  };
  typingEl.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.ty-one[data-live]');
    var l = b && liveNow().filter(function (x) { return x.who === b.getAttribute('data-live'); })[0];
    if (l) ipToggle('live:' + l.who, { uid: l.who, turn: l.turn || '' });
  });
  // 消息流每次重画后 (4s 轮询) 把摊开的轮按 key 补回; 换了 room / role 就全部收起 (那条消息已不在眼前)。
  var restoreOpen = function () {
    var scope = D.roomId + '|' + D.role;
    if (IP.scope !== scope) {
      IP.scope = scope;
      IP.closed = {};
      Object.keys(IP.open).filter(function (k) { return !/^live:/.test(k); }).forEach(function (k) { delete IP.open[k]; delete IP.data[k]; });
    }
    // 独立的进程块: 展开态挂在 IP.open 上, redraw 后把 class / aria / 步骤内容补回; 块已不在页上的 (翻页 / 换会话) 丢掉。
    inner.querySelectorAll('.rv-tproc').forEach(function (blk) {
      if (!IP.open[blk.getAttribute('data-ip')]) { blk.classList.remove('open'); var tb = blk.querySelector('.rv-tproc-bar'); if (tb) tb.setAttribute('aria-expanded', 'false'); }
    });
    Object.keys(IP.open).filter(function (k) { return !/^live:/.test(k); }).forEach(function (k) {
      if (!ipAnchor(k)) { delete IP.open[k]; delete IP.data[k]; return; }
      ipRender(k); ipSync(k);
    });
    // 执行中的轮 (全部记录里还在跑的那一轮): 过程块默认摊开, 随 4s 轮询经 /api/steps 实时刷新; 人手动收起过的不再强开。
    inner.querySelectorAll('.rv-tproc.live').forEach(function (blk) {
      var k = blk.getAttribute('data-ip');
      if (!k || IP.open[k] || IP.closed[k]) return;
      IP.open[k] = blkOpt(blk); IP.data[k] = { state: 'loading', steps: [] };
      ipRender(k); ipSync(k); ipFetch(k);
      if (!IP.timer) IP.timer = setInterval(ipTick, 4000);
    });
  };
  // 窄屏入口: detail 头右侧「成员 N」(有待交代时带红点); 宽屏 CSS 把它藏起来。
  var membersBtn = function () {
    var n = (D.members || []).length;
    return n ? '<button type="button" class="rv-act gs-open" id="gs-open" aria-label="成员栏">👥 ' + n + ((D.duties || []).length ? '<i class="gs-pip"></i>' : '') + '</button>' : '';
  };
  // 窄屏看某成员的全部记录时, 依赖图只在「成员」面板里: 入口放头右侧, 有开着的账时带数。
  var memberSheetBtn = function () {
    var n = memberOpen().length;
    return D.wizard && D.cardRole === D.role ? '<button type="button" class="rv-act gs-open" id="gs-open" aria-label="成员面板">成员' + (n ? '<b class="gs-n" title="手上 / 派出未交代 ' + n + ' 件事, 点开看">待办 ' + n + '</b>' : '') + '</button>' : '';
  };
  // 一条消息 = 气泡外的一行头 (谁 → 谁 · 哪个 room · 状态 · 时刻) + 一颗气泡。
  // 头在外面是历史方案: 气泡只装正文, 身份与路由不跟着正文一起被染色。
  // 说给谁: 显式 to; 没写 to 的 reply 就是答它 re 的那几行的作者 (服务端按账本补的 reTo)。
  // 显式 to → 服务端按 re 补的 reTo → 人话的 wakeTo (账本行 wake: 这一行当时唤醒了谁); 都空才只画 `发送人 —room→`。
  var recipientsOf = function (m) { return m.to && m.to.length ? m.to : (m.reTo && m.reTo.length ? m.reTo : (m.wakeTo || [])); };
  var uniqWho = function (list) {
    var seen = {};
    return (list || []).filter(function (w) { var k = w.kind + ':' + w.id; if (seen[k]) return false; seen[k] = 1; return true; });
  };
  var whoTags = function (list) {
    return uniqWho(list).map(function (t) { return '<span class="rv-tag" data-node="' + esc(nodeIdOf(t)) + '">' + esc(nodeNameOf(t)) + '</span>'; }).join(', ');
  };
  // 气泡: 正文 (markdown) + 附件 + 折叠成标签的 reminder (<envelope · x> / <roster> …, 点开看原文)。
  // 引用块: 这条消息答的是哪一条 (re) —— 发话人 + 首行摘要, 点击跳到原消息。取代头部的「答」小标与裸 id; 只在 chat detail 里, 企微侧不变。
  // 多个 re 只画第一条, 其余收成「+N」(点开看全); 服务端 lookup 不到的 (较早已裁掉) 降级成「↩ 较早的消息」。
  var QUOTE_MAX = 28;   // chip 里摘要的字数上限, 全文在 hover (title)
  var quoteItem = function (q) {
    // 查不到 (较早被裁掉) 或没有 id 的旧数据: 降级成静态文本, 不给 button / data-qid, 点了也不动。
    var gone = !!(q.missing || !q.id);
    var who = gone ? '' : '<span class="rq-who ' + (q.author && q.author.kind === 'human' ? 'human' : 'wizard') + '">' + esc(safeName(q.authorName || '')) + '</span>';
    var tx = gone ? '<span class="rq-tx rq-gone">↩ 较早的消息</span>' : '<span class="rq-tx">' + esc(clipText(q.snippet || '(无正文)', QUOTE_MAX)) + '</span>';
    var full = gone ? '较早的消息 (已不在这一页)' : safeName(q.authorName || '') + ': ' + (q.snippet || '(无正文)');
    if (gone) return '<span class="rq-it rq-static" title="' + esc(full) + '">' + tx + '</span>';
    return '<button type="button" class="rq-it" data-qid="' + esc(q.id) + '" data-qroom="' + esc(q.room || '') + '" title="' + esc('点击跳回被引用的原消息 · ' + full) + '">' + who + tx + '</button>';
  };
  // 一枚紧凑 chip: `↩ 谁: 摘要… 等 N 条` —— 宽度随内容, 「等 N 条」并在同一个 chip 的尾部 (点它展开其余几条, 点前半跳到被引行)。
  var quoteHTML = function (m) {
    var qs = m.reQuote;
    if (!qs || !qs.length) return '';
    var rest = qs.slice(1);
    return '<div class="rv-quote' + (m.closed && m.closed.length ? ' one' : '') + '"><span class="rq-chip">' + quoteItem(qs[0]) +
      (rest.length ? '<button type="button" class="rq-more" aria-expanded="false" title="还引用了另外 ' + rest.length + ' 条 (点开看全)">等 ' + (rest.length + 1) + ' 条</button>' : '') + '</span>' +
      (rest.length ? '<div class="rq-rest" hidden>' + rest.map(quoteItem).join('') + '</div>' : '') + '</div>';
  };
  // 头部尾巴: 「答」「done」是引用块 / 常态本身已说明的, 不再画小标; 留有语义的状态 (progress / need / error / canceled / passed) 与其它 kind (问 / 派 / 系统 …)。
  var kindStatusTail = function (m) {
    var k = m.kind === 'reply' ? '' : (KIND_TAG[m.kind] || '');
    var st = m.status && m.status !== 'done' ? chip(m.status, 'st ' + (ST_CLS[m.status] || '')) : '';
    return chip(k, 'kind') + st;
  };
  // 图片加载失败 (文件被清理 / 无权限 / 格式不支持) 的地址: error 事件登记, 之后重画直接出「无法加载」条, 不再重复请求、也不留 0×0 空框 (M-23)。
  var BAD_IMG = {};
  var fileHTML = function (f) {
    if (f.kind === 'image') {
      var u = 'api/web/media?path=' + encodeURIComponent(f.path || '');
      if (BAD_IMG[u]) return '<span class="rv-imgw bad" title="' + esc(f.name || '') + '">🖼 ' + esc(f.name || '图片') + ' · 无法加载</span>';
      return '<a class="rv-imgw" href="' + esc(u) + '" rel="noopener"><img class="rv-img" src="' + esc(u) + '" alt="' + esc(f.name || '图片') + '" title="' + esc(f.name || '') + '" loading="lazy"></a>';
    }
    return chip('📎 ' + f.name, 'file');
  };
  var bubbleHTML = function (m, o) {
    var quote = o && o.noQuote ? '' : quoteHTML(m);
    var files = (m.files || []).map(fileHTML).join('');
    var body = m.text && m.text.trim() ? md(m.text) : '';
    var rems = remsHTML(m.rems);
    if (!body && !files && !rems && !quote) return '';
    return '<div class="rv-bub">' + quote + (body ? '<div class="rv-tx">' + body + '</div>' : '') +
      (files ? '<div class="rv-files">' + files + '</div>' : '') + rems + '</div>';
  };
  // 消息头 = 一条「去向」, 整条只有一个箭头: 私聊 `发送人 → 收件人`; 群聊 `发送人 —room→ 收件人`, room 名朴素地嵌在箭头线上 (可点跳转)。
  // 缺收件人时群聊只画 `发送人 —room→`。DOM 永远按阅读顺序排, 靠 CSS 镜像:
  // .me (气泡靠右) 整行 row-reverse + 箭头翻成 ←, 发送人总是贴着气泡的那一侧; 窄屏折行而不是溢出。
  // o.toName = 收件人的纯文本名 (dm 时它就是「箭头 + target」里的 target, o.to 的标签不再另画)。
  var routeHead = function (o) {
    var dm = !!o.room && isDmRoom(o.room);
    var arrow = roomArrow(o.room, o.roomLabel, 'rv-arr', dm ? o.toName : '');
    // 去向段 (箭头 / room / 收件人) 单独包一层: 成员+room 聚合过滤视图 (.hl-filtered) 里整段隐藏, 只留发送人与时间/状态等尾巴。
    var route = o.to && !dm ? arrow + o.to : (o.room ? arrow : '');
    var path = o.au + (route ? '<span class="rv-rt-go">' + route + '</span>' : '');
    return '<div class="rv-mh' + (o.cls ? ' ' + o.cls : '') + '"><span class="rv-path">' + path + '</span>' + (o.tail || '') + '</div>';
  };
  // ── 工作台消息行 (chat-workbench-redesign §4.2) ──
  // 一行 = 头像栏 + 消息体。消息体自上而下: 头行 (名字 · 时间 · 至多 1 个状态) → 活动条 / 过程框 (产出这句话的那一轮, 挂在消息内部) → 气泡。
  // 三种权重: 人话 / 普通发言 = 标准气泡; progress = 紧凑行 (无引用、细蓝条); 关账回复 (m.closed) = 交代卡。
  // 「回复」「过程」「行 id」收进 hover 才出现的行内工具条 (触屏常显)。去向 `→ x` 只在有歧义时画。
  // 头像: wizard = 圆角方 + tier emoji (名册节点的 label, 不在前端写 emoji 字面量); 人 = 圆形 + 名字首字 (底色统一为 logo 左节点金 #F2B01E); 系统作者 corps = 圆角方 + corps logo (见 chat.css --corps-logo); 其余 daemon (定时 / 外部) = 灰色齿轮。
  var SYSTEM_IDS = ((typeof WZ !== 'undefined' && WZ.systemAuthors) || []).reduce(function (o, id) { o[id] = 1; return o; }, {});
  var isCorpsWho = function (who) {
    var k = who && who.kind;
    return k === 'system' || (k === 'daemon' && (!who.id || !!SYSTEM_IDS[who.id]));
  };
  // 头像里只放一个字形 (emoji / 首字): label 万一是个名字 (「alice」) 就会在 24px 的方块里折成两行。用 Intl.Segmenter 取第一个 grapheme (ZWJ emoji 不被劈开), 没有就退到 Array.from。
  var glyphOf = function (label) {
    var t = String(label || '').trim();
    if (!t) return '';
    try { if (window.Intl && Intl.Segmenter) { var it = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(t)[Symbol.iterator]().next(); if (it && it.value) return it.value.segment; } } catch (e) { /* 退回 */ }
    return Array.from(t)[0] || '';
  };
  // 「我」的分身 (node.tag==='me', base = user:~<主人 principal 的 base64url>) 用主人自己的头像: 主人名首字 + 金底 (同 human), 其他成员不动。
  // 取主人用 base 解出来的 principal 查名册, 查不到退回分身名去掉 `me-` (me 分身的名字就是 me-<主人名>); 不用「当前查看者」—— 别人的 me 也可能出现在可见 room 里。
  var meFaceOf = function (node) {
    if (!node || node.tag !== 'me') return null;
    var pr = '';
    try { pr = atob(String(node.base || '').replace(/^user:~/, '').replace(/-/g, '+').replace(/_/g, '/')); } catch (e) { /* 认不出就走名字回落 */ }
    var nm = safeName((pr && W.names[pr]) || String(node.name || '').replace(/^me-/, ''));
    var ch = Array.from(String(nm || '?').replace(/^[.@]/, ''))[0] || '?';
    return { ch: ch.toUpperCase(), hue: hueOf(nm) };
  };
  var avatarHTML = function (who, name, nid, cls) {
    var k = who && who.kind, node = nid ? ' data-node="' + esc(nid) + '"' : '';
    var mf = k === 'wizard' && nid ? meFaceOf(nodeOf(nid)) : null;
    if (mf) return '<span class="av-x av-h sq h' + mf.hue + (cls ? ' ' + cls : '') + '"' + node + ' aria-hidden="true">' + esc(mf.ch) + '</span>';
    if (k === 'human') {
      var ch = Array.from(String(name || '?').replace(/^[.@]/, ''))[0] || '?';
      return '<span class="av-x av-h h' + hueOf(name) + (cls ? ' ' + cls : '') + '"' + node + ' aria-hidden="true">' + esc(ch.toUpperCase()) + '</span>';
    }
    // 领主副本 = 领地 avatar; 边长按 cls (xs 20 · sm 24 · 缺省 28, 窄屏消息行缩到 24)。
    if (k === 'wizard' && isLordNode(nodeOf(nid))) return terrAvatarHTML(nodeOf(nid), cls === 'xs' ? 20 : cls === 'sm' || narrow() ? 24 : 28, 'av-x' + (cls ? ' ' + cls : ''), node);
    if (k === 'wizard') return '<span class="av-x av-w' + (cls ? ' ' + cls : '') + '"' + node + ' aria-hidden="true">' + esc(glyphOf(nodeOf(nid).label) || WZ.tierEmoji()) + '</span>';
    if (isCorpsWho(who)) return '<span class="av-x av-c' + (cls ? ' ' + cls : '') + '"' + node + ' aria-hidden="true"></span>';
    return '<span class="av-x av-s' + (cls ? ' ' + cls : '') + '" aria-hidden="true">' + GEAR_SVG + '</span>';
  };
  // 搜索结果里的 30px 头像: 与消息栏同一口径 —— 系统作者 corps 用 logo, 人 👤, 其余节点 emoji。
  var hitAvHTML = function (who, human) {
    if (isCorpsWho(who)) return '<span class="av av-c" aria-hidden="true"></span>';
    var mf = human ? null : meFaceOf(nodeOf(nodeIdOf(who)));
    if (mf) return '<span class="av av-me">' + esc(mf.ch) + '</span>';
    if (!human && isLordNode(nodeOf(nodeIdOf(who)))) return terrAvatarHTML(nodeOf(nodeIdOf(who)), 30, 'av');
    return '<span class="av">' + (human ? '👤' : esc(nodeOf(nodeIdOf(who)).label || WZ.tierEmoji())) + '</span>';
  };
  var whoKey = function (w) { return w.kind + ':' + w.id; };
  var sameWho = function (a, b) {
    if (a.length !== b.length) return false;
    var set = {}; a.forEach(function (w) { set[whoKey(w)] = 1; });
    return b.every(function (w) { return set[whoKey(w)]; });
  };
  // 去向: 显式 to > 唤醒了不止一个人的 wakeTo。答提问人 (to 与 reTo 一致) 是默认情况不画; 只有两个人的 room 里单收件人也不画。
  var shownTo = function (m, ctx) {
    var list = m.to && m.to.length ? m.to : (m.wakeTo && m.wakeTo.length > 1 ? m.wakeTo : []);
    if (!list.length) return [];
    if (m.reTo && m.reTo.length && sameWho(list, m.reTo)) return [];
    if (!ctx && list.length === 1 && (D.members || []).length <= 2) return [];
    return list;
  };
  // 头行状态位: 至多一个。优先级 需要回复 / 出错 > 取消 / passed > 这条派活的账 > 系统类 kind。
  var stPill = function (cls, text, title) { return '<span class="rv-st ' + cls + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>'; };
  var dutyPill = function (m, shown) {
    var ds = m.duties || [];
    if (!ds.length) return '';
    var open = ds.filter(function (d) { return d.open; });
    var nm = function (d) { return safeName(d.holderName || '?'); };
    // 人自己的话上不画「球在人手里」: 成员反问了他 (账的最近一句是 need), 该提醒的是成员那条 need 行 (它自己有「需要回复」), 在这里再标一次「等你 / 逾期」是把别人欠的账记到了人头上。
    var owing = open.filter(function (d) { return !(m.author && m.author.kind === 'human' && d.ball && d.ball.who && d.ball.who.kind === 'human'); });
    if (open.length && !owing.length) return '';
    if (owing.length) {
      var oldest = Math.min.apply(null, owing.map(function (d) { return d.at; }));
      var worst = owing.map(duOfMark).sort(function (a, b) { return DU_RANK.indexOf(duState(a)) - DU_RANK.indexOf(duState(b)); })[0];
      var who = owing.slice(0, 2).map(nm).join(', ') + (owing.length > 2 ? ' 等 ' + owing.length + ' 人' : '');
      // 逾期写清谁欠谁: 处理人欠派活人 (这行的作者)。
      var debt = duState(worst) === 'late' && m.authorName ? ' 欠 ' + safeName(m.authorName) : '';
      return duPill(Object.assign({}, worst, { at: oldest }), { x: who + debt + ' · ' + durText(srvNow() - oldest), title: '这条账还开着: ' + owing.map(nm).join(', ') + ' 还没交代' + (debt ? ' (' + who + debt + ')' : '') });
    }
    var d0 = ds[0], okAll = ds.every(function (d) { return d.status !== 'canceled'; });
    if (ds.length > 1) return duPill({ open: false, status: okAll ? 'done' : 'canceled' }, { x: ds.length + ' 人' });
    var o = { open: false, status: okAll ? 'done' : 'canceled' };
    // 头部已经写了收件人 (→ 处理人) 就不再在徽章里重复一遍名字。
    var holderShown = !!(d0.holder && (shown || []).some(function (w) { return w && w.kind === d0.holder.kind && w.id === d0.holder.id; }));
    var opt = { x: (holderShown ? '' : nm(d0) + ' · ') + '用时 ' + durText((d0.closedAt || d0.at) - d0.at) };
    // 反向定位交付行: 服务端 DutyMark 已给 closeMsg (关掉这条账的那一行); 旧快照没有就仍是一枚静态标。
    if (d0.closeMsg) {
      opt.cls = 'dt-jump';
      opt.title = DU[duState(o)].hint + ' · 点击跳到' + nm(d0) + '交代的那一行';
      opt.attrs = ' data-qid="' + esc(d0.closeMsg) + '" data-qroom="' + esc(m.room || '') + '"';
    }
    return duPill(o, opt);
  };
  // 一条 need 行此刻的态: 只有「被问的人 = 查看者」才有 (WZ.needState, shared/need-view.ts): 'need' = 它在查看者名下开的账还开着 (琥珀); 'replied' = 那账关了 (灰); 其余 (成员↔成员的反问 / 问的是别人 / 查看者是成员 / 老快照没带 holder) = '' 普通气泡。
  var needSt = function (m) { return WZ.needState(m.status, m.duties, viewerKey()); };
  var statusSlot = function (m, shownTo) {
    var ns = needSt(m);
    if (ns) return duPill({ st: ns });
    if (m.status === 'error') return stPill('bad', '出错');
    if (!(m.closed && m.closed.length)) {
      if (m.status === 'canceled' || m.status === 'passed') return duPill({ open: false, status: m.status });
    }
    var dp = dutyPill(m, shownTo);
    if (dp) return dp;
    if (m.status === 'progress') return stPill('go', '进行中');
    var k = { system: '系统', trigger: '定时', 'join-req': '申请入群', file: '文件' }[m.kind];
    return k ? stPill('off', k) : '';
  };
  // 交代卡: 一条关账回复 (m.closed 非空, 服务端按账本折出来的) —— 顶部状态栏说「交代了哪件事 · 用时」, 底部是产物 (commit / ARTIFACT:)。
  // 产物从正文里取: `commit <sha>` 与 `ARTIFACT: <路径>` 是交代的书写约定 (见 charter), 不另加字段。
  var isHandoff = function (m) { return !!(m.closed && m.closed.length && (m.status === 'done' || m.status === 'passed' || m.status === 'canceled')); };
  var artifactsOf = function (text) {
    var t = String(text || ''), commits = [], files = [], m, uniq = function (arr, v) { if (arr.indexOf(v) < 0) arr.push(v); };
    var cre = /\bcommit[s]?\s*[:：]?\s*`?([0-9a-f]{7,40})\b/gi, are = /ARTIFACT\s*[:：]\s*`?([^\s`,;，；]+)/g;
    while ((m = cre.exec(t))) uniq(commits, m[1].slice(0, 9));
    while ((m = are.exec(t))) uniq(files, m[1]);
    return { commits: commits, files: files };
  };
  var COPY_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.6c0-.9-.7-1.6-1.6-1.6H3.6C2.7 2 2 2.7 2 3.6v5.3c0 .9.7 1.6 1.6 1.6h1.9"/></svg>';
  var artifactRow = function (m) {
    var a = artifactsOf(m.text);
    // 有 turn (这条交代是哪一轮写的) = 点 chip 打开 diff (/api/diff 在这一轮的仓库里 git show), 复制退到 chip 尾的小按钮; 认不出轮 = 老样子, 点一下复制。
    var chips = a.commits.map(function (c) {
      return m.turn
        ? '<span class="rv-art commit dv-chip"><button type="button" class="dv-open" data-diff-turn="' + esc(m.turn) + '" data-diff-sha="' + esc(c) + '" title="看 commit ' + esc(c) + ' 的 diff">' + esc(c) + '</button>' +
          '<button type="button" class="dv-cp" data-copy="' + esc(c) + '" title="复制 commit ' + esc(c) + '" aria-label="复制 commit ' + esc(c) + '">' + COPY_SVG + '</button></span>'
        : '<span class="rv-art commit" data-copy="' + esc(c) + '" title="点击复制 commit ' + esc(c) + '">' + esc(c) + '</span>';
    }).concat(
      a.files.map(function (f) { return '<span class="rv-art file" title="' + esc(f) + '">' + esc(f.split('/').pop() || f) + '</span>'; }));
    // 验收证据核验 (warn): daemon 在这条 done 上记了核不到的 commit / 产物, 照实标出来 (没拒收)。
    if (m.unverified && m.unverified.length) chips.push('<span class="rv-art unv" title="daemon 在处理人 workspace 里没核到这些证据; 不在本机的可在正文写 evidence:skip">⚠ 未核到: ' + esc(m.unverified.join('、')) + '</span>');
    // 被提问方 / host / parent 原位改过 (chat_ask amend): 正文已是改后的, 标一下免得对不上自己读过的版本。
    if (m.amendedAt) chips.push('<span class="rv-art amd" title="这条 duty 被原位修改过 (正文 / 前置 / 处理人), 显示的是最新版">✎ 已改</span>');
    return chips.length ? '<div class="rv-arts">' + chips.join('') + '</div>' : '';
  };
  var handoffHTML = function (m) {
    var c = m.closed[0], ok = c.status === 'done' || c.status === 'passed';
    var st = c.status === 'passed' ? 'passed' : ok ? 'ok' : 'off';   // 状态词来自同一张 DU 表, 与 pill / 事项卡一字不差
    // 卡头里状态徽章与引文 chip 各自是一个可点的反推钮: 引文 chip 跳回被引用的原消息 (c.ask),
    // 徽章跳同一行 (沿用旧行为)。旧数据没有 c.ask 时两者退回静态 span, 不给按钮也不绑 data-qid。
    var ask = c.ask ? String(c.ask) : '', qroom = esc(m.room || '');
    var jumpTip = '点击跳到' + safeName(c.askerName || '?') + '派活的那一行';
    var who = (c.askerName ? '<span class="rv-hw" title="拍单 / 交代任务者: ' + esc(safeName(c.askerName)) + '">' + esc(safeName(c.askerName)) + '</span><span class="rv-hp">：</span>' : '') +
      (c.title ? '<span class="rv-ht">' + esc(clipText(c.title, 60)) + '</span>' : '');
    var bar = '<div class="rv-hbar">' +
      (ask
        ? '<button type="button" class="du-wd st-' + st + ' dt-jump" data-du="' + st + '" data-qid="' + esc(ask) + '" data-qroom="' + qroom + '" title="' + esc(jumpTip) + '">' + duWordHTML(st) + '</button>'
        : '<span class="du-wd st-' + st + '" data-du="' + st + '">' + duWordHTML(st) + '</span>') +
      (ask
        ? '<button type="button" class="rv-hh rv-hj dt-jump" data-qid="' + esc(ask) + '" data-qroom="' + qroom + '" title="' + esc('点击跳回被引用的原消息 · ' + (c.askerName ? safeName(c.askerName) + ' 派活的那一行' : '原消息')) + '">' + who + '</button>'
        : '<span class="rv-hh">' + who + '</span>') +
      (m.closed.length > 1 ? '<span class="rv-hm">+' + (m.closed.length - 1) + '</span>' : '') +
      '<span class="rv-hd2">用时 ' + esc(durText(c.closedAt - c.at)) + '</span></div>';
    var body = m.text && m.text.trim() ? md(m.text) : '';
    var files = (m.files || []).map(fileHTML).join('');
    return '<div class="rv-bub rv-card ' + (c.status === 'done' ? 'ok' : 'off') + '">' + bar + '<div class="rv-cb">' + (body ? '<div class="rv-tx">' + body + '</div>' : '<p class="rv-empty">(无正文)</p>') +
      (files ? '<div class="rv-files">' + files + '</div>' : '') + remsHTML(m.rems) + artifactRow(m) + '</div></div>';
  };
  // ── 本轮提交 diff (交代卡的 commit chip / 过程块的「diff」→ /api/diff): 以 git 为准, 服务端在这一轮的仓库里 git show ──
  // 画成弹层, 不进消息流 (4s 轮询重画碰不到它); 多个 commit = 顶上一排页签。正文交给 diff2html (ui-base 包, MIT):
  // 文件列表 / 按文件折叠 / 字级增删 / 逐行 ⇄ 并排; 库第一次开弹层才懒加载 (壳上 data-diff-js / data-diff-css 的带版本 URL), 语法高亮借 vendor.js 的 hljs。
  // 大 diff (598 个文件的提交) 的代价在 hljs、行配对和整份 DOM 的样式 / 排版上: 超阈值关掉行配对, 先接前 DV_FIRST 个文件、其余空闲时分批接,
  // 文件滚到视口附近才逐个上高亮 (见 dvDraw)。
  var DV = { el: null, turn: '', shas: [], cur: '', data: {} };
  var DV_FMT_KEY = 'corps.diff.format';
  var DV_FMTS = [['line-by-line', '逐行'], ['side-by-side', '并排']];
  var DV_BIG_LINES = 2000, DV_BIG_FILES = 150;   // 超任一项 = 关掉行配对 (matching: 'lines' 按行相似度配对增删行, 大 diff 上是平方级)
  var dvFmt = function () {
    try { return localStorage.getItem(DV_FMT_KEY) === 'side-by-side' ? 'side-by-side' : 'line-by-line'; } catch (e) { return 'line-by-line'; }
  };
  // 顶栏的两个开关, 各记一个 localStorage 键 ('1' = 开): 换行交给 diff2html 自己的 wrapLines (要重画: 并排时它改画成一张四列的表,
  // 左右同一行天然等高、行号列是静态的单元格不跟着折); 全屏只是弹层上一个 class (不重取、不重画)。
  var DV_OPTS = [['wrap', 'corps.diff.wrap', '换行', '自动换行: 长行在单元格内折行'], ['full', 'corps.diff.full', '全屏', '弹层铺满窗口']];
  var dvOptKey = function (o) { return DV_OPTS.filter(function (x) { return x[0] === o; })[0][1]; };
  var dvOpt = function (o) { try { return localStorage.getItem(dvOptKey(o)) === '1'; } catch (e) { return false; } };
  var dvSetOpt = function (o, on) { try { localStorage.setItem(dvOptKey(o), on ? '1' : '0'); } catch (e) { /* 存不了就只管这一次 */ } };
  var dvLib = null;
  // 库 (js + css) 只取一次; 失败不记住, 下次开弹层重取。css 等它 onload 再画, 免得先闪一屏没样式的表格。
  var dvLoadLib = function () {
    if (window.Diff2HtmlUI) return Promise.resolve(window.Diff2HtmlUI);
    if (dvLib) return dvLib;
    var b = document.body;
    var tag = function (el) { return new Promise(function (ok, no) { el.onload = ok; el.onerror = no; document.head.appendChild(el); }); };
    var css = document.createElement('link'); css.rel = 'stylesheet'; css.href = b.getAttribute('data-diff-css') || 'chat/diff.css';
    var js = document.createElement('script'); js.src = b.getAttribute('data-diff-js') || 'chat/diff.js';
    dvLib = Promise.all([tag(css), tag(js)]).then(function () {
      if (!window.Diff2HtmlUI) throw new Error('diff2html 没加载上');
      return window.Diff2HtmlUI;
    });
    dvLib.catch(function () { dvLib = null; css.remove(); js.remove(); });
    return dvLib;
  };
  var dvKey = function (e) { if (e.key === 'Escape' && DV.el) { e.preventDefault(); e.stopPropagation(); dvClose(); } };
  var dvClose = function () {
    if (!DV.el) return;
    dvStop();
    DV.el.remove(); DV.el = null;
    document.removeEventListener('keydown', dvKey, true);
  };
  var dvMetaHTML = function (c, truncated) {
    var more = truncated ? Math.max(0, (c.stat || []).length - c.files.length) : 0;
    return '<div class="dv-meta"><div class="dv-subj">' + esc(c.subject || '(无标题)') + '</div>' +
      '<div class="dv-sub"><code class="dv-sha" title="' + esc(c.sha) + '">' + esc(c.short || c.sha.slice(0, 9)) + '</code>' +
        (c.author ? ' · ' + esc(c.author) : '') + (c.at ? ' · ' + esc(fmtDay(c.at)) : '') + (c.summary ? ' · ' + esc(c.summary) : '') + '</div>' +
      (c.body ? '<pre class="dv-msg">' + esc(c.body) + '</pre>' : '') + '</div>' +
      (truncated ? '<div class="dv-trunc">diff 太大, 已截断: 只显示前 ' + c.files.length + ' 个文件' + (more ? ', 还有 ' + more + ' 个没显示' : '') + ', 截在最后一个完整的 hunk。完整内容在本机跑 <code>git show ' + esc(c.short || c.sha) + '</code>。</div>' : '');
  };
  // 大 diff 的首屏: diff2html 一次生成整份 html (文档外解析, 不算样式 / 排版), 先接上文件列表与前 DV_FIRST 个文件, 其余分批在空闲时接;
  // 每个文件套一层壳 .dv-fbox, 以壳为根各起一个 Diff2HtmlUI 只绑它自己的折叠 / 吸顶 / 并排同步滚动, 滚到视口附近才跑 highlightCode。
  var DV_FIRST = 30, DV_BATCH = 40;
  var dvStop = function () {
    if (DV.io) DV.io.disconnect();
    clearTimeout(DV.tm);
    DV.io = null; DV.tm = 0; DV.flush = null;
  };
  var dvDraw = function (host, c) {
    dvStop();
    if (!c.patch) { host.innerHTML = '<div class="dv-none">' + (c.files.length ? '没有能完整显示的 hunk (第一个文件就超了上限)' : '这个提交没有改动文件') + '</div>'; return; }
    var lines = c.files.reduce(function (n, f) { return n + f.hunks.reduce(function (a, h) { return a + h.lines.length; }, 0); }, 0);
    var big = lines > DV_BIG_LINES || c.files.length > DV_BIG_FILES;
    var t0 = performance.now(), UI = window.Diff2HtmlUI, hljs = window.hljs || undefined;
    var cfg = {
      outputFormat: dvFmt(), drawFileList: c.files.length > 1, fileListToggle: true, fileListStartVisible: true,
      fileContentToggle: true, stickyFileHeaders: true, synchronisedScroll: true, colorScheme: 'light',
      diffStyle: 'word', matching: big ? 'none' : 'lines', highlight: !!hljs, wrapLines: dvOpt('wrap'),
    };
    var tpl = document.createElement('template');
    tpl.innerHTML = new UI(host, c.patch, cfg, hljs).diffHtml;
    var pending = Array.prototype.slice.call(tpl.content.querySelectorAll('.d2h-file-wrapper'));
    var root = pending.length ? pending[0].parentNode : null;
    pending.forEach(function (w) { w.remove(); });
    host.appendChild(tpl.content);
    new UI(host, '', cfg).fileListToggle(true);
    var scroller = DV.el.querySelector('.dv-bd');
    var hl = function (box) { if (hljs) new UI(box, '', cfg, hljs).highlightCode(); };
    var io = hljs && typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { io.unobserve(e.target); hl(e.target); } });
    }, { root: scroller, rootMargin: '800px 0px' }) : null;
    var mount = function (ws) {
      ws.forEach(function (w) {
        var box = document.createElement('div');
        box.className = 'dv-fbox';
        box.appendChild(w);
        root.appendChild(box);
        var u = new UI(box, '', cfg);
        u.fileContentToggle(); u.stickyFileHeaders();
        if (cfg.outputFormat === 'side-by-side' && !cfg.wrapLines) u.synchronisedScroll();   // 换行时并排是一张表, 没有左右两栏可同步
        if (io) io.observe(box); else hl(box);
      });
      if (!pending.length) host.setAttribute('data-done', '1');
    };
    var step = function () { mount(pending.splice(0, DV_BATCH)); if (pending.length) DV.tm = setTimeout(step, 0); };
    DV.io = io;
    DV.flush = function () { clearTimeout(DV.tm); mount(pending.splice(0)); };
    mount(pending.splice(0, DV_FIRST));
    if (pending.length) DV.tm = setTimeout(step, 0);
    host.setAttribute('data-big', big ? '1' : '0');
    // 首屏耗时 (生成 + 前 DV_FIRST 个文件上 DOM, 到下一帧): 记在节点上给验收脚本读。
    requestAnimationFrame(function () { host.setAttribute('data-ms', String(Math.round(performance.now() - t0))); });
  };
  var dvOptsRender = function () {
    DV.el.classList.toggle('dv-full', dvOpt('full'));
    DV.el.querySelector('.dv-opts').innerHTML = DV_OPTS.map(function (o) {
      var on = dvOpt(o[0]);
      return '<button type="button" class="dv-fm dv-op' + (on ? ' on' : '') + '" data-dv-opt="' + o[0] + '" aria-pressed="' + on + '" title="' + o[3] + '">' + o[2] + '</button>';
    }).join('');
  };
  var dvRender = function () {
    if (!DV.el) return;
    var d = DV.data[DV.cur], bd = DV.el.querySelector('.dv-bd'), fmt = dvFmt();
    DV.el.querySelector('.dv-tabs').innerHTML = DV.shas.length > 1 ? DV.shas.map(function (s) {
      return '<button type="button" class="dv-tab' + (s === DV.cur ? ' on' : '') + '" data-dv-sha="' + esc(s) + '">' + esc(s.slice(0, 9)) + '</button>';
    }).join('') : '';
    DV.el.querySelector('.dv-fmt').innerHTML = DV_FMTS.map(function (f) {
      return '<button type="button" class="dv-fm' + (f[0] === fmt ? ' on' : '') + '" data-dv-fmt="' + f[0] + '" aria-pressed="' + (f[0] === fmt) + '">' + f[1] + '</button>';
    }).join('');
    dvOptsRender();
    bd.scrollTop = 0;
    if (!d || d.err || !d.lib) {
      dvStop();
      bd.innerHTML = !d ? '<div class="dv-none">读取中…</div>' : d.err ? '<div class="dv-none dv-err">' + esc(d.err) + '</div>' : '<div class="dv-none">载入渲染库…</div>';
      return;
    }
    bd.innerHTML = dvMetaHTML(d.commit, d.truncated) + '<div class="dv-d2h"></div>';
    dvDraw(bd.querySelector('.dv-d2h'), d.commit);
  };
  var dvErr = function (r) { return !r ? '取不到' : r.available === false ? '此处不可用: 这个部署没有接 git 读口' : r.error || '取不到'; };
  var dvLoad = function (sha) {
    var turn = DV.turn;
    DV.cur = sha; dvRender();
    if (DV.data[sha]) return;
    var lib = dvLoadLib().then(function () { return true; }, function () { return false; });
    api('api/diff', { turn: turn, sha: sha }).then(function (r) {
      if (DV.turn !== turn) return;
      DV.data[sha] = r && r.ok && r.commit ? r : { err: dvErr(r) };
      if (DV.cur === sha) dvRender();
      return lib.then(function (ok) {
        if (DV.turn !== turn || DV.data[sha].err) return;
        if (ok) DV.data[sha].lib = true; else { DV.data[sha] = { err: 'diff 渲染库没加载上 (网络错误), 关掉再开一次重试' }; }
        if (DV.cur === sha) dvRender();
        if (!ok) delete DV.data[sha];
      });
    }).catch(function () {
      if (DV.turn !== turn || DV.cur !== sha) return;
      DV.data[sha] = { err: '网络错误, 取不到 diff' }; dvRender(); delete DV.data[sha];   // 网络错误不记住: 再点一次页签重取
    });
  };
  // turn = 哪一轮 (交代卡 = 写下这条交代的那一轮; 过程块 = 这一段所在的轮); shas 空 = 先问服务端这一轮有哪些提交。
  var openDiff = function (turn, shas) {
    dvClose();
    DV = { el: null, turn: turn, shas: shas.slice(), cur: '', data: {}, io: null, tm: 0, flush: null };
    dvLoadLib().catch(function () { /* dvLoad 里报 */ });   // 与 /api/diff 并行取库
    var m = document.createElement('div');
    m.className = 'web-modal dv-modal';
    m.innerHTML = '<div class="wm-card wm-diff" role="dialog" aria-modal="true" aria-label="提交 diff">' +
      '<div class="dv-head"><span class="dv-t">提交 diff</span><span class="dv-tabs" role="tablist"></span>' +
      '<span class="dv-fmt" role="group" aria-label="视图"></span><span class="dv-fmt dv-opts" role="group" aria-label="显示"></span>' +
      '<button type="button" class="dv-x" title="关闭 (Esc)" aria-label="关闭">' + CLR_SVG + '</button></div><div class="dv-bd"></div></div>';
    document.body.appendChild(m);
    DV.el = m;
    document.addEventListener('keydown', dvKey, true);
    m.addEventListener('mousedown', function (e) { if (e.target === m) dvClose(); });
    m.addEventListener('click', function (e) {
      if (e.target.closest('.dv-x')) { dvClose(); return; }
      var tb = e.target.closest('.dv-tab');
      if (tb) { dvLoad(tb.getAttribute('data-dv-sha')); return; }
      var op = e.target.closest('.dv-op');
      if (op) {
        var o = op.getAttribute('data-dv-opt');
        dvSetOpt(o, !dvOpt(o));
        if (o === 'wrap') dvRender(); else dvOptsRender();   // 全屏只换尺寸: 不重画 diff
        return;
      }
      var fm = e.target.closest('.dv-fm');
      if (fm) {
        if (fm.getAttribute('data-dv-fmt') === dvFmt()) return;
        try { localStorage.setItem(DV_FMT_KEY, fm.getAttribute('data-dv-fmt')); } catch (x) { /* 存不了就只管这一次 */ }
        dvRender();
        return;
      }
      // 文件列表的锚点 (#d2h-xxxx) 不改地址栏 (页面自己的路由也读 hash): 在弹层里滚过去。
      var a = e.target.closest('.d2h-file-list a[href^="#"]');
      if (a) {
        e.preventDefault();
        var id = a.getAttribute('href').slice(1);
        if (!document.getElementById(id) && DV.flush) DV.flush();   // 还没接上的文件: 先全部接上再滚
        var to = document.getElementById(id);
        if (to) to.scrollIntoView({ block: 'start' });
      }
    });
    if (shas.length) { dvLoad(shas[0]); return; }
    dvRender();
    api('api/diff', { turn: turn }).then(function (r) {
      if (DV.turn !== turn || !DV.el) return;
      var cs = r && r.ok && r.commits ? r.commits.filter(function (c) { return c.sha; }) : [];
      if (!cs.length) { DV.data[''] = { err: r && r.ok && r.available !== false ? '这一轮没有认得出的提交' : dvErr(r) }; dvRender(); return; }
      DV.shas = cs.map(function (c) { return c.sha; });
      dvLoad(DV.shas[0]);
    }).catch(function () { if (DV.turn === turn) { DV.data[''] = { err: '网络错误, 取不到 diff' }; dvRender(); } });
  };
  // 入口 (chip 的 .dv-open / 过程块触发条里的 .rv-tpb-diff) 在捕获阶段截走: 不顺带展开过程块、不触发 chip 的复制 / 行高亮。
  document.addEventListener('click', function (e) {
    var t = e.target.closest && e.target.closest('[data-diff-turn]');
    if (!t) return;
    e.preventDefault(); e.stopPropagation();
    openDiff(t.getAttribute('data-diff-turn'), (t.getAttribute('data-diff-sha') || '').split(' ').filter(Boolean));
  }, true);
  document.addEventListener('keydown', function (e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('rv-tpb-diff')) { e.preventDefault(); e.stopPropagation(); e.target.click(); }
  }, true);
  // 被转发 / 派到别的 room 的去向 (服务端 fwd: 子行的 for = 这一行, 住在另一个 room): 一枚钮一个去处, 点了跳到被转发后的那一行。
  // ── current member (视角主体) ──
  // 无论打开的是某成员的全部记录还是某个 room, 都有一个视角主体, user 只是它视角里的来客: 它的话靠右, 输入区 (user 在说话) 靠左。
  // 取法 (纯函数, 返回「这个人是不是 current member」的判断; 没有主体返回 null):
  //   成员视图 (没选 room): D.role 本人;
  //   room 视图: D.role 是该 room 的 wizard 成员 → 它; 否则 room 的 host (wizard); 再否则 room 里第一个 wizard 成员。
  //   纯人 room (没有 wizard) = 无主体: 调用方保持旧布局 (人 / 视角 me 靠右, 其余靠左, 输入区靠右), 同样不写「发给 xx」。
  var viewMember = function (o) {
    if (!o.inRoom) return o.isRole ? function (w) { return !!w && w.kind === 'wizard' && o.isRole(w); } : null;
    var wz = (o.members || []).filter(function (m) { return m.kind === 'wizard'; });
    var pick = wz.filter(o.isRole)[0] || wz.filter(function (m) { return m.host; })[0] || wz[0];
    return pick ? function (w) { return !!w && w.kind === 'wizard' && w.id === pick.id; } : null;
  };
  // 这一页的主体判断 (回显 / 气泡 / 输入区共用)。成员视图只在 D.role 是 wizard 时有主体 (人的主页 / human 角色页没有)。
  var curMember = function () {
    var inRoom = D.mode === 'room' && !!D.roomId;
    if (!inRoom && !(D.mode === 'wizard' && !D.roomId && !!D.role && !/^human:/.test(D.role))) return null;
    var isRole = function (w) { return isRoleId(nodeIdOf({ kind: w.kind, id: w.id })) || (!!D.uid && w.id === D.uid && w.kind === 'wizard'); };
    if (inRoom) {
      // 页面级 current member (= D.role, 与 URL role 一致) 是本 room 成员就取它 (含人), 否则回落 host / 第一个 wizard。
      var pick = (D.members || []).filter(isRole)[0];
      if (pick) return function (w) { return !!w && w.kind === pick.kind && w.id === pick.id; };
    }
    return viewMember({ inRoom: inRoom, members: D.members, isRole: isRole });
  };
  // 引用转发 (账本 forward → 服务端 quoted): 原作者 + 截取画成引用块, 点了跳回原行; 本行正文 (增量) 照常画在下面。
  var quotedHTML = function (m) {
    var q = m.quoted;
    if (!q || !q.length) return '';
    return q.map(function (x) {
      return '<blockquote class="rv-quo"><button type="button" class="rv-quoh dt-jump" data-qid="' + esc(x.id) + '" data-qroom="' + esc(x.room) + '" title="点击跳到原行">↪ 转发 ' + esc(safeName(x.authorName)) + '</button>' +
        '<div class="rv-quot">' + md(x.text) + (x.cut ? '<p class="rv-empty">…(截取, 点上面看全文)</p>' : '') + '</div></blockquote>';
    }).join('');
  };
  var fwdHTML = function (m) {
    var f = m.fwd;
    if (!f || !f.length) return '';
    return '<div class="rv-fwd"><span class="rv-fwdk">↗ 转出</span>' + f.slice(0, 4).map(function (x) {
      var to = (x.toNames || []).map(safeName).join('、') || '?';
      return '<button type="button" class="rv-fwdb dt-jump" data-qid="' + esc(x.id) + '" data-qroom="' + esc(x.room) + '" data-qturn="1" title="' +
        esc((x.kind === 'task' ? '派活' : '提问') + '给 ' + to + ' · ' + (x.roomLabel || x.room) + ' · 点击跳到被转发后的那一行') + '">' + esc(to) + '<i>' + (x.kind === 'task' ? '派活' : '提问') + '</i></button>';
    }).join('') + (f.length > 4 ? '<span class="rv-fwdk">+' + (f.length - 4) + '</span>' : '') + '</div>';
  };
  // ── .me 的「发生地」小标 ──
  // me-room 里用户的话带「他在哪个 room 说的」(服务端 m.src, 账本行本来就有; 只有种类 m.srcClass, 名字不下发)。
  // 名字按本页看得到的 room 取 (roomById 是按查看范围裁过的世界): 看得到 = 「room 名 · 种类」且可点跳过去; 看不到 = 只给种类短代号, 不可点, 也不泄露 room 名。
  // 同一发生地连着说好几句只在第一句挂 (调用方传上一句的 src); 小号弱化字, 不进气泡, 不抢正文。
  // 只有服务端给了 src 的行才有 (me-room 里的人话); 账本行与时间轴的注入行 (kind 'in') 同一口径。
  var originOf = function (m) { return m && m.src ? String(m.src) : ''; };
  var originHTML = function (m, prevSrc) {
    var src = originOf(m);
    if (!src || src === prevSrc) return '';
    var r = roomById(src), cls = m.srcClass || {};
    var kw = (r && r.kindShort) || cls.kindShort || '';
    var name = r ? roomNameOf(r, src) : shortRoom(src, { kindShort: kw });
    // 帖子的名字本身已带「帖 xxxxxx」, 种类词不再重复; 其余「名 · 群 / 单聊」。
    var label = r && kw && name.indexOf(kw.charAt(0)) !== 0 ? name + ' · ' + kw : name;
    var tip = '发生地: ' + (r ? roomNameOf(r, src) + ' · ' : '') + (kw || '') + ' · ' + src + (r ? ' (点击跳过去)' : ' (没有查看权限)');
    return r
      ? '<button type="button" class="rv-from go" data-jump-room="' + esc(src) + '" title="' + esc(tip) + '"><i class="rv-pin" aria-hidden="true"></i><span>' + esc(label) + '</span></button>'
      : '<span class="rv-from" title="' + esc(tip) + '"><i class="rv-pin" aria-hidden="true"></i><span>' + esc(label) + '</span></span>';
  };
  // noDg: 同一轮说了好几句时, 活动条只挂在第一句上 (listHTML / streamHTML 按轮记)。
  // corps 系统通知 (kind=system、作者是系统身份; 「会话已结束」「room 改名」…): 一行居中小灰字, 无头像无作者名, 与成员进出同款 (noteHTML)。
  // 多行的 (/usage /help 的报表、带代码块的回执) 是内容不是通知, 仍走下面的折叠气泡。
  // 系统行正文开头的 `[corps] ` 头: 居中灰字本身就说明是系统通知, 头只是 IM 里认作者用的, 这里去掉 (读侧认两代品牌, 同 SYSTEM_IDS)。
  var SYS_HEAD_RE = new RegExp('^\\[(?:' + Object.keys(SYSTEM_IDS).join('|') + ')\\]\\s*');
  // 改名行 (daemon renameNoticeText: `✏️ room 改名: 旧 → 新`): 只说改成了什么, 旧名 (常是首句自动摘要的长文) 不显示。
  // 名字里也可能有 ` → `: 旧名多是长摘要, 新名短, 按最后一个切。
  var RENAME_RE = /^✏️ room 改名: ([\s\S]*) → ([\s\S]*)$/;
  var renameNote = function (text) {
    var x = RENAME_RE.exec(text);
    if (!x) return null;
    var to = x[2] === '(清空)' ? '' : x[2];
    return { to: to, text: to ? '✏️ 改名为「' + to + '」' : '✏️ 清掉了 room 名' };
  };
  // 侧栏预览同一个读法 (预览服务端截到 80 字, 截掉了新名就只去头)。
  var lastPv = function (last) {
    var t = flatText(last.preview);
    if (!isCorpsWho(last.author)) return t;
    t = t.replace(SYS_HEAD_RE, '');
    var rn = renameNote(t);
    return rn ? rn.text : t;
  };
  // 跨 room 视图 (ctx) 给系统行尾挂「 · room 显示名」; 改名后显示名就是新名, 与主文「改名为「新名」」重复 —— 相同时不挂。
  var sysNoteOf = function (m, ctx) {
    var text = String(m.text).trim().replace(SYS_HEAD_RE, ''), rn = renameNote(text);
    var label = ctx && !(rn && rn.to && m.roomLabel === rn.to) ? m.roomLabel : '';
    return { id: m.id, note: 'sys' + (rn ? ' rename' : ''), text: rn ? rn.text : text, ctx: '', room: m.room, roomLabel: label, at: m.at };
  };
  var isSysNotice = function (m) { return m.kind === 'system' && isCorpsWho(m.author) && !/\n/.test(String(m.text || '').trim()); };
  // ── 切视角 (气泡右下角的 →): 左侧某成员的气泡右下角一枚 →, 点了换到 <member: 发送者, room: 这条消息的 room> 组合视图
  // (发送者的全部记录为底, 这个 room 高亮; 它的话翻到右边, 过程块换成它的)。走 openMember: 压返回栈, 顶栏 ← / 浏览器后退回来。
  // 点的那条消息在新视图里摆回点击前的高度, 前后都在的气泡 / 头像用 FLIP 从原位置滑到新位置。
  var POV_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3 8h9.2M8.6 4.2 12.4 8l-3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var povTarget = function (who) {
    if (!who || !who.id || who.kind !== 'wizard') return '';
    return W.uidTargets[who.id] || ('uid:' + who.id);
  };
  var povBtn = function (role, room, name) {
    return role && room ? '<button type="button" class="rv-pov" data-pov="' + esc(role) + '" data-pov-room="' + esc(room) + '" title="' + esc('切到 ' + safeName(name || '') + ' 的视角, 定位到这条 (它的话换到右边)') + '" aria-label="切到发送者的视角">' + POV_SVG + '</button>' : '';
  };
  // FLIP: 记下每颗气泡 / 头像的位置 (First), 重画后 (Last) 反推位移 (Invert) 再放掉 (Play)。
  var flipSnap = function () {
    var m = {};
    inner.querySelectorAll('.rv-msg[data-id] > .rv-body, .rv-msg[data-id] > .rv-avc').forEach(function (el) {
      var r = el.getBoundingClientRect();
      if (r.bottom > -300 && r.top < window.innerHeight + 300) m[el.parentNode.getAttribute('data-id') + '|' + el.className] = r;
    });
    return m;
  };
  var flipPlay = function (snap) {
    if (!document.body.animate || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) return 0;
    var n = 0;
    inner.querySelectorAll('.rv-msg[data-id] > .rv-body, .rv-msg[data-id] > .rv-avc').forEach(function (el) {
      var o = snap[el.parentNode.getAttribute('data-id') + '|' + el.className];
      if (!o) return;
      var r = el.getBoundingClientRect(), dx = o.left - r.left, dy = o.top - r.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      el.animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.2,.7,.2,1)' });
      n++;
    });
    return n;
  };
  // S.povFlip 一直留到 /api/wizard 回包画完: 本地缓存先画一次 (FLIP 在这次), 回包再画时只把那条消息摆回原高度 (applyWizardResp 默认滚到底)。
  // art = 点的那条消息; 注入拆出的入消息 (data-lid = 账本行 id) 在发送者的视图里是它自己的账本行, 按账本行 id 找回来。
  var povGo = function (role, room, art) {
    var id = art && (art.getAttribute('data-lid') || art.getAttribute('data-id'));
    var p = { id: id, top: id ? art.getBoundingClientRect().top : null, snap: flipSnap() };
    S.povFlip = p;
    Promise.resolve(openMember(role, room)).then(function () { if (S.povFlip === p) S.povFlip = null; });
  };
  var povLand = function () {
    var p = S.povFlip, a = p && p.top !== null && rowEl(p.id);
    if (!a) return;
    thread.scrollTop += a.getBoundingClientRect().top - p.top;
    if (!p.played) { p.played = true; flipPlay(p.snap); }
  };
  var msgHTML = function (m, ctx, cont, prevSrc) {
    if (isSysNotice(m)) return noteHTML(sysNoteOf(m, ctx));
    var author = nodeIdOf(m.author);
    // 「我」只有一个: 已登录 = 登录人 (只有 ta 的话靠右, 视角成员回左); 没登录 = 当前视角 (role)。room 选中与否都一样。
    // 有 current member (视角主体) 时视角翻转: 靠右的是它自己的话, user (含已登录的我) 与别的成员都回左; room 视图 / 成员视图同一套。没有 (纯人 room) 才走下面旧的「我」判定。
    var cur = curMember();
    var me = cur ? cur(m.author)
      : webWho() ? isWebMe(m.author)
      : m.author.kind === 'human' ? author === D.role
      : m.author.kind === 'wizard' && (isRoleId(author) || (!!D.uid && m.author.id === D.uid));
    var to = shownTo(m, ctx), hand = isHandoff(m), prog = m.status === 'progress';
    var room = ctx && m.roomLabel ? m.room : '';
    if (room && !to.length && isDmRoom(room)) to = dmPeerOf(m);
    // 并进来的 web 对话的行: 一枚很小的中性来源标 (同一条线, 不分两段); 行仍带自己的 room 与 id。
    var src = !ctx && D.mode === 'room' && D.roomId && m.room && m.room !== D.roomId && /^web:/.test(m.room) ? '<span class="rv-src" title="这一句来自你和 ta 的网页对话 (与这个对话合在一条线上)">网页</span>' : '';
    var tools = '<div class="rv-tools">' + webReplyBtn(m) + '<code class="rv-id" title="消息 id (chat_reply 的 re 写它)">' + esc(m.id) + '</code></div>';
    // 工具条 (过程 / 回复 / 行 id) 挂在头行尾端: 与 sender 行同高同线, hover 才显 (无头行的合并句留在 .rv-body 里绝对定位)。
    var dm = !!room && isDmRoom(room);
    var arw = roomArrow(room, m.roomLabel, 'rv-arw', dm ? whoNames(to) : '');
    var route = to.length || room ? '<span class="rv-to">' + arw + (to.length && !dm ? '<span class="rv-tos">' + whoTags(to) + '</span>' : '') + '</span>' : '';
    var head = '<div class="rv-hd"><span class="rv-au ' + esc(m.author.kind) + '" data-node="' + esc(author) + '">' + esc(m.authorName) + '</span>' +
      (route ? '<span class="rv-rt-go">' + route + '</span>' : '') + src +
      '<time title="' + esc(fmtDay(m.at)) + '">' + esc(fmtDay(m.at)) + '</time>' + statusSlot(m, to) + tools + '</div>';
    var v = D.verdicts && D.verdicts[m.id];
    var verdict = v ? '<div class="rv-verdict">感知 → ' + esc((v.toNames || []).join(', ')) + (v.why ? ' · ' + esc(v.why) : '') + '</div>' : '';
    var bub = quotedHTML(m) + (hand ? handoffHTML(m) : (bubbleHTML(m, { noQuote: prog }) || (m.quoted && m.quoted.length ? '' : '<div class="rv-bub"><p class="rv-empty">(无正文)</p></div>')));
    // 左侧成员的气泡 (不是「我」) 右下角一枚 →: 切到它的视角 (见 povGo)。交代卡 (handoff) / 只有转发引用块的, 挂在最后那个容器 (卡 / 引用块) 里。
    // 当前 member 自己的气泡不挂任何东西: 写下它的那次调用 (chat_reply / chat_say …) 在它之前的过程块里 (turn-digest segmentsOf)。
    var corner = me ? '' : povBtn(povTarget(m.author), m.room, m.authorName);
    if (corner) bub = bub.replace(/<\/(div|blockquote)>$/, function (end) { return corner + end; });
    return '<article class="rv-msg wb ' + (me ? 'me' : 'them') + ' k-' + esc(m.kind) + (prog ? ' st-prog' : '') + (needSt(m) === 'need' ? ' st-need' : '') + (m.status === 'error' ? ' st-err' : '') + (hand ? ' hand' : '') + (cont ? ' cont' : '') + (m.author && (m.author.kind === 'system' || m.author.kind === 'daemon') ? ' by-sys' : '') + '" data-id="' + esc(m.id) + '"' + (m.turn ? ' data-turn="' + esc(m.turn) + '"' : '') + (m.room ? ' data-hl-room="' + esc(m.room) + '"' : '') + (hlSysMsg(m) ? ' data-hl-sys="1"' : '') + '>' +
      '<div class="rv-avc">' + (cont ? '' : avatarHTML(m.author, m.authorName, author)) + '</div>' +
      '<div class="rv-body">' + (cont ? tools : head) +
      // 过程发生在这句话之前: 活动条 / 过程框排在头与气泡之间, 与一轮里「先过程、后回复」的时间顺序一致。
      bub + needActHTML(m) + originHTML(m, prevSrc) + verdict + fwdHTML(m) + '</div></article>';
  };
  // 成员进出 = 居中的小号灰色系统通知 (服务端已把同类连续变动折成一条, 文案也是它写好的)。
  // 改名行说的是它所属 room 的事: 仍是系统行 (data-hl-sys, 不当缺省落点), 但带 data-hl-own —— 高亮按自己的 room 上色、过滤到该 room 时留着 (paintMemberHL)。
  var noteHTML = function (n) {
    return '<div class="rv-sys ' + esc(n.note || n.kind || '') + '" data-id="' + esc(n.id) + '" data-hl-sys="1"' + (n.room ? ' data-hl-room="' + esc(n.room) + '"' : '') + (n.room && /\brename\b/.test(n.note || '') ? ' data-hl-own="1"' : '') + '><span>' + esc(n.text) +
      (n.roomLabel ? ' · ' + esc(n.roomLabel) : '') + '</span><time>' + esc(fmtDay(n.at || n.ts)) + '</time>' +
      (n.ctx ? '<div class="rv-sys-ctx">' + esc(n.ctx) + '</div>' : '') + '</div>';
  };
  // <notes-merge>: 通知按 at 插进已加载的那一段消息里; 还有更早的页 (earlier) 时, 早于最早一条已加载消息的通知先不画 (翻到那一页才出现)。
  var mergeNotes = function (msgs, notes, earlier, cards, procs) {
    var from = earlier && msgs.length ? msgs[0].at : 0;
    var evs = (notes || []).filter(function (n) { return n.at >= from; }).map(function (n) { return { at: n.at, note: n }; })
      .concat((cards || []).filter(function (c) { return c && c.at >= from; }).map(function (c) { return { at: c.at, card: c }; }))
      .concat((procs || []).filter(function (p) { return p && p.at >= from; }).map(function (p) { return { at: p.at, proc: p }; }))
      .sort(function (a, b) { return a.at - b.at; });
    var out = [], i = 0;
    msgs.forEach(function (m) {
      while (i < evs.length && evs[i].at <= m.at) out.push(evs[i++]);
      out.push({ msg: m });
    });
    while (i < evs.length) out.push(evs[i++]);
    return out;
  };
  // </notes-merge>
  // 同一作者 3 分钟内的连续消息合并 (省头像与头行); 夹着系统通知、交代卡、或换了作者就断开。
  // 派活行 (m.duties) 不并: 它的状态 pill 住在头行里, 并进上一句就看不到这件事的状态了。
  // 不在同一个 room 的也不并: 并了就没有头行, room 标 / 私聊的 ↗ 直达都没处挂 (wizard 页上一条群里的话紧跟着一条私聊)。
  var CONT_MS = 180000;
  var contOf = function (prev, m) {
    return !!prev && prev.author.kind === m.author.kind && prev.author.id === m.author.id && prev.room === m.room && m.at - prev.at < CONT_MS && !isHandoff(prev) && !isHandoff(m) && !(m.duties && m.duties.length) && !(m.turn && prev.turn && m.turn !== prev.turn);
  };
  // ── web 接入点的卡片 (账本 card op → /api/room 的 cards): 审批 / ask / 提示卡, 按钮点击走 POST api/web/card ──
  // 卡片不是消息行 (无 seq); 按 at 插进消息流。inert 按钮是终态 (点了没业务效果); 未登录只读时不可点。
  // 详情在当前卡片内联展开 (不跳外部 /detail: web 里审批记录会被 canView 403; 展开内容 = 卡片自身 quote/facts + wire 附的 detail 记录)。
  // 展开态按 card id 记在 CARD_OPEN, 轮询重画后保持; 卡状态更新 (待审批 → 已通过/已拒绝) 重画时详情面板随最新卡一起更新。
  var CARD_OPEN = {};
  var cardDecisionText = function (d) {
    return ({ allow: '✅ 已通过', allow_session: '✅ 本会话通过', allow_always: '✅ 已通过·规则已保存', allow_window: '✅ 窗口内全过', deny: '❌ 已拒绝', moot: '已失效' })[d] || d || '';
  };
  var cardHasDetail = function (c) {
    return !!(c && (c.detail || (c.quote && c.quote.text) || (c.quote && c.quote.url) || (c.links && c.links.length)));
  };
  var cardDetailBody = function (c) {
    var d = c.detail || {};
    var rows = [];
    if (d.toolName) rows.push(['工具', d.toolName]);
    if (d.cwd) rows.push(['目录', d.cwd]);
    if (d.decision) rows.push(['状态', cardDecisionText(d.decision) + (d.decidedBy ? ' · ' + d.decidedBy : '')]);
    var out = [];
    if (rows.length) out.push('<dl class="wc-facts">' + rows.map(function (x) { return '<div><dt>' + esc(x[0]) + '</dt><dd>' + esc(x[1]) + '</dd></div>'; }).join('') + '</dl>');
    if (c.facts && c.facts.length) out.push('<div class="wc-detail-k">风险 / 审核</div><dl class="wc-facts">' + c.facts.map(function (x) { return '<div><dt>' + esc(x.label) + '</dt><dd>' + esc(x.value) + '</dd></div>'; }).join('') + '</dl>');
    if (d.inputText) out.push('<div class="wc-detail-k">完整命令 / 参数</div><pre class="wc-code">' + esc(d.inputText) + '</pre>');
    else if (c.quote && c.quote.text) out.push('<div class="wc-detail-k">命令 / 参数</div><pre class="wc-code">' + esc(c.quote.text) + '</pre>');
    if (!d.inputText && c.subtitle) out.push('<div class="wc-detail-k">说明</div><div class="wc-b">' + esc(c.subtitle) + '</div>');
    if (!d.inputText && c.body) out.push('<div class="wc-detail-k">正文</div><div class="wc-b">' + md(String(c.body)) + '</div>');
    if (d.transcriptTail) out.push('<details class="wc-tail"><summary>会话上文</summary><pre class="wc-code">' + esc(d.transcriptTail) + '</pre></details>');
    if (!out.length) out.push('<div class="wc-b">没有更多详情。</div>');
    return out.join('');
  };
  var cardHTML = function (c) {
    if (!c || !c.id) return '';
    var room = c.room || D.roomId || '';
    var canAct = !!webWho();
    var open = !!CARD_OPEN[c.id];
    var hasDetail = cardHasDetail(c);
    var parts = [];
    if (c.title) parts.push('<div class="wc-t">' + esc(c.title) + '</div>');
    if (c.subtitle) parts.push('<div class="wc-sub">' + esc(c.subtitle) + '</div>');
    if (c.quote && c.quote.text) parts.push('<blockquote class="wc-q">' + esc(c.quote.text) + '</blockquote>');
    if (c.facts && c.facts.length) parts.push('<dl class="wc-facts">' + c.facts.map(function (x) { return '<div><dt>' + esc(x.label) + '</dt><dd>' + esc(x.value) + '</dd></div>'; }).join('') + '</dl>');
    if (c.body) parts.push('<div class="wc-b">' + md(String(c.body)) + '</div>');
    if (c.choice && c.choice.options && c.choice.options.length) {
      var ch = c.choice;
      parts.push('<div class="wc-choice" data-q="' + esc(ch.name) + '" data-multi="' + (ch.multi ? '1' : '0') + '">' +
        ch.options.map(function (o) {
          return '<button type="button" class="wc-opt" data-web="card-opt" aria-pressed="false" data-opt="' + esc(o.id) + '" data-card="' + esc(c.id) + '" data-room="' + esc(room) + '" data-q="' + esc(ch.name) + '">' +
            (o.short ? '<b>' + esc(o.short) + '</b> ' : '') + esc(o.label || o.short || o.id) + (o.hint ? '<span class="wc-oh">' + esc(o.hint) + '</span>' : '') + '</button>';
        }).join('') +
        '<button type="button" class="wc-submit" data-web="card-submit" data-card="' + esc(c.id) + '" data-room="' + esc(room) + '" data-q="' + esc(ch.name) + '" data-key="' + esc(ch.submit.key) + '"' + (canAct ? '' : ' disabled') + '>' + esc(ch.submit.label || '提交') + '</button></div>');
    }
    if (c.buttons && c.buttons.length) {
      parts.push('<div class="wc-btns">' + c.buttons.map(function (b) {
        if (b.inert) return '<span class="wc-btn inert">' + esc(b.label) + '</span>';
        if (!canAct) return '<span class="wc-btn inert" title="登录后可在网页处理">' + esc(b.label) + '</span>';
        return '<button type="button" class="wc-btn tone-' + esc(b.tone || 'default') + '" data-web="card-act" data-card="' + esc(c.id) + '" data-room="' + esc(room) + '" data-key="' + esc(b.key) + '">' + esc(b.label) + '</button>';
      }).join('') + '</div>');
    }
    if (hasDetail) parts.push('<div class="wc-actions"><button type="button" class="wc-detail-btn" data-web="card-detail" data-card="' + esc(c.id) + '" data-room="' + esc(room) + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + (open ? '收起详情' : '查看详情') + '</button></div>');
    if (hasDetail) parts.push('<div class="wc-detail"' + (open ? '' : ' hidden') + '>' + cardDetailBody(c) + '</div>');
    if (c.menu && c.menu.items && c.menu.items.length) {
      parts.push('<div class="wc-menu">' + c.menu.items.map(function (it) {
        if (String(it.key || '').indexOf('FULLCMD|') === 0 && hasDetail) {
          return '<button type="button" class="wc-mi" data-web="card-detail" data-card="' + esc(c.id) + '" data-room="' + esc(room) + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + esc(it.label) + '</button>';
        }
        if (!canAct) return '<span class="wc-mi">' + esc(it.label) + '</span>';
        return '<button type="button" class="wc-mi" data-web="card-act" data-card="' + esc(c.id) + '" data-room="' + esc(room) + '" data-key="' + esc(it.key) + '">' + esc(it.label) + '</button>';
      }).join('') + '</div>');
    }
    return '<article class="rv-msg wb them k-card wcard" data-card-id="' + esc(c.id) + '"' + (room ? ' data-hl-room="' + esc(room) + '"' : '') + '>' +
      '<div class="rv-avc"></div><div class="rv-body"><div class="rv-hd"><span class="rv-au">' + esc((c.from && c.from.label) || '卡片') + '</span>' +
      '<time title="' + esc(fmtDay(c.at)) + '">' + esc(fmtDay(c.at)) + '</time></div>' +
      '<div class="wcard-box' + (c.from && c.from.tone === 'alert' ? ' alert' : '') + '">' + parts.join('') + '</div></div></article>';
  };
  var cardPost = function (room, card, key, selections) {
    if (!room || !card || !key) return;
    webCall('POST', 'api/web/card', { room: room, card: card, key: key, selections: selections || [] }).then(function (r) {
      if (!r.body || !r.body.ok) { webToast(webReason(r)); return; }
      if (D.mode === 'room' && D.roomId) loadRoom(D.roomId, ROOM_PAGE, false, true);
      else if (D.mode === 'wizard') loadWizard(D.role, true, true);
    });
  };
  // 只画当前 member 的过程块 (别的成员 / 人的话只是它收到的输入, 不带过程)。
  var ownProcs = function (procs) {
    var cur = curMember();
    return cur ? (procs || []).filter(function (p) { return cur({ kind: 'wizard', id: p.who }); }) : [];
  };
  var listHTML = function (msgs, ctx, notes, earlier, cards, procs) {
    if (!msgs.length && !(cards && cards.length)) return '<div class="rv-none">这里还没有消息。</div>';
    var prev = null, lastSrc = '';
    return mergeNotes(msgs, notes, earlier, cards, ownProcs(procs)).map(function (x) {
      if (x.note) { prev = null; return noteHTML(x.note); }
      if (x.card) { prev = null; return cardHTML(x.card); }
      if (x.proc) { prev = null; return winProcHTML(x.proc); }
      // 发生地只在变化时挂一次: 按「上一句带发生地的人话」比 (中间夹着 .me 的回话不算断开)。
      var m = x.msg;
      var h = msgHTML(m, ctx, contOf(prev, m), lastSrc);
      if (originOf(m)) lastSrc = originOf(m);
      prev = m;
      if (!ctx && m.sessionCut) h += sessionCutHTML(m.sessionCut);
      return h;
    }).join('');
  };
  // ── wizard 时间轴: 轮次为主线 (入 = 问的那句, 出 = 回复 + 过程框), 账本行挂在轮上 ──
  // 出消息的正文/工具调用是服务端渲染好的 HTML (renderTurnGroup), 直接注入 —— 工具正文
  // 仍是空壳, 展开时由 loadTool 去 /api/tool 取。
  // 去向 = 一枚「箭头 + target」: 箭头与 target 是同一个可点区、同一个颜色 (点了打开那个 dm / room)。
  // dm 的 target 是对方 (`a → b`, b = 收件人名, 没有就用 dm 的显示名); 群 / 其余 room 的 target 是 room 本身 (`a → 群名`),
  // 群里点名的收件人跟在这一枚后面另列 (rv-tos, 各自可点换视角) —— target 是群, 不是人。
  // room 名按显示宽度超过 ARROW_ROOM_MAX 个全角单位就截断加「…」(全名在 title)。cls = 箭头所在的排版 (rv-arw 消息头 / rv-arr 时间轴行头)。
  // <clip-room-name> 宽度: 全角 / CJK 记 1, 半角 (ASCII、拉丁等 U+1100 之前的字符, 以及半角片假名 / 半角符号) 记 0.5 —— 中文 6 字 = 英文 12 字。
  var ARROW_ROOM_MAX = 6;
  var charUnits = function (ch) { var c = ch.codePointAt(0); return c < 0x1100 || (c >= 0xff61 && c <= 0xffdc) || (c >= 0xffe8 && c <= 0xffee) ? 0.5 : 1; };
  var clipRoomName = function (s) {
    var a = Array.from(String(s || '')), w = 0, out = '';
    if (a.reduce(function (n, ch) { return n + charUnits(ch); }, 0) <= ARROW_ROOM_MAX) return a.join('');
    for (var i = 0; i < a.length && w + charUnits(a[i]) <= ARROW_ROOM_MAX; i++) { w += charUnits(a[i]); out += a[i]; }
    return out + '…';
  };
  // </clip-room-name>
  var isDmRoom = function (room) { var r = roomById(room); return r ? r.kind === 'dm' : /^dm:/.test(String(room || '')); };
  var whoNames = function (list) { return uniqWho(list).map(nodeNameOf).join(', '); };
  var roomArrow = function (room, label, cls, dmName) {
    if (!room) return '<span class="' + cls + '" aria-hidden="true"></span>';
    var name = roomNameOf(roomById(room), label || room), dm = isDmRoom(room), peer = dm && dmName ? dmName : '';
    return '<span class="' + cls + ' rv-go' + (dm ? ' rv-dm' : ' rv-via') + '" role="button" tabindex="0" data-jump-room="' + esc(room) + '" title="' + esc(dm ? '打开私聊: ' + (peer || name) : '打开 room: ' + name) + '">' +
      '<span class="rv-tgt">' + esc(peer || clipRoomName(name)) + '</span></span>';
  };
  // dm 行没写收件人时, 收件人就是 room 里的另一位 (dm:<uidA>|<uidB>); 名册里认不出名字就不猜。
  var dmPeerOf = function (m) {
    var ids = /^dm:/.test(String(m.room || '')) ? String(m.room).slice(3).split('|') : [];
    var other = ids.length === 2 && m.author ? ids.filter(function (x) { return x !== m.author.id; }) : [];
    var w = other.length === 1 ? { kind: 'wizard', id: other[0] } : null;
    return w && nodeNameOf(w) !== w.id ? [w] : [];
  };
  // 一轮写进账本的那几行 = 这一轮说出去的话, 一行一颗气泡 (CLI 终句只在上面的过程框里)。
  // 每颗气泡头顶自带「我 → 群 → 收件人」: 过程框里发消息的调用不再重复这些, 所以一行也不省。
  // 这一轮的耗时 / token 统计 (f.meta) 只挂在第一颗的头上。
  var spokenHTML = function (list, f) {
    return list.map(function (m, i) {
      var recips = recipientsOf(m);
      var to = whoTags(recips) || toTagOf(f);
      var head = routeHead({
        cls: 'rv-smh', au: auOf(f), room: m.room, roomLabel: m.roomLabel || m.room, to: to, toName: whoNames(recips) || f.toName || f.to || '',
        tail: kindStatusTail(m) + dutyTail(m, recips.length ? { who: recips } : { name: f.toName || f.to || '' }) +
          '<time>' + esc(fmtDay(m.at)) + '</time>' + (i === 0 && f.meta ? '<span class="mstat">' + metaHTML(f.meta) + '</span>' : '')
      });
      return '<div class="rv-spk" data-said="' + esc(m.id) + '">' + head + quotedHTML(m) + (bubbleHTML(m) || (m.quoted && m.quoted.length ? '' : '<div class="rv-bub"><p class="rv-empty">(无正文)</p></div>')) + fwdHTML(m) + '</div>';
    }).join('');
  };
  var toTagOf = function (f) {
    return f.to ? '<span class="rv-tag" data-node="' + esc(f.to) + '">' + esc(f.toName || f.to) + '</span>' : '';
  };
  var auOf = function (f) {
    var sys = f.from === 'system:';
    return '<span class="rv-au wizard" data-node="' + esc(f.from || '') + '">' +
      (sys ? '<i class="au-c" aria-hidden="true"></i>' : esc(f.fromLabel || WZ.tierEmoji()) + ' ') + esc(f.fromName || D.role) + '</span>';
  };
  // 独立的「过程块」(wizard 的全部聊天记录): 气泡之间的工具调用不再挂在气泡头行 / 头像栏上,
  // 而是一块单独折叠的淡条 (键 t:<首轮 turn>); 相邻无气泡隔开的几行 / 几轮并成一块。点开由 /api/steps 取完整步骤清单。
  // 默认收起; 展开态记在 IP.open (同消息活动条的回填机制, 4s 轮询重画后 restoreOpen 补回)。
  var turnProcHTML = function (grp) {
    var turns = [], dgs = [];
    grp.forEach(function (f) { if (f.turn && turns.indexOf(f.turn) < 0) turns.push(f.turn); if (f.dg && dgs.indexOf(f.dg) < 0) dgs.push(f.dg); });
    if (!turns.length) return '';
    var key = 't:' + turns[0], open = !!IP.open[key];
    var live = grp.some(function (f) { return f.staleAt && f.staleAt > srvNow(); });   // 这一轮还在跑 (服务端 staleAt 未到)
    var dg = dgs.join(' · ') || '过程';
    var dgf = grp.filter(function (f) { return f.turn && diffShasOf(f.dg).length; })[0];   // 并成一块的几轮里第一轮有 commit 的: diff 入口按它的轮取
    var clock = grp[0].ts ? fmtClock(grp[0].ts) : '';
    var label = dg + (clock ? ' · ' + clock : '');
    var r0 = grp[0] && grp[0].room ? grp[0].room : '';
    var hlroom = r0 && grp.every(function (f) { return (f.room || '') === r0; }) ? ' data-hl-room="' + esc(r0) + '"' : '';
    return '<div class="rv-tproc' + (open ? ' open' : '') + (live ? ' live' : '') + '" data-ip="' + esc(key) + '" data-turns="' + esc(turns.join(',')) + '"' + hlroom + '>' +
      '<button type="button" class="rv-tproc-bar" aria-expanded="' + (open ? 'true' : 'false') + '" title="' + esc((open ? '收起' : '展开') + '过程: ' + label) + '">' +
        (live ? '<span class="rv-tpb-live">进行中</span>' : '') +
        (dgf ? diffBtnHTML(dgf.turn, dgf.dg) : '') + '<span class="rv-tpb-dg">' + esc(label) + '</span><i class="rv-och" aria-hidden="true"></i></button>' +
      (open ? '<div class="rv-inproc" data-ip="' + esc(key) + '"></div>' : '') + '</div>';
  };
  var streamHTML = function (rows, afterMark) {
    if (!rows.length) return '<div class="rv-none">这里还没有消息。</div>';
    var seenProc = {}, lastSrc = '', out = [];
    var isProc = function (f) { return !!f && f.kind === 'out' && f.proc && !!f.turn; };
    // 过程与消息解耦: 服务端按时刻切好的每一段 (f.win) 各自一块, 插在它发生的位置 (消息之间); 不挂进任何一颗气泡。
    // 进行中 = 还在跑的轮的最后一段 (它的窗可能被后面的气泡截住: 下一批调用会长成气泡之后的新一段)。
    var lastWin = {};
    rows.forEach(function (f, k) { if (isProc(f) && f.win) lastWin[f.turn] = k; });
    for (var i = 0; i < rows.length; i++) {
      var f = rows[i];
      if (isProc(f) && f.win) {
        out.push(winProcHTML({ turn: f.turn, at: f.win.from, to: f.win.to, line: f.dg, room: f.room, live: lastWin[f.turn] === i && !!(f.staleAt && f.staleAt > srvNow()) }));
        continue;
      }
      if (isProc(f)) {
        // 老服务端 (过程行没有 win): 相邻的连续过程行合成一块, 同一轮只画一次 —— 展开是整轮的全部步骤。
        var grp = [];
        for (var j = i; j < rows.length && isProc(rows[j]) && !rows[j].win; j++) {
          var pf = rows[j];
          if (!seenProc[pf.turn]) { seenProc[pf.turn] = 1; grp.push(pf); }
        }
        i = j - 1;
        if (grp.length) out.push(turnProcHTML(grp));
        continue;
      }
      if (f.kind === 'mark') { out.push('<div class="rv-mark" data-id="' + esc(f.id) + '">' + (f.html || markHTML(f.id, f.cut, f.ts)) + '</div>'); if (afterMark && f.sessionId) { var mch = afterMark(f.sessionId, f.cut || ''); if (mch) out.push(mch); } continue; }
      if (f.kind === 'ledger') { var lr = f.row, lh = msgHTML(lr, true, false, lastSrc); if (originOf(lr)) lastSrc = originOf(lr); out.push(lh); continue; }
      if (f.kind === 'card' && f.card) { out.push(cardHTML(f.card)); continue; }
      if (f.kind === 'note') { out.push(noteHTML(f)); continue; }
      var room = f.roomLabel ? f.room : '';
      if (f.kind === 'in') {
        var prevOrigin = lastSrc; if (originOf(f)) lastSrc = originOf(f);
        var inj = f.inj || null;
        var tags = (f.tags || []).map(function (t) { return chip(t, 'kind'); }).join('');
        // 注入拆出来的行: 账本行 id / 答的哪几行 / 交代状态都在头上一眼看到。
        var injchips = inj
          ? '<span class="rv-chip re" title="账本行">' + esc(inj.id) + '</span>' +
            (inj.re && inj.re.length ? '<span class="rv-chip re" title="答的是">↩ ' + esc(inj.re.join(', ')) + '</span>' : '') +
            (inj.status ? chip(inj.status, 'st ' + (ST_CLS[inj.status] || '')) : '')
          : '';
        // 注入原文一个字节没动: 头部末尾一个小 icon, 点它整条 (头部 + 气泡) 切到原文, 再点切回。
        var raw = inj && inj.raw
          ? '<button type="button" class="rv-rawbtn" data-raw-toggle title="' + esc('注入原文' + (inj.note ? ' · ' + inj.note : '')) + '">⟨/⟩</button>'
          : '';
        var rawBody = inj && inj.raw ? '<pre class="rv-rawpre">' + esc(inj.raw) + '</pre>' : '';
        var sysAu = f.from === 'system:';
        var inPov = !sysAu && !/^human:/.test(f.from || '') && f.room ? povBtn(f.from, f.room, f.fromName) : '';
        var inBub = bubbleHTML({ text: f.text, rems: f.rems });
        if (inPov && inBub) inBub = inBub.replace(/<\/div>$/, inPov + '</div>');
        out.push('<article class="rv-msg them" data-id="' + esc(f.id) + '"' + (inj && inj.id ? ' data-lid="' + esc(inj.id) + '"' : '') + (f.room ? ' data-hl-room="' + esc(f.room) + '"' : '') + (hlSysRow(f) ? ' data-hl-sys="1"' : '') + '>' +
          routeHead({
            au: '<span class="rv-au' + (sysAu ? ' daemon' : /^human:/.test(f.from || '') ? ' human' : '') + '" data-node="' + esc(sysAu ? '' : f.from) + '">' +
              (sysAu ? '<i class="au-c" aria-hidden="true"></i>' : esc(f.fromLabel || '👤') + ' ') + esc(f.fromName || f.from) + '</span>',
            room: room, roomLabel: f.roomLabel, to: toTagOf(f), toName: f.toName || f.to || '',
            tail: '<time>' + esc(fmtDay(f.ts)) + '</time>' + injchips + tags + raw
          }) +
          inBub + originHTML(f, prevOrigin) + rawBody + '</article>');
        continue;
      }
      // 出一侧: 写进账本的气泡各自成行, 每颗气泡头顶自带「我 → 群 → 说给谁」(见 spokenHTML)。
      var said = f.said || [];
      if (said.length) {
        out.push(said.map(function (sm) { return msgHTML(sm, true, false); }).join(''));
        continue;
      }
      if (f.proc) continue;   // 没有 turn 的过程行画不出块 (与旧行为一致: 跳过)
      // 同一轮摊开成多段 (工具调用块 / 终句 / 气泡) 时, 轮次头只在最早那段画一次。
      var head = f.headless ? '' : routeHead({
        au: auOf(f), room: room, roomLabel: f.roomLabel, to: toTagOf(f), toName: f.toName || f.to || '',
        tail: '<time>' + esc(fmtDay(f.ts)) + '</time>' + (f.era && !f.staleAt ? chip('未发言', '') : '') +
          (f.meta ? '<span class="mstat">' + metaHTML(f.meta) + '</span>' : '')
      });
      out.push('<article class="rv-msg me" data-id="' + esc(f.id) + '"' + (f.room ? ' data-hl-room="' + esc(f.room) + '"' : '') + (hlSysFrom(f) ? ' data-hl-sys="1"' : '') + '>' + head +
        (f.html ? '<div class="rv-turn">' + f.html + '</div>' : '') + spokenHTML(said, f) + '</article>');
    }
    return out.join('');
  };
  // 轮询每 4s 重画一次; 时间轴没变就别动 DOM (展开的工具正文 / 滚动位置都会被打断)。
  var streamSig = function (rows) {
    return (rows || []).map(function (f) { return f.id + ':' + (f.sig || f.ts); }).join('|');
  };
  // 真重画时把已展开的工具正文按 (turn, use) 记下来, 重画后重新打开并取正文。
  var openTools = function () {
    var out = [];
    inner.querySelectorAll('details.tool-call[open]').forEach(function (d) {
      var b = d.querySelector('.tool-body');
      if (b && b.hasAttribute('data-lazy-turn')) out.push([b.getAttribute('data-lazy-turn'), b.getAttribute('data-lazy-use')]);
    });
    return out;
  };
  var reopenTools = function (list) {
    list.forEach(function (p) {
      var d = inner.querySelector('details.tool-call > .tool-body[data-lazy-turn="' + cssEsc(p[0]) + '"][data-lazy-use="' + cssEsc(p[1]) + '"]');
      if (!d) return;
      var det = d.closest('details');
      if (det) { det.open = true; loadTool(det); }
    });
  };
  // ── 下拉 (main 的那一份): 小号文字触发器 + 浮层列表 ──────────────────
  // 名片里的 session 切换用它 —— 不用原生 <select>, 样式跟着页面走; 展开的是哪一个按 id 记,
  // 宿主每次轮询都重画也不会被收起。
  var DD_OPEN = '';
  var dropdown = function (id, o) {
    var open = DD_OPEN === id;
    return '<span class="sp' + (o.end ? ' end' : '') + (open ? ' open' : '') + '" data-dd="' + id + '">' +
      (o.ic ? '<span class="sp-ic" aria-hidden="true">' + o.ic + '</span>' : '') +
      '<button class="sp-btn" aria-haspopup="listbox" aria-expanded="' + open + '" title="' + esc(o.title) + '">' +
        esc(o.label) + '<span class="car" aria-hidden="true"></span></button>' +
      '<span class="sp-list" role="listbox">' + o.items.map(function (it) {
        return '<button class="sp-it' + (it.cls ? ' ' + it.cls : '') + (it.on ? ' on' : '') + '" role="option" aria-selected="' + !!it.on + '" data-v="' + esc(it.v) + '"' +
          (it.tip ? ' title="' + esc(it.tip) + '"' : '') + '>' + it.html + '</button>';
      }).join('') + '</span></span>';
  };
  var setDdOpen = function (id) {
    DD_OPEN = id;
    document.querySelectorAll('.sp[data-dd]').forEach(function (sp) {
      var on = sp.getAttribute('data-dd') === id;
      sp.classList.toggle('open', on);
      sp.querySelector('.sp-btn').setAttribute('aria-expanded', on);
    });
  };
  var bindDropdown = function (root, id, pick) {
    var sp = root && root.querySelector('.sp[data-dd="' + id + '"]');
    if (!sp) return;
    var toggle = function () { setDdOpen(DD_OPEN === id ? '' : id); };
    sp.querySelector('.sp-btn').onclick = toggle;
    // 前缀图标 (.sp-ic, 如时间范围的 ⏱) 在按钮外, 也点得开菜单
    var ic = sp.querySelector('.sp-ic');
    if (ic) ic.onclick = toggle;
    sp.querySelectorAll('.sp-it').forEach(function (it) {
      it.onclick = function () { setDdOpen(''); pick(it.getAttribute('data-v')); };
    });
  };
  document.addEventListener('click', function (e) {
    if (DD_OPEN && !e.target.closest('.sp[data-dd="' + DD_OPEN + '"]')) setDdOpen('');
  });
  document.addEventListener('keydown', function (e) {
    if (DD_OPEN && e.key === 'Escape') setDdOpen('');
  });

  // session 切换: name 右边那个下拉。最新那段直接叫「最新」, 其余写开始时刻; 每项带轮数。
  var latestSess = function () { return (D.sessions || [])[D.sessions.length - 1]; };
  var sessWhen = function (s) { return s.start ? fmtDay(s.start) : '(无时刻)'; };
  var sessItem = function (s, on) {
    return { v: s.key, on: on, tip: s.sessionId || '',
      html: '<span class="id">' + (s === latestSess() ? '最新 · ' : '') + esc(sessWhen(s)) + '</span><span class="n">' + s.turns + ' 轮</span>' };
  };
  var sessPicker = function () {
    var cur = (D.sessions || []).filter(function (s) { return s.key === D.session; })[0];
    return dropdown('sess', {
      title: '切换 session',
      label: !cur ? '全部' : cur === latestSess() ? '最新' : sessWhen(cur),
      items: [{ v: 'all', on: !cur, cls: 'all', html: '<span class="id">全部</span><span class="n">' + D.sessions.length + ' 段</span>' }]
        .concat(D.sessions.slice().reverse().map(function (s) { return sessItem(s, s.key === D.session); })),
    });
  };
  var bindSessPicker = function () {
    bindDropdown($('#rb-sp'), 'sess', function (v) { D.session = v || 'all'; loadWizard(D.role, true); });
  };

  // ── 左上名片的「日程与计划」──
  // 名片上那一行 📅 点开就是它 (main 的老交互: 同一个入口再点一次回到对话)。
  // 数据全是当前 role 名下的, 只读; 左栏 (room 列表) 不动, 只换右栏。
  var planEl = $('#plan-in');
  var srvNow = function () { return D.at ? D.at + (Date.now() - (D.recvAt || Date.now())) : Date.now(); };
  var fmtHM = function (ts) { var x = new Date(ts); return pad(x.getHours()) + ':' + pad(x.getMinutes()); };
  var roleNodeName = function () { return (D.wizard && D.cardRole === D.role && D.wizard.name) || (nodeOf(D.role) || {}).name || D.role; };
  var canOpen = function (n) { return !!n; };
  var openNode = function (target) { if (target) goRole(target); };
  // world 快照里有全量定时任务 (带 gate / 出错); 它还没到手时才退回名片里那几列。
  var schedulesForRole = function () {
    var pool = (W.schedules || []).length ? W.schedules : (D.schedules || []);
    return pool.filter(function (x) { return isRoleId(x.owner || x.createdBy || x.target); })
      .sort(function (a, b) { return (a.nextAt || 0) - (b.nextAt || 0); });
  };
  // 名片那一行字: 下一枪几点; 定时出错就改写成出错数 (染红)。
  var planFact = function () {
    var ss = schedulesForRole();
    var bad = ss.filter(broken);
    var txt = bad.length ? '日程 ⚠ ' + bad.length + ' 出错' : ss.length ? '日程 ' + fmtDayClock(ss[0].nextAt).replace(/^今天 /, '') : '日程';
    var detail = ss.length ? ss.length + ' 条定时' : '';
    return ['📅', txt, (detail ? detail + ' · ' : '') + '点开看日程', 'plan', bad.length ? 'bad' : ''];
  };
  // 对话 / 日程两栏互斥: 日程是当前 role 的另一面, 左栏 (room 列表) 留着。
  var resetPane = function () {
    S.pane = 'msgs';
    thread.hidden = false;
    if (planEl && planEl.parentNode) planEl.parentNode.hidden = true;
    if (statsEl && statsEl.parentNode) statsEl.parentNode.hidden = true;
    if (meEl && meEl.parentNode) meEl.parentNode.hidden = true;
    if (graphEl && graphEl.parentNode) graphEl.parentNode.hidden = true;
    gStop();   // 图不在眼前就停帧; 节点坐标留在 S.gnodes, 再打开接着用
  };
  var setPane = function (v) {
    if (v === 'plan' || isPanel(v)) {
      S.pane = v; thread.hidden = true;
      if (planEl && planEl.parentNode) planEl.parentNode.hidden = v !== 'plan';
      if (statsEl && statsEl.parentNode) statsEl.parentNode.hidden = v !== 'stats';
      if (meEl && meEl.parentNode) meEl.parentNode.hidden = v !== 'me';
      if (graphEl && graphEl.parentNode) graphEl.parentNode.hidden = v !== 'graph';
      if (v !== 'graph') gStop();
    } else resetPane();
    if (S.pane === 'graph') { S.panelBox = null; S.gdom = null; renderGraph(); }
    else if (S.pane === 'stats') renderStatsPane();
    else if (S.pane === 'me') renderMePane();
    else if (D.roomId && S.pane !== 'plan') renderRoom(); else renderWizard(true);
    try { history.replaceState(null, '', location.pathname + location.search + (S.pane === 'stats' ? '#stats' : S.pane === 'me' ? '#me' : S.pane === 'graph' ? '#graph' : '')); } catch (e) { /* 忽略 */ }
    renderSide();   // 侧栏标题行的「统计」开关跟着亮灭
    syncComposer();
  };
  if (planEl) planEl.parentNode.hidden = true;
  // ══ 统计视图 ══════════════════════════════════════════════════════
  // 数据 /api/stats (shared/stats.ts 把事件日志折成 5 分钟桶, 再并成窗口步长); 前端只画: 数字表 + 三张共用时间轴的图
  // (用量 / 延迟 / 并行), 鼠标十字线联动。不引图表库 —— 手写 SVG。URL 用 #stats 可分享。
  var ST_KEY = 'corps.role.statsWin';
  var ST_REFRESH_MS = 60000;
  var ST_WINS = [['6h', '6 小时'], ['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天']];
  var ST_METRICS = [['out', '输出'], ['in', '输入'], ['cr', '缓存读'], ['cw', '缓存写'], ['all', '合计'], ['calls', '调用数']];
  // 分类色: 色盲友好的一组, 按模型出现顺序稳定分配 (换窗口颜色不变)。
  var ST_COLORS = ['#2f6fed', '#e8743b', '#19a98b', '#a64dd6', '#d9a600', '#c2417a', '#7a869a'];
  var ST_KIND = [['out', '输出', '#2f6fed'], ['in', '输入 (新鲜)', '#e8743b'], ['cr', '缓存读', '#19a98b'], ['cw', '缓存写', '#a64dd6']];
  // 并行图的桶宽: '' = 窗口自带的步长 (其余几张图的同一把尺); 其余按名。窗口的跨度是上限, 细于 5 分钟的要读原始行 (只有 6h / 24h), 实时只有 6h —— 与后端 parBucketOk 同一条规则。
  var ST_PAR_KEY = 'corps.role.statsPar', ST_DEPS_KEY = 'corps.role.statsDeps';
  var ST_PARS = [['', '默认', 0], ['live', '实时', 15000], ['1m', '1 分', 60000], ['30m', '30 分', 1800000], ['1h', '1 小时', 3600000], ['3h', '3 小时', 10800000], ['6h', '6 小时', 21600000], ['24h', '24 小时', 86400000]];
  var ST_WIN_MS = { '6h': 21600000, '24h': 86400000, '7d': 604800000, '30d': 2592000000 };
  var stParOk = function (b, win) {
    var e = ST_PARS.filter(function (x) { return x[0] === b; })[0];
    return !!e && (e[0] === '' || (e[2] <= ST_WIN_MS[win] && (e[2] >= 300000 || ((win === '6h' || win === '24h') && (e[0] !== 'live' || win === '6h')))));
  };
  var ST = { win: '24h', metric: 'out', by: 'model', lat: 'dur', par: '', deps: true, data: null, err: '', loading: false, at: 0, colors: {}, ro: {} };
  try { var stw = localStorage.getItem(ST_KEY); if (stw && ST_WINS.some(function (w) { return w[0] === stw; })) ST.win = stw; } catch (e) { /* 隐私模式 */ }
  try { var stp = localStorage.getItem(ST_PAR_KEY); if (stp && ST_PARS.some(function (x) { return x[0] === stp; })) ST.par = stp; ST.deps = localStorage.getItem(ST_DEPS_KEY) !== '0'; } catch (e) { /* 隐私模式 */ }
  var statsEl = $('#stats-in');
  if (statsEl) statsEl.parentNode.hidden = true;
  var meEl = $('#me-in');
  if (meEl) meEl.parentNode.hidden = true;
  if (graphEl) graphEl.parentNode.hidden = true;
  var STATS_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 13.5h11M3.5 11l3-4 2.5 2.5L13 4"/></svg>';
  var stColor = function (m) {
    if (m === 'other') return '#9aa3b2';
    if (!(m in ST.colors)) ST.colors[m] = ST_COLORS[Object.keys(ST.colors).length % ST_COLORS.length];
    return ST.colors[m];
  };
  var stShortModel = function (m) { return String(m).replace(/^claude-/, ''); };
  var stNum = function (v) {
    if (v == null) return '–';
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'G';
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e4) return Math.round(v / 1e3) + 'k';
    if (a >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    return a >= 100 || v === Math.round(v) ? String(Math.round(v)) : v.toFixed(1);
  };
  var stSec = function (ms) { return ms == null ? '–' : ms >= 60000 ? (ms / 60000).toFixed(1) + 'm' : (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + 's'; };
  var stDelta = function (cur, prev, goodDown) {
    if (cur == null || prev == null || !prev) return '';
    var p = Math.round((cur - prev) / prev * 100);
    if (!p) return '<i class="st-d">±0%</i>';
    var bad = goodDown ? p > 0 : p < 0;
    return '<i class="st-d ' + (Math.abs(p) < 10 ? '' : bad ? 'bad' : 'ok') + '">' + (p > 0 ? '+' : '') + p + '%</i>';
  };
  var stTime = function (t, win) {
    var d = new Date(t), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return win === '7d' || win === '30d' ? (d.getMonth() + 1) + '/' + d.getDate() + (win === '7d' ? ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) : '') : p(d.getHours()) + ':' + p(d.getMinutes());
  };
  var stNice = function (max) {
    if (!(max > 0)) return 1;
    var e = Math.pow(10, Math.floor(Math.log(max) / Math.LN10)), f = max / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e;
  };

  // 图表可用的内容宽度: 主栏 clientWidth 减掉 .board-in 左右 padding 与 .st-sec 左右 padding + 边框 (chat.css)。
  // 定成与容器 1:1 的像素宽, 十字线的 clientX → 格号换算才准; SVG 一旦被 max-width 缩放, 坐标就对不上。
  var ST_SEC_PAD = 30;   // .st-sec padding 14×2 + border 1×2
  var stChartW = function () {
    if (!statsEl) return 800;
    var cs = window.getComputedStyle ? window.getComputedStyle(statsEl) : null;
    var px = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 0;
    return Math.max(300, Math.floor(statsEl.clientWidth - px - ST_SEC_PAD));
  };

  // 一张图: series = [{name, color, vals, dash?}]; kind = 'bars' (堆叠) | 'lines' | 'area' (阶梯面积 + 折线)。
  // 返回 html; 十字线靠 .st-cur 与外层的 data-n / data-id 在 bindStats 里联动。
  var stChart = function (id, d, o) {
    var W = stChartW(), H = o.h || 150;
    var L = 44, R = o.right ? 42 : 8, T = 8, B = 20, pw = W - L - R, ph = H - T - B, n = d.n;
    var stack = o.kind === 'bars';
    // 纵轴上限: 堆叠 = 每格各系列之和的最大值, 其余 = 各系列最大值; 取「好看」的整数刻度。
    var colTop = function (i) { return stack ? o.series.reduce(function (acc, sr) { return acc + (sr.vals[i] || 0); }, 0) : o.series.reduce(function (m, sr) { return Math.max(m, sr.vals[i] || 0); }, 0); };
    // 折线图的纵轴按第 97 百分位封顶 (一两个超长调用不该把整张图压扁); 超出的点贴在顶上。
    var capOf = function () {
      var all = o.series.reduce(function (a, sr) { return a.concat(sr.vals.filter(function (v) { return v != null; })); }, []).sort(function (x, y) { return x - y; });
      return all.length ? all[Math.min(all.length - 1, Math.floor(all.length * 0.97))] * 1.15 : 0;
    };
    var max = o.max != null ? o.max : o.kind === 'lines' ? stNice(capOf()) : stNice(Array.apply(null, { length: n }).reduce(function (m, _, i) { return Math.max(m, colTop(i)); }, 0));
    // yint: 纵轴只出整数刻度 (并行 wizard 数) —— 上限取 4 的倍数, 4 等分后每个刻度都是整数。
    var yfmt = o.yfmt;
    if (o.yint) { max = Math.max(4, Math.ceil(max / 4) * 4); yfmt = function (v) { return String(Math.round(v)); }; }
    var clip = function (v) { return Math.min(v, max); };
    var X = function (i) { return L + (i + 0.5) * pw / n; };
    var Y = function (v) { return T + ph - (v / max) * ph; };
    var out = ['<svg class="st-svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">'];
    for (var g = 0; g <= 4; g++) {
      var gv = max * g / 4, gy = Y(gv);
      out.push('<line class="st-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + gy + '" y2="' + gy + '"/><text class="st-ax" x="' + (L - 5) + '" y="' + (gy + 3.5) + '" text-anchor="end">' + esc(yfmt(gv)) + '</text>');
    }
    var ticks = Math.max(2, Math.floor(pw / (d.win === '7d' ? 140 : 100)));
    for (var k = 0; k <= ticks; k++) {
      var ti = Math.min(n - 1, Math.round(k * (n - 1) / ticks));
      out.push('<text class="st-ax" x="' + X(ti) + '" y="' + (H - 5) + '" text-anchor="' + (k === 0 ? 'start' : k === ticks ? 'end' : 'middle') + '">' + stTime(d.from + ti * d.step, d.win) + '</text>');
    }
    if (o.kind === 'steps') {
      // 阶梯堆叠面积: 每格一段平台, 各系列自下而上叠; null (没采样) 按 0 画。lines = 叠在上面的阶梯折线 (同一纵轴); right = 另一把尺的细线 (如 MemAvailable)。
      var base = Array.apply(null, { length: n }).map(function () { return 0; });
      o.series.forEach(function (sr) {
        var top = base.map(function (b0, i) { return b0 + (sr.vals[i] || 0); }), up = [], dn = [];
        top.forEach(function (v, i) { var x0 = L + i * pw / n, x1 = L + (i + 1) * pw / n; up.push(x0.toFixed(1) + ',' + Y(v).toFixed(1), x1.toFixed(1) + ',' + Y(v).toFixed(1)); });
        base.forEach(function (v, i) { var x0 = L + i * pw / n, x1 = L + (i + 1) * pw / n; dn.unshift(x1.toFixed(1) + ',' + Y(v).toFixed(1), x0.toFixed(1) + ',' + Y(v).toFixed(1)); });
        out.push('<polygon points="' + up.join(' ') + ' ' + dn.join(' ') + '" fill="' + sr.color + '" fill-opacity=".78"/>');
        base = top;
      });
      (o.lines || []).forEach(function (ln) {
        var lp = [];
        ln.vals.forEach(function (v, i) { var y = Y(v || 0); lp.push((L + i * pw / n).toFixed(1) + ',' + y.toFixed(1), (L + (i + 1) * pw / n).toFixed(1) + ',' + y.toFixed(1)); });
        out.push('<polyline points="' + lp.join(' ') + '" fill="none" stroke="' + ln.color + '" stroke-width="1.3"' + (ln.dash ? ' stroke-dasharray="' + ln.dash + '"' : '') + '/>');
      });
      if (o.right) {
        var rm = o.right.max, ry = function (v) { return T + ph - (v / rm) * ph; }, rp = [];
        o.right.vals.forEach(function (v, i) { if (v != null) rp.push(X(i).toFixed(1) + ',' + ry(v).toFixed(1)); });
        if (rp.length > 1) out.push('<polyline points="' + rp.join(' ') + '" fill="none" stroke="' + o.right.color + '" stroke-width="1"/>');
        for (var rg = 0; rg <= 4; rg += 2) out.push('<text class="st-ax" x="' + (W - R + 4) + '" y="' + (ry(rm * rg / 4) + 3.5) + '" fill="' + o.right.color + '">' + esc(o.right.fmt(rm * rg / 4)) + '</text>');
      }
    } else if (o.kind === 'bars') {
      var bw = Math.max(1, pw / n * 0.86);
      for (var i = 0; i < n; i++) {
        var acc = 0;
        o.series.forEach(function (s) {
          var v = s.vals[i] || 0;
          if (v <= 0) return;
          out.push('<rect x="' + (X(i) - bw / 2).toFixed(1) + '" y="' + Y(acc + v).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(0.5, Y(acc) - Y(acc + v)).toFixed(1) + '" fill="' + s.color + '"/>');
          acc += v;
        });
      }
    } else if (o.kind === 'area') {
      var s0 = o.series[0], pts = [];
      s0.vals.forEach(function (v, i) { var x0 = L + i * pw / n, x1 = L + (i + 1) * pw / n, y = Y(v || 0); pts.push(x0.toFixed(1) + ',' + y.toFixed(1), x1.toFixed(1) + ',' + y.toFixed(1)); });
      out.push('<polygon points="' + L + ',' + Y(0) + ' ' + pts.join(' ') + ' ' + (W - R) + ',' + Y(0) + '" fill="' + s0.color + '" fill-opacity=".22"/>');
      o.series.slice(1).forEach(function (s) {
        var lp = [];
        s.vals.forEach(function (v, i) { var y = Y(v || 0); lp.push((L + i * pw / n).toFixed(1) + ',' + y.toFixed(1), (L + (i + 1) * pw / n).toFixed(1) + ',' + y.toFixed(1)); });
        out.push('<polyline points="' + lp.join(' ') + '" fill="none" stroke="' + s.color + '" stroke-width="1.4"' + (s.dash ? ' stroke-dasharray="' + s.dash + '"' : '') + '/>');
      });
    } else {
      o.series.forEach(function (s) {
        // null = 这一桶没有数据: 断线, 不连成 0。
        var seg = [], flush = function () { if (seg.length > 1) out.push('<polyline points="' + seg.join(' ') + '" fill="none" stroke="' + s.color + '" stroke-width="1.6"' + (s.dash ? ' stroke-dasharray="' + s.dash + '"' : '') + '/>'); else if (seg.length === 1) { var q = seg[0].split(','); out.push('<circle cx="' + q[0] + '" cy="' + q[1] + '" r="1.8" fill="' + s.color + '"/>'); } seg = []; };
        s.vals.forEach(function (v, i) { if (v == null) flush(); else seg.push(X(i).toFixed(1) + ',' + Y(clip(v)).toFixed(1)); });
        flush();
      });
      if (o.marks) o.marks.forEach(function (c, i) { if (c > 0) out.push('<circle cx="' + X(i).toFixed(1) + '" cy="' + (T + ph - 3) + '" r="3" fill="#cf222e"><title>' + c + ' 条 &lt;synthetic&gt; (CLI 自己写的 API 报错 / 占位)</title></circle>'); });
    }
    out.push('<line class="st-cur" x1="0" x2="0" y1="' + T + '" y2="' + (T + ph) + '" style="display:none"/></svg>');
    return '<div class="st-chart" data-id="' + id + '" data-n="' + n + '" data-l="' + L + '" data-pw="' + pw + '">' + out.join('') + '</div>';
  };
  var stLegend = function (items) {
    return '<div class="st-lg">' + items.map(function (it) {
      return '<span><i class="st-sw' + (it.dash ? ' dash' : '') + '" style="' + (it.dash ? 'border-top-color:' : 'background:') + it.color + '"></i>' + esc(it.name) + '</span>';
    }).join('') + '</div>';
  };

  var stRows = function (d) {
    return d.models.map(function (m) {
      var t = d.totals[m] || {}, p = d.prev[m] || {};
      return '<tr><td><i class="st-sw" style="background:' + stColor(m) + '"></i>' + esc(stShortModel(m)) + '</td>' +
        '<td>' + stNum(t.calls) + '</td><td>' + stNum(t.out) + '</td><td>' + stNum(t.in + t.cacheRead + t.cacheWrite) + '</td>' +
        '<td>' + (t.hit == null ? '–' : Math.round(t.hit * 100) + '%') + '</td>' +
        '<td>' + stSec(t.p50) + stDelta(t.p50, p.p50, true) + '</td><td>' + stSec(t.p90) + stDelta(t.p90, p.p90, true) + '</td>' +
        '<td>' + (t.tps50 == null ? '–' : Math.round(t.tps50)) + stDelta(t.tps50, p.tps50, false) + '</td><td>' + (t.tps10 == null ? '–' : Math.round(t.tps10)) + '</td></tr>';
    }).join('');
  };
  var stFix = function (v) { return v == null ? '–' : Math.round(v) + ''; };
  // P = 并行图自己的一份数据 {n, from, step, win, avg, max, dist, states}: 选了桶宽 = 后端给的 parallel, 没选 = 窗口自带的步长 (d.par / d.states)。
  var stParOf = function (d) {
    var p = ST.par && stParOk(ST.par, d.win) && d.parallel && d.parallel.bucket === ST.par ? d.parallel : null;
    return p ? { n: p.n, from: p.from, step: p.step, win: d.win, avg: p.avg, max: p.max, dist: p.dist, states: p.states, bucket: p.bucket }
      : { n: d.n, from: d.from, step: d.step, win: d.win, avg: d.par.avg, max: d.par.max, dist: d.par.dist, states: d.states, bucket: '' };
  };
  var stStepText = function (ms) { return ms >= 3600000 ? ms / 3600000 + ' 小时' : ms >= 60000 ? ms / 60000 + ' 分钟' : ms / 1000 + ' 秒'; };
  var stParSummary = function (P) {
    var dist = P.dist, keys = Object.keys(dist), tot = keys.reduce(function (a, k) { return a + dist[k]; }, 0);
    var avgAll = P.avg.reduce(function (a, v) { return a + v; }, 0) / (P.n || 1);
    var parts = keys.sort().map(function (k) { return k + (k === '9' ? '+' : '') + ' 个 ' + Math.round(dist[k] / tot * 100) + '%'; });
    return '平均 ' + Math.round(avgAll * 10) / 10 + ' 个成员 · 峰值 ' + Math.max.apply(null, P.max.concat(0)) + (tot ? ' · 有成员在跑的时间里: ' + parts.join(' / ') : '');
  };


  // 停滞泳道 (6h / 24h): 一行一个 wizard, 轮画成绿段; 名下有账却闲着的时段铺橙底, 球在人手里 (等人回话) 的铺蓝底,
  // 停在审批卡的时段铺红底; 账本事件打标记; 账本里 duty 的 for 血缘 (父账 → 子账) 画成泳道间的连线。橙 = 该干没干; 蓝是客观等待, 不该混成一类。
  // 图例分两组, 不让「底色」和「标记」混着说: 底色 = 条带背景 (状态, 淡色方块), 标记 = 账本事件 (饱和色的形状, 图例里画的就是图上那个形状)。
  // 底色与标记各有橙 / 红 / 蓝, 所以文字里不再写「橙底 / 红底」这种颜色词当含义, 含义只写在对应的图例项上。
  // 采样是 60s 一次, 红 / 蓝 / 橙底的精度 ±1 分钟; 采样出现之前的历史只有轮与事件。窄屏换成「最长的 10 次停滞」列表。
  var ST_MARK = { 'overdue-remind': ['催办', '#e8743b', 'tri'], 'overdue-group': ['群通报', '#cf222e', 'dia'], 'undelivered': ['投不到', '#7c4dcc', 'sq'], 'pane-revive': ['pane 重建', '#7a869a', 'dot'], 'wake': ['叫醒慢', '#2f6fed', 'ring'] };
  var ST_BG = [['欠账闲着', '#fff0db', '#f0cf9a', '名下有开着的账, 却没在跑 (该干没干)'], ['等人回话', '#eaf2ff', '#b6cff5', '球在人手里: 它在等人答 (客观等待)'], ['停在审批卡', '#fdecec', '#f3c6c6', '工具调用挂在审批卡上, 没人点']];
  var stMarkSvg = function (shape, color) {
    var body = shape === 'tri' ? '<polygon points="6,1 10.5,10 1.5,10" fill="' + color + '"/>'
      : shape === 'dia' ? '<polygon points="6,1 11,6 6,11 1,6" fill="' + color + '"/>'
      : shape === 'sq' ? '<rect x="2" y="2" width="8" height="8" fill="' + color + '"/>'
      : shape === 'ring' ? '<circle cx="6" cy="6" r="4" fill="#fff" stroke="' + color + '" stroke-width="2"/>'
      : '<circle cx="6" cy="6" r="3.5" fill="' + color + '"/>';
    return '<svg class="st-mk" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">' + body + '</svg>';
  };
  // 泳道图例: 三组 —— 条带 (绿条 + 三种底色) / 事件标记 (形状) / 依赖连线。每项文字就是它的含义, 不靠颜色词互相指代。
  var stLaneLegend = function (sampled, depN, depKnown) {
    var bg = '<span title="一轮的起止"><i class="st-sw" style="background:#2da44e"></i>绿条 = 在跑的轮</span>' + (sampled ? ST_BG.map(function (b) {
      return '<span title="' + esc(b[3]) + '"><i class="st-sw st-bgsw" style="background:' + b[1] + ';border-color:' + b[2] + '"></i>' + b[0] + '</span>';
    }).join('') : '');
    var mk = Object.keys(ST_MARK).map(function (k) { return '<span>' + stMarkSvg(ST_MARK[k][2], ST_MARK[k][1]) + ST_MARK[k][0] + '</span>'; }).join('');
    var dep = depKnown ? '<label class="st-tg" title="账本里 duty 的 for 血缘: 父账的处理人把活派给子账的处理人; 线落在子账开出来的那一刻, 箭头指向接活的人"><input type="checkbox" data-st-deps="1"' + (ST.deps ? ' checked' : '') + '>依赖连线 (' + depN + ')</label>' +
      '<svg class="st-mk" width="30" height="12" viewBox="0 0 30 12" aria-hidden="true"><path d="M2 2 C14 2 14 10 24 10" fill="none" stroke="#57606a" stroke-opacity=".7" stroke-width="1.3"/><polygon points="28,10 22,7 22,13" fill="#57606a" fill-opacity=".7"/></svg><span>父账 → 子账 (派活)</span>' : '<span class="st-sub">(这个部署读不到账本, 没有依赖连线)</span>';
    return '<div class="st-lgs">' +
      '<div class="st-lgg"><b>条带 · 状态</b>' + bg + '</div>' +
      '<div class="st-lgg"><b>标记 · 账本事件</b>' + mk + '</div>' +
      '<div class="st-lgg"><b>连线 · 依赖</b>' + dep + '</div></div>';
  };
  var stLaneName = function (w) { var n = nodeOf(w); return (n && n.name) || String(w).replace(/^chat:/, '').slice(-10); };
  var stMin = function (ms) { return ms >= 3600000 ? (ms / 3600000).toFixed(1) + ' 小时' : Math.max(1, Math.round(ms / 60000)) + ' 分钟'; };
  // 分派度量 (四项整窗数字): 老 daemon 的回包没有 d.dispatch → 整块不画。
  var stDispatchSection = function (d) {
    var x = d.dispatch;
    if (!x) return '';
    var lag = function (ms) { return ms == null ? '–' : ms >= 3600000 ? (ms / 3600000).toFixed(1) + 'h' : stSec(ms); };
    var pct = function (v) { return v == null ? '–' : Math.round(v * 1000) / 10 + '%'; };
    var rows = [
      ['管家忙时占比', pct(x.steward.ratio), x.steward.online ? '工作中 ' + stNum(x.steward.busy) + ' / 在线 ' + stNum(x.steward.online) + ' 个·采样' : '没有带管家字段的采样'],
      ['派出 → 首个回话', 'p50 ' + lag(x.firstReply.p50) + ' · p90 ' + lag(x.firstReply.p90), x.firstReply.n + ' 条 ask / task'],
      ['amend', x.amend.total + ' 次', x.amend.duties + ' 条 duty 被改过 · 单条最多 ' + x.amend.max + ' 次'],
      ['返工 / 合并冲突', x.rework.redo + ' 次返工 · ' + x.rework.conflicted + ' 次冲突', '合并 ' + x.rework.merges + ' 次 · 冲突文件共 ' + x.rework.conflictFiles + ' 个'],
    ];
    return '<section class="st-sec"><div class="st-h"><h3>分派 <small>整窗合计 · 管家 = 各聊天的领主 / 默认成员, 忙 = 工作中 (停在审批卡不算) · 首个回话 = 处理人在 duty 线程里的第一行 (含 progress) · 返工 = 带 redo 的派活</small></h3></div>' +
      '<div class="st-tblw"><table class="st-tbl"><thead><tr><th>度量</th><th>数值</th><th>明细</th></tr></thead><tbody>' +
      rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td><td>' + esc(r[2]) + '</td></tr>'; }).join('') +
      '</tbody></table></div></section>';
  };
  var stLanesSection = function (d) {
    var L = d.lanes;
    if (d.win !== '6h' && d.win !== '24h') return '';
    var head = '<section class="st-sec"><div class="st-h"><h3>停滞泳道 <small>一行一个成员 · 条带 = 它此刻的状态 · 形状标记 = 账本里发生的事 · 连线 = 谁把活派给了谁 (各项含义见下方图例)</small></h3></div>';
    if (!L || !L.lanes.length) return head + '<div class="bd-none">这段时间没有可画的泳道。</div></section>';
    var note = L.sampled ? '' : '<div class="st-sub">这段时间没有 60s 状态采样, 只有轮与账本事件, 没有「欠账闲着 / 等人 / 停在审批卡」的底色。</div>';
    var deps = (d.deps || []).filter(function (e) { return L.lanes.some(function (l) { return l.w === e.a; }) && L.lanes.some(function (l) { return l.w === e.b; }); });
    var legend = stLaneLegend(L.sampled, deps.length, !!d.deps);
    var W = stChartW();
    if (W < 520) {   // 窄屏: 列表
      var stalls = [];
      L.lanes.forEach(function (ln) {
        ln.owe.forEach(function (sp) { stalls.push([sp[1] - sp[0], sp[0], ln.w, '欠账闲着']); });
        (ln.wait || []).forEach(function (sp) { stalls.push([sp[1] - sp[0], sp[0], ln.w, '等人回话']); });
        ln.park.forEach(function (sp) { stalls.push([sp[1] - sp[0], sp[0], ln.w, '停在审批卡']); });
      });
      stalls.sort(function (a, b) { return b[0] - a[0]; });
      return head + note + (stalls.length ? '<ol class="st-stalls">' + stalls.slice(0, 10).map(function (x) {
        return '<li><button class="st-who" data-node="' + esc(x[2]) + '">' + esc(stLaneName(x[2])) + '</button> ' + x[3] + ' ' + stMin(x[0]) + ' <i class="st-d">' + stTime(x[1], d.win) + '</i></li>';
      }).join('') + '</ol>' : '<div class="bd-none">没有停滞时段。</div>') + '</section>';
    }
    var lab = 118, pw = W - lab - 8, rh = 20, T = 4, H = L.lanes.length * rh + T + 20;
    var X = function (t) { return lab + Math.min(1, Math.max(0, (t - L.from) / (L.to - L.from))) * pw; };
    var o = ['<svg class="st-svg st-lanes" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">'];
    var ticks = Math.max(2, Math.floor(pw / 100));
    for (var k = 0; k <= ticks; k++) {
      var tt = L.from + k * (L.to - L.from) / ticks;
      o.push('<line class="st-grid" x1="' + X(tt) + '" x2="' + X(tt) + '" y1="' + T + '" y2="' + (H - 18) + '"/><text class="st-ax" x="' + X(tt) + '" y="' + (H - 5) + '" text-anchor="' + (k === 0 ? 'start' : k === ticks ? 'end' : 'middle') + '">' + stTime(tt, d.win) + '</text>');
    }
    L.lanes.forEach(function (ln, i) {
      var y = T + i * rh;
      o.push('<text class="st-lane-nm" x="' + (lab - 6) + '" y="' + (y + 13) + '" text-anchor="end" data-node="' + esc(ln.w) + '">' + esc(stLaneName(ln.w).slice(0, 14)) + '</text>');
      ln.owe.forEach(function (sp) { o.push('<rect x="' + X(sp[0]).toFixed(1) + '" y="' + y + '" width="' + Math.max(2, X(sp[1]) - X(sp[0])).toFixed(1) + '" height="' + (rh - 2) + '" fill="#fff0db" stroke="#f0cf9a"><title>' + esc(stLaneName(ln.w)) + ' 欠账闲着 ' + stMin(sp[1] - sp[0]) + ' · ' + stTime(sp[0], d.win) + '</title></rect>'); });
      (ln.wait || []).forEach(function (sp) { o.push('<rect x="' + X(sp[0]).toFixed(1) + '" y="' + y + '" width="' + Math.max(2, X(sp[1]) - X(sp[0])).toFixed(1) + '" height="' + (rh - 2) + '" fill="#eaf2ff" stroke="#b6cff5"><title>' + esc(stLaneName(ln.w)) + ' 在等人回话 ' + stMin(sp[1] - sp[0]) + ' · ' + stTime(sp[0], d.win) + '</title></rect>'); });
      ln.park.forEach(function (sp) { o.push('<rect x="' + X(sp[0]).toFixed(1) + '" y="' + y + '" width="' + Math.max(2, X(sp[1]) - X(sp[0])).toFixed(1) + '" height="' + (rh - 2) + '" fill="#fdecec" stroke="#f3c6c6"><title>' + esc(stLaneName(ln.w)) + ' 停在审批卡 ' + stMin(sp[1] - sp[0]) + ' · ' + stTime(sp[0], d.win) + '</title></rect>'); });
      ln.turns.forEach(function (t) { o.push('<rect x="' + X(t[0]).toFixed(1) + '" y="' + (y + 4) + '" width="' + Math.max(1.5, X(t[1]) - X(t[0])).toFixed(1) + '" height="10" rx="2" fill="#2da44e" fill-opacity=".85"><title>' + stTime(t[0], d.win) + ' · 一轮 ' + stMin(t[1] - t[0]) + (t[2] ? ' · ' + t[2] + ' 次调用' : '') + '</title></rect>'); });
      ln.marks.forEach(function (m) {
        var mk = ST_MARK[m[1]], cx = X(m[0]).toFixed(1), cy = y + 9, ttl = '<title>' + esc(mk[0]) + (m[2] ? ' ' + stSec(m[2]) : '') + ' · ' + stTime(m[0], d.win) + '</title>';
        o.push(mk[2] === 'tri' ? '<polygon points="' + cx + ',' + (cy - 6) + ' ' + (+cx - 4.5) + ',' + (cy + 3) + ' ' + (+cx + 4.5) + ',' + (cy + 3) + '" fill="' + mk[1] + '">' + ttl + '</polygon>'
          : mk[2] === 'dia' ? '<polygon points="' + cx + ',' + (cy - 5) + ' ' + (+cx + 5) + ',' + cy + ' ' + cx + ',' + (cy + 5) + ' ' + (+cx - 5) + ',' + cy + '" fill="' + mk[1] + '">' + ttl + '</polygon>'
          : mk[2] === 'sq' ? '<rect x="' + (+cx - 4) + '" y="' + (cy - 4) + '" width="8" height="8" fill="' + mk[1] + '">' + ttl + '</rect>'
          : mk[2] === 'ring' ? '<circle cx="' + cx + '" cy="' + cy + '" r="4" fill="#fff" stroke="' + mk[1] + '" stroke-width="2">' + ttl + '</circle>'
          : '<circle cx="' + cx + '" cy="' + cy + '" r="3.5" fill="' + mk[1] + '">' + ttl + '</circle>');
      });
    });
    // 依赖连线: 从父账处理人那条泳道, 在子账开出来的那一刻, 弯到子账处理人那条泳道 (箭头指向接活的人)。淡灰半透明画在最上面: 不挡底色与标记, 悬停加粗。
    if (ST.deps) {
      var idxOf = {};
      L.lanes.forEach(function (ln, i) { idxOf[ln.w] = i; });
      deps.forEach(function (e) {
        var ia = idxOf[e.a], ib = idxOf[e.b], x = +X(e.t).toFixed(1), dir = ib > ia ? 1 : -1;
        var y1 = T + ia * rh + 9 + dir * 6, tip = T + ib * rh + 9 - dir * 5, bulge = 10 + Math.min(18, Math.abs(ib - ia) * 2);
        // 箭头自己画 (不用 marker): 曲线的终点切线是斜的, marker 会把头歪着插在泳道上; 这里头始终竖直指向接活那一行。
        o.push('<g class="st-dep"><title>' + esc(stLaneName(e.a) + ' → ' + stLaneName(e.b)) + ' · 派活 ' + stTime(e.t, d.win) + ' · 子账 ' + (e.end ? (e.st || '已关') + ' ' + stTime(e.end, d.win) : '进行中') + '</title>' +
          '<path d="M' + x + ' ' + y1 + ' Q' + (x + bulge) + ' ' + ((y1 + tip) / 2).toFixed(1) + ' ' + x + ' ' + (tip - dir * 6) + '"/>' +
          '<polygon points="' + x + ',' + tip + ' ' + (x - 3.5) + ',' + (tip - dir * 7) + ' ' + (x + 3.5) + ',' + (tip - dir * 7) + '"/></g>');
      });
    }
    o.push('</svg>');
    return head + legend + note + '<div class="st-lanes-w">' + o.join('') + '</div></section>';
  };

  var stRender = function () {
    var d = ST.data;
    if (ST.err) return '<div class="rv-note">' + esc(ST.err) + '</div>';
    if (!d) return LOADING_HTML;
    if (d.available === false) return '<div class="rv-note">这个部署读不到统计 (没有统计目录, 或它不属于这张票据对应的 daemon)。</div>';
    var win = '<div class="bd-bar"><span class="bd-seg">' + ST_WINS.map(function (w) { return '<button data-st-win="' + w[0] + '"' + (ST.win === w[0] ? ' class="on"' : '') + '>' + w[1] + '</button>'; }).join('') + '</span>' +
      '<span class="st-sub">每格 ' + (d.step >= 3600000 ? d.step / 3600000 + ' 小时' : d.step / 60000 + ' 分钟') + ' · 同一时间轴, 鼠标移上去 / 手指点按拖动, 三张图联动 · 耗时 = 上一条 user 行 → 该次调用最后一行 (含排队 / thinking), tok/s 只算输出 ≥ 300 tok 的调用 (短调用耗时全在排队 / 首字)</span></div>';
    if (!d.models.length) return win + '<div class="bd-none">这段时间没有调用记录 (统计日志从部署起才有, 更早的要跑 <code>cli/stats-backfill.ts</code> 回填)。</div>';
    var table = '<div class="st-tblw"><table class="st-tbl"><thead><tr><th>模型</th><th>调用</th><th>输出 tok</th><th>总 tok (含缓存)</th><th>缓存命中</th><th>耗时 p50</th><th>p90</th><th>tok/s p50</th><th>p10</th></tr></thead><tbody>' + stRows(d) + '</tbody></table></div>';
    var mins = d.step / 60000, per = function (v) { return v == null ? null : v / mins; };
    var fmtRate = function (v) { return stNum(v) + '/分'; };
    // ① 用量
    var usageSeries, usageFmt = fmtRate, usageLg;
    if (ST.by === 'kind') {
      usageSeries = ST_KIND.map(function (k) { return { name: k[1], color: k[2], vals: d.series[d.models[0]].calls.map(function (_, i) { return d.models.reduce(function (a, m) { return a + per(d.series[m][k[0]][i]); }, 0); }) }; });
    } else {
      usageSeries = d.models.map(function (m) {
        var s = d.series[m];
        return { name: stShortModel(m), color: stColor(m), vals: s.calls.map(function (_, i) { return ST.metric === 'calls' ? s.calls[i] / mins : per(ST.metric === 'all' ? s.out[i] + s.in[i] + s.cr[i] + s.cw[i] : s[ST.metric][i]); }) };
      });
    }
    var unit = ST.by === 'model' && ST.metric === 'calls' ? '次调用/分钟' : 'tokens/分钟';
    var usage = stChart('use', d, { kind: 'bars', series: usageSeries, yfmt: stNum });
    ST.ro.use = function (i) { return stTime(d.from + i * d.step, d.win) + ' · ' + usageSeries.map(function (s) { return s.name + ' ' + stNum(s.vals[i]); }).join(' · ') + ' ' + unit; };
    // ② 延迟 / tok/s
    var lat = ST.lat === 'tps';
    var latSeries = d.models.reduce(function (a, m) {
      var s = d.series[m];
      return a.concat([{ name: stShortModel(m) + (lat ? ' p50' : ' p50'), color: stColor(m), vals: lat ? s.tps50 : s.p50 }, { name: stShortModel(m) + (lat ? ' p10' : ' p90'), color: stColor(m), dash: '4 3', vals: lat ? s.tps10 : s.p90 }]);
    }, []);
    var latChart = stChart('lat', d, { kind: 'lines', series: latSeries, yfmt: lat ? stNum : stSec, marks: lat ? null : d.synthetic, h: 160 });
    ST.ro.lat = function (i) { return stTime(d.from + i * d.step, d.win) + ' · ' + latSeries.map(function (s) { return s.name + ' ' + (lat ? (s.vals[i] == null ? '–' : Math.round(s.vals[i])) : stSec(s.vals[i])); }).join(' · '); };
    // ③ 并行: 有 60s 采样 → 分状态阶梯面积 (工作中 / 停在审批卡 / 闲着但欠账) + 同时在跑的 wizard 数的峰值线 + MemAvailable 细线; 没有采样的历史 → 只有 wizard 数的时间加权平均 + 峰值。
    // 桶宽可选 (ST.par): 并行图用自己的一份 P (n / from / step), 不再和另外几张图共用格子; 十字线按横向比例对位。
    var P = stParOf(d);
    var hasS = P.states.wk.some(function (v) { return v !== null; });
    var parSeries, parChart;
    if (hasS) {
      parSeries = [{ name: '工作中', color: '#2da44e', vals: P.states.wk }, { name: '停在审批卡', color: '#e5484d', vals: P.states.pk }, { name: '闲着但欠账', color: '#f0a23b', vals: P.states.ow }];
      var parTop = Math.max.apply(null, P.max.concat(P.states.wk.map(function (v, i) { return (v || 0) + (P.states.pk[i] || 0) + (P.states.ow[i] || 0); }), [2]));
      var memMax = Math.max.apply(null, P.states.mem.map(function (v) { return v || 0; }).concat(1));
      parChart = stChart('par', P, { kind: 'steps', series: parSeries, lines: [{ vals: P.max, color: '#1f2328', dash: '4 3' }], right: { vals: P.states.mem, max: stNice(memMax), color: '#7a869a', fmt: function (v) { return v >= 1000 ? (v / 1000).toFixed(1) + 'GB' : Math.round(v) + 'MB'; } }, yfmt: stNum, yint: true, h: 140, max: parTop });
    } else {
      parSeries = [{ name: '在跑的成员 (时间加权平均)', color: '#2da44e', vals: P.avg }, { name: '峰值', color: '#1a7f37', dash: '', vals: P.max }];
      parChart = stChart('par', P, { kind: 'area', series: parSeries, yfmt: stNum, yint: true, h: 120, max: Math.max.apply(null, P.max.concat(0)) });
    }
    ST.ro.par = function (i) {
      return stTime(P.from + i * P.step, d.win) + ' · ' + (hasS ? '工作 ' + stFix(P.states.wk[i]) + ' · 审批 ' + stFix(P.states.pk[i]) + ' · 欠账闲着 ' + stFix(P.states.ow[i]) + ' · 内存 ' + (P.states.mem[i] == null ? '–' : P.states.mem[i] + 'MB') + ' · ' : '') + '在跑成员平均 ' + (P.avg[i] == null ? '–' : Math.round(P.avg[i] * 10) / 10) + ' · 峰值 ' + P.max[i];
    };
    // 桶宽选择: 不合窗口的 (比窗口还宽 / 需要原始行而这个窗口不给) 灰掉, 悬停说明为什么。
    var parBar = '<span class="bd-seg" title="并行图的桶宽 (每格多宽); 上限 = 顶部选中的时间窗">' + ST_PARS.map(function (x) {
      var ok = stParOk(x[0], d.win), why = ok ? '' : x[2] > ST_WIN_MS[d.win] ? '桶宽不能大于所选时间窗' : x[0] === 'live' ? '实时 (15 秒一格) 只在 6 小时窗口给' : '细于 5 分钟要读原始行, 只在 6 小时 / 24 小时窗口给';
      return '<button data-st-par="' + x[0] + '"' + (ST.par === x[0] || (!ok && x[0] === '' && ST.par !== '') ? ' class="on"' : '') + (ok ? '' : ' disabled title="' + why + '"') + '>' + x[1] + '</button>';
    }).join('') + '</span>';
    var parNote = P.bucket === 'live' ? '实时: 15 秒一格, 并行数取轮区间的精确值; 状态采样每 60s 一次, 格内沿用最近一次采样。' : P.bucket && P.step >= 86400000 ? '24 小时一格按 UTC 日对齐, 最右一格是今天已过去的部分。' : '';
    // ④ 停滞事件 (账本里的 sys 行) + 叫醒延迟
    var EVS = [['overdue-remind', '催办', '#e8743b'], ['overdue-group', '群通报', '#cf222e'], ['undelivered', '投不到', '#7c4dcc'], ['pane-revive', 'pane 重建', '#7a869a']];
    var evSeries = EVS.map(function (e) { return { name: e[1], color: e[2], vals: d.events[e[0]] || [] }; });
    var evTotal = EVS.reduce(function (a, e) { return a + (d.eventTotals[e[0]] || 0); }, 0);
    var evChart = evTotal ? stChart('ev', d, { kind: 'bars', series: evSeries, yfmt: stNum, h: 100 }) : '';
    ST.ro.ev = function (i) { return stTime(d.from + i * d.step, d.win) + ' · ' + evSeries.map(function (x) { return x.name + ' ' + (x.vals[i] || 0); }).join(' · ') + ' · 叫醒 p50 ' + stSec(d.wake.p50[i]) + ' / p90 ' + stSec(d.wake.p90[i]); };
    var wk = d.wake.total;
    var evSub = '叫醒延迟 (账本行落账 → 贴进输入框) p50 ' + stSec(wk.p50) + ' / p90 ' + stSec(wk.p90) + ' · ' + wk.n + ' 次';
    var seg = function (key, opts, cur) { return '<span class="bd-seg">' + opts.map(function (o) { return '<button data-st-' + key + '="' + o[0] + '"' + (cur === o[0] ? ' class="on"' : '') + '>' + o[1] + '</button>'; }).join('') + '</span>'; };
    return win + table +
      '<section class="st-sec"><div class="st-h"><h3>用量 <small>' + unit + '</small></h3>' + seg('by', [['model', '按模型'], ['kind', '按类型']], ST.by) + (ST.by === 'model' ? seg('metric', ST_METRICS, ST.metric) : '') + '<span class="st-ro" data-ro="use"></span></div>' +
      stLegend(usageSeries) + usage + '</section>' +
      '<section class="st-sec"><div class="st-h"><h3>' + (lat ? '生成速度 <small>输出 tok / 秒</small>' : '调用耗时 <small>虚线 p90 / 红点 = 报错行; 纵轴按 p97 封顶</small>') + '</h3>' + seg('lat', [['dur', '耗时 p50 / p90'], ['tps', 'tok/s p50 / p10']], ST.lat) + '<span class="st-ro" data-ro="lat"></span></div>' +
      stLegend(d.models.map(function (m) { return { name: stShortModel(m), color: stColor(m) }; }).concat([{ name: '实线 ' + (lat ? 'p50' : 'p50') + ' · 虚线 ' + (lat ? 'p10 (慢的一端)' : 'p90'), color: '#7a869a', dash: '4 3' }]).concat(lat ? [] : [{ name: '红点 = <synthetic> 报错行 (CLI 自己写的 API 报错 / 占位)', color: '#cf222e' }])) + latChart + '</section>' +
      '<section class="st-sec"><div class="st-h"><h3>并行成员数 <small>同时有轮在跑的不同会话数 · 每格 ' + stStepText(P.step) + '</small></h3>' + parBar + '<span class="st-sub">' + esc(stParSummary(P)) + '</span><span class="st-ro" data-ro="par"></span></div>' +
      stLegend(parSeries.map(function (s) { return { name: s.name, color: s.color }; }).concat(hasS ? [{ name: '虚线 = 同时在跑的成员数 (峰值)', color: '#1f2328', dash: '4 3' }, { name: '灰线 = 可用内存 (右轴)', color: '#7a869a' }] : [])) +
      (parNote ? '<div class="st-sub">' + esc(parNote) + '</div>' : '') + (hasS ? '' : '<div class="st-sub">这段时间没有 60s 状态采样 (采样从 daemon 带着统计代码跑起来才有, 更早的历史只有「在跑的成员数」)</div>') + parChart + '</section>' +
      '<section class="st-sec"><div class="st-h"><h3>停滞事件 <small>账本里的催办 / 通报 / 投不到 / pane 重建</small></h3><span class="st-sub">' + esc(evSub) + '</span><span class="st-ro" data-ro="ev"></span></div>' +
      (evTotal ? stLegend(evSeries.map(function (x) { return { name: x.name + ' ' + (d.eventTotals[EVS[evSeries.indexOf(x)][0]] || 0), color: x.color }; })) + evChart : '<div class="bd-none">这段时间账本里没有停滞事件。</div>') + '</section>' +
      stDispatchSection(d) + stLanesSection(d);
  };

  var bindStats = function () {
    statsEl.querySelectorAll('[data-st-win]').forEach(function (b) { b.onclick = function () { ST.win = b.getAttribute('data-st-win'); try { localStorage.setItem(ST_KEY, ST.win); } catch (e) { /* 忽略 */ } ST.data = null; paintStats(); loadStats(); }; });
    statsEl.querySelectorAll('[data-st-by]').forEach(function (b) { b.onclick = function () { ST.by = b.getAttribute('data-st-by'); paintStats(); }; });
    statsEl.querySelectorAll('[data-st-metric]').forEach(function (b) { b.onclick = function () { ST.metric = b.getAttribute('data-st-metric'); paintStats(); }; });
    statsEl.querySelectorAll('[data-st-par]').forEach(function (b) { b.onclick = function () { ST.par = b.getAttribute('data-st-par'); try { localStorage.setItem(ST_PAR_KEY, ST.par); } catch (e) { /* 忽略 */ } paintStats(); if (ST.par && !(ST.data && ST.data.parallel && ST.data.parallel.bucket === ST.par)) loadStats(); }; });
    statsEl.querySelectorAll('[data-st-deps]').forEach(function (b) { b.onchange = function () { ST.deps = b.checked; try { localStorage.setItem(ST_DEPS_KEY, ST.deps ? '1' : '0'); } catch (e) { /* 忽略 */ } paintStats(); }; });
    statsEl.querySelectorAll('[data-st-lat]').forEach(function (b) { b.onclick = function () { ST.lat = b.getAttribute('data-st-lat'); paintStats(); }; });
    statsEl.querySelectorAll('[data-node]').forEach(function (e) { e.onclick = function () { var t = e.getAttribute('data-node'); setPane('msgs'); openNode(t); }; });
    var charts = statsEl.querySelectorAll('.st-chart');
    // 十字线按横向比例 (0..1) 对位: 各张图的格数可以不同 (并行图的桶宽是自选的), 每张图自己换算成格号。
    var show = function (frac) {
      var idx = {};
      charts.forEach(function (c) {
        var l = +c.getAttribute('data-l'), pw = +c.getAttribute('data-pw'), n = +c.getAttribute('data-n') || ST.data.n, cur = c.querySelector('.st-cur');
        var i = frac < 0 || frac >= 1 ? -1 : Math.floor(frac * n);
        idx[c.getAttribute('data-id')] = i;
        if (!cur) return;
        cur.style.display = i < 0 ? 'none' : '';
        if (i >= 0) { var x = l + (i + 0.5) * pw / n; cur.setAttribute('x1', x); cur.setAttribute('x2', x); }
      });
      statsEl.querySelectorAll('[data-ro]').forEach(function (ro) { var id = ro.getAttribute('data-ro'), f = ST.ro[id], i = idx[id]; ro.textContent = i >= 0 && f ? f(i) : ""; ro.title = ro.textContent; });
    };
    // pointer 事件 (鼠标 + 触摸 + 笔共用一条路): 鼠标 = 悬停跟随、移开收起; 触摸 = 点按 / 按住横拖读数, 抬手后十字线留着让人读, 点图外或换一张图再收 (CSS touch-action:pan-y 让竖向滑动照常滚页)。
    var at = function (c, e) {
      var r = c.getBoundingClientRect(), l = +c.getAttribute('data-l'), pw = +c.getAttribute('data-pw');
      show((e.clientX - r.left - l) / pw);
    };
    charts.forEach(function (c) {
      c.onpointerdown = function (e) { if (e.pointerType !== 'mouse') at(c, e); };
      c.onpointermove = function (e) { if (e.pointerType === 'mouse' || e.buttons) at(c, e); };
      c.onpointerleave = function (e) { if (e.pointerType === 'mouse') show(-1); };
    });
    statsEl.onpointerdown = function (e) { if (e.pointerType !== 'mouse' && !(e.target.closest && e.target.closest('.st-chart'))) show(-1); };
    tblFades(statsEl);
  };
  // 宽表横向滚动的右缘提示: 右边还有内容 → .more (CSS 渐隐), 滚到底去掉; 统计 / 我 两个面板共用。
  var tblFades = function (root) {
    root.querySelectorAll('.st-tblw').forEach(function (w) {
      var sync = function () { w.classList.toggle('more', w.scrollWidth > w.clientWidth + 1 && w.scrollLeft + w.clientWidth < w.scrollWidth - 1); };
      w.onscroll = sync; sync();
    });
  };
  var paintStats = function () {
    if (!statsEl || S.pane !== 'stats') return;
    var html = stRender() + '|' + (statsEl.clientWidth >> 4);
    if (statsEl._html === html) return;
    statsEl._html = html;
    var top = statsEl.scrollTop;
    statsEl.innerHTML = html.replace(/\|\d+$/, '');
    statsEl.scrollTop = top;
    if (ST.data && ST.data.available !== false && ST.data.models && ST.data.models.length) bindStats();
    else statsEl.querySelectorAll('[data-st-win]').forEach(function (b) { b.onclick = function () { ST.win = b.getAttribute('data-st-win'); ST.data = null; paintStats(); loadStats(); }; });
  };
  var loadStats = function () {
    if (ST.loading) return;
    ST.loading = true;
    var win = ST.win;
    var par = ST.par && stParOk(ST.par, win) ? ST.par : '';
    return api('api/stats', { win: win, lanes: win === '6h' || win === '24h' ? '1' : '', bucket: par }).then(function (r) {
      ST.loading = false; ST.at = Date.now();
      if (win !== ST.win) return loadStats();
      if (!r || r.ok === false) { ST.err = (r && r.error) || '统计取不到'; ST.data = null; } else { ST.err = ''; ST.data = r; }
      paintStats();
    }).catch(function () { ST.loading = false; ST.at = Date.now(); ST.err = '统计取不到 (网络)'; paintStats(); });
  };
  var renderStatsPane = function () {
    header('<span class="rv-lb">📈</span> 统计', '模型用量 · 延迟 · 并行 (来自 daemon 的统计事件日志)', '<button class="rv-act pane-back" id="rv-back">‹ 对话</button>');
    rolebar();
    renderGraphSide();
    renderUsage();
    paintStats();
    if (!ST.data && !ST.loading) loadStats();
    else if (Date.now() - ST.at > ST_REFRESH_MS && (ST.win === '6h' || ST.win === '24h')) loadStats();
  };
  // ══ 「我」面板 ═════════════════════════════════════════════════════
  // 数据 /api/me (shared/me-view.ts): 登录人自己的 me 画像 —— 影子对账 / 已采纳规则 / 待点头的候选 / 逐条预测。
  // 数字口径全在服务端 (statsOf, 与 CLI 报告同一份算法), 这里只排版。设计: docs/design/me-panel.md。
  var ME = { data: null, err: '', loading: false, at: 0, all: false };
  var ME_REFRESH_MS = 30000, ME_ROWS_SHOWN = 15, ME_SAMPLE_MIN = 30;
  var ME_VERDICT = { agree: ['一致', 'ok'], partial: ['部分', 'wait'], opposite: ['相反', 'bad'], unclear: ['看不清', 'off'], lapsed: ['无人答复', 'off'], waiting: ['等你', 'wait'] };
  var ME_CAND = { proposed: ['待简报', 'off'], briefed: ['已简报 · 等你点头', 'wait'], adopted: ['已采纳', 'ok'], rejected: ['已驳回', 'off'] };
  var ME_CLS = { A0: '观察', A1: '催办转达', A2: '可逆决定', A3: '不可逆', none: '无类别' };
  // 颜色之外永远带字 (色盲 / 灰度截图都读得出)。
  var meChip = function (text, tone, title) {
    return '<span class="me-chip ' + (tone || 'off') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>';
  };
  var meSec = function (title, sub, body) {
    return '<section class="st-sec me-sec"><div class="st-h"><h3>' + title + '</h3>' + (sub ? '<span class="st-sub">' + sub + '</span>' : '') + '</div>' + body + '</section>';
  };
  var meEvidence = function (ids) {
    return ids && ids.length ? '<span class="me-ev" title="证据 = 账本里他本人说的原话, 消息 id: ' + esc(ids.join(', ')) + '">证据 ' + ids.length + ' 条 <i>' + esc(ids.slice(0, 2).join(' · ')) + (ids.length > 2 ? ' …' : '') + '</i></span>' : '';
  };
  // 一根比例条: fill = a/n; mark = 基线 (全猜「好」会得到的比例), 画成一根竖线。
  // 「我」面板的数字字段来自 JSON (磁盘文件 / 老版本可能写成字符串、缺省或别的东西), 进 HTML 前统一过 Number(); 不是有限数 = 0, 不会把原串当标记写进页面。
  var meN = function (v) { var n = Number(v); return isFinite(n) ? n : 0; };
  var meBar = function (label, a, n, mark, hint) {
    a = meN(a); n = meN(n);
    var pct = n ? Math.round(a / n * 100) : null;
    return '<div class="me-bar" title="' + esc(hint || '') + '"><span class="me-bl">' + esc(label) + '</span>' +
      '<span class="me-trk" role="img" aria-label="' + esc(label + ' ' + (pct === null ? '没有样本' : pct + '%')) + '"><span class="me-fill' + (pct === null ? ' none' : '') + '" style="width:' + (pct || 0) + '%"></span>' +
      (mark !== null && mark !== undefined ? '<span class="me-mark" style="left:' + Math.round(mark * 100) + '%" title="基线: 全猜「好」也能得到 ' + Math.round(mark * 100) + '%"></span>' : '') + '</span>' +
      '<b class="me-bv">' + (pct === null ? '—' : pct + '%') + '</b><span class="me-bn">' + (n ? a + ' / ' + n : '无样本') + '</span></div>';
  };
  var meStatsHTML = function (d) {
    var st = d.stats, sh = d.shadow;
    var tiles = [['预测', meN(st.predicted), ''], ['已对账', meN(st.judged), ''], ['等你答复', meN(st.waiting), meN(st.waiting) ? 'wait' : ''], ['无人答复就被关', meN(st.lapsed), ''], ['看不清', meN(st.unclear), '']];
    var tl = '<div class="me-tiles">' + tiles.map(function (t) { return '<div class="me-tile ' + t[2] + '"><b>' + t[1] + '</b><span>' + t[0] + '</span></div>'; }).join('') + '</div>';
    if (!st.predicted) return meSec('① 影子对账', '', tl + '<div class="bd-none">影子期还没有记下任何预测: 要等有「向你反问」的 duty 过了宽限期 (10 分钟) 仍没人答, me 才会写下它的预测。</div>');
    var base = meN(st.judged) ? meN(st.affirmShare) : null;
    var bars = meBar('全部', st.all.agree, st.all.n, base, '严格一致 = 预测与你的答复完全相同; 竖线是「全猜好」的基线') +
      meBar('你没说好的', st.nonAffirm.agree, st.nonAffirm.n, null, '只看你没有回「好」的答复: 永远说好的孪生在「全部」上也很高, 这一行才是真本事');
    var cls = Object.keys(st.byClass).sort();
    var tbl = cls.length ? '<div class="st-tblw"><table class="st-tbl"><thead><tr><th>类别</th><th>n</th><th>一致</th><th>部分</th><th>相反</th><th title="严格一致 = 预测与你的答复完全相同">一致率</th></tr></thead><tbody>' + cls.map(function (c) {
      var v = st.byClass[c];
      return '<tr><td title="' + esc(ME_CLS[c] || '') + '">' + esc(c) + ' <i class="st-d">' + esc(ME_CLS[c] || '') + '</i></td><td>' + meN(v.n) + '</td><td>' + meN(v.agree) + '</td><td>' + meN(v.partial) + '</td><td>' + meN(v.opposite) + '</td><td>' + (meN(v.n) ? Math.round(meN(v.agree) / meN(v.n) * 100) + '%' : '—') + '</td></tr>';
    }).join('') + '</tbody></table></div>' : '';
    var warn = meN(st.judged) < ME_SAMPLE_MIN ? '<div class="me-warn">⚠ 已对账样本 ' + meN(st.judged) + ' &lt; ' + ME_SAMPLE_MIN + ': 只够看流程通不通, <b>不足以</b>决定放权。</div>' : '';
    var cov = '<div class="st-sub">规则覆盖: ' + meN(st.ruleCovered) + ' / ' + meN(st.predicted) + ' 条预测引用了已采纳规则 (其余凭上下文判断, 不能升自动)' + (meN(st.judged) ? ' · 你说好占 ' + Math.round(meN(st.affirmShare) * 100) + '%' : '') + '</div>';
    return meSec('① 影子对账', sh ? esc(fmtDay(sh.start)) + ' 起 ' + meN(sh.hours) + ' 小时' : '', tl + bars + warn + tbl + cov);
  };
  var meRulesHTML = function (d) {
    var body = d.rules.length ? '<ol class="me-list">' + d.rules.map(function (r) {
      var main = r.raw ? '<span class="me-raw">' + esc(r.raw) + '</span>' : '<span class="me-sit">' + esc(r.situation) + '</span><i class="me-arr" aria-hidden="true">→</i><span class="me-cho">' + esc(r.choice) + '</span>';
      var meta = [r.scope ? '<span>范围 ' + esc(r.scope) + '</span>' : '', r.tier ? meChip(r.tier, r.tier === '自动' ? 'wait' : 'ok', r.tier === '自动' ? '自动代答 (可撤)' : '只出建议, 不自动代答') : '',
        '<span title="命中 / 被你推翻 (state.json ruleStats)">命中 ' + (r.hit == null ? '—' : meN(r.hit)) + ' · 推翻 ' + (r.overturned == null ? '—' : meN(r.overturned)) + '</span>', meEvidence(r.evidence)].filter(Boolean).join('');
      return '<li class="me-item"><b class="me-id">' + esc(r.id) + '</b><div class="me-main">' + main + '</div><div class="me-meta">' + meta + '</div></li>';
    }).join('') + '</ol>' : '<div class="bd-none">还没有采纳的规则。你在 me-room 回「.me 采纳 C1」后候选才会进来; 也可以直接编辑 profile.md。</div>';
    return meSec('② 已采纳的规则', d.rules.length + ' 条', body);
  };
  var meCandsHTML = function (d) {
    var cs = d.candidates.slice().sort(function (a, b) { return (b.status === 'briefed') - (a.status === 'briefed') || b.at - a.at; });
    var body = cs.length ? '<ol class="me-list">' + cs.map(function (c) {
      var st = ME_CAND[c.status] || [c.status, 'off'];
      return '<li class="me-item"><b class="me-id">' + esc(c.id) + '</b><div class="me-main"><span class="me-sit">' + esc(c.situation) + '</span><i class="me-arr" aria-hidden="true">→</i><span class="me-cho">' + esc(c.choice) + '</span></div>' +
        '<div class="me-meta">' + meChip(st[0], st[1]) + (c.scope ? '<span>范围 ' + esc(c.scope) + '</span>' : '') + meEvidence(c.evidence) +
        (c.status === 'briefed' ? '<span class="me-hint">在 me-room 回「.me 采纳 ' + esc(c.id) + '」</span>' : '') + '</div></li>';
    }).join('') + '</ol>' : '<div class="bd-none">没有待你点头的候选。</div>';
    return meSec('③ 候选规则', '只是候选: 你点头才写进规则', body);
  };
  var meRowsHTML = function (d) {
    var all = d.rows, shown = ME.all ? all : all.slice(0, ME_ROWS_SHOWN);
    var body = shown.length ? '<ol class="me-list me-rows">' + shown.map(function (r) {
      var v = ME_VERDICT[r.verdict] || [r.verdict, 'off'];
      var rm = roomById(r.room);
      var rl = rm ? roomLabelOf(rm) : (r.room || '');
      var neg = r.affirm === false && r.verdict !== 'lapsed' && r.verdict !== 'waiting';
      return '<li class="me-item me-row" data-me-msg="' + esc(r.msg) + '" data-me-room="' + esc(r.room) + '" role="button" tabindex="0" title="跳到原 room 里这条反问">' +
        '<div class="me-rh"><span class="me-time">' + esc(fmtDay(r.at)) + '</span><span class="me-rl">' + esc(rl) + '</span>' + meChip(r.cls, 'off', ME_CLS[r.cls] || '') + (r.rule ? '<span class="me-rule">' + esc(r.rule) + '</span>' : '') +
        (neg ? '<span class="me-neg" title="你这次没有回「好」: 对账时单独统计的那部分样本">你没说好</span>' : '') + '<span class="me-rv">' + meChip(v[0], v[1], r.note || '') + '</span></div>' +
        '<div class="me-kv"><b>预测</b><span>' + esc(r.prediction) + '</span></div>' +
        (r.actual !== undefined ? '<div class="me-kv"><b>' + (r.verdict === 'lapsed' ? '系统' : '你') + '</b><span>' + esc(r.actual) + '</span></div>' : '') + '</li>';
    }).join('') + '</ol>' + (all.length > shown.length ? '<button type="button" class="rv-act me-more" data-me-more="1">显示更多 (' + (all.length - shown.length) + ')</button>' : '') +
      (d.rowsTotal > all.length ? '<div class="st-sub">只保留最近 ' + all.length + ' 条, 共 ' + d.rowsTotal + ' 条。</div>' : '') : '<div class="bd-none">还没有预测。</div>';
    return meSec('④ 预测 vs 你的答复', '新 → 旧 · 点一行回到原 room', body);
  };
  var meHTML = function () {
    var d = ME.data;
    if (ME.err) return '<div class="bd-none">' + esc(ME.err) + '</div>';
    if (!d) return LOADING_HTML;
    if (d.available === false) return '<div class="bd-none">暂时读不到你的画像 (本机 daemon 没有连上), 稍后再试。</div>';
    if (!d.has) return '<div class="bd-none">还没有你的 me 画像。在 corps 所在的那台机器上跑 <code>node dist/cli/me-shadow.js install --user &lt;你的用户 id&gt;</code> 开一个影子期: 零权限, 只预测、不发言, 你点头才写进规则。</div>';
    var sh = d.shadow;
    var phase = !sh ? '' : sh.phase === 'running' ? meChip('影子期进行中 · 剩 ' + Math.max(0, Math.ceil((sh.end - srvNow()) / 3600000)) + ' 小时', 'go') : meChip('影子期已结束' + (sh.reportedAt ? ' · 报告已交' : ' · 报告未交'), sh.reportedAt ? 'ok' : 'wait');
    return '<div class="me-lead">' + phase + '<span class="st-sub">零权限: me 只预测、不发言; 对账只取你在账本里的原话, 不取模型转述。</span></div>' +
      meStatsHTML(d) + meRulesHTML(d) + meCandsHTML(d) + meRowsHTML(d);
  };
  var paintMe = function () {
    if (!meEl || S.pane !== 'me') return;
    var html = meHTML();
    if (meEl._html === html) return;
    meEl._html = html;
    var top = meEl.scrollTop;
    meEl.innerHTML = html;
    meEl.scrollTop = top;
    tblFades(meEl);
    var more = meEl.querySelector('[data-me-more]');
    if (more) more.onclick = function () { ME.all = true; meEl._html = ''; paintMe(); };
    meEl.querySelectorAll('.me-row').forEach(function (el) {
      var go = function () { setPane('msgs'); jumpRow({ id: el.getAttribute('data-me-msg'), room: el.getAttribute('data-me-room') }); };
      el.onclick = go;
      el.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
    });
  };
  var loadMe = function () {
    if (ME.loading) return;
    ME.loading = true;
    return api('api/me').then(function (r) {
      ME.loading = false; ME.at = Date.now();
      if (!r || r.ok === false) { ME.err = (r && r.error) || '我的画像取不到'; ME.data = null; } else { ME.err = ''; ME.data = r; }
      paintMe();
    }).catch(function () { ME.loading = false; ME.at = Date.now(); ME.err = '我的画像取不到 (网络)'; paintMe(); });
  };
  var renderMePane = function () {
    header('<span class="rv-lb">🙋</span> 我', '我的分身学到了什么 · 预测得准不准 (只有你本人看得到)', '<button class="rv-act pane-back" id="rv-back">‹ 对话</button>');
    rolebar();
    renderGraphSide();
    renderUsage();
    paintMe();
    if (!ME.data && !ME.loading) loadMe();
    else if (Date.now() - ME.at > ME_REFRESH_MS) loadMe();
  };
  var stResize = null;
  window.addEventListener('resize', function () {
    if (S.pane !== 'stats') return;
    clearTimeout(stResize);
    stResize = setTimeout(paintStats, 150);
  });

  // ══ 日程视图 ═══════════════════════════════════════════════════════
  // 定时任务与 plans 提供各自 owner 的只读状态。
  var fmtDayClock = function (ts) {
    if (!ts) return '—';
    var d = new Date(ts), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    var today = new Date(srvNow());
    var sameDay = d.toDateString() === today.toDateString();
    return (sameDay ? '今天 ' : (p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ')) + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  var fmtIn = function (ts) {
    var d = ts - srvNow();
    if (d <= 0) return '即将';
    if (d < 3600000) return Math.max(1, Math.round(d / 60000)) + ' 分钟后';
    if (d < 86400000) return Math.round(d / 3600000) + ' 小时后';
    return Math.round(d / 86400000) + ' 天后';
  };

  var wizChip = function (target) {
    var n = nodeOf(target);
    return '<span class="wchip' + (canOpen(n) ? ' go' : '') + '" data-t="' + esc(target) + '">' +
      esc((n && n.label) || WZ.tierEmoji()) + ' ' + esc(nodeOf(target).name) + '</span>';
  };

  // 未来 12 小时的刻度条: 哪几个钟点会有任务醒来, 一眼看完。超出 12h 的排进下面
  // 的列表但不占刻度 —— 把 24h 压进这么窄的一条, 刻度会密到读不出。
  var HORIZON_H = 12;
  var broken = function (x) { return x.lastGate === 'error' || !!x.loadError; };
  var renderStrip = function (list) {
    var now = srvNow(), span = HORIZON_H * 3600000;
    var soon = list.filter(function (x) { return x.nextAt - now < span; });
    var ticks = [];
    for (var i = 0; i <= HORIZON_H; i += 3) {
      var t = new Date(now + i * 3600000);
      ticks.push('<span class="tk" style="left:' + (i / HORIZON_H * 100) + '%">' +
        (i ? pad(t.getHours()) + ':00' : '现在') + '</span>');
    }
    var pins = soon.map(function (x) {
      var pct = Math.max(0, Math.min(100, (x.nextAt - now) / span * 100));
      return '<button class="pin' + (broken(x) ? ' bad' : '') + '" style="left:' + pct.toFixed(2) + '%" data-id="' + esc(x.id) + '" ' +
        'title="' + esc(fmtDayClock(x.nextAt) + ' · ' + (x.note || x.id) + ' · ' + x.when) + '"><span>' + esc(fmtHM(x.nextAt)) + '</span></button>';
    }).join('');
    return '<div class="strip"><div class="axis">' + ticks.join('') + '</div>' +
      '<div class="rail">' + pins + '</div>' +
      '<div class="cap">' + (soon.length ? '未来 ' + HORIZON_H + ' 小时内 ' + soon.length + ' 次触发 · 点刻度跳到那条' : '未来 ' + HORIZON_H + ' 小时内没有定时任务') + '</div></div>';
  };

  // 触发规则 = describeTrigger 的人话, 各段以 ` · ` 相接: 第一段是时钟 (什么时候响), 其余是闸 (什么时候不响)。
  var ruleHTML = function (when) {
    return String(when || '').split(' · ').filter(Boolean).map(function (part, i) {
      return '<span class="rl' + (i ? ' guard' : ' clock') + '">' + (i ? '' : '⏱ ') + esc(part) + '</span>';
    }).join('');
  };
  var gateHTML = function (x) {
    if (!x.hasGate) return '<span class="gt none" title="没有 gate: 到点就放">无 gate</span>';
    var at = x.lastGateAt ? ' · ' + fmtAgo(x.lastGateAt) : '';
    return x.lastGate === 'go' ? '<span class="gt go" title="上一轮 gate 放行">gate 放行' + esc(at) + '</span>'
      : x.lastGate === 'skip' ? '<span class="gt skip" title="上一轮 gate 判定没活, 没放枪 (不出声)">gate 挡下' + esc(at) + '</span>'
      : x.lastGate === 'error' ? '<span class="gt err">gate 出错' + esc(at) + '</span>'
      : '<span class="gt none">gate 未跑过</span>';
  };
  var flowHTML = function (x) {
    var own = x.owner || x.createdBy;
    return '<div class="pflow">' +
      (own && own !== x.target ? '<span class="fl">排班</span>' + wizChip(own) + '<span class="ar">→</span>' : '') +
      (x.fresh
        ? '<span class="fl">执行</span><span class="fresh" title="每次到点新起一个白板成员, 跑完自动回收">✦ 新起白板</span><span class="fl">在</span>' + wizChip(x.target) + '<span class="fl">名下</span>'
        : '<span class="fl">执行</span>' + wizChip(x.target) + '<span class="fl">注入已有会话</span>') +
    '</div>';
  };
  var PLAN_OPEN = {};
  var taskHTML = function (x) {
    var lines = String(x.prompt || '').split('\n');
    var head = x.note || lines[0];
    var errs = [
      x.loadError ? '<div class="perr"><b>任务文件加载失败</b> · 仍在跑上一版<code>' + esc(x.loadError.split('\n')[0].slice(0, 240)) + '</code></div>' : '',
      x.lastGate === 'error' ? '<div class="perr"><b>gate 出错</b>' + (x.lastGateAt ? ' · ' + esc(fmtAgo(x.lastGateAt)) : '') +
        ' · 本轮未放枪, 下次照常重试' + (x.lastError ? '<code>' + esc(x.lastError.split('\n')[0].slice(0, 240)) + '</code>' : '') + '</div>' : '',
    ].join('');
    return '<article class="tcard' + (broken(x) ? ' bad' : '') + '" data-id="' + esc(x.id) + '">' +
      '<div class="tc-time"><b>' + esc(fmtHM(x.nextAt)) + '</b><span>' + esc(fmtDayClock(x.nextAt).replace(/ \d\d:\d\d$/, '')) + '</span>' +
        '<em>' + esc(fmtIn(x.nextAt)) + '</em></div>' +
      '<div class="tc-main">' +
        errs +
        '<div class="prule">' + ruleHTML(x.when) + '</div>' +
        '<div class="ptitle">' + esc(head.slice(0, 120)) + '</div>' +
        flowHTML(x) +
        '<details class="pprompt" data-id="' + esc(x.id) + '"' + (PLAN_OPEN[x.id] ? ' open' : '') + '>' +
          '<summary>prompt<span>' + esc((x.note ? lines[0] : lines.slice(1).join(' ')).slice(0, 90)) + '</span></summary>' +
          '<pre>' + esc(x.prompt) + '</pre></details>' +
        '<div class="pfoot">' + gateHTML(x) +
          '<span>' + (x.lastFired ? '上次触发 ' + esc(fmtAgo(x.lastFired)) : '还没跑过') + '</span>' +
          '<span class="pid" title="' + esc(x.file || '') + '">' + esc(x.id) + '</span></div>' +
      '</div>' +
    '</article>';
  };

  // 日程跟着 wizard owner 走。
  var renderPlan = function () {
    var ss = schedulesForRole();
    var bad = ss.filter(broken);
    var next = ss[0];
    var stat = function (k, v, sub, tone) {
      return '<div class="pst' + (tone ? ' ' + tone : '') + '"><span class="k">' + k + '</span><b>' + v + '</b><span class="s">' + sub + '</span></div>';
    };
    var stats = '<div class="pstats">' +
      stat('下一次', next ? esc(fmtHM(next.nextAt)) : '—', next ? esc(fmtIn(next.nextAt) + ' · ' + (next.note || next.id)) : '没有排期') +
      stat('定时任务', ss.length, ss.length ? esc(ss.filter(function (x) { return x.hasGate; }).length + ' 条带 gate') : '—') +
      (bad.length ? stat('出错', bad.length, '见下方红色卡片', 'bad') : '') +
    '</div>';

    var html = stats +
      '<section class="psec">' +
        '<h3>定时任务<span>' + ss.length + '</span></h3>' +
        (ss.length ? renderStrip(ss) + bad.concat(ss.filter(function (x) { return !broken(x); })).map(taskHTML).join('')
          : '<div class="pempty">' + esc(roleNodeName()) + ' 名下没有定时任务 —— 让它 schedule_task 排一个</div>') +
      '</section>';
    // 心跳每 3s 重画一次 —— 没变就不碰 DOM (展开着的 prompt、悬停的提示都留着)。
    if (planEl._html === html) return;
    var planTop = planEl.scrollTop;
    planEl._html = html;
    planEl.innerHTML = html;
    planEl.scrollTop = planTop;
    planEl.querySelectorAll('.wchip.go').forEach(function (c) {
      c.onclick = function (ev) { ev.stopPropagation(); openNode(c.getAttribute('data-t')); };
    });
    planEl.querySelectorAll('.pprompt').forEach(function (d) {
      d.ontoggle = function () { PLAN_OPEN[d.getAttribute('data-id')] = d.open; planEl._html = ''; };
    });
    planEl.querySelectorAll('.strip .pin').forEach(function (p) {
      p.onclick = function () {
        planEl.querySelectorAll('.strip .pin.tip').forEach(function (x) { if (x !== p) x.classList.remove('tip'); });
        p.classList.toggle('tip');   // 触屏没有 hover: 点一下亮出这枚的标签 (CSS .pin.tip span), 再点收起
        var card = planEl.querySelector('.tcard[data-id="' + cssEsc(p.getAttribute('data-id')) + '"]');
        if (!card) return;
        card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
      };
    });
  };
  // ── 载入 / 渲染 ────────────────────────────────────────────────────
  // 滚动状态 = 贴底? + scrollTop + 视口里第一条可见行的 id 与它相对 thread 顶的偏移。
  // 重绘后按这一行对齐而不是只写回 scrollTop: 轮询回包窗口滑动 / 上方块折叠展开都会让内容高度变,
  // 只恢复数字 scrollTop 时正在看的那一截会整体上移 (闪走)。
  var scrollState = function () {
    // 下一帧要贴底 (scrollBottomNext 还没跑): 逻辑上已经贴底, 别为量位置在这一拍把整页排一遍。
    if (bottomRaf) return { top: 0, pinned: true, anchor: null };
    var boxTop = thread.getBoundingClientRect().top;
    var anchor = null;
    for (var i = 0; i < inner.children.length; i++) {
      var c = inner.children[i], id = c.getAttribute('data-id');
      if (!id) continue;
      var rc = c.getBoundingClientRect();
      if (rc.bottom > boxTop + 1) { anchor = { id: id, top: rc.top - boxTop }; break; }
    }
    return { top: thread.scrollTop, pinned: thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90, anchor: anchor };
  };
  var restore = function (st) {
    dropBottom();
    if (st.pinned) { thread.scrollTop = thread.scrollHeight; return; }
    if (st.anchor) {
      for (var i = 0; i < inner.children.length; i++) {
        var c = inner.children[i];
        if (c.getAttribute('data-id') !== st.anchor.id) continue;
        thread.scrollTop = st.top + (c.getBoundingClientRect().top - thread.getBoundingClientRect().top) - st.anchor.top;
        return;
      }
    }
    thread.scrollTop = st.top;
  };
  var scrollBottom = function () { dropBottom(); thread.scrollTop = thread.scrollHeight; };
  // 开 room 的首画贴底挪到下一帧: 这一拍只跑 JS (拼串 + 换 DOM), 整条消息流的排版落进浏览器自己的渲染帧 —— 两段各自不到 150ms,
  // 不再连成一个 300ms 的长任务; rAF 在绘制之前, 不会先闪一帧顶部。等这一帧的时候 scrollState 当它已贴底 (轮询 / 名片重画照样贴底)。
  // 这一帧之前谁动了滚动位置 (跳转落点 / 返回栈还原 / 人自己滚) 就作废: 程序写 scrollTop 的 scroll 事件在下一帧的 rAF 之前派发。
  // 标签页在后台时 rAF 不跑: 直接同步贴底 (反正没人看, 不怕长任务)。
  var bottomRaf = 0;
  var dropBottom = function () {
    if (!bottomRaf) return;
    cancelAnimationFrame(bottomRaf); bottomRaf = 0;
    thread.removeEventListener('scroll', dropBottom);
  };
  // 重画后还原滚动: 贴底的同样挪到下一帧贴 (这一拍不排版), 停在中间的要按锚点行当场摆好。
  var restoreNext = function (st) { if (st.pinned) scrollBottomNext(); else restore(st); };
  var scrollBottomNext = function () {
    if (typeof requestAnimationFrame !== 'function' || document.hidden) return scrollBottom();
    dropBottom();
    bottomRaf = requestAnimationFrame(function () { bottomRaf = 0; thread.removeEventListener('scroll', dropBottom); scrollBottom(); });
    thread.addEventListener('scroll', dropBottom, { passive: true });
  };
  // 把一行直接摆到位 (居中; 比半屏还高的顶对齐): 算一次目标 scrollTop 直接写, 不走 scrollIntoView 的多段滚动。
  var scrollToRow = function (row) {
    if (!row) return;
    dropBottom();
    var tr = thread.getBoundingClientRect(), rr = row.getBoundingClientRect(), vh = thread.clientHeight, h = rr.height;
    var want = thread.scrollTop + (rr.top - tr.top) - (h > vh * 0.6 ? 0 : (vh - h) / 2);
    thread.scrollTop = Math.max(0, Math.min(want, Math.max(0, thread.scrollHeight - vh)));
  };
  // 左上角 = 这一页的主张: 站在谁的位置上 (role, 视角), 它一睁眼背着什么 (宪章), 家在哪、什么时候出生。
  // 永远是 role 的名片: 选中 room 只换右侧的 detail, 不换名片。
  var fact = function (ic, txt, tip, attr, tone) {
    var cls = 'fx' + (attr === 'charter' && S.charter ? ' on' : '') + (attr === 'plan' && S.pane === 'plan' ? ' on' : '') + (tone ? ' ' + tone : '');
    return '<span' + (attr ? ' class="' + cls + '" data-rb="' + attr + '"' : '') + ' title="' + esc(tip || txt) + '">' + ic + ' ' + esc(txt) + '</span>';
  };
  var roomTitle = function (r) {
    return r ? roomNameOf(r, '') : D.roomId;
  };
  // 🏠 = 这个 wizard 的主群: target key 的 base principal 那个聊天 (不是创建者 —— 创建者另起「👤 创建者」)。
  // 名字取 room 列表里显示的那个 (host 起的别名优先), 没有才用服务端给的聊天名; 都没有就不画, 不拿 id 凑数。
  var homeFact = function (w) {
    var hr = w.chatId ? roomById(w.chatId) : null, nm = hr ? roomNameOf(hr, w.chat) : w.chat;
    // fx-home: 关系行里排最后、吃掉本行剩下的宽度 (最多两行), 不把创建者挤到下一行。
    return nm ? '<span class="fx-home" title="' + esc('主群: ' + nm + ' (这个成员常驻的聊天; ' + (w.chatId || '') + ')') + '">🏠 ' + esc('主群 ' + nm) + '</span>' : '';
  };
  // 选中 room 时右栏顶部画「房间名片」(名称 · 种类 · 传输 · 人数 · host · 建于), 不画成员名片; 视角成员在成员区里带「名片」入口 (点它才切到它的成员名片, 清掉 room 选中)。
  var roomCard = function (el) {
    var r = roomById(D.roomId) || D.room || { id: D.roomId }, rm = D.room || r;
    var label = roomTitle(r), ms = D.members || [];
    var host = rm.host && rm.host.kind === 'wizard' ? nodeByUid(rm.host.id) : null;
    var tp = r.transport ? (r.kindLabel || TRANSPORT_WORD[r.transport] || r.transport) : '仅本地';
    var open = (D.duties || []).length;
    var accs = accessListOf(r), accText = accs.map(accessWordOf).join(' / ');
    var accTip = accText ? '接入点: ' + accText + ' — 承载这个 room 的传输 (消息从这些接入点进来, 回话按各自接入点发回)' : '接入点: 仅本地 — 不绑定任何 IM, 只在 web / rolepage 里';
    var accBadges = accs.length ? accs.map(function (a) { return '<span class="rb-ap-b">' + esc(accessWordOf(a)) + '</span>'; }).join('') : '';
    var facts = [
      open ? fact('📌', '未决 ' + open, '本 room 里开着的 duty ' + open + ' 件 (下面的「依赖」)') : '',
      host ? '<span class="rb-host" title="' + esc('host: 本 room 里最早加入的成员, 绑定 / 改名 / 公告归它管') + '"><span class="rb-host-cr" role="img" aria-label="host">' + gearIcon('lord', 'rb-host-ico', 14) + '</span> host ' + esc(host.name) + '</span>' : '',
      D.createdAt ? fact('🐣', fmtAgo(D.createdAt), '建于 ' + fmtDay(D.createdAt)) : '',
    ].filter(Boolean).join('');
    var brainTail = accs.length
      ? '<span class="rb-ap" title="' + esc(accTip) + '">' + accBadges + '</span>'
      : (roomKindWord(r).indexOf(tp) >= 0 ? '' : '<span class="rb-ef" title="' + esc(r.transport ? '承载传输: ' + (TRANSPORT_WORD[r.transport] || r.transport) : '不绑定任何 IM, 只在 web / rolepage 里') + '">' + esc(tp) + '</span>');
    var html = '<div class="id rb-one rb-roomid"><span class="av">' + esc(roomIcon(r)) + '</span><span class="l">' +
      '<span class="nl"><span class="nm" title="' + esc(label + (D.roomId ? ' · ' + D.roomId : '')) + '">' + esc(label) + '</span></span>' +
      '<span class="rb-brain"><span class="rb-model">' + esc(roomKindWord(r)) + '</span>' + brainTail + '</span></span></div>' +
      '<span class="facts env">' + facts + '</span>';
    if (el._html !== html) {
      el._html = html; el.innerHTML = html;
    }
  };
  // 房间名片与成员名片各占一个容器: 选中 room 时只露房间名片 (CSS .rb-room 把 #rb-who 藏起来), 成员名片照常在后台重画 (session 下拉 / _html 比较 / 回到名片时不闪)。
  var roomSlot = function () {
    var rb = $('#rolebar'), el = $('#rb-room');
    if (rb && !el) { el = document.createElement('div'); el.className = 'who'; el.id = 'rb-room'; rb.appendChild(el); }
    if (rb) rb.classList.toggle('rb-room', ctxMode() === 'room');
    return el;
  };
  var rolebar = function () {
    var el = $('#rb-who');
    if (!el) return;
    var mr = memberRoomState(), mrName = mr ? safeName((D.wizard && D.cardRole === D.role ? D.wizard.name : (nodeOf(D.role).name || D.role))) + '：' + mr.rooms.map(function (x) { return x.roomName; }).join('、') : '';
    var slot = roomSlot();
    if (slot) { if (ctxMode() === 'room') roomCard(slot); else if (slot._html) { slot._html = ''; slot.innerHTML = ''; } }
    var w = D.wizard;
    // 名片还是上一个 role 的 (刚换 role、新名片在路上 / 取失败): 不画旧人, 先用名册里的名字占位 —— 否则顶栏已是「新人的视角」名片却还是旧人。
    if (!w || D.cardRole !== D.role) {
      if (!D.role) { el.innerHTML = ''; el._html = ''; return; }
      el._html = '';
      var ph = nodeOf(D.role);
      setTitle(mrName ? mrName + ' · ' + BASE_TITLE : (ph.label ? ph.label + ' ' : '') + (ph.name || D.role) + ' · ' + BASE_TITLE);
      var phf = meFaceOf(ph);
      el.innerHTML = '<div class="id">' + (isLordNode(ph) ? terrAvatarHTML(ph, 44, 'av') : '<span class="av' + (phf ? ' av-me' : '') + '">' + esc(phf ? phf.ch : ph.label || WZ.tierEmoji()) + '</span>') + '<span class="l"><span class="nl"><span class="nm">' + esc(ph.name || D.role) + '</span></span></span></div>';
      return;
    }
    var born = w.bornAt || (D.sessions || []).reduce(function (m, s) { return s.start && (!m || s.start < m) ? s.start : m; }, 0);
    var cb = D.charterBrief;
    // 日程排最后, 可点: 名下排了什么 (main 的口径 —— 名片是这一栏唯一的入口)。
    var pf = schedulesForRole().length ? planFact() : null;
    // lead / 聪明程度在名册快照 (world) 的节点上; 快照还没到 (svr 刚重启) 时 nodeOf 给的占位没有这两项, 名片就不画。
    var nd = nodeOf(w.id);
    var us = D.stats && D.stats.usage || {};
    // 关系行: 它是谁的什么 (主群 / 创建者 / 领主 / 队长) —— 不省略, 主群名可折两行。环境行: 它在哪、多重 (工作区 / 出生 / 宪章 / ctx / 日程)。
    var rel = [
      w.parent && w.parent.name ? fact('👤', '创建者 ' + w.parent.name, '创建者: ' + w.parent.name + ' (spawn / clone 出它的成员, 管理上的 parent)') : '',
      homeFact(w),
    ].filter(Boolean).join('');
    var env = [
      w.cwd ? fact('🗂️', shortCwd(w.cwd), w.cwd) : '',
      born ? fact('🐣', fmtAgo(born), '出生于 ' + fmtDay(born)) : '',
      cb ? fact('📜', '≈' + fmtTok(cb.tokens), '宪章 ≈' + fmtTok(cb.tokens) + ' token · ' + fmtClock(cb.at) + ' 压进系统提示 · 点开看全文', 'charter') : '',
      pf ? fact(pf[0], pf[1], pf[2], pf[3], pf[4]) : '',
    ].filter(Boolean).join('');
    // 模型 + effort + 聪明度: 它「是什么脑子」, 属于身份头 (名字下一行小字), 不属于累计消耗的用量卡。
    var ms = D.stats || {};
    // ctx = 最近一次请求送入的 input + 缓存; 有窗口就画占用条 + 百分比 (≥60% 琥珀、≥85% 红: 快到要交接 / 压缩了)。
    var cxPct = us.ctx && ms.ctxWindow ? Math.min(100, Math.round(us.ctx / ms.ctxWindow * 100)) : 0;
    var ctxRow = us.ctx ? '<span class="rb-ctx' + (cxPct >= 85 ? ' hot' : cxPct >= 60 ? ' warm' : '') + '" title="' + esc('上下文 ' + fmtTok(us.ctx) + (ms.ctxWindow ? ' / ' + fmtTok(ms.ctxWindow) + ' (' + cxPct + '%)' : '') + ' — 最近一次请求送入的 input + 缓存') + '">' +
      '<span class="rb-ctx-l">上下文</span>' + (ms.ctxWindow ? '<i class="rb-ctx-bar"><b style="width:' + Math.max(cxPct, 2) + '%"></b></i>' : '') +
      '<span class="rb-ctx-v">' + esc(fmtTok(us.ctx)) + (ms.ctxWindow ? '<em> / ' + esc(fmtTok(ms.ctxWindow)) + ' · ' + cxPct + '%</em>' : '') + '</span></span>' : '';
    var brain = (ms.modelLabel || ms.model || ms.effort) ? '<span class="rb-brain">' +
      (ms.modelLabel || ms.model ? '<span class="rb-model" title="' + esc(ms.model || '') + '">' + esc(ms.modelLabel || ms.model) + '</span>' : '') +
      (ms.effort ? '<span class="rb-ef" title="effort 档位">' + esc(ms.effort) + '</span>' : '') + '</span>' + ctxRow : ctxRow;
    // 身份标记 (名字右边同一行): 领主 / 队长 chip + 档位 chip (聪明度多边形 + 档位词); 原先在关系行 / 模型行里的这几项搬到这里, 只留一处。
    // 只留图标, 词在 title / aria-label 里 (图标本身不可读, 所以 role=img)。
    var ranks = (nd.steward ? '<span class="rb-rk lord" role="img" aria-label="领主" title="领主: 它是所在聊天此刻的领主分身 (绑定一块领地的那一位)">' + gearIcon('lord', 'fx-gear', 13) + '</span>' : '') +
      (nd.lead ? '<span class="rb-rk lead" role="img" aria-label="队长" title="队长 (lead): 被派来领一件复杂活 (daemon 在 lead 派活时记下, 不能自封)">' + gearIcon('captain', 'fx-gear', 13) + '</span>' : '') +
      (nd.kind !== 'human' ? '<span class="rb-rk tier" title="' + esc(smartsTip(nd)) + '">' + smartsIcon(nd.smarts) + '</span>' : '');
    // 职责与它手上某条开着的账的标题同文 / 同前缀 (一次性执行者的职责就是派活摘要) 时不画: 同一句话在名片 / 依赖卡 / 中栏消息里出现三遍。
    var norm = function (x) { return String(x || '').replace(/\s+/g, ' ').replace(/(…|\.{3})$/, '').trim(); };
    var jobN = norm(w.description);
    var dupJob = !!jobN && memberOpen().filter(function (x) { return x.focus; }).some(function (x) {
      var t = norm(x.title);
      return Math.min(t.length, jobN.length) >= 6 && (t.indexOf(jobN) === 0 || jobN.indexOf(t) === 0);
    });
    var st = w.busy ? '<span class="rv-chip go">执行中</span>'
      : w.waiting && w.waiting.length ? '<span class="rv-chip warn">等审批 ' + esc(w.waiting.join(',')) + '</span>'
      : w.alive ? '<span class="rv-chip ok">在线</span>' : '<span class="rv-chip">冷</span>';
    // 会话切换属于「这个角色」: 放在左上的名片里, 不占右栏头。
    // 会话切换 = main 的那个下拉 (name 右边): 只有一段就没什么可选, 不挂。
    // 选中 room 时不挂: session 只作用于「全部记录」那一页。
    var sess = !D.roomId && (D.sessions || []).length > 1 ? sessPicker() : '';
    // 名片 = 头像 · 名字 · 状态 · 会话 (下一行: 模型 · effort · 聪明度), 其下 职责 (单行) / 关系行 / 环境行, 不折叠。
    // 6s 一次的名片刷新照原样重画 (没变就不动 DOM, 见下 _html 比较), 焦点 / 会话下拉不丢。
    var wf = meFaceOf(nodeOf(D.role));
    var html = '<div class="id rb-one">' + (isLordNode(nodeOf(D.role)) ? terrAvatarHTML(nodeOf(D.role), 44, 'av') : '<span class="av' + (wf ? ' av-me' : '') + '">' + esc(wf ? wf.ch : w.label || WZ.tierEmoji()) + '</span>') + '<span class="l">' +
      '<span class="nl"><span class="cp" title="' + esc('点击复制 ' + (w.name || w.id) + (w.id && w.id !== w.name ? ' · ' + w.id : '')) + '"><span class="nm">' + esc(safeName(w.name || w.id)) + '</span></span>' + ranks +
      '<span id="rb-st">' + st + '</span><span id="rb-sp">' + sess + '</span></span>' + brain +
      '</span></div>' +
      (w.description && !dupJob ? '<p class="job" title="' + esc(w.description) + '">' + esc(w.description) + '</p>' : '') +
      (rel ? '<span class="facts rel">' + rel + '</span>' : '') + (env ? '<span class="facts env">' + env + '</span>' : '');
    var fresh = el._html !== html;
    if (fresh) {
      el._html = html; el.innerHTML = html;
      var jb = el.querySelector('.job');
      if (jb) {
        if (jb.scrollHeight > jb.clientHeight + 1) jb.classList.add('more');   // 悬停 title = 全文; 点开 = 就地展开
        jb.onclick = function () { if (jb.classList.contains('more')) jb.classList.toggle('open'); };
      }
      var cp = el.querySelector('.cp');
      bindSessPicker();
      if (cp) cp.onclick = function () { copyText(w.name || w.id); };
      el.querySelectorAll('[data-rb]').forEach(function (x) {
        var a = x.getAttribute('data-rb');
        x.onclick = a === 'charter' ? function () { openCharter(); }
          : function () { setPane(S.pane === 'plan' ? 'msgs' : 'plan'); };
      });
    }
    setTitle(mrName ? mrName + ' · ' + BASE_TITLE : (w.label ? w.label + ' ' : '') + (w.name || w.id) + ' · ' + BASE_TITLE);
  };
  var echoHTML = null;   // web 发话的本地回显, 由 web 模块装上 (见 sendWeb)
  // detail 头的副行 (chat-workbench §4.2): 成员头像叠放 + 人数 · 进行中 N · 传输徽标 (身份只在右上角登录态写一处, §7)。
  var roomSub = function (r) {
    var ms = D.members || [];
    var stack = ms.slice(0, 4).map(function (m) { return avatarHTML({ kind: m.kind }, m.name, nodeIdOf({ kind: m.kind, id: m.id }), 'xs'); }).join('');
    var n = ms.length || (r.members || []).length;
    var duties = (D.duties || []).length || r.openDuties || 0;
    var tp = r.transport ? (r.kindLabel || TRANSPORT_WORD[r.transport] || r.transport) : '仅本地';
    return (n ? '<span class="rv-mem" title="' + esc(ms.map(function (m) { return m.name; }).join('、')) + '"><span class="av-stack">' + stack + '</span>' + n + ' 人</span>' : '') +
      (duties ? '<span class="rv-st go" title="本 room 还有 ' + duties + ' 件未决事项">进行中 ' + duties + '</span>' : '') +
      '<span class="rv-tp" title="' + esc(r.transport ? '承载传输: ' + (TRANSPORT_WORD[r.transport] || r.transport) : '不绑定任何 IM, 只在 web / rolepage 里') + '">' + esc(tp) + '</span>';
  };
  var TRANSPORT_WORD = { wecom: '企微', weixin: '微信', feishu: '飞书', slack: 'Slack', web: 'web' };
  var renderRoom = function () {
    if (S.pane === 'stats') return renderStatsPane();
    if (S.pane === 'me') return renderMePane();
    if (S.pane === 'graph') return renderGraph();
    if (S.pane === 'plan') return renderWizard(true);   // 日程是 role 的另一面: 选中着 room 也照样画它
    WEB.dirty = false;   // 这一遍按当前会话态画 (含页头 / 右栏): boot 末尾的 webRedraw 不必紧跟着再整画一遍
    var r = D.room || { id: D.roomId, kind: 'group', members: [], openDuties: 0 };
    var label = roomTitle(r);
    // 顶栏 = room 标题 (选中列表条目时用它的 summary, 不带成员前缀; 没有选中条目时回落 room 名) + 副行 (成员头像叠放 · 人数 · 进行中 N · 传输徽标)。
    header(detailTitle(esc(label), true) + monBtnHTML(), roomSub(roomById(D.roomId) || r), membersBtn(), false, '');
    var gso = $('#gs-open'); if (gso) gso.onclick = function () { setGsSheet(!S.gsSheet); };
    rolebar();
    renderUsage();
    renderGraphSide();
    drawTyping();
    setTailTint('');   // room 视图没有分组高亮: 别沿用上一个成员视图的底部色带
    // monitor 判断 detail (特殊视角, 只读): 标题旁的 👁 按钮切换; 只画每轮的输入与判决, 没有普通消息流 / 工具调用。
    if (curRoomMonitor() && monOpenOf(D.roomId)) {
      inner.classList.add('mon-detail-open');
      patchChildren(inner, monitorDetailHTML());
      paintDurs(inner);
      renderSide();
      return;
    }
    inner.classList.remove('mon-detail-open');
    if (inner.classList) inner.classList.remove('hl-filtered');
    var older = D.earlier ? '<button class="rv-older" id="rv-older">‹ 更早</button>' : '';
    shownCharterSids = {};
    patchChildren(inner, older + listHTML(D.msgs, false, D.notes, D.earlier, D.cards, D.procs) + (echoHTML ? echoHTML(D.roomId) : '') + (S.charter ? '<section class="rv-charter">' + S.charter + '</section>' : ''));
    fillMd(inner);
    paintDurs(inner);
    if (S.hit && S.hit.until > Date.now()) { var hr = inner.querySelector('.rv-msg[data-id="' + cssEsc(S.hit.id) + '"]'); if (hr) hr.classList.add('hit'); }
    var o = $('#rv-older'); if (o) o.onclick = function () { olderPage(); };
    restoreOpen();
    renderSide();
  };
  var LOADING_HTML = '<div class="rv-none rv-loading">加载中…</div>';
  var renderWizard = function (skipBody) {
    if (S.pane === 'stats') return renderStatsPane();
    if (S.pane === 'me') return renderMePane();
    if (S.pane === 'graph') return renderGraph();
    WEB.dirty = false;   // 同 renderRoom: 页头 / 右栏这一遍已按当前会话态画
    var w = D.wizard || { name: D.role, label: WZ.tierEmoji() };
    var plan = S.pane === 'plan';
    // 顶栏只有标题与视角切换: 模型 / 在线 / 职责都属于这个 role, 在左上名片 (模型在成员右栏底部的用量条上)。
    // 日程是同一个窗口的另一面 —— 标题改成「谁的日程」, 右上角回对话。
    // 没选中 room 时标题 =「<role 名> 的全部聊天记录」: 这一页 = 这个 role 在所有 room 里的记录 (不写「视角」)。
    header(plan ? '<span class="rv-lb">📅</span> 日程与计划' : (memberRoomTitleHTML() || detailTitle(esc(roleNodeName()) + ' 的全部聊天记录')),
      plan ? esc(roleNodeName()) + ' 名下的定时任务与计划' : '',
      plan ? '<button class="rv-act" id="rv-back">‹ 对话</button>' : memberSheetBtn());
    var gso2 = $('#gs-open'); if (gso2) gso2.onclick = function () { setGsSheet(!S.gsSheet); };
    rolebar();
    renderGraphSide();
    drawTyping();
    renderUsage();
    if (plan) { renderPlan(); return; }  // 正文在日程栏里, 时间轴的 DOM 原样留着
    if (skipBody) return;  // 时间轴没变: 头更新了, 正文留给 DOM (展开态 / 滚动位置不受打扰)
    var older = D.stream && D.streamMore ? '<button class="rv-older" id="rv-older">‹ 更早</button>' : '';
    var note = D.ledger ? '' : '<div class="rv-note">这个部署没有 room 账本 — 只能看名片, 看不到消息 (要历史请打开 daemon 的 chat)。</div>';
    var ot = openTools();
    shownCharterSids = {};
    patchChildren(inner, note + charterTopHTML() + older + (D.wizLoading ? LOADING_HTML : (D.stream ? streamHTML(D.streamOld.concat(D.stream), charterAfterMarkHTML) : listHTML(D.msgs, true)) + (echoHTML && memberView() ? echoHTML(wcRoom()) : '')));
    paintDurs(inner);
    paintMemberHL();
    var ob = $('#rv-older'); if (ob) ob.onclick = function () { olderPage(); };
    fillMd(inner);
    applyFold(inner);
    reopenTools(ot);
    if (isMonitorRole()) openMonitorView(inner);
    inner.classList.toggle('monview', isMonitorRole());
    restoreOpen();
    renderSide();
  };
  // 当前 role 是不是某个 room 的 monitor (感知器): 名册 tag 是 monitor, 或在任一 room 里的成员角色是 monitor。
  var isMonitorRole = function () {
    var nd = D.wizard && D.cardRole === D.role ? D.wizard : null;
    if (nd && nd.tag === 'monitor') return true;
    return (W.rooms || []).some(function (r) {
      var mo = r.monitor;
      return !!(mo && mo.who && (isRoleId(nodeIdOf(mo.who)) || (!!D.uid && mo.who.kind === 'wizard' && mo.who.id === D.uid)));
    });
  };
  // monitor 的页面只做一件事: 每次判决的完整输入 (注入原文) 与结果 (room_activate 的入参 / 回包)。
  // 所以默认全摊开 —— 注入原文替掉摘要气泡, 过程框展开, 每次工具调用的正文取回来; 人手收起过的 (FOLD) 不再强开。
  var openMonitorView = function (root) {
    root.querySelectorAll('.steps[data-key].folded').forEach(function (st) {
      if (FOLD[st.getAttribute('data-key')] === undefined) st.classList.remove('folded');
    });
    root.querySelectorAll('details.tool-call').forEach(function (d) { d.open = true; loadTool(d); });
    root.querySelectorAll('.rv-msg.them').forEach(function (a) {
      var rb = a.querySelector('[data-raw-toggle]');
      if (rb) { a.classList.add('raw'); rb.classList.add('on'); }
    });
  };
  // 服务端回包 → D: 名册缺席时拿 id 当名字 (成员 / 发话人), 一律过一遍 safeName, 名册到了下一轮取回来就是真名。
  var applyRoom = function (r) {
    // 名册里已没有的 wizard (退役 / 被顶替, 账本里还挂着): 服务端拿 uid 当名字 → 显示「已退役 · 尾号」并标 gone 灰显, 不留省略号。
    var RETIRED_UID = /^w[0-9a-f]{12}$/;
    var fixM = function (ms) { return (ms || []).map(function (m) {
      if (!m || !m.name || !ID_LIKE.test(m.name)) return m;
      return RETIRED_UID.test(m.name) ? Object.assign({}, m, { name: '已退役 · ' + m.name.slice(-4), gone: true }) : Object.assign({}, m, { name: safeName(m.name) });
    }); };
    if (r.room && r.room.members) r.room = Object.assign({}, r.room, { members: fixM(r.room.members) });
    if (r.room) applyRoomTitleOverride(r.room);
    // room 快照 (4s 一拍) 比世界快照 (6s 一拍, 还要整包构建) 新时, 它带的名字就是最新的: 回写 W.rooms 并重画侧栏 ——
    // 别人 (成员 / 别的标签页) 改了正开着的 room 的名, 详情里改名行一到, 侧栏 chat item 跟着变, 不再落后一拍世界。
    var wr = r.room && (r.at || 0) > (W.at || 0) ? roomById(r.room.id) : null;
    var renamed = !!wr && (wr.title || '') !== (r.room.title || '');
    if (renamed) wr.title = r.room.title;
    D.room = r.room; D.label = r.label || ''; D.members = fixM(r.members); D.duties = r.duties || []; D.createdAt = r.createdAt || 0;
    D.verdicts = {}; (r.verdicts || []).forEach(function (v) { D.verdicts[v.msg] = v; });
    // parts=main 不带右栏那一半: 同一 room 的留着 (没有就用上次的 side 缓存, 再没有就空着等 loadRoomSide; 右栏此时按 duties 现拼图)。
    var rid = r.room && r.room.id;
    if (r.parts !== 'main') applyRoomSide(rid, r);
    else if (D.sideFor !== rid) { if (roomSideCache[rid]) applyRoomSide(rid, roomSideCache[rid]); else { D.roomGraph = null; D.monitorRounds = []; D.monitorShared = false; D.sideFor = ''; } }
    D.msgs = (r.msgs || []).map(function (m) { return m && m.authorName && ID_LIKE.test(m.authorName) ? Object.assign({}, m, { authorName: safeName(m.authorName) }) : m; });
    D.notes = r.notes || [];
    D.cards = r.cards || [];
    D.procs = r.procs || [];
    D.live = r.live || [];
    D.total = r.total || 0; D.earlier = r.earlier || ''; D.at = r.at;
    if (renamed) renderSide();
  };
  // 每个 room 最近一次的回包: 点开时先用它即时渲染 (不等网络), 后台照常取新的盖上去。只存一页的首页, 最多 12 个 room。
  // roomSideCache = 同一个 room 的 parts=side (依赖图 + monitor 轮次), 跟着 roomCache 一起淘汰。
  var roomCache = {}, roomCacheOrder = [], roomSideCache = {};
  var cacheRoom = function (id, r) {
    if (!roomCache[id]) { roomCacheOrder.push(id); if (roomCacheOrder.length > 12) { var gone = roomCacheOrder.shift(); delete roomCache[gone]; delete roomSideCache[gone]; } }
    if (r && r.room) applyRoomTitleOverride(r.room);
    roomCache[id] = r;
  };
  // 开 room 分两发 (服务端 parts): main = 气泡要的 (最近 ROOM_PAGE 条 + 卡 / 成员 / 判决 / 正在), side = 右栏依赖图 + monitor 判决轮次 ——
  // 后者要扫全机的账与记录, 最贵、气泡用不着, 所以 main 画完才取 side; 更早的页往上滚 / 点「更早」时按 before 倒着取, 也只要 main。
  // 参数对象的键序固定 (roomMainQ): 预取与点开拼出同一个 URL, api() 才能把在飞的那发共用。
  var ROOM_PAGE = 30;
  var roomMainQ = function (id, limit, before) { return { room: id, parts: 'main', before: before || '', limit: limit || ROOM_PAGE }; };
  // 悬停 / 按下 chat item 时预取的首页 (/api/room parts=main 一页): 点开时 5s 内的那发直接拿来用 (在飞就接上, 回来了就当场画), 过期的丢掉。
  // 只给点开用, 不进 roomCache (那是「去过的 room」, 别让扫过的行把它挤掉)。
  var ROOM_PRE_MS = 5000;
  var roomPre = {};
  var prefetchRoom = function (id) {
    id = canonRoom(id);
    var now = Date.now();
    Object.keys(roomPre).forEach(function (k) { if (now - roomPre[k].at > ROOM_PRE_MS) delete roomPre[k]; });
    if (!id || (D.mode === 'room' && D.roomId === id) || roomPre[id] || !cacheOn('prefetch')) return;
    var p = api('api/room', roomMainQ(id));
    p.then(function (r) { if (roomPre[id] && roomPre[id].p === p) roomPre[id].r = r; }, function () { if (roomPre[id] && roomPre[id].p === p) delete roomPre[id]; });
    roomPre[id] = { p: p, at: now };
  };
  var takePrefetch = function (id, limit) {
    var x = roomPre[id];
    delete roomPre[id];
    return x && (!limit || limit === ROOM_PAGE) && Date.now() - x.at <= ROOM_PRE_MS ? x.p : null;
  };
  // 服务端一页只回最近的 limit 条: 新消息进来会把最老的几条挤出窗口。轮询时把上一份里被挤掉的
  // 头部接回前面 (像 wizard 时间轴那样只增不减), 否则 scrollTop 写回去了、正在看的内容却整体上移。
  // 新旧窗口没有交集 (一次进来 ≥ limit 条, 如页面隐藏很久后恢复) 就不接: 中间缺一段不如整页换掉。
  var ROOM_KEEP_MAX = 500;
  var keepPrevHead = function (prev, prevEarlier) {
    var ms = D.msgs;
    if (!prev.length || !ms.length) return;
    var firstSeq = ms[0].seq;
    if (prev[prev.length - 1].seq < firstSeq) return;
    var kept = prev.filter(function (m) { return m.seq < firstSeq; });
    if (!kept.length) return;
    D.msgs = kept.concat(ms);
    D.earlier = prevEarlier;
    if (D.msgs.length > ROOM_KEEP_MAX) { D.msgs = D.msgs.slice(-ROOM_KEEP_MAX); D.earlier = D.msgs[0].id; }
  };
  // 右栏那一半 (parts=side): 气泡画完再取。轮询时消息流没变就最多 SIDE_MS 取一次 (依赖图也会被别的 room 的关账改动, 所以不是从不取);
  // 同一 room 一次只在飞一发。回包与上一份相同就不碰 DOM; 变了只重画右栏 (monitor 判断详情开着时重画正文)。
  var SIDE_MS = 12000;
  var loadRoomSide = function (id, gen, force) {
    var sd = S.roomSide;
    if (sd && sd.id === id && (sd.busy || (!force && Date.now() - sd.at < SIDE_MS))) return;
    var slot = S.roomSide = { id: id, at: Date.now(), busy: true, sig: sd && sd.id === id ? sd.sig : '' };
    api('api/room', { room: id, parts: 'side' }).then(function (r) {
      slot.busy = false;
      if (!r || !r.ok || gen !== S.roomGen || D.roomId !== id || S.roomSide !== slot) return;
      roomSideCache[id] = r;
      var sig = JSON.stringify([r.graph || null, r.monitorRounds || [], !!r.monitorShared]);
      var same = sig === slot.sig && D.sideFor === id;
      slot.sig = sig;
      applyRoomSide(id, r);
      if (same || D.mode !== 'room') return;
      if (curRoomMonitor() && monOpenOf(id)) renderRoom(); else renderGraphSide();
    }, function () { slot.busy = false; });
  };
  var applyRoomSide = function (id, r) {
    D.roomGraph = r.graph || null; D.monitorRounds = r.monitorRounds || []; D.monitorShared = !!r.monitorShared; D.sideFor = id;
  };
  // poll = 定时刷新 (tick), 区别于人点开: 回包与上一份没有差别就一个字也不碰 DOM; 有差别时滚动位置在「替换 innerHTML 的那一刻」现取现还
  // (旧写法在发请求前取、回包后还: 请求在路上时用户滚过的距离被拽回去 —— 远端 svr 上每 4s 一次、可见), 只有贴底才跟随新内容。
  var loadRoom = function (id, limit, instant, poll, jumpId) {
    id = canonRoom(id);
    // room = 选中态, role 不动 (名片 / 宪章属于 role); 名片没跟上这个 role 就补取一次。
    if (!poll) { D.mode = 'room'; D.roomId = id; D.mode0 = 'room'; S.memberRoom = null; S.hlSel = ''; syncHLSideBar(''); resetPane(); syncUrl(); if (D.cardRole !== D.role) loadCard(); }
    // 后发先至: 定时刷新的那一发晚于点开 / 搜索跳转回来时, 丢掉它 (不然会把视图拽回旧 room / 拽回底部)。
    var gen = poll ? S.roomGen : (S.roomGen = (S.roomGen || 0) + 1);
    // 轮询 (4s 定时 + 发话后的 1s 加密) 不叠发: 同一 room 上一发还在路上就复用它 —— 服务端慢的时候叠发只会把它压得更慢。
    if (poll && S.roomPoll && S.roomPoll.id === id) return S.roomPoll.p;
    var shown = false;
    var sigOf = function (x) { return id + '|' + JSON.stringify(Object.assign({}, x, { at: 0, live: 0 })); };
    if (instant && roomCache[id] && roomCache[id].ok) {
      // 本地有上次的回包: 先画出来 (instant), 不白屏; 新鲜的到了再按签名决定要不要重画。
      setSwitching(false);
      applyRoom(roomCache[id]); renderRoom();
      if (jumpId && landRow(jumpId)) S.jumpSeated = jumpId; else scrollBottomNext();
      shown = true; S.roomSig = sigOf(roomCache[id]);
    } else if (!poll) setSwitching(true);   // 没缓存: 压淡旧视图留着, 等回包到了再换
    var req = ((!poll && takePrefetch(id, limit)) || api('api/room', roomMainQ(id, limit))).then(function (r) {
      if (gen !== S.roomGen || D.roomId !== id) return false;
      if (!r.ok) { setSwitching(false); inner.innerHTML = '<div class="rv-none">' + esc(r.error || '加载失败') + '</div>'; if (gside) gside.hidden = true; return; }
      S.roomAt = { id: id, at: Date.now() };
      if (!limit || limit <= ROOM_PAGE) cacheRoom(id, r);
      // live (谁正在做什么) 不参与「有没有变」: 它每调一次工具就变, 只刷新底部指示行, 不为它重画整条消息流。
      var sig = sigOf(r);
      if ((poll || shown) && sig === S.roomSig) { setSwitching(false); D.at = r.at; D.live = r.live || []; drawTyping(); loadRoomSide(id, gen, !poll); return false; }
      S.roomSig = sig;
      var st = scrollState();
      var prevMsgs = D.msgs, prevEarlier = D.earlier;
      applyRoom(r);
      if (poll) keepPrevHead(prevMsgs, prevEarlier);
      setSwitching(false);
      renderRoom();
      if (jumpId && !poll && landRow(jumpId)) {
        // 跳转目标就在这次回包里: 渲染完直接摆到目标位置并高亮, 不经过贴底 / 恢复旧滚动再跳。
        S.jumpSeated = jumpId;
      } else if (poll || shown) {
        var hr = S.hit && S.hit.until > Date.now() && rowEl(S.hit.id);
        if (hr) scrollToRow(hr); else restoreNext(st);
      } else scrollBottomNext();
      loadRoomSide(id, gen, true);
    }).catch(function (e) {
      // 人点开的那次连不上 (svr 重启空窗): 别让视图永远压淡; 提示条在报断线, 恢复后 tick 的轮询会把这个 room 补出来。轮询失败照旧静默。
      if (!poll && gen === S.roomGen && D.roomId === id) { setSwitching(false); if (!shown) inner.innerHTML = '<div class="rv-none">加载失败, 稍后会自动重试</div>'; }
      if (poll) throw e;
    });
    if (!poll) return req;
    var slot = S.roomPoll = { id: id, p: req };
    var clear = function () { if (S.roomPoll === slot) S.roomPoll = null; };
    req.then(clear, clear);
    return req;
  };
  // 名片 (api/wizard?card=1): role 的身份 / 用量 / 日程 / 宪章摘要, 不带消息与时间轴。两种视角共用: 全部记录由 loadWizard 带回同一份,
  // 选中 room 时消息来自 /api/room, 名片仍要 role 的 —— 只取这一份。D.cardRole = 这份名片属于哪个 role。
  var applyCard = function (r) {
    D.wizard = r.role; D.uid = r.uid || ''; D.ledger = r.ledger !== false;
    D.schedules = r.schedules || []; D.charterBrief = r.charter || null; D.charters = r.charters || null; D.stats = r.stats || null;
    D.graph = r.graph || null; D.doing = r.doing || null;
    D.sessions = r.sessions || []; D.at = r.at; D.recvAt = Date.now(); D.cardRole = D.role; S.cardAt = Date.now();
  };
  // 刚到手的名片 (启动时 bootMain 已取过 / 2s 内取过) 不必再取一次。
  var cardFresh = function (role) { return D.cardRole === role && Date.now() - (S.cardAt || 0) < 2000; };
  // 刚建的副本 (S.fresh, 见 openChatReq): 服务端名册还没有它时 pickRole 退回查看者本人 —— 这份回包不采纳 (否则 D.role 被改成登录人,
  // 组合视图 <副本, 新 room> 失效、右栏落到自己的页上), 隔一会重取; 认出它了或重取 FRESH_MAX 次仍认不出 (老 daemon / 推送失败) 就放手, 照常采纳。
  var FRESH_MAX = 8, FRESH_MS = 1500;
  var freshMiss = function (asked, r) {
    var f = S.fresh;
    if (!f || f.role !== asked) return false;
    if (!r.role || !r.role.id || r.role.id === asked || f.n >= FRESH_MAX) { S.fresh = null; return false; }
    return true;
  };
  var retryFresh = function (role, keepScroll) {
    var f = S.fresh;
    if (!f || f.role !== role) return;
    f.n++;
    setTimeout(function () {
      if (S.fresh !== f || D.mode !== 'wizard' || D.role !== role) return;
      loadWizard(role, keepScroll);
      if (!cardFresh(role)) loadCard();
    }, FRESH_MS);
  };
  var loadCard = function () {
    var role = D.role;
    if (!role) return Promise.resolve(false);
    return api('api/wizard', { role: role, card: '1' }).then(function (r) {
      if (!r.ok || role !== D.role) return false;
      if (freshMiss(role, r)) return false;
      var fresh = D.cardRole !== ((r.role && r.role.id) || role);
      if (r.role && r.role.id && r.role.id !== D.role) { noteRoleAlias(D.role, r.role.id); D.role = r.role.id; syncUrl(); }
      applyCard(r);
      // 看某个 role 的全部记录时: 名片 (/api/wizard?card=1, ~20ms) 比时间轴先到, 先把页头 / 名片 / 用量画出来, 正文等它自己的回包。
      if (D.mode === 'wizard' && !D.roomId) { renderWizard(true); return true; }
      if (D.roomId && D.mode === 'room') {
        // 名片到手: 「我」(D.uid) 与顶栏的视角名才算得准, 第一次到要把 room 重画一遍 (滚动位置不动); 之后 6s 一刷只换名片与用量, 不碰消息。
        var st = fresh ? scrollState() : null;   // 先取再动 DOM: 取在改动之后会多一次整页同步排版
        rolebar(); renderUsage();
        if (fresh) { renderRoom(); restoreNext(st); }
      }
      return true;
    }).catch(function () { return false; });
  };
  // 每个成员页 (role + session) 最近一次的回包: 再点回去先拿它即时画出来 (不白屏), 后台照常取新鲜的; 最多 8 个。
  var wizCache = {}, wizCacheOrder = [];
  var wizKey = function (role, sess) { return (role || '') + '|' + (sess || 'all'); };
  var cacheWizard = function (key, r) {
    if (!wizCache[key]) { wizCacheOrder.push(key); if (wizCacheOrder.length > 8) delete wizCache[wizCacheOrder.shift()]; }
    wizCache[key] = r;
  };
  // 一份 /api/wizard 回包灌进 D 并画出来; keepOld / same 语义同原轮询: 同一段会话只累加更早页 / 没变只换壳不重画正文。
  var applyWizardResp = function (r, keepOld, keepScroll, same) {
    var rid = (r.role && r.role.id) || D.role;
    D.mode0 = 'wizard'; D.role0 = rid;
    // 没在 URL 里指定视角的老链接 / 只有 id 的票据 / 用名字点进来的: 认下规范身份并回写 URL。
    if (rid !== D.role) { noteRoleAlias(D.role, rid); D.role = rid; syncUrl(); }
    D.msgs = r.msgs || []; D.total = r.total || 0; D.earlier = r.earlier || '';
    var tail = r.stream || null;
    if (keepOld && D.stream && tail && tail.length) {
      var cut = tail[0].ts;
      D.streamOld = D.streamOld.concat(D.stream.filter(function (x) { return x.ts < cut; }));
    } else if (!keepOld) { D.streamOld = []; D.streamMore = !!r.streamEarlier; }
    D.wizLoading = false;
    D.stream = tail; D.streamSig = streamSig(tail); D.streamSess = r.session || 'all';
    D.session = r.session || 'all'; applyCard(r);
    D.members = []; D.duties = []; D.roomGraph = null; D.verdicts = {}; D.monitorRounds = []; D.monitorShared = false; D.sideFor = ''; D.createdAt = 0;
    setSwitching(false);
    var st = scrollState();   // 替换 DOM 的那一刻现取, 不是发请求前
    renderWizard(same);
    if (!same) { if (keepScroll) restore(st); else scrollBottom(); }
    povLand();
  };
  var loadWizard = function (role, keepScroll, poll) {
    // 换一个人 = 换一段对话: 日程栏 / 宪章只属于刚才那个人, 收回对话面。
    if (role && role !== D.role) { S.charter = null; resetPane(); }
    D.mode = 'wizard'; D.role = role || D.role; D.roomId = ''; syncUrl();
    // 后发先至: 新的一发 (人点的 / 轮询) 取消还在路上的旧请求, 旧视角晚回来的响应既不会渲染也不白占带宽。
    if (S.wizAbort) S.wizAbort.abort();
    var ac = window.AbortController ? new AbortController() : null;
    S.wizAbort = ac; S.wizBusy = true;
    var sess = D.session === 'all' ? '' : D.session;
    var ck = wizKey(role || D.role, sess);
    // 人点开 (非轮询): 有本地缓存就先画出来 (instant), 不等网络; 没缓存就压淡旧视图 (switching) 留着, 等回包到了再换 —— 不清空正文。
    var cached = !poll && wizCache[ck] && wizCache[ck].ok ? wizCache[ck] : null;
    if (cached) applyWizardResp(cached, false, keepScroll, false);
    else if (!poll) setSwitching(true);
    return api('api/wizard', { role: role, session: sess, limit: 60, msgs: '0' }, ac && ac.signal).then(function (r) {
      if (!r.ok) { setSwitching(false); D.wizLoading = false; inner.innerHTML = '<div class="rv-none">' + esc(r.error || '加载失败') + '</div>'; return false; }
      // 回包回来时已经换成选中 room / 换了别人: 这一份作废 (定时刷新的那一发常这样迟到)。
      if (D.mode !== 'wizard' || (role && D.role !== role && !(r.role && D.role === r.role.id))) return false;
      if (freshMiss(role, r)) { if (!poll) retryFresh(role, keepScroll); return false; }
      var rid = (r.role && r.role.id) || D.role;
      // 同一个人 / 同一段会话的轮询: 已翻出来的更早页留着。服务端每次只回尾页, 上一份里滑出尾页的行并进 streamOld (不留缺口)。
      var keepOld = D.mode0 === 'wizard' && D.role0 === rid && D.streamSess === (r.session || 'all');
      var same = keepOld && !!D.stream && D.streamSig === streamSig(r.stream);
      cacheWizard(wizKey(rid, r.session || 'all'), r);
      applyWizardResp(r, keepOld, keepScroll, same);
      return true;
    }).catch(function (e) {
      // 被新的一发取消 = 正常; 其余失败: 人点开的那次给个落点, 轮询失败不打扰 (下一拍再来)。
      if (!ac || ac.signal.aborted || poll || D.mode !== 'wizard') return false;
      setSwitching(false);
      D.wizLoading = false; inner.innerHTML = '<div class="rv-none">加载失败, 稍后会自动重试</div>';
      if (gside) gside.hidden = true;
      return false;
    }).then(function (v) { if (S.wizAbort === ac) S.wizBusy = false; return v; });
  };
  // 点击的同一帧就把视角切过去: 页头 / 名片 / 用量 / 图高亮按名册里已有的数据画, 正文先放「加载中」, 不让上一个人的内容留着冒充新的;
  // 重数据 (时间轴 /api/wizard、名片 card=1、名册 /api/world) 由调用方同时发出, 谁先回谁先画。
  var showSwitching = function () {
    D.mode0 = ''; D.role0 = ''; D.stream = null; D.streamOld = []; D.streamMore = false; D.streamSig = '';
    D.msgs = []; D.earlier = ''; D.members = []; D.duties = []; D.roomGraph = null; D.verdicts = {}; D.monitorRounds = []; D.monitorShared = false; D.sideFor = ''; D.doing = null; D.wizLoading = true;
    setSwitching(false);
    renderWizard();
    thread.scrollTop = 0;
  };
  // 窄屏 (见 NARROW_MQ) 是「列表 / 图」与「chat detail」二选一的两页: CSS 默认只显示 .side, 加了 .app.reading 才换成 .main。
  // 这个 class 曾经没有任何代码会加 —— 窄屏点进聊天后 detail 一直被 display:none, 只看得到列表 / 图。
  // 人主动点开 (列表 / 图 / 搜索 / 成员 / 深链) 才进 detail; 定时刷新直接调 loadRoom / loadWizard, 不翻页。
  var appEl = $('#app');
  var setReading = function (on) { if (appEl) appEl.classList.toggle('reading', !!on); };
  // 切视图等回包时把旧正文轻轻压淡 (不白屏); 新内容画出来时去掉, 由 CSS 过渡淡回。
  var setSwitching = function (on) { if (inner) inner.classList.toggle('switching', !!on); };
  // ── 返回栈: detail 里点进别的 role / room 时压一格 (连同滚动位置), 顶栏出 ← 回去; 同时压一条浏览器历史,
  // 手机的系统返回手势 / 浏览器后退走同一条路 (popstate)。窄屏从列表 / 图点进 detail 也压一格 'list', 返回 = 回列表。
  // 只有「从 detail 区里发起」的跳转才压 view 格 —— 侧栏 / 图里点来点去是平级切换, 不堆栈。
  S.stack = []; S.fromMain = false; S.fromSide = false; S.fromItem = false; S.tbBackOff = false;
  // fromSide: 点的是左侧栏 (chat item / 图节点) —— 平级切换, 不属于 detail 内的「跳转」: pushNav 里据此把栈里已有的 view 格标成 flat, 顶栏的 ← 随之收掉。
  // fromItem: 点的是 chat item 本身 (.ci) —— 点 member / room 进 detail 都是平级切换, 详情顶栏的返回键 (#tb-back) 一并去掉。
  document.addEventListener('click', function (e) { var t = e.target && e.target.closest ? e.target : null; S.fromMain = !!(t && t.closest('.main')); S.fromSide = !!(t && t.closest('.side')); S.fromItem = !!(t && t.closest('.ci')); }, true);
  var chatheadEl = $('#chathead');
  var BACK_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg>';
  var tbb = $('#tb-back');
  if (tbb && !tbb.querySelector('svg')) tbb.innerHTML = BACK_SVG;
  // #tb-back (窄屏「返回会话列表」): 从 chat item 点进详情后收掉 (平级切换); 深链 / 图节点等其它入口照旧保留。
  // 窄屏是「列表 / detail」二选一的单栏, 进了 detail 列表就被藏起来, 顶栏的 ← 是回列表的唯一显式入口 (企微 / 飞书 WebView 的返回在外壳上, 主屏独立窗口根本没有返回):
  // tbBackOff (侧栏点选 = 平级切换不显示 ←) 只对宽屏三栏成立, 窄屏恒显示。
  var syncTbBack = function () { if (tbb) tbb.hidden = !!S.tbBackOff && !narrow(); };
  if (window.matchMedia) { var narrowMq = window.matchMedia(NARROW_MQ); if (narrowMq.addEventListener) narrowMq.addEventListener('change', function () { syncTbBack(); }); }
  var syncJb = function () {
    if (!chatheadEl) return;
    var top = S.stack[S.stack.length - 1], on = !!top && top.k === 'view' && !top.flat, jb = chatheadEl.querySelector('#tb-jb');
    if (!on) { if (jb) jb.remove(); return; }
    if (!jb) {
      jb = document.createElement('button');
      jb.className = 'back jb'; jb.id = 'tb-jb'; jb.setAttribute('aria-label', '返回上一个视图'); jb.title = '返回上一个视图 (浏览器后退同效)'; jb.innerHTML = BACK_SVG;
      jb.onclick = function () { history.back(); };
      chatheadEl.insertBefore(jb, chatheadEl.firstChild);
    }
  };
  // 侧栏点选 = 重新定位: 之前 detail 内跳转压的 view 格不再有「回到刚才」的意义, 只标记不删 —— 栈与浏览器历史格一一对应, 浏览器后退 / 系统返回照旧一格一格退。
  var flattenViews = function () { S.stack.forEach(function (e) { if (e.k === 'view') e.flat = true; }); syncJb(); };
  // 一格 view = 离开那一刻视图的全部选择态, 不只 role + room: <member,[room]> 组合 (S.memberRoom) 与组合里的过滤选中 (S.hlSel) / 会话筛选 /
  // 面板 (日程 · 统计 …) / 已翻出来的更早页 (room 记条数, 时间轴记已加载的那段) —— 少记一样, 返回时它就回落成缺省 (组合丢 room 只剩 member 即此)。
  var navSnap = function () {
    var wiz = !D.roomId && D.mode === 'wizard';
    return { k: 'view', role: D.role, room: D.roomId, top: thread.scrollTop, mr: S.memberRoom, hl: S.hlSel, sess: D.session, pane: S.pane,
      n: D.roomId ? (D.msgs || []).length : 0, old: wiz && D.streamOld.length ? { rows: D.streamOld.concat(D.stream || []), more: D.streamMore, sess: D.streamSess } : null };
  };
  // 时间轴回包只带尾页: 返回同一段会话时把离开前翻出来的更早页接回去 (只接比新尾页更早的, 不留缺口不重行), 滚动位置才对得上。
  var reattachOld = function (e) {
    var o = e.old, tail = D.stream || [];
    if (!o || D.mode !== 'wizard' || D.roomId || D.role !== e.role || D.streamSess !== o.sess || !tail.length || D.streamOld.length) return;
    var cut = tail[0].ts;
    D.streamOld = o.rows.filter(function (x) { return x.ts < cut; });
    D.streamMore = o.more;
    D.mode0 = 'wizard'; D.role0 = D.role;   // 之后的轮询按同一段会话累加, 不把接回的页冲掉
    redraw();
  };
  var pushNav = function () {
    if (S.fromSide) {
      flattenViews();
      // 图里点节点等非 chat item 的侧栏入口: 恢复成「窄屏可返回列表」的语义; chat item 点选的隐藏态已在点击处理里设好。
      if (!S.fromItem) { S.tbBackOff = false; syncTbBack(); }
    }
    if (S.fromMain && D.mode) S.stack.push(navSnap());
    else if (narrow() && !(appEl && appEl.classList.contains('reading'))) S.stack.push({ k: 'list' });
    else return;
    if (S.reuseHist) { S.reuseHist = false; history.replaceState({ nav: S.stack.length }, '', location.href); }   // 抽屉那格历史改写成这一格, 不多压
    else history.pushState({ nav: S.stack.length }, '', location.href);
    syncJb();
  };
  // 回列表 (系统返回 / 顶栏 ‹ 共用): 面板 (统计 / 我) 是 detail 的一面, 离开 detail 就一并收掉 —— 状态跟视图走。
  // 不收的话列表上的面板钮仍亮着 (S.pane 还是 'stats'), 第一下点它被 goNav 当成「再点一次 = 关面板」, 要点第二下才开。
  // 只重置不重画 detail (它被 .reading 藏着, 下次进 detail 本来就会重载); URL 的 #stats / #me 由 syncUrl 抹掉。
  var backToList = function () {
    S.tbBackOff = false; syncTbBack();
    if (isPanel(S.pane)) { resetPane(); renderSide(); syncComposer(); }
    setReading(false); syncUrl();
  };
  window.addEventListener('popstate', function () {
    if (S.skipPop) { S.skipPop--; return; }
    var e = S.stack.pop();
    if (!e) return;
    if (e.k === 'sheet') { setGsSheet(false, 'pop'); return; }
    if (e.k === 'img') { closeImgViewer(); return; }
    if (e.k === 'rowsheet') { closeRowSheet('pop'); return; }
    syncJb();
    // 返回回列表: 浏览器退到的那一格 URL 是压栈时的旧 URL, 而选中态没变 —— 把 URL 改回与当前 role / room 一致, 复制 / 刷新才不丢选中。
    if (e.k === 'list') { backToList(); return; }
    S.fromMain = false; S.fromSide = false; S.fromItem = false;
    // 视角与选中态一起恢复: role 先落定 (名片按它取), 再按 room 有无选画哪一页。
    var moved = adoptRole(e.role);
    // 组合 / 过滤 / 会话筛选要在画之前落定: showSwitching / loadWizard 当场就按它们画标题、高亮并回写 URL (mrooms)。
    if (!e.room) {
      S.memberRoom = e.mr || null; S.hlSel = e.hl || ''; syncHLSideBar('');
      if (S.hlSel) WEB.dest = { role: D.role, room: S.hlSel };
      if (e.sess) D.session = e.sess;
    }
    if (!e.room && (moved || D.mode0 !== 'wizard')) { loadCard(); showSwitching(); }
    var back = e.room ? loadRoom(e.room, Math.max(ROOM_PAGE, e.n || 0)) : loadWizard(e.role, true);
    Promise.resolve(back).then(function () {
      if (!e.room) reattachOld(e);
      thread.scrollTop = e.top;
      if (e.pane && e.pane !== 'msgs' && e.pane !== S.pane) setPane(e.pane);
    });
  });
  // 换 role: 宪章 / 日程栏 / 旧名片都属于上一个人, 清掉; 世界视图的未读 / 计划按新 role 重算。
  var adoptRole = function (role) {
    if (!role || role === D.role || (D.wizard && D.cardRole === D.role && role === D.wizard.id)) return false;
    S.charter = null; resetPane();
    D.role = role; D.schedules = []; D.stats = null;
    loadWorld();
    rolebar(); renderUsage();   // 名片 (rolebar) 还是旧人的 → 按名册先画新人的名字占位
    return true;
  };
  var isMemberOf = function (roomId, target) {
    return roomHasRole(roomById(roomId), function (nid, who) { return nid === target || ('uid:' + (who && who.id)) === target; });
  };
  // 选中 room (role 不变); 先 loadRoom (同步改选中态) 再重画图一次, 之前先画再 load, 取回来 renderRoom 又画一遍。
  var goRoom = function (id, limit, jumpId) { id = canonRoom(id); pushNav(); setReading(true); markSeen(id); return loadRoom(id, limit, true, false, jumpId); };
  // 清选中: 看当前 role 在所有 room 的记录。列表高亮 / 图的 on·sel 立即同步, detail 等 wizard 回包再换。
  var clearRoom = function () {
    S.memberRoom = null; S.hlSel = ''; syncHLSideBar('');
    if (!D.roomId) return Promise.resolve(false);
    S.roomGen = (S.roomGen || 0) + 1;   // 在路上的 room 刷新作废
    // 只清壳里的内容, 不动壳本身 (gside.innerHTML='' 会把 #cx-head / #cx-body 一并删掉, 之后 ghead / gbody 引用的就是游离节点)。
    if (gside) { gside.hidden = true; ghead.innerHTML = ''; gbody.innerHTML = ''; gbody._mode = ''; }
    showSwitching();   // 里头 renderSide 已把列表 / 图的选中同步掉
    return loadWizard(D.role);
  };
  // 图里点 room / 边: 没选中 = 选中, 已选中 = 取消 (回到当前 role 的全部记录)。列表里的点击走 goRoom / openMember, 不再切换取消。
  var toggleRoom = function (id) {
    if (D.roomId !== id) return goRoom(id);
    pushNav(); setReading(true);
    return clearRoom();
  };
  // 换视角: 新 role 还是选中 room 的成员 → 选中保留, 用新 role 重画这个 room (「我」换人); 否则清选中, 看它的全部记录。
  var goRole = function (target, keepScroll) {
    if (!target) { S.memberRoom = null; S.hlSel = ''; syncHLSideBar(''); return loadWizard('', keepScroll); }
    pushNav(); setReading(true);   // 先压栈再清组合: 压的那一格要记着离开前的 <member,[room]>
    if (S.memberRoom && S.memberRoom.role !== target) { S.memberRoom = null; S.hlSel = ''; syncHLSideBar(''); }
    var room = D.roomId, keep = !!room && isMemberOf(room, target);
    adoptRole(target);
    if (keep) return loadRoom(room, ROOM_PAGE, true);
    // 重数据同时发 (互不依赖): 时间轴 / 名片 / 名册 (adoptRole 里已发), 然后立刻画骨架。
    showSwitching();
    var q = loadWizard(target, keepScroll);
    if (!cardFresh(target)) loadCard();
    return q;
  };
  var tbBack = $('#tb-back');
  if (tbBack) tbBack.onclick = function () {
    var top = S.stack[S.stack.length - 1];
    if (top && top.k === 'list') history.back(); else backToList();
  };
  // wizard 视图的「更早」: 时间轴服务端只回最近一页 (shared/stream-page.ts), 往前翻按已加载那段最早一行的 ts 取上一页。
  var olderStream = function () {
    var all = D.streamOld.concat(D.stream || []);
    if (!D.streamMore || !all.length || S.streamBusy) return Promise.resolve();
    var role = D.role, prevH = thread.scrollHeight, prevTop = thread.scrollTop;
    S.streamBusy = true;
    return api('api/wizard', { role: role, session: D.session === 'all' ? '' : D.session, sbefore: all[0].ts }).then(function (r) {
      if (!r.ok || D.mode !== 'wizard' || D.role !== role) return;
      D.streamOld = (r.stream || []).concat(D.streamOld);
      D.streamMore = !!r.streamEarlier;
      redraw();
      thread.scrollTop = prevTop + (thread.scrollHeight - prevH);
    }).catch(function () { /* 下次再点 */ }).then(function () { S.streamBusy = false; });
  };
  // 倒序分页: 按已加载那段最早一行 (earlier 游标) 取上一页接在前面; 锚点 = 回包到的那一刻现取的视口首行
  // (不是发请求前 —— 请求在路上时人还在滚), 新的一页垫在上面后把那一行摆回原位, 正在看的内容不动。同一时刻只翻一页; 翻回来时已换了 room / 视角就丢掉。
  var olderPage = function () {
    if (!D.roomId && D.stream) return olderStream();
    if (S.olderBusy) return S.olderP;
    if (!D.earlier) return Promise.resolve();
    var before = D.earlier, room = D.roomId, role = D.role;
    var p = room
      ? api('api/room', roomMainQ(room, ROOM_PAGE, before))
      : api('api/wizard', { role: role, before: before, session: D.session === 'all' ? '' : D.session, limit: 60 });
    S.olderBusy = true;
    return (S.olderP = p.then(function (r) {
      if (!r.ok || D.roomId !== room || (!room && D.role !== role) || D.earlier !== before) return;
      // 按视口里第一条消息的**底边**对位, 不按总高差: 新一页的末行与原首行同一作者时原首行的头 (在行的上沿) 会并掉,
      // 总高差就多算了那一截, 对上沿也会让正文往上窜一个头的高度。
      // 锚在 .rv-msg 上而不是 inner 的直接子节点 (scrollState 那种): 消息可能包在按首行 id 命名的块里, 前面垫了一页后块名就变了。
      var boxTop = thread.getBoundingClientRect().top, rows = inner.querySelectorAll('.rv-msg[data-id]'), anchor = null;
      for (var i = 0; i < rows.length && !anchor; i++) { var rc = rows[i].getBoundingClientRect(); if (rc.bottom > boxTop + 1) anchor = { id: rows[i].getAttribute('data-id'), bottom: rc.bottom - boxTop }; }
      var prevH = thread.scrollHeight, prevTop = thread.scrollTop;
      D.msgs = (r.msgs || []).concat(D.msgs);
      D.earlier = r.earlier || '';
      redraw();
      dropBottom();
      var row = anchor && rowEl(anchor.id);
      // 有锚行就在「现在的」scrollTop 上补差 (不是 prevTop: 浏览器自带的滚动锚定若已挪过一把, 再从旧值算就补回去了)。
      if (row) thread.scrollTop += row.getBoundingClientRect().bottom - thread.getBoundingClientRect().top - anchor.bottom;
      else thread.scrollTop = prevTop + (thread.scrollHeight - prevH);
    }).catch(function () { /* 下次再翻 */ }).then(function () { S.olderBusy = false; }));
  };
  // 往上滚到离顶 OLDER_PX 以内就自动翻上一页 (「‹ 更早」按钮照留, 键盘 / 读屏也能点); 只认人滚 (程序贴底 / 复原不会滚到顶附近)。
  var OLDER_PX = 240;
  thread.addEventListener('scroll', function () {
    if (thread.scrollTop > OLDER_PX || S.olderBusy || S.streamBusy || !$('#rv-older')) return;
    olderPage();
  }, { passive: true });

  // 工具调用正文: 过程框里的 .tool-body 是空壳 (data-lazy-turn / data-lazy-use), 展开那一刻才取。
  var loadTool = function (d) {
    var body = d.querySelector('.tool-body');
    if (!body || !body.hasAttribute('data-lazy-turn') || body._busy || body.firstChild) return;
    body._busy = true;
    api('api/tool', { turn: body.getAttribute('data-lazy-turn'), use: body.getAttribute('data-lazy-use') }).then(function (r) {
      body.innerHTML = r.ok ? toolBodyFromResp(r) : esc(r.error || '取不到');
      fillMd(body);
    }).catch(function () { body.setAttribute('data-err', '1'); }).then(function () { body._busy = false; });
  };
  inner.addEventListener('toggle', function (e) {
    var d = e.target;
    if (d.open && d.classList && d.classList.contains('tool-call')) loadTool(d);
  }, true);

  // 过程框的收起: 框头与框内空白是开关; 落在某一行工具上的点击归那一行自己。
  // 人手点过的框按 data-key 记下 —— 4s 轮询整段重画后按它回填, 不会被收回去。
  var FOLD = {};
  var childBy = function (el, cls) {
    for (var i = 0; i < el.children.length; i++) if (el.children[i].classList.contains(cls)) return el.children[i];
    return null;
  };
  var applyFold = function (root) {
    root.querySelectorAll('.steps[data-key]').forEach(function (s) {
      var v = FOLD[s.getAttribute('data-key')];
      if (v !== undefined) s.classList.toggle('folded', v);
    });
  };
  inner.addEventListener('click', function (e) {
    var s = e.target.closest && e.target.closest('.steps');
    if (s && (e.target.closest('.steps-head') || e.target === s || e.target === childBy(s, 'bubbles'))) {
      FOLD[s.getAttribute('data-key')] = s.classList.toggle('folded');
      return;
    }
    // reminder 标签: 摘要 ⇄ 原文。刚划选了一段原文的那次松手不算点击。
    var r = e.target.closest && e.target.closest('.rem');
    if (r && !String(window.getSelection() || '')) r.classList.toggle('raw');
    // 交代卡产物药丸 (commit sha): 点一下复制, 标签闪成「已复制」。
    // 能看 diff 的 chip: 复制在 chip 尾的小按钮上 (.dv-cp), 闪的仍是整枚 chip。
    var cpb = e.target.closest && e.target.closest('.rv-art[data-copy], .rv-art .dv-cp[data-copy]');
    var cp = cpb && cpb.closest('.rv-art');
    if (cp && !cp.classList.contains('copied')) {
      copyText(cpb.getAttribute('data-copy'));
      cp.classList.add('copied');
      setTimeout(function () { cp.classList.remove('copied'); }, 1200);
    }
  });

  // ── 用量条: 一组轮次的总账 (紧跟成员名片; 只有成员视角的右栏有它) ──
  // 按单价从省到贵排: 缓存读 → 新输入 → 输出 → 缓存写; 图例/色带直接用 cr/in/out/cw 缩写。
  // 色表: cr 浅灰 / in 绿 / out·cw 里按该成员实际花费 (bill 各模型 token × 单价) 更花钱的那个用红色,
  // 另一个用蓝色 (红/蓝/绿/灰互相好分辨)。
  var SEGS = [
    ['cacheRead', 'cr', 'var(--line)', 'cr'], ['input', 'in', 'var(--accent)', 'in'],
    ['output', 'out', '#2f6fed', 'out'], ['cacheWrite', 'cw', '#2f6fed', 'cw'],
  ];
  var HOT_COLOR = '#cf222e';
  var segSpend = function (u, kind) {
    var pk = kind === 'output' ? 'out' : 'cacheWrite';
    return (u.bill || []).reduce(function (a, b) {
      return b.price ? a + (b[kind] || 0) * (b.price[pk] || 0) / 1e6 : a;
    }, 0);
  };
  var hotSegOf = function (u) {
    return segSpend(u, 'cacheWrite') > segSpend(u, 'output') ? 'cacheWrite' : 'output';
  };
  var TIP = { turns: '对话轮数', tools: '工具调用次数', api: 'API 请求次数' };
  var ICON = { cost: '💰', turns: '💬', tools: '🛠️', api: '⇄' };
  var LABEL = { cost: '费用', turns: '轮次', tools: '工具', api: '请求' };
  var fmtUsd = function (n) { return n < .01 ? '<$0.01' : '$' + (n < 10 ? n.toFixed(2) : n < 1000 ? n.toFixed(1) : Math.round(n)); };
  var BILL = [['input', 'in', 'in'], ['output', 'out', 'out'], ['cacheWrite', 'cw', 'cacheWrite'], ['cacheRead', 'cr', 'cacheRead']];
  var usd4 = function (n) { return '$' + (n >= 100 ? n.toFixed(2) : n.toFixed(4)); };
  var billLines = function (b) {
    var head = b.label + (b.model && b.model !== b.label ? ' (' + b.model + ')' : '') + ' · ' + b.calls + ' 次请求';
    if (!b.price) return [head, '  价格表里认不出, 未计入'];
    return [head, '  单价 $/百万: ' + BILL.map(function (k) { return k[1] + ' ' + b.price[k[2]]; }).join(' · ')]
      .concat(BILL.filter(function (k) { return b[k[0]] > 0; }).map(function (k) {
        return '  ' + k[1] + ' ' + b[k[0]].toLocaleString('en-US') + ' × $' + b.price[k[2]] + ' / 1M = ' + usd4(b[k[0]] * b.price[k[2]] / 1e6);
      }))
      .concat(['  小计 ' + usd4(b.cost)]);
  };
  var costKv = function (u) {
    // 有请求就把费用格画出来: 认不出的模型 cost 为 0, 显示「—」并在 tooltip 里说明未计价 (不整格隐藏)。
    if (!u.cost && !u.unpriced) return '';
    var txt = (!u.cost && u.unpriced) ? '—' : (u.unpriced ? '≥' : '') + fmtUsd(u.cost);
    var bill = u.bill || [];
    var priced = bill.filter(function (b) { return b.price; });
    var tip = [(u.cost || !u.unpriced ? '估算费用 ' + usd4(u.cost) + ' — 按模型单价 (LiteLLM 价格表快照, USD / 百万 token) 逐项累加' : '估算费用未计价 — 模型不在 LiteLLM 价格表快照里'), '']
      .concat(bill.reduce(function (a, b) { return a.concat(billLines(b), ['']); }, []))
      .concat(priced.length > 1 ? ['合计 ' + priced.map(function (b) { return usd4(b.cost); }).join(' + ') + ' = ' + usd4(u.cost)] : [])
      .concat(u.unpriced ? ['另有 ' + u.unpriced + ' 次 API 请求的模型不在价格表里, 未计入'] : [])
      .join('\n').replace(/\n+$/, '');
    return '<span class="kv kv-cost" title="' + esc(tip) + '" data-tip="' + esc(ICON.cost + ' ' + txt) + '"><span class="u-kv-l"><i class="u-ic">' + ICON.cost + '</i><span class="u-kv-t">' + LABEL.cost + '</span></span><b>' + esc(txt) + '</b></span>';
  };
  var usageHTML = function (t) {
    var u = t.usage || {};
    var hotSeg = hotSegOf(u);
    var segs = SEGS.filter(function (s) { return u[s[0]] > 0; }).map(function (s) {
      return [s[0], s[1], s[0] === hotSeg ? HOT_COLOR : s[2], s[3]];
    });
    var total = segs.reduce(function (a, s) { return a + u[s[0]]; }, 0);
    var kv = function (k, n, text) {
      return n ? '<span class="kv kv-' + k + '" title="' + esc(TIP[k] || k) + '" data-tip="' + esc(ICON[k] + ' ' + text) +
        '"><span class="u-kv-l"><i class="u-ic">' + ICON[k] + '</i><span class="u-kv-t">' + LABEL[k] + '</span></span><b>' + esc(text) + '</b></span>' : '';
    };
    var pct = function (n) {
      var p = n / total * 100;
      return p < .1 ? '<0.1%' : (p < 1 || p > 99 ? p.toFixed(1) : Math.round(p)) + '%';
    };
    var io = total > 0
      ? '<span class="bar" title="' + esc(['累计 token I/O · 共 ' + fmtTok(total),
          '送入合计 (in + cr + cw) ' + fmtTok((u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0))].concat(segs.map(function (s) {
          return s[1] + ' ' + fmtTok(u[s[0]]) + ' · ' + pct(u[s[0]]);
        })).join('\n')) + '">' + segs.map(function (s) {
          return '<span class="seg" style="flex-grow:' + u[s[0]] + ';background:' + s[2] + '" title="' + s[1] + ' ' + fmtTok(u[s[0]]) + ' · ' + pct(u[s[0]]) + '"></span>';
        }).join('') + '</span>'
      : '';
    // 紧跟成员名片 (不写 role 名, 名字已在名片 / 标题上): 累计指标 (含估算费用) + 图例 (cr/in/out/cw),
    // 底部的 token 分布色带占满右栏宽, 作为整块用量区的 bottom separator。整体更紧凑, 溢出走截断。
    return '<div class="u-card">' +
      '<div class="u-head"><div class="u-top"><span class="u-lb">累计用量</span></div>' +
      (total > 0 ? '<div class="u-io-top"><span class="u-io-h">Token 分布</span><span class="u-io-t" title="累计 token I/O">共 ' + fmtTok(total) + '</span></div>' : '') + '</div>' +
      '<div class="u-kvs">' + costKv(u) + kv('turns', t.turns, t.turns) + kv('tools', u.tools, u.tools) + kv('api', u.calls, u.calls) + '</div>' +
      (total > 0 ? '<span class="leg" data-tip="' + esc(segs.map(function (s) { return s[3] + ' ' + fmtTok(u[s[0]]); }).join(' · ')) + '">' +
        segs.map(function (s) {
          return '<span class="lg" title="' + s[1] + ' ' + fmtTok(u[s[0]]) + ' · ' + pct(u[s[0]]) + '"><i style="background:' + s[2] + '"></i><span class="lg-t">' + s[3] + '</span><b>' + fmtTok(u[s[0]]) + '</b></span>';
        }).join('') + '</span>' : '') +
      io +
      '</div>';
  };
  // 没变就不碰 DOM: 轮询每 4s 来一次, 重建会把悬停中的 tooltip 蹭掉。
  var putUsage = function (el, t) {
    var html = t ? usageHTML(t) : '';
    if (!el || el._html === html) return;
    el._html = html; el.innerHTML = html; el.hidden = !html;
  };
  // 账属于 role, 但只画在成员右栏底部 (成员视角的右栏才有它; 房间栏 / 正文 / 其他视图不展示)。
  var renderUsage = function () {
    var w = D.cardRole === D.role ? D.wizard : null;   // 名片还是上一个人的 (刚换视角): 用量区先空着, 不画旧人
    putUsage($('#cx-usage'), ctxMode() === 'member' && w && w.kind === 'wizard' ? D.stats : null);
  };
  // 进行中那一轮的耗时: 服务端只给开始时刻, 这里每秒按它走表 (与服务端 fmtDuration 同一写法)。
  var fmtDur = function (ms) {
    if (ms < 1000) return ms + 'ms';
    var s = Math.round(ms / 100) / 10;
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    return m + 'm' + Math.round(s - m * 60) + 's';
  };
  // 走表: 每秒刷一次 .tg-dur.live 的 text; 新画出来的节点也立刻刷一次 (不空等下一秒)。
  var paintDurs = function (root) {
    var off = D.at ? D.at - (D.recvAt || Date.now()) : 0;
    (root || document).querySelectorAll('.tg-dur.live[data-since]').forEach(function (el) {
      el.textContent = fmtDur(Math.floor(Math.max(0, Date.now() + off - Number(el.getAttribute('data-since'))) / 1000) * 1000);
    });
  };
  setInterval(function () { paintDurs(document); }, 1000);
  // ── 宪章 ───────────────────────────────────────────────────────────
  // 按当前选中态重画 detail: 选中 room → 它的账本, 否则 role 的全部记录。
  var redraw = function () { if (D.roomId) renderRoom(); else renderWizard(); };
  var toggleCharter = function () {
    if (S.charter) { S.charter = null; redraw(); return; }
    api('api/charter', { role: D.role }).then(function (r) {
      if (!r.ok) S.charter = '<div class="rv-none">' + esc(r.error || '取不到宪章') + '</div>';
      else if (r.none) S.charter = '<div class="rv-none">这个成员没有留下宪章记录。</div>';
      else S.charter = '<h4>宪章 · ' + esc(r.tokens) + ' tokens · ' + esc(fmtDay(r.at)) + '</h4>' +
        (r.sections || []).map(function (s) { return '<h5>' + esc(s.title || '') + ' · ' + esc(s.tokens) + ' tokens</h5><pre>' + esc(s.body || '') + '</pre>'; }).join('');
      redraw();
    });
  };
  // ── 宪章 (wizard 的全部聊天记录): 每一段会话一条安静的 bar —— 时间轴最顶那条属于最早的会话,
  // 每个 /new (会话轮换) 分界线下方再挂一条属于新会话的; 默认收起, 点开懒加载全文并缓存, 4s 轮询重画不丢展开态 ──
  var charterStateOf = function (sid) {
    var key = (D.role || '') + '|' + (sid || '');
    var m = S.charterMap || (S.charterMap = {});
    if (!m[key] || m[key].role !== (D.role || '')) m[key] = { open: false, html: null, busy: false, role: D.role || '', sid: sid || '' };
    return m[key];
  };
  // 时间轴最顶那条宪章属于哪一段会话: 选中某段就是它; 「全部」时是时间最早的会话 (老会话区)。
  var topCharterSid = function () {
    if (D.session && D.session !== 'all') {
      var cur = (D.sessions || []).filter(function (s) { return s.key === D.session; })[0];
      return cur ? (cur.sessionId || '') : '';
    }
    var first = (D.sessions || [])[0];
    return first ? (first.sessionId || '') : '';
  };
  // 这段会话的宪章摘要: 新服务端按会话给 D.charters (sessionId → brief); 老服务端没有就只给顶那一份 D.charterBrief。
  var charterBriefOf = function (sid) {
    if (sid && D.charters && D.charters[sid]) return D.charters[sid];
    if (!sid) return D.charterBrief || null;
    if (!D.charters && sid === topCharterSid()) return D.charterBrief || null;
    return null;
  };
  var charterBodyHTML = function (r) {
    return !r.ok ? '<div class="rv-none">' + esc(r.error || '取不到宪章') + '</div>'
      : r.none ? '<div class="rv-none">这个成员没有留下宪章记录。</div>'
      : (r.sections || []).map(function (s) { return '<h5>' + esc(s.title || '') + ' · ' + esc(s.tokens) + ' tokens</h5><pre>' + esc(s.body || '') + '</pre>'; }).join('');
  };
  var charterBoxHTML = function (sid, extraCls, briefOverride) {
    var cb = briefOverride || charterBriefOf(sid);
    if (!cb) return '';
    var st = charterStateOf(sid), open = !!st.open;
    return '<section class="rv-charter-box' + (extraCls ? ' ' + extraCls : '') + (open ? ' open' : '') + '" data-charter-box="1" data-charter-sid="' + esc(sid) + '">' +
      '<button type="button" class="rv-charter-bar" data-charter-toggle="1" data-charter-sid="' + esc(sid) + '" aria-expanded="' + (open ? 'true' : 'false') + '" title="' + esc((open ? '收起' : '展开') + '宪章全文: 这次会话出生时压进首条消息的身份与规矩') + '">' +
        '<span class="rv-ch-ic" aria-hidden="true">📜</span><span class="rv-ch-t">宪章</span>' +
        '<span class="rv-ch-m">≈' + esc(fmtTok(cb.tokens)) + ' tokens · ' + esc(fmtDay(cb.at)) + '</span>' +
        '<i class="rv-och" aria-hidden="true"></i></button>' +
      (open ? '<div class="rv-charter-bd">' + (st.html !== null ? st.html : '<div class="rv-none">加载中…</div>') + '</div>' : '') +
      '</section>';
  };
  var shownCharterSids = {};   // 一次重画里画过宪章栏的会话 (同一段不重复堆叠)
  var charterTopHTML = function () {
    if (D.cardRole !== D.role || D.roomId) return '';
    var sid = topCharterSid();
    var html = charterBoxHTML(sid);
    if (html && sid) shownCharterSids[sid] = 1;
    return html;
  };
  // 分界线 (/new / 轮换) 下方挂那一段新会话的宪章。属于别段的已画过就不再画。
  var charterAfterMarkHTML = function (sid, cut) {
    if (!sid || cut === 'clear' || shownCharterSids[sid] || !charterBriefOf(sid)) return '';
    shownCharterSids[sid] = 1;
    return charterBoxHTML(sid, 'in-stream');
  };
  // room 视图里账本那条「🌱 新会话已就绪」下方的 /new 分界线 + 新会话宪章条 (服务端已把 cut mark 配给该行)。
  // 只画当前视角成员自己的那一条 (target 不相干的不挂到本页, 免得串到别的成员/别的会话)。
  var sessionCutHTML = function (cut) {
    if (!cut) return '';
    var mine = cut.target === D.role || (!!D.uid && !!cut.uid && cut.uid === D.uid);
    if (!mine) return '';
    var out = '<div class="rv-mark" data-id="m:' + esc(cut.id || '') + '">' + (cut.html || markHTML('m:' + (cut.id || ''), cut.cut, cut.at)) + '</div>';
    if (cut.cut === 'clear' || !cut.sessionId || shownCharterSids[cut.sessionId]) return out;
    var cb = cut.charter || charterBriefOf(cut.sessionId);
    if (!cb) return out;
    shownCharterSids[cut.sessionId] = 1;
    return out + charterBoxHTML(cut.sessionId, 'in-stream', cb);
  };
  var fillCharterTop = function (st) {
    var bd = inner.querySelector('.rv-charter-box[data-charter-sid="' + cssEsc(st.sid || '') + '"] .rv-charter-bd');
    if (bd) bd.innerHTML = st.html;
    else if (st.open) redraw();
  };
  var loadCharterTop = function (role, sid) {
    var st = charterStateOf(sid);
    if (st.html !== null || st.busy) return;
    st.busy = true;
    var q = { role: role };
    if (sid) q.session = sid;
    api('api/charter', q).then(function (r) {
      st.busy = false;
      if (charterStateOf(sid) !== st) return;
      st.html = charterBodyHTML(r);
      fillCharterTop(st);
    }).catch(function () {
      st.busy = false;
      if (charterStateOf(sid) !== st) return;
      st.html = '<div class="rv-none">取不到宪章 (网络错误)</div>';
      fillCharterTop(st);
    });
  };
  var toggleCharterTop = function (sid, forceOpen) {
    if (sid === undefined) sid = topCharterSid();
    var st = charterStateOf(sid);
    st.open = forceOpen === true ? true : !st.open;
    redraw();
    if (!st.open) return;
    loadCharterTop(D.role, sid);
    var box = inner.querySelector('.rv-charter-box[data-charter-sid="' + cssEsc(sid || '') + '"]');
    if (box) requestAnimationFrame(function () { box.scrollIntoView({ block: 'start' }); });
  };
  // 左上名片的 📜: wizard 视图里定位 / 展开时间轴顶部的宪章块; room 视图照旧在底部展开。
  var openCharter = function () {
    if (D.roomId) { toggleCharter(); return; }
    var sid = topCharterSid();
    if (!charterBriefOf(sid) && D.charters) {
      var sids = Object.keys(D.charters);
      if (sids.length) sid = sids.sort(function (a, b) { return (D.charters[b].at || 0) - (D.charters[a].at || 0); })[0];
    }
    if (!charterBriefOf(sid)) {
      if (!D.charterBrief) return;
      toggleCharterTop('', true);
      return;
    }
    toggleCharterTop(sid, true);
  };


  // ── 世界 ───────────────────────────────────────────────────────────
  var worldReq = null;
  var worldRetry = 0;
  var scheduleWorldRetry = function () {
    if (worldRetry) return;
    worldRetry = setTimeout(function () { worldRetry = 0; loadWorld(); }, 2000);
  };
  // 同一个人的两种写法 (URL 里的 `z` / 服务端规范 id `human:admin`): 世界按已经取过的那种写法接着拉 ——
  // 服务端按 role 原串缓存整包, 换个写法 = 重建一次 + 全量重传 (内容一模一样)。名片 / 时间轴回包认出规范 id 时登记。
  var WORLD_AS = {};
  var noteRoleAlias = function (asked, canon) {
    if (canon && asked !== canon && S.worldRole === asked && WORLD_AS[canon] === undefined) WORLD_AS[canon] = asked;
  };
  // 一份世界回包 (网络的, 或开页读回的快照) 灌进 W, 并记下 etag / 各块标签供下一拍对账。
  var applyWorld = function (r, wrole) {
    W.at = r.at; W.rooms = r.rooms || []; applyRoomTitleOverrides(); applyRoomLastOverrides(); W.webMerged = r.webMerged || {}; W.nodes = (r.nodes || []).map(function (n) { return n.name && ID_LIKE.test(n.name) ? Object.assign({}, n, { name: safeName(n.name) }) : n; });
    W.channels = r.channels || []; W.uidTargets = r.uidTargets || {}; W.chatNames = r.chatNames || {}; W.names = r.names || {}; W.degraded = !!r.degraded;
    if (!r.degraded) W.good = true;
    S.worldTag = !r.degraded && r.etag ? { role: wrole, etag: r.etag } : null;
    S.worldSec = !r.degraded && r.tags ? { role: wrole, parts: Object.keys(r.tags).reduce(function (o, k) { if (r[k] !== undefined) o[k] = { tag: r.tags[k], val: r[k] }; return o; }, {}) } : null;
    // 日程栏要的 plans / 定时任务: 名册快照里就是全量 (带 gate 与出错), 每 6s 一次, 开着就看得到最新。
    W.schedules = r.schedules || [];
  };
  // 世界快照 (CACHES.world): 非降级的全量回包 (合过 same 之后) 存进 IDB, 下次开页先画它。世界 6s 一拍且常变 (lastTs / 未读):
  // 第一份立刻写, 之后最多 30s 写一次, 页面藏起来 / 关掉时补写最后一份。
  var WORLD_SAVE_MS = 30000;
  var worldSnap = { r: null, role: '', dirty: false, at: 0, t: 0 };
  var saveWorldNow = function () {
    clearTimeout(worldSnap.t); worldSnap.t = 0;
    var who = confirmedWho();
    if (!worldSnap.dirty || who === null || !cacheOn('world')) return;
    worldSnap.dirty = false; worldSnap.at = Date.now();
    IDB.set(cacheKey('world', who, worldSnap.role), worldSnap.r);
  };
  var noteWorldSnap = function (r, role) {
    worldSnap.r = r; worldSnap.role = role; worldSnap.dirty = true;
    if (!worldSnap.t) worldSnap.t = setTimeout(saveWorldNow, Math.max(0, WORLD_SAVE_MS - (Date.now() - worldSnap.at)));
  };
  // 藏起来 / 关页时把还在合并窗口里的那份立刻写掉 (树 / 详情同理)。
  var flushCaches = function () {
    saveWorldNow();
    if (tgSaveT) { clearTimeout(tgSaveT); tgSaveT = 0; var b = TG.bucket, snap = TG.cache.buckets[b]; if (snap && tgWhoOf(b) === confirmedWho() && cacheOn('tree')) IDB.set(cacheKey('tree', tgWhoOf(b)), snap); }
  };
  document.addEventListener('visibilitychange', function () { if (document.hidden) flushCaches(); });
  window.addEventListener('pagehide', flushCaches);
  // 缓存态: 列表画的是上次的快照。点开 room 照常 (数据另取), 但不拿快照写东西 (markSeen 延后、「已完成」先拦下); 新鲜的世界一到就退出。
  var setCachedLook = function (on) { if (convsEl) { convsEl.classList.toggle('is-cached', on); if (on) convsEl.setAttribute('title', '显示的是上次的缓存, 正在刷新…'); else convsEl.removeAttribute('title'); } };
  var leaveCached = function () {
    if (!W.cached) return;
    W.cached = false; setCachedLook(false);
    var later = Object.keys(S.seenLater || {}); S.seenLater = {};
    later.forEach(markSeen);
  };
  // 换人 / 登出: 缓存态画着的是旧人的快照, 整份收掉 (等网络那份); 内存里的树 / 详情也一并清。
  var dropCachedView = function () {
    TG.cache.buckets = {}; TG.detail = { v: 1, map: {} };
    if (!W.cached) return;
    W.cached = false; setCachedLook(false); S.seenLater = {};
    W.rooms = []; W.nodes = []; W.good = false; S.worldTag = null; S.worldSec = null;
    convsEl._html = ''; renderSide();
  };
  // 旧版的树 / 详情缓存在 localStorage (~500KB, 每次开页同步解析): 读一次搬进内存 (下次存盘落到 IDB), 旧键删掉。
  // 树按票据分桶, 只认当前票据那一桶, 记到 (上次的) 登录人名下。
  var migrateLegacyTree = function () {
    var take = function (k) { try { var v = localStorage.getItem(k); if (v === null) return null; localStorage.removeItem(k); return JSON.parse(v); } catch (e) { return null; } };
    var c = take(TG_CACHE_KEY), d = take(TG_DETAIL_KEY);
    if (d && d.v === 1 && d.map && typeof d.map === 'object') { TG.detail.map = Object.assign({}, d.map, TG.detail.map); tgSaveDetail(); }
    var old = c && c.v === 1 && c.buckets ? c.buckets['all|' + String(strHash(String(TOKEN)) % 100000)] : null;
    var b = tgBucketOf(tgSince());
    if (old && tgValidTree(old.tree) && !TG.cache.buckets[b]) TG.cache.buckets[b] = old;
  };
  // 开页先读快照 (世界 + 树 + 详情), 读到就立刻画列表 (缓存态); 网络那份已经先到了就不拿旧的盖。
  var cacheBoot = function (wrole) {
    migrateLegacyTree();
    var who = lastWho;
    if (who === null || !idbKinds().some(cacheOn)) return Promise.resolve(false);   // 全关 = 原来的网络首屏, 连库都不开
    var b = tgBucketOf(tgSince());
    return Promise.all([
      cacheOn('world') ? IDB.get(cacheKey('world', who, wrole)) : null,
      cacheOn('tree') ? IDB.get(cacheKey('tree', who)) : null,
      cacheOn('detail') ? IDB.get(cacheKey('detail', who)) : null,
    ]).then(function (xs) {
      var wr = xs[0], tree = xs[1], det = xs[2];
      if (who !== lastWho) return false;   // 读的时候已经确认换了人
      if (det && det.v === 1 && det.map) TG.detail.map = Object.assign({}, det.map, TG.detail.map);
      if (tree && tgValidTree(tree.tree) && !TG.cache.buckets[b]) {
        TG.cache.buckets[b] = tree;
        if (TG.bucket === b && !TG.data) TG.bucket = '';   // 已经按空桶画过: 让下一次 loadSideTree 重新摆上快照
      }
      if (W.good || !wr || !wr.ok || wr.degraded) return false;
      applyWorld(wr, wrole);
      W.cached = true; setCachedLook(true);
      renderSide();
      return true;
    }, function () { return false; });
  };
  var loadWorld = function () {
    var wrole = D.role || ROLE || '';
    if (WORLD_AS[wrole] !== undefined) wrole = WORLD_AS[wrole];
    // 在路上的那发是替旧视角取的 (未读数按 role 算): 换了人就重发, 旧的回包丢掉。
    if (worldReq && S.worldRole === wrole) return worldReq;
    S.worldRole = wrole;
    var wgen = S.worldGen = (S.worldGen || 0) + 1;
    // since = 手里这份世界的 etag (同一视角才带): 内容没变服务端只回 {unchanged:true}, 不再每 6s 传 / 解析 ~1.4MB。老服务端不认 since, 照常回全量。
    var wsince = S.worldTag && S.worldTag.role === wrole ? S.worldTag.etag : '';
    // have = 手里各大块 (rooms / nodes / plans …) 的标签: 内容变了但某块没变时, 服务端点名 same:[…] 不再重传那块, 这里用手里的补回去。
    var wsec = S.worldSec && S.worldSec.role === wrole ? S.worldSec.parts : {};
    var whave = Object.keys(wsec).map(function (k) { return k + ':' + wsec[k].tag; }).join(',');
    worldReq = api('api/world', { role: wrole, since: wsince, have: whave }).then(function (r) {
      if (wgen !== S.worldGen) return r;
      worldReq = null;
      if (r.ok && r.same && r.same.length) r = Object.assign({}, r, r.same.reduce(function (o, k) { if (wsec[k]) o[k] = wsec[k].val; return o; }, {}));
      if (r.ok && r.unchanged && wsince) {
        // 世界没变: 手里的 W 就是最新 (缓存态的快照也就此算新鲜), 只做每拍本来就要做的两件事 (重画侧栏的相对时间 / 名片 30s 一刷)。
        leaveCached();
        renderSide();
        if (D.roomId && D.role && Date.now() - (S.cardAt || 0) > 30000) loadCard();
        return r;
      }
      if (!r.ok) { convsEl._skel = ''; convsEl.innerHTML = '<div class="rv-none">' + esc(r.error || '世界视图加载失败') + '</div>'; return; }
      // 名册缺席 (svr 刚重启, 还没收到 daemon 推来的快照): 这份回包里的名字全是 id。已有一份好的就原样留着, 不拿 id 覆盖;
      // 没有好的 (首屏) 就用占位名先画, 2s 后重取, 名册一到立刻补上 —— 不让 id 当名字露出来。
      if (r.degraded && W.good) { W.degraded = true; scheduleWorldRetry(); return r; }
      applyWorld(r, wrole);
      if (r.degraded) scheduleWorldRetry(); else noteWorldSnap(r, wrole);
      leaveCached();
      renderSide();
      // 选中 room 时名片不随 /api/wizard 轮询: 跟着 world 这一拍刷新, 但名片本身不常变 (card=1 服务端要算名录 / 用量 / 宪章), 30s 一次足够; 换 role 时由 loadRoom 即时补取。
      if (D.roomId && D.role && Date.now() - (S.cardAt || 0) > 30000) loadCard();
      if (S.pane === 'plan') { renderPlan(); return r; }
      if (ctxMode() === 'member') renderGraphSide();
      return r;
    }).catch(function () { if (wgen === S.worldGen) worldReq = null; });
    return worldReq;
  };

  // ── 事件 / 轮询 ────────────────────────────────────────────────────
  inner.addEventListener('click', function (e) {
    var t = e.target;
    if (!t.closest) return;
    // 行尾 chevron 只管展开原文; 提示行 (<summary>) 上的名字 / 整行点了换到那个 wizard, 不顺带展开。
    if (t.closest('.ho-chev')) return;
    // 展开的过程块 (先于组合视图的高亮块判定: 展开着的块点空白只管收起): 点清单左右 / 行间的空白 (不在某一步的行 / 正文 / 按钮上) = 收起。
    var oblk = t.closest('.rv-tproc.open');
    if (oblk && !t.closest('.rv-tproc-bar, .px-row, .px-body, .px-bodywrap, button, a, summary, details') && (t === oblk || t.closest('.rv-inproc')) && !(window.getSelection && String(window.getSelection()))) {
      var ok2 = oblk.getAttribute('data-ip');
      if (ok2 && IP.open[ok2]) { ipToggle(ok2); return; }
    }
    // 成员 + room 组合: 点在高亮块的空白处 (块自身或块里的透明排版容器, 如气泡旁) 进入/取消过滤;
    // 点到内容 (气泡、文字、按钮、过程块内容…) 不触发背景逻辑 —— 判定见 hlBlankHit。
    var hlm = t.closest('.room-hl');
    if (hlm && hlBlankHit(e, hlm)) {
      var hrid = hlm.getAttribute('data-hl-merged') || hlm.getAttribute('data-hl-room');
      if (hrid) { toggleMemberHL(hrid, hlm); return; }
    }
    var ct = t.closest('[data-charter-toggle]');
    if (ct) { var csid = ct.getAttribute('data-charter-sid'); toggleCharterTop(csid === null ? undefined : csid); return; }
    // 独立的进程块 (wizard 全部记录): 点摘要条展开 / 收起这一轮 (或相邻几轮) 的完整步骤清单。
    var tpb = t.closest('.rv-tproc-bar');
    if (tpb) {
      var blk = tpb.closest('.rv-tproc'), k = blk && blk.getAttribute('data-ip');
      if (k) { if (IP.open[k]) ipToggle(k); else ipToggle(k, blkOpt(blk)); }
      return;
    }
    var pv = t.closest('.rv-pov');
    if (pv) {
      povGo(pv.getAttribute('data-pov'), pv.getAttribute('data-pov-room'), pv.closest('.rv-msg'));
      return;
    }
    var g = t.closest('[data-node]');
    if (g) { var id = g.getAttribute('data-node'); if (id) { if (t.closest('summary')) e.preventDefault(); goRole(id); return; } }
    var j = t.closest('[data-jump-room]');
    if (j) { goRoom(j.getAttribute('data-jump-room')); return; }
    var qm = t.closest('.rq-more');
    if (qm) { var qr = qm.closest('.rv-quote').querySelector('.rq-rest'); if (qr) { qr.hidden = !qr.hidden; qm.setAttribute('aria-expanded', qr.hidden ? 'false' : 'true'); qm.classList.toggle('on', !qr.hidden); } return; }
    var qi = t.closest('.rq-it, .dt-jump');
    if (qi) {
      if (qi.getAttribute('data-qgone') || !qi.getAttribute('data-qid')) return;
      var qid = qi.getAttribute('data-qid'), qroom = qi.getAttribute('data-qroom') || D.roomId, qturn = !!qi.getAttribute('data-qturn');
      // 被引用的那一行已在当前 chat detail (同 room 视图或 member 视图的已加载行): 直接在当前视图定位 + 高亮;
      // 不在当前列表里才走跳转 (jumpRow: 先打开那个 room, 必要时往前翻页再落点)。
      // data-qturn (转发去向 / 私聊 ↗): 落点后顺手打开那一行对应的 turn (认得出才开)。
      if (rowEl(qid)) { landRow(qid); if (qturn) openRowTurn(qid); } else jumpRow({ id: qid, room: qroom, openTurn: qturn });
      return;
    }
    // 系统 / 定时提醒 (corps 写的行) 默认折成两行, 点气泡展开 / 收起: 同一段提醒文案反复出现, 不该和人的汇报抢版面。
    var sb = t.closest('.rv-msg.by-sys .rv-bub');
    if (sb && !t.closest('a, button, [data-qid], .rv-quote')) { sb.closest('.rv-msg').classList.toggle('open'); return; }
    var rb = t.closest('[data-raw-toggle]');
    if (rb) { var ra = rb.closest('.rv-msg'); if (ra) { ra.classList.toggle('raw'); rb.classList.toggle('on'); } return; }
  });
  // room 账本没有订阅口子 (daemon 的 store 只管落盘), 页面自己定时取。
  // 用户正在滚 (最近 1.2s 内有 scroll) 就让这一轮刷新过去: 下一轮 4s 后再来, 不在手指 / 滚轮底下换 DOM。
  var scrollAt = 0;
  thread.addEventListener('scroll', function () { scrollAt = Date.now(); }, { passive: true });
  // 「scroll to bottom」: 离底超过 80px 才显示。只读 scroll 位置、不改它, 所以不碰分页补历史 / 贴底跟随的逻辑;
  // 内容变高 (新消息、展开过程框) 不触发 scroll 事件, 靠 ResizeObserver 补一次。rAF 合并, 一帧只算一次。
  var toBottom = $('#to-bottom'), tbRaf = 0;
  var syncToBottom = function () {
    tbRaf = 0;
    if (toBottom) toBottom.hidden = thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 80;
  };
  var askSyncToBottom = function () { if (!tbRaf) tbRaf = requestAnimationFrame(syncToBottom); };
  if (toBottom) {
    thread.addEventListener('scroll', askSyncToBottom, { passive: true });
    window.addEventListener('resize', askSyncToBottom);
    if (window.ResizeObserver) { var tbRo = new ResizeObserver(askSyncToBottom); tbRo.observe(inner); tbRo.observe(thread); }
    toBottom.addEventListener('click', function () { thread.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' }); });
  }
  var tick = function () {
    if (document.hidden || Date.now() - scrollAt < 1200) return;
    if (S.pane === 'graph') return;   // 图跟着 6s 一拍的世界快照走 (renderSide), 不取 room / wizard
    if (S.pane === 'me') { if (Date.now() - ME.at > ME_REFRESH_MS) loadMe(); return; }
    if (S.pane === 'stats') { if ((ST.win === '6h' || ST.win === '24h') && Date.now() - ST.at > ST_REFRESH_MS) loadStats(); return; }
    // 轮询只取最新一页 (ROOM_PAGE 条, 固定大小, 别随已加载条数涨成每拍重传一份长历史): 被挤掉的旧头由 keepPrevHead 接回来。
    // 刚到手 (<TICK_MS/2, 如点开的那发慢回来) 的 room 这一拍不再取: 定时器按固定节拍走, 不看上一份是什么时候到的。
    if (D.mode === 'room') { if (!(S.roomAt && S.roomAt.id === D.roomId && Date.now() - S.roomAt.at < TICK_MS / 2)) loadRoom(D.roomId, ROOM_PAGE, false, true); }
    else if (D.mode === 'wizard' && !S.wizBusy) loadWizard(D.role, true, true);
  };
  setInterval(tick, TICK_MS);
  setInterval(function () { if (!document.hidden) loadWorld(); }, WORLD_MS);

  // ══ 搜索 (⌘K / Ctrl+K) ═══════════════════════════════════════════════
  // 搜索 (⌘K): 左栏顶行「Chats」标题右侧的一行提示 (点击 / 快捷键开居中面板); 一次搜三样 —— room 名 (→ 打开)、成员 (→ 它的视角)、
  // 消息正文 (→ 打开那个 room 并定位到那一句)。空查询列最近的 room, 面板本身就是键盘快速切换器。
  var MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  var KBD = MAC ? '⌘K' : 'Ctrl K';
  var SEARCH_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7.1" cy="7.1" r="4.5"/><path d="m10.5 10.5 3.2 3.2"/></svg>';
  var sbox = document.createElement('button');
  sbox.className = 'sbox'; sbox.type = 'button'; sbox.id = 'sbox'; sbox.title = '搜索 room、成员、消息 (' + KBD + ')';
  sbox.innerHTML = '<span class="ic">' + SEARCH_SVG + '</span>';   // 按钮只露图标; 快捷键在点开后的输入框里展示
  sbox.onclick = function () { openSearch(); };
  var sideHeadEl = $('#side-head');
  if (sideHeadEl) { sideHeadEl.insertAdjacentHTML('beforeend', newChatBtn()); sideHeadEl.appendChild(sbox); }

  var Q = { open: false, q: '', done: null, enter: false, items: [], sel: 0, gen: 0, timer: 0 };
  var sk = document.body.appendChild(document.createElement('div'));
  sk.className = 'sk'; sk.hidden = true;
  sk.innerHTML = '<div class="sk-panel" role="dialog" aria-label="搜索">' +
      '<div class="sk-in"><span class="ic">' + SEARCH_SVG + '</span>' +
        '<input id="sk-q" type="search" autocomplete="off" spellcheck="false" placeholder="搜索 room、成员、消息… (' + KBD + ')" aria-controls="sk-list">' +
        '<kbd>esc</kbd></div>' +
      '<div class="sk-list" id="sk-list" role="listbox"></div>' +
      '<div class="sk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>↵</kbd> 打开</span><span><kbd>esc</kbd> 关闭</span></div>' +
    '</div>';
  var skQ = sk.querySelector('#sk-q'), skList = sk.querySelector('#sk-list');

  var reEsc = function (x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  // 先切再转义: 命中段包 <mark>, 其余照常 esc。
  var hl = function (text, q) {
    var ts = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!ts.length) return esc(text);
    var re = new RegExp('(' + ts.map(reEsc).join('|') + ')', 'ig');
    return String(text).split(re).map(function (p, i) { return i % 2 ? '<mark>' + esc(p) + '</mark>' : esc(p); }).join('');
  };
  var skTs = function (ts) { return ts ? '<time class="ts" title="' + esc(fmtDay(ts)) + '">' + esc(fmtAgo(ts)) + '</time>' : ''; };
  var groupTag = function (group) { return '<span class="tag">' + (group ? '群聊' : '会话') + '</span>'; };
  // 一项 = { kind, html, go }: 画什么、回车做什么。
  var roomHitItem = function (r, q) {
    return {
      kind: 'conv',
      html: '<span class="av">' + esc(roomIconOf(r.id, r.group, r.kind)) + '</span><span class="b"><span class="l1">' +
        '<span class="nm chat">' + hl(r.name, q) + '</span>' + groupTag(r.group) + skTs(r.lastAt) + '</span>' +
        (r.preview ? '<span class="pv">' + esc(r.preview) + '</span>' : '') + '</span>',
      go: function () { goRoom(r.id); },
    };
  };
  var memberItem = function (m, q) {
    var human = m.who.kind === 'human';
    return {
      kind: 'role',
      html: hitAvHTML(m.who, human) + '<span class="b"><span class="l1">' +
        '<span class="nm ' + (human ? 'human' : 'wizard') + '">' + hl(m.name, q) + '</span><span class="k">切到视角</span></span>' +
        '<span class="pv">在 ' + m.rooms + ' 个 room' + (m.lastAt ? ' · 最近 ' + esc(fmtAgo(m.lastAt)) : '') + '</span></span>',
      go: function () { goRole(nodeIdOf(m.who)); },
    };
  };
  // 三层: 谁 → 对谁 · 何时 / 命中的那一截 / 在哪个 room。
  var msgItem = function (h, q) {
    var human = h.author.kind === 'human';
    var to = (h.toNames || []).length ? ' → <span class="nm">' + esc(h.toNames.join('、')) + '</span>' : '';
    return {
      kind: 'msg',
      html: hitAvHTML(h.author, human) + '<span class="b"><span class="l1">' +
        '<span class="said"><span class="nm ' + (human ? 'human' : 'wizard') + '">' + esc(h.authorName) + '</span>' + to + '</span>' + skTs(h.at) + '</span>' +
        '<span class="sn">' + hl(h.snippet, q) + '</span>' +
        '<span class="l3"><span class="where' + (h.group ? '' : ' priv') + '"><i>' + esc(roomIconOf(h.room, h.group, h.roomKind)) + '</i>' +
          (h.group ? '群聊' : '会话') + ' · ' + esc(h.roomName) + '</span>' +
          (h.hits > 1 ? '<span class="cnt">' + h.hits + ' 处命中</span>' : '') + '</span></span>',
      go: function () { jumpRow(h); },
    };
  };
  // 定位一行: 打开它的 room; 不在已取的那一截里就往前翻页 (最多 20 页), 滚到中间闪一下。
  var rowEl = function (id) { return inner.querySelector('.rv-msg[data-id="' + cssEsc(id) + '"]'); };
  var landRow = function (id) {
    var row = rowEl(id);
    if (!row) return false;
    // 先定位再直接到位 (一次 scrollTop), 再挂黄色 highlight 区域。
    scrollToRow(row);
    row.classList.remove('hit'); void row.offsetWidth; row.classList.add('hit');
    // 定时刷新会整段重画 room —— 记住落点, 重画后补回 (闪完为止)。
    S.hit = { id: id, until: Date.now() + 2000 };
    return true;
  };
  /** 这一行认得出它的 turn (行上有「过程」入口) 就在消息里摊开过程; 已经开着同一条就不动 (再点会收起)。 */
  // 过程与消息解耦后: 开这一行之前最近的那块同轮过程 (只有当前 member 的话才有块)。
  var openRowTurn = function (id) {
    var row = rowEl(id), turn = row && row.getAttribute('data-turn');
    if (!turn) return;
    var blks = inner.querySelectorAll('.rv-tproc[data-turn="' + cssEsc(turn) + '"]'), blk = null;
    for (var i = 0; i < blks.length; i++) if (blks[i].compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) blk = blks[i];
    var k = blk && blk.getAttribute('data-ip');
    if (k && !IP.open[k]) ipToggle(k, blkOpt(blk));
  };
  var jumpRow = function (h) {
    var land = function (left) {
      if (landRow(h.id)) { if (h.openTurn) openRowTurn(h.id); return Promise.resolve(true); }
      if (left > 0 && D.roomId === h.room && D.earlier) return olderPage().then(function () { return land(left - 1); });
      return Promise.resolve(false);
    };
    h.room = canonRoom(h.room);
    // 当前 chat detail 里已经有这一行 (room 视图 / 成员的全部记录视图): 直接定位 + 高亮, 不切换视角, 不压返回栈。
    if (rowEl(h.id)) {
      landRow(h.id); if (h.openTurn) openRowTurn(h.id);
      return Promise.resolve(true);
    }
    // 当前正看着这个 room: 记录就在这个视角里 (只是还没翻到更早那一页), 往前翻着找, 不换视角。
    if (D.mode === 'room' && D.roomId === h.room) {
      S.jumpSeated = '';
      return land(20);
    }
    S.jumpSeated = '';
    return goRoom(h.room, undefined, h.id).then(function () {
      if (S.jumpSeated === h.id) { S.jumpSeated = ''; if (rowEl(h.id) && h.openTurn) openRowTurn(h.id); return; }
      return land(20);
    });
  };

  var paintSearch = function (sections) {
    Q.items = sections.reduce(function (a, x) { return a.concat(x.items); }, []);
    Q.sel = Math.min(Q.sel, Math.max(0, Q.items.length - 1));
    var n = 0;
    skList.innerHTML = sections.filter(function (x) { return x.items.length || x.empty; }).map(function (x) {
      return '<h3>' + esc(x.title) + (x.count ? '<span>' + x.count + '</span>' : '') + '</h3>' +
        (x.items.length
          ? x.items.map(function (it) {
              var i = n++;
              return '<button class="sk-it ' + it.kind + (i === Q.sel ? ' on' : '') + '" role="option" data-i="' + i + '" aria-selected="' + (i === Q.sel) + '">' + it.html + '</button>';
            }).join('')
          : '<div class="sk-empty">' + esc(x.empty) + '</div>');
    }).join('');
  };
  var moveSel = function (d) {
    if (!Q.items.length) return;
    Q.sel = (Q.sel + d + Q.items.length) % Q.items.length;
    skList.querySelectorAll('.sk-it').forEach(function (b) {
      var on = Number(b.getAttribute('data-i')) === Q.sel;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', on);
      if (on) b.scrollIntoView({ block: 'nearest' });
    });
  };
  var pick = function (i) {
    var it = Q.items[i];
    if (!it) return;
    closeSearch();
    it.go();
  };
  var recent = function () {
    Q.done = '';
    var rooms = (W.rooms || []).slice().sort(function (a, b) { return roomAt(b) - roomAt(a); }).slice(0, 8);
    paintSearch([{ title: '最近的 room', empty: '还没有 room', items: rooms.map(function (r) {
      return roomHitItem({ id: r.id, kind: r.kind, name: roomTitle(r), group: isPeopleRoom(r), lastAt: r.last ? r.last.at : 0,
        preview: r.last ? (r.last.authorName ? r.last.authorName + ': ' : '') + r.last.preview : '' }, '');
    }) }]);
  };
  var runSearch = function () {
    var q = skQ.value.trim(), gen = ++Q.gen;
    Q.q = q; Q.sel = 0; Q.done = null;
    if (!q) return recent();
    api('api/search', { q: q }).then(function (d) {
      if (!d.ok || gen !== Q.gen) return;
      var sections = [
        { title: 'Room', items: d.rooms.map(function (r) { return roomHitItem(r, q); }) },
        { title: '成员', items: d.members.map(function (m) { return memberItem(m, q); }) },
        { title: '消息', count: d.msgTotal > d.msgs.length ? d.msgs.length + ' / ' + d.msgTotal : d.msgs.length,
          items: d.msgs.map(function (h) { return msgItem(h, q); }) },
      ];
      if (!d.rooms.length && !d.members.length && !d.msgs.length) sections = [{ title: '结果', items: [], empty: '没有找到「' + q + '」' }];
      paintSearch(sections);
      Q.done = q;
      // 结果还没回来时按下的回车, 落在回来的第一项上。
      if (Q.enter) { Q.enter = false; pick(Q.sel); }
    }).catch(function () { });
  };
  var openSearch = function () {
    if (Q.open) { skQ.select(); return; }
    Q.open = true; sk.hidden = false;
    skQ.value = Q.q; skQ.focus(); skQ.select();
    runSearch();
  };
  var closeSearch = function () {
    if (!Q.open) return;
    Q.open = false; sk.hidden = true; Q.enter = false;
    clearTimeout(Q.timer);
  };
  skQ.addEventListener('input', function () { clearTimeout(Q.timer); Q.timer = setTimeout(runSearch, 140); });
  skQ.addEventListener('keydown', function (e) {
    if (e.isComposing) return;   // 输入法选词时的回车 / 方向键归输入法
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); moveSel(1); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); moveSel(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      var v = skQ.value.trim();
      if (Q.done === v) return pick(Q.sel);
      Q.enter = true;
      if (Q.q !== v) { clearTimeout(Q.timer); runSearch(); }
    }
  });
  skList.addEventListener('click', function (e) {
    var b = e.target.closest('.sk-it');
    if (b) pick(Number(b.getAttribute('data-i')));
  });
  skList.addEventListener('mousemove', function (e) {
    var b = e.target.closest('.sk-it');
    if (b && Number(b.getAttribute('data-i')) !== Q.sel) moveSel(Number(b.getAttribute('data-i')) - Q.sel);
  });
  sk.addEventListener('mousedown', function (e) { if (e.target === sk) closeSearch(); });
  document.addEventListener('keydown', function (e) {
    if ((MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (Q.open) closeSearch(); else openSearch();
    } else if (Q.open && e.key === 'Escape') { e.preventDefault(); closeSearch(); }
  });

  // ── web 接入点: 登录 / 输入框 / 对话 (契约 docs/design/web-transport.md §5·§6) ─────────────
  // 只读部署 (svr; /api/web/me 404 或不通) 什么入口都不画; daemon 上: 无会话 → 顶栏「输入凭据」, 有会话 → 人头像 (点开浮层: 人名 · 退出),
  // 当前 room 可写时底部出现输入框。输入框是 .main 里一块常驻 DOM (不在 #thread-in 里), 4s 轮询重绘 room 碰不到它,
  // 草稿 / 焦点 / 光标原样留着; syncComposer 只切 hidden、改提示, 从不重建 textarea。
  // 前端的 me.rooms 只是 UX 快照, 服务端每次写入都会重校验。
  var WEB = { state: 'unknown', me: null, sel: {}, atts: {}, re: null, pending: null, sending: false, opening: false, meAt: 0, outbox: [], burst: null, dest: { role: '', room: '' }, destOpen: false, toOpen: '' };
  // 输入框草稿持久化 (localStorage, 按登录人分桶, 按 wcKey 存): 刷新 / 重开页面后草稿还在; 换 room / 换成员仍各归各的。
  var DRAFT_KEY = 'corps.role.webDraft.v1';
  var draftStore = readJsonStore(DRAFT_KEY);
  var draftsOf = function () {
    var w = webWho(), k = w ? 'human:' + w.id : 'anon';
    var m = draftStore[k];
    if (!m || typeof m !== 'object' || Array.isArray(m)) m = draftStore[k] = {};
    return m;
  };
  var saveDraftStore = function () { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draftStore)); } catch (e) { /* 无痕 / 满 */ } };
  var draftGet = function (key) { return key ? (draftsOf()[key] || '') : ''; };
  var draftSet = function (key, text) {
    if (!key) return;
    var m = draftsOf();
    if (text) m[key] = text; else delete m[key];
    var ks = Object.keys(m);
    if (ks.length > 200) ks.slice(0, ks.length - 200).forEach(function (k) { delete m[k]; });
    saveDraftStore();
  };
  var webEl = null;       // 输入区外壳 #web-composer
  var webSlots = [];      // 会话入口 DOM (左栏顶行右端 .in-side + 窄屏 detail 顶栏 .in-head)
  // 与 daemon/me-room.ts meUser 同一写法 (无损可逆编码): 用来认「本人的 web: room」, web:<enc(human)>|<wizardUid>。
  var webEnc = function (id) {
    if (/^[\p{L}\p{N}_-]{1,32}$/u.test(id)) return id;
    try {
      var bin = ''; new TextEncoder().encode(id).forEach(function (b) { bin += String.fromCharCode(b); });
      return '~' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    } catch (e) { return id; }
  };
  var webOwnRoom = function (room) {
    return !!WEB.me && room.indexOf('web:') === 0 && room.slice(4).split('|')[0] === webEnc(WEB.me.who.id);
  };
  var webCan = function (room) {
    return !!WEB.me && !!room && ((WEB.me.rooms || []).indexOf(room) >= 0 || webOwnRoom(room));
  };
  // ── 成员视图的发话落点 ──
  // 「某成员的全部聊天记录」(无选中 room) 底部也有输入框。落点 = 一个 room: 缺省是登录人与该成员的 web 1:1 (名片「对话」开的那个, 首次发送时服务端幂等建好),
  // 也可切到「登录人有写权且该成员在座」的其它 room。选择只记在这次成员视图里 (换成员复位); 写权判定仍是 webCan + 服务端逐条重校验, 前端不另造写路径。
  var memberView = function () {
    return D.mode === 'wizard' && !D.roomId && !!D.role && !!D.uid && !!D.wizard && D.cardRole === D.role && D.wizard.kind === 'wizard';
  };
  var webDefaultRoom = function (uid) { return WEB.me && uid ? 'web:' + webEnc(WEB.me.who.id) + '|' + uid : ''; };
  // 分组视图 (<member, room1, room2>: memberHLRooms 非空) 的落点 = 组里我能写的 room, 按组内顺序, hl = 该 room 的高亮色下标 (与标题 / 消息块同色);
  // 不是分组视图或组里一个能写的都没有 → null (回到下面的通用落点)。
  // 组里的 room 是读侧并过的主 room (canonRoom): 缺省 web 1:1 并进了它 (如 me-room / 绑定单聊) 时, 它本身我写不了, 落点就是那条 web 1:1 ——
  // 否则这组被判成没有可写的, 落回通用落点, 输入区对着的正是高亮着的那块却不染色。
  var groupDests = function () {
    var rooms = memberHLRooms();
    if (!rooms) return null;
    var def = webDefaultRoom(D.uid), defMain = def ? canonRoom(def) : '';
    var ds = rooms.map(function (r, i) {
      var id = webCan(r.roomId) ? r.roomId : r.roomId === defMain ? def : '';
      return { id: id, name: r.roomName, def: id === def, hl: i };
    }).filter(function (d) { return !!d.id; });
    return ds.length ? ds : null;
  };
  // 分组视图的缺省落点: 时间轴上最后一条 (非系统) 消息所在的 room; 时间轴里一条都没有就取账本最近有话的那个。
  var latestDest = function (ds) {
    var ids = {}; ds.forEach(function (d) { ids[canonRoom(d.id)] = d; });
    var kids = (inner && inner.children) || [];
    for (var i = kids.length - 1; i >= 0; i--) {
      var el = kids[i], raw = el.getAttribute ? el.getAttribute('data-hl-room') : '';
      if (raw && !el.getAttribute('data-hl-sys') && ids[canonRoom(raw)]) return ids[canonRoom(raw)];
    }
    var at = function (d) { var r = roomById(d.id); return r && r.last ? r.last.at : 0; };
    return ds.reduce(function (a, d) { return at(d) > at(a) ? d : a; }, ds[0]);
  };
  var webDests = function () {
    var gd = groupDests();
    if (gd) return gd;
    var uid = D.uid, def = webDefaultRoom(uid);
    var rest = (W.rooms || []).filter(function (r) {
      return r.id !== def && webCan(r.id) && (r.members || []).some(function (m) { return m.who && m.who.kind === 'wizard' && m.who.id === uid; });
    }).sort(function (a, b) { return (b.last ? b.last.at : 0) - (a.last ? a.last.at : 0); })
      .map(function (r) { return { id: r.id, name: roomNameOf(r), def: false }; });
    return [{ id: def, name: '你和它的对话', def: true }].concat(rest);
  };
  // 当前 chat item (侧栏被点的那一行; 没点过 / 已不属当前 role 就回落高亮的那一行) 携带的 room。
  var selItemRoom = function () {
    var its = S.selItems || {}, pick = S.selKey ? its[S.selKey] : null;
    if (!pick || !isRoleId(pick.role)) pick = (S.selOrder || []).map(function (k) { return its[k]; }).filter(function (it) { return it && isRoleId(it.role); })[0] || null;
    return (pick && pick.room) || '';
  };
  var webDest = function () {
    var ds = webDests(), sel = WEB.dest.role === D.role ? WEB.dest.room : '';
    var pick = ds.filter(function (d) { return d.id === sel; })[0];
    if (!pick && ds[0].hl !== undefined) return latestDest(ds);
    if (!pick) { var rm = selItemRoom(); pick = rm ? ds.filter(function (d) { return d.id === rm; })[0] : null; }
    return pick || ds[0];   // ds[0] = 1:1 单聊, 只在没有可用的 chat item room 时兜底
  };
  // 输入框此刻对着哪个 room (空 = 这一页没有输入框) 与草稿的键 (成员视图的草稿跟着成员走, 切落点不丢字)。
  var wcRoom = function () {
    if (D.mode === 'room') return D.roomId || '';
    return WEB.me && memberView() ? webDest().id : '';
  };
  var wcKey = function () { return D.mode !== 'room' && memberView() ? 'm:' + D.uid : wcRoom(); };
  var webUuid = function () {
    var c = window.crypto;
    if (c && c.randomUUID) { try { return c.randomUUID(); } catch (e) { /* 非安全上下文没有 */ } }
    var b = new Uint8Array(16);
    if (c && c.getRandomValues) c.getRandomValues(b); else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  };
  // 一次请求 → {status, body}; 网络错 status=0。写请求带 CSRF 头与 same-origin cookie。
  var webCall = function (method, path, body) {
    var opt = { method: method, cache: 'no-store', credentials: 'same-origin', headers: {} };
    if (method !== 'GET') { opt.headers[WZ.csrfHeader] = '1'; opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body || {}); }
    return fetch(path, opt).then(function (r) {
      return r.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { /* 非 JSON (反代错误页) */ }
        return { status: r.status, body: j || { ok: false, reason: 'HTTP ' + r.status } };
      });
    }, function () { return { status: 0, body: { ok: false, reason: '网络不通, 稍后重试' } }; });
  };
  var webReason = function (r) { return (r.body && (r.body.reason || r.body.error)) || ('HTTP ' + r.status); };
  var webToastEl = null, webToastT = 0;
  var webToast = function (text, act) {
    if (!webToastEl) { webToastEl = document.createElement('div'); webToastEl.className = 'web-toast'; webToastEl.setAttribute('role', 'status'); document.body.appendChild(webToastEl); }
    webToastEl.textContent = text;
    if (act) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'web-toast-act'; b.textContent = act.label;
      b.onclick = function () { webToastEl.classList.remove('on'); act.go(); };
      webToastEl.appendChild(b);
    }
    webToastEl.classList.add('on');
    clearTimeout(webToastT); webToastT = setTimeout(function () { webToastEl.classList.remove('on'); }, act ? 9000 : 4500);
  };

  // 会话入口 (登录 / 人头像+profile 浮层): 住左栏顶行右端 (.in-side); 窄屏读 detail 时左栏收起, 同一份由 CSS 退回 detail 顶栏 (.in-head)。
  var renderWebSess = function () {
    var me = WEB.me, html = '';
    if (WEB.state === 'anon') html = '<button type="button" class="web-login" data-web="login">输入凭据</button>';
    else if (me) {
      // 登录态 = 一枚人头像 (与消息行同一个 avatarHTML: 首字 + hueOf 底色) + 点开的 profile 浮层 (人名 · 退出); 不再平铺「以 X 身份 · 退出」两段字。
      var nm = me.who.name || me.who.id, sub = me.who.id + (me.who.transport ? ' · ' + me.who.transport : '');
      html = '<button type="button" class="web-avatar" data-web="profile" aria-haspopup="true" aria-expanded="false" aria-label="账号: ' + esc(nm) + '" title="' + esc(nm + ' · ' + sub) + '">' + avatarHTML({ kind: 'human' }, nm, '', '') + '</button>' +
        '<div class="web-pop" role="dialog" aria-label="账号" hidden><div class="wp-who">' + avatarHTML({ kind: 'human' }, nm, '', 'sm') +
        '<span class="wp-name"><b>' + esc(nm) + '</b><span class="wp-sub">' + esc(sub) + '</span></span></div>' +
        '<button type="button" class="web-mkdone" data-web="done-old">标记 2 天前的为已完成</button>' +
        '<button type="button" class="web-mkdone" data-web="cache">本地缓存</button>' +
        '<button type="button" class="web-logout" data-web="logout">退出</button></div>';
    }
    webSlots.forEach(function (el) {
      if (el._html !== html) { el._html = html; el.innerHTML = html; el.hidden = !html; }
    });
    var authed = WEB.state === 'authed';
    document.querySelectorAll('.c-new').forEach(function (b) { b.hidden = !authed; });
  };
  // profile 浮层开合: 只动 DOM 属性 (开合态不进 html 缓存, 4s 轮询重绘同样的 html 时不会把它关掉); open 时只开点中的那一份入口。
  var closeProfile = function (refocus) {
    webSlots.forEach(function (el) {
      var b = el.querySelector('.web-avatar'), pop = el.querySelector('.web-pop');
      if (!b || !pop || pop.hidden) return;
      pop.hidden = true; el.classList.remove('open'); b.setAttribute('aria-expanded', 'false');
      if (refocus) b.focus();
    });
  };
  var toggleProfile = function (slot) {
    var pop = slot.querySelector('.web-pop'), b = slot.querySelector('.web-avatar');
    if (!pop || !b) return;
    var open = pop.hidden;
    closeProfile(false);
    if (open) { pop.hidden = false; slot.classList.add('open'); b.setAttribute('aria-expanded', 'true'); }
  };
  // ── 本地缓存面板 (profile 浮层「本地缓存」): 按 CACHES 登记表列各类缓存的条数 / 估算大小 / 开关 / 清理, 再按键列本站 localStorage。
  // 只动这台浏览器里的副本: 清掉不影响服务端, 下次用到时重新取; 登录 cookie 不在这里 (HttpOnly, 页面碰不到)。
  var fmtBytes = function (n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB'; };
  // 估算: JSON 长度 ×2 ≈ UTF-16 字节 (与 IDB.size 同一把尺)
  var jsonBytes = function (v) { try { return JSON.stringify(v).length * 2; } catch (e) { return 0; } };
  // 内存里的预取: 悬停预取的 room (过期的先摘掉) + 空闲预取的领主列表
  CACHES.prefetch.mem = {
    stat: function () {
      var now = Date.now();
      var live = Object.keys(roomPre).filter(function (k) { return now - roomPre[k].at <= ROOM_PRE_MS; });
      var bytes = live.reduce(function (n, k) { return n + (roomPre[k].r ? jsonBytes(roomPre[k].r) : 0); }, 0) + (STEW.r ? jsonBytes(STEW.r.body) : 0);
      return { n: live.length + (STEW.r ? 1 : 0), bytes: bytes };
    },
    clear: function () { roomPre = {}; STEW.r = null; },
  };
  var cacheStat = function (kind) {
    var c = CACHES[kind];
    if (c.mem) return Promise.resolve(c.mem.stat());
    return Promise.all([IDB.keys(c.prefix), IDB.size(c.prefix)]).then(function (a) { return { n: a[0].length, bytes: a[1] }; });
  };
  var cacheClear = function (kind) { var c = CACHES[kind]; return c.mem ? Promise.resolve(c.mem.clear()) : IDB.delPrefix(c.prefix); };
  // 关 = 记 '0' 并立刻清掉这一类已存的; 开 = 删掉开关键 (缺省就是开)
  var setCacheOn = function (kind, on) {
    if (on) { try { localStorage.removeItem(CACHES[kind].flag); } catch (e) { /* 无痕 */ } return Promise.resolve(); }
    lsSet(CACHES[kind].flag, '0');
    return cacheClear(kind);
  };
  // localStorage 键的用途 (设置页标注; 认不出的标「未知」)。键名常量散在各自模块里, 用到时才取 (此时都已赋值)。
  var lsMeaning = function (k) {
    var flag = Object.keys(CACHES).filter(function (c) { return CACHES[c].flag === k; })[0];
    if (flag) return '缓存开关: ' + CACHES[flag].name;
    var known = {};
    known[WHO_KEY] = '上次确认的登录人 (本地缓存按人分开存)';
    known[SEEN_KEY] = '已读位置 (每个 room 读到哪, 未读角标靠它)';
    known[SEEN_LEGACY_KEY] = '旧版已读位置 (迁移用)';
    known[GWIN_KEY] = '关系图: 时间范围';
    known[GREL_KEY] = '关系图: 只看相关';
    known[LF_KEY] = '旧版列表筛选 (开页抹掉)';
    known[DONE_KEY] = '旧版「已完成」标记 (迁移用)';
    known[DONE_MIGRATED_KEY] = '「已完成」迁移记号';
    known[PREFS_KEY] = '列表的已完成 / 置顶 (服务端另存一份)';
    known[TG_KEY] = '对话树的折叠状态';
    known[TG_CACHE_KEY] = '旧版对话树缓存 (已改存 IndexedDB, 开页即删)';
    known[TG_DETAIL_KEY] = '旧版过程摘要缓存 (已改存 IndexedDB, 开页即删)';
    known[sbwKey()] = '左栏宽度';
    known['wz.gsw'] = '右栏宽度';
    known[CX_KEY] = '右栏收起 / 展开';
    known[DAGF_KEY] = '事项筛选 (全部 / 未结)';
    known[ST_KEY] = '统计视图: 时间窗';
    known[ST_PAR_KEY] = '统计视图: 并行图桶宽';
    known[ST_DEPS_KEY] = '统计视图: 依赖选项';
    known[DRAFT_KEY] = '输入框草稿';
    known[ME_ECHO_KEY] = '发给 .me 的消息回显 (每 room 最近 50 条)';
    known['corps.hint.rowact'] = '「长按列表项」提示已看过';
    known[DV_FMT_KEY] = '提交 diff: 逐行 / 并排';
    DV_OPTS.forEach(function (o) { known[o[1]] = '提交 diff: ' + o[2]; });
    return known[k] || '';
  };
  var lsEntries = function () {
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i), v = localStorage.getItem(k) || '';
        out.push({ k: k, what: lsMeaning(k), bytes: (k.length + v.length) * 2 });
      }
    } catch (e) { /* 无痕 / 被禁: 列空 */ }
    return out.sort(function (a, b) { return b.bytes - a.bytes || (a.k < b.k ? -1 : 1); });
  };
  var cachePanel = null;
  // Esc 挂在 document 上: 重画面板会换掉刚点过的按钮, 焦点掉回 body 后弹框自己收不到按键
  var cachePanelKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); closeCachePanel(); } };
  var closeCachePanel = function () { if (cachePanel) { cachePanel.remove(); cachePanel = null; document.removeEventListener('keydown', cachePanelKey); } };
  var openCachePanel = function () {
    closeCachePanel();
    var m = document.createElement('div');
    m.className = 'web-modal';
    m.innerHTML = '<div class="wm-card wm-cache" role="dialog" aria-modal="true" aria-labelledby="wm-cc">' +
      '<h3 id="wm-cc">本地缓存</h3>' +
      '<p class="wm-hint">存在这台浏览器里的副本, 只为开页快、少拉数据。清掉不影响服务端, 用到时会重新取; 不会退出登录。</p>' +
      '<div class="lc-body"></div>' +
      '<div class="wm-btns"><button type="button" class="lc-all">全部清理</button><button type="button" class="wm-cancel">关闭</button></div></div>';
    document.body.appendChild(m);
    cachePanel = m;
    var body = m.querySelector('.lc-body'), btns = m.querySelector('.wm-btns');
    var row = function (attrs, main, size, acts) {
      return '<div class="lc-row"' + attrs + '><div class="lc-main">' + main + '</div><span class="lc-size">' + size + '</span>' + acts + '</div>';
    };
    var draw = function () {
      var kinds = Object.keys(CACHES);
      return Promise.all(kinds.map(cacheStat)).then(function (st) {
        if (cachePanel !== m) return;
        var ls = lsEntries(), lsTotal = ls.reduce(function (n, x) { return n + x.bytes; }, 0);
        var cacheRows = kinds.map(function (k, i) {
          var c = CACHES[k], on = cacheOn(k);
          return row(' data-cache="' + esc(k) + '"',
            '<label class="lc-name"><input type="checkbox" class="lc-on"' + (on ? ' checked' : '') + ' aria-label="启用' + esc(c.name) + '"><b>' + esc(c.name) + '</b></label>' +
            '<span class="lc-what">' + esc(c.hint || '') + (on ? '' : ' · 已关 (不读不写)') + '</span>',
            '<span class="lc-n">' + st[i].n + ' 条</span> · ' + fmtBytes(st[i].bytes),
            '<button type="button" class="lc-clr"' + (st[i].n ? '' : ' disabled') + '>清理</button>');
        }).join('');
        var lsRows = ls.map(function (x) {
          return row(' data-ls="' + esc(x.k) + '"',
            '<code class="lc-key">' + esc(x.k) + '</code><span class="lc-what' + (x.what ? '' : ' unk') + '">' + esc(x.what || '未知') + '</span>',
            fmtBytes(x.bytes), '<button type="button" class="lc-clr">清理</button>');
        }).join('') || '<div class="wm-note">没有</div>';
        // 重画前记住焦点在哪一行的哪个控件, 画完放回去 (键盘操作不丢位置)
        var fo = document.activeElement, fr = fo && body.contains(fo) ? fo.closest('.lc-row') : null;
        var fsel = fr ? '.lc-row[' + (fr.hasAttribute('data-cache') ? 'data-cache' : 'data-ls') + '="' + cssEsc(fr.getAttribute(fr.hasAttribute('data-cache') ? 'data-cache' : 'data-ls')) + '"] .' + fo.className.split(' ')[0] : '';
        body.innerHTML = '<div class="lc-sec">缓存</div>' + cacheRows +
          '<div class="lc-sec">本地偏好 (localStorage) <span class="lc-tot">' + ls.length + ' 项 · ' + fmtBytes(lsTotal) + '</span></div>' + lsRows;
        var back = fsel && body.querySelector(fsel);
        if (back && !back.disabled) back.focus();
      });
    };
    var allBtns = btns.innerHTML;
    var bindBtns = function () {
      btns.querySelector('.wm-cancel').onclick = closeCachePanel;
      // 全部清理要二次确认: 底栏就地换成确认句, 不再叠一层弹框
      btns.querySelector('.lc-all').onclick = function () {
        btns.innerHTML = '<span class="lc-ask">清掉全部缓存和本地偏好? (宽度、折叠、草稿等都会回到默认; 缓存开关保留)</span>' +
          '<button type="button" class="wm-cancel">取消</button><button type="button" class="wm-ok lc-go">全部清理</button>';
        btns.querySelector('.wm-cancel').onclick = function () { btns.innerHTML = allBtns; bindBtns(); };
        btns.querySelector('.lc-go').onclick = function () {
          clearAllLocal().then(function () { btns.innerHTML = allBtns; bindBtns(); return draw(); }).then(function () { webToast('本地缓存与偏好已清理'); });
        };
        btns.querySelector('.wm-cancel').focus();   // 默认焦点在「取消」: 误按 Enter 不会清
      };
    };
    bindBtns();
    body.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.lc-clr');
      if (!b) return;
      var r = b.closest('.lc-row'), kind = r.getAttribute('data-cache'), key = r.getAttribute('data-ls');
      b.disabled = true;
      (kind ? cacheClear(kind) : Promise.resolve().then(function () { localStorage.removeItem(key); })).then(draw, draw);
    });
    body.addEventListener('change', function (e) {
      var t = e.target;
      if (!t.classList || !t.classList.contains('lc-on')) return;
      setCacheOn(t.closest('.lc-row').getAttribute('data-cache'), t.checked).then(draw, draw);
    });
    m.addEventListener('mousedown', function (e) { if (e.target === m) closeCachePanel(); });
    document.addEventListener('keydown', cachePanelKey);
    draw();
    btns.querySelector('.wm-cancel').focus();
  };
  // 全部清理: IndexedDB 整库清空 + 内存预取 + 本站 localStorage (缓存开关留着: 那是人的选择, 不是缓存)。登录 cookie 是 HttpOnly, 不受影响。
  var clearAllLocal = function () {
    var flags = Object.keys(CACHES).reduce(function (o, k) { var v = lsGet(CACHES[k].flag); if (v !== null) o[CACHES[k].flag] = v; return o; }, {});
    Object.keys(CACHES).forEach(function (k) { if (CACHES[k].mem) CACHES[k].mem.clear(); });
    try { localStorage.clear(); } catch (e) { /* 无痕 */ }
    Object.keys(flags).forEach(function (k) { lsSet(k, flags[k]); });
    return IDB.clear();
  };
  var composerNote = function (mv) {
    // 当前 room 在页面上时底部那一行: 只读部署 / 没会话。null = 不画提示 (输入框, 或已登录但这里没有可说话的对象 —— 那就什么都不写, 不再写「不开放」)。
    // 窄屏只留一行 (.wc-n-s, 常驻吃 ~100px 的是它); 完整说明 (.wc-n-l) 宽屏才画 —— 两份都在 DOM 里, 靠 CSS 的窄屏判据切, 旋转 / 缩放不用重画 (M-07)。
    if (WEB.state === 'readonly') return '<span class="wc-n-l">这里是只读视图。要在 web 里说话, 请打开本机 daemon 的 chat (在 IM 单聊里发 /chat 取凭据)。</span><span class="wc-n-s">只读视图 · 发言请用本机 daemon 的 chat</span>';
    if (WEB.state === 'anon') return '<button type="button" class="web-link" data-web="login">输入凭据</button><span class="wc-n-l"> 后可以' + (mv ? '对 ' + esc(mv) + ' 说话' : '在这个 room 里说话') + ' (在 IM 单聊里发 /chat 获取)。</span><span class="wc-n-s"> 后可发言 (IM 发 /chat 取)</span>';
    return null;
  };
  var webPane = function () { return !S.pane || S.pane === 'msgs'; };
  // 每次 header() 重画与会话状态变化后调: 只切显隐与提示, 不碰 textarea。
  var syncComposer = function () {
    try { syncComposerNow(); } catch (e) { if (window.console) console.error('chat: composer', e); }   // 输入区出错不能让 room 渲染 (header 里调它) 跟着倒
  };
  // room 里能「对谁说」的 wizard 成员: 去掉已离开的和 monitor (perceptron 只旁听判决, 点名它没有意义; 它已不在 members 里, 这里再按 monitor 身份兜一道)。
  var roomWizards = function () {
    var mo = (roomById(D.roomId) || {}).monitor;
    var mid = mo && mo.who ? mo.who.id : '';
    return (D.members || []).filter(function (m) { return m.kind === 'wizard' && !m.gone && !(mid && m.id === mid); });
  };
  // room 视图的输入对象 (契约 docs/design/web-transport.md §6.1):
  //   room = 我能直接发话的 room (绑定群 / 单聊 / 我的 web 对话): 发进 room 本身; 里面有多位 wizard 时多一行「对谁说」(不选 = host, 没有 host 必须选);
  //   pm   = 我不能直接往里写的 room (dm / adhoc / 没放行 / 容器…) 但里面有 wizard: 不改写权, 改成「私聊」—— 选一位 (缺省 host) 发进「我和 ta 的 web 对话」;
  //   null = 其余 (成员视图 / 没会话 / room 里没有 wizard)。
  var roomCtx = function () {
    if (D.mode !== 'room' || !D.roomId || WEB.state !== 'authed' || !WEB.me || !webPane()) return null;
    var ws = roomWizards();
    if (webCan(D.roomId)) return { kind: 'room', key: D.roomId, ws: ws };
    return ws.length ? { kind: 'pm', key: D.roomId, ws: ws } : null;
  };
  var hostOfWs = function (ws) { return ws.filter(function (m) { return m.host; })[0] || null; };
  var barOf = function (c) {
    var h = hostOfWs(c.ws);
    if (c.kind === 'room' && c.ws.length < 2) return null;
    var first = { v: '', t: h ? h.name + ' · host (默认)' : '选一位成员…' };
    var rest = c.ws.filter(function (m) { return !h || m.id !== h.id; }).map(function (m) { return { v: m.id, t: m.name }; });
    if (c.kind === 'room') return { lab: '对谁说', tip: h ? '不选 = 交给 host ' + h.name + '; 选了就点名 ta' : '这个 room 没有 host, 要选一位成员', opts: [first].concat(rest) };
    var mr = roomById(D.roomId), joined = !!(mr && mr.merged && mr.merged.length);
    return { lab: '私聊', tip: joined ? '话会走你和 ta 的网页对话, 回复与这个对话合在同一条线上' : '这个 room 不接受直接发话: 话会发进你和所选成员的 web 对话 (不是这个 room)', opts: c.ws.length === 1 ? [{ v: '', t: c.ws[0].name }] : [first].concat(rest) };
  };
  var drawBar = function (c) {
    var el = webEl.querySelector('.wc-bar'), bar = c && barOf(c);
    if (!bar) { el.hidden = true; el._sig = ''; WEB.toOpen = ''; return; }
    var cur = WEB.sel[c.key] || '';
    if (!bar.opts.some(function (o) { return o.v === cur; })) cur = WEB.sel[c.key] = bar.opts[0].v;
    var open = WEB.toOpen === c.key && bar.opts.length > 1, curOpt = bar.opts.filter(function (o) { return o.v === cur; })[0] || bar.opts[0];
    var sig = bar.lab + '|' + cur + '|' + (open ? '1' : '') + '|' + bar.opts.map(function (o) { return o.v + ':' + o.t; }).join(',');
    el.hidden = false;
    if (el._sig === sig) return;   // 没变不重写: 下拉展开 / 焦点不被 4s 轮询打断
    el._sig = sig;
    el.title = bar.tip;
    el.innerHTML = '<span class="wc-lab">' + esc(bar.lab) + '</span>' + (bar.opts.length > 1
      ? '<div class="wc-pick' + (open ? ' open' : '') + '"><button type="button" class="wc-to" data-web="to" aria-haspopup="listbox" aria-expanded="' + (open ? 'true' : 'false') + '" aria-label="' + esc(bar.lab) + '"><span class="wc-tot">' + esc(curOpt.t) + '</span><span class="wc-car" aria-hidden="true">▾</span></button>' +
        '<div class="wc-tolist" role="listbox" aria-label="' + esc(bar.lab) + '">' + bar.opts.map(function (o) {
          var on = o.v === cur;
          return '<button type="button" role="option" class="wc-topt' + (on ? ' on' : '') + '" data-web="to-pick" data-val="' + esc(o.v) + '" aria-selected="' + (on ? 'true' : 'false') + '"><span class="wc-tott">' + esc(o.t) + '</span><span class="wc-tick" aria-hidden="true">' + (on ? '✓' : '') + '</span></button>';
        }).join('') + '</div></div>'
      : '<b class="wc-one">' + esc(bar.opts[0].t) + '</b>');
  };
  var syncComposerNow = function () {
    if (!webEl) return;
    var mv = D.mode !== 'room' && memberView();
    var tgt = D.mode === 'room' ? (D.roomId || '') : (mv && WEB.me ? webDest().id : '');
    // 成员视图没登录: 也要给「输入凭据」提示 (此时没有 WEB.me, 不算落点)
    var inRoom = (D.mode === 'room' ? !!tgt : mv) && webPane();
    var rc = roomCtx();
    var writable = inRoom && WEB.state === 'authed' && !!tgt && (webCan(tgt) || !!rc);
    var note = inRoom && !writable ? composerNote(mv ? roleNodeName() : '') : null;
    var form = webEl.querySelector('.wc-form'), noteEl = webEl.querySelector('.wc-note');
    webEl.hidden = !(writable || note);
    form.hidden = !writable;
    noteEl.hidden = !note;
    if (note && noteEl._html !== note) { noteEl._html = note; noteEl.innerHTML = note; }
    var key = writable ? wcKey() : '';
    if (writable && webEl._room !== key) {   // 换 room / 换成员: 草稿跟着走, 回复引用 / 失败状态清掉
      var ta = webEl.querySelector('textarea');
      if (webEl._room) draftSet(webEl._room, ta.value);
      webEl._room = key;
      delete WEB.sel[key]; WEB.toOpen = '';
      ta.value = draftGet(key);
      WEB.re = null; WEB.pending = null; setComposerErr(''); renderReChip(); renderAtts(); growComposer();
    }
    if (!writable) { var ta2 = webEl.querySelector('textarea'); if (webEl._room && ta2.value) draftSet(webEl._room, ta2.value); webEl._room = ''; }
    webEl.classList.toggle('vm-left', writable && !!curMember());   // 有视角主体: 输入区靠左, 与靠右的主体气泡对立 (纯人 room 无主体, 仍整宽)
    renderAtts();
    drawBar(writable ? rc : null);
    renderDest(writable && mv);
  };
  // 落点行: `<room 名> ▾` (不再写「发给 <成员>」: 输入区本身靠左就是在对这位成员说)。只有成员视图画; 候选只有缺省一个时不给下拉。HTML 没变不重写 (展开态 / 焦点不被轮询打断)。
  var renderDest = function (on) {
    var el = webEl.querySelector('.wc-dest');
    el.hidden = !on;
    if (!on) { WEB.destOpen = false; webEl.classList.remove('dest-open'); tintComposer(); return; }
    var ds = webDests(), cur = webDest(), many = ds.length > 1;
    tintComposer(cur.hl);
    // 只有缺省一个落点时它只是一行「你和它的对话」: 没有功能, 不占行; 有多个可换时才作为气泡里左侧的小胶囊露出 (下拉向上展开)。
    if (!many) { el.hidden = true; if (el._html) { el._html = ''; el.innerHTML = ''; } WEB.destOpen = false; webEl.classList.remove('dest-open'); return; }
    var html = (many ? '<button type="button" class="wc-dsel" data-web="dest" aria-haspopup="listbox" aria-expanded="' + (WEB.destOpen ? 'true' : 'false') + '" title="换一个发话的 room"><span class="wc-dn">' + esc(cur.name) + '</span><span class="wc-car" aria-hidden="true">▾</span></button>'
        : '<span class="wc-dcur">' + esc(cur.name) + '</span>') +
      (many ? '<div class="wc-dlist" role="listbox">' + ds.map(function (d) {
        var hl = d.hl !== undefined;
        return '<button type="button" role="option" class="wc-dopt' + (d.id === cur.id ? ' on' : '') + (hl ? ' room-opt-hl' : '') + '"' + (hl ? ' style="--hl-rgb:' + hlRgb(d.hl) + '"' : '') + ' data-web="dest-pick" data-room="' + esc(d.id) + '" aria-selected="' + (d.id === cur.id) + '">' +
          esc(d.name) + ' <span class="wc-dk">' + esc(d.def ? '单聊' : d.id.indexOf('web:') === 0 ? '对话' : '群 / 会话') + '</span></button>';
      }).join('') + '</div>' : '');
    if (el._html !== html) { el._html = html; el.innerHTML = html; }
    webEl.classList.toggle('dest-open', WEB.destOpen && many);
  };
  // 分组视图: 落点 chip 带落点 room 的高亮色; 输入区 (含顶部留白) 预先染成同色, 但只在没选中 (过滤到) 某个 room 时:
  // 选中后 detail 的消息块去掉了底色, 输入区跟着不染, 和 detail 一样。hl 缺省 = 全部去掉。
  // detail 里还没有高亮块 (新建的空群) 时输入区既不染也不可点: 它是接在消息块下面的延续, 上面没有块就没有可接的色。
  var tintComposer = function (hl) {
    var on = hl !== undefined, rooms = on ? memberHLRooms() : null;
    var blocks = on && !!(inner && inner.querySelector('.room-hl'));
    var bg = blocks && !(rooms && hlSelectedRoom({ rooms: rooms }));
    var dest = webEl.querySelector('.wc-dest');
    webEl.classList.toggle('wc-tint', bg);
    webEl.classList.toggle('wc-hl', blocks);   // 分组视图: 输入区的空白处可点, 与点消息高亮块同一行为 (进入 / 取消过滤到落点 room)
    dest.classList.toggle('wc-dtint', on);
    [webEl, dest].forEach(function (el) { if (on) el.style.setProperty('--wc-rgb', hlRgb(hl)); else el.style.removeProperty('--wc-rgb'); });
  };
  var setComposerErr = function (t) {
    var el = webEl && webEl.querySelector('.wc-err');
    if (el) { el.textContent = t || ''; el.hidden = !t; }
  };
  var renderReChip = function () {
    var el = webEl && webEl.querySelector('.wc-re');
    if (!el) return;
    if (!WEB.re) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = '<span class="wc-ret">↩ 回复 <b>' + esc(WEB.re.who) + '</b>' + (WEB.re.snippet ? ': ' + esc(WEB.re.snippet) : '') + '</span><button type="button" class="wc-rex" data-web="unre" aria-label="取消回复">✕</button>';
  };
  var growComposer = function () {
    var ta = webEl && webEl.querySelector('textarea');
    if (!ta) return;
    var pinned = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90;
    var mh = parseFloat(getComputedStyle(ta).maxHeight); if (!(mh > 0)) mh = 150;   // 上限在 CSS 里 (窄屏随可视高度缩), 这里只读它
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, mh) + 'px';
    ta.style.overflowY = ta.scrollHeight > mh ? 'auto' : 'hidden';   // 超过 max-height 才出滚动条 (且样式在 CSS 里收得很细)
    var sb = webEl.querySelector('.wc-send'); if (sb) sb.hidden = !ta.value.trim() && !hasAtts(webEl._room);   // 没有输入也没有图片不显示「发送」
    if (pinned) scrollBottom();   // 输入区长高挤的是消息区: 原本贴底的继续贴底
  };
  // 会话态变了要重画的那几处 (名片 / 成员栏 / 消息行)。启动流程还没走完时不插队: 带码 chatlink 的 login 与首轮 world / wizard / room 是并发的,
  // me 先回来就在 boot 中途重画一遍, 与 boot 自己的渲染交错 (D 只填了一半); 记成 dirty, boot 收尾后补一次。重画出错只丢这一次, 不连累别的。
  var webRedraw = function () {
    if (!WEB.booted || !WEB.dirty) return;
    WEB.dirty = false;
    try {
      var st0 = D.mode === 'room' && D.room && !isPanel(S.pane) ? scrollState() : null;   // 先取再动 DOM (右栏一改, 取滚动态就要先排一遍版)
      rolebar(); renderGraphSide();
      if (st0) { renderRoom(); restoreNext(st0); }
    } catch (e) { if (window.console) console.error('chat: web redraw', e); }
  };
  // 登录人对上快照: 换了人 → 清掉旧人的快照与缓存态; 登出 / 401 (anon) → 清掉并忘了这个人; 只读 / 网络错 (null) 不动。
  var noteWho = function (id) {
    if (id === null || id === lastWho) return;
    if (lastWho !== null) { dropCachesOf(lastWho); dropCachedView(); }
    lastWho = id;
    try { localStorage.setItem(WHO_KEY, id); } catch (e) { /* 无痕 */ }
    tgSaveDetail();   // 确认前迁来 / 取到的详情落到这位名下 (树在换桶时由 tgHydrate 接过去再存)
  };
  var refreshMe = function () {
    return webCall('GET', 'api/web/me').then(function (r) {
      WEB.meAt = Date.now();
      var prev = WEB.state;
      if (r.status === 404 || r.status === 0) {
        // 404 = 只读部署 (永久); 网络错 = 先前确认过的状态不动 (一次抖动不该把入口收掉), 没确认过才当只读。
        if (r.status === 404 || prev === 'unknown') { WEB.state = 'readonly'; WEB.me = null; }
      } else if (r.body && r.body.ok && r.body.who) { WEB.state = 'authed'; WEB.me = r.body; }
      else { WEB.state = 'anon'; WEB.me = null; }
      renderWebSess(); syncComposer();
      if (WEB.state === 'authed') { loadServerSeen(); prefetchStewards(); } else STEW.r = null;
      noteWho(WEB.state === 'authed' ? WEB.me.who.id : WEB.state === 'anon' ? '' : null);
      // 数据路由 401 过 (需要登录才能看): 登上了就重载取数, 还没登就弹凭据框。10s 内重载过不再重载 (会话与数据路由对不上时别循环)。
      if (WEB.gate) {
        if (WEB.state === 'authed') {
          var lastGate = 0; try { lastGate = Number(sessionStorage.getItem('wzGate') || 0); sessionStorage.setItem('wzGate', String(Date.now())); } catch (e) { /* 忽略 */ }
          if (Date.now() - lastGate > 10000) { location.reload(); return WEB.state; }
        } else if (WEB.state === 'anon') openLoginModal('需要先登录才能查看。在 IM 单聊里发 /chat 获取登录码。');
      }
      // 名片 / 成员行上的「对话」按钮、消息行的「回复」都是渲染时按会话态决定画不画的: 会话态 (谁 / 哪些 room 可写) 变了才重画, 贴着当前滚动位置。
      var sig = WEB.state + '|' + (WEB.me ? WEB.me.who.id + '|' + (WEB.me.rooms || []).join(',') : '');
      if (sig !== WEB.sig) { WEB.sig = sig; WEB.dirty = true; }
      webRedraw();
      return WEB.state;
    });
  };
  var needLogin = function () { WEB.gate = true; if (WEB.state !== 'unknown') refreshMe(); };
  var webLogin = function (code) {
    return webCall('POST', 'api/web/login', { code: code }).then(function (r) {
      if (r.body && r.body.ok) return refreshMe().then(function () { return { ok: true }; });
      return { ok: false, reason: webReason(r) };
    });
  };
  var webLogout = function () {
    return webCall('POST', 'api/web/logout', {}).then(function () { WEB.re = null; return refreshMe(); }).then(function () { renderReChip(); });
  };

  // 输入凭据的弹框。
  var webModal = null;
  var closeLoginModal = function () { if (webModal) { webModal.remove(); webModal = null; } };
  var openLoginModal = function (err) {
    if (webModal) { var e0 = webModal.querySelector('.wm-err'); if (err) { e0.textContent = err; e0.hidden = false; } return; }
    var m = document.createElement('div');
    m.className = 'web-modal';
    m.innerHTML = '<div class="wm-card" role="dialog" aria-modal="true" aria-labelledby="wm-t">' +
      '<h3 id="wm-t">输入凭据</h3>' +
      '<p class="wm-hint">在 IM 单聊里发 <code>/chat</code> 获取, 格式 <code>XXXXX-XXXXX</code> (5 分钟内有效, 只能用一次)。</p>' +
      '<input class="wm-in" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="64" placeholder="XXXXX-XXXXX" aria-label="凭据">' +
      '<div class="wm-err" role="alert"' + (err ? '' : ' hidden') + '>' + esc(err || '') + '</div>' +
      '<div class="wm-btns"><button type="button" class="wm-cancel">取消</button><button type="button" class="wm-ok">登录</button></div></div>';
    document.body.appendChild(m);
    webModal = m;
    var inp = m.querySelector('.wm-in'), ok = m.querySelector('.wm-ok'), eEl = m.querySelector('.wm-err'), busy = false, comp = false;
    var fail = function (t) { eEl.textContent = t; eEl.hidden = !t; };
    var submit = function () {
      var code = inp.value.trim();
      if (busy || !code) { if (!code) fail('请输入凭据'); return; }
      busy = true; ok.disabled = true; inp.readOnly = true; fail('');
      webLogin(code).then(function (r) {
        if (r.ok) { closeLoginModal(); webToast('已登录'); return; }
        busy = false; ok.disabled = false; inp.readOnly = false; fail(r.reason); inp.focus(); inp.select();
      });
    };
    ok.onclick = submit;
    m.querySelector('.wm-cancel').onclick = closeLoginModal;
    m.addEventListener('mousedown', function (e) { if (e.target === m) closeLoginModal(); });
    inp.addEventListener('compositionstart', function () { comp = true; });
    inp.addEventListener('compositionend', function () { comp = false; });
    inp.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); closeLoginModal(); }
      else if (e.key === 'Enter' && !comp && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); }
    });
    setTimeout(function () { inp.focus(); }, 0);
  };

  // 已登录状态下打开带码链接: 写明会替换当前身份, 点「确认登录」才兑换 (码在 fragment 里已被抹掉, 取消 = 码作废不用)。
  // 服务端不预览码属于谁 (预览要么消耗码、要么给匿名人一个「码 → 身份」的探针), 所以只写得出当前身份; 新身份登录后顶栏显示。
  var confirmReplaceLogin = function (redeem) {
    return new Promise(function (resolve) {
      var cur = (WEB.me && WEB.me.who && (WEB.me.who.name || WEB.me.who.id)) || '';
      var m = document.createElement('div');
      m.className = 'web-modal';
      m.innerHTML = '<div class="wm-card" role="dialog" aria-modal="true" aria-labelledby="wm-t2">' +
        '<h3 id="wm-t2">换一个身份登录?</h3>' +
        '<p class="wm-hint">这个链接带着另一份登录凭据: 确认后会用它的账号登录, <b>替换当前的 ' + esc(cur) + '</b> (登录后顶栏显示新身份)。不是你自己从 IM 里 /chat 取的链接就取消。</p>' +
        '<div class="wm-err" role="alert" hidden></div>' +
        '<div class="wm-btns"><button type="button" class="wm-cancel">取消</button><button type="button" class="wm-ok">确认登录</button></div></div>';
      document.body.appendChild(m);
      var done = function (v) { m.remove(); resolve(v); };
      m.querySelector('.wm-cancel').onclick = function () { done(''); };
      m.addEventListener('mousedown', function (e) { if (e.target === m) done(''); });
      m.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); done(''); } });
      m.querySelector('.wm-ok').onclick = function () { redeem().then(done); };
      setTimeout(function () { m.querySelector('.wm-cancel').focus(); }, 0);
    });
  };

  // 发话。失败 (含网络错) 原样显示 reason, 文字留在框里; 同一条内容重试沿用同一个 nonce (服务端按它去重, 不会发两遍)。
  // 发出即显示 (本地回显): 按下发送的那一帧就把这句画在 room 底部, 不等 say 回包、更不等 /api/room 轮询 (svr 慢时那要好几秒)。
  // 账本里出现这一行 (按 say 回包的 id, 或回包前轮询先到时按「我 + 同一段正文」) 就撤掉回显, 换成真行。失败则撤掉回显、正文放回输入框。
  // 回显「落地」要对的那堆真行: room 视图 = 本 room 的消息; 成员视图 = 时间线里的账本行 / 它说出去的气泡 (按 room 过滤)。
  var poolOf = function (room) {
    if (D.mode === 'room') return D.roomId === room ? (D.msgs || []) : [];
    if (!memberView() || wcRoom() !== room) return [];
    var rows = D.stream ? (D.streamOld || []).concat(D.stream).reduce(function (acc, f) {
      return acc.concat(f.kind === 'ledger' && f.row ? [f.row] : (f.said || []));
    }, []) : (D.msgs || []);   // 没有时间线 (无 turn store 的部署) 时看的是消息列表
    return rows.filter(function (m) { return m.room === room; });
  };
  // `.me` 路由回显: 发到全局 me 的消息不在当前 room 账本里 (对方回复在 me-room), 本 room 原地保留气泡展示,
  // 按 room 记 localStorage (每 room 最近 50 条), 刷新后仍显示。
  var ME_ECHO_KEY = 'wz.meEcho', ME_ECHO_CAP = 50;
  var meEchoMap = (function () { try { var o = JSON.parse(localStorage.getItem(ME_ECHO_KEY) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } })();
  var saveMeEcho = function () { try { localStorage.setItem(ME_ECHO_KEY, JSON.stringify(meEchoMap)); } catch (e) { /* 隐私模式 */ } };
  var addMeEcho = function (room, o) {
    var list = (meEchoMap[room] || []).filter(function (x) { return x && x.nonce !== o.nonce; })
      .concat([{ nonce: o.nonce, text: o.text, at: o.at, who: o.who, id: o.id || '' }]);
    meEchoMap[room] = list.slice(-ME_ECHO_CAP);
    saveMeEcho();
  };
  echoHTML = function (room) {
    var meId = WEB.me && WEB.me.who ? WEB.me.who.id : '';
    var msgs = poolOf(room);
    var landed = function (o) {
      return msgs.some(function (m) {
        return (o.id && m.id === o.id) || (!o.id && m.author && m.author.kind === 'human' && m.author.id === meId && String(m.text || '').trim() === o.text && m.at >= o.at - 60000);
      });
    };
    WEB.outbox = WEB.outbox.filter(function (o) { return !landed(o); });
    // 与账本行同一套消息行结构 (头像栏 / 头行 / 气泡), 且一定靠右: 回显是网页登录人自己刚说的话。
    var meNode = nodeIdOf({ kind: 'human', id: meId });
    // 回显也标上所属 room: 分组视图过滤到某 room 时, 没有 data-hl-room 的块会被 paintMemberHL 当成别的 room 藏掉 (发出去看不见, 要等刷新)。
    var hlAttr = room ? ' data-hl-room="' + esc(room) + '"' : '';
    var outHtml = WEB.outbox.filter(function (o) { return o.room === room; }).map(function (o) {
      return '<article class="rv-msg wb ' + (curMember() ? 'them' : 'me') + ' k-say web-echo" data-echo="' + esc(o.nonce) + '"' + hlAttr + '>' +
        '<div class="rv-avc">' + avatarHTML({ kind: 'human', id: meId }, o.who, meNode) + '</div>' +
        '<div class="rv-body"><div class="rv-hd"><span class="rv-au human">' + esc(o.who) + '</span><time>' + (o.id ? '已送达' : '发送中…') + '</time></div>' +
        '<div class="rv-bub">' + (o.text ? '<div class="rv-tx"><p>' + esc(o.text).replace(/\n/g, '<br>') + '</p></div>' : '') +
        ((o.files && o.files.length) ? '<div class="rv-files">' + o.files.map(function (f) {
          return '<a class="rv-imgw" href="' + esc(f.preview) + '" rel="noopener"><img class="rv-img" src="' + esc(f.preview) + '" alt="' + esc(f.name || '图片') + '"></a>';
        }).join('') + '</div>' : '') + '</div></div></article>';
    }).join('');
    // 已发给全局 me 的气泡: 不属于本 room 账本, 不会被「落地」撤掉; 头部标明去向。
    var meHtml = (meEchoMap[room] || []).map(function (o) {
      return '<article class="rv-msg wb ' + (curMember() ? 'them' : 'me') + ' k-say web-echo web-me-echo" data-me-echo="' + esc(o.nonce) + '"' + hlAttr + '>' +
        '<div class="rv-avc">' + avatarHTML({ kind: 'human', id: meId }, o.who, meNode) + '</div>' +
        '<div class="rv-body"><div class="rv-hd"><span class="rv-au human">' + esc(o.who) + '</span><time title="已发给全局 me · 独立会话">已发给全局 me · 独立会话</time></div>' +
        '<div class="rv-bub"><div class="rv-tx"><p>' + esc(o.text).replace(/\n/g, '<br>') + '</p></div></div></div></article>';
    }).join('');
    return outHtml + meHtml;
  };
  var redrawEcho = function () {
    if (inPane()) return;
    if (D.mode !== 'room' && !(D.mode === 'wizard' && memberView())) return;
    var st = scrollState(), atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 80;
    if (D.mode === 'room') renderRoom(); else renderWizard(false);
    if (atBottom) scrollBottom(); else restore(st);
  };
  // 发话之后对方多半马上回: 1s 一拉、最多 30s, 看到别人在我这句之后说了话就停 (平时仍是 4s 一拍)。
  var startBurst = function (room, id) {
    if (WEB.burst) clearInterval(WEB.burst.t);
    var meId = WEB.me && WEB.me.who ? WEB.me.who.id : '', until = Date.now() + 30000;
    var b = WEB.burst = { t: setInterval(function () {
      var pool = poolOf(room).slice().sort(function (x, y) { return (x.seq || 0) - (y.seq || 0); });
      var i = pool.map(function (m) { return m.id; }).indexOf(id);
      var answered = i >= 0 && pool.slice(i + 1).some(function (m) { return !(m.author && m.author.kind === 'human' && m.author.id === meId); });
      if (Date.now() > until || answered || wcRoom() !== room || document.hidden) { clearInterval(b.t); if (WEB.burst === b) WEB.burst = null; return; }
      if (Date.now() - scrollAt < 1200) return;
      if (D.mode === 'room') loadRoom(room, ROOM_PAGE, false, true);
      else if (!S.wizBusy) loadWizard(D.role, true, true);
    }, 1000) };
  };
  // ── 输入框图片附件: 选图 / 粘贴 → 预览 + 立刻 POST api/web/upload 落 inbox → 发送时随 say 带 files ──
  var attsOf = function (key) { return (key && WEB.atts[key]) || []; };
  var hasAtts = function (key) { return attsOf(key).length > 0; };
  var renderAtts = function () {
    if (!webEl) return;
    var box = webEl.querySelector('.wc-atts'); if (!box) return;
    var list = attsOf(webEl._room);
    if (!list.length) { if (box._html !== '') { box._html = ''; box.innerHTML = ''; } box.hidden = true; return; }
    box.hidden = false;
    var html = list.map(function (a) {
      return '<span class="wc-att-i' + (a.error ? ' bad' : '') + '">' +
        (a.preview ? '<img src="' + esc(a.preview) + '" alt="' + esc(a.name) + '" title="' + esc(a.name) + '">' : '') +
        (a.uploading ? '<span class="wc-att-st">上传中…</span>' : '') +
        '<button type="button" class="wc-att-x" data-web="att-x" data-id="' + esc(a.id) + '" aria-label="移除图片 ' + esc(a.name) + '">✕</button></span>';
    }).join('');
    box._html = html; box.innerHTML = html;
  };
  var addImageFiles = function (files) {
    var key = webEl && webEl._room; if (!key || !files || !files.length) return;
    if (!WEB.atts[key]) WEB.atts[key] = [];
    var list = WEB.atts[key];
    Array.prototype.forEach.call(files, function (f) {
      if (!f) return;
      if (!/^image\//.test(f.type || '')) { setComposerErr('只支持图片文件 (png / jpg / gif)'); return; }
      if (list.length >= 6) { setComposerErr('一次最多带 6 张图片'); return; }
      if (f.size > 10 * 1024 * 1024) { setComposerErr('图片 ' + (f.name || '') + ' 超过 10MB'); return; }
      var a = { id: webUuid(), name: f.name || ('image-' + (list.length + 1) + '.png'), preview: '', path: '', uploading: true, error: false };
      list.push(a); setComposerErr(''); renderAtts(); growComposer();
      var fr = new FileReader();
      fr.onload = function () {
        a.preview = String(fr.result || '');
        renderAtts();
        webCall('POST', 'api/web/upload', { name: a.name, data: a.preview, nonce: webUuid() }).then(function (r) {
          a.uploading = false;
          if (r.body && r.body.ok && r.body.file && r.body.file.path) {
            a.path = r.body.file.path; if (r.body.file.name) a.name = r.body.file.name;
          } else {
            a.error = true; setComposerErr('图片上传失败: ' + webReason(r));
            if (r.status === 401 || r.status === 403) refreshMe();
          }
          renderAtts();
        });
      };
      fr.onerror = function () { a.uploading = false; a.error = true; setComposerErr('图片读取失败: ' + a.name); renderAtts(); };
      fr.readAsDataURL(f);
    });
  };
  var sendWeb = function () {
    var ta = webEl.querySelector('textarea'), text = ta.value.trim(), room = wcRoom(), key = wcKey();
    var atts = (WEB.atts[key] || []).slice();
    if (WEB.sending || (!text && !atts.length) || !room) return;
    if (atts.some(function (a) { return a.uploading; })) { setComposerErr('图片还在上传, 稍等一下再发'); return; }
    if (atts.some(function (a) { return a.error || !a.path; })) { setComposerErr('有图片没上传成功, 先移除它或重选'); return; }
    var rc = D.mode === 'room' ? roomCtx() : null;
    if (rc && rc.kind === 'pm') return sendPm(rc, ta, text, key);
    if (!webCan(room)) return;
    // 点名: room 视图 = 「对谁说」的选择 (空 = 不点名, 交给 host); 成员视图往非默认 room 说话 = 点名该成员 (与在那个 room 里直接 @ 它一致, 它才会被叫醒), 默认 1:1 里不带 (本来就只有它)。
    var to = rc ? (WEB.sel[key] || '') : D.mode !== 'room' && memberView() && room !== webDefaultRoom(D.uid) ? D.uid : '';
    if (rc && rc.ws.length > 1 && !to && !hostOfWs(rc.ws)) { setComposerErr('这个 room 没有 host, 先选一位成员'); return; }
    var re = WEB.re ? WEB.re.id : '';
    var attSig = atts.map(function (a) { return a.path; }).join(',');
    var p = WEB.pending;
    if (!p || p.room !== room || p.text !== text || p.re !== re || p.to !== to || p.attSig !== attSig) p = WEB.pending = { room: room, text: text, re: re, to: to, attSig: attSig, nonce: webUuid() };
    var who = WEB.me && WEB.me.who ? (WEB.me.who.name || WEB.me.who.id) : '';
    var echo = { room: room, text: text, nonce: p.nonce, at: Date.now(), who: who, id: '', files: atts.map(function (a) { return { preview: a.preview, name: a.name }; }) };
    WEB.outbox = WEB.outbox.filter(function (o) { return o.nonce !== p.nonce; }).concat([echo]);
    WEB.sending = true; webEl.classList.add('sending'); setComposerErr('');
    ta.value = ''; draftSet(key, ''); growComposer(); ta.readOnly = true;
    redrawEcho(); scrollBottom();
    var done = function () { WEB.sending = false; webEl.classList.remove('sending'); ta.readOnly = false; };
    var payload = Object.assign({ room: room, text: text, re: re || undefined, to: to || undefined, nonce: p.nonce },
      atts.length ? { files: atts.map(function (a) { return { path: a.path, name: a.name }; }) } : {});
    webCall('POST', 'api/web/say', payload).then(function (r) {
      done();
      if (r.body && r.body.ok) {
        WEB.pending = null; WEB.re = null;
        if (WEB.atts[key]) {
          WEB.atts[key] = WEB.atts[key].filter(function (a) { return !atts.some(function (b) { return b.id === a.id; }); });
          if (!WEB.atts[key].length) delete WEB.atts[key];
        }
        if (webEl._room === key) { renderAtts(); growComposer(); }
        if (r.body.command) {
          // 斜杠命令: 服务端直接执行并落系统回执, 不产生人话行 —— 撤掉本地回显, 拉一次账本看回执。
          WEB.outbox = WEB.outbox.filter(function (o) { return o !== echo; });
          if (wcRoom() === room) { renderReChip(); redrawEcho(); }
          if (D.mode === 'room' && D.roomId === room) loadRoom(room, ROOM_PAGE, false, true);
          else if (D.mode === 'wizard' && wcRoom() === room && !S.wizBusy) loadWizard(D.role, true, true);
          ta.focus();
          return;
        }
        echo.id = r.body.id || '';
        if (r.body.me) {
          // 已发给全局 me: 本 room 账本没有这一行 (回复在 me-room), 原地保留气泡并持久化; 不重拉本 room、不开加密轮询。
          WEB.outbox = WEB.outbox.filter(function (o) { return o !== echo; });
          addMeEcho(room, echo);
          if (wcRoom() === room) { renderReChip(); redrawEcho(); }
          ta.focus();
          return;
        }
        if (wcRoom() === room) { renderReChip(); redrawEcho(); }
        if (!r.body.duplicate) setRoomLastLocal(room, myLast(r.body, text, atts));
        // 回包到了再补拉一次真行 (回显随之撤掉), 并开 30s 的加密轮询等对方回话。
        if (D.mode === 'room' && D.roomId === room) loadRoom(room, ROOM_PAGE, false, true);
        else if (D.mode === 'wizard' && wcRoom() === room && !S.wizBusy) loadWizard(D.role, true, true);
        if (echo.id) startBurst(room, echo.id);
        ta.focus();
        return;
      }
      // 失败: 撤掉回显, 正文放回输入框 (同一段正文重试沿用同一个 nonce, 服务端按它去重)。
      WEB.outbox = WEB.outbox.filter(function (o) { return o !== echo; });
      if (wcRoom() === room) { if (!ta.value) { ta.value = text; draftSet(key, text); growComposer(); } redrawEcho(); }
      setComposerErr(webReason(r));
      if (r.status === 401 || r.status === 403) refreshMe();   // 会话没了 / 被收回 / 不再放行: 入口跟着变
    });
  };
  // 私聊: 不能直接往里写的 room 里选一位成员 (缺省 host), 话发进「我和 ta 的 web 对话」—— 写权判定一个字没动 (那个 room 本来就是我的)。
  // 不在当前画面里回显 (落在另一个 room): 发完给一句提示 + 「打开」直达那段对话。
  var sendPm = function (c, ta, text, key) {
    var sel = WEB.sel[key] || '';
    var w = c.ws.length === 1 ? c.ws[0] : sel ? c.ws.filter(function (m) { return m.id === sel; })[0] : hostOfWs(c.ws);
    if (!w) { setComposerErr('这个 room 没有 host, 先选一位成员'); return; }
    var atts = (WEB.atts[key] || []).slice();
    var attSig = atts.map(function (a) { return a.path; }).join(',');
    var p = WEB.pending;
    if (!p || p.pm !== key + '|' + w.id || p.text !== text || p.attSig !== attSig) p = WEB.pending = { pm: key + '|' + w.id, text: text, attSig: attSig, nonce: webUuid() };
    WEB.sending = true; webEl.classList.add('sending'); setComposerErr(''); ta.readOnly = true;
    var done = function () { WEB.sending = false; webEl.classList.remove('sending'); ta.readOnly = false; };
    var fail = function (why, r) { done(); setComposerErr(why); if (r && (r.status === 401 || r.status === 403)) refreshMe(); };
    webCall('POST', 'api/web/open', { to: w.name }).then(function (o) {
      if (!(o.body && o.body.ok && o.body.room)) return fail(webReason(o), o);
      var web = o.body.room;
      return webCall('POST', 'api/web/say', Object.assign({ room: web, text: text, nonce: p.nonce },
        atts.length ? { files: atts.map(function (a) { return { path: a.path, name: a.name }; }) } : {})).then(function (r) {
        if (!(r.body && r.body.ok)) return fail(webReason(r), r);
        done(); WEB.pending = null; ta.value = ''; draftSet(key, '');
        if (WEB.atts[key]) {
          WEB.atts[key] = WEB.atts[key].filter(function (a) { return !atts.some(function (b) { return b.id === a.id; }); });
          if (!WEB.atts[key].length) delete WEB.atts[key];
        }
        if (webEl._room === key) { renderAtts(); growComposer(); }
        ta.focus();
        if (r.body.me) { webToast('已发给全局 me · 回复在独立会话里'); return; }
        if (!r.body.duplicate) setRoomLastLocal(web, myLast(r.body, text, atts));
        // 这个 web 对话并进当前这条线 (一个对话一个 item): 不跳走, 刷新当前 room 就看得到, 并加密轮询等回话。
        // 第一次发时 web 对话刚建, 世界快照里还没有「并进」关系: 先重取世界再判。
        var landed = function () {
          if (D.mode === 'room' && canonRoom(web) === D.roomId) {
            loadRoom(D.roomId, ROOM_PAGE, false, true);
            if (r.body.id) startBurst(D.roomId, r.body.id);
            return true;
          }
          return false;
        };
        if (landed()) return;
        return Promise.resolve(loadWorld()).then(function () {
          if (landed()) return;
          webToast('已发给 ' + w.name + ' · 回复在你和 ta 的 web 对话里', { label: '打开', go: function () { S.fromMain = true; goRoom(web); loadWorld(); } });
        });
      });
    });
  };
  var buildComposer = function () {
    var main = $('.main'), box = main && main.querySelector('.thread-box');
    if (!main || !box) return;
    webEl = document.createElement('div');
    webEl.id = 'web-composer'; webEl.className = 'web-composer'; webEl.hidden = true;
    webEl.innerHTML = '<div class="wc-note" hidden></div>' +
      '<div class="wc-form" hidden><div class="wc-meta"><div class="wc-bar" hidden></div><div class="wc-dest" hidden></div><div class="wc-re" hidden></div></div>' +
      '<div class="wc-atts" hidden></div>' +
      '<div class="wc-row"><div class="wc-bub"><textarea rows="1" placeholder="' + (narrow() ? '说点什么…' : '说点什么… (Enter 发送 · Shift+Enter 换行)') + '" aria-label="消息" maxlength="8000"></textarea>' +
      '<div class="wc-tools"><button type="button" class="wc-img-btn" data-web="pick-img" aria-label="添加图片" title="添加图片 (也可以直接粘贴截图)"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="8.5" cy="9.5" r="1.5" fill="currentColor"/><path d="M4 17l5-4 4 3 3-2 4 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button><button type="button" class="wc-send" data-web="send" hidden>发送</button></div></div></div>' +
      '<input type="file" class="wc-file-in" accept="image/png,image/jpeg,image/gif" multiple hidden>' +
      '<div class="wc-err" role="alert" hidden></div></div>';
    box.parentNode.insertBefore(webEl, box.nextSibling);
    // 分组视图: 点输入区的空白处 (判定同高亮块, hlBlankHit) = 点落点 room 的高亮块; 锚点取该 room 最后一块, 过滤前后它不跳。
    webEl.addEventListener('click', function (e) {
      if (!webEl.classList.contains('wc-hl') || !hlBlankHit(e, webEl)) return;
      var rid = canonRoom(webDest().id), blocks = inner.querySelectorAll('[data-hl-room]'), anchor = null;
      for (var i = blocks.length - 1; i >= 0 && !anchor; i--) if (canonRoom(blocks[i].getAttribute('data-hl-room')) === rid && !blocks[i].classList.contains('hl-filter-off')) anchor = blocks[i];
      toggleMemberHL(rid, anchor);
    });
    var ta = webEl.querySelector('textarea'), comp = false;
    ta.addEventListener('input', function () { growComposer(); if (webEl._room) draftSet(webEl._room, ta.value); if (WEB.pending) setComposerErr(''); });
    // 粘贴截图: 剪贴板里的图片直接进附件列表 (与选图同一上路); 纯文本粘贴不拦。
    ta.addEventListener('paste', function (e) {
      var cd = e.clipboardData; if (!cd || !cd.items) return;
      var fs = [];
      for (var i = 0; i < cd.items.length; i++) {
        var it = cd.items[i];
        if (it.kind === 'file' && /^image[/]/.test(it.type || '')) { var f = it.getAsFile(); if (f) fs.push(f); }
      }
      if (fs.length) { e.preventDefault(); addImageFiles(fs); }
    });
    var fi = webEl.querySelector('.wc-file-in');
    if (fi) fi.addEventListener('change', function () { addImageFiles(fi.files); fi.value = ''; });
    ta.addEventListener('compositionstart', function () { comp = true; });
    ta.addEventListener('compositionend', function () { comp = false; });
    ta.addEventListener('keydown', function (e) {
      // IME 组字中 Enter 是选词 (Safari 的 compositionend 之后那一下 keyCode 仍是 229), 永远不发; 触屏上 Enter 不拦 = 换行。
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !comp && !e.isComposing && e.keyCode !== 229 && !coarse()) { e.preventDefault(); sendWeb(); }
    });
    // 软键盘上回车键的字样跟着判定走 (触屏「换行」, 桌面「发送」); 聚焦时再判一次
    var hintKey = function () { ta.setAttribute('enterkeyhint', coarse() ? 'enter' : 'send'); };
    hintKey(); ta.addEventListener('focus', hintKey);
    window.addEventListener('resize', growComposer);
    // 软键盘 (M-01): 键盘弹起 = 正在输入 + 可视视口比「没键盘时的高度」矮出一截 (>120px)。不能只比 innerHeight: iOS 键盘不改 innerHeight, 而 Android
    // (interactive-widget=resizes-content) 连 innerHeight 一起缩 —— 所以记下没在输入时看到的高度 fullH 当基准。弹起时 <html> 加 .kb-up, 并把
    // --vvh (可视高度) / --vvt (iOS 把布局视口往上推的位移) 交给 CSS 让整页跟可视区走; 捏合放大 (scale>1) 时不算。静态推断, 需真机复核。
    var vv = window.visualViewport;
    if (vv) {
      var root = document.documentElement, fullH = 0, fw = 0, last = '', stick = false, stickT = 0;
      var typing = function () {
        var a = document.activeElement;
        return !!a && (a.tagName === 'TEXTAREA' || a.isContentEditable || (a.tagName === 'INPUT' && !/^(button|checkbox|radio|file|submit|reset|range|color|image)$/i.test(a.type)));
      };
      var kbSync = function () {
        var h = vv.height, ty = typing();
        if (window.innerWidth !== fw) { fw = window.innerWidth; fullH = 0; }   // 转屏: 基准作废重取 (只取大不取小, 否则键盘还没收时的 blur 会把基准压成键盘上方的高度)
        if (!ty || !fullH) fullH = Math.max(fullH, window.innerHeight, h);
        var up = ty && vv.scale < 1.01 && fullH - h > 120;
        root.classList.toggle('kb-up', up);
        if (up) { root.style.setProperty('--vvh', h + 'px'); root.style.setProperty('--vvt', vv.offsetTop + 'px'); }
        else { root.style.removeProperty('--vvh'); root.style.removeProperty('--vvt'); }
        var key = up + '|' + Math.round(h);
        if (key === last) return;   // iOS 滚动可视视口时 scroll 事件很密: 只有 offsetTop 变就到此为止
        last = key;
        growComposer();   // 长高上限 (CSS max-height) 跟着可视高度变了
        if (stick) scrollBottom();   // 键盘 / 输入区挤掉的是消息区: 聚焦前贴底的继续贴底 (growComposer 里的贴底判断此时已被新布局误导)
      };
      vv.addEventListener('resize', kbSync); vv.addEventListener('scroll', kbSync);
      ta.addEventListener('focus', function () {
        clearTimeout(stickT);
        stick = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90;   // 键盘动画开始之前判: 此刻布局还没被挤
        kbSync();
      });
      ta.addEventListener('blur', function () {
        clearTimeout(stickT); stickT = setTimeout(function () { stick = false; kbSync(); }, 500);   // 键盘收起的 resize 在 blur 之后才到, 留够时间还原一次贴底
      });
      kbSync();
    }
  };
  // 点击分发: 入口 / 输入区 / 对话按钮 / 回复按钮都是 data-web 动作, 一处委托 (顶栏、名片、成员栏、消息行重画后仍有效)。
  var openChatReq = function (payload, btn, onOk) {
    if (WEB.opening) return;
    WEB.opening = true; if (btn) btn.disabled = true;
    webCall('POST', 'api/web/open', payload).then(function (r) {
      WEB.opening = false; if (btn) btn.disabled = false;
      if (r.body && r.body.ok && r.body.room) {
        if (onOk) onOk();
        // 新房在 world 里要等下一拍才出现: 先直接按 id 打开, 再补一次 world。
        // 新建领主副本 (回包带 wizard) 打开组合 <副本, room>, 与点对话列表整行一致 —— 开成纯 room 视图, 之后发话 / 轮询都停在纯 room 头上。
        // 视角 id 用回包的注册 target (老服务端没有才退回 uid: —— 新副本这时还不在 world 里, uid: 形态取不到名片, 头上只剩占位名)。
        // 组合标题要 room 在 world 里才画得出 (memberRoomState 按 roomById 取名): world 到了再刷一次标题。
        var wz = r.body.wizard;
        if (wz && wz.uid) {
          var nid = wz.target || nodeIdOf({ kind: 'wizard', id: wz.uid });
          S.fresh = { role: nid, n: 0 };
          openMember(nid, r.body.room);
          loadWorld().then(function () { if (S.memberRoom && S.memberRoom.role === nid) refreshDetailTitle(); });
        } else { goRoom(r.body.room); loadWorld(); }
        refreshMe();
      } else {
        webToast('无法对话: ' + webReason(r));
        if (r.status === 401 || r.status === 403) refreshMe();
      }
    });
  };
  var openChat = function (to, btn, onOk) {
    if (!to) return;
    openChatReq({ to: to }, btn, onOk);
  };
  // 「创建军团」弹框: 列 role=steward 的领主 (不列已有分身), 一个输入框同时筛领主名 / 领地 (workspace) / 描述 (任一命中即显示);
  // 选中 = 为它创建新副本并打开对话 (只在 web 里使用, 不同步到其他接入点)。
  var createChatModal = null;
  // 领主列表 (/api/web/stewards): 在飞的那发共用, 成功的回包留一份 —— 打开「创建军团」先画它再后台刷新; 登录后空闲时预取一次。
  var STEW = { r: null, p: null };
  var fetchStewards = function () {
    if (STEW.p) return STEW.p;
    var p = STEW.p = webCall('GET', 'api/web/stewards').then(function (r) {
      if (STEW.p === p) STEW.p = null;
      if (r.body && r.body.ok && Array.isArray(r.body.stewards)) STEW.r = r;
      return r;
    });
    return p;
  };
  var whenIdle = function (fn) { if (window.requestIdleCallback) requestIdleCallback(fn, { timeout: 5000 }); else setTimeout(fn, 1500); };
  var prefetchStewards = function () { if (WEB.state === 'authed' && !STEW.r && !STEW.p && cacheOn('prefetch')) whenIdle(function () { if (WEB.state === 'authed' && !STEW.r) fetchStewards(); }); };
  var closeCreateChat = function () { if (createChatModal) { createChatModal.remove(); createChatModal = null; } };
  var WM_SEARCH_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10.4 10.4 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  var openCreateChat = function () {
    if (createChatModal || WEB.state !== 'authed') return;
    var m = document.createElement('div');
    m.className = 'web-modal';
    m.innerHTML = '<div class="wm-card wm-pick" role="dialog" aria-modal="true" aria-labelledby="wm-tc">' +
      '<h3 id="wm-tc">创建军团</h3>' +
      '<p class="wm-hint">选一位领主, 为它创建军团 (新副本) 作为对话对象 (只在 web 里使用, 不同步到其它接入点)。</p>' +
      '<div class="wm-search">' + WM_SEARCH_SVG +
      '<input class="wm-filter" type="search" placeholder="搜索领主名 / 领地 / 描述…" aria-label="搜索领主名、领地或描述" autocomplete="off" spellcheck="false"></div>' +
      '<div class="wm-meta" aria-live="polite"></div>' +
      '<div class="wm-stewards"></div>' +
      '<div class="wm-btns"><button type="button" class="wm-cancel">取消</button></div></div>';
    document.body.appendChild(m);
    createChatModal = m;
    var body = m.querySelector('.wm-stewards');
    var fin = m.querySelector('.wm-filter');
    var meta = m.querySelector('.wm-meta');
    var list = [], colors = {};
    var close = function () { closeCreateChat(); };
    // 领地路径拆成 "父目录 + 末段": 父目录淡色可省略, 末段 (领地短名) 永远露全。
    var wsLine = function (ws) {
      if (!ws) return '<span class="wm-wsline wm-ws-none">未设置领地</span>';
      var cut = ws.lastIndexOf('/');
      return '<span class="wm-wsline" title="' + esc(ws) + '">' +
        (cut > 0 ? '<span class="wm-ws-dir">' + esc(ws.slice(0, cut + 1)) + '</span>' : '') +
        '<span class="wm-ws-base">' + esc(ws.slice(cut + 1)) + '</span></span>';
    };
    // 行 = 会话列表同款 .ci: 领地头像 (领地末段名 + 领地色) · 领主名 · 领地路径 · 描述 (两行截断)。
    var stewHTML = function (g) {
      var ws = String(g.workspace || '');
      var terr = terrName({ cwd: ws, name: g.name });
      var col = colors[terr] || TERR_COLORS[strHash(terr) % TERR_COLORS.length];
      return '<button type="button" class="ci top wm-stew" data-steward="' + esc(g.id || g.name || '') + '" title="为 ' + esc(g.name || '') + ' 创建新副本并对话">' +
        terrAvatar(terr, col) +
        '<span class="b"><span class="l1"><span class="t">' + esc(g.name || '') + '</span></span>' +
        wsLine(ws) +
        (g.description ? '<span class="wm-desc">' + esc(g.description) + '</span>' : '') +
        '</span></button>';
    };
    var render = function () {
      if (!list.length) { meta.textContent = ''; body.innerHTML = '<div class="wm-empty"><div class="wm-empty-t">还没有可选的领主</div></div>'; return; }
      var q = fin.value.trim(), ql = q.toLowerCase();
      var hit = function (s) { return String(s || '').toLowerCase().indexOf(ql) >= 0; };
      var shown = ql ? list.filter(function (g) { return hit(g.name) || hit(g.workspace) || hit(g.description); }) : list;
      meta.textContent = q ? '命中 ' + shown.length + ' / ' + list.length + ' 位领主' : '共 ' + list.length + ' 位领主';
      if (!shown.length) {
        body.innerHTML = '<div class="wm-empty"><div class="wm-empty-t">没有匹配「' + esc(q) + '」的领主</div>' +
          '<div class="wm-empty-s">换个关键词试试: 领主名、领地路径或职责描述都能搜</div>' +
          '<button type="button" class="wm-clear">清除筛选</button></div>';
        return;
      }
      body.innerHTML = shown.map(stewHTML).join('');
    };
    body.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target : null;
      var b = t && t.closest('.wm-stew');
      if (b) { openChatReq({ steward: b.getAttribute('data-steward') }, b, close); return; }
      var c = t && t.closest('.wm-clear');
      if (c) { fin.value = ''; render(); fin.focus(); }
    });
    m.querySelector('.wm-cancel').onclick = close;
    m.addEventListener('mousedown', function (e) { if (e.target === m) close(); });
    m.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    fin.addEventListener('input', render);
    var load = function () {
      // 有缓存 (空闲时预取过 / 上次打开时取过) 就先画它, 后台照常取新鲜的; 新的与手里一样就不重画 (别打断正在看的列表)。
      var seen = STEW.r;
      if (seen) applyStewards(seen); else body.innerHTML = '<div class="wm-note">加载中…</div>';
      fetchStewards().then(function (r) {
        if (!createChatModal || createChatModal !== m) return;
        if (seen && r === seen) return;
        if (!(r.body && r.body.ok && Array.isArray(r.body.stewards))) {
          if (seen) return;   // 已画着上一份: 刷新失败不把它换成报错
          meta.textContent = '';
          body.innerHTML = '<div class="wm-err" role="alert">加载失败: ' + esc(webReason(r)) + '</div>' +
            '<div class="wm-btns"><button type="button" class="wm-retry">重试</button></div>';
          var rb = body.querySelector('.wm-retry');
          if (rb) rb.onclick = load;
          if (r.status === 401 || r.status === 403) refreshMe();
          return;
        }
        if (seen && JSON.stringify(r.body.stewards) === JSON.stringify(seen.body.stewards)) return;
        applyStewards(r);
      });
    };
    var applyStewards = function (r) {
      // 按领主最后副本活跃时间倒序 (最近活跃在前); 没有活跃时间的排最后, 同档保持服务端序。
      list = r.body.stewards.slice().sort(function (a, b) {
        return (Number(b.lastActiveAt) || 0) - (Number(a.lastActiveAt) || 0);
      });
      // 同一领地 (同名) 只占一个色位 —— terrColors 按名字序分配, 重名会连占两色。
      var terrOf = function (g) { return terrName({ cwd: String(g.workspace || ''), name: g.name }); };
      var names = list.map(terrOf).filter(function (n, i, a) { return a.indexOf(n) === i; });
      colors = terrColors(names);
      render();
    };
    load();
    setTimeout(function () { fin.focus(); }, 0);
  };
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-web]') : null;
    if (!t) return;
    var a = t.getAttribute('data-web');
    if (a === 'login') openLoginModal();
    else if (a === 'new-chat') openCreateChat();
    else if (a === 'profile') toggleProfile(t.closest('.web-sess'));
    else if (a === 'done-old') { closeProfile(false); markOldChatsDone(); }
    else if (a === 'cache') { closeProfile(false); openCachePanel(); }
    else if (a === 'logout') { closeProfile(false); webLogout(); }
    else if (a === 'send') sendWeb();
    else if (a === 'pick-img') { var fip = webEl && webEl.querySelector('.wc-file-in'); if (fip) fip.click(); }
    else if (a === 'att-x') {
      e.stopPropagation();
      var ak = webEl && webEl._room, aid = t.getAttribute('data-id');
      if (ak && WEB.atts[ak]) { WEB.atts[ak] = WEB.atts[ak].filter(function (x) { return x.id !== aid; }); if (!WEB.atts[ak].length) delete WEB.atts[ak]; renderAtts(); growComposer(); setComposerErr(''); }
    }
    else if (a === 'unre') { WEB.re = null; renderReChip(); }
    else if (a === 'to') {
      e.stopPropagation();
      var rcT = roomCtx();
      if (rcT) { WEB.toOpen = WEB.toOpen === rcT.key ? '' : rcT.key; syncComposer(); }
    }
    else if (a === 'to-pick') {
      e.stopPropagation();
      var rcP = roomCtx();
      if (rcP) { WEB.sel[rcP.key] = t.getAttribute('data-val') || ''; WEB.toOpen = ''; setComposerErr(''); syncComposer(); }
      var tb = webEl && webEl.querySelector('textarea'); if (tb) tb.focus();
    }
    else if (a === 'dest') { e.stopPropagation(); WEB.destOpen = !WEB.destOpen; renderDest(true); }
    else if (a === 'dest-pick') {
      e.stopPropagation();
      WEB.dest = { role: D.role, room: t.getAttribute('data-room') }; WEB.destOpen = false; WEB.pending = null; setComposerErr('');
      syncComposer(); redrawEcho();
      var tb = webEl && webEl.querySelector('textarea'); if (tb) tb.focus();
    }
    else if (a === 'open') { e.stopPropagation(); openChat(t.getAttribute('data-to'), t); }
    else if (a === 'reply') {
      e.stopPropagation();
      WEB.re = { id: t.getAttribute('data-id'), who: t.getAttribute('data-who') || '', snippet: t.getAttribute('data-snip') || '' };
      renderReChip();
      var ta = webEl && webEl.querySelector('textarea'); if (ta) ta.focus();
    }
    else if (a === 'card-opt') {
      e.stopPropagation();
      var cw = t.closest('.wc-choice');
      if (cw) {
        if (cw.getAttribute('data-multi') !== '1') cw.querySelectorAll('.wc-opt.on').forEach(function (o) { if (o !== t) { o.classList.remove('on'); o.setAttribute('aria-pressed', 'false'); } });
        var won = !t.classList.contains('on');
        t.classList.toggle('on', won); t.setAttribute('aria-pressed', won ? 'true' : 'false');
      }
    }
    else if (a === 'card-submit') {
      e.stopPropagation();
      var cw2 = t.closest('.wc-choice');
      if (cw2) {
        var pk = [];
        cw2.querySelectorAll('.wc-opt.on').forEach(function (o) { pk.push(o.getAttribute('data-opt') || ''); });
        if (!pk.length) { webToast('先选一个选项'); }
        else {
          t.disabled = true;
          cardPost(t.getAttribute('data-room'), t.getAttribute('data-card'), t.getAttribute('data-key'), [{ question: t.getAttribute('data-q') || cw2.getAttribute('data-q') || '', ids: pk }]);
        }
      }
    }
    else if (a === 'card-detail') {
      e.stopPropagation();
      var cardEl = t.closest('.rv-msg.k-card');
      var panel = cardEl && cardEl.querySelector('.wc-detail');
      var cid = cardEl && cardEl.getAttribute('data-card-id');
      if (panel && cid) {
        var nowOpen = panel.hasAttribute('hidden');
        if (nowOpen) panel.removeAttribute('hidden'); else panel.setAttribute('hidden', '');
        CARD_OPEN[cid] = nowOpen;
        cardEl.querySelectorAll('[data-web="card-detail"]').forEach(function (b) { b.setAttribute('aria-expanded', nowOpen ? 'true' : 'false'); });
        var mb = cardEl.querySelector('.wc-detail-btn'); if (mb) mb.textContent = nowOpen ? '收起详情' : '查看详情';
      }
    }
    else if (a === 'card-act') {
      e.stopPropagation();
      t.disabled = true;
      cardPost(t.getAttribute('data-room'), t.getAttribute('data-card'), t.getAttribute('data-key'), []);
    }
  }, true);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && document.querySelector('.web-sess.open')) { e.preventDefault(); closeProfile(true); } });
  document.addEventListener('mousedown', function (e) {
    if (!(e.target && e.target.closest && e.target.closest('.web-sess.open'))) closeProfile(false);
    if (WEB.destOpen && !(e.target && e.target.closest && e.target.closest('.wc-dest'))) { WEB.destOpen = false; if (webEl) renderDest(!webEl.querySelector('.wc-dest').hidden); }
    if (WEB.toOpen && !(e.target && e.target.closest && e.target.closest('.wc-pick'))) { WEB.toOpen = ''; syncComposer(); }
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && WEB.destOpen) { WEB.destOpen = false; renderDest(true); }
    if (e.key === 'Escape' && WEB.toOpen) { WEB.toOpen = ''; syncComposer(); }
  });
  // 「对话」按钮 / 「回复」按钮的 HTML (渲染时问一下会话态; 没会话就不画)。
  var webTalkBtn = function (name, cls) {
    return WEB.state === 'authed' && name ? '<button type="button" class="' + cls + '" data-web="open" data-to="' + esc(name) + '" title="与 ' + esc(name) + ' 对话 (在 web 里开一个 1:1 room)">对话</button>' : '';
  };
  // cls / label 缺省 = 头行工具条里那枚小「↩ 回复」; need 行底部的整宽主按钮 (needActHTML) 传自己的。
  var webReplyBtn = function (m, cls, label) {
    if (WEB.state !== 'authed' || !webCan(m.room || D.roomId) || D.mode !== 'room') return '';
    var snip = clipText(String(m.text || '').replace(/\s+/g, ' ').trim(), QUOTE_MAX);   // 与消息顶部引用 chip 同一个上限
    return '<button type="button" class="' + (cls || 'rv-rep') + '" data-web="reply" data-id="' + esc(m.id) + '" data-who="' + esc(m.authorName || '') + '" data-snip="' + esc(snip) + '" title="回复这一条">' + (label || '↩ 回复') + '</button>';
  };
  // 成员向我 need 的那一条 (琥珀、账还开着): 气泡正下方一枚整宽「回复」主按钮, 点了 = 同一条 reply 路径 (带引用进输入框并聚焦)。
  // 只在窄屏 / 触屏显示 (CSS), 宽屏仍是头行 hover 工具条里的小「↩ 回复」。选项 (是 / 否) 不另造快捷发送: 前端只有「回复一条 + 打字」这一种写入能力。
  var needActHTML = function (m) {
    if (needSt(m) !== 'need') return '';
    var b = webReplyBtn(m, 'rv-rep rv-rep-go', '↩ 回复 ' + esc(m.authorName || ''));
    return b ? '<div class="rv-need-act">' + b + '</div>' : '';
  };
  var webInit = function () {
    try { webInitNow(); } catch (e) { if (window.console) console.error('chat: web init', e); }   // web 模块起不来也不能挡住启动
  };
  var webInitNow = function () {
    var head = $('#chathead'), side = $('.side'), sideBody = $('.side-body');
    var mk = function (cls) { var el = document.createElement('div'); el.className = 'web-sess ' + cls; el.hidden = true; return el; };
    if (head) { var a = mk('in-head'); head.appendChild(a); webSlots.push(a); }
    if (side && sideBody) {
      var b = mk('in-side'), sh = $('#side-head');
      if (sh) sh.appendChild(b); else side.insertBefore(b, sideBody);
      webSlots.push(b);
    }
    // 「创建军团」入口: 住在左栏顶行 (side-head) 搜索左侧, 这里不再单独建节点。
    buildComposer();
    // 带码 chatlink: 先抹掉 fragment (成功与否都抹, 不留在地址栏 / 历史里), 再兑换。
    //   #c= = /chat 回执里的码; #l= = bot 发给本人单聊的链接自带的一次性码。
    var m = /(?:^|[#&])([cl])=([^&]+)/.exec(location.hash || ''), code = '', kind = m ? m[1] : '';
    if (m) {
      try { code = decodeURIComponent(m[2]); } catch (e) { code = m[2]; }
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* 忽略 */ }
    }
    var redeem = function () {
      return webCall('POST', 'api/web/login', { code: code }).then(function (r) { return r.body && r.body.ok ? '' : (r.status === 404 ? '' : webReason(r)); });
    };
    // 已登录时不自动兑换: 带码链接可能是别人发来的 (登录 CSRF —— 点开就成了发链接那个人)。
    // #c= 弹框让人确认要不要换身份; #l= (每条出站链接都带) 已登录就静默丢掉 —— 不换身份, 也不每点一条链接弹一次框。
    var first = !code ? Promise.resolve('')
      : refreshMe().then(function (st) { return st === 'authed' ? (kind === 'l' ? '' : confirmReplaceLogin(redeem)) : redeem(); });
    first.then(function (err) {
      return refreshMe().then(function (st) { if (err && st === 'anon') openLoginModal('链接里的凭据没能登录: ' + err + '。请输入 /chat 发来的短码。'); });
    });
    // readonly 也要继续轮询: svr 转不到 daemon (daemon 重启 / reload 的空窗) 时 /api/web/me 也回 404,
    // 不是真的只读部署 —— daemon 回来后要能自己恢复登录态, 不能把页面永久锁死在只读。
    setInterval(function () { if (!document.hidden && (WEB.state === 'readonly' || Date.now() - WEB.meAt > 60000)) refreshMe(); }, 15000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden && (WEB.state === 'readonly' || Date.now() - WEB.meAt > 20000)) refreshMe(); });
  };

  // ── 启动 ───────────────────────────────────────────────────────────
  // 没指定 room 的链接选哪个人当视角: 票据落点那位若是该 room 的成员就用它, 否则 host → 第一个 wizard 成员 → 第一个 human 成员 → 落点本人。
  var pickRoleForRoom = function (roomId, landing) {
    var r = roomById(roomId), ms = (r && r.members) || [];
    var inRoom = ms.some(function (m) { return nodeIdOf(m.who) === landing.id || (landing.uid && m.who.kind === 'wizard' && m.who.id === landing.uid); });
    if (inRoom) return landing.id;
    var first = function (pred) { for (var i = 0; i < ms.length; i++) if (pred(ms[i]) && nodeIdOf(ms[i].who)) return nodeIdOf(ms[i].who); return ''; };
    return (r && r.host && nodeIdOf(r.host)) || first(function (m) { return m.who.kind === 'wizard'; }) || first(function (m) { return m.who.kind === 'human'; }) || landing.id;
  };
  // 启动: URL 的 role (视角) 与 room (选中) 各自解析, 老链接兜底:
  //  · role 形如 room (dm: / adhoc:) → 当 room, role 另选; 有 room 没 role → pickRoleForRoom;
  //  · room 参数缺省 (detail link) → 用票据落点 landingRoom (role 是它的成员才选中); room= 空 → 明确不选。落点只在这里用一次。
  var CACHE_WAIT_MS = 300;
  // 按名片回包落视角 / 选中: 开页时一次; 名片报 unresolved (想看的视角服务端还认不出) 时, 认出来后再落一次 (bootRetry)。
  var bootLand = function (c, role, room, hasRoom) {
    noteRoleAlias(role, c.role.id);
    var landing = { id: c.role.id, uid: c.uid || '' };
    var pick = room ? (role ? c.role.id : pickRoleForRoom(room, landing)) : c.role.id;
    if (!room && !hasRoom && c.landingRoom && roomById(c.landingRoom) && isMemberOf(c.landingRoom, pick)) room = c.landingRoom;
    D.role = pick;
    if (pick === c.role.id) applyCard(c);
    if (room) return goRoom(room);
    if (MROOMS.length) { S.memberRoom = { role: pick, rooms: MROOMS }; S.hlSel = ''; syncHLSideBar(''); }
    return goRole(pick);
  };
  // 链接指的成员刚在别的接入点 (飞书 / 企微) 出生: svr 的名册还没有它, 名片退回了查看者本人 (unresolved)。先照退回的画 (不白等),
  // 隔 BOOT_RETRY_MS 重取名片; 认出来了、且人还没动过视图 (视角 / 选中 room 与开页时落下的一样), 就按认出的那份重新落一次 —— 与点 chatitem 拿到的一致。
  var BOOT_RETRY_MS = 1500, BOOT_RETRY_MAX = 8;
  var viewSeat = function () { return D.mode + '|' + D.role + '|' + D.roomId; };
  var bootRetry = function (role, room, hasRoom, n, seat) {
    seat = seat || viewSeat();
    setTimeout(function () {
      if (viewSeat() !== seat) return;   // 人点过别处: 不再替他改视图
      api('api/wizard', { role: role, card: '1' }).then(function (c) {
        if (!c || !c.ok || !c.role || !c.role.id || viewSeat() !== seat) return;
        if (c.unresolved) { if (n + 1 < BOOT_RETRY_MAX) bootRetry(role, room, hasRoom, n + 1, seat); return; }
        bootLand(c, role, room, hasRoom);
      }).catch(function () { /* 下一次开页再说 */ });
    }, BOOT_RETRY_MS);
  };
  var bootMain = function () {
    var role = ROLE, room = ROOM, hasRoom = qs.has('room');
    if (/^(dm|adhoc):/.test(role)) { room = role; hasRoom = true; role = ''; }
    // 名片不依赖世界: 与 /api/world 同时发 (服务端忙时两个各要几秒, 串着等就是相加)。
    var cardP = TOKEN ? api('api/wizard', { role: role, card: '1' }) : null;
    if (cardP) cardP.catch(function () { /* 下面的 .catch 兜底 */ });
    // 先等本地快照 (最多 CACHE_WAIT_MS): 读到了列表当场画出来, 世界请求还能带上快照的 etag / have, 没变就只回一句 unchanged。
    var cached = cacheBoot(ROLE || '');
    var capped = new Promise(function (res) { setTimeout(res, CACHE_WAIT_MS); });
    // 快照画出来了就不等网络的世界: 落点 / 视角按快照里的 room 先定, 名片与 room 照常取新鲜的 (世界在后台对账)。
    return Promise.race([cached, capped]).then(function (hit) { var w = loadWorld(); return hit === true ? null : w; }).then(function () {
      if (!TOKEN) {   // 没有票据取不到名片: 照旧按 URL 直开
        if (room) return goRoom(room);
        if (role) { if (MROOMS.length) { S.memberRoom = { role: role, rooms: MROOMS }; S.hlSel = ''; syncHLSideBar(''); } return goRole(role); }
        return showFirstRoom();
      }
      return cardP.then(function (c) {
        if (!c.ok || !c.role || !c.role.id) { if (room) return goRoom(room); return showFirstRoom(); }
        var q = bootLand(c, role, room, hasRoom);
        if (c.unresolved) bootRetry(role, room, hasRoom, 0);
        return q;
      }).catch(function () { return showFirstRoom(); });
    });
  };
  var boot = function () {
    return bootMain().then(function () { if (BOOT_HASH === '#stats' || BOOT_HASH === '#me' || BOOT_HASH === '#graph') { setReading(true); setPane(BOOT_HASH.slice(1)); } })
      .then(function () { WEB.booted = true; webRedraw(); }, function (e) { WEB.booted = true; throw e; });
  };
  var showFirstRoom = function () {
      var first = (W.rooms || [])[0];
      if (first) { D.role = pickRoleForRoom(first.id, { id: '', uid: '' }); return loadRoom(first.id); }
      inner.innerHTML = '<div class="rv-none">还没有 room —— 说一句话, 或者在群里 .name 点名一个成员。</div>';
  };
  // ── 前端资源热更新: 改样式 / chat.js 后开着的老页面不用手动刷新 ──────────────
  // 服务端 /chat/assets 给 app.css / app.js 当前 ETag (文件 mtime / 内容哈希)。每 2s 轮询:
  //  · css 变 (web/chat.css 或 build 后的 detail-render 样式): 换 <link> 热加载新样式, 不丢页面状态;
  //  · js 变 (web/chat.js): 不自动整页 reload —— 成员在主 checkout 里连着改 chat.js 时每次保存都会让所有开着的页面刷掉
  //    (人多次要求别刷新); 新 ETag 连续 JS_SETTLE_MS 不再变才算「新版本」, 然后右上角挂一枚「前端已更新 · 点此刷新」, 人点了才 reload。
  //    ETag 又变回页面载入时那一版 (改了又撤) 就收起。
  var JS_SETTLE_MS = 30000;
  var ASSET = { css: '', js: '', pend: '', pendAt: 0, bar: null, busy: false, link: document.querySelector('link[rel="stylesheet"][href*="chat/app.css"]') };
  var showAssetBar = function (on) {
    if (on && !ASSET.bar) {
      var b = ASSET.bar = document.createElement('button');
      b.type = 'button'; b.className = 'asset-bar'; b.textContent = '前端已更新 · 点此刷新';
      b.onclick = function () { location.reload(); };
      document.body.appendChild(b);
    }
    if (ASSET.bar) ASSET.bar.classList.toggle('on', on);
  };
  var relinkCSS = function (etag) {
    var oldLink = ASSET.link;
    if (!oldLink || !oldLink.parentNode) return;
    var next = document.createElement('link');
    next.rel = 'stylesheet';
    next.href = 'chat/app.css?v=' + encodeURIComponent(etag);
    next.onload = function () {
      if (oldLink.parentNode) oldLink.parentNode.removeChild(oldLink);
      ASSET.link = next;
    };
    next.onerror = function () { if (next.parentNode) next.parentNode.removeChild(next); };
    oldLink.parentNode.insertBefore(next, oldLink.nextSibling);
  };
  var checkAssets = function () {
    if (document.hidden || ASSET.busy) return;
    ASSET.busy = true;
    fetch('chat/assets', { cache: 'no-store' }).then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (j) {
      if (!j || !j.ok) return;
      if (!ASSET.css || !ASSET.js) { ASSET.css = j.css; ASSET.js = j.js; return; }
      var cssChanged = j.css !== ASSET.css, stale = j.js !== ASSET.js;
      ASSET.css = j.css;   // ASSET.js 留着页面载入时那一版: 比的是「跑着的脚本」与服务端, 不是相邻两拍
      if (cssChanged) relinkCSS(j.css);
      if (!stale) ASSET.pend = '';
      else if (j.js !== ASSET.pend) { ASSET.pend = j.js; ASSET.pendAt = Date.now(); }   // 又变了一次: 防抖重新计时
      var barOn = !!(ASSET.bar && ASSET.bar.classList.contains('on'));
      showAssetBar(stale && (barOn || Date.now() - ASSET.pendAt >= JS_SETTLE_MS));
    }).catch(function () { /* 离线 / 老部署没有这个路由: 静静等下一拍 */ })
      .then(function () { ASSET.busy = false; });
  };
  setInterval(checkAssets, 2000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) checkAssets(); });
  // ── 图片页内预览 (M-23): 点击消息 / 附件图片弹页内 dialog。
  // 手势: 双指捏合缩放 (锚在两指中点) · 放大后单指平移 · 未放大时竖向拖动 → 下滑 / 上滑够远关闭, 随拖动渐隐遮罩 ·
  // 轻点: 放大态回到适配、否则关闭 · 桌面滚轮缩放。关闭入口 (轻点 / ✕ / Esc / 系统返回) 窄屏下共用返回栈的一格
  // ({k:'img'} + 一条浏览器历史, 与 6c1db460 的抽屉同做法): 系统返回只关灯箱, 不把页面带出聊天。
  // 纯数学 (钳位 / 捏合) 拆在 imgClampG / imgPinchG, 不碰 DOM。
  var IMG_MAX = 6, IMG_DISMISS = 110;
  // g = {s, x, y}: 缩放 + 平移 (相对舞台中心); W×H 舞台, w×h 图在 s=1 时的显示尺寸。放大后图比舞台小的那一轴锁在中心。
  var imgClampG = function (g, W, H, w, h) {
    var mx = Math.max(0, (w * g.s - W) / 2), my = Math.max(0, (h * g.s - H) / 2);
    return { s: g.s, x: Math.min(mx, Math.max(-mx, g.x)), y: Math.min(my, Math.max(-my, g.y)) };
  };
  // 捏合: 起手时两指中点 m0 下的那个图上点, 在两指距离 / 中点变成 d / m 之后仍在中点下。
  var imgPinchG = function (base, d0, m0, d, m) {
    var s = Math.min(IMG_MAX, Math.max(1, base.s * (d / (d0 || 1))));
    var cx = (m0.x - base.x) / base.s, cy = (m0.y - base.y) / base.s;
    return { s: s, x: m.x - cx * s, y: m.y - cy * s };
  };
  var imgDlg = null, imgHist = false, imgClosing = false;
  var imgInit = function () {
    imgDlg = document.createElement('dialog');
    imgDlg.className = 'img-dlg';
    imgDlg.setAttribute('aria-label', '图片预览');
    imgDlg.innerHTML = '<div class="img-dlg-wrap"><button type="button" class="img-dlg-x" aria-label="关闭预览">✕</button>' +
      '<img class="img-dlg-img" alt="" draggable="false"></div>';
    document.body.appendChild(imgDlg);
    var stage = imgDlg.querySelector('.img-dlg-wrap'), im = imgDlg.querySelector('.img-dlg-img');
    var g = { s: 1, x: 0, y: 0 }, pts = {}, n = 0, gest = null;
    var paint = function (anim, fade) {
      im.style.transition = anim ? 'transform .2s ease' : 'none';
      im.style.transform = 'translate3d(' + g.x + 'px,' + g.y + 'px,0) scale(' + g.s + ')';
      imgDlg.style.setProperty('--bd', String(.72 * (1 - (fade || 0))));
    };
    var box = function () { var r = stage.getBoundingClientRect(); return { W: r.width, H: r.height, w: im.offsetWidth, h: im.offsetHeight, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; };
    var clampTo = function () { var b = box(); g = g.s > 1 ? imgClampG(g, b.W, b.H, b.w, b.h) : { s: 1, x: 0, y: 0 }; };
    var rel = function (p, b) { return { x: p.x - b.cx, y: p.y - b.cy }; };
    var two = function () { var ids = Object.keys(pts), a = pts[ids[0]], c = pts[ids[1]]; return { d: Math.hypot(a.x - c.x, a.y - c.y), m: { x: (a.x + c.x) / 2, y: (a.y + c.y) / 2 } }; };
    // 用户要关: 窄屏有历史格就退一格 (popstate 收尾), 否则直接关。imgClosing 防连点退两格。
    var requestClose = function () {
      if (imgHist) { if (!imgClosing) { imgClosing = true; history.back(); } return; }
      if (imgDlg.open) imgDlg.close ? imgDlg.close() : imgDlg.removeAttribute('open');
    };
    imgDlg.requestClose = requestClose;
    imgDlg.reset = function () { g = { s: 1, x: 0, y: 0 }; pts = {}; n = 0; gest = null; paint(false, 0); };
    var rebase = function (id) { var b = box(); gest = { mode: 'pan', sx: pts[id].x, sy: pts[id].y, bx: g.x, by: g.y, t: Date.now(), moved: true, b: b }; };
    stage.addEventListener('pointerdown', function (e) {
      if (e.target.closest && e.target.closest('.img-dlg-x')) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY }; n++;
      try { stage.setPointerCapture(e.pointerId); } catch (x) { /* 忽略 */ }
      var b = box();
      if (n === 1) gest = { mode: null, sx: e.clientX, sy: e.clientY, bx: g.x, by: g.y, t: Date.now(), moved: false, b: b };
      else if (n === 2) { var t = two(); gest = { mode: 'pinch', d0: t.d, m0: rel(t.m, b), base: { s: g.s, x: g.x, y: g.y }, moved: true, b: b }; }
    });
    stage.addEventListener('pointermove', function (e) {
      if (!pts[e.pointerId] || !gest) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      if (gest.mode === 'pinch' && n >= 2) { var t = two(); g = imgPinchG(gest.base, gest.d0, gest.m0, t.d, rel(t.m, gest.b)); var b = gest.b; g = g.s > 1 ? imgClampG(g, b.W, b.H, b.w, b.h) : { s: 1, x: 0, y: 0 }; paint(false, 0); return; }
      if (n !== 1) return;
      var dx = e.clientX - gest.sx, dy = e.clientY - gest.sy;
      if (!gest.mode && Math.hypot(dx, dy) > 10) { gest.moved = true; gest.mode = g.s > 1 ? 'pan' : (Math.abs(dy) > Math.abs(dx) ? 'drag' : 'none'); }
      if (gest.mode === 'pan') { g = { s: g.s, x: gest.bx + dx, y: gest.by + dy }; clampTo(); paint(false, 0); }
      else if (gest.mode === 'drag') { g = { s: 1, x: 0, y: dy }; paint(false, Math.min(1, Math.abs(dy) / 320)); }
    });
    var up = function (e) {
      if (!pts[e.pointerId]) return;
      delete pts[e.pointerId]; n = Object.keys(pts).length;
      if (!gest) return;
      if (n === 1 && gest.mode === 'pinch') { rebase(Object.keys(pts)[0]); if (g.s < 1.02) { g = { s: 1, x: 0, y: 0 }; paint(true, 0); } return; }
      if (n > 0) return;
      var m = gest.mode, tap = !gest.moved && Date.now() - gest.t < 500; gest = null;
      if (m === 'drag') { if (Math.abs(g.y) > IMG_DISMISS) requestClose(); else { g = { s: 1, x: 0, y: 0 }; paint(true, 0); } return; }
      if (m === 'pinch') { if (g.s < 1.02) g = { s: 1, x: 0, y: 0 }; paint(true, 0); return; }
      if (tap) { if (g.s > 1) { g = { s: 1, x: 0, y: 0 }; paint(true, 0); } else requestClose(); }
    };
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', function (e) { up(e); gest = null; g = g.s > 1 ? g : { s: 1, x: 0, y: 0 }; paint(true, 0); });
    stage.addEventListener('wheel', function (e) {
      e.preventDefault();
      var b = box(), m = rel({ x: e.clientX, y: e.clientY }, b);
      g = imgPinchG({ s: g.s, x: g.x, y: g.y }, 1, m, Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .002)), m);
      clampTo(); paint(false, 0);
    }, { passive: false });
    imgDlg.querySelector('.img-dlg-x').addEventListener('click', requestClose);
    // 原生 Esc / Android 返回 (close watcher) 先发 cancel: 拦下来走同一条关闭路径, 返回栈才对得上。
    imgDlg.addEventListener('cancel', function (e) { e.preventDefault(); requestClose(); });
    // 任何路径关掉后: 清图; 历史格若还在 (原生关闭没走 requestClose) 就退掉 —— popstate 里弹栈收尾、不再重复关。
    imgDlg.addEventListener('close', function () { im.removeAttribute('src'); imgDlg.reset(); if (imgHist) history.back(); });
  };
  // popstate 收尾 (系统返回 / history.back): 历史格已经没了, 只管把灯箱关上。
  var closeImgViewer = function () {
    imgHist = false; imgClosing = false;
    if (imgDlg && imgDlg.open) imgDlg.close ? imgDlg.close() : imgDlg.removeAttribute('open');
  };
  var openImageViewer = function (src, alt) {
    if (!src) return;
    if (!imgDlg) imgInit();
    imgDlg.reset();
    var im = imgDlg.querySelector('.img-dlg-img');
    im.src = src; im.alt = alt || '图片';
    if (imgDlg.showModal) imgDlg.showModal(); else imgDlg.setAttribute('open', '');
    if (!imgHist && narrow()) { imgHist = true; S.stack.push({ k: 'img' }); history.pushState({ nav: S.stack.length, img: 1 }, '', location.href); }
  };
  // error 不冒泡: 捕获阶段接。登记失败地址, 并把眼前这个框换成「无法加载」条。
  document.addEventListener('error', function (e) {
    var t = e.target, a = t && t.matches && t.matches('img.rv-img') ? t.closest('a.rv-imgw') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    BAD_IMG[href] = 1;
    var bad = document.createElement('span');
    bad.className = 'rv-imgw bad'; bad.title = t.title || '';
    bad.textContent = '🖼 ' + (t.alt || '图片') + ' · 无法加载';
    a.replaceWith(bad);
  }, true);
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var a = t.closest('a.rv-imgw');
    if (a) {
      e.preventDefault();
      var aimg = a.querySelector('img.rv-img');
      openImageViewer(aimg ? aimg.currentSrc || aimg.src || a.getAttribute('href') : a.getAttribute('href'), aimg ? aimg.alt : '');
      return;
    }
    var im = t.closest('.rv-msg img, .rv-bub img, .md-body img');
    if (im && !im.closest('.rv-quote, .wm-card')) {
      e.preventDefault();
      openImageViewer(im.currentSrc || im.src, im.alt);
    }
  });

  webInit();
  boot();
  checkAssets();
})();
