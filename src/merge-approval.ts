import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCEPTANCE_RECORD_RE, GATE_DIR } from "./gate-files.js";
import { cleanReason } from "./plugins/checks.js";
import { OUTSIDE_CHANGE_GATES_MAX, OUTSIDE_COMMIT_RE, parseOutsideChange, type OutsideChange, type OutsideChangeGate } from "./plugins/outside-gates.js";

/**
 * The approval of a commit by an outside gate before it reaches develop or main (#1722). The facts of the change are written by
 * `tools/merge-approval.mjs facts`; the engine asks the gate (an `approval` step with `outside.exact_commit`), and only a yes that names
 * the commit makes the server write `merge-approval-commit`. That file is not in the list of files a run container exchanges, so a step
 * cannot write it; the push steps read a read-only copy (containers/accepted-files.ts). Every outcome is also a record file named by its
 * content, in `merge-approval/`, which the evidence lists. Nothing here throws except what is said.
 */

export const CHANGE_FILE = "merge-approval-change.json";
export const APPROVED_FILE = "merge-approval-commit";
export const ANSWER_DIR = "merge-approval";
export const ANSWER_RECORD_RE = /^answer-[0-9a-f]{16}\.json$/;
export const CHANGE_FILE_MAX = 64 * 1024;
const TOKEN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SECURITY_GATE = "security-gate";

/** Files, added lines and removed lines of `git diff --numstat`. A binary file (`-\t-`) counts as a file with no lines; a malformed line is skipped. */
export function numstatTotals(text: string): { files: number; added: number; removed: number } {
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of text.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [a, r] = parts;
    if (a === "-" && r === "-") {
      files++;
      continue;
    }
    if (!/^\d{1,9}$/.test(a ?? "") || !/^\d{1,9}$/.test(r ?? "")) continue;
    files++;
    added += Number.parseInt(a ?? "0", 10);
    removed += Number.parseInt(r ?? "0", 10);
  }
  return { files, added, removed };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const tokenOf = (v: unknown): string | undefined => (typeof v === "string" && TOKEN_RE.test(v) ? v : undefined);

/**
 * What the approval tells the outside system about the security gate (#1720): off, or the findings a person accepted for this commit
 * (rule, level and key only; at most 10; no path, code or text). `problem` when the gate is on and did not pass this commit.
 */
export function securityGateFact(o: { on: boolean; approvedHead?: string | undefined; head: string; acceptanceRecords: readonly unknown[] }): { gates: OutsideChangeGate[] } | { problem: string } {
  if (!o.on) return { gates: [{ name: SECURITY_GATE, state: "off", accepted: 0 }] };
  if (o.approvedHead !== o.head) return { problem: `the security gate has not passed commit ${o.head.slice(0, 12)}` };
  const gates: OutsideChangeGate[] = [];
  const seen = new Set<string>();
  // Fail closed: evidence that cannot be read, or cannot be carried whole, stops the approval; it is never sent as "nothing accepted".
  for (const rec of o.acceptanceRecords) {
    if (!isRecord(rec) || typeof rec.head !== "string" || !Array.isArray(rec.accepted)) return { problem: "a record of accepted security findings cannot be read" };
    if (rec.head !== o.head) continue;
    for (const entry of rec.accepted) {
      const finding = isRecord(entry) ? entry.finding : undefined;
      if (!isRecord(finding)) return { problem: "an accepted security finding cannot be read" };
      // a rule id may hold slashes (a linter's "group/rule"): they become "_", so no text that looks like a path is sent
      const rule = typeof finding.rule === "string" ? finding.rule.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 128) : "";
      const severity = tokenOf(finding.level);
      const key = tokenOf(finding.fingerprint);
      if (rule === "" || !severity || !key) return { problem: "an accepted security finding has no usable rule, level or key" };
      const id = `${rule}|${severity}|${key}`;
      if (seen.has(id)) continue;
      if (gates.length >= OUTSIDE_CHANGE_GATES_MAX) return { problem: `more than ${OUTSIDE_CHANGE_GATES_MAX} security findings are accepted for this commit: the approval cannot carry them all, so it is not asked` };
      seen.add(id);
      gates.push({ name: SECURITY_GATE, state: "passed", accepted: 1, rule, severity, key });
    }
  }
  return { gates: gates.length > 0 ? gates : [{ name: SECURITY_GATE, state: "passed", accepted: 0 }] };
}

/**
 * What the security gate left in the run folder: the commit it approved, and its records of applied acceptances. A record that cannot be
 * read is `null`, so `securityGateFact` stops (never "nothing accepted").
 */
export function gateEvidence(runDir: string): { approvedHead: string | undefined; records: unknown[] } {
  const dir = join(runDir, GATE_DIR);
  const approvedHead = readPlain(join(dir, "approved"), 200)?.trim();
  const records: unknown[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => ACCEPTANCE_RECORD_RE.test(n));
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) records.push(null);
  }
  for (const name of names) {
    const text = readPlain(join(dir, name), 8 * 1024 * 1024);
    try {
      records.push(text === undefined ? null : (JSON.parse(text) as unknown));
    } catch {
      records.push(null);
    }
  }
  return { approvedHead, records };
}

/**
 * The facts file is written by a step, so the engine does not take its numbers on trust (#1722). The engine counts the change again with git
 * and makes the security part from the run folder. A run in a container cannot be checked this way (the engine has no git there, and the
 * facts file is written by the container): the approval stops there, so no unchecked numbers reach the outside gate (fail closed).
 */
export function verifyChange(workdir: string | undefined, runDir: string, change: OutsideChange, o: { gateOn: boolean; inContainer: boolean }): { change: OutsideChange } | { stop: string } {
  if (o.inContainer) return { stop: "the change cannot be checked for the outside approval in a run container — run this on this computer, or ask the owner (merge_approval_gate)" };
  if (!workdir) return { stop: "the change to approve could not be checked: the workspace is not known — resume the run from the step before it" };
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  let totals: { files: number; added: number; removed: number };
  try {
    git("merge-base", "--is-ancestor", change.base, change.commit);
    totals = numstatTotals(git("diff-tree", "-r", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", change.base, change.commit));
  } catch {
    return { stop: "the change to approve could not be checked against the repository — resume the run from the step before it" };
  }
  const evidence = gateEvidence(runDir);
  const fact = securityGateFact({ on: o.gateOn, approvedHead: evidence.approvedHead, head: change.commit, acceptanceRecords: evidence.records });
  if ("problem" in fact) return { stop: `${fact.problem} — resume the run from the step before it` };
  return { change: { ...change, ...totals, gates: fact.gates } };
}

export function changeFactsContent(c: OutsideChange): string {
  return `${JSON.stringify(c)}\n`;
}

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

/** The facts the facts step wrote; undefined when the file is missing, a link, too large or not valid. */
export function readChangeFacts(runDir: string): OutsideChange | undefined {
  const text = readPlain(join(runDir, CHANGE_FILE), CHANGE_FILE_MAX);
  if (text === undefined) return undefined;
  try {
    return parseOutsideChange(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** The commit the server approved; undefined when there is none. */
export function readApprovedCommit(runDir: string): string | undefined {
  const text = readPlain(join(runDir, APPROVED_FILE), 200)?.trim();
  return text !== undefined && OUTSIDE_COMMIT_RE.test(text) ? text : undefined;
}

export function clearApproval(runDir: string): void {
  try {
    rmSync(join(runDir, APPROVED_FILE), { force: true });
  } catch {
    // a file that cannot be removed is a file the push steps compare with the branch tip: a stale commit is refused there
  }
}

/** A temp file next to `to`, then a rename over the name; the temp file never stays. */
function writeWhole(to: string, text: string, mode: number): void {
  const tmp = `${to}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: "wx", mode });
    renameSync(tmp, to);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * The step is about to ask: any old approval goes, and the facts must be the ones for the commit in the workspace.
 * `head` is what the engine read from the workspace itself (undefined when it could not).
 */
export function prepareExactCommit(runDir: string, head: string | undefined): { change: OutsideChange } | { stop: string } {
  clearApproval(runDir);
  const change = readChangeFacts(runDir);
  if (!change) return { stop: "the change to approve is not recorded — resume the run from the step before it" };
  if (head === undefined || head !== change.commit) return { stop: "the change to approve is not the commit in the workspace — resume the run from the step before it" };
  return { change };
}

export interface ApprovalRecordInput {
  step: string;
  gate: string;
  commit: string;
  at: string;
}

/** The record of one outcome: one line of JSON; named by the hash of its text. The reason is cleaned (one line, no control characters). */
export function answerRecord(o: ApprovalRecordInput & { outcome: "yes" | "no" | "none"; plugin?: string | undefined; reason: string; answeredCommit?: string | undefined }): { name: string; text: string } {
  const doc = {
    version: 1,
    step: o.step,
    gate: o.gate,
    ...(o.plugin ? { plugin: o.plugin } : {}),
    commit: o.commit,
    outcome: o.outcome,
    ...(o.answeredCommit ? { answeredCommit: o.answeredCommit } : {}),
    reason: cleanReason(o.reason),
    at: o.at,
  };
  const text = `${JSON.stringify(doc)}\n`;
  return { name: `answer-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`, text };
}

/** Writes one record. A name that exists must hold the same text. Never throws; false when it could not be written. */
function writeRecord(runDir: string, rec: { name: string; text: string }): boolean {
  try {
    const dir = join(runDir, ANSWER_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const to = join(dir, rec.name);
    const held = lstatSync(to, { throwIfNoEntry: false });
    if (held) return held.isFile() && readPlain(to, CHANGE_FILE_MAX) === rec.text;
    writeWhole(to, rec.text, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** A no, no decision or a stop: only the record. False when it could not be written (the step stops anyway; there is no approval). */
export function recordApprovalOutcome(runDir: string, o: ApprovalRecordInput & { outcome: "yes" | "no" | "none"; plugin?: string | undefined; reason: string; answeredCommit?: string | undefined }): boolean {
  return writeRecord(runDir, answerRecord(o));
}

/** A yes for `commit`: the record first, then the approval. False when either cannot be written; no approval is left then. */
export function approveExactCommit(runDir: string, o: ApprovalRecordInput & { plugin: string; reason: string }): boolean {
  try {
    if (!OUTSIDE_COMMIT_RE.test(o.commit)) return false;
    if (!writeRecord(runDir, answerRecord({ ...o, outcome: "yes", answeredCommit: o.commit }))) return false;
    writeWhole(join(runDir, APPROVED_FILE), `${o.commit}\n`, 0o600);
    return true;
  } catch {
    clearApproval(runDir);
    return false;
  }
}
