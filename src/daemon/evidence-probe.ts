// verifyEvidence 的真探针: git cat-file -e 核 commit, access 核路径, 都在处理人的 workspace 里。
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { augmentedPath } from "../shared/exec-path.js";
import { expandHome } from "../shared/paths.js";
import type { EvidenceProbe } from "../shared/evidence.js";

const GIT_TIMEOUT_MS = 3000;

const gitHas = (cwd: string, sha: string): Promise<boolean> =>
  new Promise((done) => {
    // sha 只会是 closeBrief 抽出的十六进制; `^{commit}` 排除同名的 blob / tree。
    execFile("git", ["-C", cwd, "cat-file", "-e", sha + "^{commit}"],
      { timeout: GIT_TIMEOUT_MS, env: { ...process.env, PATH: augmentedPath(process.env.PATH) } },
      (err) => done(!err));
  });

// expandHome 对相对路径也会按 daemon 的 cwd 归一, 所以只给 `~` 开头的用它; 其余相对路径按处理人 workspace 解。
const fullPath = (cwd: string, p: string): string => (p.startsWith("~") ? expandHome(p) : resolve(cwd, p));
const pathHas = (cwd: string, p: string): Promise<boolean> => access(fullPath(cwd, p)).then(() => true, () => false);

/** cwd 为空 (认不出处理人的 workspace) = 一律查不到。 */
export const evidenceProbeIn = (cwd: string | undefined): EvidenceProbe => ({
  commit: (sha) => (cwd ? gitHas(cwd, sha) : Promise.resolve(false)),
  path: (p) => (cwd || isAbsolute(p) || p.startsWith("~") ? pathHas(cwd ?? "/", p) : Promise.resolve(false)),
});
