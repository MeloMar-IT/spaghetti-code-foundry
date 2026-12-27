import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/**
 * The files that the steps of a container run keep in the run folder (#1522): what a flow calls `{{run.dir}}/<name>`.
 * In a run container that is `<run>/files`, the one folder the container shares with the server. The server reads and writes
 * the same names in the run folder, so the two are kept the same before and after each step.
 *
 * The container can write anything into `files`, so the server only ever touches the plain files of one fixed list that are
 * directly in it: no folder (a folder could be swapped for a link under the server's feet), no link, no pipe.
 */

export const RUN_FILES = "files";

/**
 * The files both sides use: what the steps write and the server reads, or the other way round. Only these names are
 * exchanged, so a container can never put another file in the run folder (the run record, the logs, the evidence, the lock
 * of the process that drives the run). Every other file a step writes stays in `files`, where the later steps find it.
 */
export const EXCHANGED_FILES: readonly string[] = [
  "issue.json", "issue-comments.jsonl", "issue-foundry-comments.json", "issue-body.md",
  "outputs.json", "decided.json", "risky-check.json", "risky-check.attempt.json", "risky-approval.json", "risky-stale", "merge-conflicts", "hotfix",
  "tests.log", "tests.first.log", "gate.md", "test-activity.json", "test-activity.jsonl", "test-sizes.json", "test-times.json", "test-report.json", "affected-tests.json", "baseline-stop.json", "develop-tested",
  // the facts of an outside approval (#1722) are an input the step writes; the approval itself (merge-approval-commit) is never listed
  "merge-approval-change.json",
  "push-scan-fix.json", "docker-api.json", "home-changes.json", "area-wait.json",
  "sonar.md", "sonar-scan.log", "sonar-findings.json", "sonar-records-in.json", "sonar-record.json", "sonar-hold.md", "sonar-rules.json", "sonar-fix.json", "approval.json", "learn.json",
];
/** The logs may be large; everything else is a small note or report. The server reads some of these whole. */
const MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
// the scan records of the release hold (#1536) hold many key hashes: up to some MB for a large project
const limitOf = (path: string): number => (/(?:\.(?:log|jsonl)|sonar-records-in\.json|sonar-record\.json)$/.test(path) ? MAX_LOG_BYTES : MAX_NOTE_BYTES);
/** Where the server keeps what it knows of both sides, so a resume or a restart forgets no removal. Not on the list, so never in the container. */
const STATE_FILE = ".scf-files.json";

/** What both sides looked like when they were last made the same, per name. */
export type RunFilesState = Map<string, { server: string; box: string }>;

/** A plain file's signature, or undefined for anything that is not a plain file of an allowed size. */
function signature(path: string): string | undefined {
  try {
    const s = lstatSync(path);
    return s.isFile() && s.size <= limitOf(path) ? `${s.size}:${s.mtimeMs}:${s.ino}` : undefined;
  } catch {
    return undefined;
  }
}

function names(dir: string): string[] {
  return EXCHANGED_FILES.filter((n) => signature(join(dir, n)) !== undefined);
}

/** Copies one plain file without following a link on either side: a new temp file, then a rename over the name. */
function copy(from: string, to: string): boolean {
  let fd: number | undefined;
  const tmp = join(to, "..", `.scf-${randomBytes(8).toString("hex")}`);
  try {
    fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > limitOf(to)) return false;
    // the mode is the server's choice, not the container's
    writeFileSync(tmp, readFileSync(fd), { flag: "wx", mode: 0o600 });
    renameSync(tmp, to);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false; // a folder at the name, or a file that changed under us: the next sync tries again
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sync(from: string, to: string, state: RunFilesState, side: "server" | "box"): void {
  const present = new Set(names(from));
  for (const name of present) {
    const sig = signature(join(from, name))!;
    if (state.get(name)?.[side] === sig) continue;
    if (!copy(join(from, name), join(to, name))) continue;
    const other = signature(join(to, name))!;
    state.set(name, side === "server" ? { server: sig, box: other } : { server: other, box: sig });
  }
  // a name that was on both sides and is gone on this one was removed: remove it on the other one too
  for (const name of [...state.keys()]) {
    if (present.has(name)) continue;
    const target = join(to, name);
    if (signature(target) !== undefined) rmSync(target, { force: true });
    state.delete(name);
  }
}

/** Makes `<run>/files`, which the container mounts. A link or a file at that name is replaced. */
export function prepareRunFiles(runDir: string): string {
  const dir = join(runDir, RUN_FILES);
  try {
    if (!lstatSync(dir).isDirectory()) rmSync(dir, { force: true });
  } catch {
    // not there yet
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Before a step: what the server changed in the run folder goes to the container's folder. */
export const giveRunFiles = (runDir: string, state: RunFilesState): void => {
  sync(runDir, join(runDir, RUN_FILES), state, "server");
  saveState(runDir, state);
};

/** After a step: what the step changed comes back to the run folder. */
export const takeRunFiles = (runDir: string, state: RunFilesState): void => {
  sync(join(runDir, RUN_FILES), runDir, state, "box");
  saveState(runDir, state);
};

/** What was saved by an earlier process of this run; empty for a new run. */
export function loadState(runDir: string): RunFilesState {
  try {
    const saved = JSON.parse(readFileSync(join(runDir, STATE_FILE), "utf8")) as [string, { server: string; box: string }][];
    return new Map(saved.filter(([name]) => EXCHANGED_FILES.includes(name)));
  } catch {
    return new Map();
  }
}

function saveState(runDir: string, state: RunFilesState): void {
  writeFileSync(join(runDir, STATE_FILE), JSON.stringify([...state]), { mode: 0o600 });
}
