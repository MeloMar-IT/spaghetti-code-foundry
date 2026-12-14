import { randomBytes } from "node:crypto";
import { constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { PullRequestIdentitySchema, type PullRequestIdentity } from "../evidence/identity.js";
import { containerGit } from "../containers/run-git.js";
import type { StepContainer } from "../containers/run-steps.js";
import type { GitOutcome } from "./local-git.js";
import { SAFE_OPTIONS } from "./diff.js";
import { ownDir } from "./os-sandbox.js";
import { storeFor } from "../stories/store.js";
import type { ExecResult } from "./repo-broker.js";
import type { RepoRequest } from "./repo-request.js";

/**
 * The repository broker of a run container (#1472). `branch`, `status` and `commit` run in the container. A `push` comes as a bundle the
 * container makes in its results folder; the server copies it (never following a link), verifies and fetches it in a fresh bare
 * repository of its own, and pushes from there with the run's token. The workspace's `.git` is never opened on the server.
 */

/** The folder in the run folder where the broker makes its scratch repositories. */
export const BROKER_GIT_DIR = "repo-broker";
/** GitHub's own limit for a push. */
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;
export const CONTAINER_NO_CLONE_FETCH = "in a run container, clone and fetch are not done by the broker: the container clones and fetches itself";
/** Where the container sees its results folder. */
const CONTAINER_RESULTS = "/scf/results";
const BUNDLE_NAME = /^scf-push-[0-9a-f]{32}\.bundle$/;
const CHUNK = 1024 * 1024;

export type CopyResult = { ok: true; bytes: number } | { ok: false; why: string };

const REFUSED = "the bundle was refused";

/**
 * Copies a bundle the container made into a file of the server. The name must be ours, the results folder must be the run's own,
 * the file must be a plain file with one link, and it is opened without following a link (and without waiting on a pipe).
 * Async, in chunks, bounded by `maxBytes`, by the signal and by `deadline` (a clock reading; checked before every chunk).
 * Never throws; a refused, cancelled, late or failed copy leaves no `dest`.
 */
export async function copyBundle(resultsDir: string, runDir: string, name: string, dest: string, o: { maxBytes: number; deadline: number; signal?: AbortSignal; now?: () => number }): Promise<CopyResult> {
  const clock = o.now ?? Date.now;
  const refuse = (why: string): CopyResult => ({ ok: false, why: `${REFUSED} (${why})` });
  if (!BUNDLE_NAME.test(name)) return refuse("the name is not ours");
  let src: Awaited<ReturnType<typeof open>> | undefined;
  let out: Awaited<ReturnType<typeof open>> | undefined;
  let made = false;
  try {
    const root = await realpath(resultsDir);
    if (root !== join(await realpath(runDir), "container", "results")) return refuse("the results folder is not the run's");
    const path = join(root, name);
    const named = await lstat(path);
    if (!named.isFile()) return refuse("it is not a plain file");
    if (named.nlink !== 1) return refuse("it has more than one link");
    if (named.size > o.maxBytes) return refuse("it is too large");
    src = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await src.stat();
    if (!st.isFile() || st.ino !== named.ino || st.dev !== named.dev || st.nlink !== 1) return refuse("it is not the file that was named");
    out = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    made = true;
    const buf = Buffer.alloc(CHUNK);
    let total = 0;
    for (;;) {
      if (o.signal?.aborted) {
        await cleanup();
        return { ok: false, why: "cancelled" };
      }
      if (clock() >= o.deadline) {
        await cleanup();
        return refuse("the copy took too long");
      }
      const { bytesRead } = await src.read(buf, 0, CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > o.maxBytes) {
        await cleanup();
        return refuse("it is too large");
      }
      let at = 0;
      while (at < bytesRead) at += (await out.write(buf, at, bytesRead - at)).bytesWritten;
    }
    return { ok: true, bytes: total };
  } catch (e) {
    await cleanup();
    return { ok: false, why: `${REFUSED} (${e instanceof Error ? e.message : "error"})` };
  } finally {
    await closeQuietly(src);
    await closeQuietly(out);
  }

  async function cleanup(): Promise<void> {
    await closeQuietly(out);
    out = undefined;
    if (made) rmSync(dest, { force: true });
    made = false;
  }
}

async function closeQuietly(h: { close(): Promise<void> } | undefined): Promise<void> {
  try {
    await h?.close();
  } catch {
    // already closed
  }
}

/** The environment of a server git call in a scratch repository: no global or system config, no prompt, no transport but a bundle. */
export function scratchGitEnv(gitDir: string | undefined): Record<string, string | undefined> {
  return {
    GIT_DIR: gitDir,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
  };
}

/** A git call that ended in a `GitOutcome` of the container, as the broker's `finish` reads it. */
export function toExec(r: GitOutcome): ExecResult {
  const why = r.failed ?? (r.tooLarge ? "the output of git is too large" : "");
  return {
    exitCode: why ? r.code || 1 : r.code,
    stdout: r.stdout.toString("utf8"),
    stderr: why ? `${why}\n${r.stderr}` : r.stderr,
    ...(r.timedOut ? { timedOut: true } : {}),
    ...(r.failed === "cancelled" ? { aborted: true } : {}),
  };
}

/** What the broker hands over: the run's container and a server-side runner bound to the run's limits and secrets. */
export interface ContainerBroker {
  container: StepContainer;
  workdir: string;
  runDir: string;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  /** The commit name, when the run has one. */
  who: { name: string; email: string } | undefined;
  /** The remote URL and the environment of a push (the token, the engine's hooks, https only). */
  url: string;
  pushEnv: Record<string, string | undefined>;
  /** Plain environment for calls without a credential (short environment for a user's run). */
  plain: (env: Record<string, string | undefined>) => Record<string, string | undefined>;
  /** Runs `git` or `gh` on the server. */
  server: (cmd: "git" | "gh", args: string[], env: Record<string, string | undefined>, o: { cwd: string; stdin?: string }) => Promise<ExecResult>;
  log: (line: string) => void;
  /** Tests only. */
  test?: ContainerTest;
}

export interface ContainerTest {
  containerGit?: typeof containerGit;
  /** The folder the container sees as its results folder (here a path of the machine). */
  bundleTarget?: string;
  pushUrl?: string;
  allowProtocol?: string;
  remove?: (path: string) => void;
}

/** Runs `fn` in a fresh folder `<runDir>/repo-broker/<32 hex>/`; the folder is removed afterwards, and a failure of that is only logged. */
export async function withScratch<T>(b: Pick<ContainerBroker, "runDir" | "log" | "test">, fn: (dir: string) => Promise<T>): Promise<T> {
  const parent = join(b.runDir, BROKER_GIT_DIR);
  ownDir(parent);
  const dir = join(parent, randomBytes(16).toString("hex"));
  mkdirSync(dir, { mode: 0o700 });
  try {
    return await fn(dir);
  } finally {
    try {
      (b.test?.remove ?? ((p: string) => rmSync(p, { recursive: true, force: true })))(dir);
    } catch (e) {
      b.log(`    ! repository broker: the scratch folder could not be removed (${e instanceof Error ? e.message : "error"})`);
    }
  }
}

/** The pull request a `gh pr create` printed: its page, on the last line. */
export function pullRequestOf(stdout: string, repository: string): PullRequestIdentity | undefined {
  const line = stdout.trim().split("\n").pop()?.trim() ?? "";
  const m = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d{0,9})$/.exec(line);
  const pr = m ? PullRequestIdentitySchema.safeParse({ repository, number: Number(m[1]), url: line }) : undefined;
  return pr?.success ? pr.data : undefined;
}

const failed = (text: string): ExecResult => ({ exitCode: 1, stdout: "", stderr: text });
const bad = (r: ExecResult): boolean => r.exitCode !== 0 || Boolean(r.timedOut) || Boolean(r.aborted);

/**
 * `gh pr create` from a fresh empty bare repository in the run folder, never from the workspace. Returns the outcome of `gh` or of the
 * `git init` that failed first.
 */
export async function pullRequestInScratch(b: ContainerBroker, req: Extract<RepoRequest, { op: "pull-request" }>, repository: string): Promise<{ r: ExecResult; pr?: PullRequestIdentity }> {
  return withScratch(b, async (dir) => {
    const init = await b.server("git", [...SAFE_OPTIONS, "init", "-q", "--bare", "--template=", "."], b.plain(scratchGitEnv(undefined)), { cwd: dir });
    if (bad(init)) return { r: init };
    const r = await storeFor(repository).openChangeWith({ head: req.head, base: req.base, title: req.title, body: req.body ?? "", draft: req.draft }, (args, stdin) => b.server("gh", args, b.pushEnv, { cwd: dir, stdin }));
    return { r, pr: r.exitCode === 0 ? pullRequestOf(r.stdout, repository) : undefined };
  });
}

/** `branch`, `status` and `commit` in the run container. */
export async function containerLocalOp(b: ContainerBroker, req: Extract<RepoRequest, { op: "branch" | "status" | "commit" }>): Promise<ExecResult> {
  const git = b.test?.containerGit ?? containerGit;
  const ident: Record<string, string> = b.who ? { GIT_AUTHOR_NAME: b.who.name, GIT_COMMITTER_NAME: b.who.name, GIT_AUTHOR_EMAIL: b.who.email, GIT_COMMITTER_EMAIL: b.who.email } : {};
  const call = async (args: string[], env: Record<string, string> = {}): Promise<ExecResult> =>
    toExec(await git(b.container, args, { cwd: b.workdir, timeoutMs: b.timeoutMs, signal: b.signal, env }));
  switch (req.op) {
    case "branch":
      return call(["checkout", "-q", "-B", req.name, ...(req.from ? [`origin/${req.from}`] : [])]);
    case "status":
      return call(["status", "--porcelain=v1", "--branch"]);
    case "commit": {
      const added = await call(["add", "-A"]);
      if (bad(added)) return added;
      const staged = await call(["diff", "--cached", "--quiet"]);
      if (staged.exitCode === 0 && !bad(staged)) return { exitCode: 0, stdout: "nothing to commit", stderr: "" };
      if (staged.exitCode !== 1 || staged.timedOut || staged.aborted) return staged.exitCode === 0 ? { ...staged, exitCode: 1 } : staged;
      return call(["-c", "user.useConfigOnly=true", "commit", "-q", "--no-gpg-sign", "-m", req.message], ident);
    }
  }
}

/** Takes `refs/heads/<branch>` from a bundle of the container and pushes it. See the header. */
export async function containerPush(b: ContainerBroker, branch: string): Promise<ExecResult> {
  const git = b.test?.containerGit ?? containerGit;
  const target = b.test?.bundleTarget ?? CONTAINER_RESULTS;
  const name = `scf-push-${randomBytes(16).toString("hex")}.bundle`;
  const hostBundle = join(b.container.resultsDir, name);
  try {
    const made = await git(b.container, ["bundle", "create", "-q", `${target}/${name}`, "HEAD"], { cwd: b.workdir, timeoutMs: b.timeoutMs, signal: b.signal });
    if (made.code !== 0 || made.failed || made.timedOut) return toExec(made);
    return await withScratch(b, async (dir) => {
      const bundle = join(dir, "push.bundle");
      const repo = join(dir, "repo.git");
      const copied = await copyBundle(b.container.resultsDir, b.container.runDir, name, bundle, { maxBytes: MAX_BUNDLE_BYTES, deadline: Date.now() + b.timeoutMs, signal: b.signal });
      if (!copied.ok) return failed(copied.why);
      const local = b.plain(scratchGitEnv(repo));
      // the push keeps the engine's hooks (the pre-push hook); every other call of ours has none
      // after the init every call runs in the bare repository itself: the pre-push hook and the secret scan read their files from there
      const sg = (args: string[], env = local, hooks = false, cwd = repo) => b.server("git", [...(hooks ? [] : SAFE_OPTIONS), "-c", "gc.auto=0", ...args], env, { cwd });
      const init = await sg(["init", "-q", "--bare", "--template=", repo], b.plain(scratchGitEnv(undefined)), false, dir);
      if (bad(init)) return init;
      const verified = await sg(["bundle", "verify", bundle]);
      if (bad(verified)) return verified;
      const head = `refs/heads/${branch}`;
      const taken = await sg(["fetch", "-q", "--no-tags", "--no-recurse-submodules", bundle, `HEAD:${head}`]);
      if (bad(taken)) return taken;
      // the real remote's branches (read with the run's token) are what the pre-push secret scan leaves out; nothing from the container is
      // no global or system config either: the secret scan reads the output of `git log -p`, which settings such as diff.noprefix change
      const pushEnv = { ...b.pushEnv, GIT_DIR: repo, GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...(b.test?.allowProtocol ? { GIT_ALLOW_PROTOCOL: b.test.allowProtocol } : {}) };
      const url = b.test?.pushUrl ?? b.url;
      const known = await sg(["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", url, "+refs/heads/*:refs/remotes/origin/*"], pushEnv, true);
      if (bad(known)) return known;
      // the allow rules of the pushed commit, where the hook looks (relative to its folder, the bare repository)
      const rules = await sg(["cat-file", "blob", `${head}:.claude-factory/secret-allow`]);
      if (rules.exitCode === 0 && rules.stdout) {
        mkdirSync(join(repo, ".claude-factory"), { recursive: true });
        writeFileSync(join(repo, ".claude-factory", "secret-allow"), rules.stdout);
      }
      return sg(["push", "--recurse-submodules=no", "--", url, `${head}:${head}`], pushEnv, true);
    });
  } finally {
    // a link is removed, never followed
    try {
      rmSync(hostBundle, { force: true });
    } catch (e) {
      b.log(`    ! repository broker: the bundle could not be removed (${e instanceof Error ? e.message : "error"})`);
    }
  }
}
