/**
 * The export hold (#1098): `scf data export --out` drains a running Foundry before it writes the bundle. No new run
 * starts, the watchers and the monitor stop, running runs get a wait time and are then stopped so they can be resumed.
 * The hold is a lease: when nobody renews it, it ends by itself.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { auditAction } from "../auth/audit.js";
import { restartInterrupted } from "../engine/running.js";
import type { Scheduler } from "../queue/scheduler.js";
import { mustNotCut, uncuttableRuns, watcherResumes } from "../safe-restart.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext } from "./server.js";

export const EXPORT_LEASE_MS = 10 * 60_000;
export const EXPORT_WAIT_DEFAULT_MINUTES = 10;
export const EXPORT_WAIT_MAX_MINUTES = 1440;

export type HoldScheduler = Pick<Scheduler, "queue" | "currentStep" | "interrupt" | "retryResumes" | "get">;

export class ExportHoldRefused extends Error {}

export interface ExportHoldOptions {
  scheduler: HoldScheduler;
  /** Drain, and stop the watchers and the monitor. */
  hold: () => void;
  /** Start work again, unless another owner keeps the drain. */
  release: () => void;
  /** Why no hold may start now (a restart, a held start). */
  refused: () => string | undefined;
  /** True while a check of a stopped watcher or monitor still runs: it may still write. */
  busy: () => boolean;
  watcherResumes: (source: string | undefined) => boolean;
  audit: (by: string, action: "data-export-hold" | "data-export-release", detail: string) => void;
  log: (m: string) => void;
  pid?: number;
  now?: () => number;
  leaseMs?: number;
  everyMs?: number;
  newId?: () => string;
}

export interface HoldRun {
  runId: string;
  step?: string;
  uncuttable: boolean;
}

export interface HoldView {
  id: string;
  pid: number;
  since: string;
  until: string;
  waitUntil: string;
  waitMinutes: number;
  state: "waiting" | "stopping" | "ready";
  readyAt?: string;
  active: HoldRun[];
  /** Runs that ended on their own. Never also in `stopped`. */
  finished: string[];
  /** Runs the hold stopped: their resume is saved or left to their watcher; it happens after the hold. */
  stopped: string[];
}

interface Current {
  id: string;
  by: string;
  since: number;
  until: number;
  waitUntil: number;
  waitMinutes: number;
  state: HoldView["state"];
  readyAt?: number;
  /** Runs that were active and have not ended yet. */
  open: Set<string>;
  /** Runs this hold asked to stop. */
  asked: Set<string>;
  finished: string[];
  stopped: string[];
  timer?: NodeJS.Timeout;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class ExportHold {
  private current?: Current;
  private ticking = false;

  constructor(private o: ExportHoldOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private lease(): number {
    return this.o.leaseMs ?? EXPORT_LEASE_MS;
  }

  start(by: string, waitMinutes: number): HoldView {
    this.expire();
    const refused = this.o.refused();
    if (refused) throw new ExportHoldRefused(refused);
    if (this.current) throw new ExportHoldRefused(`another export holds the runs since ${iso(this.current.since)}`);
    const now = this.now();
    const c: Current = {
      id: (this.o.newId ?? randomUUID)(), by, since: now, until: now + this.lease(), waitUntil: now + waitMinutes * 60_000,
      waitMinutes, state: "waiting", open: new Set(), asked: new Set(), finished: [], stopped: [],
    };
    // set first: what `hold` calls already sees an active hold
    this.current = c;
    try {
      this.o.hold();
      for (const a of this.o.scheduler.queue().active) c.open.add(a.runId);
    } catch (e) {
      this.current = undefined;
      this.o.release();
      throw e;
    }
    // the lease is checked here too: a tick that waits for an interrupt must not delay the time limit
    c.timer = setInterval(() => {
      this.expire();
      void this.tick();
    }, this.o.everyMs ?? 2_000);
    c.timer.unref();
    this.o.audit(by, "data-export-hold", `wait ${waitMinutes} min; ${c.open.size} active runs`);
    this.o.log(`data: export hold — no new runs start; ${c.open.size} running runs have ${waitMinutes} minutes to finish`);
    void this.tick();
    return this.view()!;
  }

  renew(id: string): HoldView {
    this.expire();
    if (this.current?.id !== id) throw new ExportHoldRefused("this export hold has ended");
    this.current.until = this.now() + this.lease();
    return this.view()!;
  }

  view(): HoldView | undefined {
    const c = this.current;
    if (!c) return undefined;
    const active = this.o.scheduler.queue().active.map(({ runId }): HoldRun => {
      const step = this.o.scheduler.currentStep(runId);
      return { runId, ...(step ? { step } : {}), uncuttable: mustNotCut(step) };
    });
    return {
      id: c.id, pid: this.o.pid ?? process.pid, since: iso(c.since), until: iso(c.until), waitUntil: iso(c.waitUntil), waitMinutes: c.waitMinutes,
      state: c.state, ...(c.readyAt !== undefined ? { readyAt: iso(c.readyAt) } : {}), active, finished: [...c.finished], stopped: [...c.stopped],
    };
  }

  release(id: string, by: string): { released: boolean; finished: string[]; stopped: string[] } {
    this.expire();
    const c = this.current;
    if (c?.id !== id) return { released: false, finished: [], stopped: [] };
    this.reconcile(c);
    this.end(c, by, "by request");
    return { released: true, finished: [...c.finished], stopped: [...c.stopped] };
  }

  active(): boolean {
    return !!this.current;
  }

  /** One step of the drain. One at a time; never throws. */
  async tick(): Promise<void> {
    this.expire();
    if (this.ticking) return;
    this.ticking = true;
    try {
      const c = this.current;
      if (!c) return;
      const s = this.o.scheduler;
      this.reconcile(c);
      const active = s.queue().active.map((a) => a.runId);
      if (!active.length) {
        // retryResumes() comes last: it tries to save only when the rest is already true
        if (!this.o.busy() && s.retryResumes()) {
          c.state = "ready";
          c.readyAt ??= this.now();
        } else this.notReady(c, c.asked.size ? "stopping" : "waiting");
        return;
      }
      // right before the interrupt, with no await in between: no run can step into an uncuttable step unseen
      if (this.now() < c.waitUntil || uncuttableRuns(s).length) return this.notReady(c, "waiting");
      this.notReady(c, "stopping");
      for (const id of active) c.asked.add(id);
      await s.interrupt(active, undefined, { resume: (q) => !this.o.watcherResumes(q.source) });
      // the hold may have ended while the runs stopped: then nothing is changed
      if (this.current === c) this.reconcile(c);
    } catch (e) {
      this.o.log(`! data: export hold: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Clears the timer only (server close, tests). */
  stop(): void {
    clearInterval(this.current?.timer);
  }

  private notReady(c: Current, state: "waiting" | "stopping"): void {
    c.state = state;
    c.readyAt = undefined;
  }

  /** Sorts each run that has ended into `finished` or `stopped`, by how it really ended. */
  private reconcile(c: Current): void {
    const active = new Set(this.o.scheduler.queue().active.map((a) => a.runId));
    for (const id of active) c.open.add(id);
    for (const id of c.open) {
      if (active.has(id)) continue;
      c.open.delete(id);
      (c.asked.has(id) && this.wasInterrupted(id) ? c.stopped : c.finished).push(id);
    }
  }

  private wasInterrupted(runId: string): boolean {
    try {
      const run = this.o.scheduler.get(runId);
      return !run || run.status === "running" || restartInterrupted(run);
    } catch {
      return true; // it cannot be read: do not claim that it finished
    }
  }

  private expire(): void {
    const c = this.current;
    if (c && this.now() >= c.until) this.end(c, c.by, "time limit");
  }

  private end(c: Current, by: string, why: "by request" | "time limit"): void {
    clearInterval(c.timer);
    this.current = undefined;
    const counts = `${c.finished.length} finished, ${c.stopped.length} stopped`;
    try {
      this.o.release();
    } catch (e) {
      this.o.log(`! data: export hold: work could not be started again (${(e as Error).message})`);
    }
    this.o.audit(by, "data-export-release", `${why}; ${counts}`);
    this.o.log(`data: export hold ended (${why}) — ${counts}`);
  }
}

/** The one export hold of a server, made when it is first needed. */
export function exportHoldFor(ctx: ApiContext): ExportHold {
  const watchersOn = () => ctx.opts.watchers !== false;
  return (ctx.exportHold ??= new ExportHold({
    scheduler: ctx.scheduler,
    hold: () => {
      ctx.scheduler.drain();
      if (watchersOn()) ctx.watchers.stopAll();
    },
    release: () => {
      if (ctx.startHeld || ctx.stopping) return; // the held start owns the drain; a stopping server starts nothing
      if (!ctx.restart) ctx.scheduler.resume(); // a restart that waits keeps its drain
      if (watchersOn()) ctx.watchers.sync();
    },
    refused: () => {
      if (ctx.restart) return "a restart waits: export after the server restarted, or cancel the restart";
      if (ctx.startHeld) return "the start of a new version is held until it is confirmed: try again later";
      return undefined;
    },
    busy: () => watchersOn() && ctx.watchers.checksBusy(),
    watcherResumes: (source) => watchersOn() && watcherResumes(source, ctx.config().watchers),
    audit: (by, action, detail) => auditAction(ctx.diagLog, by, action, "data export", detail),
    log: (m) => (ctx.opts.log ?? console.log)(m),
  }));
}

const isHoldId = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= 100;

/** `GET`/`POST admin/data/export-hold` and `POST admin/data/export-release`. Answers hold run ids and a pid, never a path. */
export async function exportHoldRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string, user: { id: string }): Promise<boolean> {
  if (seg[2] === "export-hold" && method === "GET") return send(res, 200, { hold: ctx.exportHold?.view() ?? null }), true;
  if (method !== "POST") return false;
  const body: unknown = await readJson(req);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "the body must be an object");
  const { id, waitMinutes = EXPORT_WAIT_DEFAULT_MINUTES } = body as { id?: unknown; waitMinutes?: unknown };
  if (seg[2] === "export-release") {
    if (!isHoldId(id)) throw new HttpError(400, "id is required");
    return send(res, 200, exportHoldFor(ctx).release(id, user.id)), true;
  }
  if (id !== undefined && !isHoldId(id)) throw new HttpError(400, "id is not valid");
  if (id === undefined && !(typeof waitMinutes === "number" && Number.isFinite(waitMinutes) && waitMinutes >= 0 && waitMinutes <= EXPORT_WAIT_MAX_MINUTES)) {
    throw new HttpError(400, `waitMinutes must be a number from 0 to ${EXPORT_WAIT_MAX_MINUTES}`);
  }
  try {
    const hold = exportHoldFor(ctx);
    return send(res, 200, id !== undefined ? hold.renew(id) : hold.start(user.id, waitMinutes as number)), true;
  } catch (e) {
    if (e instanceof ExportHoldRefused) throw new HttpError(409, e.message);
    throw e;
  }
}
