import type { RunSummary } from "./engine/state.js";
import { TERMINAL_RUN_STATUSES, type EvidenceEvent } from "./evidence/schema.js";
import { measureRun } from "./monitor/measures.js";
import { evidenceFiles, MAX_EVIDENCE_BYTES, readEvidenceEvents, SETTLE_MS, type EvidenceReadStatus } from "./monitor/slo-input.js";
import { compareCodeUnits } from "./code-unit-order.js";
import { personWaits, sendBackRounds, type PersonWaits, type RoundCounts } from "./send-back-rounds.js";

// What the outcome measures need to know about one run: a few small facts from its evidence, nothing else.
// `outcomeFactsOf` is pure. `OutcomeFactsCache` reads evidence.jsonl (read-only, bounded, never through a link).

export interface OutcomeFacts {
  runId: string;
  evidence: { stream: boolean; read: boolean; manifest: boolean; incomplete: boolean };
  /** Time of the first run.queued event. */
  queuedAt?: string;
  /** Some policy.decided at boundary "push". */
  pushed: boolean;
  /** The run succeeded and a push decision has an outcome other than "deny". */
  delivered: boolean;
  /** The test of the first step end that has a test of a suite that is not a baseline. */
  firstTest?: "passed" | "failed";
  /** step.denied events with denial kind "policy". */
  policyBlocks: number;
  /** policy.decided events with outcome deny in observe mode. */
  observeDenies: number;
  /** Times (evaluatedAt, ISO) of every policy decision that denied or had reason policy.unavailable or policy.invalid. Never capped: a recent one must not be lost behind old ones. */
  policyBadAt: string[];
  /** Lines of evidence.jsonl left out because they could not be read: the decisions in them are unknown. */
  linesSkipped: number;
  /** "agent:provider:model", unique and sorted. */
  models: string[];
  /** "id@version", unique and sorted. */
  policies: string[];
  approvals: { decided: number; totalMs: number; maxMs: number };
  resumes: number;
  /** The resumes made by a person, or by a maker the evidence does not tell (no `healer`, older evidence) (#2139).
   *  Set only when the stream holds every resume of the run (no skipped line, not incomplete, ends as the run did). */
  personResumes?: number;
  /** Of `personResumes`, those whose `run.resumed` event has no `healer`: the maker is not recorded (#2169). Set together with it. */
  unknownResumes?: number;
  /** Send-back rounds after the first build, by cause. Set only for a story run whose evidence was read whole. */
  rounds?: RoundCounts;
  /** Waits for a person. Set together with `rounds`. */
  person?: PersonWaits;
}

const stamp = (t: unknown): number => (typeof t === "string" ? Date.parse(t) : Number.NaN);
const nap = () => new Promise<void>((r) => setImmediate(r));

/** A suite is a baseline when its own name (after the last "/") has the word "baseline" or "pretest" in it. */
function isBaseline(suite: string): boolean {
  const own = suite.slice(suite.lastIndexOf("/") + 1).toLowerCase();
  return own.split(/[_-]/).some((w) => w === "baseline" || w === "pretest");
}

function zeroFacts(runId: string, evidence: OutcomeFacts["evidence"]): OutcomeFacts {
  return { runId, evidence, pushed: false, delivered: false, policyBlocks: 0, observeDenies: 0, policyBadAt: [], linesSkipped: 0, models: [], policies: [], approvals: { decided: 0, totalMs: 0, maxMs: 0 }, resumes: 0 };
}

const END_EVENT_OF_STATUS: Readonly<Record<string, string>> = { succeeded: "run.completed", failed: "run.failed", cancelled: "run.cancelled" };
const RUN_END_EVENTS: readonly string[] = ["run.completed", "run.failed", "run.cancelled", "run.stopped"];

/** Whether the last run-end event of the stream is the one the final status of the run needs: a stream cut at a line end is not. */
function endsAsRunDid(run: RunSummary, evs: readonly EvidenceEvent[]): boolean {
  const want = END_EVENT_OF_STATUS[String(run?.status)];
  const ends = evs.filter((e) => RUN_END_EVENTS.includes(e.type));
  // The end of the final execution comes after the last resume: a stream cut right after a resume still has an earlier end.
  const lastResume = evs.map((e) => e.type).lastIndexOf("run.resumed");
  const lastEnd = evs.map((e) => RUN_END_EVENTS.includes(e.type)).lastIndexOf(true);
  if (lastEnd < lastResume) return false;
  // The run counts its resumes (`resumes`) as it writes a `run.resumed` event for each: a stream cut after an earlier end has fewer.
  const recorded = typeof run.resumes === "number" && Number.isFinite(run.resumes) && run.resumes > 0 ? Math.round(run.resumes) : 0;
  return want !== undefined && ends.at(-1)?.type === want && evs.filter((e) => e.type === "run.resumed").length === recorded;
}

/** The facts of one run from its run.json and its events. Pure; never throws (on an error it gives the zero facts). */
export function outcomeFactsOf(run: RunSummary, events: readonly EvidenceEvent[], evidence: OutcomeFacts["evidence"], linesSkipped = 0): OutcomeFacts {
  const out = zeroFacts(String(run?.runId ?? ""), { ...evidence });
  out.linesSkipped = Number.isFinite(linesSkipped) && linesSkipped > 0 ? Math.floor(linesSkipped) : 0;
  try {
    const evs: readonly EvidenceEvent[] = Array.isArray(events) ? events.filter((e) => e && typeof e === "object") : [];
    const models = new Set<string>();
    const policies = new Set<string>();
    const addModel = (m: { agent: string; provider: string; model: string } | undefined) => {
      if (m) models.add(`${m.agent}:${m.provider}:${m.model}`);
    };
    let allowedPush = false;
    for (const e of evs) {
      if (e.type === "run.queued") {
        if (out.queuedAt === undefined && Number.isFinite(stamp(e.time))) out.queuedAt = e.time;
      } else if (e.type === "step.routed") {
        addModel(e.model);
      } else if (e.type === "step.completed" || e.type === "step.failed") {
        addModel(e.model);
        if (out.firstTest === undefined && e.test && !isBaseline(e.test.suite)) out.firstTest = e.test.outcome === "passed" ? "passed" : "failed";
      } else if (e.type === "step.denied") {
        if (e.denial.kind === "policy") out.policyBlocks++;
      } else if (e.type === "policy.decided") {
        const d = e.decision;
        policies.add(`${d.policy.id}@${d.policy.version}`);
        if (d.boundary === "push") {
          out.pushed = true;
          if (d.outcome !== "deny") allowedPush = true;
        }
        if (d.outcome === "deny" && d.mode === "observe") out.observeDenies++;
        if ((d.outcome === "deny" || d.reasonCode === "policy.unavailable" || d.reasonCode === "policy.invalid")) {
          out.policyBadAt.push(Number.isFinite(stamp(d.evaluatedAt)) ? d.evaluatedAt : e.time);
        }
      }
    }
    out.delivered = run.status === "succeeded" && allowedPush;
    out.models = [...models].sort(compareCodeUnits);
    out.policies = [...policies].sort(compareCodeUnits);
    const m = measureRun(run, evs);
    if (m.approvals) out.approvals = { decided: m.approvals.decided, totalMs: m.approvals.totalMs, maxMs: m.approvals.maxMs };
    out.resumes = m.resumes ?? 0;
    // Damaged evidence (lines skipped, cut short) may have lost an approval or a resume: the run is left out, not counted as "no wait".
    // A file cut at a line end has no skipped line and no marker, so the stream must also end the way the final run state says.
    if (evs.length > 0 && out.linesSkipped === 0 && !evidence.incomplete && endsAsRunDid(run, evs)) {
      out.personResumes = evs.filter((e) => e.type === "run.resumed" && e.healer !== "rule").length;
      out.unknownResumes = evs.filter((e) => e.type === "run.resumed" && e.healer === undefined).length;
      const rounds = sendBackRounds(run, evs);
      if (rounds) {
        out.rounds = rounds;
        out.person = personWaits(run, evs);
      }
    }
    return out;
  } catch {
    return { ...zeroFacts(out.runId, { ...evidence }), linesSkipped: out.linesSkipped };
  }
}

export interface OutcomeFactsCacheOptions {
  /** Finished reads kept (the least recently used one goes first). Default 10000. */
  maxEntries?: number;
  /** An evidence.jsonl above this size is not read. Default MAX_EVIDENCE_BYTES. */
  maxBytes?: number;
  /** For tests: replaces the reader. */
  reader?: typeof readEvidenceEvents;
  /**
   * How long the answer of the file check (stream, manifest, incomplete marker) of one run folder is kept, in ms.
   * Default 0: every call looks again. A server with thousands of runs sets a few seconds, so a request does not
   * look at every run folder (#934). A manifest or marker then shows up at most this long late.
   */
  freshTtlMs?: number;
  /**
   * A longer `freshTtlMs` for a run that ended at least `settledAfterMs` ago: its files practically never change any more.
   * It holds only while the run's `updatedAt` stays the same. Both must be set, else `freshTtlMs` counts for every run.
   */
  settledTtlMs?: number;
  settledAfterMs?: number;
  /** A read or file check that has not answered after this long is stopped and the run counts as unreadable. Default 30000. */
  readDeadlineMs?: number;
  /** A read that did not succeed is tried again after this long, doubling on each failure up to `retryMaxMs`. Default 30000. */
  retryBaseMs?: number;
  /** Default 1800000 (30 minutes). */
  retryMaxMs?: number;
  /** For tests: the clock of the retry times. Default Date.now. */
  clock?: () => number;
}

interface DoneEntry { updatedAt: string; runId: string; facts: OutcomeFacts; failures: number; retryAt?: number }
const UNREADABLE: OutcomeFacts["evidence"] = { stream: true, read: false, manifest: false, incomplete: false };

/** A positive number of milliseconds, else 0 (not set). */
const millis = (n: number | undefined): number => (Number.isFinite(n) && (n as number) > 0 ? (n as number) : 0);

// The facts are small. A server with thousands of runs in the outcome window must not evict them on every call (#934).
const MAX_ENTRIES = 10_000;

/**
 * The facts of settled runs. evidence.jsonl is read at most once per run folder, run id and `updatedAt`; calls that
 * come while a read is running share it. The files that show up later (manifest, incomplete marker, the stream itself)
 * are checked again on every call. The cache keeps the small facts, never the events.
 */
export class OutcomeFactsCache {
  private done = new Map<string, DoneEntry>();
  /** Unsettled reads per run folder (a read past its deadline still counts until it settles). */
  private busy = new Map<string, number>();
  /** Run folders whose file check did not answer in time and has not settled yet. */
  private metaStalled = new Set<string>();
  private readonly readDeadlineMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly clock: () => number;
  /** Reads in progress, by run folder, run id and updatedAt. Not touched by the eviction of finished entries. */
  private inflight = new Map<string, Promise<OutcomeFacts>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly reader: typeof readEvidenceEvents;
  private readonly freshTtlMs: number;
  private readonly settledTtlMs: number;
  private readonly settledAfterMs: number;
  /** The last file check of each run folder, kept for `freshTtlMs` (or `settledTtlMs`). */
  private checked = new Map<string, { at: number; updatedAt: string; files: Awaited<ReturnType<typeof evidenceFiles>> }>();

  constructor(opts: OutcomeFactsCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? MAX_ENTRIES));
    this.maxBytes = opts.maxBytes ?? MAX_EVIDENCE_BYTES;
    this.reader = opts.reader ?? readEvidenceEvents;
    this.freshTtlMs = millis(opts.freshTtlMs);
    this.settledAfterMs = millis(opts.settledAfterMs);
    this.settledTtlMs = this.settledAfterMs ? millis(opts.settledTtlMs) : 0;
    this.readDeadlineMs = millis(opts.readDeadlineMs) || 30_000;
    this.retryBaseMs = millis(opts.retryBaseMs) || 30_000;
    this.retryMaxMs = Math.max(this.retryBaseMs, millis(opts.retryMaxMs) || 1_800_000);
    this.clock = opts.clock ?? Date.now;
  }

  /** Drops the kept file checks, so the next call looks at every run folder again (before a decision). */
  forgetFileChecks(): void {
    this.checked.clear();
  }

  /** The evidence files of a run folder: looked at again unless a young enough check of this `updatedAt` is kept. */
  private async filesOf(runDir: string, updatedAt: string, endedAgoMs: number): Promise<Awaited<ReturnType<typeof evidenceFiles>>> {
    const settled = this.settledTtlMs > 0 && endedAgoMs >= this.settledAfterMs;
    const ttl = settled ? this.settledTtlMs : this.freshTtlMs;
    if (ttl <= 0) return evidenceFiles(runDir);
    const kept = this.checked.get(runDir);
    const now = Date.now();
    if (kept && kept.updatedAt === updatedAt && now - kept.at < ttl) return kept.files;
    const files = await evidenceFiles(runDir);
    this.checked.delete(runDir);
    this.checked.set(runDir, { at: now, updatedAt, files });
    while (this.checked.size > this.maxEntries) this.checked.delete(this.checked.keys().next().value as string);
    return files;
  }

  /** undefined: not an object, no runDir, not ended, not settled (now − finishedAt < SETTLE_MS) or no updatedAt. Never throws. */
  async get(run: RunSummary, updatedAt: string | undefined, now: Date): Promise<OutcomeFacts | undefined> {
    try {
      if (!run || typeof run !== "object" || typeof run.runDir !== "string" || !run.runDir || typeof run.runId !== "string") return undefined;
      if (!(TERMINAL_RUN_STATUSES as readonly string[]).includes(run.status)) return undefined;
      const finished = stamp(run.finishedAt);
      if (!Number.isFinite(finished) || now.getTime() - finished < SETTLE_MS || typeof updatedAt !== "string") return undefined;
      const hit = this.done.get(run.runDir);
      const same = hit !== undefined && hit.updatedAt === updatedAt && hit.runId === run.runId;
      let facts: OutcomeFacts;
      if (same && (hit.retryAt === undefined || this.clock() < hit.retryAt)) {
        this.done.delete(run.runDir); // most recently used goes last
        this.done.set(run.runDir, hit);
        facts = hit.facts;
      } else {
        const key = `${run.runDir}\0${run.runId}\0${updatedAt}`;
        let pending = this.inflight.get(key);
        if (!pending) {
          if ((this.busy.get(run.runDir) ?? 0) > 0) {
            // a read of this folder has not settled yet (it may be stalled): no second one
            facts = same ? hit.facts : outcomeFactsOf(run, [], UNREADABLE);
            return await this.withFiles(run, updatedAt, now, finished, facts);
          }
          pending = this.read(run, updatedAt, key, same ? hit.failures : 0);
          this.inflight.set(key, pending); // set before the first await of anyone else: concurrent calls share it
        }
        facts = await pending;
      }
      return await this.withFiles(run, updatedAt, now, finished, facts);
    } catch {
      return undefined;
    }
  }

  /** The facts with the file check of the folder; when the check stalls past the deadline, the run counts as unreadable. */
  private async withFiles(run: RunSummary, updatedAt: string, now: Date, finished: number, facts: OutcomeFacts): Promise<OutcomeFacts> {
    const dir = run.runDir;
    let fresh: Awaited<ReturnType<typeof evidenceFiles>> | "timeout" = "timeout";
    if (!this.metaStalled.has(dir)) {
      const check = this.filesOf(dir, updatedAt, now.getTime() - finished);
      const got = await this.within(check, this.readDeadlineMs);
      if (got === "timeout") {
        this.metaStalled.add(dir);
        check.then(() => void this.metaStalled.delete(dir), () => void this.metaStalled.delete(dir));
      } else {
        fresh = got.value;
      }
    }
    if (fresh === "timeout") return { ...facts, evidence: { stream: facts.evidence.stream, read: false, manifest: false, incomplete: false } };
    return { ...facts, evidence: { stream: fresh.stream, read: fresh.stream && facts.evidence.read, manifest: fresh.manifest, incomplete: fresh.incomplete } };
  }

  /** The value of `p`, or "timeout" when it does not settle in `ms`. The timer is cleared and never keeps the process alive. */
  private async within<T>(p: Promise<T>, ms: number): Promise<{ value: T } | "timeout"> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p.then((value) => ({ value })),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), ms);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private read(run: RunSummary, updatedAt: string, key: string, failures: number): Promise<OutcomeFacts> {
    const events: EvidenceEvent[] = [];
    const stats = { skipped: 0 };
    const abort = new AbortController();
    let open = true;
    const dir = run.runDir;
    this.busy.set(dir, (this.busy.get(dir) ?? 0) + 1);
    // The folder stays busy until the reader really settles, also after the deadline.
    const reading: Promise<EvidenceReadStatus> = (async () => this.reader(dir, run.runId, (e) => void (open && events.push(e)), this.maxBytes, stats, abort.signal))()
      .catch((): EvidenceReadStatus => "refused")
      .finally(() => {
        const left = (this.busy.get(dir) ?? 1) - 1;
        if (left > 0) this.busy.set(dir, left);
        else this.busy.delete(dir);
      });
    return (async () => {
      try {
        const got = await this.within(reading, this.readDeadlineMs);
        if (got === "timeout") {
          open = false;
          abort.abort();
        }
        const status: EvidenceReadStatus | "timeout" = got === "timeout" ? "timeout" : got.value;
        const ok = status === "read";
        // events of a failed read are dropped: they would stand for the whole run
        const facts = outcomeFactsOf(run, ok ? events : [], { stream: status !== "missing", read: ok, manifest: false, incomplete: false }, ok ? stats.skipped : 0);
        const entry: DoneEntry = { updatedAt, runId: run.runId, facts, failures: ok ? 0 : failures + 1 };
        if (!ok) entry.retryAt = this.clock() + Math.min(this.retryBaseMs * 2 ** Math.min(failures, 20), this.retryMaxMs);
        this.done.delete(dir);
        this.done.set(dir, entry);
        while (this.done.size > this.maxEntries) this.done.delete(this.done.keys().next().value as string);
        return facts;
      } finally {
        this.inflight.delete(key);
      }
    })();
  }

  /** Facts by runId, one run after the other, yielding every 10 reads. Never throws. */
  async collect(runs: readonly RunSummary[], updatedAt: ReadonlyMap<string, string>, now: Date): Promise<Map<string, OutcomeFacts>> {
    const out = new Map<string, OutcomeFacts>();
    try {
      const list = Array.isArray(runs) ? runs : [];
      // Batches of 20 are checked side by side (each one waits on the disk), with a turn of the event loop between batches.
      for (let i = 0; i < list.length; i += 20) {
        if (i > 0) await nap();
        const batch = list.slice(i, i + 20);
        const got = await Promise.all(batch.map((run) => this.get(run, run && typeof run.runDir === "string" ? updatedAt.get(run.runDir) : undefined, now)));
        batch.forEach((run, k) => {
          const facts = got[k];
          if (facts) out.set(run.runId, facts);
        });
      }
    } catch {
      // what was collected stays
    }
    return out;
  }
}
