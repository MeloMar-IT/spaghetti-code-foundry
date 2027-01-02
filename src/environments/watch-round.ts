import { appendAuditLocked } from "../auth/audit.js";
import type { DeployTokenRead } from "../auth/deploy-token.js";
import { withAuthLock } from "../auth/store.js";
import type { ProbeOnce } from "../product-faults/probe.js";
import { GitHubFailed, runState, type DeployGitHubFactory } from "./deploy-github.js";
import { DISPATCH_FAILED, DISPATCH_UNKNOWN, NO_TOKEN, TOKEN_UNREADABLE } from "./deploy-text.js";
import { checkAddress, passedStatus, runPathChecks, smokeUrls, SMOKE_NO_RUN, WORKFLOW_HELD, type PathResult } from "./smoke.js";
import { smokeAuditWrittenLocked } from "./smoke-store.js";
import { entryOf, readWatches, updateEntry, updateEntryLocked, type Current, type Entry, type Watch } from "./watch-store.js";
import type { WatchSettings } from "./watch.js";

/**
 * One round of a watch (#1793): the address and the smoke paths, then (when the environment has a smoke workflow) a fresh dispatch of
 * that workflow and, on later ticks, its run. A round never reuses an earlier verdict. The state of the dispatch is saved first
 * (`starting`), so a round that a crash cut off is settled as unknown and never dispatched again. Every reason is a fixed sentence.
 */

export const ROUND_PATH_MS = 10_000;
export const FOLLOW_ROUND_MS = 1_800_000;
export const WATCH_RUN_TOO_LONG = "the smoke run of a watch round is no longer followed after 30 minutes; check the Actions page of the repository";

export interface PathsVerdict {
  state: "passed" | "failed" | "unknown";
  failing?: string;
}

const cutAtQuery = (s: string): string => {
  const i = s.search(/[?#]/);
  return (i < 0 ? s : s.slice(0, i)).slice(0, 500);
};

/**
 * The verdict of one round's path requests, by the first rule that applies: a status outside 200–399 fails; so does a completed
 * connection error or a request that ran into its own time limit; else a cut (the tick's limit) or a missing result is unknown.
 * A request that the shared limit cancelled is not in `results`.
 */
export function pathVerdict(results: readonly PathResult[], expected: number, cut: boolean): PathsVerdict {
  const badStatus = results.find((r) => r.status !== undefined && !passedStatus(r.status));
  if (badStatus) return { state: "failed", failing: cutAtQuery(badStatus.path) };
  const broken = results.find((r) => r.error !== undefined || r.status === undefined);
  if (broken) return { state: "failed", failing: cutAtQuery(broken.path) };
  if (cut || results.length < expected) return { state: "unknown" };
  return { state: "passed" };
}

export interface RoundWorkflow {
  file: string;
  state: "starting" | "queued" | "running" | "succeeded" | "failed" | "unknown";
  reason?: string;
}

/** The verdict of a round, by the first rule that applies: a failed path, a failed workflow, an open workflow, an unknown workflow, unknown paths, else passed. */
export function roundVerdict(paths: PathsVerdict | undefined, wf?: RoundWorkflow): { state: "passed" | "failed" | "unknown" | "open"; failing?: string } {
  if (paths?.state === "failed") return { state: "failed", ...(paths.failing ? { failing: paths.failing } : {}) };
  if (wf?.state === "failed") return { state: "failed", failing: wf.file };
  if (wf && (wf.state === "starting" || wf.state === "queued" || wf.state === "running")) return { state: "open" };
  if (wf?.state === "unknown") return { state: "unknown" };
  if (!paths || paths.state === "unknown") return { state: "unknown" };
  return { state: "passed" };
}

export interface Settled {
  state: "passed" | "failed" | "unknown";
  failing?: string;
  workflow?: { file: string; state: RoundWorkflow["state"]; runId?: number };
}

export interface RoundJob {
  githubRepo: string;
  env: string;
  deployId: string;
  roundId: string;
  leaseId: string;
  kind: "probe" | "follow";
}

export interface RoundDeps {
  github: DeployGitHubFactory;
  token: () => Promise<DeployTokenRead>;
  probe?: ProbeOnce;
  settings: (githubRepo: string, env: string) => WatchSettings;
  /** Stopping or paused: nothing new is sent. Looked at again after every wait. */
  halted: () => boolean;
  log: (m: string) => void;
  now: () => number;
  /** Settles the open round of the entry (the proposal rules live in watch.ts). */
  settle: (e: Entry, s: Settled, atIso: string) => Entry;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The audit line of a round's dispatch: fixed words and names; never text from GitHub or gh. */
export function watchAuditDetail(w: Watch, c: Current, result: "ok" | "failed"): string {
  const parts = [
    `smoke workflow ${c.workflow?.file ?? "unknown"} started by the Foundry`,
    `watch round after deploy ${w.deployId}`,
    `environment ${w.environment} (${w.githubEnvironment})`,
    `commit ${w.commit}`,
    `result ${result}`,
  ];
  if (c.workflow?.reason) parts.push(c.workflow.reason);
  parts.push(`op ${c.id}`);
  return parts.join(", ").slice(0, 2000);
}

/** Inside withAuthLock: the `smoke-start` line of a round, unless it is in the log already. Idempotent by the operation id (the round id). */
export function writeRoundAuditLocked(githubRepo: string, w: Watch, c: Current, result: "ok" | "failed"): void {
  if (smokeAuditWrittenLocked(c.id)) return;
  appendAuditLocked(w.by, { action: "smoke-start", result, target: githubRepo.slice(0, 255), detail: watchAuditDetail(w, c, result) });
}

/** Inside withAuthLock: writes the audit line that an open round still owes, and clears the mark. */
export function flushOwedAuditLocked(githubRepo: string, env: string): void {
  updateEntryLocked(githubRepo, env, (e) => {
    const c = e?.watch?.current;
    if (!e?.watch || !c?.auditOwed) return "skip";
    writeRoundAuditLocked(githubRepo, e.watch, c, c.auditOwed.result);
    const { auditOwed: _done, ...rest } = c;
    return { ...e, watch: { ...e.watch, current: rest } };
  });
}

/**
 * A stop signal and a time limit as one signal, by hand (AbortSignal.any is newer than the oldest Node.js this program supports).
 * `fired` is true once either has happened; `dispose` clears the timer and the listener.
 */
export function shared(stop: AbortSignal | undefined, ms: number): { signal: AbortSignal; fired: () => boolean; dispose: () => void } {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  const cancel = (): void => ctl.abort();
  if (stop?.aborted) ctl.abort();
  stop?.addEventListener("abort", cancel, { once: true });
  return {
    signal: ctl.signal,
    fired: () => ctl.signal.aborted,
    dispose: () => {
      clearTimeout(timer);
      stop?.removeEventListener("abort", cancel);
    },
  };
}

function current(job: RoundJob): { w: Watch; c: Current } | undefined {
  const e = entryOf(readWatches(), job.githubRepo, job.env);
  if (!e || e === "unreadable" || !e.watch) return undefined;
  const c = e.watch.current;
  return e.watch.deployId === job.deployId && c?.id === job.roundId && c.lease?.id === job.leaseId ? { w: e.watch, c } : undefined;
}

/** Changes the open round while this job still owns it (same deploy, round and lease). False when it does not. */
function mutate(job: RoundJob, fn: (w: Watch, c: Current, e: Entry) => Entry): boolean {
  return updateEntry(job.githubRepo, job.env, (e) => {
    const c = e?.watch?.current;
    if (!e?.watch || !c || e.watch.deployId !== job.deployId || c.id !== job.roundId || c.lease?.id !== job.leaseId) return "skip";
    return fn(e.watch, c, e);
  });
}

function withCurrent(e: Entry, w: Watch, c: Current): Entry {
  return { ...e, watch: { ...w, current: c } };
}

/** Gives the round back: the next tick may follow or settle it. */
export function release(job: RoundJob, deps: RoundDeps): void {
  mutate(job, (w, c, e) => {
    const { lease: _lease, ...rest } = c;
    return withCurrent(e, w, { ...rest, servicedAt: iso(deps.now()) });
  });
}

/** Gives back a job that did not start because the tick's limit ended: its service time stays, so it is still first in line next tick. */
export function giveBack(job: RoundJob): void {
  mutate(job, (w, c, e) => {
    const { lease: _lease, ...rest } = c;
    return withCurrent(e, w, rest);
  });
}

/**
 * The answer of a call, or a rejection as soon as the stop signal fires: the tick does not wait for a GitHub or token call that
 * never answers. The call itself keeps its own timeout; its answer is then not used.
 */
async function until<T>(p: Promise<T>, stop?: AbortSignal): Promise<T> {
  if (!stop) return p;
  let onAbort = (): void => undefined;
  const cut = new Promise<never>((_, reject) => {
    onAbort = (): void => reject(new Error("the tick's limit ended the call"));
    if (stop.aborted) onAbort();
    else stop.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([p, cut]);
  } finally {
    stop.removeEventListener("abort", onAbort);
  }
}

function settleRound(job: RoundJob, deps: RoundDeps, s: Settled): void {
  mutate(job, (_w, _c, e) => deps.settle(e, s, iso(deps.now())));
}

async function tokenOf(deps: RoundDeps, stop?: AbortSignal): Promise<{ value: string } | { reason: string }> {
  try {
    const read = await until(deps.token(), stop);
    if (read.state === "stored") return { value: read.value };
    if (read.state === "unreadable") return { reason: TOKEN_UNREADABLE };
  } catch {
    return { reason: TOKEN_UNREADABLE };
  }
  return { reason: NO_TOKEN };
}

/** Runs one job of a round. Never throws: a round that cannot go on keeps its lease, which expires, and is settled as unknown then. */
export async function runRoundJob(job: RoundJob, deps: RoundDeps, stop?: AbortSignal): Promise<void> {
  try {
    if (stop?.aborted) return;
    if (job.kind === "probe") await probe(job, deps, stop);
    else await follow(job, deps, stop);
  } catch {
    deps.log(`watch: a round of ${job.env} could not be finished; it is looked at again when its lease ends`);
  }
}

async function probe(job: RoundJob, deps: RoundDeps, stop?: AbortSignal): Promise<void> {
  const own = current(job);
  if (!own) return;
  const { w } = own;
  const settings = deps.settings(job.githubRepo, job.env);
  if (settings.state !== "set") return settleRound(job, deps, { state: "unknown" });
  const checked = checkAddress(w.address);
  if (!checked.ok) return settleRound(job, deps, { state: "unknown" });
  const { urls } = smokeUrls(checked.url, settings.paths);
  // `stop` is the tick's limit (and the monitor's stop): the requests after it are not sent, and the one cut off is no result
  const answers = await runPathChecks(urls, { timeoutMs: ROUND_PATH_MS, ...(deps.probe ? { probe: deps.probe } : {}), signal: stop });
  const cut = stop?.aborted === true;
  const results = cut && answers.at(-1)?.error !== undefined ? answers.slice(0, -1) : answers;
  const paths = pathVerdict(results, urls.length, cut || results.length < urls.length);
  const file = settings.workflow;
  if (!file) return settleRound(job, deps, paths.state === "failed" ? { state: "failed", ...(paths.failing ? { failing: paths.failing } : {}) } : { state: paths.state });
  const startedAt = iso(deps.now());
  const noSend = (reason: string): void => settleRound(job, deps, verdictOf(paths, { file, state: "unknown", reason }));
  if (deps.halted()) return noSend(WORKFLOW_HELD);
  const token = await tokenOf(deps, stop);
  // the limit ended the token lookup: the path verdict already seen is settled, nothing is sent (#1793 review)
  if (stop?.aborted) return noSend(WORKFLOW_HELD);
  if (!("value" in token)) return noSend(token.reason);
  if (deps.halted()) return noSend(WORKFLOW_HELD);
  // saved before it is sent: a round that is cut off from here on is never dispatched again
  const saved = mutate(job, (cw, c, e) => withCurrent(e, cw, { ...c, servicedAt: startedAt, paths, workflow: { file, state: "starting", startedAt } }));
  if (!saved) return;
  if (stop?.aborted) return noSend(WORKFLOW_HELD);
  if (deps.halted()) return noSend(WORKFLOW_HELD);
  let next: NonNullable<Current["workflow"]>;
  let result: "ok" | "failed" = "ok";
  try {
    const answer = await until(deps.github(token.value).dispatch(job.githubRepo, file, { ref: w.ref, inputs: { ref: w.commit, environment: w.githubEnvironment }, return_run_details: true }), stop);
    next = answer.runId ? { file, state: "queued", startedAt, runId: answer.runId } : { file, state: "unknown", startedAt, reason: SMOKE_NO_RUN };
  } catch (e) {
    result = "failed";
    next = { file, state: "unknown", startedAt, reason: e instanceof GitHubFailed && e.kind === "failed" ? DISPATCH_FAILED : DISPATCH_UNKNOWN };
  }
  // one lock: the result with its owed audit line, the line, then (when the round is over) the settlement
  withAuthLock(() => {
    const ok = updateEntryLocked(job.githubRepo, job.env, (e) => {
      const c = e?.watch?.current;
      if (!e?.watch || !c || e.watch.deployId !== job.deployId || c.id !== job.roundId || c.lease?.id !== job.leaseId) return "skip";
      return withCurrent(e, e.watch, { ...c, servicedAt: iso(deps.now()), paths, workflow: next, auditOwed: { result } });
    });
    if (!ok) return;
    flushOwedAuditLocked(job.githubRepo, job.env);
    const v = roundVerdict(paths, next);
    updateEntryLocked(job.githubRepo, job.env, (e) => {
      const c = e?.watch?.current;
      if (!e?.watch || !c || c.id !== job.roundId || c.lease?.id !== job.leaseId) return "skip";
      if (v.state === "open") {
        const { lease: _lease, ...rest } = c;
        return withCurrent(e, e.watch, rest);
      }
      return deps.settle(e, verdictOf(paths, next), iso(deps.now()));
    });
  });
}

function verdictOf(paths: PathsVerdict, wf: NonNullable<Current["workflow"]> | RoundWorkflow): Settled {
  const v = roundVerdict(paths, wf);
  const state = v.state === "open" ? "unknown" : v.state;
  return { state, ...(v.failing ? { failing: v.failing } : {}), workflow: { file: wf.file, state: wf.state, ...("runId" in wf && wf.runId ? { runId: wf.runId } : {}) } };
}

async function follow(job: RoundJob, deps: RoundDeps, stop?: AbortSignal): Promise<void> {
  const own = current(job);
  const wf = own?.c.workflow;
  if (!own || !wf) return;
  const paths: PathsVerdict = own.c.paths ?? { state: "unknown" };
  const give = (state: "unknown", reason: string): void => settleRound(job, deps, verdictOf(paths, { ...wf, state, reason }));
  if (deps.now() - Date.parse(wf.startedAt) >= FOLLOW_ROUND_MS) return give("unknown", WATCH_RUN_TOO_LONG);
  if (wf.runId === undefined) return give("unknown", SMOKE_NO_RUN);
  const token = await tokenOf(deps, stop);
  if (stop?.aborted || deps.halted()) return;
  if (!("value" in token)) return release(job, deps);
  let json: unknown;
  try {
    json = await until(deps.github(token.value).run(job.githubRepo, wf.runId), stop);
  } catch {
    return release(job, deps);
  }
  if (stop?.aborted || deps.halted()) return;
  const s = runState(json, { repo: job.githubRepo, runId: wf.runId });
  if (!s) return release(job, deps);
  if (s.state === "queued" || s.state === "running") {
    mutate(job, (w, c, e) => {
      const { lease: _lease, ...rest } = c;
      return withCurrent(e, w, { ...rest, servicedAt: iso(deps.now()), workflow: { ...wf, state: s.state } });
    });
    return;
  }
  settleRound(job, deps, verdictOf(paths, { ...wf, state: s.state }));
}
