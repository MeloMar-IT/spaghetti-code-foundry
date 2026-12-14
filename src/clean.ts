import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataHome } from "./auth/store.js";
import { prunePlanRecords } from "./skills/plan-record.js";
import { unlockRunContext } from "./engine/run-context.js";
import { removeReferences } from "./engine/reference-repos.js";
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

/** Remove a run's workspace; worktrees are unregistered from their repo (the branch is kept). */
function removeWorkspace(s: RunSummary) {
  const wd = s.workdir!;
  if (s.branch && s.repo && existsSync(s.repo)) {
    try {
      execFileSync("git", ["-C", s.repo, "worktree", "remove", "--force", wd], { stdio: "ignore" });
    } catch {
      // not registered anymore — fall through to a plain delete
    }
  }
  rmSync(wd, { recursive: true, force: true });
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
 * The workspace of a run folder that has no run.json (the run no longer exists) goes when it is older than the limit and no
 * live driver holds the folder. Links are never followed; a failed removal is not listed as removed and is tried again later.
 */
function cleanLeftWorkspaces(o: CleanOptions, cutoff: number, res: CleanResult): void {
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
        if (!isRealDir(dir) || !missing(runFile(dir)) || !isRealDir(ws)) continue;
        if (lstatSync(ws).mtimeMs > cutoff) continue;
        if (o.isActive?.(id) || runDriverHolder(dir) !== undefined) {
          res.kept.push({ runId: id, why: "running" });
          continue;
        }
        const mb = sizeMb(ws);
        if (!o.dryRun) rmSync(ws, { recursive: true, force: true });
        res.freedMb += mb;
        res.workspaces.push(ws);
      } catch {
        res.kept.push({ runId: id, why: "its workspace could not be removed" });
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
  const res: CleanResult = { workspaces: [], runs: [], freedMb: 0, kept: [], evidence: [] };
  const evidenceDays = o.evidenceOlderThanDays;
  const evidenceCutoff = evidenceDays !== undefined && evidenceDays >= 0 ? Date.now() - evidenceDays * 86_400_000 : undefined;
  for (const { id, runsDir: folder } of listAllRunIds(o.runsDir)) {
    const dir = join(folder, id); // the folder it was found in, never the one run.json names
    const s = loadRun(o.runsDir, id);
    if (!s) continue;
    const when = new Date(s.finishedAt ?? s.startedAt).getTime();
    if (when > cutoff) continue;
    if (o.isActive?.(id)) {
      res.kept.push({ runId: id, why: "running" });
      continue;
    }
    if (PAUSED.includes(s.status) && !o.includePaused) {
      res.kept.push({ runId: id, why: `${s.status} (can be resumed)` });
      continue;
    }
    if (restartInterrupted(s) && !o.includePaused) {
      res.kept.push({ runId: id, why: "interrupted (can be resumed)" });
      continue;
    }
    const ownWorkspace = !!s.workdir && s.workdir.startsWith(dir) && existsSync(s.workdir);
    if (o.purge) {
      res.freedMb += sizeMb(dir);
      res.runs.push(id);
      if (!o.dryRun) {
        if (ownWorkspace) removeWorkspace(s);
        unlockRunContext(dir);
        removeReferences(dir); // a crash can leave a locked reference copy (#878)
        rmSync(dir,{ recursive: true, force: true });
      }
    } else if (ownWorkspace) {
      res.freedMb += sizeMb(s.workdir!);
      res.workspaces.push(s.workdir!);
      if (!o.dryRun) removeWorkspace(s);
    }
    // The run stays: its evidence goes when it is past its own age. (A purge removed it with the run.)
    if (!o.purge && evidenceCutoff !== undefined && when <= evidenceCutoff && hasEvidence(dir)) {
      if (o.dryRun || removeEvidence(dir)) res.evidence.push(id);
    }
  }
  cleanLeftWorkspaces(o, cutoff, res);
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
