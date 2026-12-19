// What the Foundry repairs by itself when a dependency of runs is down (#1599), and the one notice for each time one goes
// down. The repair list is fixed: start the installed container service, wait a bounded time and check again, then stop the
// Foundry's own stale run containers. Docker is never started. Nothing here throws into the health check.
// The clean-up is saved as unfinished (#1611): later checks go on with it in batches, also after a restart.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { containersDaemonInstalled, startContainersDaemon } from "../containers/daemon.js";
import { hasRunContainerFolder, removeRunContainerFolder, type ContainerClient } from "../containers/run-steps.js";
import { RunHeldError, RunStateBusyError, takeRunDriver, type RunDriver } from "../engine/run-driver.js";
import type { RunIndex } from "../engine/run-index.js";
import { loadRun, type RunBrief, type RunStatus } from "../engine/state.js";
import { dependencyAlert, type Alert, type RepairOutcome } from "../reliability/alerts.js";
import { macHost, replaceFile, type ServiceHost } from "../service.js";
import type { DependencyEntry, DependencyId, DependencyState } from "./dependencies.js";

/** The longest the repair waits for a started service, in elapsed time: longer than one health request (35 s). */
export const REPAIR_WAIT_MS = 40_000;
export const REPAIR_POLL_MS = 2_000;
/** The most stale run containers one batch of the clean-up stops. */
export const STALE_MAX = 20;
/** The longest the clean-up waits for the list of stale runs; a longer wait is tried again later (#1611). */
export const LIST_WAIT_MS = 30_000;
/** The least wait before the clean-up tries again what it had to leave, or a failed listing. */
export const CLEANUP_RETRY_MS = 5 * 60_000;
export const PERIODS_FILE = "dependency-notices.json";

/** `stopped` and `waiting` runs may hold a kept step (#1467): they are never stale. */
const STALE_STATUS: ReadonlySet<RunStatus> = new Set<RunStatus>(["succeeded", "failed", "cancelled"]);
const IDS: readonly DependencyId[] = ["container-service", "docker", "claude-sign-in", "codex-sign-in", "gh-sign-in", "disk"];
const CONTAINER_IDS: readonly DependencyId[] = ["container-service", "docker"];

/** How the repair reaches the installed container service. */
export interface ServiceControl {
  /** The service runs outside this server (`SCF_CONTAINERS_URL`): it is never started here. */
  remote: boolean;
  installed(): boolean;
  /** Starts the service without blocking; returns the command it ran. */
  start(signal: AbortSignal): Promise<string>;
}

export interface StaleRun {
  runId: string;
  dirName: string;
  runDir: string;
}

export interface RepairOptions {
  periodsFile: string;
  runsDir: string;
  service: ServiceControl;
  containersOn: () => boolean;
  /** Asks the container service again; its state now. */
  recheck: () => Promise<DependencyState | undefined>;
  /** The next stale runs, without those in `skip`. Rejects when the list would not be complete. */
  staleRuns: (skip: ReadonlySet<string>) => Promise<StaleRun[]>;
  busy: (runId: string) => boolean;
  client: () => ContainerClient;
  /** Removes the exchange folders of a run; only tests change it. */
  removeFolders?: (runDir: string) => void;
  notify: (alerts: Alert[]) => Promise<unknown>;
  log: (line: string) => void;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
}

export function containerServiceControl(o: { env: NodeJS.ProcessEnv; host?: ServiceHost }): ServiceControl {
  const remote = !!o.env.SCF_CONTAINERS_URL;
  const host = o.host ?? macHost();
  return {
    remote,
    installed: () => !remote && containersDaemonInstalled(host),
    start: (signal) => startContainersDaemon(host, signal),
  };
}

/** Runs that are over and still have a container folder (`container` or `container-github`). A busy one is listed too: the clean-up leaves it for later. */
export function staleRunContainers(briefs: readonly RunBrief[], o: { skip?: ReadonlySet<string>; hasFolder?: (runDir: string) => boolean; max?: number }): StaleRun[] {
  const hasFolder = o.hasFolder ?? hasRunContainerFolder;
  const found: StaleRun[] = [];
  for (const b of briefs) {
    if (found.length >= (o.max ?? STALE_MAX)) break;
    if (!STALE_STATUS.has(b.status) || o.skip?.has(b.runId) || !hasFolder(b.runDir)) continue;
    found.push({ runId: b.runId, dirName: b.dirName, runDir: b.runDir });
  }
  return found;
}

/** The stale runs of the run index. An index that is not complete rejects: a short list would end the clean-up too early. */
export async function indexedStaleRuns(index: Pick<RunIndex, "whenReady" | "ready" | "readAll" | "unreadRuns" | "briefs">, skip: ReadonlySet<string>): Promise<StaleRun[]> {
  await index.whenReady();
  if (!index.ready) throw new Error("the run index is not complete yet");
  if (!index.readAll) {
    const first = index.unreadRuns[0];
    throw new Error(`${first ? `the run file of run ${first}` : "a run file"} could not be read, so the list is not complete`);
  }
  return staleRunContainers(index.briefs(), { skip });
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((done) => {
    if (signal.aborted) return done();
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      done();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { once: true });
  });

/** What the repair of one down period came to; `did` is unset while it runs and when the service came back. */
interface Attempt {
  did?: RepairOutcome;
  /** This attempt counts in `starting`. */
  marked?: boolean;
}

/** `gone`: not stale any more. `later`: still to do. */
type CleanResult = "stopped" | "gone" | "later";

export class DependencyRepair {
  /** Since when each dependency is down. Loaded at the first look. */
  private periods?: Map<DependencyId, string>;
  private unsaved = false;
  /** By `since` of the container service: one repair for each down period. */
  private readonly attempts = new Map<string, Attempt>();
  private readonly running = new Set<Promise<void>>();
  private readonly closing = new AbortController();
  /** The newest entry of each dependency: a full check and a container check each bring only some of them. */
  private readonly last = new Map<DependencyId, DependencyEntry>();
  /** A repair brought the service back and stale run containers may be left. Saved with the periods. */
  private cleanupPending = false;
  /** Starts of the service without a result yet: the clean-up is saved for them too, so a restart keeps it (#1624). */
  private starting = 0;
  /** Runs found to be no longer stale. */
  private readonly settled = new Set<string>();
  /** Runs left for the next round: each round tries every stale run once, so one that stays cannot block the others. */
  private readonly deferred = new Set<string>();
  /** The batch that runs now. */
  private cleaning?: Promise<void>;
  private cleanupAfter = 0;

  constructor(private readonly o: RepairOptions) {}

  /** Takes what a health check found. Returns at once and never throws. */
  observe(entries: readonly DependencyEntry[]): void {
    try {
      if (this.closing.signal.aborted) return;
      for (const e of entries) this.last.set(e.id, e);
      const periods = this.load();
      this.track(entries, periods);
      for (const e of entries) {
        const since = e.state === "down" ? periods.get(e.id) : undefined;
        if (since === undefined) continue;
        if (e.id === "container-service") this.repairOrTell(e, since);
        else this.tell(e, since);
      }
      this.resumeCleanup(entries);
    } catch (e) {
      this.line(`✘ the self-repair could not look at the health check: ${message(e)}`);
    }
  }

  /** A down period or a clean-up is open: a check is worth making to see it end. */
  hasOpen(): boolean {
    return (this.periods?.size ?? 0) > 0 || this.cleanupPending;
  }

  /** Waits for the repairs that are running. */
  async idle(): Promise<void> {
    await Promise.allSettled(this.running);
  }

  /** Ends what is running. No service is started, no request made and no notice sent after this. */
  close(): void {
    this.closing.abort();
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private line(text: string): void {
    try {
      this.o.log(`[self-repair] ${text}`);
    } catch {
      // a lost log line changes nothing about the repair
    }
  }

  private load(): Map<DependencyId, string> {
    if (this.periods) return this.periods;
    const periods = new Map<DependencyId, string>();
    try {
      const j: unknown = JSON.parse(readFileSync(this.o.periodsFile, "utf8"));
      const open = typeof j === "object" && j !== null && "version" in j && j.version === 1 && "open" in j ? j.open : undefined;
      this.cleanupPending = open !== undefined && typeof j === "object" && j !== null && "cleanup" in j && j.cleanup === true;
      if (typeof open === "object" && open !== null) {
        for (const [k, v] of Object.entries(open)) {
          const id = IDS.find((i) => i === k);
          if (id && typeof v === "string" && !Number.isNaN(Date.parse(v))) periods.set(id, v);
        }
      }
    } catch {
      // no file yet, or a damaged one: no period is open
    }
    this.periods = periods;
    return periods;
  }

  /** Opens and closes the down periods, and saves them before anything is told. `unknown` changes nothing. */
  private track(entries: readonly DependencyEntry[], periods: Map<DependencyId, string>): void {
    let changed = false;
    if (!this.o.containersOn()) {
      for (const id of CONTAINER_IDS) changed = periods.delete(id) || changed;
    }
    for (const e of entries) {
      if (e.state === "ok") changed = periods.delete(e.id) || changed;
      else if (e.state === "down" && !periods.has(e.id)) {
        periods.set(e.id, this.now().toISOString());
        changed = true;
      }
    }
    if (changed || this.unsaved) this.save(periods);
  }

  private save(periods: ReadonlyMap<DependencyId, string>): void {
    try {
      mkdirSync(dirname(this.o.periodsFile), { recursive: true });
      replaceFile(this.o.periodsFile, JSON.stringify({ version: 1, open: Object.fromEntries(periods), ...(this.cleanupPending || this.starting > 0 ? { cleanup: true } : {}) }));
      this.unsaved = false;
    } catch (e) {
      this.unsaved = true;
      this.line(`✘ ${PERIODS_FILE} could not be written, so no notice is sent, no service started and no run container stopped yet: ${message(e)}`);
    }
  }

  private tell(e: DependencyEntry, since: string, did?: RepairOutcome): void {
    // without a saved period a restart would tell the same outage again: better silent than twice
    if (this.unsaved || this.closing.signal.aborted) return;
    const alert = dependencyAlert({ id: e.id, name: e.name, reason: e.reason, since, ...(e.fix ? { fix: e.fix } : {}), ...(did ? { did } : {}) });
    // No in-memory "already sent" set: sendAlerts claims the key in the record synchronously before anything is sent, so a
    // key is sent once, and a key whose record could not be written is tried again at the next check.
    void this.send(alert);
  }

  private async send(alert: Alert): Promise<void> {
    try {
      await this.o.notify([alert]);
    } catch (e) {
      this.line(`✘ the notice could not be sent: ${message(e)}`);
    }
  }

  private repairOrTell(e: DependencyEntry, since: string): void {
    const known = this.attempts.get(since);
    if (known) {
      // the outcome of an earlier repair whose notice could not go out yet
      if (known.did) this.tell(e, since, known.did);
      return;
    }
    const attempt: Attempt = {};
    this.attempts.set(since, attempt);
    this.keep(this.repair(since, attempt));
  }

  /** Lets idle() wait for it. */
  private keep(run: Promise<void>): void {
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
  }

  /** Never rejects. */
  private async repair(since: string, attempt: Attempt): Promise<void> {
    try {
      // the caller of observe goes on first
      await Promise.resolve();
      const did = await this.startAndWait(attempt);
      // closed: the saved mark stays for the next server
      if (this.closing.signal.aborted) return;
      if (did === "unsaved") {
        // nothing was started: the next check tries again
        this.attempts.delete(since);
        return;
      }
      if (did === "back") {
        this.line("✔ the run container service answers again");
        this.cleanupPending = true;
        this.deferred.clear();
        this.cleanupAfter = 0;
        this.unmark(attempt);
        this.save(this.load());
        await this.clean();
        return;
      }
      if (this.unmark(attempt)) this.save(this.load());
      attempt.did = did;
      const entry = this.last.get("container-service");
      // a period that ended meanwhile is not told any more
      if (entry && this.periods?.get("container-service") === since) this.tell(entry, since, did);
    } catch (e) {
      this.line(`✘ the repair of the run container service failed: ${message(e)}`);
    } finally {
      // in memory only: after a close the file keeps the mark
      this.unmark(attempt);
    }
  }

  private unmark(attempt: Attempt): boolean {
    if (!attempt.marked) return false;
    attempt.marked = false;
    this.starting--;
    return true;
  }

  /** `unsaved`: the clean-up could not be saved, so the service was not started. */
  private async startAndWait(attempt: Attempt): Promise<RepairOutcome | "back" | "unsaved"> {
    const { service } = this.o;
    const { signal } = this.closing;
    if (service.remote) {
      this.line("the run container service runs outside this server: it is not started");
      return "remote";
    }
    if (!service.installed()) {
      this.line("the run container service is not installed: it is not started");
      return "not-installed";
    }
    if (signal.aborted) return "start-failed";
    this.starting++;
    attempt.marked = true;
    this.save(this.load());
    if (this.unsaved) {
      this.line("the run container service is not started before the clean-up is saved");
      return "unsaved";
    }
    this.line("starting the installed run container service");
    try {
      this.line(`ran: ${await service.start(signal)}`);
    } catch (e) {
      this.line(`✘ the run container service could not be started: ${message(e)}`);
      return "start-failed";
    }
    if (await this.answersInTime()) return "back";
    if (!signal.aborted) this.line(`✘ the run container service still does not answer after ${(this.o.waitMs ?? REPAIR_WAIT_MS) / 1000} s`);
    return "still-down";
  }

  /** Checks again until the service answers, for at most the wait of elapsed time, the time of the requests included. */
  private async answersInTime(): Promise<boolean> {
    const { signal } = this.closing;
    const sleep = this.o.sleep ?? pause;
    const deadline = this.now().getTime() + (this.o.waitMs ?? REPAIR_WAIT_MS);
    let left = deadline - this.now().getTime();
    while (left > 0 && !signal.aborted) {
      await sleep(Math.min(this.o.pollMs ?? REPAIR_POLL_MS, left), signal);
      left = deadline - this.now().getTime();
      if (left <= 0 || signal.aborted) break;
      if ((await this.recheckWithin(left)) === "ok") return !signal.aborted;
      left = deadline - this.now().getTime();
    }
    return false;
  }

  /** One check, given up after `ms`; a late answer stays with the health cache. */
  private async recheckWithin(ms: number): Promise<DependencyState | undefined> {
    // ends the limit's timer: on an answer and on close (by hand: AbortSignal.any is newer than the oldest Node.js supported)
    const done = new AbortController();
    const end = (): void => done.abort();
    this.closing.signal.addEventListener("abort", end, { once: true });
    const limit = (this.o.sleep ?? pause)(ms, done.signal).then(() => undefined);
    try {
      return await Promise.race([this.o.recheck(), limit]);
    } catch (e) {
      this.line(`✘ the check of the run container service failed: ${message(e)}`);
      return undefined;
    } finally {
      this.closing.signal.removeEventListener("abort", end);
      end();
    }
  }

  /** Goes on with a clean-up that is not done, also one saved before a restart. */
  private resumeCleanup(entries: readonly DependencyEntry[]): void {
    if (!this.cleanupPending || this.unsaved || this.cleaning || this.closing.signal.aborted) return;
    if (!this.o.containersOn() || !entries.some((e) => e.id === "container-service" && e.state === "ok")) return;
    // a wait longer than the retry wait means the clock was set back: do not wait that out
    const wait = this.cleanupAfter - this.now().getTime();
    if (wait > 0 && wait <= CLEANUP_RETRY_MS) return;
    this.keep(this.clean());
  }

  /** One batch at a time. */
  private clean(): Promise<void> {
    this.cleaning ??= this.cleanBatch().finally(() => {
      this.cleaning = undefined;
    });
    return this.cleaning;
  }

  /** Stops at most STALE_MAX stale run containers; ends the clean-up when a round leaves none. Never rejects. */
  private async cleanBatch(): Promise<void> {
    // the caller goes on first
    await Promise.resolve();
    const { signal } = this.closing;
    // without the saved mark a restart would forget what is left
    if (signal.aborted || this.unsaved) return;
    let listed: StaleRun[] | undefined;
    try {
      listed = await this.listWithin(new Set([...this.settled, ...this.deferred]));
    } catch (e) {
      this.line(`✘ the stale run containers could not be listed: ${message(e)}`);
      this.cleanupAfter = this.now().getTime() + CLEANUP_RETRY_MS;
      return;
    }
    if (signal.aborted) return;
    if (!listed) {
      this.line(`✘ the stale run containers were not listed in ${LIST_WAIT_MS / 1000} s`);
      this.cleanupAfter = this.now().getTime() + CLEANUP_RETRY_MS;
      return;
    }
    const open = listed.filter((run) => !this.settled.has(run.runId) && !this.deferred.has(run.runId));
    for (const run of open.slice(0, STALE_MAX)) {
      if (signal.aborted) return;
      let result: CleanResult = "later";
      try {
        result = await this.cleanOne(run);
      } catch (e) {
        this.line(`✘ the run container of run ${run.dirName} could not be cleaned up: ${message(e)}`);
      }
      if (result === "later") this.deferred.add(run.runId);
      else if (result === "gone") this.settled.add(run.runId);
    }
    // a full batch: there may be more, for the next check
    if (signal.aborted || open.length >= STALE_MAX) return;
    if (this.deferred.size) {
      this.deferred.clear();
      this.cleanupAfter = this.now().getTime() + CLEANUP_RETRY_MS;
      return;
    }
    this.cleanupPending = false;
    this.settled.clear();
    this.save(this.load());
    this.line("✔ the clean-up of stale run containers is done");
  }

  /** The stale runs, or undefined when the list is not there in time or the repair closes first. Never waits longer. */
  private async listWithin(skip: ReadonlySet<string>): Promise<StaleRun[] | undefined> {
    const { signal } = this.closing;
    // ends the limit's timer: on an answer and on close (the same way as recheckWithin)
    const done = new AbortController();
    const end = (): void => done.abort();
    signal.addEventListener("abort", end, { once: true });
    const limit = (this.o.sleep ?? pause)(LIST_WAIT_MS, done.signal).then(() => undefined);
    try {
      return await Promise.race([this.o.staleRuns(skip), limit]);
    } finally {
      signal.removeEventListener("abort", end);
      end();
    }
  }

  /** Stops the container of one ended run while holding its driver lock, so no resume starts in between. */
  private async cleanOne(run: StaleRun): Promise<CleanResult> {
    if (this.o.busy(run.runId)) return "later";
    let driver: RunDriver;
    try {
      driver = takeRunDriver(run.runDir, 0);
    } catch (e) {
      if (!(e instanceof RunHeldError || e instanceof RunStateBusyError)) throw e;
      this.line(`the run container of run ${run.dirName} is left: ${message(e)}`);
      return "later";
    }
    try {
      if (this.o.busy(run.runId)) return "later";
      const s = loadRun(this.o.runsDir, run.dirName);
      if (!s || !STALE_STATUS.has(s.status) || s.containerStep || !hasRunContainerFolder(run.runDir)) return "gone";
      const { signal } = this.closing;
      const r = await this.o.client().request({ op: "stop", runId: run.runId }, { signal });
      if (signal.aborted) return "later";
      if (!r.ok) {
        this.line(`✘ the stale run container of run ${run.dirName} could not be stopped: ${r.error}`);
        return "later";
      }
      (this.o.removeFolders ?? removeRunContainerFolder)(run.runDir);
      if (hasRunContainerFolder(run.runDir)) {
        this.line(`✘ the container folders of run ${run.dirName} are still there`);
        return "later";
      }
      this.line(`removed the stale run container of run ${run.dirName}`);
      return "stopped";
    } finally {
      driver.release(0);
    }
  }
}
