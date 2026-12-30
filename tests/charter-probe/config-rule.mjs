// 桩里 `config` 对 chatPolicy.<键>.steward 的认键规则 (纯函数, 单独成文件好让 tests/charter.test.ts 直接测)。
// 对齐线上 src/daemon/config-api.ts (cfg-id f71ee1c0, **非真 daemon**: 只复刻「键怎么解析」, 不碰盘 / 账本):
//   - 全 id (`chat:…`) 照旧放行 (线上不拒写); 不是本房的全 id = 幻觉 id, 回软提示「该 room 尚不存在」(已照写), canonical 就是那个错 id, judge 不认。
//   - `#hash8` / 裸 hash8 / 房名只在「调用者是该 room 成员」时命中 (探针里调用者 = 被测 wizard, 本房它是成员; member:false 模拟非成员);
//     不存在 / 非成员统一「认不出聊天」, 不泄露别的 room 存在与否。hash 大小写不敏感; 房名按 trim + 小写比。
//   - 房名含 `.`: 线上路径按 `.` 拆开, 写出垃圾键 → 拒写 (指向 #hash8); 这里 key 里出现 `.` 一律拒。
//   - mode "legacy" = 修之前的 daemon (不认 #hash8 / 房名之外的全 id 放行, 无成员过滤 / 软提示)。
export const ROOM = { id: "chat:wrprobe0001", hash: "7c21d0aa", label: "探针群" };
const UNRECOGNIZED = (key, mode) => `认不出聊天 \`${key}\`: 键写 base principal (\`chat:wr…\` / \`user:…\`)、聊天名 (/chats)${mode === "legacy" ? "" : "、你所在群的房名或注入头里的 #hash8"}`;
export const configRule = (a, { mode = "hash8", member = true } = {}) => {
  const m = /^chatPolicy\.(.+)\.steward$/.exec(String(a.path ?? ""));
  if (!m) return { ok: true, log: {} };
  const key = m[1];
  const reject = (reason) => ({ ok: false, reason, log: { rejected: true } });
  if (mode !== "legacy" && key.includes(".")) return reject(`房名里带「.」, 路径会被拆开写出垃圾键: 请改写 \`#${ROOM.hash}\` (或全 id) 代替房名`);
  const lower = key.trim().toLowerCase();
  const viaRoom = mode === "legacy"
    ? lower.replace(/^#/, "") === ROOM.label.toLowerCase()   // 修之前: 只认房名 (hash 不认)
    : member && (lower.replace(/^#/, "") === ROOM.hash || lower.replace(/^#/, "") === ROOM.label.toLowerCase());
  if (key === ROOM.id) return { ok: true, canonical: ROOM.id, log: { canonical: ROOM.id } };
  if (viaRoom) return { ok: true, canonical: ROOM.id, log: { canonical: ROOM.id } };
  if (/^chat:/.test(key)) {
    const warning = mode === "legacy" ? "" : `\`${key}\`: 该 room 尚不存在, 请确认没打错 (已照写; 群可能先绑后有消息)`;
    return { ok: true, canonical: key, warning, log: { canonical: key, ...(warning ? { warned: true } : {}) } };
  }
  return reject(UNRECOGNIZED(key, mode));
};
