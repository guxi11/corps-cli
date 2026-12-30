// 四个固定剧本 (docs/design/charter-slimming.md §5.2): 注入 = 按 room-hub 渲染格式手写的账本行,
// 判定只看桩记录的工具调用 (calls = [{tool, args}]), 机械可判。
const ledger = (room, rows, owe) =>
  `<pasted_content>\n${room}\n${rows.join("\n")}\n${owe}\n</pasted_content>`;

const replies = (calls) => calls.filter((c) => c.tool === "chat_reply");
const idsOf = (re) => (Array.isArray(re) ? re : re === undefined ? [] : [re]);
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
];
