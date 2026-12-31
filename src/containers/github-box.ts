import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { unsafeGitSettings } from "../engine/repo-request.js";
import { GITHUB_BOX } from "./args.js";
import type { StepContainer } from "./run-steps.js";
import { RUN_FILES } from "./run-files.js";

/**
 * The GitHub container of a run (#1522). A step that signs in to the repository does not run in the run container, where the
 * AI works: the service pauses that one and starts a second container for the step, with the same workspace and run files.
 * The sign-in of the step reaches only this second container, and it is removed when the step ends.
 *
 * The AI could write anything into the shared folders before it was paused, so they are checked before the step: the run's
 * files may hold no links, and the checkout may hold no git setting that runs a program or sends the sign-in elsewhere.
 */

const READY_WAIT_MS = 60_000;
const POLL_MS = 100;

/** Git settings of the step that win over the checkout's own. */
const SAFE_GIT: readonly [string, string][] = [
  ["core.fsmonitor", "false"],
  ["submodule.recurse", "false"],
  ["diff.ignoreSubmodules", "all"],
  // a folder that only looks like a repository (HEAD, objects, refs) is never used as one
  ["safe.bareRepository", "explicit"],
];

/** The places of a workspace where a built-in flow has its checkout. Any other `.git` is refused. */
const CHECKOUTS: readonly string[] = [".git", "repo/.git"];
const HEAD_RE = /^(ref: refs\/[^\s]+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/;
/** A branch name that cannot be read as an option or a refspec. */
const BRANCH_RE = /^(?![-+])[\w./#-]{1,200}$/;

/** Removes everything below `dir` that is not a plain file or a folder: a link could lead a tool to the sign-in of its process. */
export function removeLinks(dir: string): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) removeLinks(path);
    else if (!e.isFile()) rmSync(path, { force: true });
  }
}

const sameRepo = (url: string): string => url.trim().toLowerCase().replace(/(?<!\/)\/+$/, "").replace(/\.git$/, "").replace(/^(https?:\/\/)[^/@]*@/, "$1");

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const isFolder = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * A repository inside the workspace that is not one of the known checkouts. git runs the programs that such a repository's own
 * settings name (a filter, for one) when it looks at the folder, so it is refused. A folder that cannot be listed is refused too:
 * git could still open what is in it.
 */
function strayRepository(workspace: string, rel = ""): string | undefined {
  let entries;
  try {
    entries = readdirSync(join(workspace, rel), { withFileTypes: true });
  } catch (e) {
    if (!rel && (e as NodeJS.ErrnoException).code === "ENOENT") return undefined; // no workspace yet
    return `the folder "${rel.slice(0, 100)}" cannot be listed`;
  }
  for (const e of entries) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    // the server's disk may not tell `.GIT` from `.git`
    if (e.name.toLowerCase() === ".git") {
      if (!CHECKOUTS.includes(path)) return `it has another repository at "${path.slice(0, 100)}"`;
    } else if (e.isDirectory()) {
      const found = strayRepository(workspace, path);
      if (found) return found;
    }
  }
  return undefined;
}

function gitFolderProblem(git: string, repoUrl?: string): string | undefined {
  if (!isFolder(git)) return "its .git is not a folder";
  for (const name of ["commondir", "config.worktree", "modules"]) if (exists(join(git, name))) return `it has .git/${name}`;
  // other places that can say where "origin" is
  for (const name of ["remotes", "branches"]) {
    const dir = join(git, name);
    if (exists(dir) && (!isFolder(dir) || readdirSync(dir).length > 0)) return `it has .git/${name}`;
  }
  // without these git passes over the folder and reads another one
  const head = join(git, "HEAD");
  if (!isFile(head) || lstatSync(head).size > 512 || !HEAD_RE.test(readFileSync(head, "utf8")) || !isFolder(join(git, "objects")) || !isFolder(join(git, "refs"))) return "its .git is not a complete repository";
  const config = join(git, "config");
  if (!isFile(config)) return "its git settings file is not a plain file";
  let listing: string;
  try {
    // reading a settings file runs nothing; `--file` follows no `include`
    listing = execFileSync("git", ["config", "--file", config, "--list", "--null"], { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 });
  } catch {
    return "its git settings cannot be read";
  }
  const bad = unsafeGitSettings(listing);
  if (bad.length > 0) return `it has git settings that are not allowed: ${bad.slice(0, 5).join(", ").slice(0, 200)}`;
  for (const entry of listing.split("\0")) {
    const [key, ...value] = entry.split("\n");
    if (key === "remote.origin.url" && repoUrl && sameRepo(value.join("\n")) !== sameRepo(repoUrl)) return "its remote \"origin\" is another repository";
  }
  return undefined;
}

/** Why the workspace cannot be trusted with a sign-in, or undefined. A workspace with no checkout yet is fine. */
export function checkoutProblem(workspace: string, repoUrl?: string): string | undefined {
  const stray = strayRepository(workspace);
  if (stray) return stray;
  // a link there would lead git to a checkout that the walk above did not see
  if (exists(join(workspace, "repo")) && lstatSync(join(workspace, "repo")).isSymbolicLink()) return "its repo/ folder is a link";
  for (const rel of CHECKOUTS) {
    const git = join(workspace, rel);
    if (!exists(git)) continue;
    const problem = gitFolderProblem(git, repoUrl);
    if (problem) return rel === ".git" ? problem : `in repo/: ${problem}`;
  }
  return undefined;
}

/** A branch name that a step saved, and that the AI could have changed, is not one git could read as anything else. */
export function branchFileProblem(filesDir: string): string | undefined {
  if (!exists(filesDir)) return undefined;
  for (const name of readdirSync(filesDir)) {
    if (!name.endsWith("-branch")) continue;
    const file = join(filesDir, name);
    if (!isFile(file) || lstatSync(file).size > 512 || !BRANCH_RE.test(readFileSync(file, "utf8").trim() || "x")) return `the file "${name}" does not hold a branch name`;
  }
  return undefined;
}

/** The step's environment with the git settings of `SAFE_GIT` after those it already has. */
export function safeGitEnv(env: Record<string, string | undefined>): void {
  let n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  if (!Number.isInteger(n) || n < 0) n = 0;
  for (const [key, value] of SAFE_GIT) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  // the Foundry's hooks folder is set when a guard is on; without it the checkout's own hooks must not run
  let hooks = false;
  for (let i = 0; i < n; i++) if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === "core.hookspath") hooks = true;
  if (!hooks) {
    env[`GIT_CONFIG_KEY_${n}`] = "core.hooksPath";
    env[`GIT_CONFIG_VALUE_${n}`] = "/dev/null";
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
}

export interface GithubBoxDeps {
  repoUrl?: string;
  signal?: AbortSignal;
  log: (line: string) => void;
  readyMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Starts the GitHub container, gives `fn` the step container that leads into it, and removes it again. Throws when the
 * container cannot be started or checked (the step then does not run), or when it cannot be removed (the run container is
 * then still paused, so the run cannot go on).
 */
export async function inGithubContainer<T>(run: StepContainer, d: GithubBoxDeps, fn: (box: StepContainer) => Promise<T>): Promise<T> {
  const folder = join(run.runDir, GITHUB_BOX);
  const requestsDir = join(folder, "requests");
  const resultsDir = join(folder, "results");
  rmSync(folder, { recursive: true, force: true }); // does not follow links
  mkdirSync(requestsDir, { recursive: true, mode: 0o700 });
  mkdirSync(resultsDir, { recursive: true, mode: 0o700 });
  let result: T;
  let why = "";
  try {
    const r = await run.client.request({ op: "github-start", runId: run.runId }, d.signal ? { signal: d.signal } : {});
    if (!r.ok) throw new Error(`the GitHub container could not be started: ${r.error}`);
    // the run container stands still from here on
    removeLinks(join(run.runDir, RUN_FILES));
    const problem = checkoutProblem(join(run.runDir, "workspace"), d.repoUrl) ?? branchFileProblem(join(run.runDir, RUN_FILES));
    if (problem) throw new Error(`the sign-in is not given to this checkout: ${problem}`);
    const until = Date.now() + (d.readyMs ?? READY_WAIT_MS);
    while (!exists(join(resultsDir, "ready"))) {
      if (d.signal?.aborted) throw new Error("cancelled while the GitHub container started");
      if (Date.now() >= until) throw new Error("the step runner in the GitHub container did not start in time");
      await sleep(run.pollMs?.step ?? POLL_MS);
    }
    const { codexHome: _codex, restart: _restart, connectorRelay: _relay, ...rest } = run; // `credentialRefs` stays: it names the values to leave out
    result = await fn({ ...rest, requestsDir, resultsDir, docker: false, github: true });
  } finally {
    try {
      const r = await run.client.request({ op: "github-stop", runId: run.runId });
      if (!r.ok) why = r.error;
    } catch (e) {
      why = message(e);
    }
    rmSync(folder, { recursive: true, force: true });
    if (why) d.log(`! the GitHub container could not be removed (${why})`);
  }
  // reached only when the step itself did not fail: its own error goes first
  if (why) throw new Error(`the GitHub container could not be removed: ${why}`);
  return result;
}
