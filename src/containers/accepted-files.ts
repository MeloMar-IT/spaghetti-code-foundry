import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, posix } from "node:path";
import { ACCEPTANCE_RECORD_RE, ACCEPTED_PATH, BLOCKING_FILE, GATE_DIR, GATE_FILE_MAX } from "../gate-files.js";
import { MOUNTS } from "./args.js";
import { RUN_FILES } from "./run-files.js";

/**
 * The accepted findings of a run in a run container (#1721). In a container the run folder is the `files` folder, which every step
 * can write, so the gate must not read `logs/security-accepted.json` from there. The server copies its own file (written only by the
 * server, in the real run folder) into the request folder, which only the server writes and the container mounts read-only, and names
 * that path in the step's environment. The gate reads only that path when the variable is set.
 */

/** The variable that names the file; set by the server for every step of a run container, after the step's own variables. */
export const ACCEPTED_ENV = "FACTORY_SECURITY_ACCEPTED_FILE";
const IN_REQUESTS = "security";
const NAME = "accepted.json";
export const ACCEPTED_IN_CONTAINER = posix.join(MOUNTS.requests.target, IN_REQUESTS, NAME);

/** Copies one plain file without following a link: a new temp file, then a rename over the name. False when it cannot. */
function copyOne(from: string, to: string): boolean {
  let fd: number | undefined;
  const tmp = join(to, "..", `.scf-${randomBytes(8).toString("hex")}`);
  try {
    fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > GATE_FILE_MAX) return false;
    writeFileSync(tmp, readFileSync(fd), { flag: "wx", mode: 0o600 });
    renameSync(tmp, to);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Makes the server's file of accepted findings readable in the run container, as it is now. A missing, unreadable or too large file
 * removes the copy, so what an earlier step was given never counts for this one (fail closed). Never throws.
 */
export function giveAcceptedFindings(c: { readonly runDir: string; readonly requestsDir: string }): void {
  const dir = join(c.requestsDir, IN_REQUESTS);
  const to = join(dir, NAME);
  try {
    const there = lstatSync(dir, { throwIfNoEntry: false });
    if (there && !there.isDirectory()) rmSync(dir, { force: true }); // a link goes, never what it points to
    // no file of the server, no folder: a run with no acceptance leaves the request folder as it was
    if (lstatSync(join(c.runDir, ACCEPTED_PATH), { throwIfNoEntry: false }) === undefined) {
      rmSync(to, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!copyOne(join(c.runDir, ACCEPTED_PATH), to)) rmSync(to, { force: true });
  } catch {
    try {
      rmSync(to, { force: true });
    } catch {
      // nothing more can be done: the step finds no copy, or a copy it cannot trust is not there either
    }
  }
}

/** The commit the merge gate approved (#1861): the name of the file the gate writes, the variable that names the server's copy, and where the copy is. */
const APPROVED_FILE = "approved";
const COMMIT_LINE = /^[0-9a-f]{40,64}\n?$/;
export const APPROVED_ENV = "FACTORY_MERGE_APPROVED_FILE";
export const APPROVED_IN_CONTAINER = posix.join(MOUNTS.requests.target, IN_REQUESTS, "merge-approved");

/**
 * Makes the commit the merge gate approved readable in the run container, from the server's copy (see takeGateFiles). No copy removes
 * the file, so an approval of an earlier step never counts (fail closed). Never throws.
 */
export function giveGateApproval(c: { readonly runDir: string; readonly requestsDir: string }): void {
  const dir = join(c.requestsDir, IN_REQUESTS);
  const to = join(dir, "merge-approved");
  try {
    const there = lstatSync(dir, { throwIfNoEntry: false });
    if (there && !there.isDirectory()) rmSync(dir, { force: true });
    const text = readPlain(join(c.runDir, GATE_DIR, APPROVED_FILE), 200);
    if (text === undefined || !COMMIT_LINE.test(text)) {
      rmSync(to, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeWhole(to, text);
  } catch {
    try {
      rmSync(to, { force: true });
    } catch {
      // nothing more can be done: the step finds no copy, so no approval counts
    }
  }
}

/** The variable that names the server's copy of the approved commit (#1722); set by the server for every step of a run container. */
export const MERGE_APPROVAL_ENV = "FACTORY_MERGE_APPROVAL_FILE";
const APPROVAL_NAME = "merge-approval-commit";
export const MERGE_APPROVAL_IN_CONTAINER = posix.join(MOUNTS.requests.target, IN_REQUESTS, APPROVAL_NAME);

/**
 * Makes the commit an outside gate approved (#1722) readable in the run container, as the server holds it now. The server's file is not in
 * the list of exchanged files, so a step cannot write it; a step that writes `files/merge-approval-commit` changes nothing the push steps read.
 * No approval, or one that cannot be read, removes the copy (fail closed). Never throws.
 */
export function giveMergeApproval(c: { readonly runDir: string; readonly requestsDir: string }): void {
  const dir = join(c.requestsDir, IN_REQUESTS);
  const to = join(dir, APPROVAL_NAME);
  try {
    const there = lstatSync(dir, { throwIfNoEntry: false });
    if (there && !there.isDirectory()) rmSync(dir, { force: true });
    if (lstatSync(join(c.runDir, APPROVAL_NAME), { throwIfNoEntry: false }) === undefined) {
      rmSync(to, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!copyOne(join(c.runDir, APPROVAL_NAME), to)) rmSync(to, { force: true });
  } catch {
    try {
      rmSync(to, { force: true });
    } catch {
      // nothing more can be done: a copy that cannot be removed is compared with the branch tip by the push step
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The text of a plain file of at most `max` bytes, without following a link; undefined otherwise. */
function readPlain(path: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    return s.isFile() && s.size <= max ? readFileSync(fd, "utf8") : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A new temp file, then a rename over the name. */
function writeWhole(to: string, text: string): void {
  mkdirSync(join(to, ".."), { recursive: true });
  const tmp = join(to, "..", `.scf-${randomBytes(8).toString("hex")}`);
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, to);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Error codes that tell a file is not there to hand over: a confirmed removal (a missing path, or a link, which is never followed). */
const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EMLINK"]);

/**
 * The text of a plain file of at most `max` bytes, without following a link (#1897). Undefined when the file is confirmed gone: none, a link,
 * not a plain file or too large. Any other error (EACCES, EIO, EMFILE, ...) is thrown: an unreadable file is not a removed one.
 */
function readFromBox(path: string, max: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (GONE.has((e as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw e;
  }
  try {
    const s = fstatSync(fd);
    return s.isFile() && s.size <= max ? readFileSync(fd, "utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}

/** The entries of the server's own acceptance file: none when it is missing or has no usable content; any other read error is thrown (#1897). */
function readServerList(path: string): unknown[] {
  const text = readFromBox(path, GATE_FILE_MAX);
  if (text === undefined) return [];
  try {
    const doc: unknown = JSON.parse(text);
    return isRecord(doc) && Array.isArray(doc.accepted) ? doc.accepted : [];
  } catch {
    return [];
  }
}

const KEYS = ["fingerprint", "commit", "by", "at", "reason"] as const;

/** True when every entry of a gate record is an acceptance that the server itself stored (who, when, why, fingerprint, commit). */
function backedByServer(text: string, server: readonly unknown[]): boolean {
  try {
    const doc: unknown = JSON.parse(text);
    if (!isRecord(doc) || !Array.isArray(doc.accepted) || doc.accepted.length === 0) return false;
    return doc.accepted.every((e: unknown) => isRecord(e) && server.some((s) => isRecord(s) && KEYS.every((k) => e[k] === s[k])));
  } catch {
    return false;
  }
}

/** The folder in the run folder that keeps the gate's files a failed take could not hand over (#1897). */
export const PENDING_GATE_DIR = "pending-gate";
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * After a step of a run container (#1721): what the security gate left in the container's `merge-gate` folder goes to the run folder, where the
 * server reads it. The list of blocking findings is copied as it is (the reader of the API checks it), and removed when the step removed it. A
 * record of applied acceptances is copied only when its name is the hash of its content and every entry in it is one the server stored itself,
 * so a step cannot put an acceptance into the evidence. Plain files only; never follows a link.
 *
 * Throws (#1897) after it has tried every file, with the first error. A file that cannot be read is not a removed one: the server's copy of the
 * list stays (the copy of the approval goes, fail closed). The server's list is removed only when the step passed (an approval in the
 * container); a step with no list and no pass keeps the server's list. The list and the records that were not taken are copied to
 * `pending-gate` for the next take, which uses the list only when the container has neither a list nor an approval; an approval is never
 * taken from pending. The folder is removed after a complete take. What the container holds now always wins.
 */
export function takeGateFiles(runDir: string): void {
  const from = join(runDir, RUN_FILES, GATE_DIR);
  const to = join(runDir, GATE_DIR);
  const pending = join(runDir, PENDING_GATE_DIR);
  const folder = lstatSync(from, { throwIfNoEntry: false })?.isDirectory() === true;
  const state: { failure?: { error: unknown } } = {}; // an object: the closures below set it
  const handled = new Set<string>();
  const attempt = (name: string, fn: () => void): void => {
    try {
      fn();
      handled.add(name);
    } catch (e) {
      state.failure ??= { error: e };
    }
  };
  const fromBox = (name: string, max: number): string | undefined => (folder ? readFromBox(join(from, name), max) : undefined);
  // a file of the container that this take did not hand over is kept in pending, for the next take (#1897)
  const keepPending = (name: string): void => {
    try {
      const text = fromBox(name, GATE_FILE_MAX);
      if (text !== undefined) writeWhole(join(pending, name), text);
    } catch {
      // best effort: the container keeps the file, and the error of the take is the one that counts
    }
  };
  const readDir = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch (e) {
      if (GONE.has((e as NodeJS.ErrnoException).code ?? "")) return [];
      throw e;
    }
  };
  // the commit the gate approved (#1861): kept in the server's own run folder, from where giveGateApproval hands it to the next step.
  // The gate removes its approval on every pass that is not clean, so an approval in the container means the last pass passed (#1897).
  // An approval is never taken from pending: an old one must not count after a rerun.
  let passed = false;
  attempt(APPROVED_FILE, () => {
    let approved: string | undefined;
    try {
      approved = fromBox(APPROVED_FILE, 200);
    } catch (e) {
      rmSync(join(to, APPROVED_FILE), { force: true }); // in doubt, no approval counts
      throw e;
    }
    if (approved !== undefined && COMMIT_LINE.test(approved)) {
      writeWhole(join(to, APPROVED_FILE), approved);
      passed = true;
    } else rmSync(join(to, APPROVED_FILE), { force: true });
  });
  attempt(BLOCKING_FILE, () => {
    const list = fromBox(BLOCKING_FILE, GATE_FILE_MAX);
    if (list !== undefined) writeWhole(join(to, BLOCKING_FILE), list);
    else if (passed) rmSync(join(to, BLOCKING_FILE), { force: true }); // a pass removed the list on purpose
    else {
      // no list and no pass: the gate's start removed it, or the step failed before it wrote. The list of an earlier take is kept,
      // and otherwise the server's own list stays: a stale block, never a lost one (#1897)
      const kept = readFromBox(join(pending, BLOCKING_FILE), GATE_FILE_MAX);
      if (kept !== undefined) writeWhole(join(to, BLOCKING_FILE), kept);
    }
  });
  let inBox: string[] = [];
  let names: string[] = [];
  attempt("(names)", () => {
    inBox = folder ? readDir(from).filter((n) => ACCEPTANCE_RECORD_RE.test(n)) : [];
    names = [...new Set([...inBox, ...readDir(pending).filter((n) => ACCEPTANCE_RECORD_RE.test(n))])].sort(byName);
  });
  let server: unknown[] | undefined;
  for (const name of names) {
    attempt(name, () => {
      if (existsSync(join(to, name))) return;
      server ??= readServerList(join(runDir, ACCEPTED_PATH));
      const text = fromBox(name, GATE_FILE_MAX) ?? readFromBox(join(pending, name), GATE_FILE_MAX);
      if (text === undefined || name !== `acceptance-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json` || !backedByServer(text, server)) return;
      writeWhole(join(to, name), text);
    });
  }
  if (state.failure) {
    // the list and the records that were not handed over wait in pending; the approval does not (it stays in the container, and an
    // approval that is gone from there counts for nothing). A failed copy here is no worse than the take's own error (#1897)
    if (folder) {
      if (!handled.has(BLOCKING_FILE)) keepPending(BLOCKING_FILE);
      for (const name of inBox) if (!handled.has(name)) keepPending(name);
    }
    throw state.failure.error;
  }
  rmSync(pending, { recursive: true, force: true });
}
