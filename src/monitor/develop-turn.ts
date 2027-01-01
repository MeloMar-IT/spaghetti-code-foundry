import type { RunSummary } from "../engine/state.js";
import { cleanLine } from "../errors.js";
import { DEVELOP_LOCK_STEPS } from "../next-step.js";
import { DEFAULT_WORKSPACE } from "../workspaces/list.js";
import { lockWorkspaceOf } from "./lock-scan.js";
import { HOUR, latest, ownerRepo, reportable, rootFailure, uniq, when, type ActiveRun, type Detector, type DetectorInput, type DevelopLock, type LockGaps } from "./detectors.js";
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

const lockWorkspace = lockWorkspaceOf;

/** The most holders of other processes that one check loads from their run folders (each is a read). */
export const MAX_EXTERNAL_LOADS = 20;

/** In `DevelopTurn.unsure`: nothing can be closed anywhere (the list is cut, a whole list or an active run could not be read). `<workspace>/*` is one whole workspace. */
export const ALL_FOLDERS = "*";

export interface DevelopTurn {
  /** The `@develop` locks, each with the workspace of its lock folder. */
  locks: DevelopLock[];
  /** Unsure places, sorted: `workspace/folder`, `workspace/*` (a whole workspace) or `*` (everything). Nothing is closed for them. */
  unsure: string[];
  /** Live holders that another process drives (this server does not run them), as the run folder has them. */
  external: ActiveRun[];
  /** Locks of holders that are live but could not be read: reported without a name. */
  anonymous: DevelopLock[];
}

type External = { run: RunSummary } | "unreadable" | "missing";

/**
 * The `@develop` locks, and what they cannot show, for the detector. It always gives a result; what cannot be seen only adds to
 * `unsure`: `*` when the lock list is cut at `max`, a whole lock list could not be read, or an active run that holds no lock could
 * not be loaded (it may wait in any folder). Per folder: a lock file that could not be read, an active holder that could not be
 * loaded, or an external holder that is not found (or past MAX_EXTERNAL_LOADS) leaves only that folder unsure. The locks that were
 * read are always returned.
 * A holder that this server does not run follows `tools/area-lock`: a marker lock counts while its marker is there (named when
 * the stored run is the same and running, else anonymous); another lock counts while its stored run is `running` (an unreadable
 * run counts as running: anonymous). The run is read from trusted storage by id, never from the lock's `runDir`. Never throws.
 */
export function developTurnOf(o: {
  locks: readonly { key: string; repo: string; runId: string; areas: readonly string[]; at: string; marker?: boolean }[];
  max: number;
  gaps: LockGaps;
  loaded: readonly ActiveRun[];
  activeIds: readonly string[];
  loadRun: (runId: string, workspace: string) => RunSummary | undefined;
  lastWriteOf: (run: RunSummary) => string | undefined;
  isMarked?: (runId: string, workspace: string) => boolean;
}): DevelopTurn {
  const have = new Set(o.loaded.map((a) => a.run.runId));
  const active = new Set(o.activeIds);
  const unsure = new Set(o.gaps.folders);
  if (o.locks.length >= o.max || o.gaps.all > 0) unsure.add(ALL_FOLDERS);
  const turn = o.locks
    .filter((l) => l.areas.includes(DEVELOP_AREA))
    .map((l) => ({ repo: l.repo, runId: l.runId, at: l.at, workspace: lockWorkspace(l.key), folder: `${lockWorkspace(l.key)}/${l.repo}`, marker: l.marker === true }));
  for (const id of active) {
    if (have.has(id)) continue;
    const mine = turn.filter((l) => l.runId === id);
    if (!mine.length) unsure.add(ALL_FOLDERS); // an active run that cannot be loaded and holds no lock may wait in any folder
    for (const l of mine) unsure.add(l.folder);
  }
  // Holders another process drives: a lock of a run that is neither loaded nor active here. Each run is loaded once.
  const external: ActiveRun[] = [];
  const anonymous: DevelopLock[] = [];
  const stored = new Map<string, External>();
  const isMarked = o.isMarked ?? (() => true);
  const load = (l: { runId: string; workspace: string }): External | undefined => {
    const known = stored.get(l.runId);
    if (known) return known;
    if (stored.size >= MAX_EXTERNAL_LOADS) return undefined;
    let got: External;
    try {
      const run = o.loadRun(l.runId, l.workspace);
      got = !run ? "missing" : run.runId !== l.runId ? "missing" : { run };
    } catch {
      got = "unreadable"; // a run that cannot be read: the tool counts it as running
    }
    stored.set(l.runId, got);
    return got;
  };
  const named = new Set<string>();
  for (const l of turn) {
    if (have.has(l.runId) || active.has(l.runId)) continue;
    if (l.marker && !isMarked(l.runId, l.workspace)) continue; // the marker is gone: the tool no longer honours the lock
    const got = load(l);
    if (got === undefined) {
      unsure.add(l.folder); // past MAX_EXTERNAL_LOADS
      continue;
    }
    const lock: DevelopLock = { repo: l.repo, runId: l.runId, at: l.at, workspace: l.workspace };
    if (typeof got === "object") {
      if (got.run.status === "running") {
        if (!named.has(l.runId)) {
          named.add(l.runId);
          external.push({ run: got.run, lastWrite: o.lastWriteOf(got.run) });
        }
      } else if (l.marker) anonymous.push(lock); // the marker alone counts as live
    } else if (l.marker || got === "unreadable") anonymous.push(lock);
    else unsure.add(l.folder); // not found, and no marker to say it lives
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    locks: turn.map(({ repo, runId, at, workspace }) => ({ repo, runId, at, workspace })),
    unsure: [...unsure].sort(compare),
    external,
    anonymous,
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

/** A holder whose run the monitor cannot read (another process drives it): no name, no step. */
const ANONYMOUS_LINES = [
  "The holder could not be read: a run the monitor cannot read holds the merge turn (another process may drive it).",
  DEFAULT_WHY,
];

/** `run` is undefined for a holder that could not be read. */
interface Hold { run?: RunSummary; since: number; lastWrite?: string; waiting: RunSummary[] }
interface Held { hold: Hold; repo: string; localRepo: boolean }

/**
 * The holds that exist now, one per fingerprint (the longest), whatever their length: a live holder with a waiter in the same
 * folder and workspace. The hold is counted from the latest of the lock, the run's start and the wake-up (a sleep is not a hold).
 * The duration rule is the caller's.
 */
function currentHolds({ now, developLocks, developExternal, developAnonymous, holders, active, wokeAt }: DetectorInput): Map<string, Held> {
  const nowMs = now.getTime();
  const live = new Map<string, ActiveRun>();
  // The server's own runs last, so they win over an external copy of the same run.
  for (const a of [...(developExternal ?? []), ...(holders?.active ?? active ?? [])]) if (a.run.status === "running") live.set(a.run.runId, a);
  const woke = wokeAt ? Date.parse(wokeAt) : Number.NaN;
  const waitingIn = (folder: string, workspace: string, exceptId?: string): RunSummary[] =>
    [...live.values()]
      .filter((w) => w.run.runId !== exceptId && DEVELOP_LOCK_STEPS.includes(w.run.state?.next ?? "") && lockFolder(w.run) === folder && workspaceOf(w.run) === workspace)
      .map((w) => w.run);
  const out = new Map<string, Held>();
  const keep = (fingerprint: string, held: Held) => {
    const known = out.get(fingerprint);
    if (!known || held.hold.since < known.hold.since) out.set(fingerprint, held);
  };
  // The oldest lock of each holder; a lock of another folder or workspace than its run's, or with a bad time, does not count.
  const oldest = new Map<string, number>();
  for (const lock of developLocks ?? []) {
    const a = live.get(lock.runId);
    if (!a || lockFolder(a.run) !== lock.repo || workspaceOf(a.run) !== lock.workspace) continue;
    const at = Date.parse(lock.at);
    if (!Number.isFinite(at) || at > nowMs) continue;
    oldest.set(lock.runId, Math.min(at, oldest.get(lock.runId) ?? at));
  }
  // ASSUMED: one finding per repository shows the longest hold when several workspaces have a qualifying holder.
  for (const [runId, at] of oldest) {
    const a = live.get(runId);
    if (!a) continue;
    const startedAt = Date.parse(a.run.startedAt);
    const since = Math.max(at, Number.isFinite(startedAt) ? startedAt : at, Number.isFinite(woke) ? woke : at);
    const folder = lockFolder(a.run);
    const waiting = waitingIn(folder, workspaceOf(a.run), runId);
    if (!waiting.length) continue;
    const repo = ownerRepo(a.run);
    keep(`${FINGERPRINT}${repo ?? folder}`, { hold: { run: a.run, since, ...(a.lastWrite ? { lastWrite: a.lastWrite } : {}), waiting }, repo: repo ?? "", localRepo: !repo });
  }
  // A holder that could not be read: named by its lock folder, and by the repository of the run that waits.
  for (const lock of developAnonymous ?? []) {
    const at = Date.parse(lock.at);
    if (!Number.isFinite(at) || at > nowMs) continue;
    const waiting = waitingIn(lock.repo, lock.workspace);
    if (!waiting.length) continue;
    const repo = waiting.map((w) => ownerRepo(w)).find((r): r is string => r !== undefined);
    keep(`${FINGERPRINT}${repo ?? lock.repo}`, { hold: { since: Math.max(at, Number.isFinite(woke) ? woke : at), waiting }, repo: repo ?? "", localRepo: !repo });
  }
  return out;
}

const unsureEverywhere = (unsure: readonly string[]): boolean => unsure.some((k) => k === ALL_FOLDERS || k.endsWith("/*"));

export const developTurnLong: Detector = {
  name: "develop-turn-long",
  repair: "ask",
  ask: "Look at the run that holds the merge turn of develop: let it finish, or stop it so the runs waiting behind it can merge.",
  description: "A run has held the merge turn of develop for more than 2 hours while other runs wait for it. It names the holder and its step, or says it cannot read the holder, hours before the waiting stories fail.",
  // Closed only when the locks and the runs are known and the folder is fully read. In the grace after a wake-up the hold clock
  // restarts at the wake-up, so a finding missing from that check is not a release by itself: it is kept while the holder and a
  // waiter are still there, and closed when a complete read shows the turn released or nobody waiting.
  clears: (input, fingerprint) => {
    const { now, asleep, developLocks, developUnsure, wokeAt } = input;
    if (asleep || developLocks === undefined) return false;
    const unsure = developUnsure ?? [];
    if (unsureEverywhere(unsure)) return false;
    const folder = fingerprint.slice(FINGERPRINT.length).replace("/", "_");
    if (unsure.some((key) => key.endsWith(`/${folder}`))) return false;
    if (wokeAt && now.getTime() - Date.parse(wokeAt) <= DEVELOP_HOLD_MINUTES * MIN) return !currentHolds(input).has(fingerprint);
    return true;
  },
  run(input) {
    const { now, asleep, developLocks } = input;
    if (asleep || !developLocks) return [];
    const nowMs = now.getTime();
    const out: FindingInput[] = [];
    for (const [fingerprint, { hold, repo, localRepo }] of currentHolds(input)) {
      if (nowMs - hold.since <= DEVELOP_HOLD_MINUTES * MIN) continue;
      const minutes = Math.trunc((nowMs - hold.since) / MIN);
      const issues = uniq(hold.waiting.map(issueOf).filter((i): i is string => i !== undefined)).slice(0, 5);
      const n = hold.waiting.length;
      const waiters = `waiting: ${issues.length ? issues.map((i) => `#${i}`).join(", ") : "another run"}.`;
      const head = `A run of ${repo || "a repository"} has held the merge turn of develop for ${hm(minutes)} while ${n === 1 ? "another run waits" : `${n} other runs wait`} for it.`;
      const until = hold.since + DEVELOP_HOLD_MINUTES * MIN;
      const finding = (over: Pick<FindingInput, "summary" | "evidence">): FindingInput => ({
        detector: "develop-turn-long",
        fingerprint,
        severity: "major",
        ...over,
        ...reportable([until]),
        about: "foundry",
        ...(localRepo ? {} : { repo }),
      });
      if (!hold.run) {
        out.push(finding({
          summary: `${head} The holder is a run the monitor cannot read (another process may drive it); ${waiters}`.slice(0, 400),
          evidence: { counts: { minutes, waiting: n }, times: latest([hold.since]), lines: ANONYMOUS_LINES, ...(localRepo ? {} : { repos: [repo] }) },
        }));
        continue;
      }
      const started = Date.parse(hold.run.stepStartedAt ?? "");
      const stepMin = Number.isFinite(started) && started <= nowMs ? Math.trunc((nowMs - started) / MIN) : undefined;
      const wrote = Date.parse(hold.lastWrite ?? "");
      const quiet = Number.isFinite(wrote) ? Math.trunc((nowMs - wrote) / MIN) : undefined;
      const hang = quiet !== undefined && quiet >= QUIET_MINUTES;
      const who = issueOf(hold.run) ? `#${issueOf(hold.run)}` : "a run";
      const summary = [
        head,
        `The holder is ${who}${stepMin !== undefined ? `, ${stepMin} min at its step` : ""}; ${waiters}`,
        hang ? `Its logs have had no new line for ${quiet} minutes, so it may hang.` : "",
      ].filter(Boolean).join(" ").slice(0, 400);
      const step = cleanLine(String(hold.run.state?.next ?? "")).slice(0, 60);
      out.push(finding({
        summary,
        evidence: {
          counts: { minutes, waiting: n, ...(stepMin !== undefined ? { step_minutes: stepMin } : {}), ...(quiet !== undefined ? { quiet_minutes: quiet } : {}) },
          times: latest([hold.since]),
          ...(step ? { steps: [step] } : {}),
          flows: [cleanLine(String(hold.run.flow ?? "")).slice(0, 60)],
          lines: holdLines(hold.run),
          ...(localRepo ? {} : { repos: [repo] }),
        },
      }));
    }
    return out;
  },
};
