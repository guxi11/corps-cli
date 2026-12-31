// dom 测试读 / 改 rolepage 的 IndexedDB 缓存 (web/chat.js 的 IDB 层: 库 corps.web, 表 kv, 键 `<类别>|<来源>|<登录人>[|<视角>]`)。
// 库还不存在时不替页面建 (open 不带版本会建出一个没有表的 v1, 页面自己的升级就跑不到了)。
const inPage = (op, prefix, arg) => new Promise((res) => {
  const rq = indexedDB.open("corps.web");
  rq.onupgradeneeded = () => rq.transaction.abort();
  rq.onerror = () => res(op === "all" ? [] : null);
  rq.onsuccess = () => {
    const db = rq.result;
    if (!db.objectStoreNames.contains("kv")) { db.close(); res(op === "all" ? [] : null); return; }
    const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
    const t = db.transaction("kv", op === "patch" || op === "del" ? "readwrite" : "readonly");
    const st = t.objectStore("kv");
    const out = [];
    const cur = st.openCursor(range);
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      if (op === "patch") c.update(new Function("v", arg)(c.value));
      if (op === "del") c.delete();
      out.push({ key: c.key, value: c.value });
      c.continue();
    };
    t.oncomplete = () => { db.close(); res(op === "first" ? (out[0] ? out[0].value : null) : out); };
    t.onabort = () => { db.close(); res(op === "all" ? [] : null); };
  };
});

/** 第一份键以 prefix 开头的快照值 (没有 = null)。prefix 如 "tree|" / "detail|" / "world|"。 */
export const idbFirst = (page, prefix) => page.evaluate(([f, p]) => new Function("return " + f)()("first", p), [inPage.toString(), prefix]);
/** 改写所有键以 prefix 开头的值: body 是 `v => 新值` 的函数体 (参数名 v)。 */
export const idbPatch = (page, prefix, body) => page.evaluate(([f, p, b]) => new Function("return " + f)()("patch", p, b), [inPage.toString(), prefix, body]);
/** 删掉所有键以 prefix 开头的快照 ("" = 全部)。 */
export const idbDel = (page, prefix) => page.evaluate(([f, p]) => new Function("return " + f)()("del", p), [inPage.toString(), prefix]);
/** 轮询直到 fn() 为真 (写盘有合并窗口, 不是同步的)。 */
export const until = async (fn, ms = 5000, step = 100) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) return v;
    await new Promise((r) => setTimeout(r, step));
  }
};
