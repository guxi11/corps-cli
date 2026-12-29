// 验收证据核验: done 交代里点名的 commit / ARTIFACT 路径, 到底在不在。
// 抽取复用 duty-title.closeBrief (「抓不到就是空, 不猜」): 正则漏抽 = 放行, 不会误拦。
// 判定本身是纯函数 (探针注入); 真正查 git / 磁盘的探针在 daemon/evidence-probe.ts —— judge 保持纯, 这里在 judge 之前跑。
import { closeBrief } from "./duty-title.js";

export type EvidenceMode = "off" | "warn" | "block";

/** 逃生口: 正文里写 `evidence:skip` (别仓 / 远端 commit、已删的临时产物) 就不核。 */
export const EVIDENCE_SKIP = /\bevidence\s*[:：]\s*skip\b/i;

/** 一次交代最多核这么多条, 防一段贴了几百个 sha 的日志拖住路由。 */
export const EVIDENCE_MAX_CLAIMS = 20;

export interface EvidenceProbe {
  /** sha 在处理人 workspace 的仓里是不是一个 commit; 仓不存在 / git 不可用 = false (查不到只算 unverified, 不算错)。 */
  commit: (sha: string) => Promise<boolean>;
  /** ARTIFACT 路径存不存在 (相对路径按处理人 workspace 解)。 */
  path: (p: string) => Promise<boolean>;
}

export interface EvidenceVerdict {
  /** 查无的条目, 每条一个可读标签: `commit abc1234` / `ARTIFACT docs/x.md`。空 = 全部核到 (或根本没点名证据)。 */
  unverified: string[];
  /** 正文带了 evidence:skip, 整条没核。 */
  skipped: boolean;
  /** 实际核了几条 (含超过上限被截掉的不计)。 */
  checked: number;
}

export const verifyEvidence = async (text: string, probe: EvidenceProbe): Promise<EvidenceVerdict> => {
  if (EVIDENCE_SKIP.test(text)) return { unverified: [], skipped: true, checked: 0 };
  const b = closeBrief(text);
  const claims = [
    ...b.commits.map((c) => ({ label: "commit " + c, run: () => probe.commit(c) })),
    ...b.artifacts.map((a) => ({ label: "ARTIFACT " + a, run: () => probe.path(a) })),
  ].slice(0, EVIDENCE_MAX_CLAIMS);
  // 探针自己抛错 = 查不到, 同样记 unverified (宁可多标一个, 不让核验把交代拦在门外)。
  const found = await Promise.all(claims.map((c) => c.run().catch(() => false)));
  return { unverified: claims.filter((_, i) => !found[i]).map((c) => c.label), skipped: false, checked: claims.length };
};

/** block 模式的 409 理由: 点名哪个查无, 怎么补。 */
export const evidenceRefusal = (unverified: readonly string[]): string =>
  "交代里点名的证据核不到: " + unverified.join("、")
  + " —— 补上真实的 commit sha / ARTIFACT 路径; 证据确实不在本机 (别仓 / 远端) 就在正文里写一行 `evidence:skip`; 活没做成请改 canceled。";
