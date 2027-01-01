import { randomUUID } from "node:crypto";
import { readDeployToken, type DeployTokenRead } from "../auth/deploy-token.js";
import { repoIdsOf } from "../auth/repos.js";
import { dataHome, withAuthLock } from "../auth/store.js";
import { isImportPaused } from "../data/import-pause.js";
import type { ProbeOnce } from "../product-faults/probe.js";
import { environmentsOf } from "./config.js";
import { ghDeployGitHub, type DeployGitHubFactory } from "./deploy-github.js";
import { readRepos, recordOf, type DeployRecord } from "./deploy-store.js";
import { pool } from "./preview.js";
import { WORKFLOW_INTERRUPTED } from "./smoke.js";
import type { Round } from "./watch-store.js";
import { allChecks, historyComplete, readChecks, type CheckRecord } from "./smoke-store.js";
import {
  flushOwedAuditLocked, giveBack, roundVerdict, runRoundJob, shared, writeRoundAuditLocked, type RoundDeps, type RoundJob, type Settled,
} from "./watch-round.js";
import {
  allEntries, CLAIM_MS, ended, MAX_GOODS, MAX_ROUNDS, openProposal, readWatches, updateEntryLocked,
  type Current, type Entry, type Good, type Proposal, type RollbackInput, type Watch,
} from "./watch-store.js";

/**
 * The watch after a deploy (#1793). The monitor's periodic check calls `watchDeploys` once per check; the watch has no timer of its own.
 * A watch starts from the settled check of the environment's latest deploy (round 0) and lasts `watch_minutes` (5 to 240, default 30).
 * About every 5 minutes a round runs the checks again: the stored address, the current smoke paths and, when there is one, a fresh
 * dispatch of the smoke workflow. Two failed rounds in a row propose a rollback to the last good deploy. Nothing is rolled back without
 * a person (rollback.ts). The state is in `deploy-watch.json` (watch-store.ts); a tick reads it, plans the jobs of the due rounds under
 * the auth lock, runs them (watch-round.ts), and answers the open proposals. An unreadable file or entry stops the tick: `undefined`.
 */

export const ROUND_MS = 300_000;
/** A round is due after this long (early by 30 s, so that the monitor's timing jitter does not skip one). */
export const ROUND_MIN_MS = 270_000;
/** A round may start this long after the window's end: the grace round, with the monitor's timing jitter (#1793 review). */
export const GRACE_MS = ROUND_MS + 60_000;
/** While a proposal is open, rounds go on for this long after the watch began; a later pass still closes it. */
export const RECOVERY_MS = 7 * 86_400_000;
/** A watch with no open round and no proposal is dropped this long after it began. */
export const WATCH_KEEP_MS = 7 * 86_400_000;
export const LEASE_MS = 300_000;
export const TICK_LIMIT_MS = 60_000;
export const MAX_JOBS = 10;
export const CONCURRENT = 3;
const MIN_MINUTES = 5;
const MAX_MINUTES = 240;
const DEFAULT_MINUTES = 30;

/** The minutes a watch lasts: the setting, at least 5 and at most 240; 30 without one. */
export const watchMinutes = (v?: number): number => Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, v ?? DEFAULT_MINUTES));

export type WatchSettings = { state: "none" } | { state: "set"; paths: string[]; workflow?: string; minutes: number } | { state: "unreadable" };

/** The smoke settings of an environment and its watch time. Only a confirmed absence is "none"; a read or validation failure is "unreadable". */
export function watchSettingsOf(githubRepo: string, env: string): WatchSettings {
  let id: string | undefined;
  try {
    id = repoIdsOf(githubRepo)[0];
  } catch {
    return { state: "unreadable" };
  }
  if (!id) return { state: "none" };
  let entry: ReturnType<typeof environmentsOf>;
  try {
    entry = environmentsOf({ id, url: `https://github.com/${githubRepo}` });
  } catch {
    return { state: "unreadable" };
  }
  if (!entry) return { state: "none" };
  if ("error" in entry) return { state: "unreadable" };
  const found = entry.environments.find((e) => e.name === env);
  const smoke = found?.smoke;
  if (!found || !smoke) return { state: "none" };
  return { state: "set", paths: smoke.paths, ...(smoke.workflow ? { workflow: smoke.workflow } : {}), minutes: watchMinutes(found.watch_minutes) };
}

export interface WatchOptions {
  settings?: (githubRepo: string, env: string) => WatchSettings;
  github?: DeployGitHubFactory;
  token?: (log?: (m: string) => void) => Promise<DeployTokenRead>;
  probe?: ProbeOnce;
  /** The time limit of one tick (ms): the path requests and the jobs that start within it share it. */
  limitMs?: number;
  paused?: () => boolean;
  log?: (m: string) => void;
  /** The monitor is stopping: nothing new is sent, and requests in flight are cancelled. */
  signal?: AbortSignal;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const byTime = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The newest earlier deploy whose check passed, with another commit, not marked bad. */
export function rollbackTarget(e: Entry, w: Watch): { deployId: string; commit: string } | undefined {
  const good = e.goods
    .filter((g) => g.deployId !== w.deployId && g.commit !== w.commit && !e.bad.includes(g.deployId) && g.at < w.since)
    .sort((a, b) => byTime(b.at, a.at))[0];
  return good ? { deployId: good.deployId, commit: good.commit } : undefined;
}

/**
 * A deploy that got a proposal, or that replaced a watch with one, is bad: it leaves the targets at once. Its id stays in `bad` while
 * its check is on file, so the check history cannot put it back (see syncEntry). Nothing is evicted here: `bad` only shrinks when
 * its check is gone, and the check history keeps a few records per environment, so the list stays short.
 */
export const withBad = (e: Entry, id: string): Entry =>
  e.bad.includes(id) ? e : { ...e, bad: [...e.bad, id], goods: e.goods.filter((g) => g.deployId !== id) };

/** The verdict a settled deploy check stands for (isSettled was checked before). */
const settledState = (c: CheckRecord): "passed" | "failed" | "unknown" => (c.state === "passed" ? "passed" : c.state === "failed" ? "failed" : "unknown");

/**
 * Settles the open round of the entry: the round joins `rounds`, the count of failed rounds in a row changes (failed +1, passed 0,
 * unknown as it was), a passed round ends an open unclaimed proposal, and the second failed round in a row proposes a rollback.
 */
export function settleCurrent(e: Entry, s: Settled, atIso: string, log?: (m: string) => void): Entry {
  const w = e.watch;
  const c = w?.current;
  if (!w || !c) return e;
  const round = {
    id: c.id,
    at: c.at,
    state: s.state,
    ...(s.failing ? { failing: s.failing.slice(0, 500) } : {}),
    ...(s.workflow ? { workflow: s.workflow } : {}),
  };
  const { current: _done, ...rest } = w;
  let next: Watch = { ...rest, rounds: [...w.rounds, round].slice(-MAX_ROUNDS), fails: s.state === "failed" ? w.fails + 1 : s.state === "passed" ? 0 : w.fails };
  let out: Entry = { ...e, watch: next };
  if (s.state === "passed" && next.proposal?.state === "open" && !next.proposal.claim) {
    // a pass after the window still closes an open proposal (recovery)
    next = { ...next, proposal: ended(next.proposal, "passed", atIso) };
    out = { ...out, watch: next };
  }
  const blocking = next.proposal && next.proposal.end !== "passed";
  if (s.state === "failed" && next.fails >= 2 && Date.parse(c.at) <= Date.parse(w.until) + GRACE_MS && !blocking) {
    const to = rollbackTarget(e, next);
    if (!to) log?.(`watch: ${w.environment} failed twice in a row, and there is no earlier deploy to roll back to`);
    else {
      const p: Proposal = { id: randomUUID(), at: atIso, ...(s.failing ? { failing: s.failing.slice(0, 500) } : {}), from: { deployId: w.deployId, commit: w.commit }, to, state: "open" };
      out = withBad({ ...out, watch: { ...next, proposal: p } }, w.deployId);
    }
  }
  return out;
}

const keyOf = (githubRepo: string, env: string): string => `${githubRepo.toLowerCase()}\u0000${env}`;

/** The latest deploy record of an environment, by repository in any case. */
export function latestOf(deploys: ReturnType<typeof readRepos>, githubRepo: string, env: string): DeployRecord | undefined {
  const key = Object.keys(deploys).find((k) => k.toLowerCase() === githubRepo.toLowerCase());
  return key ? recordOf(deploys, key, env) : undefined;
}

interface Candidate {
  githubRepo: string;
  env: string;
  deployId: string;
  roundId: string;
  kind: "probe" | "follow";
  servicedAt: string;
}

const isSettled = (c: CheckRecord): boolean => c.source === "deploy" && (c.state === "passed" || c.state === "failed" || c.state === "unknown");

/** The entry after this tick's changes, and the rounds that are due. Inside withAuthLock. */
function syncEntry(e0: Entry | undefined, x: { githubRepo: string; env: string; checks: CheckRecord[]; complete: boolean; latest?: DeployRecord; settings: WatchSettings; nowMs: number; log: (m: string) => void }, found: Candidate[]): Entry | undefined {
  const { nowMs } = x;
  const nowIso = iso(nowMs);
  let e: Entry = e0 ?? { goods: [], bad: [] };
  // the deploys whose check passed: the targets of a rollback, kept when the check records are pruned
  const goods = new Map<string, Good>(e.goods.map((g) => [g.deployId, g]));
  // a bad deploy is never taken back into the targets from its check
  for (const c of x.checks) if (c.source === "deploy" && c.state === "passed" && !goods.has(c.sourceId) && !e.bad.includes(c.sourceId)) goods.set(c.sourceId, { deployId: c.sourceId, commit: c.commit, at: c.createdAt });
  e = { ...e, goods: [...goods.values()].filter((g) => !e.bad.includes(g.deployId)).sort((a, b) => byTime(a.at, b.at)).slice(-MAX_GOODS) };
  // a bad id is kept while its check is on file. It is dropped only when the whole check history could be read and the check is not
  // in it: an unreadable record is not a deleted one, and a bad deploy must never come back as a target (#1793 review)
  const onFile = new Set(x.checks.filter((c) => c.source === "deploy").map((c) => c.sourceId));
  if (x.complete) e = { ...e, bad: e.bad.filter((id) => onFile.has(id)) };
  const newest = x.latest && x.latest.state === "succeeded" ? x.latest : undefined;
  // a newer successful deploy ends an open proposal (not one that is being rolled back now)
  let w = e.watch;
  const open = openProposal(w);
  if (w && open && !open.claim && newest && newest.id !== w.deployId) {
    e = withBad({ ...e, watch: { ...w, proposal: ended(open, "newer-deploy", nowIso) } }, w.deployId);
    w = e.watch;
  }
  // a watch starts from the settled check of the latest deploy
  const cand = newest ? x.checks.filter((c) => isSettled(c) && c.sourceId === newest.id && c.address).sort((a, b) => byTime(b.createdAt, a.createdAt))[0] : undefined;
  if (cand?.address && newest && x.settings.state === "set" && cand.sourceId !== w?.deployId) {
    const since = Date.parse(cand.createdAt);
    const until = since + x.settings.minutes * 60_000;
    if (nowMs < until + GRACE_MS) {
      const old = w?.current;
      // a workflow start that was saved but never answered is settled now, once, with its line: it is never sent again
      if (w && old?.workflow?.state === "starting") {
        writeRoundAuditLocked(x.githubRepo, w, { ...old, workflow: { ...old.workflow, state: "unknown", reason: WORKFLOW_INTERRUPTED } }, "failed");
      }
      if (w?.proposal) e = withBad(e, w.deployId);
      // round 0 is the settled check itself: it counts once, and the rounds after it count on their own
      const first: Round = { id: cand.id, at: cand.createdAt, state: settledState(cand), ...(cand.failing ? { failing: cand.failing.slice(0, 500) } : {}) };
      w = {
        deployId: cand.sourceId, environment: cand.environment, githubEnvironment: cand.githubEnvironment, commit: cand.commit, ref: newest.workflowRef, by: cand.by,
        since: cand.createdAt, until: iso(until), address: cand.address, rounds: [first], fails: first.state === "failed" ? 1 : 0,
      };
      e = { ...e, watch: w };
    }
  }
  if (!w) return e;
  if (w.proposal?.claim && nowMs - Date.parse(w.proposal.claim.at) >= CLAIM_MS) {
    const { claim: _old, ...p } = w.proposal;
    w = { ...w, proposal: p };
    e = { ...e, watch: w };
  }
  // an open proposal keeps its watch until it ends (dismissed, a newer deploy, passed or rolled back)
  if (!w.current && !openProposal(w) && nowMs - Date.parse(w.since) > WATCH_KEEP_MS) {
    const { watch: _old, ...rest } = e;
    return rest;
  }
  // an open round that nobody works on any more
  const c = w.current;
  if (c) {
    const live = c.lease !== undefined && Date.parse(c.lease.until) > nowMs;
    const wf = c.workflow;
    if (live) return e;
    if (!c.lease && !wf && !c.paths) {
      found.push({ githubRepo: x.githubRepo, env: x.env, deployId: w.deployId, roundId: c.id, kind: "probe", servicedAt: c.servicedAt });
      return e;
    }
    if (wf?.state === "queued" || wf?.state === "running") {
      found.push({ githubRepo: x.githubRepo, env: x.env, deployId: w.deployId, roundId: c.id, kind: "follow", servicedAt: c.servicedAt });
      return e;
    }
    // cut off by a crash: a start that was saved is never sent again
    const done: Current["workflow"] = wf?.state === "starting" ? { ...wf, state: "unknown", reason: WORKFLOW_INTERRUPTED } : wf;
    if (wf?.state === "starting" && done) writeRoundAuditLocked(x.githubRepo, w, { ...c, workflow: done }, "failed");
    const v = roundVerdict(c.paths, done);
    const state = v.state === "open" ? "unknown" : v.state;
    e = settleCurrent(e, { state, ...(v.failing ? { failing: v.failing } : {}), ...(done ? { workflow: { file: done.file, state: done.state, ...(done.runId ? { runId: done.runId } : {}) } } : {}) }, nowIso, x.log);
    w = e.watch;
    if (!w) return e;
  }
  // a new round, when one is due and this deploy is still the latest
  if (x.settings.state === "set" && newest?.id === w.deployId) {
    const last = w.rounds.at(-1)?.at ?? w.since;
    const inWindow = nowMs <= Date.parse(w.until) + GRACE_MS;
    const recovering = openProposal(w) !== undefined && nowMs - Date.parse(w.since) < RECOVERY_MS;
    if ((inWindow || recovering) && nowMs - Date.parse(last) >= ROUND_MIN_MS) {
      const round: Current = { id: randomUUID(), at: nowIso, servicedAt: last };
      e = { ...e, watch: { ...w, current: round } };
      found.push({ githubRepo: x.githubRepo, env: x.env, deployId: w.deployId, roundId: round.id, kind: "probe", servicedAt: round.servicedAt });
    }
  }
  return e;
}

/** Inside withAuthLock: owed audit lines, the changes of every entry, and the leases of the first jobs (least recently serviced first). */
function planLocked(nowMs: number, settingsOf: NonNullable<WatchOptions["settings"]>, log: (m: string) => void): RoundJob[] | undefined {
  const repos = readWatches();
  if (allEntries(repos).some((x) => x.e === "unreadable")) return undefined;
  const rawChecks = readChecks();
  const checks = allChecks(rawChecks);
  const complete = historyComplete(rawChecks);
  const deploys = readRepos();
  const keys = new Map<string, { githubRepo: string; env: string }>();
  for (const x of checks) keys.set(keyOf(x.githubRepo, x.env), { githubRepo: x.githubRepo, env: x.env });
  for (const x of allEntries(repos)) keys.set(keyOf(x.githubRepo, x.env), { githubRepo: x.githubRepo, env: x.env });
  const found: Candidate[] = [];
  for (const [, k] of keys) {
    flushOwedAuditLocked(k.githubRepo, k.env);
    const mine: Candidate[] = [];
    const ctx = {
      ...k, checks: checks.filter((c) => keyOf(c.githubRepo, c.env) === keyOf(k.githubRepo, k.env)).map((c) => c.rec), complete, latest: latestOf(deploys, k.githubRepo, k.env),
      settings: settingsOf(k.githubRepo, k.env), nowMs, log,
    };
    updateEntryLocked(k.githubRepo, k.env, (e) => {
      mine.length = 0;
      const next = syncEntry(e, ctx, mine);
      if (!next || (!e && next.goods.length === 0 && next.bad.length === 0 && !next.watch)) return "skip";
      return JSON.stringify(next) === JSON.stringify(e) ? "skip" : next;
    });
    // the candidates are the rounds of the entry as it is now, written or not
    found.push(...mine);
  }
  const first = found.sort((a, b) => byTime(a.servicedAt, b.servicedAt) || byTime(keyOf(a.githubRepo, a.env), keyOf(b.githubRepo, b.env))).slice(0, MAX_JOBS);
  const jobs: RoundJob[] = [];
  for (const cand of first) {
    const leaseId = randomUUID();
    const ok = updateEntryLocked(cand.githubRepo, cand.env, (e) => {
      const c = e?.watch?.current;
      if (!e?.watch || !c || e.watch.deployId !== cand.deployId || c.id !== cand.roundId) return "skip";
      if (c.lease && Date.parse(c.lease.until) > nowMs) return "skip";
      return { ...e, watch: { ...e.watch, current: { ...c, lease: { id: leaseId, until: iso(nowMs + LEASE_MS) } } } };
    });
    if (ok) jobs.push({ githubRepo: cand.githubRepo, env: cand.env, deployId: cand.deployId, roundId: cand.roundId, leaseId, kind: cand.kind });
  }
  return jobs;
}

/** The open proposals, or `undefined` when the file or an entry cannot be read. */
function answer(): RollbackInput[] | undefined {
  try {
    const out: RollbackInput[] = [];
    for (const x of allEntries(readWatches())) {
      if (x.e === "unreadable") return undefined;
      const p = openProposal(x.e.watch);
      if (!x.e.watch || !p) continue;
      out.push({ repo: x.githubRepo, environment: x.e.watch.environment, id: p.id, at: p.at, ...(p.failing ? { failing: p.failing } : {}), from: p.from, to: p.to });
    }
    return out.sort((a, b) => byTime(a.at, b.at) || byTime(a.id, b.id));
  } catch {
    return undefined;
  }
}

/**
 * One tick of the watch. Never throws. Answers the open rollback proposals; `undefined` means "not known" (a file or entry that cannot
 * be read, or a failed write): then nothing was probed or dispatched and the monitor judges nothing.
 */
export async function watchDeploys(now: Date, o?: WatchOptions): Promise<RollbackInput[] | undefined> {
  const opts = o ?? {};
  const log = opts.log ?? ((): void => undefined);
  const signal = opts.signal;
  if (signal?.aborted) return undefined;
  const paused = opts.paused ?? ((): boolean => isImportPaused(dataHome()));
  const nowMs = now.getTime();
  const settings = opts.settings ?? watchSettingsOf;
  let jobs: RoundJob[] | undefined;
  try {
    jobs = withAuthLock(() => planLocked(nowMs, settings, log));
  } catch {
    log("watch: the watch state could not be read or written; see the server log");
    return undefined;
  }
  if (!jobs) {
    log("watch: deploy-watch.json holds an entry this version cannot read; nothing is checked");
    return undefined;
  }
  const github = opts.github ?? ghDeployGitHub;
  // one limit for the whole tick: the path requests of every job and the jobs that start share it (#1793 review)
  const tick = shared(signal, opts.limitMs ?? TICK_LIMIT_MS);
  try {
    const deps: RoundDeps = {
      github,
      token: () => (opts.token ?? readDeployToken)((m) => log(m)),
      ...(opts.probe ? { probe: opts.probe } : {}),
      settings,
      halted: () => tick.fired() || paused(),
      log,
      now: () => nowMs,
      settle: (e, s, at) => settleCurrent(e, s, at, log),
    };
    await pool(jobs, CONCURRENT, async (job) => {
      // the tick's time is used up: the job does not start, and its lease is given back for the next tick
      if (tick.fired()) return giveBack(job);
      await runRoundJob(job, deps, tick.signal);
    });
  } finally {
    tick.dispose();
  }
  return answer();
}
