// What the Foundry repairs by itself when a dependency of runs is down (#1599), and the one notice for each time one goes
// down. The repair list is fixed: start the installed container service, wait a bounded time and check again, then stop the
// Foundry's own stale run containers. Docker is never started. Nothing here throws into the health check.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { containersDaemonInstalled, startContainersDaemon } from "../containers/daemon.js";
import { removeRunContainerFolder, type ContainerClient } from "../containers/run-steps.js";
import { RunHeldError, RunStateBusyError, takeRunDriver, type RunDriver } from "../engine/run-driver.js";
import { loadRun, type RunBrief, type RunStatus } from "../engine/state.js";
import { dependencyAlert, type Alert, type RepairOutcome } from "../reliability/alerts.js";
import { macHost, replaceFile, type ServiceHost } from "../service.js";
import type { DependencyEntry, DependencyId, DependencyState } from "./dependencies.js";

/** The longest the repair waits for a started service, in elapsed time: longer than one health request (35 s). */
export const REPAIR_WAIT_MS = 40_000;
export const REPAIR_POLL_MS = 2_000;
/** The most stale run containers one repair stops. */
export const STALE_MAX = 20;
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
  staleRuns: () => Promise<StaleRun[]>;
  busy: (runId: string) => boolean;
  client: () => ContainerClient;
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

const hasContainerFolder = (runDir: string): boolean => existsSync(join(runDir, "container"));

/** Runs that are over, are not active and still have a container folder. */
export function staleRunContainers(briefs: readonly RunBrief[], o: { busy: (runId: string) => boolean; hasFolder?: (runDir: string) => boolean; max?: number }): StaleRun[] {
  const hasFolder = o.hasFolder ?? hasContainerFolder;
  const found: StaleRun[] = [];
  for (const b of briefs) {
    if (found.length >= (o.max ?? STALE_MAX)) break;
    if (!STALE_STATUS.has(b.status) || o.busy(b.runId) || !hasFolder(b.runDir)) continue;
    found.push({ runId: b.runId, dirName: b.dirName, runDir: b.runDir });
  }
  return found;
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
}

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
    } catch (e) {
      this.line(`✘ the self-repair could not look at the health check: ${message(e)}`);
    }
  }

  /** A down period is open: a check is worth making to see it end. */
  hasOpen(): boolean {
    return (this.periods?.size ?? 0) > 0;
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
      replaceFile(this.o.periodsFile, JSON.stringify({ version: 1, open: Object.fromEntries(periods) }));
      this.unsaved = false;
    } catch (e) {
      this.unsaved = true;
      this.line(`✘ ${PERIODS_FILE} could not be written, so no notice is sent yet: ${message(e)}`);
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
    const run = this.repair(since, attempt);
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
  }

  /** Never rejects. */
  private async repair(since: string, attempt: Attempt): Promise<void> {
    try {
      // the caller of observe goes on first
      await Promise.resolve();
      const did = await this.startAndWait();
      if (this.closing.signal.aborted) return;
      if (did === "back") {
        this.line("✔ the run container service answers again");
        await this.cleanStale();
        return;
      }
      attempt.did = did;
      const entry = this.last.get("container-service");
      // a period that ended meanwhile is not told any more
      if (entry && this.periods?.get("container-service") === since) this.tell(entry, since, did);
    } catch (e) {
      this.line(`✘ the repair of the run container service failed: ${message(e)}`);
    }
  }

  private async startAndWait(): Promise<RepairOutcome | "back"> {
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

  private async cleanStale(): Promise<void> {
    const runs = await this.o.staleRuns();
    for (const run of runs.slice(0, STALE_MAX)) {
      if (this.closing.signal.aborted) return;
      try {
        await this.cleanOne(run);
      } catch (e) {
        this.line(`✘ the run container of run ${run.dirName} could not be cleaned up: ${message(e)}`);
      }
    }
  }

  /** Stops the container of one ended run while holding its driver lock, so no resume starts in between. */
  private async cleanOne(run: StaleRun): Promise<void> {
    if (this.o.busy(run.runId)) return;
    let driver: RunDriver;
    try {
      driver = takeRunDriver(run.runDir, 0);
    } catch (e) {
      if (!(e instanceof RunHeldError || e instanceof RunStateBusyError)) throw e;
      this.line(`the run container of run ${run.dirName} is left: ${message(e)}`);
      return;
    }
    try {
      if (this.o.busy(run.runId)) return;
      const s = loadRun(this.o.runsDir, run.dirName);
      if (!s || !STALE_STATUS.has(s.status) || s.containerStep || !hasContainerFolder(run.runDir)) return;
      const { signal } = this.closing;
      const r = await this.o.client().request({ op: "stop", runId: run.runId }, { signal });
      if (signal.aborted) return;
      if (!r.ok) {
        this.line(`✘ the stale run container of run ${run.dirName} could not be stopped: ${r.error}`);
        return;
      }
      removeRunContainerFolder(run.runDir);
      this.line(`removed the stale run container of run ${run.dirName}`);
    } finally {
      driver.release(0);
    }
  }
}
