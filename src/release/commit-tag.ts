import { execFileSync } from "node:child_process";
import { validReleaseTagName } from "./tag-name.js";

/** The tag of a commit, shown next to its hash (#1122). Read from the local repository only: never a call to GitHub. */
const FULL = /^[0-9a-f]{40}$/;

/** The tag that points exactly at `commit` in the repository in `dir`; undefined when there is none or git fails. Never throws. */
export function tagOfCommit(dir: string, commit: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (!FULL.test(commit)) return undefined;
  try {
    const out = execFileSync("git", ["describe", "--exact-match", "--tags", commit], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
    return validReleaseTagName(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

/** The tags of some commits: only the commits that have one are in the answer. */
export function tagsOfCommits(dir: string, commits: (string | undefined)[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of new Set(commits)) {
    const t = c ? tagOfCommit(dir, c) : undefined;
    if (c && t) out[c] = t;
  }
  return out;
}

/** "release-2026-12-02 (abc1234)" for a tagged commit, the short hash alone otherwise. */
export function versionLabel(commit: string, tag?: string): string {
  const short = commit.slice(0, 7);
  return tag ? `${tag} (${short})` : short;
}
