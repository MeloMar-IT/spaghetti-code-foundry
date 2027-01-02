import type { MonitorConfig } from "../config.js";
import type { RepairClass } from "./repairs.js";
import { redStopRuns } from "./red-stops.js";
import { cleanLine, outputErrorLines } from "../errors.js";
import { stepVisits } from "../estimate.js";
import { baselineVerdict, baselineReason, isKnownRedStop, isStoryFindingsStop } from "../failure.js";
import type { RunSummary } from "../engine/state.js";
import { parseInterval } from "../queue/watcher.js";
import { bugStoryLive, honestHold, judgedWait, LONG_WAIT_KINDS } from "../queue/wait-reason.js";
import { nextStep, queuedNext, type NextKind } from "../next-step.js";
import { branchRed, redFixBlocked, redFixFailed, redFixWaiting } from "./branch-red.js";
import { deadChains } from "./chains.js";
import { alikeParts, batchRed, firstOwnFix, redVisitKeys, staticChecksFailed, summaryPending, type StoryTests } from "./develop-red-tests.js";
import { ownLane } from "../queue/lanes.js";
import { developTurnHeld, developTurnLong, developTurnTimeout } from "./develop-turn.js";
import { DETECTORS, failure, HOUR, rootFailure, iso, latest, nthOldest, ownerRepo, plural, reportable, uniq, when, type Detector, type DetectorInput, type IssueListInput } from "./detectors.js";
import type { Finding, FindingInput } from "./findings.js";
import type { MeasureOwner } from "./measures.js";
import { repairFailed } from "./repair-state.js";
import { SELF_TEST_DETECTORS } from "./self-test-detectors.js";
import { chainLine } from "./story.js";
import { SLO_DETECTORS } from "./slo-detectors.js";
import { SKILL_SOURCE_DETECTOR } from "./skill-source-findings.js";
import { heavyTestFiles, SHARE_DAYS, SHARE_PERCENT } from "./test-times.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { rollbackProposed } from "../environments/watch-monitor.js";

// Detectors of the slower and quieter problems: work that stands still, steps that keep failing, labels that lie.
// Plain data in, findings out. They never call an AI or GitHub, and no evidence holds a run id.

const MIN = 60_000;
const num = (text: string | undefined): number => {
  const t = Date.parse(text ?? "");
  return Number.isFinite(t) ? t : 0;
};

/** The step a running run is at, or the first one of a run that has not recorded a step yet. */
function currentStep(run: RunSummary) {
  const steps = run.flowDef?.steps;
  if (!Array.isArray(steps)) return undefined;
  const id = run.state?.next ?? (run.history?.length ? undefined : steps.find((s) => !s.jump_only)?.id);
  return id ? steps.find((s) => s.id === id) : undefined;
}

/**
 * The timeout of the step a run is at, in seconds; undefined when it has none. "unknown" for a `flow` step (the engine
 * does not apply its timeout to the steps inside) and a `parallel` step with a `flow` child: they are not judged.
 */
function stepTimeoutSec(run: RunSummary): number | undefined | "unknown" {
  const step = currentStep(run);
  if (!step) return "unknown";
  const dflt = run.flowDef.defaults?.timeout_sec;
  if (step.type === "flow") return "unknown";
  if (step.type === "parallel") {
    const kids = step.steps.map((id) => run.flowDef.steps.find((s) => s.id === id));
    if (kids.some((k) => !k || k.type === "flow")) return "unknown";
    const t = kids.map((k) => k!.timeout_sec ?? dflt);
    return t.some((x) => x === undefined) ? undefined : Math.max(...(t as number[]));
  }
  // a step that waits for an outside gate is quiet by design, up to its own wait (#1772)
  if (step.type === "approval" && step.outside) return step.outside.wait_sec ?? 3600;
  return step.timeout_sec ?? dflt;
}

const repoOf = (run: RunSummary) => ownerRepo(run) ?? "";

/** A running run wrote nothing to its log for longer than the timeout of its step plus a margin. */
const stuckRun: Detector = {
  name: "stuck-run",
  repair: "auto",
  description: "A running run wrote nothing to its log for longer than its step may take. It holds a slot and its story stands still until someone notices.",
  run({ now, asleep, config, active, wokeAt }) {
    if (asleep) return [];
    const t = now.getTime();
    const { extra_minutes, no_timeout_minutes } = config.stuck_run;
    const groups = new Map<string, { flow: string; step: string; repo: string; runs: number; quiet: number; since: number[]; due: number[] }>();
    for (const { run, lastWrite } of active ?? []) {
      // a step that waits for a local model is meant to be quiet (#1584)
      if (run.status !== "running" || run.modelWait) continue;
      const timeout = stepTimeoutSec(run);
      if (timeout === "unknown") continue;
      const step = currentStep(run)!;
      const limit = (timeout === undefined ? no_timeout_minutes * 60 : timeout) * 1000 + extra_minutes * MIN;
      // The quiet time starts at the newest sign of life: a log line, the start, a resume, the step's start, the wake-up.
      const resumes = Array.isArray(run.resumeLog) ? run.resumeLog.map((e) => num(e.at)) : [];
      const since = Math.max(num(lastWrite), num(run.startedAt), num(run.stepStartedAt), num(wokeAt), ...resumes);
      if (!since || t - since <= limit) continue;
      const key = `${repoOf(run)}|${run.flow}|${step.id}`;
      const g = groups.get(key) ?? { flow: run.flow, step: step.id, repo: repoOf(run), runs: 0, quiet: 0, since: [], due: [] };
      g.runs++;
      g.quiet = Math.max(g.quiet, Math.round((t - since) / MIN));
      g.since.push(since);
      g.due.push(since + limit);
      groups.set(key, g);
    }
    return [...groups].map(([key, g]) => ({
      detector: "stuck-run",
      fingerprint: `stuck-run|${key}`,
      severity: "major" as const,
      summary: `${plural(g.runs, "run")} of flow ${g.flow} wrote nothing to the log for ${g.quiet} minutes at step ${g.step}.`,
      evidence: { counts: { runs: g.runs, quiet_minutes: g.quiet }, times: latest(g.since), steps: [g.step], flows: [g.flow], ...(g.repo ? { repos: [g.repo] } : {}) },
      about: "foundry" as const,
      ...reportable(g.due),
      ...(g.repo ? { repo: g.repo } : {}),
    }));
  },
};

/** The same step of the same flow ended runs as failed for several different issues. */
const sameStepFailing: Detector = {
  name: "same-step-failing",
  repair: "auto",
  description: "The same step failed the run for several different issues in a short time, so the cause is probably the step or the project. A red base (known, or judged from named tests), a held develop turn or the story's own findings is not counted.",
  run({ now, config, runs, baseStops, baseReds }) {
    const { issues, within_hours } = config.same_step_failing;
    const redRuns = redStopRuns(baseStops ?? [], baseReds);
    const from = now.getTime() - within_hours * HOUR;
    const groups = new Map<string, { flow: string; step: string; repo: string; issues: Set<string>; runs: number; times: number[]; firstOf: Map<string, number>; line: string; more: string[]; newest: number }>();
    for (const run of runs) {
      if (run.status !== "failed" || when(run) < from || when(run) > now.getTime()) continue;
      const reason = run.reason ?? "";
      // A person's "no", the run's own budget and an interrupted run say nothing about the step.
      if (/interrupted/.test(reason) || /^run budget of /.test(reason) || /^rejected\b/.test(failure(run).error)) continue;
      // The base branch is already known to be red: the red-base fix story and `branch-red` report it.
      if (isKnownRedStop(run.history)) continue;
      // It named its failing tests on a commit judged red: the red-base handling took it over (#2107).
      if (redRuns.has(run.runId)) continue;
      const issue = run.vars?.issue;
      if (!issue) continue;
      const { step, error, type, output } = rootFailure(run);
      const verdict = baselineVerdict(run.history);
      if (!step) continue;
      // waited too long for the merge turn another run held: develop-turn-held reports it
      if (developTurnTimeout({ step, type, output })) continue;
      // the story's own blocking findings after its one fix pass: a verdict on the story, not on the step
      if (type === "shell" && step === "findings_confirm" && isStoryFindingsStop(output)) continue;
      const repo = repoOf(run);
      const key = `${repo}|${run.flow}|${step}`;
      const g = groups.get(key) ?? { flow: run.flow, step, repo, issues: new Set(), runs: 0, times: [], firstOf: new Map<string, number>(), line: "", more: [], newest: 0 };
      g.issues.add(issue);
      g.runs++;
      g.times.push(when(run));
      g.firstOf.set(issue, Math.min(g.firstOf.get(issue) ?? Number.POSITIVE_INFINITY, when(run)));
      if (when(run) >= g.newest) {
        g.newest = when(run);
        g.line = cleanLine(verdict ? baselineReason(verdict) : (error.split("\n").find((l) => l.trim()) ?? "")).slice(0, 160);
        // Only a shell step's output counts (an agent's output is model text); a baseline stop keeps its verdict line alone.
        g.more = !verdict && type === "shell" ? outputErrorLines(output).filter((l) => l !== g.line) : [];
      }
      groups.set(key, g);
    }
    return [...groups].filter(([, g]) => g.issues.size >= issues).map(([key, g]) => ({
      detector: "same-step-failing",
      fingerprint: `same-step-failing|${key}`,
      severity: "major" as const,
      summary: `Step ${g.step} of flow ${g.flow} failed the run for ${g.issues.size} different issues in ${within_hours} hours.`,
      evidence: { counts: { issues: g.issues.size, runs: g.runs, within_hours }, times: latest(g.times), steps: [g.step], flows: [g.flow], ...(g.line ? { lines: [...new Set([g.line, ...g.more])].slice(0, 5) } : {}), ...(g.repo ? { repos: [g.repo] } : {}) },
      about: "project" as const,
      // The fault exists once the `issues`-th different issue failed at the step (#1989), from the full list.
      ...reportable([nthOldest([...g.firstOf.values()], issues)]),
      ...(g.repo ? { repo: g.repo } : {}),
    }));
  },
};

const LABEL_WORDS: Record<string, string> = { working: "working", done: "done", needsInfo: "needs-info", waiting: "waiting-approval", failed: "failed", queued: "waiting for its turn" };

/** An issue's status label did not fit its newest run for several checks in a row. */
const labelMismatch: Detector = {
  name: "label-mismatch",
  repair: "auto",
  description: "An issue carries a status label that does not match its newest run, check after check. People then look at the wrong story and the watcher may not move it on.",
  run({ config, watchers, restart }) {
    if (restart) return [];
    const out: FindingInput[] = [];
    for (const { cfg, status, issues } of watchers) {
      if (!cfg.enabled || status.lastError || !issues) continue; // a watcher in error shows old data
      const off = issues.filter((i) => i.labelOff && i.labelOff.checks > config.label_mismatch.checks);
      if (!off.length) continue;
      const lines = off.slice(0, 5).map((i) => `#${i.issue}: the label says ${LABEL_WORDS[i.labelOff!.label] ?? "something else"}, the run is ${i.labelOff!.run}`);
      out.push({
        detector: "label-mismatch",
        fingerprint: `label-mismatch|${cfg.id}`,
        severity: "major",
        summary: `${plural(off.length, "issue")} of ${cfg.github_repo || cfg.id} ${off.length === 1 ? "has" : "have"} a status label that does not match the run.`,
        evidence: { counts: { issues: off.length, checks: Math.max(...off.map((i) => i.labelOff!.checks)) }, lines, watchers: [cfg.id], ...(cfg.github_repo ? { repos: [cfg.github_repo] } : {}) },
        about: "foundry",
        ...(cfg.github_repo ? { repo: cfg.github_repo } : {}),
      });
    }
    return out;
  },
};

/** An open issue has a waiting label, but Needs you does not list it (#653/#654 came back). */
const waitingUnlisted: Detector = {
  name: "waiting-unlisted",
  repair: "auto",
  description: "An open issue carries a waiting label, but Needs you has not listed it for longer than two checks of its watcher. Nobody is asked, so the story waits for nobody.",
  slo: {
    owner: "admin",
    threshold: () => "1 open issue with a waiting label that Needs you does not list",
    window: () => "longer than 2 checks of its watcher",
    action: "Open the issue and its newest run: answer or approve it on GitHub, or remove the waiting label when nothing waits. If the run really waits, report that Needs you does not list it.",
  },
  run({ now, asleep, restart, watchers, unlisted, wokeAt }) {
    if (asleep || restart || !unlisted) return [];
    const t = now.getTime();
    const out: FindingInput[] = [];
    for (const { cfg, status } of watchers) {
      if (!cfg.enabled || status.lastError || !status.lastOk) continue;
      let grace: number;
      try {
        grace = 2 * parseInterval(cfg.every);
      } catch {
        continue;
      }
      const kept = unlisted.filter((i) => i.watcher === cfg.id && t - Math.max(num(i.since), num(wokeAt)) > grace).sort((a, b) => a.issue - b.issue);
      if (!kept.length) continue;
      const n = kept.length;
      const repo = cfg.github_repo;
      const mins = (i: { since: string }) => Math.round((t - num(i.since)) / MIN);
      out.push({
        detector: "waiting-unlisted",
        fingerprint: `waiting-unlisted|${cfg.id}`,
        severity: "minor",
        summary: `${plural(n, "open issue")} of ${repo || cfg.id} ${n === 1 ? "carries" : "carry"} a waiting label but ${n === 1 ? "is" : "are"} not listed under Needs you.`,
        evidence: {
          counts: { issues: n, minutes: Math.max(...kept.map(mins)) },
          lines: kept.slice(0, 5).map((i) => `#${i.issue}: ${i.label}, not under Needs you for ${mins(i)} minutes`),
          times: latest(kept.map((i) => num(i.since))),
          watchers: [cfg.id],
          ...(repo ? { repos: [repo] } : {}),
        },
        about: "foundry",
        ...reportable(kept.map((i) => Math.max(num(i.since), num(wokeAt)) + grace)),
        ...(repo ? { repo } : {}),
      });
    }
    return out;
  },
};

/**
 * A watcher holds issues back for no reason that is known now: it stored "held, reason unknown", or "a bug story goes first"
 * while no bug story of its repository is queued or running. A stored `bug_first` is made new at every check, so it counts only
 * when the last check is older than the grace; a `held_unknown` counts when it was first seen longer ago than the grace.
 */
const heldUnknown: Detector = {
  name: "held-unknown",
  repair: "auto",
  description: "A watcher holds a story back, but no known reason holds: no bug story is queued or running in its repository, and no lock, limit, cap or restart holds it. Nothing tells the story to go on.",
  run({ now, asleep, restart, watchers, queue, wokeAt }) {
    if (asleep || restart) return [];
    const t = now.getTime();
    const out: FindingInput[] = [];
    for (const { cfg, status } of watchers) {
      if (!cfg.enabled || status.lastError || !status.lastOk) continue;
      let grace: number;
      try {
        grace = 2 * parseInterval(cfg.every);
      } catch {
        continue;
      }
      const repo = cfg.github_repo;
      const kept: { issue: number; since: number; from: number }[] = [];
      for (const h of status.holds ?? []) {
        if (h.issue === undefined) continue;
        if (h.next.kind !== "held_unknown" && h.next.kind !== "bug_first") continue;
        if (bugStoryLive(queue, h.next.repo || repo)) continue;
        const since = h.next.kind === "held_unknown" ? num(h.seen) : num(status.lastOk);
        const from = Math.max(since, num(wokeAt));
        if (t - from > grace) kept.push({ issue: h.issue, since, from });
      }
      if (!kept.length) continue;
      kept.sort((a, b) => a.issue - b.issue);
      const n = kept.length;
      const mins = (i: { since: number }) => Math.round((t - i.since) / MIN);
      out.push({
        detector: "held-unknown",
        fingerprint: `held-unknown|${cfg.id}`,
        severity: "major",
        summary: `${plural(n, "issue")} of ${repo || cfg.id} ${n === 1 ? "is" : "are"} held back for no known reason.`,
        evidence: {
          counts: { issues: n, minutes: Math.max(...kept.map(mins)) },
          lines: kept.slice(0, 5).map((i) => `#${i.issue}: held, reason unknown for ${mins(i)} minutes`),
          times: latest(kept.map((i) => i.since)),
          watchers: [cfg.id],
          ...(repo ? { repos: [repo] } : {}),
        },
        about: "foundry",
        ...reportable(kept.map((i) => i.from + grace)),
        ...(repo ? { repo } : {}),
      });
    }
    return out;
  },
};

/** A code-area lock or a run lock is held by a run that is not running. */
const orphanLock: Detector = {
  name: "orphan-lock",
  repair: "auto",
  description: "A lock is held by a run that is not running any more. Other runs wait for it and nothing frees it by itself.",
  // While the lock read is unsure (cut, or with gaps), an area finding that is not listed is kept: the read failing is not a release.
  // Otherwise, and for a run-lock finding, the 24-hour rule applies as before (abandoned).
  clears: () => false,
  abandoned: ({ asleep, areaLocksUnsure }, fingerprint) => !(fingerprint.startsWith("orphan-lock|area|") && areaLocksUnsure && !asleep),
  run({ now, asleep, config, areaLocks, active, queue, wokeAt }) {
    if (asleep) return [];
    const t = now.getTime();
    const limit = config.orphan_lock.minutes * MIN;
    const out: FindingInput[] = [];
    // Area locks: the monitor sets `orphanSince` when it first saw the lock without an owner.
    const byRepo = new Map<string, { areas: string[]; since: number[] }>();
    for (const l of areaLocks ?? []) {
      if (!l.orphanSince) continue;
      const since = Math.max(num(l.orphanSince), num(wokeAt));
      if (!since || t - since <= limit) continue;
      const g = byRepo.get(l.repo) ?? { areas: [], since: [] };
      g.areas.push(...l.areas);
      g.since.push(since);
      byRepo.set(l.repo, g);
    }
    for (const [repo, g] of byRepo) {
      out.push({
        detector: "orphan-lock",
        fingerprint: `orphan-lock|area|${repo}`,
        severity: "major",
        summary: `A code-area lock of ${repo} is held by a run that is not running, for more than ${config.orphan_lock.minutes} minutes.`,
        evidence: { counts: { locks: g.since.length, minutes: Math.round((t - Math.min(...g.since)) / MIN) }, times: latest(g.since), lines: uniq(g.areas.map((a) => cleanLine(a).slice(0, 120))).slice(0, 5) },
        about: "foundry",
        ...reportable(g.since.map((s) => s + limit)),
      });
    }
    // Run locks: a job that still holds its lock key although its run has ended.
    const ended = new Map<string, { flow: string; since: number }[]>();
    for (const a of queue.active) {
      if (!a.lockKey && !a.repoLock) continue;
      const run = (active ?? []).find((x) => x.run.runId === a.runId);
      if (!run || run.run.status === "running") continue;
      const since = Math.max(num(run.run.finishedAt) || num(run.lastWrite), num(wokeAt));
      if (!since || t - since <= limit) continue;
      const list = ended.get(run.run.flow) ?? [];
      list.push({ flow: run.run.flow, since });
      ended.set(run.run.flow, list);
    }
    for (const [flow, list] of ended) {
      out.push({
        detector: "orphan-lock",
        fingerprint: `orphan-lock|run|${flow}`,
        severity: "major",
        summary: `${plural(list.length, "run")} of flow ${flow} still hold${list.length === 1 ? "s" : ""} a lock after ending, for more than ${config.orphan_lock.minutes} minutes.`,
        evidence: { counts: { runs: list.length }, times: latest(list.map((x) => x.since)), flows: [flow] },
        about: "foundry",
        ...reportable(list.map((x) => x.since + limit)),
      });
    }
    return out;
  },
};

/**
 * The jobs that could start now and the free slots, by the scheduler's slot rule: an active job of an own lane (architect
 * runs, schedule chores) uses no slot. A job with `waitingFor` waits for a lock on purpose, one with `limit` for a limit of
 * its owner, and one with `capped` for a helper's temporary cap on the runs at once; the others could start now.
 */
export function readyWork(queue: DetectorInput["queue"]): { ready: DetectorInput["queue"]["pending"]; free: number } {
  const used = queue.active.filter((a) => !ownLane(a.source)).length;
  return { ready: queue.pending.filter((p) => !p.waitingFor && !p.limit && !p.capped), free: queue.concurrency - used };
}

/**
 * Since when starts stand still: ready work and a free slot exist, and no job started. The latest of the last start, the oldest
 * ready job, the wake-up and the start of a waiting restart (a drain holds work on purpose: a stand-still before it is
 * `queue-stalled`'s); undefined when this cannot be judged. `monitor-blind` (blind.ts) and `restart-overdue` share it, so
 * the detector never speaks later than the blind check.
 */
export function startsStandStillSince({ queue, lastStart, wokeAt, restart }: Pick<DetectorInput, "queue" | "lastStart" | "wokeAt" | "restart">): number | undefined {
  const { ready, free } = readyWork(queue);
  if (!lastStart || free <= 0 || !ready.length) return undefined;
  return Math.max(num(lastStart), Math.min(...ready.map((p) => num(p.enqueuedAt))), num(wokeAt), num(restart?.since)) || undefined;
}

/**
 * Jobs are queued, slots are free, and nothing started. Quiet while the server waits to restart, on purpose: a drain holds
 * new work back. `restart-overdue` reports a drain that holds work too long, also when starts stay away for the monitor-blind
 * limit while a slot is free, counted from the start of the restart's wait.
 */
const queueStalled: Detector = {
  name: "queue-stalled",
  repair: "auto",
  description: "Jobs wait in the queue while a slot is free, and nothing starts. All new work stands still.",
  clears: ({ asleep, lastStart, restart }) => !asleep && !!lastStart && !restart,
  run({ now, asleep, config, queue, lastStart, wokeAt, restart }) {
    if (asleep || !lastStart || restart) return [];
    const { ready, free } = readyWork(queue);
    if (free <= 0 || !ready.length) return [];
    const queued = Math.min(...ready.map((p) => num(p.enqueuedAt)));
    const since = Math.max(num(lastStart), queued, num(wokeAt));
    const stalled = now.getTime() - since;
    if (stalled <= config.queue_stalled.minutes * MIN) return [];
    return [{
      detector: "queue-stalled",
      fingerprint: "queue-stalled",
      severity: "critical",
      summary: `${plural(ready.length, "job")} could start, but nothing started for ${Math.round(stalled / MIN)} minutes although ${plural(free, "slot")} ${free === 1 ? "is" : "are"} free.`,
      evidence: { counts: { queued: ready.length, free_slots: free, stalled_minutes: Math.round(stalled / MIN) }, times: [iso(since)] },
      about: "foundry",
      ...reportable([since + config.queue_stalled.minutes * MIN]),
    }];
  },
};

const DRAIN_WHAT: Record<NonNullable<DetectorInput["restart"]>["why"], string> = {
  new_version: "a new version",
  data_folder: "a moved data folder",
  settings: "a changed setting",
  health: "its health",
};

/** The runs that run now, as flow, step, repo and issue number (never the run id). */
function waitsFor(active: DetectorInput["active"], queue: DetectorInput["queue"]) {
  const lines: string[] = [];
  const flows = new Set<string>();
  const steps = new Set<string>();
  const repos = new Set<string>();
  let runs = 0;
  for (const { run } of active ?? []) {
    if (run.status !== "running" || ownLane(queue.active.find((a) => a.runId === run.runId)?.source)) continue;
    runs++;
    const step = currentStep(run)?.id;
    const repo = repoOf(run);
    flows.add(run.flow);
    if (step) steps.add(step);
    if (repo) repos.add(repo);
    const issue = run.vars?.issue;
    lines.push(`flow ${run.flow}${step ? ` at step ${step}` : ""}${repo ? ` in ${repo}` : ""}${issue ? ` (issue #${issue})` : ""}`);
  }
  return { lines: lines.slice(0, 5), flows: [...flows].sort(compareCodeUnits), steps: [...steps].sort(compareCodeUnits), repos: [...repos].sort(compareCodeUnits), runs };
}

/**
 * The server waits to restart and has waited too long (for a new version, or while a drain holds ready work), or ready work
 * could start in a free slot and nothing started for the monitor-blind limit.
 */
const restartOverdue: Detector = {
  name: "restart-overdue",
  repair: "auto",
  description: "A restart (new version, data folder, setting or health) waited too long, or a slot is free while jobs could start and none does. New work is held back meanwhile, and the finding names the runs it waits for.",
  run({ now, asleep, config, restart, lastStart, wokeAt, queue, active }) {
    if (!restart) return [];
    const since = Math.max(num(restart.since), num(wokeAt));
    if (!since) return [];
    const waited = now.getTime() - since;
    const { ready, free } = readyWork(queue);
    const held = ready.length;
    // A new version is reported with no work held; the other kinds only while ready work is held back.
    const overdue = waited > config.restart_overdue.hours * HOUR && (restart.why === "new_version" || held > 0);
    // After a sleep the timers are overdue, so a standstill is not judged then.
    const still = asleep ? undefined : startsStandStillSince({ queue, lastStart, wokeAt, restart });
    const stalledMs = still === undefined ? 0 : now.getTime() - still;
    const stalled = still !== undefined && stalledMs >= config.monitor_blind.minutes * MIN;
    if (!overdue && !stalled) return [];
    const stalledMinutes = Math.round(stalledMs / MIN);
    const w = waitsFor(active, queue);
    const minutes = Math.round(waited / MIN);
    const waitText = w.lines.length ? ` It waits for: ${w.lines.join("; ")}.` : "";
    return [{
      detector: "restart-overdue",
      fingerprint: "restart-overdue",
      severity: "major",
      summary: !overdue
        ? `The server waits to restart for ${DRAIN_WHAT[restart.why] ?? "a restart"}, and ${plural(held, "job")} could start in ${plural(free, "free slot")} but nothing started for ${stalledMinutes} minutes.${waitText}`
        : restart.why === "new_version" && !held
          ? `A new version is installed and the server has waited ${minutes} minutes to restart.${waitText}`
          : `The server has waited ${minutes} minutes to restart for ${DRAIN_WHAT[restart.why] ?? "a restart"}, and ${plural(held, "job")} wait.${waitText}`,
      evidence: {
        counts: { waited_minutes: minutes, held_jobs: held, runs: w.runs, ...(stalled ? { stalled_minutes: stalledMinutes, free_slots: free } : {}) },
        times: [restart.since],
        ...(w.flows.length ? { flows: w.flows } : {}),
        ...(w.steps.length ? { steps: w.steps } : {}),
        ...(w.repos.length ? { repos: w.repos } : {}),
        ...(w.lines.length ? { lines: w.lines } : {}),
      },
      about: "foundry",
      ...reportable([
        // A new version is overdue from its wait alone. Any other kind also needs held ready work, and no stored record says when that
        // work became ready (a job can have waited for a lock for hours): so it is due at this check, the first that sees it (#1989).
        ...(overdue ? [restart.why === "new_version" ? since + config.restart_overdue.hours * HOUR : now.getTime()] : []),
        ...(stalled && still !== undefined ? [still + config.monitor_blind.minutes * MIN] : []),
      ]),
    }];
  },
};

/**
 * The tests after a merge into develop failed for several different stories in a row. `test_develop` tests a merge that is
 * not pushed yet, so one story that fails again and again says nothing about develop. A story is its issue, or its run.
 * Stories that fail on different tests do not show a shared cause: enough of them must list one same test, or have failing
 * tests that cannot be named. A failure counts once the story's own first fix has been tried, or its time has run out.
 * Runs the test environment stopped and reds of a batch are not test results of the story: they are left out. Failed static
 * checks are a group of their own, never compared with test names: they count with other failed static checks or with
 * tests that could not be named. The finding counts them apart (`stories_with_failed_static_checks`).
 */
const developRed: Detector = {
  name: "develop-red",
  repair: "auto",
  description: "The tests after a merge into develop failed for several stories in a row, on the same or unnamed tests. Not counted: a failure the story's own first fix still works on, a run the test environment stopped, a batch red.",
  run({ now, config, runs }) {
    const { failures, within_hours } = config.develop_red;
    const from = now.getTime() - within_hours * HOUR;
    const byRepo = new Map<string, { at: number; ok: boolean; story: string; flow: string; keys: ReadonlySet<string> | undefined; staticChecks: boolean }[]>();
    for (const run of runs) {
      if (run.status === "cancelled") continue;
      const history = Array.isArray(run.history) ? run.history : [];
      for (const [i, r] of history.entries()) {
        if (r.id !== "test_develop" || r.parent || r.limited || r.envFailed || r.accessFailed || /^cancelled/.test(r.error ?? "")) continue;
        const at = num(r.startedAt) + (Number.isFinite(r.durationMs) ? r.durationMs : 0);
        if (!at || at < from || at > now.getTime()) continue;
        if (!r.ok && summaryPending(run, i, at, now.getTime())) continue; // judged once red_develop has named the tests
        if (!r.ok && firstOwnFix(run, i, at, now.getTime())) continue; // the story's own first fix answers it first
        if (!r.ok && batchRed(history, i)) continue; // a batch is dropped: the story's own test follows
        const list = byRepo.get(repoOf(run)) ?? [];
        const story = run.vars?.issue ? `issue:${run.vars.issue}` : `run:${run.runId}`;
        const staticChecks = !r.ok && staticChecksFailed(r.output ?? "");
        list.push({ at, ok: r.ok, story, flow: run.flow, keys: r.ok || staticChecks ? undefined : redVisitKeys(history, i), staticChecks });
        byRepo.set(repoOf(run), list);
      }
    }
    const out: FindingInput[] = [];
    for (const [repo, list] of byRepo) {
      list.sort((a, b) => b.at - a.at);
      const streak = list.findIndex((x) => x.ok);
      const red = list.slice(0, streak < 0 ? list.length : streak);
      const tests = new Map<string, StoryTests>();
      for (const x of red) {
        const story: StoryTests = tests.get(x.story) ?? { unknown: false, keys: new Set<string>() };
        if (x.staticChecks) story.staticChecks = true;
        else if (!x.keys) story.unknown = true;
        for (const key of x.keys ?? []) story.keys.add(key);
        tests.set(x.story, story);
      }
      const stories = tests.size;
      const parts = alikeParts(tests);
      if (stories < failures || parts.unknown + Math.max(parts.shared, parts.statics) < failures) continue;
      out.push({
        detector: "develop-red",
        fingerprint: `develop-red|${repo}`,
        severity: "critical",
        summary: `The tests after a merge into develop failed for ${stories === 1 ? "1 story" : `${stories} different stories in a row`}${repo ? ` in ${repo}` : ""}.`,
        evidence: { counts: { failures_in_a_row: red.length, stories, stories_with_unnamed_tests: parts.unknown, stories_with_one_same_test: parts.shared, ...(parts.statics ? { stories_with_failed_static_checks: parts.statics } : {}) }, times: latest(red.map((x) => x.at)), steps: ["test_develop"], flows: uniq(red.map((x) => x.flow)).sort(compareCodeUnits), ...(repo ? { repos: [repo] } : {}) },
        about: "project",
        ...(repo ? { repo } : {}),
      });
    }
    return out;
  },
};

/** The usual times a visit needs before the slow-step check judges it: fewer say too little about how often a step is slow. */
export const SLOW_STEP_MIN_SAMPLES = 10;
/** Room for rounding in a sum of shares: ten times 0.3 gives 2.9999999999999996. */
const ROUNDING = 1e-9;

/** A step took much longer than usual, clearly more often than its usual times show. */
const slowStep: Detector = {
  name: "slow-step",
  repair: "auto",
  description: "A step often took much longer than usual, waits and test reuses aside: per full test run, per test file (not when a file went over its time budget), per agent visit. A tool, network or machine may be slower.",
  run({ now, config, runs, history }) {
    if (!history?.size) return [];
    const { factor, times, within_hours } = config.slow_step;
    const from = now.getTime() - within_hours * HOUR;
    const groups = new Map<string, { flow: string; step: string; repo: string; visits: number; expected: number; ends: number[]; slowest: number; usual: number; whole: number }>();
    for (const run of runs) {
      for (const v of stepVisits(run, history, factor, SLOW_STEP_MIN_SAMPLES)) {
        if (v.endedAt < from || v.endedAt > now.getTime()) continue;
        const key = `${repoOf(run)}|${run.flow}|${v.id}`;
        const g = groups.get(key) ?? { flow: run.flow, step: v.id, repo: repoOf(run), visits: 0, expected: 0, ends: [], slowest: 0, usual: Infinity, whole: 0 };
        groups.set(key, g);
        g.visits += 1;
        g.expected += v.usualSlowShare;
        if (!v.slow) continue;
        if (v.speed === "whole") g.whole += 1;
        g.ends.push(v.endedAt);
        g.slowest = Math.max(g.slowest, v.perRunMs);
        g.usual = Math.min(g.usual, v.usualMs);
      }
    }
    // At least `times` more slow visits than expected, and more than twice the expected number.
    const tooOften = [...groups].filter(([, g]) => g.ends.length - g.expected >= times - ROUNDING && g.ends.length - 2 * g.expected > ROUNDING);
    return tooOften.map(([key, g]) => {
      const percent = Math.round((100 * g.expected) / g.visits);
      return {
        detector: "slow-step",
        fingerprint: `slow-step|${key}`,
        severity: "minor" as const,
        summary: `Step ${g.step} of flow ${g.flow} took more than ${factor} times its usual time, ${g.ends.length} of ${g.visits} times in ${within_hours} hours (usually ${percent}% of its visits).`,
        evidence: { counts: { slow_visits: g.ends.length, visits: g.visits, usual_slow_percent: percent, usual_minutes: Math.round(g.usual / MIN), slowest_minutes: Math.round(g.slowest / MIN), ...(g.whole ? { slow_by_whole_time: g.whole } : {}) }, times: latest(g.ends), steps: [g.step], flows: [g.flow], ...(g.repo ? { repos: [g.repo] } : {}) },
        about: "foundry" as const,
        ...(g.repo ? { repo: g.repo } : {}),
      };
    });
  },
};

/** A test file of the repository the bug stories go to takes a large share of its suite, day after day. */
const slowTestFile: Detector = {
  name: "slow-test-file",
  repair: "auto",
  description: `One test file took more than ${SHARE_PERCENT}% of the test suite's time on each of the last ${SHARE_DAYS} days. Every story runs the suite, so speeding up that file speeds up every story.`,
  run({ now, config, testTimes }) {
    const target = config.report_to;
    if (!target || !testTimes) return [];
    const repo = target.toLowerCase();
    // Every file is returned: the story limits of the reporter decide how many stories are made at once.
    return heavyTestFiles(testTimes.filter((s) => s.repo.toLowerCase() === repo), { now: now.getTime() }).map(({ file, days }) => {
      const last = days.at(-1)!;
      return {
        detector: "slow-test-file",
        fingerprint: `slow-test-file|${repo}|${file}`,
        severity: "major" as const,
        summary: `Test file ${file} took ${days.map((d) => `${d.percent}%`).join(", ")} of the test suite's time on the last ${days.length} days.`,
        evidence: { counts: { lowest_share_percent: Math.min(...days.map((d) => d.percent)), file_seconds: last.seconds, suite_seconds: last.suiteSeconds, days: days.length }, testFile: { file, days }, repos: [target] },
        about: "foundry" as const,
        repo: target,
      };
    });
  },
};

const DEAD_CHAIN_FP = /^dead-chain\|([^#|]+)#(\d+)$/;
/** The repository (lower case) and issue of a dead-chain fingerprint. */
function chainTarget(fingerprint: string): { repo: string; issue: number } | undefined {
  const m = DEAD_CHAIN_FP.exec(fingerprint);
  const repo = m?.[1];
  return repo ? { repo: repo.toLowerCase(), issue: Number.parseInt(m[2] ?? "", 10) } : undefined;
}

/** Would the detector report this issue if its run were parked? An unreadable run can only hide a chain that still exists. */
function stillWaitedFor(list: IssueListInput, issue: number): boolean {
  return deadChains({ ...list, parked: [...list.parked, issue] }).some((e) => e.issue === issue && e.reason === "parked");
}

/**
 * True when whether the blocking issue is still parked cannot be told: its run, or a run changed lately, is unreadable.
 * Not when the list already proves the chain is over (a completion label, a closed issue, no story waits for it).
 */
function parkedUnsure(list: IssueListInput, issue: number, input: DetectorInput, stored: Finding | undefined): boolean {
  if (!stillWaitedFor(list, issue)) return false;
  if (list.unknown?.includes(issue)) return true;
  // An unreadable run is missing from the run list, so it looks like no run at all.
  if (stored?.evidence.deadEnd?.reason !== "parked") return false;
  return input.unreadableRunSince?.(Date.parse(stored.lastSeen)) === true;
}

/** Open stories wait for an issue that will never be built: the chain behind it stands still. */
const deadChain: Detector = {
  name: "dead-chain",
  repair: "ask",
  ask: "Build, label or close the issue the chain waits for, or take it out of the waiting stories' dependencies.",
  description: "Open stories with the trigger label wait, directly or through other issues, for an issue that will never be built. The whole chain stands still until someone builds, labels or closes that issue.",
  clears(input, fingerprint, stored) {
    const target = chainTarget(fingerprint);
    const list = input.issueLists?.find((l) => l.repo.toLowerCase() === target?.repo && !l.cut);
    return !!target && !!list && !parkedUnsure(list, target.issue, input, stored);
  },
  // No enabled issue watcher of the repository: no list will come for it again.
  abandoned({ watchers }, fingerprint) {
    const repo = chainTarget(fingerprint)?.repo;
    return !repo || !watchers.some(({ cfg }) => cfg.enabled && cfg.source === "issues" && cfg.github_repo?.toLowerCase() === repo);
  },
  run({ issueLists }) {
    const out: FindingInput[] = [];
    for (const list of issueLists ?? []) {
      for (const { issue, reason, chains } of deadChains(list)) {
        const k = chains.length;
        const why = reason === "no-label" ? `has no ${list.labels.join(" or ")} label` : reason === "not-planned" ? "was closed as not planned" : "is parked";
        out.push({
          detector: "dead-chain",
          fingerprint: `dead-chain|${list.repo}#${issue}`,
          severity: "minor",
          summary: `${k === 1 ? "1 story waits" : `${k} stories wait`} for #${issue}, which ${why}.`,
          evidence: { counts: { stories: k }, lines: chains.slice(0, 5).map(chainLine), watchers: list.watchers, repos: [list.repo], deadEnd: { issue, reason, chains: chains.slice(0, 5) } },
          about: "foundry",
          repo: list.repo,
        });
      }
    }
    return out;
  },
};

/** This many checked runs of a repository in a row left processes behind: it is the tests, not one bad run. */
const LEFTOVER_RUNS = 3;
/** A repository whose newest checked run is older than this is not reported any more: nothing new can end its streak. */
const LEFTOVER_MAX_AGE = 30 * 24 * HOUR;

const testLeftovers: Detector = {
  name: "test-leftovers",
  repair: "ask",
  ask: "Change the tests of the repository so that they end every process they start.",
  description: "The tests of a repository left processes running after they ended, in several runs in a row. The Foundry stops them each time, but they slow every run on the machine until the tests end what they start.",
  run({ now, testRuns }) {
    const byRepo = new Map<string, NonNullable<typeof testRuns>>();
    for (const r of testRuns ?? []) {
      const list = byRepo.get(r.repo);
      if (list) list.push(r);
      else byRepo.set(r.repo, [r]);
    }
    const out: FindingInput[] = [];
    for (const [repo, list] of byRepo) {
      list.sort((a, b) => b.at - a.at);
      const clean = list.findIndex((x) => x.processes === 0);
      const streak = list.slice(0, clean < 0 ? list.length : clean);
      if (streak.length < LEFTOVER_RUNS || now.getTime() - streak[0]!.at > LEFTOVER_MAX_AGE) continue;
      const processes = streak.reduce((n, x) => n + x.processes, 0);
      const flows = uniq(streak.flatMap((x) => (x.flow ? [x.flow] : [])));
      out.push({
        detector: "test-leftovers",
        fingerprint: `test-leftovers|${repo}`,
        severity: "minor",
        summary: `The tests left processes running in ${streak.length} runs in a row in ${repo}; the Foundry stopped ${processes} of them.`,
        evidence: { counts: { runs_in_a_row: streak.length, processes }, times: latest(streak.map((x) => x.at)), steps: uniq(streak.flatMap((x) => x.steps)), ...(flows.length ? { flows } : {}), repos: [repo] },
        // The fault exists once the run that made the streak `LEFTOVER_RUNS` long ended (#1989).
        ...reportable([nthOldest(streak.map((x) => x.at), LEFTOVER_RUNS)]),
        about: "project",
        repo,
      });
    }
    return out;
  },
};

export { LONG_WAIT_KINDS };

const longWait: Detector = {
  name: "long-wait",
  repair: "auto",
  description: "A story waited for hours without starting; a story waiting for a free slot only while no job starts. The finding names what it waits for.",
  run({ now, asleep, config, watchers, queue, liveQueue, wokeAt, storyStart }) {
    if (asleep) return [];
    const t = now.getTime();
    const limit = config.wait_hours * HOUR;
    type Wait = { repo: string; issue: number; since: number; status: string; kind: NextKind; watcher?: string; from: number };
    const found = new Map<string, Wait>();
    const add = (w: Omit<Wait, "from">) => {
      const id = `${w.repo.toLowerCase()}#${w.issue}`;
      // a slot wait: while story jobs start, the queue moves — a backlog, not a stop (a refinement run or a chore does not count, nor does a restart)
      const moved = w.kind === "queued" || w.kind === "starting" ? num(storyStart) : 0;
      const from = Math.max(w.since, num(wokeAt), moved);
      if (w.since > 0 && t - from > limit && !found.has(id)) found.set(id, { ...w, from });
    };
    for (const { cfg, status } of watchers) {
      if (!cfg.enabled || status.lastError) continue;
      for (const held of status.holds ?? []) {
        // the reason as it holds now: a bug story may have finished, or started, since the check
        const h = honestHold(held, liveQueue ?? queue);
        if (h.issue === undefined || !judgedWait(h.next)) continue;
        add({ repo: h.next.repo || cfg.github_repo, issue: h.issue, since: num(h.waiting ?? h.seen), status: h.next.status, kind: h.next.kind, watcher: cfg.id });
      }
    }
    for (const p of queue.pending) {
      const repo = p.githubRepo ?? p.runRepo;
      if (ownLane(p.source) || !repo || !/^\d+$/.test(p.issue ?? "")) continue;
      const issue = Number(p.issue);
      const { kind, data } = queuedNext(p);
      if (!LONG_WAIT_KINDS.has(kind)) continue;
      // the wait before the job was queued counts too
      const before = watchers.filter((w) => w.cfg.github_repo.toLowerCase() === repo.toLowerCase())
        .flatMap((w) => w.issues ?? []).filter((i) => i.issue === issue && i.waitingJudged !== false).map((i) => num(i.waiting));
      const since = Math.min(...[num(p.enqueuedAt), ...before].filter((x) => x > 0));
      add({ repo, issue, since, status: nextStep(kind, { repo, issue, title: "" }, { watched: true, ...data }).status, kind });
    }
    const byRepo = new Map<string, Wait[]>();
    for (const w of found.values()) byRepo.set(w.repo.toLowerCase(), [...(byRepo.get(w.repo.toLowerCase()) ?? []), w]);
    return [...byRepo.values()].map((list): FindingInput => {
      list.sort((a, b) => a.issue - b.issue);
      const repo = list[0]!.repo;
      const hours = (w: Wait) => Math.floor((t - w.since) / HOUR);
      const ids = uniq(list.flatMap((w) => (w.watcher ? [w.watcher] : [])));
      return {
        detector: "long-wait",
        fingerprint: `long-wait|${repo}`,
        severity: "minor",
        summary: `${list.length === 1 ? "1 story" : `${list.length} stories`} of ${repo} waited longer than ${config.wait_hours} hours without starting.`,
        evidence: {
          counts: { stories: list.length, hours: Math.max(...list.map(hours)) },
          lines: list.slice(0, 5).map((w) => `#${w.issue}: ${cleanLine(w.status).slice(0, 120)}, for ${hours(w)} hours`),
          times: latest(list.map((w) => w.since)),
          repos: [repo],
          ...(ids.length ? { watchers: ids } : {}),
        },
        about: "foundry",
        ...reportable(list.map((w) => w.from + limit)),
        repo,
      };
    });
  },
};

export const WORK_DETECTORS: Detector[] = [stuckRun, sameStepFailing, developTurnHeld, developTurnLong, labelMismatch, waitingUnlisted, heldUnknown, longWait,deadChain, orphanLock, queueStalled, restartOverdue, developRed, slowStep, slowTestFile, testLeftovers, branchRed, redFixBlocked, redFixFailed, redFixWaiting];

export const ALL_DETECTORS: Detector[] = [...DETECTORS, ...WORK_DETECTORS, ...SLO_DETECTORS, repairFailed, ...SELF_TEST_DETECTORS, rollbackProposed];

export interface DetectorInfo { name: string; description: string; repair: RepairClass; ask?: string; slo?: { owner: MeasureOwner; threshold: string; window: string; action: string } }

/** Name and description of every finding the monitor can make, for the app. With `config`, a detector with an SLO also gives its owner, threshold, window and next action as texts. */
export function detectorInfo(config?: MonitorConfig): DetectorInfo[] {
  return [
    ...ALL_DETECTORS.map(({ name, description, repair, ask, slo }): DetectorInfo => ({ name, description, repair, ...(ask ? { ask } : {}), ...(slo && config ? { slo: { owner: slo.owner, threshold: slo.threshold(config), window: slo.window(config), action: slo.action } } : {}) })),
    { name: SKILL_SOURCE_DETECTOR, repair: "ask", ask: "Fix the problem the skill source check reported, then continue the source update.", description: "A scheduled check of a skill source of the catalogue ended with PROBLEM. Check the reported problem before continuing with the source update." },
    // Made by the blind check (blind.ts), which needs the findings of the other detectors, so it is not one of them.
    { name: "monitor-blind", repair: "auto", description: "A measure that should always move (runs started, watcher checks, log lines) stood still for its limit, and no detector that covers it reports anything. The monitor may be blind to a broken Foundry." },
    { name: "detector-failed", repair: "auto", description: "A detector of the monitor crashed, so the problems it looks for are not checked. The monitor itself needs a fix." },
  ];
}

let infoByName: Map<string, DetectorInfo> | undefined;
const infoOf = (name: string): DetectorInfo | undefined => (infoByName ??= new Map(detectorInfo().map((d) => [d.name, d]))).get(name);

/** Does the Foundry ask the owner first about this detector's findings? False for an unknown name. */
export const isAskDetector = (name: string): boolean => infoOf(name)?.repair === "ask";

/** The change a bug story would make, for a detector that asks first. */
export const askText = (name: string): string | undefined => infoOf(name)?.ask;
