// The incident check of the monitor: reads the sources, records what incidents.ts detects. Also `scf incidents list`.
import { validGithubName } from "../auth/repo-url.js";
import { ciReds, ciUnsure, ciWatchFile, countedRuns, readCi, type CiRed, type CiRun } from "../ci-watch.js";
import { redactText } from "../credentials/redact.js";
import type { RunBrief, RunSummary } from "../engine/state.js";
import { safeSentence } from "../failure.js";
import { storeFor } from "../stories/store.js";
import { inOrder } from "../queue/release-trigger.js";
import { liveReds, redBranchOf, redFile, redUnsure, type LiveRed } from "../red-base.js";
import type { UpdateState } from "../self-update-state.js";
import type { CleanDeps, Names } from "./clean.js";
import { failure } from "./detectors.js";
import type { Finding } from "./findings.js";
import type { GapPolicy } from "./gap-stories.js";
import { detectIncidents, incidentLines, incidentsFile, loadIncidents, MAX_SUCCESSES, mergeIncidents, readIncidents, saveIncidents, type Incident, type IncidentFile, type IncidentInput, type ProductFaultInput, type WorkflowProgress } from "./incidents.js";
import type { RepoVisibility } from "../github.js";
import type { ProductFaultFacts } from "./postmortem.js";
import { factoryHome } from "../home.js";
import { repairsSince } from "./repair-log.js";
import { budgetFile, readBudgetFile } from "../reliability/budget-record.js";
import { backupStateFile, drillState } from "../data/backup-state.js";

export const RELEASE_WORKFLOWS = ["publish.yml", "release-note.yml"] as const;
export const RELEASE_READ_EVERY_MS = 15 * 60_000;
export const RELEASE_PER_PAGE = 30;
/** A catch-up after a long gap reads one page of each workflow per check: the calls of a check stay bounded, and the rest waits for later checks. */
const CALL_LIMIT_MS = 25_000;

export interface ReleaseReader { runs(repo: string, workflow: string, page: number): Promise<unknown> }

export function ghReleaseReader(): ReleaseReader {
  return {
    runs: async (repo, workflow, page) => {
      if (!validGithubName(repo)) throw new Error("not a GitHub repository name");
      if (!(RELEASE_WORKFLOWS as readonly string[]).includes(workflow)) throw new Error("not a release workflow");
      return JSON.parse(await storeFor(repo).ciWorkflowRuns(workflow, { page: Number(page), perPage: RELEASE_PER_PAGE }, 20_000)) as unknown;
    },
  };
}

/** Due while catching up, and when the last read is missing, unreadable, in the future or 15 minutes old. */
export function releaseDue(p: WorkflowProgress | undefined, now: Date): boolean {
  if (p?.page) return true;
  const since = p?.readAt ? now.getTime() - Date.parse(p.readAt) : Number.NaN;
  return !(since >= 0 && since < RELEASE_READ_EVERY_MS);
}

/** What only the server knows. A source that is not set or throws is "not known": nothing of it ends. */
export interface IncidentSources {
  baseReds?: () => LiveRed[] | undefined;
  ciReds?: () => CiRed[] | undefined;
  developBranch?: (repo: string) => string | undefined;
  /** Is the red state of this branch too old or unusable to say it is green? */
  redUnsure?: (source: "base" | "ci", repo: string, branch: string, now: Date) => boolean;
  releaseRepo?: () => string | undefined;
  /** For tests. */
  reader?: ReleaseReader;
  file?: string;
  repairsFile?: string;
  /** The record of the error budget (#1032); the data folder's own when not set. */
  budgetFile?: string;
  /** The record of backups and restore drills (#1045); the data folder's own when not set. */
  backupFile?: string;
  limitMs?: number;
  /** The names of this install. Without it no postmortem is written (postmortem-check.ts). */
  names?: (target: string) => Names;
  /** What the repository of the gap stories allows (gap-stories.ts). Without it no gap story is made. */
  gapPolicy?: (target: string) => GapPolicy;
  /** Runs the postmortem's GitHub calls with the sign-in bug stories use. */
  signIn?: <T>(fn: () => Promise<T>) => Promise<T>;
  clean?: CleanDeps;
  postmortemsDir?: string;
  /** The time limit of each GitHub call of a postmortem. */
  ghTimeoutMs?: number;
  /** Told of the incidents recorded by this check, once each (urgent alerts, #1035). Never allowed to stop the check. */
  fresh?: (incidents: Incident[]) => void;
  /** The product faults with a bug story (#1807). Not set or throws: not known, so no record ends. */
  productFaults?: () => ProductFaultInput[] | undefined;
  /** The cleaned facts of one product fault, cut at `until` (the end of its incident). Undefined: not on record. */
  productFault?: (id: string, until?: string) => ProductFaultFacts | undefined;
  /** Runs GitHub calls with the sign-in of this repository only. Throws when it has none: there is no fallback to ambient credentials. */
  repoSignIn?: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
  /** Is the repository private? Without it, `gh api repos/<o>/<n>`. */
  visibility?: (repo: string) => Promise<RepoVisibility>;
  /** May stories be made now? Without it, always. */
  storyGuard?: () => { go: boolean };
}

/**
 * The red-branch sources of the monitor, read from the files next to `runsDir`; only repositories in `watched()` (lower case).
 * The watchers and the chain tests use this one function. A file that cannot be read throws: the source is "not known".
 */
export function redBranchSources(runsDir: string, watched: () => ReadonlySet<string>): Pick<IncidentSources, "baseReds" | "ciReds" | "developBranch" | "redUnsure"> {
  const keep = <T extends { repo: string }>(list: T[]): T[] => {
    const names = watched();
    return list.filter((r) => names.has(r.repo.toLowerCase()));
  };
  return {
    baseReds: () => keep(liveReds(redFile(runsDir))),
    ciReds: () => keep(ciReds(ciWatchFile(runsDir))),
    // A repository that is not watched any more is never unsure: its old findings end.
    redUnsure: (source, repo, branch, now) => {
      if (!watched().has(repo.toLowerCase())) return false;
      try {
        return source === "ci" ? ciUnsure(ciWatchFile(runsDir), repo, now) : redUnsure(redFile(runsDir), repo, branch);
      } catch {
        return true;
      }
    },
    developBranch: (repo) => readCi(ciWatchFile(runsDir), repo)?.develop ?? redBranchOf(redFile(runsDir), repo),
  };
}

export interface IncidentCheck {
  now: Date;
  /** Every run there is. */
  briefs: RunBrief[];
  load: (dirName: string) => RunSummary | undefined;
  update?: { state: UpdateState; broken: boolean };
  findings: Finding[];
  sources: IncidentSources;
  log: (line: string) => void;
  act: (msg: string) => void;
}

const errorLine = (e: unknown): string => safeSentence(redactText(String((e as Error)?.message ?? e).split("\n")[0]!), 200);

const attempt = <T>(fn: (() => T) | undefined): T | undefined => {
  try {
    return fn?.();
  } catch {
    return undefined;
  }
};

async function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** One page of each release workflow that is due. Each workflow succeeds or fails on its own. */
async function readReleases(o: IncidentCheck, repo: string, stored: IncidentFile["release"]) {
  const reader = o.sources.reader ?? ghReleaseReader();
  const progress: NonNullable<IncidentFile["release"]> = { repo, workflows: { ...(stored?.repo === repo ? stored.workflows : {}) } };
  const workflows: NonNullable<IncidentInput["release"]>["workflows"] = [];
  let calls = 0;
  for (const file of RELEASE_WORKFLOWS) {
    const p = progress.workflows[file];
    let ok = p?.ok ?? [];
    let runs: CiRun[] = [];
    if (releaseDue(p, o.now)) {
      const page = p?.page ?? 1;
      const next: WorkflowProgress = { ...p, readAt: o.now.toISOString() };
      calls++;
      try {
        const json = await bounded(reader.runs(repo, file, page), o.sources.limitMs ?? CALL_LIMIT_MS);
        runs = countedRuns(json);
        const ids = (json as { workflow_runs: { id?: unknown }[] }).workflow_runs.map((r) => Number(r?.id)).filter(Number.isSafeInteger);
        const top = page === 1 ? Math.max(0, ...ids) : (next.top ?? 0);
        // More to read: a full page that does not reach what the last read had seen.
        if (next.seen !== undefined && ids.length >= RELEASE_PER_PAGE && Math.min(...ids) > next.seen) {
          next.page = page + 1;
          next.top = top;
        } else {
          delete next.page;
          delete next.top;
          if (top) next.seen = top;
        }
        const found = runs.filter((r) => r.conclusion === "success").map((r) => ({ id: r.id, at: r.at }));
        ok = [...new Map([...ok, ...found].map((x) => [x.id, x])).values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-MAX_SUCCESSES);
        next.ok = ok;
      } catch (e) {
        o.log(`! the release workflow ${file} of ${repo} could not be read: ${errorLine(e)}`);
      }
      progress.workflows[file] = next;
    }
    workflows.push({ file, runs, ok });
  }
  return { calls, progress, release: { repo, workflows } };
}

/** The repositories whose error budget is spent, from the budget record. An unreadable file reads as empty, so nothing is recorded or ended wrongly: undefined only when it cannot be read at all. */
function budgetsSpent(file: string): IncidentInput["budgets"] {
  try {
    return Object.values(readBudgetFile(file).repos).flatMap((e) => (e.since ? [{ repo: e.repo, since: e.since, spent: e.spent?.length ? e.spent : e.targets }] : []));
  } catch {
    return undefined;
  }
}

/**
 * A product fault's facts are copied when its incident ends (#1921), so a later release or check does not change its postmortem.
 * When the copy cannot be read the end is kept and the record is marked `factsPending`: the end stays a boundary (a recurrence
 * after it is a new episode, never merged into this one), the copy is retried at each check, and the postmortem waits.
 * Legacy records (ended before the copy existed, not pending) keep the live read. Without a source the incident ends as before.
 * Returns the records that are over now (their copy is saved).
 */
function keepEnded(incidents: Incident[], ended: Incident[], s: IncidentSources): Incident[] {
  const read = s.productFault;
  if (!read) return ended;
  // Only a product fault's end waits for its copy; every other ended record is over now.
  const copyWanted = (r: Incident): boolean => r.kind === "product-fault" && !!r.end && !!r.evidence.fault && !r.faultFacts;
  const over: Incident[] = ended.filter((r) => !copyWanted(r));
  for (const r of incidents) {
    if (!copyWanted(r)) continue;
    const isEnded = ended.includes(r);
    if (!isEnded && !r.factsPending) continue;
    const fault = r.evidence.fault;
    const end = r.end;
    if (fault === undefined || end === undefined) continue;
    const facts = attempt(() => read(fault, end));
    if (!facts) {
      r.factsPending = true;
      continue;
    }
    // Reported once, when the copy is saved: at the end, or at the first check that can read it.
    if (isEnded || r.factsPending) over.push(r);
    r.faultFacts = facts;
    delete r.factsPending;
  }
  return over;
}

async function check(o: IncidentCheck, counted: { calls: number }): Promise<void> {
  const s = o.sources;
  const file = s.file ?? incidentsFile();
  const loaded = loadIncidents(file);
  if (loaded.broken) o.act("the incident file could not be read; it was kept as monitor-incidents.json.broken");
  const cur = loaded.file;
  const repo = attempt(s.releaseRepo);
  const read = repo && validGithubName(repo) ? await readReleases(o, repo, cur.release) : undefined;
  counted.calls = read?.calls ?? 0;
  // The step names of runs that are recorded already are kept in the record: their run.json is not read again.
  const known = new Set(cur.incidents.flatMap((i) => i.evidence.runs ?? []));
  const results = detectIncidents({
    now: o.now, briefs: o.briefs, update: o.update, findings: o.findings, selfRepo: repo,
    stepOf: (b) => (known.has(b.dirName) ? undefined : attempt(() => {
      const run = o.load(b.dirName);
      return run && failure(run).step;
    })),
    baseReds: attempt(s.baseReds), ciReds: attempt(s.ciReds), developBranch: s.developBranch,
    repairs: repairsSince(0, { file: s.repairsFile }),
    release: read?.release,
    budgets: budgetsSpent(s.budgetFile ?? budgetFile(process.env.FACTORY_HOME ?? factoryHome())),
    drill: drillState(s.backupFile ?? backupStateFile(process.env.FACTORY_HOME ?? factoryHome())),
    productFaults: attempt(s.productFaults),
  });
  const merged = mergeIncidents(cur.incidents, results, o.now, cur.droppedBefore);
  const over = keepEnded(merged.incidents, merged.ended, s);
  const release = read?.progress ?? cur.release;
  const next: IncidentFile = { version: 1, incidents: merged.incidents, ...(release ? { release } : {}), ...(merged.droppedBefore ? { droppedBefore: merged.droppedBefore } : {}) };
  if (JSON.stringify(next) !== JSON.stringify(cur)) saveIncidents(next, file);
  for (const i of merged.fresh) o.act(`incident recorded (${i.kind}): ${i.summary}`);
  if (merged.fresh.length) attempt(() => s.fresh?.(merged.fresh));
  for (const i of over) o.act(`incident over (${i.kind}): ${i.summary}`);
}

/**
 * Records the incidents. Never throws. Checks of one file run one after the other, so a replaced monitor cannot write over a
 * newer record. Returns the calls made to GitHub: they count against the check's budget.
 */
export async function checkIncidents(o: IncidentCheck): Promise<number> {
  const counted = { calls: 0 };
  try {
    await inOrder(`incidents:${o.sources.file ?? incidentsFile()}`, () => check(o, counted));
  } catch (e) {
    o.log(`! incidents: ${errorLine(e)}`);
  }
  return counted.calls;
}

export const INCIDENTS_USAGE = "usage: scf incidents list [--json]   List the incidents the Foundry recorded by itself";

export function incidentsCommand(positionals: string[], o: { json?: boolean; file?: string }, out: (line: string) => void): number {
  if (positionals.length !== 1 || positionals[0] !== "list") throw new Error(INCIDENTS_USAGE);
  const { file, broken } = readIncidents(o.file);
  const incidents = [...file.incidents].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  if (o.json) out(JSON.stringify({ version: 1, incidents, ...(broken ? { broken: true } : {}) }, null, 2));
  else if (broken) out("monitor-incidents.json cannot be read (the monitor keeps it as monitor-incidents.json.broken at its next check)");
  else if (!incidents.length) out("no incidents recorded");
  else for (const i of incidents) for (const line of incidentLines(i)) out(line);
  return broken ? 1 : 0;
}
