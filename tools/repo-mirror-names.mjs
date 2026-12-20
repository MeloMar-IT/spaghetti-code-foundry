// The names and folders of tools/repo-mirror: where the mirror of a repository is, which addresses it fetches, and the record of
// a clone into a destination folder.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The data folder, found like tools/area-lock does; undefined when it was moved and is missing. */
function dataHome() {
  const oldHome = join(homedir(), ".claude-factory"), newHome = join(homedir(), ".spaghetti-code-foundry");
  const explicit = process.env.SCF_HOME || process.env.FACTORY_HOME;
  if (explicit) return explicit;
  if (!existsSync(newHome) && existsSync(join(oldHome, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"))) return undefined;
  return existsSync(newHome) || !existsSync(oldHome) ? newHome : oldHome;
}

/** [owner, name] in lowercase, or undefined. The same rule as mirrorRepoParts() in src/engine/repo-mirror.ts. */
export function repoParts(github) {
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9_-][a-z0-9_.-]*)$/.exec((github ?? "").toLowerCase());
  if (!m) return undefined;
  return m[2] === ".." || m[2].endsWith(".git") ? undefined : [m[1], m[2]];
}

/** The folder of this mirror, or { why } when it cannot be used. */
export function locate() {
  const id = process.env.FACTORY_MIRROR_ID ?? "";
  if (!id) return { why: "", quiet: true };
  if (!/^[0-9a-f]{32}$/.test(id)) return { why: "bad mirror id" };
  const parts = repoParts(process.env.FACTORY_VAR_GITHUB_REPO);
  if (!parts) return { why: "not a GitHub repository" };
  if (process.env.FACTORY_LOCAL_REPO_DIR) return { why: "a local project" };
  const home = dataHome();
  if (!home) return { why: "the data folder was moved" };
  return { parts, dir: join(home, "mirrors", parts[0], parts[1], id) };
}

/** The address must be https without a user name, ssh or scp-style, and name the same repository. */
export function urlProblem(url, parts) {
  if (!url) return "no repository address";
  let path;
  const scp = /^git@github\.com:(.+)$/.exec(url);
  if (scp) path = scp[1];
  else {
    let u;
    try {
      u = new URL(url);
    } catch {
      return "the repository address is not valid";
    }
    if (u.protocol === "https:") {
      if (u.username || u.password) return "the repository address holds a sign-in";
    } else if (u.protocol === "ssh:") {
      if (u.password) return "the repository address holds a sign-in";
    } else return "the repository address is not https or ssh";
    path = u.pathname.replace(/^\/+/, "");
  }
  const named = path.replace(/\.git$/, "").replace(/(?<!\/)\/+$/, "").toLowerCase();
  return named === `${parts[0]}/${parts[1]}` ? "" : "the address names another repository";
}

/**
 * What to do with HEAD of the mirror after a fetch that may have stopped halfway. `pending` is the default branch that fetch
 * was moving HEAD to (undefined when none). "clear": HEAD resolves, so only the pending name goes. "point": HEAD does not
 * resolve and the pending branch does, so HEAD is pointed at it. "none": nothing to do, or nothing usable.
 */
export function headRepair({ pending, headOk, pendingOk }) {
  if (pending === undefined || pending === "") return "none";
  if (headOk) return "clear";
  return pendingOk ? "point" : "none";
}

/** The clone record: the mirror folder the clone came from and the address it is for. Undefined when the text is not one. */
export function readRecord(text) {
  try {
    const r = JSON.parse(text);
    return typeof r?.repo === "string" && typeof r?.url === "string" ? { repo: r.repo, url: r.url } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a clone record says about its checkout. "unfinished": the clone was cut off, so the folder may be emptied. It
 * needs positive evidence: the config is gone, or origin still is the mirror folder (set-url never ran). "finished": origin
 * is the address the clone was made for, so only the record is removed. "ambiguous": anything else, left as it is.
 * `origin` is the origin address, or null when the config has no origin.
 */
export function cleanupVerdict({ record, hasConfig, origin }) {
  if (!record) return "ambiguous";
  if (!hasConfig) return "unfinished";
  if (origin === record.url) return "finished";
  if (origin === record.repo) return "unfinished";
  return "ambiguous";
}

/** The record of a clone into this folder that has not ended; it is in the mirror folder, outside the workspace. */
export const recordOf = (idDir, dest) => join(idDir, `clone-${createHash("sha256").update(realpathSync(dest)).digest("hex")}`);

/** The file in .git that marks a clone cut off by recover (#1394); it is removed after the config, last of all but .git. */
export const CUT_OFF_MARK = "scf-cut-off";

/**
 * The marker of a cleanup next to .git. It outlives .git and is removed last, so a cleanup that stops with only an empty
 * .git left is still known (#1456).
 */
export const CUT_OFF_FILE = ".scf-cut-off";

/** The lstat of a path (a link is not followed), or undefined. */
function entry(path) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Whether a cleanup of this folder has started: .git holds the marker, or nothing is left but an empty .git (a real
 * folder) and/or a marker next to it that is a regular file. A .git that holds anything without its own marker may hold
 * local work, so the outer marker alone never counts for it. Never throws.
 */
export function cleanupStarted(dest) {
  try {
    const git = join(dest, ".git");
    if (existsSync(join(git, CUT_OFF_MARK))) return true;
    const names = readdirSync(dest);
    if (names.some((n) => n !== ".git" && n !== CUT_OFF_FILE)) return false;
    const hasGit = names.includes(".git");
    if (hasGit && !(lstatSync(git).isDirectory() && readdirSync(git).length === 0)) return false;
    if (names.includes(CUT_OFF_FILE)) return lstatSync(join(dest, CUT_OFF_FILE)).isFile();
    return hasGit;
  } catch {
    return false;
  }
}

/** Makes an empty marker file. A file that is there is not truncated; a link is replaced, never written through. */
function writeMarker(path) {
  const found = entry(path);
  if (found?.isFile()) return;
  if (found) rmSync(path, { recursive: true, force: true });
  writeFileSync(path, "", { flag: "wx" });
}

/**
 * Writes both markers before anything is removed. The one in .git goes first: git does not see it, so a stop between
 * the two cannot look like local work. Throws when a marker cannot be written.
 */
export function markCleanup(dest) {
  const git = join(dest, ".git");
  if (entry(git)?.isDirectory()) writeMarker(join(git, CUT_OFF_MARK));
  writeMarker(join(dest, CUT_OFF_FILE));
}

/**
 * Writes the clone record of a cleanup, in the format every version of repo-mirror reads, so that an older one also
 * finishes it after a rollback (#1456). Returns the path of the record. Throws when it cannot be written.
 */
export function writeCleanupRecord(idDir, dest, repo, url) {
  let tmp;
  try {
    mkdirSync(idDir, { recursive: true, mode: 0o700 });
    const record = recordOf(idDir, dest);
    tmp = `${record}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify({ repo, url }), { flag: "wx" });
    renameSync(tmp, record);
    return record;
  } catch (cause) {
    try {
      if (tmp) rmSync(tmp, { force: true });
    } catch {
      // a temporary file that stays is never read
    }
    throw new Error("the clone record could not be written", { cause });
  }
}

/**
 * Empties a folder and removes the evidence last: every other entry, then the entries of .git other than config and the
 * marker, then .git/config, then the marker, then .git, then the marker next to it. A cleanup that is cut off keeps the
 * evidence for the next try. A .git that is a link is removed as a link. Never throws.
 */
export function emptyFolder(dest) {
  const rm = (p) => rmSync(p, { recursive: true, force: true });
  try {
    for (const f of readdirSync(dest)) if (f !== ".git" && f !== CUT_OFF_FILE) rm(join(dest, f));
    const git = join(dest, ".git");
    if (entry(git)?.isDirectory()) {
      for (const f of readdirSync(git)) if (f !== "config" && f !== CUT_OFF_MARK) rm(join(git, f));
      rm(join(git, "config"));
      rm(join(git, CUT_OFF_MARK));
    }
    rm(git);
    rm(join(dest, CUT_OFF_FILE));
  } catch {
    // the caller sees a folder that is not empty and clones again, which fails clearly
  }
}

/**
 * Whether `path` is on the same volume as `parent`: a rename cannot cross one. `stat` is lstat unless a test passes a fake.
 */
export function sameVolume(path, parent, stat = lstatSync) {
  return stat(path).dev === stat(parent).dev;
}

/**
 * Empties a cut-off clone when no clone record can be written (no mirror id, #1594). After a rollback, the old flow goes on
 * with a .git that works or with no .git at all, so a .git that holds anything is never removed piece by piece. Order: the
 * working files; a new private folder next to `dest` (a real path); the outer marker (a stop never leaves only that); one
 * rename of .git into the new folder; then that folder is deleted. When the folder cannot be made or the rename fails, .git
 * stays. When .git would have to cross a volume, nothing is removed at all. Outside `dest` only the folder made by this call
 * is deleted. Returns "" when done, or the path of a moved .git that could not be deleted. Never throws.
 */
export function emptyUnrecorded(dest) {
  try {
    const git = join(dest, ".git");
    const found = entry(git);
    const moves = !!found?.isDirectory() && readdirSync(git).length > 0;
    if (moves && !sameVolume(dest, dirname(dest))) return ""; // checked first: a stop here changes nothing
    for (const f of readdirSync(dest)) if (f !== ".git" && f !== CUT_OFF_FILE) rmSync(join(dest, f), { recursive: true, force: true });
    if (readdirSync(dest).some((f) => f !== ".git" && f !== CUT_OFF_FILE)) return "";
    const marker = join(dest, CUT_OFF_FILE);
    if (moves) return moveOut(git, marker, join(dirname(dest), `${basename(dest)}.scf-cut-off-`));
    rmSync(marker, { recursive: true, force: true });
    // an empty folder, or a link or a file: one step each, and the target of a link is not touched
    if (found?.isDirectory()) rmdirSync(git);
    else if (found) unlinkSync(git);
    return "";
  } catch {
    return ""; // the caller sees a folder that is not empty
  }
}

/**
 * Moves `git` into a new folder named after `prefix` with one rename, then deletes that folder. Returns "" or the path of
 * the folder when it could not be deleted. Throws when it cannot move (the folder made for it is removed again).
 */
function moveOut(git, marker, prefix) {
  const trash = mkdtempSync(prefix);
  try {
    rmSync(marker, { recursive: true, force: true });
    renameSync(git, join(trash, "git"));
  } catch (e) {
    rmdirSync(trash); // still empty
    throw e;
  }
  try {
    rmSync(trash, { recursive: true, force: true });
    return "";
  } catch {
    return trash; // outside the workspace: it costs disk space only, and the caller names it
  }
}

/**
 * Local work, from `git status --porcelain --ignored` and `git rev-list --all --not <origin refs>`. Any output, or any
 * failure of git, counts as work: unknown is never deleted.
 */
export function hasLocalWork({ status, revs }) {
  return status.code !== 0 || status.out.trim() !== "" || revs.code !== 0 || revs.out.trim() !== "";
}

/** True for an absolute local path .../mirrors/<owner>/<name>/<32 hex>/repo.git of the repository `parts` ([owner, name]). */
export function mirrorCheckout(origin, parts) {
  if (typeof origin !== "string" || !parts || !origin.startsWith("/") || origin.includes("://")) return false;
  const m = /\/mirrors\/([^/]+)\/([^/]+)\/[0-9a-f]{32}\/repo\.git\/?$/.exec(origin);
  return !!m && m[1].toLowerCase() === parts[0] && m[2].toLowerCase() === parts[1];
}

/** Empties a clone that did not end; its record stays until the folder is really empty. */
export function dropClone(dest, record) {
  emptyFolder(dest);
  try {
    if (readdirSync(dest).length === 0) rmSync(record, { force: true });
  } catch {
    // the record stays: `recover` finishes this
  }
}
