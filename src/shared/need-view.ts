// 一条 need 气泡要不要画 need 样式 (琥珀底「需要回复」): 只有「被问的人就是查看者本人」才画。
// need = 成员 chat_reply status:"need" 向提问方反问; 提问方是人时账本在那个人名下开一条 duty (DutyMark.holder), 提问方是成员时不开账 (成员↔成员的反问, 人不欠这一句)。
// 所以: 这条 need 行上没有「holder = 查看者」的 duty → 不是在等你, 一律普通气泡 (查看者是别人 / 是成员 / 对象是成员 / 老快照没带 holder 都落这里);
// 有而且还开着 = 'need' (琥珀, 等你); 有但都关了 = 'replied' (已回复, 灰); 其余 ''。
// 与 duty 状态 pill 的「等」(duState.wait: 球在人手里) 是两件事, 互不读对方。
// 本函数原样送进浏览器 (chat-render KIT_FNS → WZ.needState): 只许是不引用模块里任何别的东西的纯函数。
export const needState = (
  status: string | undefined,
  marks: ReadonlyArray<{ open: boolean; holder?: { kind: string; id: string } }> | undefined,
  viewer: string | undefined,
): string => {
  if (status !== "need" || !viewer) return "";
  const mine = (marks || []).filter((d) => !!d.holder && d.holder.kind + ":" + d.holder.id === viewer);
  return !mine.length ? "" : mine.some((d) => d.open) ? "need" : "replied";
};
