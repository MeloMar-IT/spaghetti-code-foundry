import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { auditAction } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import { RunStateBusyError, withRunStateLock } from "../engine/run-driver.js";
import { RUN_PROVENANCE_DIR } from "../engine/os-sandbox.js";
import { RUN_IN_ARCHIVE, runDirOf } from "../engine/state.js";
import { MAX_SECURITY_REPORT_BYTES, SECURITY_REPORT_FILE, SecurityReportSchema, type SecurityReport } from "../release/security-report.js";
import { readPlainBytes } from "../evidence/stream.js";
import {
  ACCEPT_RECORD_DIR, ACCEPTED_MAX, ACCEPTED_PATH, acceptanceEntryRecord, acceptanceReason, acceptedFileContent, BLOCKING_FILE, fitsGateFile, GATE_DIR,
  GATE_FILE_MAX, isCommit, isFingerprint, parseAcceptedFile, parseBlockingFile, REASON_MAX, type GateAcceptance, type GateBlockingFile, type GateBlockingFinding,
} from "../merge-scan-gate.js";
import { HttpError, readJson, send } from "./http.js";
import { findRule } from "./permissions.js";
import { checkGrants } from "./role-check.js";
import type { ApiContext, Route } from "./server.js";

/**
 * The security gate of a run, for a person (#1721): `GET runs/:id/security-gate` shows the findings the gate blocks on and which of them
 * are accepted; `POST runs/:id/security-gate/accept` accepts one with a reason. The gate tool writes `merge-gate/blocking.json`; only this
 * file writes `logs/security-accepted.json`, which an agent step cannot write. A resumed run's gate reads it.
 */

/** How long an accept waits for the run's state lock. The wait blocks the server, so it is short. */
export const ACCEPT_LOCK_WAIT_MS = 500;

const NOT_BLOCKED = "the security gate of this run blocks no finding now";
const STALE = "the gate judged another commit since; load the page again";
const BAD_REASON = `write why the finding is accepted: 1 to ${REASON_MAX} characters on one line, and nothing that looks like a secret`;
const BUSY = "the state of this run is being written; try again";
const BROKEN = "the accepted findings of this run cannot be read; see the server log";
const FULL = "this run has too many accepted findings for one file; accept no more here, and fix the rest";

export interface AcceptedView {
  at: string;
  reason: string;
  commit: string;
  byYou: boolean;
  by?: string;
}

export interface SecurityGateView {
  runId: string;
  state: "none" | "blocked" | "unreadable";
  base?: string;
  head?: string;
  level?: string;
  findings: (GateBlockingFinding & { accepted?: AcceptedView })[];
  /** Findings the gate's list does not hold (a cap). They count as open. */
  more: number;
  openCount: number;
  canAccept: boolean;
  /** The run is running, queued, held or archived: nothing can be accepted now. */
  busy: boolean;
  acceptedUnreadable?: true;
}

type Who = Pick<User, "id" | "role">;
type Read<T> = { ok: true; value: T } | { ok: false; missing: boolean };

function readText(path: string): Read<string> {
  try {
    const bytes = readPlainBytes(path, GATE_FILE_MAX);
    return bytes === undefined ? { ok: false, missing: true } : { ok: true, value: bytes.toString("utf8") };
  } catch {
    return { ok: false, missing: false };
  }
}

/** The list the gate wrote, or why there is none. */
function readBlocking(dir: string): { file: GateBlockingFile } | { problem: "none" | "unreadable" } {
  const t = readText(join(dir, GATE_DIR, BLOCKING_FILE));
  if (!t.ok) return { problem: t.missing ? "none" : "unreadable" };
  const file = parseBlockingFile(t.value);
  return file ? { file } : { problem: "unreadable" };
}

/** The acceptances of the run: none when the file is not there; undefined when it cannot be used (then none counts, and none is written over it). */
function readAccepted(dir: string): GateAcceptance[] | undefined {
  const t = readText(join(dir, ACCEPTED_PATH));
  if (!t.ok) return t.missing ? [] : undefined;
  return parseAcceptedFile(t.value);
}

/** Pure but for the two reads. `dir` is the run folder, or undefined for a run that has none. */
export function securityGateView(runId: string, dir: string | undefined, user: Who, canAccept: boolean, busy: boolean): SecurityGateView {
  const empty = (state: SecurityGateView["state"]): SecurityGateView => ({ runId, state, findings: [], more: 0, openCount: 0, canAccept, busy });
  if (dir === undefined) return empty("none");
  const b = readBlocking(dir);
  if ("problem" in b) return empty(b.problem);
  const list = readAccepted(dir);
  const byPrint = new Map((list ?? []).map((a): [string, GateAcceptance] => [a.fingerprint, a]));
  const findings = b.file.findings.map((f): SecurityGateView["findings"][number] => {
    const a = byPrint.get(f.fingerprint);
    if (!a) return f;
    const accepted: AcceptedView = { at: a.at, reason: a.reason, commit: a.commit, byYou: a.by === user.id, ...(user.role === "admin" ? { by: a.by } : {}) };
    return { ...f, accepted };
  });
  const open = findings.filter((f) => f.accepted === undefined).length + b.file.more;
  return {
    runId, state: "blocked", base: b.file.base, head: b.file.head, level: b.file.level, findings, more: b.file.more, openCount: open,
    canAccept, busy, ...(list === undefined ? { acceptedUnreadable: true as const } : {}),
  };
}

/** The same check the server makes for the POST: a person, and a role that holds the permission where the run is. A failed check is no. */
function mayAccept(ctx: ApiContext, user: User, id: string): boolean {
  if (user.kind === "service") return false;
  const seg = ["runs", id, "security-gate", "accept"];
  const rule = findRule("POST", seg);
  if (!rule) return false;
  try {
    checkGrants(ctx, user, rule, seg);
    return true;
  } catch {
    return false;
  }
}

function busyNow(ctx: ApiContext, id: string, status: string | undefined): boolean {
  const { scheduler } = ctx;
  return status === "running" || scheduler.isActive(id) || scheduler.isQueued(id) || scheduler.heldBy(id) !== undefined || scheduler.inRunsArchive(id);
}

/** Replaces the file whole (a reader sees the old text or the new one), mode 0o600. */
function writeGateFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export interface AcceptBody {
  fingerprint: string;
  commit: string;
  reason: string;
}

/**
 * Stores one acceptance (#1897): the checks, then the record, then the list. The caller holds the run-state lock and has checked that the
 * run is not running. Returns the entry; throws an HttpError for a refusal. A list that cannot be written takes the record back.
 */
export function storeAcceptance(dir: string, body: AcceptBody, by: string, diagLog?: (line: string) => void): GateAcceptance {
  const b = readBlocking(dir);
  if ("problem" in b) throw new HttpError(409, NOT_BLOCKED);
  if (b.file.head !== body.commit) throw new HttpError(409, STALE);
  if (!b.file.findings.some((f) => f.fingerprint === body.fingerprint)) throw new HttpError(409, "this finding is not one the gate blocks on now; load the page again");
  const have = readAccepted(dir);
  if (have === undefined) {
    diagLog?.("security gate: the accepted findings of a run cannot be read");
    throw new HttpError(500, BROKEN);
  }
  if (have.some((a) => a.fingerprint === body.fingerprint)) throw new HttpError(409, "this finding is already accepted");
  if (have.length >= ACCEPTED_MAX) throw new HttpError(409, `a run keeps at most ${ACCEPTED_MAX} accepted findings`);
  const entry: GateAcceptance = { fingerprint: body.fingerprint, commit: body.commit, by, at: new Date().toISOString(), reason: body.reason };
  const text = acceptedFileContent([...have, entry]);
  // checked before anything is written: a file the reader would reject must never replace a readable one
  if (!fitsGateFile(text)) throw new HttpError(409, FULL);
  // the record first: if it cannot be written nothing is accepted; if the list cannot be written the record is taken back
  const record = acceptanceEntryRecord(entry);
  const recordPath = join(dir, ACCEPT_RECORD_DIR, record.name);
  writeGateFile(recordPath, record.text);
  try {
    writeGateFile(join(dir, ACCEPTED_PATH), text);
  } catch (e) {
    rmSync(recordPath, { force: true });
    throw e;
  }
  return entry;
}

function checkBody(body: Record<string, unknown>): AcceptBody {
  const { fingerprint, commit } = body;
  if (!isFingerprint(fingerprint)) throw new HttpError(400, "fingerprint must be 64 lower-case hex characters");
  if (!isCommit(commit)) throw new HttpError(400, "commit must be 40 to 64 lower-case hex characters");
  const reason = acceptanceReason(body.reason);
  if (reason === undefined) throw new HttpError(400, BAD_REASON);
  return { fingerprint, commit, reason };
}

export interface SecurityReportView {
  runId: string;
  state: "none" | "ready" | "unreadable";
  report?: SecurityReport;
}

/** The report the server kept for a release-build run (#1725). A person who is not an admin sees `byYou`, never the account id. */
export function securityReportView(runId: string, dir: string | undefined, user: Who): SecurityReportView {
  if (dir === undefined) return { runId, state: "none" };
  let bytes: Buffer | undefined;
  try {
    bytes = readPlainBytes(join(dir, RUN_PROVENANCE_DIR, SECURITY_REPORT_FILE), MAX_SECURITY_REPORT_BYTES);
  } catch {
    return { runId, state: "unreadable" };
  }
  if (bytes === undefined) return { runId, state: "none" };
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { runId, state: "unreadable" };
  }
  const parsed = SecurityReportSchema.safeParse(doc);
  if (!parsed.success) return { runId, state: "unreadable" };
  const report = parsed.data;
  for (const s of report.stories) {
    s.acceptances = s.acceptances.map(({ by, ...a }) => ({ ...a, byYou: by === user.id, ...(user.role === "admin" && by !== undefined ? { by } : {}) }));
  }
  return { runId, state: "ready", report };
}

/** GET runs/:id/security-gate and POST runs/:id/security-gate/accept; GET runs/:id/security-report. */
export const securityGateRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] === "runs" && seg[2] === "security-report" && seg.length === 3 && method === "GET") {
    const id = seg[1] ?? "";
    if (!ctx.scheduler.get(id)) throw new HttpError(404, "run not found");
    return send(res, 200, securityReportView(id, runDirOf(ctx.opts.runsDir, id), user)), true;
  }
  if (seg[0] !== "runs" || seg[2] !== "security-gate") return false;
  const id = seg[1] ?? "";
  if (seg.length === 3 && method === "GET") {
    const s = ctx.scheduler.get(id);
    if (!s) throw new HttpError(404, "run not found");
    const dir = runDirOf(ctx.opts.runsDir, id);
    return send(res, 200, securityGateView(id, dir, user, mayAccept(ctx, user, id), busyNow(ctx, id, s.status))), true;
  }
  if (seg.length !== 4 || seg[3] !== "accept" || method !== "POST") return false;
  const dir = runDirOf(ctx.opts.runsDir, id);
  if (!ctx.scheduler.get(id) || dir === undefined) throw new HttpError(404, "run not found");
  const body = checkBody(await readJson(req));
  try {
    // Nothing in the callback is async and nothing in it takes the lock again: a resume waits for it, or this call is refused.
    withRunStateLock(
      dir,
      () => {
        const now = ctx.scheduler.get(id);
        if (!now) throw new HttpError(404, "run not found");
        if (ctx.scheduler.inRunsArchive(id)) throw new HttpError(409, RUN_IN_ARCHIVE);
        if (busyNow(ctx, id, now.status)) throw new HttpError(409, "the run is running, queued or held; wait until it stops, then accept");
        storeAcceptance(dir, body, user.id, ctx.diagLog);
        auditAction(ctx.diagLog, user.id, "security-accept", id, body.fingerprint.slice(0, 16));
      },
      ACCEPT_LOCK_WAIT_MS,
    );
  } catch (e) {
    if (e instanceof RunStateBusyError) throw new HttpError(409, BUSY);
    throw e;
  }
  return send(res, 200, securityGateView(id, dir, user, mayAccept(ctx, user, id), busyNow(ctx, id, ctx.scheduler.get(id)?.status))), true;
};
