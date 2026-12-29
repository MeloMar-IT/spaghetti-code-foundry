// The commit guard (#1890): every commit of a run stages its work through here. Temporary folders a run left in its workspace are
// excluded for that workspace (.git/info/exclude, never .gitignore); a change that would add a nested git repository or a login file
// is refused. The rules are pure functions; stageWork drives git through an injected `SyncGit` and the file work through `StageFs`.
// The tool is tools/commit-guard.mjs.
import {
  closeSync, constants, copyFileSync, type Dirent, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync,
  rmSync, writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/** File names (lowercase) of logins and keys: a run never adds one. */
export const LOGIN_FILE_NAMES: readonly string[] = [
  "auth.json", "credentials.json", ".credentials.json", ".git-credentials", ".netrc", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
];

const TEMP_WORDS: readonly string[] = ["tmp", "temp"];
const TEMP_SEPARATORS: readonly string[] = ["-", "_", "."];
const MAX_PATH_LINES = 20;
const MAX_PATH_CHARS = 200;
const GITLINK = "160000";
const WALK_LIMIT = 50000;

/** Is this folder name a temporary one? `tmp`, `.scf-tmp`, `tmp-1`, `my_temp` — never `template` or `attempt`. */
export function isTempFolderName(name: string): boolean {
  let n = name.toLowerCase();
  if (n.startsWith(".")) n = n.slice(1);
  if (n === "") return false;
  for (const word of TEMP_WORDS) {
    if (n === word) return true;
    for (const sep of TEMP_SEPARATORS) {
      if (n.startsWith(word + sep) || n.endsWith(sep + word)) return true;
    }
  }
  return false;
}

/** Is the file name (last part of the path) a login or key file? */
export function isLoginFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return LOGIN_FILE_NAMES.includes(base);
}

/** The root folder of a path when it is a temporary one that HEAD tracks nothing in; a file at the top has none. */
export function rootTempFolderOf(path: string, hasTrackedFiles: (folder: string) => boolean): string | undefined {
  const slash = path.indexOf("/");
  if (slash <= 0) return undefined;
  const folder = path.slice(0, slash);
  if (!isTempFolderName(folder) || hasTrackedFiles(folder)) return undefined;
  return folder;
}

/**
 * The temporary folder a path lies in, or undefined: a temporary name at the root of the scope, or a hidden one (`.scf-tmp`, `.tmp`) at
 * any depth, when HEAD tracks nothing in it. A visible name deeper down (`src/tmp/helper.ts`) is a folder of the project: not left out.
 * The path is relative to the scope; the result too. The shallowest folder wins.
 */
export function tempFolderOf(path: string, hasTrackedFiles: (folder: string) => boolean): string | undefined {
  const parts = path.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const name = parts[i] ?? "";
    if (!isTempFolderName(name) || (i > 0 && !name.startsWith("."))) continue;
    const folder = parts.slice(0, i + 1).join("/");
    if (!hasTrackedFiles(folder)) return folder;
  }
  return undefined;
}

/** The line for .git/info/exclude that keeps exactly this folder out: anchored, special characters escaped. */
export function excludeLine(folder: string): string | undefined {
  if (folder === "" || folder.includes("\n") || folder.includes("\r")) return undefined;
  let out = "";
  for (const ch of folder) out += ch === "\\" || ch === "*" || ch === "?" || ch === "[" ? `\\${ch}` : ch;
  if (out.endsWith(" ")) out = `${out.slice(0, -1)}\\ `;
  return `/${out}/`;
}

/** The exclude file with the line added, or undefined when the line is already there (so a second run adds nothing). */
export function withExcludeLine(text: string, line: string): string | undefined {
  if (text.split("\n").includes(line)) return undefined;
  return `${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
}

export type RefusalKind = "nested-repository" | "login-file" | "not-excludable" | "not-ignored";
export interface Refusal { path: string; kind: RefusalKind; detail?: string }
export interface Judgement { leftOut: string[]; refused: Refusal[] }
export interface StagedEntry { path: string; mode: string; headMode?: string }

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** What to do with the staged additions: which are under a left-out folder, which must stop the commit. */
export function judgeStaged(
  added: ReadonlyArray<StagedEntry>,
  o: { leftOutFolders: ReadonlySet<string>; gitmodulesPaths: ReadonlySet<string> },
): Judgement {
  const leftOut = new Set<string>();
  const refused: Refusal[] = [];
  for (const e of added) {
    const folder = [...o.leftOutFolders].find((f) => e.path === f || e.path.startsWith(`${f}/`));
    if (folder !== undefined) {
      leftOut.add(folder);
    } else if (e.mode === GITLINK && e.headMode !== GITLINK) {
      if (!o.gitmodulesPaths.has(e.path)) refused.push({ path: e.path, kind: "nested-repository" });
    } else if (e.headMode === undefined && isLoginFile(e.path)) {
      refused.push({ path: e.path, kind: "login-file" });
    }
  }
  return { leftOut: [...leftOut].sort(byCodeUnit), refused };
}

/** A path as shown: no control characters, cut to length. */
function shown(path: string): string {
  const clean = path.replace(/[\p{Cc}\p{Cf}]/gu, "?");
  return clean.length > MAX_PATH_CHARS ? `${clean.slice(0, MAX_PATH_CHARS)}…` : clean;
}

function refusalLine(r: Refusal): string {
  const p = shown(r.path);
  switch (r.kind) {
    case "nested-repository":
      return `commit guard: ${p} is a nested git repository (it has its own .git). Delete it, or name it in .gitmodules if the story needs it.`;
    case "login-file":
      return `commit guard: ${p} looks like a login or key file. A run never commits it: delete it, or commit it by hand if it belongs to the project.`;
    case "not-excludable":
      return `commit guard: ${p} is a temporary folder whose name cannot be excluded.`;
    case "not-ignored":
      return `commit guard: ${p}/ is a temporary folder that a project .gitignore rule keeps visible${r.detail ? ` (${shown(r.detail)})` : ""}. Remove that rule or the folder, then run again.`;
    default: {
      const never: never = r.kind;
      return String(never);
    }
  }
}

export function guardLines(j: Judgement): string[] {
  const all = [
    ...j.refused.map(refusalLine),
    ...j.leftOut.map((f) => `commit guard: left out ${shown(f)}/ (a temporary folder; excluded for this workspace in .git/info/exclude)`),
  ];
  const lines = all.slice(0, MAX_PATH_LINES);
  if (all.length > MAX_PATH_LINES) lines.push(`commit guard: … and ${all.length - MAX_PATH_LINES} more`);
  if (j.refused.length > 0) lines.push("commit guard: nothing was committed or pushed");
  return lines;
}

/** Runs git with the arguments; `env` is added to the environment of the call (stageWork sets GIT_INDEX_FILE). */
export type SyncGit = (args: string[], env?: Readonly<Record<string, string>>) => { status: number | null; stdout: string; stderr: string };

/** The file work of stageWork, behind an interface so the rules can be tested without a disk. */
export interface StageFs {
  /** Takes git's own lock of the index (`<index>.lock`), so no other git command changes the index meanwhile. Throws when it is held. */
  lockIndex(indexFile: string): void;
  /** Copies the index file to `to` (an index that does not exist yet is an empty one: nothing is copied). */
  copyIndex(from: string, to: string): void;
  /** Replaces the locked index with `copy` the way git does (the copy becomes `<index>.lock`, which is renamed to the index). The lock is gone after it. */
  publishIndex(copy: string, indexFile: string): void;
  /** Removes the copy. */
  discardCopy(copy: string): void;
  /** Gives the lock back. Only while the guard still owns it: after publishIndex the lock may be another command's. */
  unlockIndex(indexFile: string): void;
  /** Adds the line to the exclude file, once, replacing the file in one step. */
  appendExclude(file: string, line: string): void;
  /** The directories among `dirs` (relative to `cwd`, a trailing slash allowed) that hold their own `.git`, not counting `skip`. */
  nestedRepos(cwd: string, dirs: readonly string[], skip: ReadonlySet<string>): string[];
}

function must(git: SyncGit, args: string[]): string {
  const r = git(args);
  if (r.status !== 0) {
    throw new Error(`git ${args.find((a) => !a.startsWith("-")) ?? ""} failed: ${(r.stderr.split("\n")[0] ?? "").slice(0, 200)}`);
  }
  return r.stdout;
}

const LITERAL = "--literal-pathspecs";

/** The NUL-separated records of `git ls-files -s` or `git ls-tree -r`: `<mode> … <TAB> <path>`. */
function parseModes(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab > 0) m.set(rec.slice(tab + 1), rec.slice(0, rec.indexOf(" ")));
  }
  return m;
}

/** Path -> mode of the index. */
function indexModes(git: SyncGit): Map<string, string> {
  return parseModes(must(git, ["ls-files", "-s", "-z"]));
}

/** Path -> mode of HEAD (empty when HEAD does not exist yet). */
function headModes(git: SyncGit): Map<string, string> {
  if (git(["rev-parse", "-q", "--verify", "HEAD"]).status !== 0) return new Map();
  return parseModes(must(git, ["ls-tree", "-r", "-z", "HEAD"]));
}

/** True when the ignore rules ignore the folder (exit 0), false when not (exit 1); any other status throws. */
function ignoredFolder(git: SyncGit, rel: string): boolean {
  const r = git(["check-ignore", "--no-index", "-q", "--", `${rel}/`]);
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new Error(`git check-ignore failed: ${(r.stderr.split("\n")[0] ?? "").slice(0, 200)}`);
}

/** Untracked entries under the paths, directories with a trailing slash; folders whose content is all ignored are left out. */
function untracked(git: SyncGit, paths: readonly string[]): string[] {
  const out = must(git, [LITERAL, "ls-files", "-o", "--exclude-standard", "--directory", "--no-empty-directory", "-z", "--", ...paths]);
  return out.split("\0").filter((s) => s !== "");
}

/** Paths that the staged .gitmodules (the index copy, never the worktree one) declares as submodules. */
function gitmodulesPaths(git: SyncGit): Set<string> {
  const r = git(["config", "-z", "--blob=:.gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
  const paths = new Set<string>();
  if (r.status !== 0) return paths;
  for (const rec of r.stdout.split("\0")) {
    const nl = rec.indexOf("\n");
    if (nl > 0) paths.add(rec.slice(nl + 1));
  }
  return paths;
}

/** The staged additions: paths not in HEAD, and gitlinks that replace a tracked file or another gitlink. */
function addedEntries(index: ReadonlyMap<string, string>, head: ReadonlyMap<string, string>): StagedEntry[] {
  const out: StagedEntry[] = [];
  for (const [path, mode] of index) {
    const headMode = head.get(path);
    if (headMode === undefined) out.push({ path, mode });
    else if (mode === GITLINK && headMode !== GITLINK) out.push({ path, mode, headMode });
  }
  return out.sort((a, b) => byCodeUnit(a.path, b.path));
}

/** The writes and waits of addExcludeLine, injectable for tests. */
export interface ExcludeIo {
  write(fd: number, data: Uint8Array, offset: number, length: number): number;
  sleep(ms: number): void;
}

export const REAL_EXCLUDE_IO: ExcludeIo = {
  write: (fd, data, offset, length) => writeSync(fd, data, offset, length),
  sleep: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

const EXCLUDE_LOCK_TRIES = 40;
const EXCLUDE_LOCK_WAIT_MS = 25;

/** Writes all of data; loops over short writes; a write of 0 bytes throws. */
export function writeAll(fd: number, data: Uint8Array, write: ExcludeIo["write"]): void {
  let done = 0;
  while (done < data.length) {
    const n = write(fd, data, done, data.length - done);
    if (n <= 0) throw new Error("the exclude file could not be written (0 bytes written)");
    done += n;
  }
}

function errorCode(e: unknown): string | undefined {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;
}

/** Takes `<file>.lock` (created exclusively), retrying a bounded time while another writer holds it. Returns the open descriptor. */
function takeExcludeLock(lock: string, io: ExcludeIo): number {
  for (let attempt = 1; ; attempt++) {
    try {
      return openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
    } catch (e) {
      if (errorCode(e) !== "EEXIST") throw e;
      if (attempt >= EXCLUDE_LOCK_TRIES) {
        throw new Error(
          `another commit guard holds ${lock}: run again when it has ended (remove the file if no commit guard runs)`,
          { cause: e },
        );
      }
      io.sleep(EXCLUDE_LOCK_WAIT_MS);
    }
  }
}

/** The bytes and mode of the exclude file ("" and 0644 when it does not exist). Never follows a link, never blocks on a pipe. */
function readExclude(file: string): { bytes: Buffer; mode: number } {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (errorCode(e) === "ENOENT") return { bytes: Buffer.alloc(0), mode: 0o644 };
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("the exclude file is not a regular file");
    return { bytes: readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

/**
 * Adds the line to the exclude file once: under `<file>.lock`, the old bytes plus the line are written, fsynced and renamed into place.
 * The old file survives every failure; the lock file is removed again. (Cooperating writers use the same lock; an older guard that
 * appends without it is not excluded.)
 */
export function addExcludeLine(file: string, line: string, io: ExcludeIo = REAL_EXCLUDE_IO): void {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  let fd: number | undefined = takeExcludeLock(lock, io);
  try {
    const { bytes, mode } = readExclude(file);
    const add = withExcludeLine(bytes.toString("utf8"), line);
    if (add === undefined) {
      closeSync(fd);
      fd = undefined;
      rmSync(lock, { force: true });
      return;
    }
    writeAll(fd, Buffer.concat([bytes, Buffer.from(add)]), io.write);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(lock, file);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed or unusable: the lock file is removed below
      }
    }
    rmSync(lock, { force: true });
    throw e;
  }
}

/** The real file work: exclude file opened without following links, nested repositories found on disk. */
export const REAL_STAGE_FS: StageFs = {
  copyIndex(from: string, to: string): void {
    rmSync(to, { force: true });
    try {
      copyFileSync(from, to);
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
    }
  },
  lockIndex(indexFile: string): void {
    try {
      closeSync(openSync(`${indexFile}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644));
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "EEXIST") {
        throw new Error(`another git command holds ${indexFile}.lock: run again when it has ended`, { cause: e });
      }
      throw e;
    }
  },
  publishIndex(copy: string, indexFile: string): void {
    // the copy takes the place of the lock file, then the lock file becomes the index: one atomic rename, still under the lock
    renameSync(copy, `${indexFile}.lock`);
    renameSync(`${indexFile}.lock`, indexFile);
  },
  discardCopy(copy: string): void {
    rmSync(copy, { force: true });
  },
  unlockIndex(indexFile: string): void {
    rmSync(`${indexFile}.lock`, { force: true });
  },
  appendExclude(file: string, line: string): void {
    addExcludeLine(file, line);
  },
  nestedRepos(cwd: string, dirs: readonly string[], skip: ReadonlySet<string>): string[] {
    const found = new Set<string>();
    let visited = 0;
    const walk = (rel: string): void => {
      if (visited++ > WALK_LIMIT || skip.has(rel)) return;
      let names: Dirent[];
      try {
        names = readdirSync(join(cwd, rel), { withFileTypes: true });
      } catch {
        return;
      }
      if (names.some((d) => d.name === ".git")) {
        found.add(rel);
        return;
      }
      for (const d of names) if (d.isDirectory()) walk(`${rel}/${d.name}`);
    };
    for (const d of dirs) walk(d.replace(/\/$/, ""));
    return [...found].sort(byCodeUnit);
  },
};

function refuse(leftOut: ReadonlySet<string>, refused: Refusal[]): { ok: false; lines: string[] } {
  return { ok: false, lines: guardLines({ leftOut: [...leftOut].sort(byCodeUnit), refused }) };
}

/**
 * Stage the work in `scope` (the whole workspace when it is empty or ".") unless it must stop the commit. Temporary folders
 * at the top of the scope are excluded and kept out of the index, whether they are untracked or already staged (`git add -N`).
 * All index work happens on a copy of the index file: only a result that is not refused replaces the real index. A refusal leaves
 * the index, and with it anything staged before and the state of a merge in progress, as it was.
 */
export function stageWork(git: SyncGit, cwd: string, scope: readonly string[], fs: StageFs = REAL_STAGE_FS): { ok: boolean; lines: string[] } {
  const indexFile = resolve(cwd, must(git, ["rev-parse", "--git-path", "index"]).trim());
  const copy = `${indexFile}.guard-${process.pid}`;
  // the lock is held from before the copy to after the publication: a git command that runs meanwhile fails instead of being overwritten
  fs.lockIndex(indexFile);
  let owned = true;
  try {
    fs.copyIndex(indexFile, copy);
    const onCopy: SyncGit = (args) => git(args, { GIT_INDEX_FILE: copy });
    const result = stageInto(onCopy, cwd, scope, fs);
    if (result.ok) {
      fs.publishIndex(copy, indexFile);
      // the rename released the lock: from here on it may be another command's, and it is not removed
      owned = false;
    }
    return result;
  } finally {
    fs.discardCopy(copy);
    if (owned) fs.unlockIndex(indexFile);
  }
}

function stageInto(git: SyncGit, cwd: string, scope: readonly string[], fs: StageFs): { ok: boolean; lines: string[] } {
  const whole = scope.length === 0 || scope.includes(".");
  const paths = whole ? ["."] : [...scope];
  // a path prefix per scope folder; the workspace root counts as the empty prefix
  const prefixes = whole ? [""] : scope.map((s) => `${s.replace(/\/+$/, "")}/`);
  const inScope = (p: string): boolean => prefixes.some((b) => p.startsWith(b));
  const head = headModes(git);
  const index = indexModes(git);
  const trackedIn = (folder: string): boolean => [...head.keys()].some((p) => p.startsWith(`${folder}/`));

  // 1. candidates: untracked entries, first-level entries under a scope folder, and paths staged but not in HEAD
  // (folders as one entry for the nested-repository check; every untracked file, so a temporary folder deep inside a new folder shows)
  const entries = new Set<string>(untracked(git, paths));
  const dirEntries = [...entries];
  const files = must(git, [LITERAL, "ls-files", "-o", "--exclude-standard", "-z", "--", ...paths]);
  for (const s of files.split("\0")) if (s !== "") entries.add(s);
  for (const p of index.keys()) if (!head.has(p) && inScope(p)) entries.add(p);

  // 2. temporary folders (see tempFolderOf) that HEAD tracks nothing in
  const leftOut = new Set<string>();
  for (const e of entries) {
    for (const base of prefixes) {
      if (!e.startsWith(base)) continue;
      const sub = tempFolderOf(e.slice(base.length), (f) => trackedIn(`${base}${f}`));
      if (sub !== undefined) leftOut.add(`${base}${sub}`);
    }
  }
  const refused: Refusal[] = [];
  const excludeFile = resolve(cwd, must(git, ["rev-parse", "--git-path", "info/exclude"]).trim());
  for (const folder of [...leftOut].sort(byCodeUnit)) {
    const line = excludeLine(folder);
    if (line === undefined) {
      refused.push({ path: folder, kind: "not-excludable" });
      leftOut.delete(folder);
      continue;
    }
    fs.appendExclude(excludeFile, line);
    // check-ignore -q exits 0 only when the folder is ignored; a project negation makes it visible again.
    // --no-index: a folder staged before (git add -N) is judged by the rules alone
    if (git(["check-ignore", "--no-index", "-q", "--", `${folder}/`]).status !== 0) {
      const why = git(["check-ignore", "--no-index", "-v", "--", `${folder}/`]).stdout.split("\n")[0]?.replace("\t", " ");
      refused.push({ path: folder, kind: "not-ignored", detail: why });
      leftOut.delete(folder);
    }
  }

  // 3. a nested repository that is not left out, also one without a commit (checked before `git add` can unpack it)
  const underLeftOut = (e: string): boolean => [...leftOut].some((f) => e === `${f}/` || e.startsWith(`${f}/`));
  const dirs = dirEntries.filter((e) => e.endsWith("/") && !underLeftOut(e));
  // A nested repository in an ignored folder is never added, so it does not stop the commit, unless HEAD or the index
  // has paths there. A failing check-ignore throws here, before anything is staged.
  const trackedAt = (rel: string): boolean => [...head.keys(), ...index.keys()].some((p) => p === rel || p.startsWith(`${rel}/`));
  for (const rel of fs.nestedRepos(cwd, dirs, leftOut)) {
    if (ignoredFolder(git, rel) && !trackedAt(rel)) continue;
    refused.push({ path: rel, kind: "nested-repository" });
  }
  if (refused.length > 0) return refuse(leftOut, refused);

  // 4. the left-out folders leave the index (an earlier `git add -N` may have put them there), then stage the rest
  if (leftOut.size > 0) must(git, [LITERAL, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...leftOut]);
  must(git, [LITERAL, "add", "-A", "--", ...paths]);

  // 5. judge what is staged now
  const added = addedEntries(indexModes(git), head);
  const j = judgeStaged(added, {
    leftOutFolders: leftOut,
    gitmodulesPaths: added.some((a) => a.mode === GITLINK) ? gitmodulesPaths(git) : new Set<string>(),
  });
  if (j.leftOut.length > 0) must(git, [LITERAL, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...j.leftOut]);
  if (j.refused.length > 0) return refuse(leftOut, j.refused);
  return { ok: true, lines: guardLines({ leftOut: [...leftOut].sort(byCodeUnit), refused: [] }) };
}
