// The timer that polls fault sources (#2038): a repository whose `fault_source` sets `poll_minutes` is asked for new faults through the
// plugin's poll(). Shaped like the health sweep: an unref'd interval, never two looks at once, an `off` check, a reason logged once in a
// row, stopped with the server (which aborts the poll that is out). Every report is stored with recordSourceFault, so a polled fault and a
// webhooked one make one record. The cursor is saved only after every report of the poll was recorded; a replay is safe (stable keys).
import { setTimeout as sleep } from "node:timers/promises";
import { StoreError, withAuthLock } from "../auth/store.js";
import type { ProductSignalsConfig } from "../config.js";
import { liveRedactor } from "../credentials/redact.js";
import type { FaultReport, FaultSourceHandle } from "../fault-sources/contract.js";
import { FaultsFullError } from "../product-faults/model.js";
import { readPollState, savePollMark, type PollMark, type PollState } from "../product-faults/poll-state.js";
import { recordSourceFault, SourceDetailsError } from "../product-faults/source-store.js";
import { RedactionUnavailableError } from "../product-faults/store.js";

/** How often the sweep looks for repositories that are due. */
export const FAULT_POLL_TICK_MS = 60_000;
/** The lock is tried without waiting, again every LOCK_RETRY_MS, LOCK_TRIES times, and the event loop runs in between. */
const LOCK_TRIES = 20;
const LOCK_RETRY_MS = 50;

export interface FaultPollTarget {
  repo: string;
  source: string;
  /** The name of the stored token credential the plugin polls with. */
  credential: string;
  owner?: string | undefined;
  settings: Readonly<Record<string, string>>;
  everyMs: number;
}

/** What the sweep remembers of a repository between looks (in memory only). */
export interface PollTrack {
  lastRun?: number;
  /** The reason logged last: the same reason is not logged again in a row. */
  told?: string;
}

export interface FaultPollStore {
  read(): PollState;
  save(repo: string, mark: PollMark, now: Date): void;
}

export interface FaultPollDeps {
  targets: () => FaultPollTarget[];
  handle: (source: string) => FaultSourceHandle | undefined;
  /** The token of the target, read for each poll. Undefined: none stored. */
  token: (t: FaultPollTarget) => string | undefined;
  /** Stores one report (default: under the auth lock, with the same function the webhook uses). */
  record?: (repo: string, source: string, report: FaultReport, now: Date) => Promise<{ created: boolean }>;
  state?: FaultPollStore;
  /** True: the repository's watcher is paused. Asked again before each write. */
  paused: (repo: string) => boolean;
  /** True: do nothing (a retired install, an import to confirm, another Foundry seen, or a stopped sweep). */
  off?: () => boolean;
  log: (m: string) => void;
  now?: () => number;
}

/** A write was not made because the sweep stopped or the repository paused. It is not a failure. */
export class PollHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PollHeldError";
  }
}

/** The repositories whose fault source polls: those with `poll_minutes`. */
export function faultPollTargets(ps: ProductSignalsConfig): FaultPollTarget[] {
  const out: FaultPollTarget[] = [];
  for (const [repo, v] of Object.entries(ps.repositories)) {
    const f = v.fault_source;
    if (!f || f.poll_minutes === undefined) continue;
    out.push({ repo, source: f.source, credential: f.credential, owner: f.owner, settings: f.settings, everyMs: f.poll_minutes * 60_000 });
  }
  return out;
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");

/** The store under the auth lock, which is never waited for in one blocking call: a held lock is tried again after a pause. */
function lockedRecord(log: (m: string) => void, held: (repo: string) => string | undefined): NonNullable<FaultPollDeps["record"]> {
  const unlock = (e: StoreError) => log(`product-signals: a polled fault was recorded, but the lock was not released (${e.kind})`);
  return async (repo, source, report, now) => {
    for (let i = 1; ; i++) {
      const before = held(repo);
      if (before) throw new PollHeldError(before);
      try {
        return withAuthLock(
          () => {
            const inside = held(repo);
            if (inside) throw new PollHeldError(inside);
            const r = recordSourceFault({ repo, source, report, now });
            return { created: r.created };
          },
          0,
          unlock,
        );
      } catch (e) {
        if (!(e instanceof StoreError && e.kind === "locked") || i >= LOCK_TRIES) throw e;
      }
      await sleep(LOCK_RETRY_MS);
    }
  };
}

const fileStore: FaultPollStore = { read: () => readPollState(), save: (repo, mark, now) => savePollMark(repo, mark, now) };

function recordReason(e: unknown): string {
  if (e instanceof StoreError) return "the fault record is busy";
  if (e instanceof RedactionUnavailableError) return "the stored credentials cannot be read, so nothing was written";
  if (e instanceof FaultsFullError) return "the fault record is full";
  if (e instanceof SourceDetailsError) return "the details of a fault were not saved";
  return "a fault could not be recorded";
}

/**
 * Polls the repositories that are due, one after another. Pause and `off` are asked before the call and again before every write, so a
 * pause or a stop during a poll writes nothing. The first look at a repository saves its starting time before the poll, so a failed
 * first poll goes on from the same boundary, also after a restart. Returns how many repositories were polled.
 */
export async function runFaultPolls(deps: FaultPollDeps, tracks: Map<string, PollTrack>, signal?: AbortSignal): Promise<number> {
  const now = deps.now ?? Date.now;
  const off = () => !!deps.off?.() || signal?.aborted === true;
  const store = deps.state ?? fileStore;
  const targets = deps.targets();
  const known = new Set(targets.map((t) => t.repo));
  for (const k of [...tracks.keys()]) if (!known.has(k)) tracks.delete(k);
  const held = (repo: string): string | undefined => (off() ? "the sweep is off" : deps.paused(repo) ? "the repository is paused" : undefined);
  const record = deps.record ?? lockedRecord(deps.log, held);
  let ran = 0;
  for (const t of targets) {
    if (off()) break;
    if (deps.paused(t.repo)) continue;
    let track = tracks.get(t.repo);
    if (!track) {
      track = {};
      tracks.set(t.repo, track);
    }
    if (track.lastRun !== undefined && now() - track.lastRun < t.everyMs) continue;
    track.lastRun = now();
    ran++;
    await pollOne(deps, store, record, t, track, signal, held);
  }
  return ran;
}

async function pollOne(
  deps: FaultPollDeps,
  store: FaultPollStore,
  record: NonNullable<FaultPollDeps["record"]>,
  t: FaultPollTarget,
  track: PollTrack,
  signal: AbortSignal | undefined,
  held: (repo: string) => string | undefined,
): Promise<void> {
  const now = deps.now ?? Date.now;
  const tell = (reason: string): void => {
    if (track.told === reason) return;
    track.told = reason;
    deps.log(`! product-signals: polling the fault source ${t.source} of ${t.repo}: ${reason}`);
  };
  const handle = deps.handle(t.source);
  if (!handle) return tell("the source is not supplied by a plugin");
  const poll = handle.poll;
  if (!poll) return tell("the source does not poll");
  let token: string | undefined;
  try {
    token = deps.token(t);
  } catch {
    return tell("the token cannot be read");
  }
  if (token === undefined) return tell("no token is stored under the credential name");
  let mark: PollMark | undefined;
  try {
    mark = store.read().marks.get(t.repo);
  } catch {
    return tell("the poll file cannot be read");
  }
  if (mark?.source !== t.source) mark = undefined;
  if (!mark) {
    // the starting boundary is saved before the first poll: a failed attempt, also across a restart, goes on from the same point
    const at = new Date(now());
    mark = { source: t.source, started: at.toISOString(), at: at.toISOString() };
    try {
      store.save(t.repo, mark, at);
    } catch {
      return tell("the poll file cannot be written");
    }
  }
  if (held(t.repo)) return;
  let answer;
  try {
    answer = await poll({ repo: t.repo, token, settings: t.settings, cursor: mark.cursor, started: mark.started, now: new Date(now()).toISOString() }, signal);
  } catch (e) {
    // a stop is not a failure; nothing the plugin said is logged
    if (held(t.repo)) return;
    return tell(`the poll failed (${errorName(e)})`);
  }
  // a pause or a stop during the call: the answer is dropped and nothing is written
  if (held(t.repo)) return;
  if (answer.kind === "refused") return tell("the source refused the token");
  if (answer.kind === "settings") return tell("the settings of the source are not usable");
  let created = 0;
  for (const report of answer.faults) {
    try {
      if ((await record(t.repo, t.source, report, new Date(now()))).created) created++;
    } catch (e) {
      if (e instanceof PollHeldError) return;
      // the cursor stays as it was: the next poll reads the same faults again
      return tell(recordReason(e));
    }
  }
  if (held(t.repo)) return;
  if (liveRedactor().redact(answer.cursor) !== answer.cursor) return tell("the cursor holds a secret, so it was not saved");
  const at = new Date(now());
  try {
    store.save(t.repo, { source: t.source, cursor: answer.cursor, started: mark.started, at: at.toISOString() }, at);
  } catch {
    return tell("the poll mark cannot be saved; the faults are kept and the poll is repeated");
  }
  track.told = undefined;
  if (created > 0) deps.log(`product-signals: polling the fault source ${t.source} of ${t.repo}: ${created} new fault${created === 1 ? "" : "s"}`);
  // more is left to read: the next look polls again at once, not after the interval
  if (answer.truncated) track.lastRun = now() - t.everyMs;
}

/**
 * A timer that runs runFaultPolls now and then every `everyMs`; `kick` runs it at once. Never two at a time. An error is logged once in a
 * row; the timer is unref'd. `stop` also aborts the poll that is out.
 */
export function startFaultPollSweep(deps: FaultPollDeps, everyMs = FAULT_POLL_TICK_MS): { stop: () => void; kick: () => Promise<void> } {
  let stopped = false;
  let told = false;
  let running: Promise<void> | undefined;
  const controller = new AbortController();
  const tracks = new Map<string, PollTrack>();
  const off = () => stopped || !!deps.off?.();
  const mine: FaultPollDeps = { ...deps, off };
  const look = async () => {
    try {
      await runFaultPolls(mine, tracks, controller.signal);
      told = false;
    } catch (e) {
      if (told) return;
      told = true;
      deps.log(`! product-signals fault poll sweep: ${errorName(e)}`);
    }
  };
  const kick = (): Promise<void> => {
    if (off()) return Promise.resolve();
    running ??= look().finally(() => {
      running = undefined;
    });
    return running;
  };
  void kick();
  const timer = setInterval(() => void kick(), everyMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      controller.abort();
    },
    kick,
  };
}
