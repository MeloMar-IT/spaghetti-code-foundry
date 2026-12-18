import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * The dependency folders of a run container (#1573): `node_modules` of a checkout is a volume of the container, not a folder of
 * the shared workspace. These are file checks on the server; they never follow a link and never run git (the git checks take a
 * runner that works in the container).
 */

/** The only places (from the workspace) that can get a volume. tools/containers/step-runner.mjs keeps a copy; a test compares them. */
export const DEPENDENCY_FOLDERS = ["node_modules", "repo/node_modules"] as const;
export type DependencyFolder = (typeof DEPENDENCY_FOLDERS)[number];

/** A run image with this label (value "1") has the folders ready for the volumes. */
export const DEPS_VOLUME_LABEL = "com.spaghetti-code-foundry.deps-volume";

/** The checkout of a dependency folder, from the workspace: "" or "repo". */
export const checkoutOf = (folder: DependencyFolder): string => (folder === "node_modules" ? "" : "repo");

const MAX_TEXT = 1024 * 1024;
const REPORT_RE = /^deps-[0-9a-f]{32}\.json$/;
const MAX_REPORT_BYTES = 1024;
const MAX_REPORTS = 1000;
const EXCLUDE_LINE = "/node_modules";

type Kind = "missing" | "folder" | "file" | "other";

function kindOf(path: string): Kind {
  try {
    const st = lstatSync(path);
    if (st.isDirectory()) return "folder";
    return st.isFile() ? "file" : "other";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "other";
  }
}

function isEmptyFolder(path: string): boolean {
  try {
    const dir = opendirSync(path);
    try {
      return dir.readSync() === null;
    } finally {
      dir.closeSync();
    }
  } catch {
    return false;
  }
}

/** A plain file of at most `max` bytes, or undefined. Does not follow a link and does not block on a pipe. */
function readPlain(path: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface LockfileInstall {
  readonly file: string;
  readonly program: string;
  readonly args: readonly string[];
}

/** In the order of tools/detect-commands. */
const INSTALLS: readonly LockfileInstall[] = [
  { file: "pnpm-lock.yaml", program: "pnpm", args: ["install", "--frozen-lockfile"] },
  { file: "yarn.lock", program: "yarn", args: ["install", "--frozen-lockfile"] },
  { file: "bun.lockb", program: "bun", args: ["install", "--frozen-lockfile"] },
  { file: "bun.lock", program: "bun", args: ["install", "--frozen-lockfile"] },
  { file: "package-lock.json", program: "npm", args: ["ci"] },
  // npm reads a shrinkwrap in place of a package-lock.json, and `npm ci` installs from either
  { file: "npm-shrinkwrap.json", program: "npm", args: ["ci"] },
];

/** How a checkout installs from its lockfile; undefined: it has no plain lockfile. */
export function lockfileInstall(checkout: string): LockfileInstall | undefined {
  return INSTALLS.find((i) => kindOf(join(checkout, i.file)) === "file");
}

export interface DependencyFolders {
  folders: DependencyFolder[];
  /** Node checkouts that keep `node_modules` on the shared folder, and why. */
  skipped: { folder: DependencyFolder; why: string }[];
}

/** The checkouts of the workspace whose files allow a volume. A folder that is no git checkout of a Node project is not named at all. */
export function dependencyFolders(workspace: string): DependencyFolders {
  const out: DependencyFolders = { folders: [], skipped: [] };
  if (kindOf(workspace) !== "folder") return out;
  for (const folder of DEPENDENCY_FOLDERS) {
    const checkout = join(workspace, checkoutOf(folder));
    if (kindOf(checkout) !== "folder" || kindOf(join(checkout, ".git")) !== "folder" || kindOf(join(checkout, "package.json")) !== "file") continue;
    const modules = join(workspace, folder);
    const kind = kindOf(modules);
    let why: string | undefined;
    if (!lockfileInstall(checkout)) why = "it has no lockfile";
    else if (kind !== "missing" && kind !== "folder") why = "node_modules is not a real folder";
    else if (kind === "folder" && !isEmptyFolder(modules)) why = "node_modules already has files";
    if (why) out.skipped.push({ folder, why });
    else out.folders.push(folder);
  }
  return out;
}

/**
 * Makes the empty `node_modules` of a checkout (the volume is mounted on it) and keeps git from showing it: a `/node_modules`
 * line in `.git/info/exclude` (a `node_modules/` line of `.gitignore` does not match every kind of entry). Returns why it
 * could not, or undefined. Never follows a link.
 */
export function prepareDependencyFolder(checkout: string): string | undefined {
  try {
    const git = join(checkout, ".git");
    if (kindOf(git) !== "folder") return "it is no git checkout";
    const info = join(git, "info");
    if (kindOf(info) === "missing") mkdirSync(info);
    if (kindOf(info) !== "folder") return ".git/info is not a real folder";
    const exclude = join(info, "exclude");
    const kind = kindOf(exclude);
    if (kind !== "missing" && kind !== "file") return ".git/info/exclude is not a plain file";
    const text = kind === "file" ? readPlain(exclude, MAX_TEXT) : "";
    if (text === undefined) return ".git/info/exclude cannot be read";
    if (!text.split("\n").some((l) => l.trim() === EXCLUDE_LINE)) {
      const fd = openSync(exclude, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
      try {
        writeSync(fd, `${text && !text.endsWith("\n") ? "\n" : ""}${EXCLUDE_LINE}\n`);
      } finally {
        closeSync(fd);
      }
    }
    const modules = join(checkout, "node_modules");
    if (kindOf(modules) === "missing") mkdirSync(modules);
    return kindOf(modules) === "folder" ? undefined : "node_modules is not a real folder";
  } catch (e) {
    return `the folder could not be made (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
}

/** git in the run container, in the checkout. */
export type CheckoutGit = (args: string[]) => Promise<{ code: number | null; stdout: Buffer; failed?: string }>;

/**
 * Whether git in the checkout leaves `node_modules` alone: it tracks nothing there (also no file that is gone from disk), it
 * ignores the folder, and `.gitignore` does not name it in a `!` line. Returns why not, or undefined. In doubt: why not.
 */
export async function verifyIgnored(checkout: string, git: CheckoutGit): Promise<string | undefined> {
  const ignoreFile = join(checkout, ".gitignore");
  if (kindOf(ignoreFile) !== "missing") {
    const text = readPlain(ignoreFile, MAX_TEXT);
    if (text === undefined) return ".gitignore cannot be read";
    if (text.split("\n").some((l) => l.startsWith("!") && l.includes("node_modules"))) return ".gitignore takes node_modules back in with a ! line";
  }
  const tracked = await git(["ls-files", "-z", "--", "node_modules"]);
  if (tracked.failed || tracked.code !== 0) return "git could not list its files";
  if (tracked.stdout.length > 0) return "git tracks files in node_modules";
  // the folder itself, not a file in it: git never looks inside an ignored folder, so no `!` rule can take a file back
  const ignored = await git(["check-ignore", "-q", "--", "node_modules"]);
  if (ignored.failed || ignored.code !== 0) return "git does not ignore node_modules";
  return undefined;
}

export interface DepsReports {
  /** The folders that a step left with files in them. */
  filled: DependencyFolder[];
  /** The report files that were seen, to remove once the run record is saved. */
  files: string[];
}

/** The reports of the step runner in a result folder. The container wrote them: plain files of the expected name and shape only. */
export function readDepsReports(resultsDir: string): DepsReports {
  const out: DepsReports = { filled: [], files: [] };
  if (kindOf(resultsDir) !== "folder") return out;
  let names: string[];
  try {
    names = readdirSync(resultsDir).filter((n) => REPORT_RE.test(n)).slice(0, MAX_REPORTS);
  } catch {
    return out;
  }
  const filled = new Set<DependencyFolder>();
  for (const name of names) {
    const path = join(resultsDir, name);
    out.files.push(path);
    try {
      const v = JSON.parse(readPlain(path, MAX_REPORT_BYTES) ?? "null") as { filled?: unknown } | null;
      if (!Array.isArray(v?.filled)) continue;
      for (const f of v.filled) {
        const known = DEPENDENCY_FOLDERS.find((d) => d === f);
        if (known) filled.add(known);
      }
    } catch {
      // not a report
    }
  }
  out.filled = [...filled];
  return out;
}

/** Removes the report files that were read. Never throws. */
export function removeDepsReports(files: readonly string[]): void {
  for (const f of files) {
    try {
      rmSync(f, { force: true });
    } catch {
      // read again next time: "filled" is only ever added
    }
  }
}
