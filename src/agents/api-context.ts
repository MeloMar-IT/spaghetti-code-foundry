/**
 * The work-tree change a read-only API review is given (#1628): the changed files, the diff against HEAD with new files,
 * the branch diff against origin/<develop>, and the files the model may read.
 *
 * What may be sent is the workspace's own index plus the untracked files that are not ignored. The diffs are made in a
 * private git folder, so no hook, filter, monitor or diff driver of the workspace runs. That folder has no say in what is
 * tracked or ignored: the index is read from the workspace, and the exclude files are copied into it.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compareCodeUnits } from "../code-unit-order.js";
import { allowedGitCall, DiffTimeout, gitPlace, hostPathsGit, makeAsyncGit, type AsyncGit, type PrivateGit } from "../engine/diff.js";
import { UNTRUSTED_VALUE_MAX } from "../engine/untrusted.js";

const BUDGET_MS = 30_000;
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--no-color"];
/** A branch name that can stand in a ref: no option, no range. */
const BRANCH_RE = /^\w[\w./-]{0,200}$/;

export interface ContextSection {
  path: string;
  text: string;
}

export interface ReviewContext {
  sections: ContextSection[];
  /** The only files the model may read. */
  files: Set<string>;
}

export type ContextResult = ReviewContext | { refused: string; tooLargeChars?: number };

export interface ContextOptions {
  developBranch?: string;
  signal?: AbortSignal;
  /** The git program; tests put a script here. */
  gitBin?: string;
  budgetMs?: number;
}

class Refused extends Error {}

const nul = (out: string): string[] => out.split("\0").filter(Boolean);

/** `git config` of one scope, with only what finds the user's own files: it reads config and runs nothing. Undefined when not set. */
function configValue(bin: string, cwd: string, scope: string, key: string, signal?: AbortSignal): Promise<string | undefined> {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return new Promise((done, fail) => {
    execFile(bin, ["config", `--${scope}`, "--includes", "--type=path", "--get", key], { cwd, env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", signal }, (err, stdout) => {
      if (!err) return done(stdout.replace(/\n$/, "") || undefined);
      // 1: not set
      if (err.code === 1) return done(undefined);
      fail(new Refused("the git settings of the excluded files could not be read"));
    });
  });
}

/** The text of an exclude file; "" when there is none. A file that exists and cannot be read is a refusal. */
async function excludeText(path: string): Promise<string> {
  try {
    const info = await stat(path);
    // /dev/null and the like exclude nothing
    if (!info.isFile()) return "";
    return await readFile(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "";
    throw new Refused("a file that lists excluded files cannot be read");
  }
}

/** The exclude patterns of the machine, the user and the repository, lowest precedence first. */
async function excludePatterns(bin: string, cwd: string, repoExclude: string, signal?: AbortSignal): Promise<string> {
  const [system, global, local] = await Promise.all(["system", "global", "local"].map((s) => configValue(bin, cwd, s, "core.excludesFile", signal)));
  const fallback = join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config"), "git", "ignore");
  const parts: string[] = [];
  // every one that is set counts: leaving out one file too many is the safe side
  for (const file of [system, global ?? fallback, local]) if (file) parts.push(await excludeText(resolve(cwd, file)));
  parts.push(await excludeText(repoExclude));
  return `${parts.join("\n")}\n`;
}

type Entry = "file" | "folder" | "gone";

/** What a path is now. A path that goes through a linked folder counts as gone: git does not follow it either. */
async function entryOf(root: string, path: string): Promise<Entry> {
  try {
    const full = join(root, path);
    const info = await lstat(full);
    if ((await realpath(dirname(full))) !== dirname(full)) return "gone";
    return info.isDirectory() ? "folder" : "file";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "gone";
    throw new Refused("a file of the workspace cannot be read");
  }
}

async function collect(cwd: string, o: ContextOptions, git: AsyncGit, bin: string, keep: (p: PrivateGit) => void): Promise<ContextResult> {
  if (!existsSync(join(cwd, ".git"))) return { refused: "the workspace is not a git repository" };
  const workspace = async (...args: string[]): Promise<string> => {
    if (!allowedGitCall(gitPlace(args), args)) throw new Refused("this git call is not allowed");
    return (await git(cwd, args)).trim();
  };
  let head: string;
  try {
    head = await workspace("rev-parse", "--verify", "--quiet", "HEAD^{commit}");
  } catch (e) {
    if (e instanceof DiffTimeout) throw e;
    return { refused: "the workspace has no commit yet" };
  }
  const objects = await workspace("rev-parse", "--git-path", "objects");
  const format = await workspace("rev-parse", "--show-object-format");
  if (format !== "sha1" && format !== "sha256") return { refused: "the repository uses an object format the diff does not know" };
  const repoExclude = resolve(cwd, await workspace("rev-parse", "--git-path", "info/exclude"));
  // Not in the list of calls allowed on the workspace, on purpose: it only reads the index (no work-tree file, and the
  // file-system monitor is off), and no private folder can say what the workspace tracks.
  const staged = nul(await git(cwd, ["ls-files", "-s", "-z"]));
  // path → is it a submodule
  const indexed = new Map(staged.map((l) => [l.slice(l.indexOf("\t") + 1), l.startsWith("160000 ")]));

  const priv = await hostPathsGit(bin).privateFolder(git, cwd, objects, format);
  keep(priv);
  const gitDir = priv.env.GIT_DIR!;
  await mkdir(join(gitDir, "info"), { recursive: true });
  await writeFile(join(gitDir, "info", "exclude"), await excludePatterns(bin, cwd, repoExclude, o.signal));
  const env = { ...priv.env, GIT_LITERAL_PATHSPECS: "1" };
  const run = (args: string[], input?: string): Promise<string> => git(cwd, args, env, input);

  // the private index is still empty, so every file that is not ignored is "other"; a nested repository shows as `dir/`
  const others = nul(await run(["ls-files", "--others", "--exclude-standard", "-z"])).filter((p) => !p.endsWith("/"));
  const untracked = others.filter((p) => !indexed.has(p));
  const root = await realpath(cwd);
  const present: string[] = [];
  const files = new Set<string>();
  for (const path of new Set([...indexed.keys(), ...untracked])) {
    const kind = await entryOf(root, path);
    if (kind === "file") {
      present.push(path);
      files.add(path);
    } else if (kind === "folder" && indexed.get(path) && existsSync(join(root, path, ".git"))) present.push(path);
  }

  // The private index is not read from HEAD. It holds only the paths the workspace's index keeps that are on disk, plus the
  // untracked files that are not ignored, so a path the workspace dropped (`git rm --cached`) is a deletion against HEAD.
  if (present.length) await run(["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], present.map((p) => `${p}\0`).join(""));

  const cached = ["diff", "--cached", ...DIFF_FLAGS];
  const status = await run([...cached, "--name-status", "--no-renames", head]);
  const patch = await run([...cached, head]);
  let branch = "";
  const dev = o.developBranch ?? "";
  if (BRANCH_RE.test(dev) && !dev.includes("..")) {
    let devSha = "";
    try {
      devSha = await workspace("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${dev}^{commit}`);
    } catch (e) {
      if (e instanceof DiffTimeout) throw e;
      // no such branch: there is no branch diff
    }
    if (devSha) branch = await run(["diff", ...DIFF_FLAGS, `${devSha}...${head}`]);
  }
  const sections = [
    { path: "review.status", text: status },
    { path: "review.new_files", text: untracked.filter((p) => files.has(p)).sort(compareCodeUnits).join("\n") },
    { path: "review.diff", text: patch },
    { path: "review.branch_diff", text: branch },
  ].filter((s) => s.text);
  // a longer text could not be checked for secrets, and would be withheld: the review must not miss it
  const large = sections.find((s) => s.text.length > UNTRUSTED_VALUE_MAX);
  if (large) return { refused: `${large.path} is ${large.text.length} characters, over the ${UNTRUSTED_VALUE_MAX} limit`, tooLargeChars: large.text.length };
  return { sections, files };
}

/** The change of the workspace as an API review gets it, or why it cannot be sent. Never throws. */
export async function reviewContext(cwd: string, o: ContextOptions = {}): Promise<ContextResult> {
  const bin = o.gitBin ?? "git";
  const git = makeAsyncGit(bin, o.budgetMs ?? BUDGET_MS, o.signal);
  let priv: PrivateGit | undefined;
  try {
    return await collect(cwd, o, git, bin, (p) => {
      priv = p;
    });
  } catch (e) {
    if (e instanceof DiffTimeout || e instanceof Refused) return { refused: e.message };
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { refused: "the change is too large to read", tooLargeChars: 50_000_000 };
    return { refused: o.signal?.aborted ? "cancelled" : "git could not read the workspace" };
  } finally {
    await priv?.remove();
  }
}
