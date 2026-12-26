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

/** The entries of the server's own acceptance file; none when it is missing or cannot be read. */
function serverAccepted(runDir: string): unknown[] {
  const text = readPlain(join(runDir, ACCEPTED_PATH), GATE_FILE_MAX);
  try {
    const doc: unknown = text === undefined ? undefined : JSON.parse(text);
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

/**
 * After a step of a run container (#1721): what the security gate left in the container's `merge-gate` folder goes to the run folder, where the
 * server reads it. The list of blocking findings is copied as it is (the reader of the API checks it), and removed when the step removed it. A
 * record of applied acceptances is copied only when its name is the hash of its content and every entry in it is one the server stored itself,
 * so a step cannot put an acceptance into the evidence. Plain files only; never follows a link; never throws.
 */
export function takeGateFiles(runDir: string): void {
  try {
    const from = join(runDir, RUN_FILES, GATE_DIR);
    const to = join(runDir, GATE_DIR);
    const folder = lstatSync(from, { throwIfNoEntry: false })?.isDirectory() === true;
    const list = folder ? readPlain(join(from, BLOCKING_FILE), GATE_FILE_MAX) : undefined;
    if (list === undefined) rmSync(join(to, BLOCKING_FILE), { force: true });
    else writeWhole(join(to, BLOCKING_FILE), list);
    // the commit the gate approved (#1861): kept in the server's own run folder, from where giveGateApproval hands it to the next step
    const approved = folder ? readPlain(join(from, APPROVED_FILE), 200) : undefined;
    if (approved !== undefined && COMMIT_LINE.test(approved)) writeWhole(join(to, APPROVED_FILE), approved);
    else rmSync(join(to, APPROVED_FILE), { force: true });
    if (!folder) return;
    const server = serverAccepted(runDir);
    for (const name of readdirSync(from)) {
      if (!ACCEPTANCE_RECORD_RE.test(name) || existsSync(join(to, name))) continue;
      const text = readPlain(join(from, name), GATE_FILE_MAX);
      if (text === undefined || name !== `acceptance-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json` || !backedByServer(text, server)) continue;
      writeWhole(join(to, name), text);
    }
  } catch {
    // the next step tries again
  }
}
