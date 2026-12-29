import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { dataHome } from "./auth/store.js";
import { prunePlanRecords } from "./skills/plan-record.js";
import { runDriverHolder } from "./engine/run-driver.js";
import { restartInterrupted } from "./engine/running.js";
import { RUN_ID_RE, allRunsDirs, listAllRunIds, loadRun, runFile, type RunSummary } from "./engine/state.js";
import { EVIDENCE_DIFF_FILE, EVIDENCE_EVENTS_FILE, EVIDENCE_INCOMPLETE_FILE, EVIDENCE_MANIFEST_FILE } from "./evidence/version.js";

export interface CleanOptions {
  runsDir: string;
  /** Only runs that finished at least this many days ago. */
  olderThanDays: number;
  /** Also delete run.json and logs (default: only workspaces). */
  purge?: boolean;
  /** Also clean stopped / waiting / interrupted runs (they can no longer be resumed). */
  includePaused?: boolean;
  dryRun?: boolean;
  /** The data folder whose plan records are cleaned with `purge`; default: the data folder when `runsDir` is its `runs` folder. */
  planRecordsHome?: string;
  isActive?: (runId: string) => boolean;
  /**
   * Also remove the evidence files of the cleaned runs that finished at least this many days ago and are kept as runs.
   * Not set: evidence stays as long as its run (the behaviour before this option).
   */
  evidenceOlderThanDays?: number;
}

export interface CleanResult {
  workspaces: string[];
  runs: string[];
  freedMb: number;
  kept: { runId: string; why: string }[];
  /** Runs that could not be removed or cleaned, with the error; the others are still handled. */
  failed: { runId: string; why: string }[];
  /** Plan records removed (or counted, on a dry run); set with `purge` when plan records are cleaned. */
  planRecords?: number;
  /** The plan records could not be cleaned (the store is locked or cannot be written). */
  planRecordsFailed?: boolean;
  /** The ids of the runs whose evidence was removed (or would be, on a dry run) while the run itself stays. */
  evidence: string[];
}

/**
 * The evidence of a run, in the order it is removed: the manifest first, so a removal that is interrupted leaves a run
 * that is "not finalized", never a manifest without its events. All of it goes or none: the logs and transcripts the
 * manifest needs stay with the run, so what is left is a run without evidence, not one that fails verification.
 */
const EVIDENCE_FILES = [EVIDENCE_MANIFEST_FILE, EVIDENCE_DIFF_FILE, EVIDENCE_EVENTS_FILE, EVIDENCE_INCOMPLETE_FILE];

function hasEvidence(runDir: string): boolean {
  return EVIDENCE_FILES.some((name) => {
    try {
      lstatSync(join(runDir, name));
      return true;
    } catch {
      return false;
    }
  });
}

/** Removes the evidence files (never following a link); false when one of them could not be removed. */
function removeEvidence(runDir: string): boolean {
  let all = true;
  for (const name of EVIDENCE_FILES) {
    try {
      rmSync(join(runDir, name), { force: true });
    } catch {
      all = false;
    }
  }
  return all;
}

/** Plan records are kept at least this long, so routine clean-up does not force a new plan. */
const PLAN_RECORD_MIN_DAYS = 90;

const PAUSED: RunSummary["status"][] = ["stopped", "waiting", "running"];

function sizeMb(path: string): number {
  try {
    return Number(execFileSync("du", ["-sk", path], { encoding: "utf8" }).split("\t")[0]) / 1024;
  } catch {
    return 0;
  }
}

/**
 * Gives the owner write access to every folder under `path`: a run can hold read-only folders (wrapper copies, reference
 * copies, the context bundle), and what is in them cannot be removed. Never follows a link, never throws.
 */
function unlockFolders(path: string): void {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) return;
    if ((st.mode & 0o700) !== 0o700) chmodSync(path, (st.mode & 0o7777) | 0o700);
    for (const name of readdirSync(path)) unlockFolders(join(path, name));
  } catch {
    // gone, or not ours: the removal that follows says so
  }
}

function removeTree(path: string): void {
  unlockFolders(path);
  rmSync(path, { recursive: true, force: true });
}

/**
 * Removes a run folder, run.json last: when something in it cannot be removed the run is still listed, and the next
 * purge tries again. Throws the first error, after everything else that can go is gone.
 */
function removeRunFolder(dir: string): void {
  unlockFolders(dir);
  removeEvidence(dir); // the manifest first; what stays is tried again below
  let failure: unknown;
  for (const name of readdirSync(dir)) {
    if (name === basename(runFile(dir))) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure) throw failure;
  rmSync(dir, { recursive: true, force: true });
}

const whyOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The time in a run id made by the Foundry (`newRunId`); undefined for any other folder name. */
function runIdTime(id: string): number | undefined {
  const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-[0-9a-f]{4}$/.exec(id);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : undefined;
}

/** Remove a run's workspace; worktrees are unregistered from their repo (the branch is kept). */
function removeWorkspace(s: RunSummary) {
  const wd = s.workdir!;
  unlockFolders(wd);
  if (s.branch && s.repo && existsSync(s.repo)) {
    try {
      execFileSync("git", ["-C", s.repo, "worktree", "remove", "--force", wd], { stdio: "ignore" });
    } catch {
      // not registered anymore — fall through to a plain delete
    }
  }
  removeTree(wd);
  if (s.branch && s.repo && existsSync(s.repo)) {
    try {
      execFileSync("git", ["-C", s.repo, "worktree", "prune"], { stdio: "ignore" });
    } catch {
      // repo gone or not a git repo
    }
  }
}

const isRealDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** True when nothing is at `p` (not even a broken link); any other error says "unknown", so it is false. */
function missing(p: string): boolean {
  try {
    lstatSync(p);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Run folders without run.json (the run no longer exists), older than the limit and held by no live driver. Their
 * workspace goes; with `purge` the whole folder goes when its name is a run id, so what an earlier purge left half removed
 * does not stay. Links are never followed; a failed removal is reported and tried again later.
 */
function cleanLeftFolders(o: CleanOptions, cutoff: number, res: CleanResult): void {
  for (const base of allRunsDirs(o.runsDir)) {
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const id of names) {
      if (id.startsWith(".") || !RUN_ID_RE.test(id)) continue;
      const dir = join(base, id);
      const ws = join(dir, "workspace");
      try {
        if (!isRealDir(dir) || !missing(runFile(dir))) continue;
        // by the id, not the folder's time: a failed removal changes that
        const made = o.purge ? runIdTime(id) : undefined;
        const target = made === undefined ? ws : dir;
        if (made === undefined && !isRealDir(ws)) continue;
        if ((made ?? lstatSync(ws).mtimeMs) > cutoff) continue;
        if (o.isActive?.(id) || runDriverHolder(dir) !== undefined) {
          res.kept.push({ runId: id, why: "running" });
          continue;
        }
        const mb = sizeMb(target);
        if (!o.dryRun) removeTree(target);
        res.freedMb += mb;
        if (made === undefined) res.workspaces.push(ws);
        else res.runs.push(id);
      } catch (e) {
        res.failed.push({ runId: id, why: whyOf(e) });
      }
    }
  }
}

/**
 * Free disk space from old runs. Workspaces inside the run dir (worktrees and clones)
 * are removed; in-place runs never touch the repo. Branches are kept.
 */
export function cleanRuns(o: CleanOptions): CleanResult {
  const cutoff = Date.now() - o.olderThanDays * 86_400_000;
  const res: CleanResult = { workspaces: [], runs: [], freedMb: 0, kept: [], failed: [], evidence: [] };
  const evidenceDays = o.evidenceOlderThanDays;
  const evidenceCutoff = evidenceDays !== undefined && evidenceDays >= 0 ? Date.now() - evidenceDays * 86_400_000 : undefined;
  const cleanRun = (id: string, dir: string): void => {
    const s = loadRun(o.runsDir, id);
    if (!s) return;
    const when = new Date(s.finishedAt ?? s.startedAt).getTime();
    if (when > cutoff) return;
    if (o.isActive?.(id)) {
      res.kept.push({ runId: id, why: "running" });
      return;
    }
    if (PAUSED.includes(s.status) && !o.includePaused) {
      res.kept.push({ runId: id, why: `${s.status} (can be resumed)` });
      return;
    }
    if (restartInterrupted(s) && !o.includePaused) {
      res.kept.push({ runId: id, why: "interrupted (can be resumed)" });
      return;
    }
    const ownWorkspace = !!s.workdir && s.workdir.startsWith(dir) && existsSync(s.workdir);
    if (o.purge) {
      const mb = sizeMb(dir);
      if (!o.dryRun) {
        if (ownWorkspace) removeWorkspace(s);
        removeRunFolder(dir);
      }
      res.freedMb += mb;
      res.runs.push(id);
    } else if (ownWorkspace) {
      const mb = sizeMb(s.workdir!);
      if (!o.dryRun) removeWorkspace(s);
      res.freedMb += mb;
      res.workspaces.push(s.workdir!);
    }
    // The run stays: its evidence goes when it is past its own age. (A purge removed it with the run.)
    if (!o.purge && evidenceCutoff !== undefined && when <= evidenceCutoff && hasEvidence(dir)) {
      if (o.dryRun || removeEvidence(dir)) res.evidence.push(id);
    }
  };
  for (const { id, runsDir: folder } of listAllRunIds(o.runsDir)) {
    const dir = join(folder, id); // the folder it was found in, never the one run.json names
    try {
      cleanRun(id, dir);
    } catch (e) {
      res.failed.push({ runId: id, why: whyOf(e) });
    }
  }
  cleanLeftFolders(o, cutoff, res);
  const home = o.planRecordsHome ?? (resolve(o.runsDir) === resolve(join(dataHome(), "runs")) ? dataHome() : undefined);
  if (o.purge && home) {
    try {
      res.planRecords = prunePlanRecords({ olderThanMs: Math.max(o.olderThanDays, PLAN_RECORD_MIN_DAYS) * 86_400_000, dryRun: o.dryRun, home });
    } catch {
      res.planRecordsFailed = true;
    }
  }
  res.freedMb = Math.round(res.freedMb * 10) / 10;
  return res;
}
