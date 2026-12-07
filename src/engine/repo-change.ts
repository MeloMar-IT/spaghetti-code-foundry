import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoAccess } from "../auth/repos.js";
import type { Config } from "../config.js";
import { makeRedactor, redactText } from "../credentials/redact.js";
import { guardedPath } from "../queue/owner-change.js";
import { appTokenAccess, ghConfigDir, removeGhConfigDir, repoTokenEnv } from "./repo-access.js";
import { nextConfigIndex, noMachineSignIn } from "./isolation.js";

/**
 * The git side of a one-off repository change (#952): a fresh clone in a temporary folder, the allowed commands (already
 * checked, given to git as words), one commit and one plain push. No shell, no hooks, no code of the repository, never
 * a force push. The folder is removed by `dispose`.
 */

const NETWORK_MS = 5 * 60_000;
const LOCAL_MS = 60_000;
export const CHANGED_FILES_MAX = 100;

export class RepoChangeError extends Error {}

export interface ChangeAccess {
  /** What `gh repo clone` is given. */
  from: string;
  env: Record<string, string | undefined>;
  secrets: string[];
  dispose(): void;
}

/**
 * The sign-in of the change: the stored token or app of the watcher's repository, or the server's own login (a watcher of
 * config.yaml, or an admin's repository set to it). Never another repository's, never the server's in place of a stored one.
 */
export async function changeAccess(config: Config, repo: string, owner: string | undefined): Promise<ChangeAccess> {
  if (owner === undefined) return { from: repo, env: {}, secrets: [], dispose: () => {} };
  const access = repoAccess(owner, repo, { unlisted: "refuse" });
  if (access.kind === "server") return { from: repo, env: {}, secrets: [], dispose: () => {} };
  let token: { token: string; url: string; username: string };
  if (access.kind === "token") token = access;
  else if (access.kind === "app") {
    const t = await appTokenAccess(access, config, 20_000, { contents: "write" });
    if (!t.ok) throw new RepoChangeError(t.reason);
    token = { token: t.token, url: access.url, username: "x-access-token" };
  } else throw new RepoChangeError(access.kind === "refused" ? access.reason : "this repository signs in with a deploy key, which one press cannot use; run the commands yourself");
  const dir = ghConfigDir();
  const base = noMachineSignIn(config, dir);
  return {
    from: token.url,
    env: { ...base, ...repoTokenEnv({ kind: "token", ...token }, {}, dir) },
    secrets: [token.token],
    dispose: () => removeGhConfigDir(dir),
  };
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

function envOf(over: Record<string, string | undefined>, who?: { name: string; email: string }): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env, ...over };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG"]) env[k] = undefined;
  const n = nextConfigIndex(env);
  const settings = [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ["commit.gpgsign", "false"], ["push.followTags", "false"], ["core.autocrlf", "false"]];
  settings.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${n + i}`] = k;
    env[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  Object.assign(env, { GIT_CONFIG_COUNT: String(n + settings.length), GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" });
  if (who) Object.assign(env, { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email });
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
}

const exec = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number): Promise<Ran> =>
  new Promise((resolve) => {
    execFile(cmd, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? ((e as { code: number }).code) : 1) : 0;
      resolve({ code, out: String(out), err: String(err) });
    });
  });

/** Text of git or of the remote as it may be shown: no token, no control characters, short. */
function plain(text: string, secrets: readonly string[]): string {
  return redactText(makeRedactor([...secrets]).redact(text))
    .replace(/https?:\/\/[^/\s@]+@/g, "https://***@").replace(/[^\P{Cc}\n]/gu, " ").replace(/[ \t]+/g, " ").trim().slice(0, 300);
}

export interface FileChange {
  /** git's letter: A, D, M or T. */
  status: string;
  path: string;
  mode: string;
  oid: string;
}

export interface PreparedChange {
  files: FileChange[];
  /** The commit that was made, not pushed yet. */
  commit(message: string, who: { name: string; email: string }): Promise<string>;
  /** A plain push of that commit; `refused` holds the repository's words. */
  push(sha: string): Promise<{ ok: true } | { ok: false; unknown?: boolean; refused: string }>;
  defaultBranch?: string;
  dispose(): void;
}

/** Clones afresh, checks out the branch and runs the commands in it. Nothing leaves the computer here. */
export async function prepareChange(o: { access: ChangeAccess; branch: string; argv: readonly string[][] }): Promise<PreparedChange> {
  const root = mkdtempSync(join(tmpdir(), "scf-change-"));
  const dir = join(root, "repo");
  const dispose = () => rmSync(root, { recursive: true, force: true });
  const env = envOf(o.access.env);
  const git = (args: string[], timeout = LOCAL_MS, e = env) => exec("git", args, dir, e, timeout);
  const said = (r: Ran) => plain(`${r.err}\n${r.out}`, o.access.secrets);
  try {
    const cloned = await exec(process.env.FACTORY_GH_BIN ?? "gh", ["repo", "clone", o.access.from, dir, "--", "--no-tags"], root, env, NETWORK_MS);
    if (cloned.code !== 0) throw new RepoChangeError(`the repository could not be cloned: ${said(cloned)}`);
    const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    const defaultBranch = head.code === 0 ? head.out.trim().replace(/^origin\//, "") : undefined;
    if ((await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${o.branch}`])).code !== 0) throw new RepoChangeError(`there is no branch \`${o.branch}\` in the repository`);
    const out = await git(["checkout", "-q", "-B", o.branch, `refs/remotes/origin/${o.branch}`]);
    if (out.code !== 0) throw new RepoChangeError(`the branch could not be checked out: ${said(out)}`);
    for (const argv of o.argv) {
      const r = await git([...argv]);
      if (r.code !== 0) throw new RepoChangeError(`\`git ${argv.join(" ")}\` failed: ${said(r)}`);
    }
    const raw = await git(["diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", "HEAD"]);
    if (raw.code !== 0) throw new RepoChangeError("the change could not be read");
    const parts = raw.out.split("\0");
    const files: FileChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      // old mode, new mode, old id, new id, letter: the old ones tell which file a removal takes away
      const [oldMode = "", mode = "", oldOid = "", oid = "", status = ""] = parts[i]!.slice(1).split(" ");
      files.push({ status, path: parts[i + 1]!, mode: `${oldMode} ${mode}`, oid: `${oldOid} ${oid}` });
    }
    if (!files.length) throw new RepoChangeError("the commands change nothing on this branch; maybe it was done already");
    if (files.length > CHANGED_FILES_MAX) throw new RepoChangeError(`the commands change more than ${CHANGED_FILES_MAX} files, so they cannot all be shown`);
    // a folder in a command, or a move into one, can reach what no command may name
    if (files.some((f) => guardedPath(f.path))) throw new RepoChangeError("the commands would change files that hold checks, hooks, rules or agent settings; do that yourself");
    return {
      files,
      ...(defaultBranch ? { defaultBranch } : {}),
      dispose,
      async commit(message, who) {
        const r = await git(["commit", "-q", "-m", message], LOCAL_MS, envOf(o.access.env, who));
        if (r.code !== 0) throw new RepoChangeError(`the commit failed: ${said(r)}`);
        return (await git(["rev-parse", "HEAD"])).out.trim();
      },
      async push(sha) {
        const r = await git(["push", "--porcelain", "--recurse-submodules=no", "origin", `${sha}:refs/heads/${o.branch}`], NETWORK_MS);
        if (r.code === 0) return { ok: true };
        // a push can fail after the remote took it: the remote says what it holds
        const at = await git(["ls-remote", "origin", `refs/heads/${o.branch}`], LOCAL_MS);
        if (at.code === 0 && at.out.startsWith(sha)) return { ok: true };
        const lines = `${r.out}\n${r.err}`.split("\n").filter((l) => /^(?:remote:|!|error:|fatal:)/.test(l));
        return { ok: false, ...(at.code === 0 ? {} : { unknown: true }), refused: plain(lines.join("\n") || r.err, o.access.secrets) };
      },
    };
  } catch (e) {
    dispose();
    throw e;
  }
}
