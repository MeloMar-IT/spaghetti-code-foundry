// The recovery record of tools/rule-fix.mjs (#2064): what the formatter step saves before the formatter runs, so a run that is stopped
// while the formatter writes can put the story's files back on the next start. The record is the folder `rule-fix-pending/` of the run
// folder: the copies, a copy of the git index, and `manifest.json`, which is written last and atomically. Removing the manifest is
// what records that the step is done with it. Nothing here follows a link.
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STATE_DIR = "rule-fix-pending";
export const MANIFEST = "manifest.json";
const HEX64 = /^[0-9a-f]{64}$/;

/** A new file for a log or a copy: what is at the path is removed first (a link itself, never its target), then it is made with O_EXCL | O_NOFOLLOW. */
export function openNew(file) {
  rmSync(file, { force: true });
  return openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
}

/** Writes a new file and flushes it to the disk before it is closed. */
export function writeNew(file, content) {
  const fd = openNew(file);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** The SHA-256 of findings.json, or "none" when it is not there. Any other read error throws: it is never taken as a match. */
export function findingsDigest(runDir) {
  try {
    return sha256(readFileSync(join(runDir, "findings.json")));
  } catch (e) {
    if (e?.code === "ENOENT") return "none";
    throw new Error("findings.json cannot be read", { cause: e });
  }
}

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** Whether a path of the manifest is a plain relative path of the checkout, not under .git. */
function pathOk(p) {
  if (typeof p !== "string" || !p || p.includes("\0") || p.startsWith("/")) return false;
  const parts = p.split("/");
  // A case-insensitive file system (macOS, Windows) treats `.GIT` as `.git`: the check ignores the letter case of the first part.
  return !parts.some((s) => s === "" || s === "." || s === "..") && parts[0].normalize("NFD").toLowerCase() !== ".git";
}

/** "" when the manifest is valid, else the reason. */
export function checkManifest(data) {
  if (!isObject(data)) return "the manifest is not an object";
  if (data.version !== 1) return "the manifest version is not known";
  if (typeof data.id !== "string" || !/^[0-9a-f]{12}$/.test(data.id)) return "the manifest id is not valid";
  if (typeof data.head !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(data.head)) return "the manifest head is not valid";
  if (typeof data.findings !== "string" || !(data.findings === "none" || HEX64.test(data.findings))) return "the manifest findings digest is not valid";
  if (!Array.isArray(data.paths) || !Array.isArray(data.files)) return "the manifest has no path list";
  for (const p of data.paths) if (!pathOk(p)) return `the path ${typeof p === "string" ? JSON.stringify(p.slice(0, 80)) : "(not text)"} is not allowed`;
  if (new Set(data.paths).size !== data.paths.length) return "a path is listed twice";
  if (!isObject(data.index) || data.index.copy !== "index" || typeof data.index.sha256 !== "string" || !HEX64.test(data.index.sha256)) return "the index copy is not valid";
  const seen = new Set();
  const copies = new Set();
  for (const f of data.files) {
    if (!isObject(f) || !pathOk(f.path)) return "a file entry has no allowed path";
    if (seen.has(f.path)) return `a path is listed twice in the files (${JSON.stringify(f.path.slice(0, 80))})`;
    seen.add(f.path);
    if (f.exists === false) continue;
    if (f.exists !== true) return `the entry of ${JSON.stringify(f.path.slice(0, 80))} has no state`;
    if (typeof f.link === "string") continue;
    if (!Number.isInteger(f.mode) || f.mode < 0 || f.mode > 0o777) return `the mode of ${JSON.stringify(f.path.slice(0, 80))} is not valid`;
    if (typeof f.copy !== "string" || !/^\d{1,9}$/.test(f.copy) || copies.has(f.copy)) return `the copy name of ${JSON.stringify(f.path.slice(0, 80))} is not valid`;
    copies.add(f.copy);
    if (typeof f.sha256 !== "string" || !HEX64.test(f.sha256)) return `the hash of ${JSON.stringify(f.path.slice(0, 80))} is not valid`;
  }
  if (seen.size !== data.paths.length || data.paths.some((p) => !seen.has(p))) return "the files and the paths do not match";
  return "";
}

/** Writes the manifest last: a temporary file, flushed, renamed. A manifest the reader would refuse is never written. */
export function writeManifest(dir, data) {
  const reason = checkManifest(data);
  if (reason) throw new Error(`the manifest would not be accepted (${reason})`);
  const tmp = join(dir, `${MANIFEST}.tmp`);
  try {
    writeNew(tmp, JSON.stringify(data));
    renameSync(tmp, join(dir, MANIFEST));
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the original error is the one to report
    }
    throw e;
  }
}

const lstatOrNone = (file) => {
  try {
    return lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  }
};

/** The manifest of an unfinished record, or undefined when there is none. Throws Error(reason) when it is there and cannot be used. */
export function readManifest(dir) {
  const st = lstatOrNone(dir);
  if (!st) return undefined;
  if (!st.isDirectory()) throw new Error(`${STATE_DIR} is not a plain folder`);
  const file = join(dir, MANIFEST);
  const ms = lstatOrNone(file);
  if (!ms) return undefined;
  if (!ms.isFile()) throw new Error("the manifest is not a plain file");
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error("the manifest cannot be read as JSON", { cause: e });
  }
  const reason = checkManifest(data);
  if (reason) throw new Error(reason);
  return data;
}

/** The content of a copy: a plain file whose SHA-256 is the one in the manifest. */
export function readCopy(dir, name, hash) {
  const file = join(dir, name);
  const st = lstatOrNone(file);
  if (!st || !st.isFile()) throw new Error(`the copy ${name} is missing or not a plain file`);
  const buf = readFileSync(file);
  if (sha256(buf) !== hash) throw new Error(`the copy ${name} does not have the saved content`);
  return buf;
}

/** Records that the step is done with the record: the manifest is removed. Throws when it is still there. */
export function clearManifest(dir) {
  rmSync(join(dir, MANIFEST), { force: true });
  rmSync(join(dir, `${MANIFEST}.tmp`), { force: true });
  if (lstatOrNone(join(dir, MANIFEST))) throw new Error("the manifest is still there");
}

/** Removes the folder of the record (after the manifest is gone). Throws when it is still there. */
export function removeRecord(dir) {
  rmSync(dir, { recursive: true, force: true });
  if (lstatOrNone(dir)) throw new Error(`${STATE_DIR} is still there`);
}
