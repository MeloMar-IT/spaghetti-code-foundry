import { execFile, type ChildProcess } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { GUARD_MAX } from "../help/guard.js";
import { checkWorkspacePath, isInside, isSecretName } from "../help/workspace-paths.js";
import { readInside, type InsideHook } from "./no-follow-read.js";
import { parseChanges, parseLog, type Change, type Commit } from "./workspace-parse.js";

export { parseChanges, parseLog, type Change, type Commit };
import { allowedGitCall, cleanEnv, DiffTimeout, gitPlace, makeAsyncGit } from "./diff.js";

/**
 * Reads a run's workspace for the look-ups of Ask Foundry (#972): status, recent commits and one file. Nothing in the
 * workspace is written, and no setting, hook, filter or monitor of the workspace is read or run: calls that look at
 * the index or at work-tree files use a private git folder that borrows the workspace's objects, as `runDiff` does.
 */

const BUDGET_MS = 10_000;
export const FILE_BYTES_MAX = GUARD_MAX;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface ReadOptions {
  /** The git program; tests put a script here. */
  gitBin?: string;
  /** One time limit for one look-up. */
  budgetMs?: number;
  /** For tests only: runs after the server's checks and before the reader starts. */
  beforeOpen?: () => void | Promise<void>;
  /** For tests only: told when the reader process has started. */
  onReader?: (child: ChildProcess) => void;
}

// ---- git ------------------------------------------------------------------------------------------------

type Git = (cwd: string, args: string[], extra?: Record<string, string>) => Promise<string>;

/** The async git of `diff.ts`, behind the same list of allowed calls as `runDiff`. */
function gitCall(o: ReadOptions): Git {
  const run = makeAsyncGit(o.gitBin ?? "git", o.budgetMs ?? BUDGET_MS);
  return (cwd, args, extra) => (allowedGitCall(gitPlace(args, extra), args) ? run(cwd, args, extra) : Promise.reject(new Error("this git call is not allowed")));
}

interface Private {
  git: Git;
  env: Record<string, string>;
  /** The commit of HEAD; undefined when there is none yet. */
  head?: string;
  /** The branch of HEAD; undefined when it is detached. */
  branch?: string;
  /** The workspace's own exclude file, when there is one. */
  exclude?: string;
}

/** Makes the private git folder with a copy of the index, hands it to `use`, and removes it again. */
async function withPrivate<T>(dir: string, o: ReadOptions, use: (p: Private) => Promise<T>): Promise<T> {
  const git = gitCall(o);
  const ask = async (args: string[]): Promise<string | undefined> => {
    try {
      return (await git(dir, args)).trim();
    } catch (e) {
      if (e instanceof DiffTimeout) throw e;
      return undefined;
    }
  };
  const gitPath = async (name: string): Promise<string> => resolve(dir, (await git(dir, ["rev-parse", "--git-path", name])).trim());
  const format = (await git(dir, ["rev-parse", "--show-object-format"])).trim();
  if (format !== "sha1" && format !== "sha256") throw new Error("the repository uses an object format the look-up does not know");
  const verified = await ask(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const head = verified && OBJECT_ID.test(verified) ? verified : undefined;
  const ref = await ask(["rev-parse", "--symbolic-full-name", "HEAD"]);
  const branch = ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
  const [objects, index, shallow, excludeFile] = [await gitPath("objects"), await gitPath("index"), await gitPath("shallow"), await gitPath("info/exclude")];
  const tmp = await mkdtemp(join(tmpdir(), "factory-look-"));
  try {
    const priv = join(tmp, "git");
    await git(tmp, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, priv]);
    await mkdir(join(priv, "objects", "info"), { recursive: true });
    await writeFile(join(priv, "objects", "info", "alternates"), `${objects}\n`);
    const copy = async (from: string, to: string) => {
      try {
        await copyFile(from, to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    };
    // git trusts the file times of an entry only when they are older than the index: the copy keeps the index's time,
    // rounded down to the second, so a change made in the same moment is still seen
    const written = await stat(index).then((s) => Math.floor(s.mtimeMs / 1000), () => undefined);
    await copy(index, join(priv, "index"));
    if (written !== undefined) await utimes(join(priv, "index"), written, written);
    // a split index keeps most entries in a `sharedindex.*` file next to the index, which git reads from the same folder
    const indexDir = dirname(index);
    for (const name of await readdir(indexDir).then((names) => names.filter((n) => n.startsWith("sharedindex.")), () => [] as string[])) await copy(join(indexDir, name), join(priv, name));
    await copy(shallow, join(priv, "shallow"));
    const exclude = (await stat(excludeFile).then((s) => s.isFile(), () => false)) ? excludeFile : undefined;
    const env = { GIT_DIR: priv, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(priv, "index") };
    return await use({ git, env, ...(head ? { head } : {}), ...(branch ? { branch } : {}), ...(exclude ? { exclude } : {}) });
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface WorkspaceStatus {
  branch?: string;
  head?: string;
  staged: Change[];
  unstaged: Change[];
  untracked: string[];
}

/** What is not committed in the workspace. Undefined when it could not be read; throws `DiffTimeout` when too slow. */
export async function workspaceStatus(dir: string, o: ReadOptions = {}): Promise<WorkspaceStatus | undefined> {
  try {
    return await withPrivate(dir, o, async ({ git, env, head, branch, exclude }) => {
      // `--ignore-submodules=dirty`: git would else start a status inside a submodule, with that folder's own settings
      const diff = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--name-status", "-z"];
      // a repository without a commit has no HEAD to compare with: every file of the index is new
      const staged = head
        ? parseChanges(await git(dir, ["diff", "--cached", ...diff, head], env))
        : (await git(dir, ["ls-files", "-z", "--cached"], env)).split("\0").filter(Boolean).map((path) => ({ status: "A", path }));
      const unstaged = parseChanges(await git(dir, ["diff", ...diff], env));
      const untracked = (await git(dir, ["ls-files", "-z", "--others", "--exclude-standard", ...(exclude ? [`--exclude-from=${exclude}`] : [])], env)).split("\0").filter(Boolean);
      return { ...(branch ? { branch } : {}), ...(head ? { head } : {}), staged, unstaged, untracked };
    });
  } catch (e) {
    if (e instanceof DiffTimeout) throw e;
    return undefined;
  }
}

/** The last `n` commits of HEAD, newest first; none when there is no commit yet. Fails like `workspaceStatus`. */
export async function workspaceLog(dir: string, n: number, o: ReadOptions = {}): Promise<Commit[] | undefined> {
  try {
    return await withPrivate(dir, o, async ({ git, env, head }) => {
      if (!head) return [];
      const count = Math.max(1, Math.trunc(n));
      const out = await git(dir, ["log", "--no-color", "--no-decorate", "--no-show-signature", "--no-mailmap", `--max-count=${count}`, "--date=iso-strict", "--format=%h%x1f%ad%x1f%s%x1e", head], env);
      return parseLog(out);
    });
  } catch (e) {
    if (e instanceof DiffTimeout) throw e;
    return undefined;
  }
}

// ---- one file -------------------------------------------------------------------------------------------

export type FileRefusal = "outside" | "secret" | "too-large" | "binary" | "too-slow";
export type FileRead = { kind: "text"; text: string } | { kind: "refused"; why: FileRefusal };

/**
 * The reader. It starts inside the folder the server checked, and a process keeps the folder it is in: it first sees
 * that the physical path of that folder is the checked one (a folder swapped for a link fails here, also when it was
 * swapped back), and then opens the bare file name without following a link. It loads only `node:fs`, so nothing is
 * loaded from the workspace.
 */
const READER = `
const fs = require("node:fs");
const [name, parent, max] = process.argv.slice(1);
if (process.cwd() !== parent) process.exit(3);
if (!name || name.includes("/") || name === "." || name === "..") process.exit(3);
const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
let fd;
try { fd = fs.openSync(name, flags); } catch { process.exit(3); }
if (!fs.fstatSync(fd).isFile()) process.exit(3);
const buf = Buffer.alloc(Number(max) + 1);
let n = 0;
while (n < buf.length) {
  const got = fs.readSync(fd, buf, n, buf.length - n, null);
  if (got === 0) break;
  n += got;
}
process.stdout.write(buf.subarray(0, n));
`;

/** Starts the reader and settles only after the process has ended. */
function readIn(parent: string, name: string, o: ReadOptions): Promise<FileRead> {
  return new Promise((done) => {
    let result: FileRead | undefined;
    let ended = false;
    const settle = () => {
      if (ended && result) done(result);
    };
    const child = execFile(
      process.execPath,
      ["--input-type=commonjs", "-e", READER, "--", name, parent, String(FILE_BYTES_MAX)],
      { cwd: parent, env: cleanEnv(), encoding: "buffer", timeout: Math.max(1, o.budgetMs ?? BUDGET_MS), killSignal: "SIGKILL", maxBuffer: FILE_BYTES_MAX + 1024 },
      (err, stdout) => {
        const e = err as (Error & { killed?: boolean; signal?: string }) | null;
        if (e) result = { kind: "refused", why: e.killed || e.signal === "SIGKILL" ? "too-slow" : "outside" };
        else if (stdout.length > FILE_BYTES_MAX) result = { kind: "refused", why: "too-large" };
        else if (stdout.includes(0)) result = { kind: "refused", why: "binary" };
        else result = { kind: "text", text: stdout.toString("utf8") };
        settle();
      },
    );
    const over = () => {
      ended = true;
      settle();
    };
    child.once("close", over);
    // a process that never started has no `close`
    child.once("error", () => {
      if (child.pid === undefined) over();
    });
    o.onReader?.(child);
  });
}

/** The text of one file of the workspace `dir`. A missing file is refused as `outside`. */
export async function readWorkspaceFile(dir: string, rel: string, o: ReadOptions = {}): Promise<FileRead> {
  const asked = checkWorkspacePath(rel);
  if (!asked.ok) return { kind: "refused", why: asked.why === "secret" ? "secret" : "outside" };
  let parent: string;
  let name: string;
  try {
    const root = await realpath(dir);
    const target = await realpath(join(root, rel));
    const posix = (p: string) => p.split(sep).join("/");
    if (target === root || !isInside(posix(root), posix(target))) return { kind: "refused", why: "outside" };
    // the name rule also counts for the file a link leads to
    if (isSecretName(posix(relative(root, target)))) return { kind: "refused", why: "secret" };
    parent = dirname(target);
    name = basename(target);
  } catch {
    return { kind: "refused", why: "outside" };
  }
  await o.beforeOpen?.();
  try {
    return await readIn(parent, name, o);
  } catch {
    return { kind: "refused", why: "outside" };
  }
}

/**
 * `readWorkspaceFile` for the workspace of a run in a run container (#1473): the one no-follow reader (`readInside`), in this
 * process, with the same refusals. The agent can write the folder, so a link it planted never leads the server out of it.
 */
export function readWorkspaceFileNoFollow(dir: string, rel: string, hook?: InsideHook): FileRead {
  const asked = checkWorkspacePath(rel);
  if (!asked.ok) return { kind: "refused", why: asked.why === "secret" ? "secret" : "outside" };
  const read = readInside(dir, rel, FILE_BYTES_MAX, hook);
  if (!read.ok) return { kind: "refused", why: read.why === "too-large" ? "too-large" : "outside" };
  // the name rule also counts for the file a link leads to
  if (isSecretName(read.rel)) return { kind: "refused", why: "secret" };
  if (read.bytes.includes(0)) return { kind: "refused", why: "binary" };
  return { kind: "text", text: read.bytes.toString("utf8") };
}
