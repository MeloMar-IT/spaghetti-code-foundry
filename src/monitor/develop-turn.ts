import type { RunSummary } from "../engine/state.js";
import { cleanLine } from "../errors.js";
import { DEVELOP_LOCK_STEPS } from "../next-step.js";
import { DEFAULT_WORKSPACE } from "../workspaces/list.js";
import { HOUR, latest, ownerRepo, reportable, rootFailure, uniq, when, type ActiveRun, type Detector, type DevelopLock, type LockGaps } from "./detectors.js";
import type { FindingInput } from "./findings.js";

// A story that failed only because another run held the merge turn of develop past the wait of `wait_develop`.
// Plain data in, findings out. No evidence holds a run id.

const TIMEOUT_LINE = /^TIMEOUT: waiting for run ([\w.-]+) \(([^()]*)\)$/;

/**
 * The run id of the holder when the failed step is the shell step `wait_develop` and its output has the
 * `tools/area-lock` line `TIMEOUT: waiting for run <id> (…@develop…)`; otherwise undefined.
 */
export function developTurnTimeout(record: { step?: string; type?: string; output?: string }): string | undefined {
  if (record.type !== "shell" || record.step !== "wait_develop" || !record.output) return undefined;
  for (const raw of record.output.split("\n")) {
    const m = TIMEOUT_LINE.exec(raw.trim());
    if (m && (m[2] ?? "").split(",").some((a) => a.trim() === "@develop")) return m[1];
  }
  return undefined;
}

/** What the monitor knows of the run that held the turn when the wait ended, as a line without a run id. */
function holderLine(holder: RunSummary | undefined, live: boolean): string {
  if (!holder) return "The run that held the merge turn when the wait ended is not known to the monitor.";
  const issue = /^\d{1,9}$/.test(holder.vars?.issue ?? "") ? `#${holder.vars?.issue}` : "an issue";
  const flow = cleanLine(String(holder.flow ?? "")).slice(0, 60);
  const step = cleanLine(String(holder.state?.next ?? "")).slice(0, 60);
  const where = `flow ${flow || "unknown"}${step ? `, at step ${step}` : ""}`;
  const text = live ? `still running (it may have released the turn since)` : `its run ended (${cleanLine(String(holder.status)).slice(0, 30)})`;
  return `${issue} held the merge turn when the wait ended: ${where}, ${text}.`.slice(0, 200);
}

export const developTurnHeld: Detector = {
  name: "develop-turn-held",
  repair: "ask",
  ask: "Look at the run that held the merge turn of develop: find why it does not finish, and let it finish or stop it so the stories behind it can merge.",
  description: "A story failed because it waited hours for the merge turn of develop while another run held it. The story is not at fault; the holder may be stuck.",
  run({ now, config, runs, active, holders }) {
    const { within_hours } = config.same_step_failing;
    const from = now.getTime() - within_hours * HOUR;
    // The holder may be a monitor repair run, which the failure lists leave out: look in the unfiltered lists.
    const live = new Map<string, RunSummary>();
    for (const a of holders?.active ?? active ?? []) live.set(a.run.runId, a.run);
    const ended = new Map<string, RunSummary>();
    for (const r of holders?.runs ?? runs) ended.set(r.runId, r);
    const groups = new Map<string, { repo: string; issues: Set<string>; runs: number; times: number[]; steps: string[]; flows: string[]; lines: { at: number; text: string }[] }>();
    for (const run of runs) {
      if (run.status !== "failed" || when(run) < from || when(run) > now.getTime() || !run.vars?.issue) continue;
      const { step, type, output } = rootFailure(run);
      const holderId = developTurnTimeout({ step, type, output });
      if (!holderId) continue;
      const liveHolder = live.get(holderId);
      const holder = liveHolder ?? ended.get(holderId);
      const repo = ownerRepo(run) ?? "";
      const g = groups.get(repo) ?? { repo, issues: new Set(), runs: 0, times: [], steps: [], flows: [], lines: [] };
      g.issues.add(run.vars.issue);
      g.runs++;
      g.times.push(when(run));
      g.steps.push(step);
      g.flows.push(run.flow);
      g.lines.push({ at: when(run), text: holderLine(holder, !!liveHolder && holder?.status === "running") });
      groups.set(repo, g);
    }
    return [...groups.values()].map((g): FindingInput => ({
      detector: "develop-turn-held",
      fingerprint: `develop-turn-held|${g.repo}`,
      severity: "major",
      summary: `${g.issues.size === 1 ? "1 story" : `${g.issues.size} stories`} of ${g.repo || "a repository"} failed waiting for the merge turn of develop, which another run held.`,
      evidence: {
        counts: { issues: g.issues.size, runs: g.runs, within_hours },
        times: latest(g.times),
        steps: uniq(g.steps),
        flows: uniq(g.flows),
        lines: uniq(g.lines.sort((a, b) => b.at - a.at).map((l) => l.text)).slice(0, 5),
        ...(g.repo ? { repos: [g.repo] } : {}),
      },
      about: "foundry",
      ...(g.repo ? { repo: g.repo } : {}),
    }));
  },
};

// ---- develop-turn-long: a run holds the merge turn for hours while another run waits (#2175) ----
// No new file is read: the locks come from the check's one read of the lock folders, the runs from the scheduler.

/** A hold longer than this, with a run waiting behind it, is reported. The waiters fail at `wait_develop` after about 7 h 47 min. */
export const DEVELOP_HOLD_MINUTES = 120;
const QUIET_MINUTES = 30;
const MIN = 60_000;
const DEVELOP_AREA = "@develop";
const FINGERPRINT = "develop-turn-long|";

/** The lock folder of a run: the same rule as `tools/area-lock` (its repository name with odd characters as `_`). */
export function lockFolder(run: RunSummary): string {
  return (run.vars?.github_repo || "local").replace(/[^\w.-]+/g, "_");
}

const workspaceOf = (run: RunSummary): string => run.workspace || DEFAULT_WORKSPACE;

/** The workspace a lock key belongs to (`workspaces/<id>/<repo>/<file>`); the default one otherwise. */
function lockWorkspace(key: string): string {
  const parts = key.split("/");
  return parts[0] === "workspaces" && parts.length >= 4 && parts[1] ? parts[1] : DEFAULT_WORKSPACE;
}

/** The most holders of other processes that one check loads from their run folders (each is a read). */
export const MAX_EXTERNAL_LOADS = 20;

export interface DevelopTurn {
  /** The `@develop` locks, each with the workspace of its lock folder. */
  locks: DevelopLock[];
  /** Lock folders (`workspace/folder`) whose holder or waiters are not all known: nothing is closed for them. Sorted. */
  unsure: string[];
  /** Live holders that another process drives (this server does not run them), as the run folder has them. */
  external: ActiveRun[];
}

/**
 * The `@develop` locks, and what they cannot show, for the detector. Undefined when nothing can be judged: the lock list is cut at
 * `max`, a whole lock list could not be read, or an active run that holds no lock could not be loaded (it may wait in any folder).
 * Per folder instead: a lock file that could not be read, an active holder that could not be loaded, or an external holder that
 * could not be loaded (or was not read, past MAX_EXTERNAL_LOADS) leaves only that folder unsure. Never throws.
 */
export function developTurnOf(o: {
  locks: readonly { key: string; repo: string; runId: string; areas: readonly string[]; at: string }[];
  max: number;
  gaps: LockGaps;
  loaded: readonly ActiveRun[];
  activeIds: readonly string[];
  loadRun: (runId: string) => RunSummary | undefined;
  lastWriteOf: (run: RunSummary) => string | undefined;
}): DevelopTurn | undefined {
  if (o.locks.length >= o.max || o.gaps.all > 0) return undefined;
  const have = new Set(o.loaded.map((a) => a.run.runId));
  const active = new Set(o.activeIds);
  const unsure = new Set(o.gaps.folders);
  const turn = o.locks
    .filter((l) => l.areas.includes(DEVELOP_AREA))
    .map((l) => ({ repo: l.repo, runId: l.runId, at: l.at, workspace: lockWorkspace(l.key), folder: `${lockWorkspace(l.key)}/${l.repo}` }));
  for (const id of active) {
    if (have.has(id)) continue;
    const mine = turn.filter((l) => l.runId === id);
    if (!mine.length) return undefined; // an active run that cannot be loaded and holds no lock may wait in any folder
    for (const l of mine) unsure.add(l.folder);
  }
  // Holders another process drives: a lock of a run that is neither loaded nor active here. Each run is loaded once.
  const external: ActiveRun[] = [];
  const loadedExternal = new Map<string, ActiveRun | null | undefined>(); // undefined: could not be loaded; null: not running
  for (const l of turn) {
    if (have.has(l.runId) || active.has(l.runId)) continue;
    if (!loadedExternal.has(l.runId)) {
      if (loadedExternal.size >= MAX_EXTERNAL_LOADS) {
        unsure.add(l.folder);
        continue;
      }
      let run: RunSummary | undefined;
      try {
        run = o.loadRun(l.runId);
      } catch {
        run = undefined; // a run that cannot be read is unknown
      }
      if (!run || run.runId !== l.runId) loadedExternal.set(l.runId, undefined);
      else if (run.status !== "running") loadedExternal.set(l.runId, null);
      else {
        const a: ActiveRun = { run, lastWrite: o.lastWriteOf(run) };
        loadedExternal.set(l.runId, a);
        external.push(a);
      }
    }
    if (loadedExternal.get(l.runId) === undefined) unsure.add(l.folder);
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    locks: turn.map(({ repo, runId, at, workspace }) => ({ repo, runId, at, workspace })),
    unsure: [...unsure].sort(compare),
    external,
  };
}

const STEP_WHY: Record<string, string> = {
  merge_develop: "It merges into develop.",
  merge_back: "It merges into develop.",
  resolve_conflicts: "An agent still resolves the merge conflicts.",
  finish_merge: "An agent still resolves the merge conflicts.",
  check_merge: "An agent still resolves the merge conflicts.",
  resolve_back: "An agent still resolves the merge conflicts.",
  finish_back: "An agent still resolves the merge conflicts.",
  check_merge_back: "An agent still resolves the merge conflicts.",
  test_develop: "Its tests on the merged develop still run (a batch of stories is tested in halves, and a test may wait for GitHub).",
  test_back: "Its tests on the merged develop still run (a batch of stories is tested in halves, and a test may wait for GitHub).",
  merged_scan_gate: "The security gate still scans the merge.",
  batch_scan_gate: "The security gate still scans the merge.",
  merged_back_scan_gate: "The security gate still scans the merge.",
  risky_gate_develop: "It still checks whether the merge needs a person.",
  sign_rebuild: "It makes a signed batch again.",
  push_develop: "It pushes develop.",
  push_back: "It pushes develop.",
};
const DEFAULT_WHY = "Its step gives the turn up only when it ends.";

const issueOf = (run: RunSummary): string | undefined => (/^\d{1,9}$/.test(run.vars?.issue ?? "") ? run.vars?.issue : undefined);

const hm = (minutes: number): string => `${Math.trunc(minutes / 60)} h ${minutes % 60} min`;

/**
 * The lines of the finding. They stay the same while the hold goes on (no durations, no waiter list), because the lines are part of
 * the episode a stored investigation belongs to. The changing facts are in the summary and the counts.
 */
function holdLines(run: RunSummary): string[] {
  const issue = issueOf(run);
  const flow = cleanLine(String(run.flow ?? "")).slice(0, 60);
  const step = cleanLine(String(run.state?.next ?? "")).slice(0, 60);
  const who = issue ? `#${issue}` : "A run";
  const first = `${who} holds the merge turn: flow ${flow || "unknown"}${step ? `, at step ${step}` : ""}.`;
  return [first, STEP_WHY[run.state?.next ?? ""] ?? DEFAULT_WHY].map((l) => l.slice(0, 200));
}

interface Hold { run: RunSummary; since: number; lastWrite?: string; waiting: RunSummary[] }

export const developTurnLong: Detector = {
  name: "develop-turn-long",
  repair: "ask",
  ask: "Look at the run that holds the merge turn of develop: let it finish, or stop it so the runs waiting behind it can merge.",
  description: "A run has held the merge turn of develop for more than 2 hours while other runs wait for it. It names the holder and what its step is doing, hours before the waiting stories fail.",
  // Closed only when the locks and the runs are known, the folder is fully read, and the check is not in the grace after a wake-up:
  // right after a sleep the hold clock restarts at the wake-up, so a finding missing from that check is not a release.
  clears: ({ now, asleep, developLocks, developUnsure, wokeAt }, fingerprint) => {
    if (asleep || developLocks === undefined) return false;
    if (wokeAt && now.getTime() - Date.parse(wokeAt) <= DEVELOP_HOLD_MINUTES * MIN) return false;
    const folder = fingerprint.slice(FINGERPRINT.length).replace("/", "_");
    return !(developUnsure ?? []).some((key) => key.endsWith(`/${folder}`));
  },
  run({ now, asleep, developLocks, developExternal, holders, active, wokeAt }) {
    if (asleep || !developLocks) return [];
    const nowMs = now.getTime();
    const live = new Map<string, ActiveRun>();
    // The server's own runs last, so they win over an external copy of the same run.
    for (const a of [...(developExternal ?? []), ...(holders?.active ?? active ?? [])]) if (a.run.status === "running") live.set(a.run.runId, a);
    // The oldest lock of each holder; a lock of another folder or workspace than its run's, or with a bad time, does not count.
    const oldest = new Map<string, number>();
    for (const lock of developLocks) {
      const a = live.get(lock.runId);
      if (!a || lockFolder(a.run) !== lock.repo || workspaceOf(a.run) !== lock.workspace) continue;
      const at = Date.parse(lock.at);
      if (!Number.isFinite(at) || at > nowMs) continue;
      oldest.set(lock.runId, Math.min(at, oldest.get(lock.runId) ?? at));
    }
    // ASSUMED: a hold is counted from the latest of the lock, the run's start and the wake-up (a sleep is not a hold), and one
    // finding per repository shows the longest hold when several workspaces have a qualifying holder.
    const byFingerprint = new Map<string, { hold: Hold; repo: string; localRepo: boolean }>();
    for (const [runId, at] of oldest) {
      const a = live.get(runId);
      if (!a) continue;
      const startedAt = Date.parse(a.run.startedAt);
      const woke = wokeAt ? Date.parse(wokeAt) : Number.NaN;
      const since = Math.max(at, Number.isFinite(startedAt) ? startedAt : at, Number.isFinite(woke) ? woke : at);
      if (nowMs - since <= DEVELOP_HOLD_MINUTES * MIN) continue;
      const folder = lockFolder(a.run);
      const waiting = [...live.values()]
        .filter((w) => w.run.runId !== runId && DEVELOP_LOCK_STEPS.includes(w.run.state?.next ?? "") && lockFolder(w.run) === folder && workspaceOf(w.run) === workspaceOf(a.run))
        .map((w) => w.run);
      if (!waiting.length) continue;
      const repo = ownerRepo(a.run);
      const fingerprint = `${FINGERPRINT}${repo ?? folder}`;
      const hold: Hold = { run: a.run, since, ...(a.lastWrite ? { lastWrite: a.lastWrite } : {}), waiting };
      const known = byFingerprint.get(fingerprint);
      if (!known || since < known.hold.since) byFingerprint.set(fingerprint, { hold, repo: repo ?? "", localRepo: !repo });
    }
    const out: FindingInput[] = [];
    for (const [fingerprint, { hold, repo, localRepo }] of byFingerprint) {
      const minutes = Math.trunc((nowMs - hold.since) / MIN);
      const issues = uniq(hold.waiting.map(issueOf).filter((i): i is string => i !== undefined)).slice(0, 5);
      const n = hold.waiting.length;
      const started = Date.parse(hold.run.stepStartedAt ?? "");
      const stepMin = Number.isFinite(started) && started <= nowMs ? Math.trunc((nowMs - started) / MIN) : undefined;
      const wrote = Date.parse(hold.lastWrite ?? "");
      const quiet = Number.isFinite(wrote) ? Math.trunc((nowMs - wrote) / MIN) : undefined;
      const hang = quiet !== undefined && quiet >= QUIET_MINUTES;
      const who = issueOf(hold.run) ? `#${issueOf(hold.run)}` : "a run";
      const summary = [
        `A run of ${repo || "a repository"} has held the merge turn of develop for ${hm(minutes)} while ${n === 1 ? "another run waits" : `${n} other runs wait`} for it.`,
        `The holder is ${who}${stepMin !== undefined ? `, ${stepMin} min at its step` : ""}; waiting: ${issues.length ? issues.map((i) => `#${i}`).join(", ") : "another run"}.`,
        hang ? `Its logs have had no new line for ${quiet} minutes, so it may hang.` : "",
      ].filter(Boolean).join(" ").slice(0, 400);
      const step = cleanLine(String(hold.run.state?.next ?? "")).slice(0, 60);
      out.push({
        detector: "develop-turn-long",
        fingerprint,
        severity: "major",
        summary,
        evidence: {
          counts: { minutes, waiting: n, ...(stepMin !== undefined ? { step_minutes: stepMin } : {}), ...(quiet !== undefined ? { quiet_minutes: quiet } : {}) },
          times: latest([hold.since]),
          ...(step ? { steps: [step] } : {}),
          flows: [cleanLine(String(hold.run.flow ?? "")).slice(0, 60)],
          lines: holdLines(hold.run),
          ...(localRepo ? {} : { repos: [repo] }),
        },
        ...reportable([hold.since + DEVELOP_HOLD_MINUTES * MIN]),
        about: "foundry",
        ...(localRepo ? {} : { repo }),
      });
    }
    return out;
  },
};
