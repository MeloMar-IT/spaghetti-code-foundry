import type { BotPrsAsk } from "../bot-prs.js";
import type { RollbackInput } from "../environments/watch-store.js";
import type { CiMainRed, CiRed } from "../ci-watch.js";
import type { LiveRed } from "../red-base.js";
import type { BurningTarget, EdgeTarget, LowTarget, PendingTarget, ShrinkTarget } from "../reliability/budget.js";
import type { TargetId } from "../reliability/targets.js";
import type { MonitorConfig, WatcherConfig } from "../config.js";
import type { DurationHistory } from "../estimate.js";
import type { RunLeftovers, RunStatus, RunSummary } from "../engine/state.js";
import { cleanLine, errorKind, explainError, GITHUB_LIMIT_RE, NOT_EXPLAINED, outputErrorLines } from "../errors.js";
import { classifyFailure, failedIndex, safeSentence } from "../failure.js";
import type { RateReading } from "../github.js";
import { MEMORY_FUTURE_MS, type MemoryRecord } from "../memory-watch.js";
import { freePercent, gbText, underPercent, type DiskInput } from "../disk.js";
import type { IssueRecord } from "../queue/issue-list.js";
import type { Scheduler } from "../queue/scheduler.js";
import { parseInterval } from "../queue/interval.js";
import type { TrackedIssue, WatcherStatus } from "../queue/watcher.js";
import { TEST_TRIES, type UpdateState } from "../self-update-state.js";
import type { SelfTests } from "../self-tests.js";
import type { Evidence, Finding, FindingInput, Severity } from "./findings.js";
import type { MeasureOwner } from "./measures.js";
import type { RepairClass } from "./repairs.js";
import type { RunStop } from "./red-stops.js";
import type { RepairSubject } from "./repair-state.js";
import type { EvidenceState, MeasuredRun } from "./slo-input.js";
import type { TestTimeSample } from "./test-times.js";
import { compareCodeUnits } from "../code-unit-order.js";

export interface LogLine { at: string; text: string }

/** A run that runs now, with the newest write to any of its logs. */
export interface ActiveRun { run: RunSummary; lastWrite?: string }

/** The newest run of the story that fixes a red branch (redStoryRuns in branch-red.ts). Plain data, no run id. */
export interface FixRun {
  repo: string; issue: number; status: RunStatus; finishedAt?: string; interrupted?: boolean;
  /** A job of the story is queued or running (a new run of the issue, or a resume of one of its runs). */
  busy?: boolean;
  /** The failed run could not be loaded, so its state now is not known: nothing is judged about it. */
  unknown?: boolean;
  /** The failed step and its error, when the run has them. */
  step?: string; error?: string;
  /** For a waiting run: the step that waits for a person, and since when (ISO), when the run has them. */
  waitStep?: string; waitSince?: string;
}

/** A lock the lock tool honours. `orphanSince` is set while its owner is not running. No run id. */
export interface AreaLock { repo: string; areas: string[]; at: string; orphanSince?: string }

/** A lock file of the lock tool that holds `@develop` (the merge turn), with the workspace of its lock folder. The run id is only to find the run: never in a finding. */
export interface DevelopLock { repo: string; runId: string; at: string; workspace: string }

/** What the lock read could not see: `all` counts whole lists that could not be read (or cut), `folders` are lock folders (`workspace/folder`, or `workspace/*` for a whole workspace that was not read to the end) with a file that could not be read. */
export interface LockGaps { all: number; folders: string[] }

/** Everything a detector may look at. Plain data: no detector calls an AI or GitHub. */
export interface DetectorInput {
  now: Date;
  /** The server was asleep just before this check: timers are overdue, so nothing is judged silent. */
  asleep: boolean;
  config: MonitorConfig;
  /** Runs that were resumed lately and runs that failed lately (loaded in full). */
  runs: RunSummary[];
  watchers: { cfg: WatcherConfig; status: WatcherStatus; issues?: TrackedIssue[] }[];
  log: LogLine[];
  /** Baseline stop records of the failed runs (baseline-stop.json); undefined: not read. */
  baseStops?: RunStop[];
  rate?: RateReading;
  /** The queue as it is now. */
  queue: ReturnType<Scheduler["queue"]>;
  /** The queue with the monitor's own story jobs too: only to tell whether a bug story is live. */
  liveQueue?: ReturnType<Scheduler["queue"]>;
  /** Every run and active run, the monitor's own story runs included: only to name who holds a lock or the merge turn. */
  holders?: { runs: RunSummary[]; active: ActiveRun[] };
  /** The monitor's own id: its log lines are not evidence. */
  monitorId: string;
  /** When the server woke up after a sleep (set only for the check right after it). */
  wokeAt?: string;
  /** Runs that run now. */
  active?: ActiveRun[];
  /** The `@develop` locks, story runs included, as far as they were read; undefined: no lock read at all, nothing is judged and nothing is closed. */
  developLocks?: DevelopLock[];
  /** Where some lock, holder or waiter could not be read, so nothing is closed: `workspace/folder`, `workspace/*` (a whole workspace) or `*` (everywhere). */
  developUnsure?: string[];
  /** Live holders that could not be read (another process drives them): reported without a name. */
  developAnonymous?: DevelopLock[];
  /** Live holders that this server does not run (another process drives them), loaded from the run folder. */
  developExternal?: ActiveRun[];
  /** Area locks that the lock tool honours. */
  areaLocks?: AreaLock[];
  /** The lock read was cut or had gaps: an area lock that is not listed may still be there, so no area finding is closed by its absence. */
  areaLocksUnsure?: boolean;
  /** When a job last started (or the scheduler was created). */
  lastStart?: string;
  /** When a story-lane job last started since the process began (not refinement runs or chores); undefined: none yet. */
  storyStart?: string;
  /** Open issues with a waiting label that Needs you does not list; undefined: not known (then nothing is judged). */
  unlisted?: WaitingUnlisted[];
  /** Saved issue lists of watched repositories; undefined: not known (then nothing is judged). */
  issueLists?: IssueListInput[];
  /** True when a run.json changed since then (ms) cannot be used, so that run is missing from `runs` and from the lists. */
  unreadableRunSince?: (since: number) => boolean;
  /** Set while the server waits to restart. */
  restart?: { why: "new_version" | "data_folder" | "settings" | "health"; since: string };
  /** test-times reports of runs on monitor.report_to in the last 7 days; undefined: not known (then nothing is judged). */
  testTimes?: TestTimeSample[];
  /** Usual step times from older succeeded runs. */
  history?: DurationHistory;
  /** The record of the self-update (`broken`: it could not be read). */
  update?: { state: UpdateState; broken: boolean };
  /** The saved memory growth of the server (undefined: none, or the record cannot be read). */
  memory?: MemoryRecord;
  /** The free space of the disk of the data folder, with sizes when it is low (undefined: not known, then nothing is judged). */
  disk?: DiskInput;
  /** Observations of runs within the SLO windows (from run.json and evidence.jsonl only; never telemetry). */
  measures?: MeasuredRun[];
  /** The evidence files of the runs that ended within the SLO windows. */
  evidence?: EvidenceState[];
  /** How often in a row the repair of each thing failed (see repair-state.ts). */
  repairs?: RepairSubject[];
  /** Every ended run whose tests were checked for processes left behind, of any age: "in a row" is not bound to a time window. */
  testRuns?: ({ repo: string; flow?: string } & RunLeftovers)[];
  /** The times of the full runs of the Foundry's own tests, and its load-sensitive test files. */
  selfTests?: SelfTests;
  /** GitHub CI workflows that are red on main, from the state file of ci-watch.ts. */
  ciWatch?: CiMainRed[];
  /** Red base branches and red CI workflows (as for the red-branch incident); undefined: not known. */
  baseReds?: LiveRed[]; ciReds?: CiRed[];
  /** The newest run of each red branch's fix or bug story; undefined: not known. */
  fixRuns?: FixRun[];
  /** Repositories set to Ask that have open pull requests of dependency-update bots (see bot-prs.ts). */
  botPrs?: BotPrsAsk[];
  /** The newest error-budget answers of the watched repositories; undefined: not known (then nothing is judged). */
  errorBudgets?: ErrorBudgetReading[];
  /** The open rollback proposals after deploys (#1793); undefined: not known (then nothing is judged and nothing is closed). */
  rollbacks?: RollbackInput[];
}

/** The newest error-budget answer of a watched repository (#1274). */
export interface ErrorBudgetReading {
  repo: string;
  /** When the answer was worked out (ISO). */
  at: string;
  low: LowTarget[];
  /** Targets that burn their budget fast (#1520). */
  burning?: BurningTarget[];
  /** Targets one bad event from a used-up budget (#1527). */
  edge?: EdgeTarget[];
  /** Targets used up at the 24-hour mark as old events leave the window (#2154). */
  shrink?: ShrinkTarget[];
  /** Targets that running stories which already needed help would use up (#2036). */
  pending?: PendingTarget[];
  /** The pending stories cannot be judged now: an open pending finding stays (#2036). */
  pendingUnsure?: boolean;
  /** Targets whose records could not be read in full: that such a target is not in `low` says nothing. */
  unknown?: TargetId[];
}

/** A saved issue list of a repository that enabled issue watchers check (for `dead-chain`). */
export interface IssueListInput {
  repo: string;
  /** Ids of the eligible watchers of this repository, sorted. */
  watchers: string[];
  /** Their trigger labels: an open issue with one of them is built by the Foundry. */
  labels: string[];
  /** Completion labels: an open issue with one of them is done (`dependency_done_labels`, the gitflow done label). Sorted. */
  done?: string[];
  cut: boolean;
  issues: IssueRecord[];
  /** Open issues with a trigger label, named as a dependency, whose newest run is parked. Sorted. */
  parked: number[];
  /** Like `parked`, but the newest run could not be read, so it may be parked. Sorted. */
  unknown?: number[];
  /** Issues of the monitor's own bug stories (their repair stories): never a waiting story. Sorted. */
  skip?: number[];
}

/** An open issue with a waiting label that Needs you did not list; `since`: when the monitor first saw it so. */
export interface WaitingUnlisted { watcher: string; repo: string; issue: number; label: "needs-info" | "waiting-approval"; since: string }

/** Who acts on a finding, and what it says about the limit, the window and the next step. */
export interface Slo {
  owner: MeasureOwner;
  threshold(c: MonitorConfig): string;
  window(c: MonitorConfig): string;
  action: string;
}

export interface Detector {
  name: string;
  /** What it looks for and why it matters: two short sentences the app can show. */
  description: string;
  /** auto: the Foundry fixes it alone; ask: it asks the owner first. */
  repair: RepairClass;
  /** Required for class `ask`: one sentence, the change the bug story would make. */
  ask?: string;
  run(input: DetectorInput): FindingInput[];
  /**
   * True when this check judged the fingerprint (its inputs were known), so not finding it means the problem is over.
   * A detector with this hook never expires an unjudged finding after 24 hours (unless `abandoned`).
   */
  clears?(input: DetectorInput, fingerprint: string, stored?: Finding): boolean;
  /** True when no later check can judge the fingerprint any more, so the 24-hour rule applies to it again. */
  abandoned?(input: DetectorInput, fingerprint: string): boolean;
  slo?: Slo;
}

/** A detector without a class, as the monitor also takes it (tests inject such detectors). */
export type DetectorLike = Omit<Detector, "repair"> & { repair?: RepairClass };

export const HOUR = 3_600_000;
const RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2 };
export const iso = (ms: number) => new Date(ms).toISOString();
export const uniq = <T>(list: T[]) => [...new Set(list)];
export const when = (r: RunSummary) => Date.parse(r.finishedAt ?? r.startedAt);
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
/** The newest `n` of a list of times, as ISO text. */
export const latest = (times: number[], n = 5) => [...times].sort((a, b) => b - a).slice(0, n).map(iso);
/** The `n`-th oldest of a list of times (1 = the oldest), or undefined when the list is shorter or has no finite time. Takes the full list. */
export function nthOldest(times: readonly number[], n: number): number | undefined {
  const sorted = times.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return sorted[Math.max(1, Math.trunc(n)) - 1];
}
/**
 * `reportableAt` of a finding (#1989): the earliest of the given moments, when its condition became a fault this detector
 * reports. Nothing finite: no field, so the newest evidence is used.
 */
export function reportable(dues: readonly (number | undefined)[]): { reportableAt?: string } {
  const finite = dues.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return finite.length ? { reportableAt: iso(Math.min(...finite)) } : {};
}

/** The failed step of a run, and its error (or the run's reason without the "step … failed:" prefix). */
export function failure(run: RunSummary): { step: string; error: string; record?: RunSummary["history"][number] } {
  const history = Array.isArray(run.history) ? run.history : [];
  const record = history[failedIndex(history)];
  const reason = (run.reason ?? "").replace(/^step "[\w./-]+" failed:\s*/, "");
  return { step: record?.id ?? "", error: (record?.error ?? reason).trim(), record };
}

/** The failed step that started the trouble: a step that only handles another step's failure (`on_failure`) steps back to it. */
export function rootFailure(run: RunSummary): { step: string; error: string; type?: string; output?: string } {
  const f = failure(run);
  const history = Array.isArray(run.history) ? run.history : [];
  let idx = failedIndex(history);
  let record = f.record;
  for (let i = 0; i < 8 && record && idx > 0 && !record.parent; i++) {
    const prev = history[idx - 1];
    const step = prev && run.flowDef?.steps?.find((s) => s.id === prev.id);
    if (!prev || prev.ok || prev.parent || !step || step.on_failure !== record.id) break;
    idx--;
    record = prev;
  }
  return { step: record?.id ?? f.step, error: (record?.error ?? f.error).trim(), type: record?.type, output: record?.output };
}

export const ownerRepo =(r: RunSummary): string | undefined => {
  const v = r.vars?.github_repo;
  return v && v !== "owner/repo" && /^[\w.-]+\/[\w.-]+$/.test(v) ? v : undefined;
};

/** Same run resumed more than N times in M minutes. */
const restartLoop: Detector = {
  name: "restart-loop",
  repair: "auto",
  description: "The same run is resumed again and again within a few minutes. It keeps a slot busy and never gets further.",
  run({ now, config, runs }) {
    const { resumes, within_minutes } = config.restart_loop;
    const from = now.getTime() - within_minutes * 60_000;
    const groups = new Map<string, { flow: string; steps: string[]; runs: number; max: number; total: number; times: number[]; due: number[] }>();
    // Per run: its resumes inside the window. A run over the threshold belongs to a group of flow + the set of steps.
    const hits = runs.flatMap((run) => {
      const log = (Array.isArray(run.resumeLog) ? run.resumeLog : []).filter((e) => Date.parse(e.at) >= from && Date.parse(e.at) <= now.getTime());
      return log.length > resumes ? [{ run, log }] : [];
    });
    for (const { run, log } of hits) {
      const steps = uniq(log.map((e) => e.from)).sort(compareCodeUnits);
      const key = `${run.flow}|${steps.join("+")}`;
      const g = groups.get(key) ?? { flow: run.flow, steps, runs: 0, max: 0, total: 0, times: [], due: [] };
      g.runs++;
      g.max = Math.max(g.max, log.length);
      g.total += log.length;
      const at = log.map((e) => Date.parse(e.at));
      g.times.push(...at);
      // The loop exists from the resume that made it more than `resumes` (#1989).
      g.due.push(nthOldest(at, resumes + 1) ?? Number.NaN);
      groups.set(key, g);
    }
    return [...groups].map(([key, g]) => ({
      ...reportable(g.due),
      detector: "restart-loop",
      fingerprint: `restart-loop|${key}`,
      severity: "critical" as const,
      summary: `Runs of flow ${g.flow} are resumed again and again at step ${g.steps.join(" and ")}: ${g.max} times in ${within_minutes} minutes.`,
      evidence: { counts: { runs: g.runs, resumes: g.total, most_resumes_of_one_run: g.max, within_minutes }, times: latest(g.times), steps: g.steps, flows: [g.flow] },
      about: "foundry" as const,
    }));
  },
};

/** A watcher's check failed more than N checks in a row; grouped by kind of error. */
const watcherError: Detector = {
  name: "watcher-error",
  repair: "auto",
  description: "A watcher's check failed many times in a row. It finds no new work until the cause is fixed.",
  run({ config, watchers }) {
    const groups = new Map<string, { kind: string; ids: string[]; checks: number; since: number[]; lines: string[]; due: number[] }>();
    for (const { cfg, status } of watchers) {
      const error = status.lastError;
      if (!cfg.enabled || !error || (status.errorCount ?? 0) <= config.watcher_error.checks || GITHUB_LIMIT_RE.test(error)) continue;
      const ex = explainError(error, "watcher");
      const kind = ex.why === NOT_EXPLAINED ? errorKind(error) : ex.what;
      const g = groups.get(kind) ?? { kind, ids: [], checks: 0, since: [], lines: [], due: [] };
      g.ids.push(cfg.id);
      g.checks = Math.max(g.checks, status.errorCount ?? 0);
      if (status.errorSince) g.since.push(Date.parse(status.errorSince));
      // The fault exists from the failure after the `checks`-th one, at its real time (#1989). A status without the times
      // (from before them) gives no time: the earliest evidence then stands.
      const failures = (status.errorAts ?? []).map((x) => Date.parse(x));
      g.due.push(failures[config.watcher_error.checks] ?? Number.NaN);
      g.lines.push(cleanLine(error).slice(0, 300));
      groups.set(kind, g);
    }
    return [...groups].map(([kind, g]) => ({
      detector: "watcher-error",
      fingerprint: `watcher-error|${kind}`,
      severity: "major" as const,
      summary: `${plural(g.ids.length, "watcher")} failed ${g.checks} checks in a row: ${kind}.`,
      evidence: { counts: { watchers: g.ids.length, failed_checks: g.checks }, times: latest(g.since), watchers: g.ids.sort(compareCodeUnits), lines: uniq(g.lines).slice(0, 5) },
      about: "foundry" as const,
      ...reportable(g.due),
    }));
  },
};

/** GitHub's request limit was hit, or more than N% of it was used. */
const githubLimit: Detector = {
  name: "github-limit",
  repair: "auto",
  description: "GitHub's request limit is used up or nearly used up. Every call of the Foundry is refused until it resets.",
  run({ now, config, watchers, log, rate, monitorId, runs }) {
    const t = now.getTime();
    const found = new Map<string, FindingInput>();
    const add = (resource: string, severity: Severity, summary: string, evidence: Evidence) => {
      const fingerprint = `github-limit|${resource}`;
      const have = found.get(fingerprint);
      if (!have) {
        found.set(fingerprint, { detector: "github-limit", fingerprint, severity, summary, evidence, about: "foundry" });
        return;
      }
      // The same problem seen again: keep the worse severity, and every count, time, step and line.
      const hits = (have.evidence.counts?.hits ?? 0) + (evidence.counts?.hits ?? 0);
      const worse = RANK[severity] < RANK[have.severity];
      have.evidence = {
        ...(worse ? evidence : have.evidence),
        counts: { ...(have.evidence.counts ?? {}), ...(evidence.counts ?? {}), ...(hits ? { hits } : {}) },
        times: uniq([...(have.evidence.times ?? []), ...(evidence.times ?? [])]).slice(0, 5),
        steps: uniq([...(have.evidence.steps ?? []), ...(evidence.steps ?? [])]),
        lines: uniq([...(have.evidence.lines ?? []), ...(evidence.lines ?? [])]).slice(0, 5),
      };
      if (worse) {
        have.severity = severity;
        have.summary = summary;
      }
    };
    const kindOf = (text: string) => (/secondary rate limit/i.test(text) ? "secondary" : /graphql/i.test(text) ? "graphql" : "core");
    const hit = (text: string, source: string, at?: number) => {
      const kind = kindOf(text);
      add(kind, "critical", `GitHub's request limit (${kind}) was hit: the Foundry's calls are refused until it is lifted.`,
        { counts: { hits: 1 }, ...(at ? { times: [iso(at)] } : {}), lines: [cleanLine(text).slice(0, 300)], steps: source ? [source] : [] });
    };

    // 1. The stored reading of `gh api rate_limit`, when it is fresh and its window has not reset.
    if (rate && t - Date.parse(rate.at) < HOUR) {
      for (const [name, r] of Object.entries(rate.resources)) {
        if (r.reset * 1000 <= t || r.limit <= 0) continue;
        const percent = Math.round((r.used / r.limit) * 100);
        if (r.remaining === 0) add(name, "critical", `GitHub's request limit (${name}) is used up: ${r.used} of ${r.limit} requests.`, { counts: { used: r.used, limit: r.limit, percent }, times: [rate.at] });
        else if ((r.used / r.limit) * 100 > config.github_limit.percent) add(name, "major", `More than ${config.github_limit.percent}% of GitHub's request limit (${name}) is used: ${percent}%.`, { counts: { used: r.used, limit: r.limit, percent }, times: [rate.at] });
      }
    }
    // 2. A watcher that could not check because of the limit.
    for (const { cfg, status } of watchers) {
      // Only a recent check counts: an old error of a slow watcher would keep the finding alive for ever.
      const last = Date.parse(status.lastTick ?? status.startedAt ?? "");
      if (cfg.enabled && status.lastError && GITHUB_LIMIT_RE.test(status.lastError) && t - last <= HOUR) hit(status.lastError, "", last);
    }
    // 3. The server's own log of the last hour.
    for (const line of log) {
      const at = Date.parse(line.at);
      if (t - at > HOUR || line.text.startsWith(`[${monitorId}]`) || !GITHUB_LIMIT_RE.test(line.text)) continue;
      hit(line.text, "", at);
    }
    // 4. Runs that failed in the last hour: the reason, the step's error, and the output of a shell step (an agent may quote the words).
    for (const run of runs) {
      if (run.status !== "failed" || t - when(run) > HOUR) continue;
      const { step, record } = failure(run);
      const texts = [run.reason ?? "", record?.error ?? "", ...(record?.type === "shell" ? (record.output ?? "").split("\n") : [])];
      const line = texts.find((x) => GITHUB_LIMIT_RE.test(x));
      if (line) hit(line.trim(), step, when(run));
    }
    return [...found.values()];
  },
};

/** An enabled watcher finished no check for N times its interval. */
const watcherSilent: Detector = {
  name: "watcher-silent",
  repair: "auto",
  description: "An enabled watcher finished no check for many times its interval. It may be stuck, so no new work arrives.",
  run({ now, asleep, config, watchers, restart }) {
    if (asleep || restart) return [];
    const out: FindingInput[] = [];
    for (const { cfg, status } of watchers) {
      if (!cfg.enabled) continue;
      let every: number;
      try {
        every = parseInterval(cfg.every);
      } catch {
        continue; // the watcher reports a bad interval as its own error
      }
      const last = status.lastTick ?? status.startedAt;
      if (!last) continue;
      const silent = now.getTime() - Date.parse(last);
      if (silent <= config.watcher_silent.intervals * every) continue;
      out.push({
        detector: "watcher-silent",
        fingerprint: `watcher-silent|${cfg.id}`,
        severity: "critical",
        summary: `Watcher ${cfg.id} finished no check for ${Math.round(silent / 60_000)} minutes (its interval is ${cfg.every}).`,
        evidence: { counts: { silent_minutes: Math.round(silent / 60_000), interval_minutes: Math.round(every / 60_000) }, times: [last], watchers: [cfg.id] },
        about: "foundry",
        ...reportable([Date.parse(last) + config.watcher_silent.intervals * every]),
        ...(cfg.github_repo ? { repo: cfg.github_repo } : {}),
      });
    }
    return out;
  },
};

/** A failed run that no fixed rule explains: the step it failed at and the first line of its error. */
export interface Unexplained {
  step: string;
  line: string;
  repo?: string;
  record?: RunSummary["history"][number];
}

/** The one test of "no fixed rule explains this failure", of the detector and of self-healing. */
export function unexplainedFailure(run: RunSummary): Unexplained | undefined {
  if (run.status !== "failed") return undefined;
  const { step, error, record } = failure(run);
  if (explainError(error, "run").why !== NOT_EXPLAINED) return undefined;
  // The model's note is not a rule: it is left out, so the run counts as before.
  if (classifyFailure({ status: run.status, reason: run.reason, history: run.history, failureNote: undefined }).cause !== "code") return undefined;
  const line = cleanLine(error.split("\n").find((l) => l.trim()) ?? "").slice(0, 160);
  const repo = ownerRepo(run);
  return { step, line, ...(repo ? { repo } : {}), ...(record ? { record } : {}) };
}

export const unexplainedFingerprint = (flow: string, u: Pick<Unexplained, "step" | "line" | "repo">): string =>
  `unexplained-failure|${u.repo ?? ""}|${flow}|${u.step}|${u.line}`;

/** A run failed with an error that no rule of the Foundry explains. */
const unexplainedFailureDetector: Detector = {
  name: "unexplained-failure",
  repair: "auto",
  description: "A run failed with an error that no rule of the Foundry explains. It may be a bug that needs a fix.",
  run({ now, config, runs }) {
    const from = now.getTime() - config.unexplained_failure.within_hours * HOUR;
    const groups = new Map<string, { flow: string; step: string; line: string; more: string[]; newest: number; repo?: string; times: number[] }>();
    for (const run of runs) {
      if (when(run) < from) continue;
      const u = unexplainedFailure(run);
      if (!u) continue;
      const { step, line, record, repo } = u;
      const key = `${run.flow}|${step}|${line}|${repo ?? ""}`;
      const g = groups.get(key) ?? { flow: run.flow, step, line, more: [], newest: -1, repo, times: [] };
      g.times.push(when(run));
      // The error lines of the newest run's output. Only a shell step's output counts: an agent's output is model text.
      if (when(run) >= g.newest) {
        g.newest = when(run);
        g.more = record?.type === "shell" ? outputErrorLines(record.output).filter((l) => l !== line) : [];
      }
      groups.set(key, g);
    }
    return [...groups.values()].filter((g) => g.times.length >= config.unexplained_failure.runs).map((g) => ({
      detector: "unexplained-failure",
      fingerprint: unexplainedFingerprint(g.flow, g),
      severity: "minor" as const,
      summary: `A run of flow ${g.flow} failed${g.step ? ` at step ${g.step}` : ""} with an error the Foundry cannot explain.`,
      evidence: { counts: { failures: g.times.length }, times: latest(g.times), steps: g.step ? [g.step] : [], lines: [...new Set([g.line, ...g.more].filter(Boolean))].slice(0, 5), flows: [g.flow], ...(g.repo ? { repos: [g.repo] } : {}) },
      about: "project" as const,
      // The fault exists once the condition reached its count: the N-th oldest failure of the full list (#1989).
      ...reportable([nthOldest(g.times, config.unexplained_failure.runs)]),
      ...(g.repo ? { repo: g.repo } : {}),
    }));
  },
};

/** The self-update failed (the old version keeps running), or it could not go back, or its record is broken. */
const selfUpdate: Detector = {
  name: "self-update",
  repair: "ask",
  description: "A self-update failed, could not go back, or its record cannot be read. The Foundry then keeps running an old version, or self-update is stopped until a person checks the checkout.",
  ask: "Find why the update failed and repair the checkout or the failing tests, so the next self-update installs.",
  run({ update }) {
    if (!update) return [];
    if (update.broken) {
      return [{
        detector: "self-update",
        fingerprint: "self-update|state",
        severity: "critical",
        summary: "The self-update record could not be read; self-update is stopped until a person checks the checkout.",
        evidence: { counts: { failed: 1 } },
        about: "foundry",
      }];
    }
    const f = update.state.failed;
    if (!f) return [];
    const sha = f.commit.slice(0, 7);
    if (f.stage === "test" && (f.tries ?? 0) >= TEST_TRIES && f.backOk !== false) {
      // The third failed try of one commit, in the tests: one finding (and so one story) per commit.
      // `mixed`: an earlier try failed before the tests, so the tests did not fail every time.
      return [{
        detector: "self-update",
        fingerprint: `self-update|test|${f.commit}`,
        severity: "major",
        summary: f.mixed
          ? `The update to ${sha} was given up after ${f.tries} tries; the last one failed in the tests; the old version keeps running.`
          : `The tests of ${sha} failed ${f.tries} times; the old version keeps running.`,
        evidence: {
          counts: { [f.mixed ? "update_tries" : "failed_tries"]: f.tries ?? TEST_TRIES }, times: [f.at], steps: ["test"], lines: f.lines ?? [], commit: f.commit,
          ...(f.tests?.length ? { tests: f.tests.slice(0, 20) } : {}),
        },
        about: "foundry",
      }];
    }
    const [severity, summary]: [Severity, string] =
      f.backOk === false ? ["critical", `The update to ${sha} failed and the Foundry could not go back to the version before it; the checkout must be repaired by hand.`]
      : f.stage === "start" ? ["critical", `The update to ${sha} did not start healthy; the Foundry went back to the version before it.`]
      : ["major", `The update to ${sha} failed at ${f.setup ? "set-up" : f.stage}; the old version keeps running.`];
    return [{
      detector: "self-update",
      fingerprint: `self-update|${f.stage}`,
      severity,
      summary,
      evidence: { counts: { failed: 1 }, times: [f.at], steps: [f.stage], lines: f.lines ?? [] },
      about: "foundry",
    }];
  },
};

export { selfUpdate as selfUpdateDetector };

/** How long a growth that the bug stories took over is still shown. */
const MEMORY_SHOWN_MS = 24 * HOUR;

/** The server's memory stayed above its limit (see memory-watch.ts, which also restarts the server). */
const memoryGrowth: Detector = {
  name: "memory-growth",
  repair: "auto",
  description: "The server's memory stayed above its limit, so it restarts at the next safe moment. A slow leak should be fixed before it wedges the server.",
  run({ now, memory }) {
    if (!memory) return [];
    const age = now.getTime() - Date.parse(memory.at);
    // A growth that no bug story took over yet stays, however old: the quiet time, a closed gate or downtime may delay it.
    if (Number.isNaN(age) || age < -MEMORY_FUTURE_MS || (memory.handed && age > MEMORY_SHOWN_MS)) return [];
    const highest = Math.max(...memory.samples.map((s) => s.mb));
    return [{
      detector: "memory-growth",
      fingerprint: "memory-growth",
      severity: "major",
      summary: `The server's memory reached ${highest} MB, above its limit of ${memory.limit_mb} MB; it restarts at the next safe moment.`,
      evidence: { counts: { limit_mb: memory.limit_mb, highest_mb: highest, samples: memory.samples.length }, times: [memory.at], memory: memory.samples },
      about: "foundry",
    }];
  },
};

/** The disk of the data folder is nearly full: the old workspaces are cleaned up (workspace-cleanup.ts), and new runs wait under a lower limit. */
const diskLow: Detector = {
  name: "disk-low",
  repair: "auto",
  description: "The disk of the data folder has little free space left. When it is full, runs fail and the Foundry cannot write its files.",
  run({ disk, config }) {
    if (!disk || !underPercent(disk, config.disk_low.percent)) return [];
    const lines = [
      ...(disk.runsBytes !== undefined ? [`runs/: ${gbText(disk.runsBytes)}`] : []),
      ...(disk.biggest ?? []).map((b) => `${b.name.slice(0, 80)}: ${gbText(b.bytes)}`),
    ];
    const mb = (bytes: number): number => Math.round(bytes / 1048576);
    const counts: Record<string, number> = { free_mb: mb(disk.freeBytes), total_mb: mb(disk.totalBytes), limit_percent: config.disk_low.percent };
    const add = (key: string, value: number | undefined): void => { if (value !== undefined) counts[key] = value; };
    add("data_mb", disk.dataBytes === undefined ? undefined : mb(disk.dataBytes));
    // An estimate made when the sizes were read, so growth of the Foundry's own folders since then is not counted as outside use.
    add("other_used_mb", disk.otherBytes === undefined ? undefined : mb(disk.otherBytes));
    add("runs_mb", disk.runsBytes === undefined ? undefined : mb(disk.runsBytes));
    add("runs_workspace_mb", disk.runParts === undefined ? undefined : mb(disk.runParts.workspaceBytes));
    add("runs_home_mb", disk.runParts === undefined ? undefined : mb(disk.runParts.homeBytes));
    add("runs_tmp_mb", disk.runParts === undefined ? undefined : mb(disk.runParts.tmpBytes));
    add("run_workspaces", disk.runParts?.workspaces);
    add("runs_archive_mb", disk.archiveBytes === undefined ? undefined : mb(disk.archiveBytes));
    if (disk.sizesUnknown) counts.sizes_unknown = 1;
    return [{
      detector: "disk-low",
      fingerprint: "disk-low",
      severity: "major",
      summary: `Only ${freePercent(disk).toFixed(1)}% (${gbText(disk.freeBytes)}) of the disk of the data folder is free, under the limit of ${config.disk_low.percent}%.`,
      evidence: { counts, lines },
      about: "foundry",
    }];
  },
};

/** A GitHub CI workflow is red on main (see ci-watch.ts, which makes the bug story). */
const ciMainRed: Detector = {
  name: "ci-main-red",
  repair: "ask",
  ask: "Fix the GitHub CI workflow that fails on the main branch.",
  description: "A GitHub CI workflow failed twice in a row on the main branch. What is released from main may be broken.",
  run({ ciWatch }) {
    return (ciWatch ?? []).map((r): FindingInput => ({
      detector: "ci-main-red",
      fingerprint: `ci-main-red|${r.repo.toLowerCase()}|${r.workflow}`,
      severity: "major",
      summary: `GitHub CI workflow ${cleanLine(safeSentence(r.name, 100))} fails on ${cleanLine(r.branch)} of ${r.repo}.`,
      evidence: { counts: { red_runs: 2 }, times: [r.since], repos: [r.repo] },
      about: "project",
      repo: r.repo,
    }));
  },
};

/** Dependency-update bots have open pull requests on a repository that is set to Ask (see bot-prs.ts). */
const botPrsOpen: Detector = {
  name: "bot-prs",
  repair: "ask",
  ask: "Close the open pull requests of dependency-update bots, or set Bot pull requests to Close or Keep in the repository's Run settings.",
  description: "Dependency-update bots have open pull requests on a watched repository whose Bot pull requests setting is Ask. They pile up while nobody closes or merges them.",
  run({ botPrs }) {
    return (botPrs ?? []).map((r): FindingInput => ({
      detector: "bot-prs",
      fingerprint: `bot-prs|${r.repo.toLowerCase()}`,
      severity: "minor",
      summary: `${r.open} open pull ${r.open === 1 ? "request" : "requests"} of dependency-update bots on ${r.repo}.`,
      evidence: { counts: { open: r.open }, times: [r.since], repos: [r.repo], lines: r.titles },
      about: "project",
      repo: r.repo,
    }));
  },
};

export const DETECTORS: Detector[] = [restartLoop, watcherError, githubLimit, watcherSilent, unexplainedFailureDetector, selfUpdate, memoryGrowth, diskLow, ciMainRed, botPrsOpen];

/** Hides what an error message of a crashed detector may hold: folders and long numbers. */
const safeMessage = (e: unknown) => cleanLine(String((e as Error)?.message ?? e)).slice(0, 200);

/** Runs every detector. One that throws becomes a finding of its own and does not stop the others. */
export function runDetectors(detectors: readonly DetectorLike[], input: DetectorInput): FindingInput[] {
  const out: FindingInput[] = [];
  for (const d of detectors) {
    try {
      out.push(...d.run(input));
    } catch (e) {
      const msg = safeMessage(e);
      out.push({
        detector: "detector-failed",
        fingerprint: `detector-failed|${d.name}`,
        severity: "major",
        summary: `Detector ${d.name} failed, so its problems are not checked.`,
        evidence: { lines: [msg], counts: { failed: 1 } },
        about: "foundry",
      });
    }
  }
  return out;
}

/** The open stored findings of detectors with `clears` that were not found: judged ones are over, the others are not known. */
function judgeMissed(detectors: readonly DetectorLike[], stored: readonly Finding[], found: readonly FindingInput[], input: DetectorInput) {
  const seen = new Set(found.map((f) => f.fingerprint));
  const cleared = new Set<string>();
  const unjudged = new Set<string>();
  for (const d of detectors) {
    if (!d.clears) continue;
    const failed = seen.has(`detector-failed|${d.name}`);
    for (const f of stored) {
      if (f.detector !== d.name || f.gone || seen.has(f.fingerprint)) continue;
      try {
        if (!failed && d.clears(input, f.fingerprint, f)) cleared.add(f.fingerprint);
        else if (!d.abandoned?.(input, f.fingerprint)) unjudged.add(f.fingerprint);
      } catch {
        unjudged.add(f.fingerprint); // a hook that throws judged nothing
      }
    }
  }
  return { cleared: [...cleared], unjudged: [...unjudged] };
}

/** Pure, never throws. The open stored findings whose detector judged them in this check and did not find them. */
export function clearedFingerprints(detectors: readonly DetectorLike[], stored: readonly Finding[], found: readonly FindingInput[], input: DetectorInput): string[] {
  return judgeMissed(detectors, stored, found, input).cleared;
}

/** Pure, never throws. The open stored findings whose detector could not judge them: they must not expire by age. */
export function unjudgedFingerprints(detectors: readonly DetectorLike[], stored: readonly Finding[], found: readonly FindingInput[], input: DetectorInput): string[] {
  return judgeMissed(detectors, stored, found, input).unjudged;
}
