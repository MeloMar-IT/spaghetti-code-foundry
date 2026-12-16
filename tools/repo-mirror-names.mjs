// The names and folders of tools/repo-mirror: where the mirror of a repository is, which addresses it fetches, and the record of
// a clone into a destination folder.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
 * Empties a folder and removes the evidence last: every other entry, then the entries of .git other than config and the
 * marker, then .git/config, then the marker, then .git. A cleanup that is cut off keeps the evidence for the next try.
 * Never throws.
 */
export function emptyFolder(dest) {
  const rm = (p) => rmSync(p, { recursive: true, force: true });
  try {
    for (const f of readdirSync(dest)) if (f !== ".git") rm(join(dest, f));
    const git = join(dest, ".git");
    if (existsSync(git)) {
      for (const f of readdirSync(git)) if (f !== "config" && f !== CUT_OFF_MARK) rm(join(git, f));
      rm(join(git, "config"));
      rm(join(git, CUT_OFF_MARK));
      rm(git);
    }
  } catch {
    // the caller sees a folder that is not empty and clones again, which fails clearly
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
