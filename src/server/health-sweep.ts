// The timer that calls the health addresses of products (#1800). Shaped like the dependency sweep: an unref'd interval, never two
// looks at once, an error logged once in a row, an `off` check, stopped with the server.
import { setTimeout as sleep } from "node:timers/promises";
import { StoreError, withAuthLock } from "../auth/store.js";
import { FAILS_TO_OPEN, isDue, judgeProbe, nextTrack, type CheckTrack, type HealthCheck, type ProbeResult } from "../product-faults/health.js";
import { FaultsFullError, healthFingerprint, type HealthFailure, type ProductFault } from "../product-faults/model.js";
import { fileJournal, type PendingJournal, type PendingOpen } from "../product-faults/pending.js";
import { probeCheck } from "../product-faults/probe.js";
import { RedactionUnavailableError, productHealthFile, readProductFaults, recordHealthFailure, recordHealthPass } from "../product-faults/store.js";

/** How often the sweep looks for checks that are due. A check runs at most this much late when a slot is free. */
export const HEALTH_TICK_MS = 15_000;
/** Checks that run at the same time. */
export const HEALTH_PARALLEL = 8;
/** The lock is tried without waiting, again every LOCK_RETRY_MS, LOCK_TRIES times: about a second in all, and the event loop runs in between. */
const LOCK_TRIES = 20;
const LOCK_RETRY_MS = 50;

type MaybeAsync<T> = T | Promise<T>;

export interface HealthRecorder {
  failure(f: HealthFailure, now: Date): MaybeAsync<{ changed: boolean; fault: ProductFault }>;
  pass(repo: string, url: string, now: Date): MaybeAsync<{ changed: boolean }>;
}

export interface HealthSweepDeps {
  checks: () => { repo: string; index: number; check: HealthCheck }[];
  /** True: the repository's watcher is paused, so no check runs. Asked again before each start and before each write. */
  paused: (repo: string) => boolean;
  probe?: (c: HealthCheck, signal?: AbortSignal) => Promise<ProbeResult>;
  record?: HealthRecorder;
  log: (m: string) => void;
  /** True: do nothing (a retired install, an import to confirm, another Foundry seen, or a stopped sweep). */
  off?: () => boolean;
  now?: () => number;
  /** The faults that must open but are not written yet, kept on disk (default of the timer: a file in the data folder). None: only in memory. */
  journal?: PendingJournal;
  /** True when the fault record already holds the transition of a journal entry (its cleanup failed): it is not replayed. Throws when the record cannot be read. */
  committed?: (e: PendingOpen) => boolean;
}

/** The health fault record holds this outage when its fault was seen at or after the time the outage became owed. */
export function committedInStore(e: PendingOpen, file: string = productHealthFile()): boolean {
  const id = healthFingerprint(e.repo.toLowerCase(), e.url);
  const f = readProductFaults(file).file.faults.find((x) => x.id === id);
  return f !== undefined && Date.parse(f.lastSeen) >= Date.parse(e.at);
}

/** The track maps whose journal was read already (once per map). */
const restored = new WeakSet<Map<string, CheckTrack>>();

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");

/**
 * The store under the auth lock. The lock is never waited for in one blocking call (that would stop the answers and the deadlines of
 * the other checks): a held lock is tried again after a pause that lets the event loop run. Stops with an error when `off` turns true.
 */
export function lockedRecorder(log: (m: string) => void, off: () => boolean = () => false, paused: (repo: string) => boolean = () => false): HealthRecorder {
  const unlock = (e: StoreError) => log(`product-signals: a health fault was recorded, but the lock was not released (${e.kind})`);
  const underLock = async <T>(repo: string, fn: () => T): Promise<T> => {
    // a stop or a pause (also one that starts while the lock is waited for) writes nothing: the work stays owed
    const held = (): string | undefined => (off() ? "the sweep is off" : paused(repo) ? "the repository is paused" : undefined);
    for (let i = 1; ; i++) {
      const before = held();
      if (before) throw new HealthWriteHeldError(before);
      try {
        return withAuthLock(
          () => {
            const inside = held();
            if (inside) throw new HealthWriteHeldError(inside);
            return fn();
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
  return {
    failure: (f, now) => underLock(f.repo, () => recordHealthFailure(f, now)),
    pass: (repo, url, now) => underLock(repo, () => recordHealthPass(repo, url, now)),
  };
}

/** A write was not made because the sweep stopped or the repository paused. It is not a failure: the work stays owed. */
export class HealthWriteHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HealthWriteHeldError";
  }
}

const keyOf = (c: { repo: string; index: number; check: HealthCheck }) => `${c.repo}\u0000${c.index}\u0000${c.check.url}`;

/**
 * Runs the checks that are due, at most HEALTH_PARALLEL at a time, each in a free slot (a stalled address holds one slot, not a
 * batch). The checks waiting longest go first. Pause and `off` are asked before a check starts and again before its result is
 * written, so a pause or a stop that comes during a call writes nothing. When there are more checks than slots, they run later
 * than their interval: the interval is a minimum, not a promise. Returns how many ran.
 */
export async function runHealthChecks(deps: HealthSweepDeps, tracks: Map<string, CheckTrack>, signal?: AbortSignal): Promise<number> {
  const now = deps.now ?? Date.now;
  const off = () => !!deps.off?.() || signal?.aborted === true;
  const all = deps.checks();
  const known = new Set(all.map(keyOf));
  for (const k of [...tracks.keys()]) if (!known.has(k)) tracks.delete(k);
  const record = deps.record ?? lockedRecorder(deps.log, off, deps.paused);
  const journal = deps.journal;
  // the faults an earlier run owed (and could not write before it ended) are owed again, before anything else is judged
  // Done once, and only after a successful read: while the journal cannot be read it is not written either (that would delete what
  // could not be read), and the next look tries again. An entry whose transition the fault record already holds (its cleanup failed
  // earlier) is not replayed: a replay would open a fault again that has recovered since.
  let ready = !journal || restored.has(tracks);
  if (journal && !ready) {
    try {
      const committed = deps.committed ?? (() => false);
      const owed = journal.load().filter((e) => !committed(e));
      for (const e of owed) {
        const c = all.find((x) => x.repo === e.repo && x.check.url === e.url);
        const have = c ? tracks.get(keyOf(c)) : undefined;
        // a check probed before the journal could be read has its track already: the owed outage is added to it
        if (c && !have?.pending) tracks.set(keyOf(c), { ...(have ?? { fails: FAILS_TO_OPEN, open: undefined }), pending: { reason: e.reason, at: e.at } });
      }
      restored.add(tracks);
      ready = true;
    } catch (e) {
      deps.log(`! product-signals: the health faults still to be written could not be read (${errorName(e)}); they are not changed and it is tried again`);
    }
  }
  /** Makes the journal hold exactly the faults that are owed now. A failed save is logged: the faults stay owed in memory. */
  const sync = (): void => {
    if (!journal || !ready) return;
    try {
      journal.save(all.flatMap((c) => {
        const p = tracks.get(keyOf(c))?.pending;
        return p ? [{ repo: c.repo, url: c.check.url, reason: p.reason, at: p.at }] : [];
      }));
    } catch (e) {
      deps.log(`! product-signals: the health faults still to be written could not be saved (${errorName(e)})`);
    }
  };
  const probe = deps.probe ?? ((c, s) => probeCheck(c, undefined, s));
  const lastOf = (c: (typeof all)[number]) => tracks.get(keyOf(c))?.lastRun ?? Number.NEGATIVE_INFINITY;
  const due = all
    .filter((c) => !off() && !deps.paused(c.repo) && isDue(tracks.get(keyOf(c))?.lastRun, now(), c.check.interval_seconds * 1000))
    .sort((a, b) => (lastOf(a) < lastOf(b) ? -1 : lastOf(a) > lastOf(b) ? 1 : a.repo.localeCompare(b.repo) || a.index - b.index));
  /**
   * Writes what a check owes, in order: the fault that has to open (kept in the track until it is written), then, when the latest
   * result passes and the fault is not known to be closed, its recovery. `known` is what is known of the stored fault (true: open,
   * false: none, undefined: not known). A write that fails stops here and the rest stays owed: the track is returned with what
   * was written so far. A later pass therefore cannot wipe out an outage that was never recorded.
   */
  const settle = async (c: (typeof all)[number], track: CheckTrack, known: boolean | undefined): Promise<CheckTrack> => {
    const label = `health check ${c.index + 1} of ${c.repo}`;
    let t = track;
    let open = known;
    try {
      if (t.pending) {
        const { reason, at } = t.pending;
        // `at`: a fault that is open already is touched, so the record shows this owed outage was handled (a restart then does not replay it)
        const r = await record.failure({ repo: c.repo, url: c.check.url, reason, at }, new Date(now()));
        deps.log(`product-signals: ${label} failed twice (${reason}): fault ${r.fault.id.slice(0, 12)} open`);
        open = true;
        t = { ...t, pending: undefined };
      }
      if (t.fails === 0 && open !== false) {
        const r = await record.pass(c.repo, c.check.url, new Date(now()));
        if (r.changed) deps.log(`product-signals: ${label} passes again: fault recovered`);
        open = false;
      }
    } catch (e) {
      // a pause or a stop is not a failure: the write stays owed and is made after it
      if (!(e instanceof HealthWriteHeldError)) {
        const what = e instanceof StoreError || e instanceof RedactionUnavailableError || e instanceof FaultsFullError ? errorName(e) : "error";
        deps.log(`! product-signals: ${label} could not be recorded (${what}); it is tried again`);
      }
    }
    const { pending, ...rest } = t;
    return { ...rest, open, ...(pending ? { pending } : {}) };
  };
  // what an earlier write could not record is tried again at every look, whether or not the check is due and whatever its next result is
  for (const c of all) {
    const t = tracks.get(keyOf(c));
    if (t?.pending && !off() && !deps.paused(c.repo)) {
      tracks.set(keyOf(c), await settle(c, t, t.open));
      sync();
    }
  }
  sync();
  let next = 0;
  let ran = 0;
  const one = async (c: (typeof all)[number]): Promise<void> => {
    const k = keyOf(c);
    const before = tracks.get(k) ?? { fails: 0, open: undefined };
    tracks.set(k, { ...before, lastRun: now() });
    let result: ProbeResult;
    try {
      result = await probe(c.check, signal);
    } catch {
      result = { kind: "error", code: "error" };
    }
    ran++;
    // a pause or a stop during the call: the answer is dropped and nothing is written
    if (off() || deps.paused(c.repo)) return;
    const verdict = judgeProbe(result, c.check.expected_status, c.check.timeout_seconds);
    const cur = tracks.get(k) ?? before;
    const step = nextTrack(cur, verdict.ok);
    // the two failures that open a fault are owed until written; a pass that follows still writes the outage first, then the recovery
    // (an outage already owed keeps its first time)
    const owed: CheckTrack = step.action === "open" && !verdict.ok ? { ...step.track, pending: step.track.pending ?? { reason: verdict.reason, at: new Date(now()).toISOString() } } : step.track;
    // a pass whose recovery cannot be written keeps the old state, so the next pass tries again
    // written to the journal first: a restart between here and the fault write does not lose the outage
    tracks.set(k, owed);
    sync();
    tracks.set(k, await settle(c, owed, cur.open));
    sync();
  };
  const worker = async (): Promise<void> => {
    for (let c = due[next++]; c !== undefined; c = due[next++]) {
      // asked again: it may have been paused or stopped while earlier checks ran
      if (off() || deps.paused(c.repo)) return;
      await one(c);
    }
  };
  await Promise.all(Array.from({ length: Math.min(HEALTH_PARALLEL, due.length) }, () => worker()));
  return ran;
}

/**
 * A timer that runs runHealthChecks now and then every `everyMs`; `kick` runs it at once. Never two at a time. Errors are logged
 * once in a row; the timer is unref'd. `stop` also aborts the calls that are out.
 */
export function startHealthSweep(deps: HealthSweepDeps, everyMs = HEALTH_TICK_MS): { stop: () => void; kick: () => Promise<void> } {
  let stopped = false;
  let told = false;
  let running: Promise<void> | undefined;
  const controller = new AbortController();
  const tracks = new Map<string, CheckTrack>();
  const off = () => stopped || !!deps.off?.();
  const mine: HealthSweepDeps = { ...deps, off, journal: deps.journal ?? fileJournal(), committed: deps.committed ?? ((e) => committedInStore(e)) };
  const look = async () => {
    try {
      await runHealthChecks(mine, tracks, controller.signal);
      told = false;
    } catch (e) {
      if (told) return;
      told = true;
      deps.log(`! product-signals health sweep: ${errorName(e)}`);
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
