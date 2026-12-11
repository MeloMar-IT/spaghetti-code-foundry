import { DETAIL_MAX, auditAction } from "../auth/audit.js";
import { memoryRestartRepair, recordRepair, safeRestartRepair } from "../monitor/repair-log.js";
import { confirmStart, type ConfirmOptions } from "../self-update-state.js";
import { inContainer } from "../platform/setup.js";
import { describeSettings } from "../settings/describe.js";
import { RESTART_CODE } from "../supervise.js";
import { HttpError, send } from "./http.js";
import { effectiveListen } from "./net.js";
import type { RestartState } from "./next.js";
import type { ApiContext, Route } from "./server.js";

export interface SettingsRestartOptions {
  /** True when no run is active (and nothing else keeps the server busy). */
  idle: () => boolean;
  drain: () => void;
  undrain: () => void;
  /** Another restart (new version, data folder) waits: it applies the settings too. */
  other: () => boolean;
  beforeExit: () => void;
  log: (m: string) => void;
  supervised?: () => boolean;
  /** True when a person has to restart the Foundry: a side-by-side start left it unable to restart by itself. */
  broken?: () => boolean;
  exit?: (code: number) => void;
  everyMs?: number;
}

/** The restart an admin asked for after a settings change: waits until no run is active, then exits for the supervisor. */
export class SettingsRestart {
  private since?: string;
  private timer?: NodeJS.Timeout;

  constructor(private o: SettingsRestartOptions) {}

  /** True when the server runs under the supervisor, which starts it again on exit code 75, and can still be restarted. */
  available(): boolean {
    return !this.broken() && (this.o.supervised ?? (() => process.env.FACTORY_SUPERVISED === "1"))();
  }

  broken(): boolean {
    return !!this.o.broken?.();
  }

  waiting(): { since: string } | undefined {
    return this.since === undefined ? undefined : { since: this.since };
  }

  /** "started" or "waiting": the restart waits now; "unsupervised" and "other": nothing changed. */
  request(): "started" | "waiting" | "unsupervised" | "other" {
    if (!this.available()) return "unsupervised";
    if (this.o.other()) return "other";
    if (this.since !== undefined) return "waiting";
    this.since = new Date().toISOString();
    this.o.drain();
    this.o.log("settings: restart asked for — no new runs start; restarting when the active runs are done");
    // the first check is one tick away, so the answer to the request is sent before any exit
    this.timer = setInterval(() => this.tick(), this.o.everyMs ?? 5_000);
    this.timer.unref();
    return "started";
  }

  /** False when no restart of its own waits (or another restart took over). */
  cancel(): boolean {
    if (this.since === undefined || this.o.other()) return false;
    this.clear();
    this.o.undrain();
    this.o.log("settings: restart cancelled — runs and watchers start again");
    return true;
  }

  /** Clears the timer (before the exit, in tests). */
  stop(): void {
    this.clear();
  }

  private clear() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.since = undefined;
  }

  private tick() {
    if (this.o.other()) {
      this.clear();
      this.o.log("settings: another restart waits and applies the changed settings too");
      return;
    }
    if (!this.o.idle()) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.o.log("settings: restarting for a changed setting");
    this.o.beforeExit();
    (this.o.exit ?? process.exit)(RESTART_CODE);
  }
}

/**
 * Right before the server exits to restart: one line in the repair log. Without `restart` it did not have to wait. With
 * `memory` (memory growth was seen) the line is that of the memory restart, so one restart gives one line.
 */
export function recordSafeRestart(restart: RestartState | undefined, memory?: { at: string; limit_mb: number }): void {
  recordRepair(memory ? memoryRestartRepair({ at: memory.at, limitMb: memory.limit_mb }) : safeRestartRepair(restart, new Date().toISOString()));
}

export function settingsRestartFor(ctx: ApiContext, o: Pick<SettingsRestartOptions, "idle" | "beforeExit" | "log" | "supervised" | "broken" | "exit" | "everyMs">): SettingsRestart {
  return new SettingsRestart({
    ...o,
    drain: () => {
      ctx.restart = { why: "settings", since: new Date().toISOString() };
      ctx.scheduler.drain(); // the watchers keep running; nothing they queue starts before the restart
    },
    undrain: () => {
      if (ctx.restart?.why !== "settings") return;
      ctx.restart = undefined;
      if (ctx.startHeld) return; // the new version's start is not confirmed: nothing starts yet
      if (ctx.exportHold?.active()) return; // an export holds the runs (#1098): its release starts work again
      ctx.scheduler.resume();
      if (ctx.opts.watchers !== false) ctx.watchers.sync();
    },
    other: () => !!ctx.restart && ctx.restart.why !== "settings",
  });
}

/**
 * The server goes on after a side-by-side start that failed (#1112): the restart that started it is off. With `updates`
 * false nothing restarts by itself any more, so a restart for a changed setting is cancelled too: it would hold the queue
 * until a person restarts the Foundry (#913). A moved data folder keeps its hold.
 */
export function stayAfterHandover(ctx: ApiContext, updates: boolean): void {
  if (ctx.restart?.why === "new_version" || ctx.restart?.why === "health") ctx.restart = undefined;
  if (!updates) ctx.settingsRestart?.cancel();
  if (!ctx.restart && !ctx.startHeld && !ctx.exportHold?.active()) ctx.scheduler.resume();
}

/** The line the server logs when it holds back a new version's work. */
export const START_HELD_LINE = "self-update: a new version starts — no runs and no watchers start until its start is confirmed";

/** Holds back all new work: no queued run and no watcher starts (active runs and the monitor go on). True when newly held. */
export function holdStart(ctx: ApiContext): boolean {
  if (ctx.startHeld) return false;
  ctx.startHeld = { since: new Date().toISOString() };
  ctx.scheduler.drain();
  if (ctx.opts.watchers !== false) ctx.watchers.stopAll(true);
  return true;
}

/** Ends the hold. A restart that waits keeps its drain. False when nothing was held. */
export function releaseStartHold(ctx: ApiContext): boolean {
  if (!ctx.startHeld) return false;
  ctx.startHeld = undefined;
  if (ctx.restart) return true;
  if (ctx.exportHold?.active()) return true; // the export's release starts work again
  ctx.scheduler.resume();
  if (ctx.opts.watchers !== false) ctx.watchers.sync();
  return true;
}

/**
 * confirmStart() under a guarding supervisor: the server holds its work as soon as the record shows an unconfirmed
 * install, and lets it go only when the start is confirmed or nothing is left to confirm. Time alone never does.
 */
export async function confirmHeldStart(ctx: ApiContext, url: string, options: Omit<ConfirmOptions, "waitForRecord" | "onPending" | "onCleared">): Promise<boolean> {
  const release = () => {
    if (releaseStartHold(ctx)) options.log("self-update: runs and watchers are no longer held");
  };
  const confirmed = await confirmStart(url, {
    ...options,
    waitForRecord: true,
    onPending: () => {
      if (holdStart(ctx)) options.log(START_HELD_LINE);
    },
    onCleared: release,
  });
  if (confirmed) release();
  return confirmed;
}

export interface RestartNeed { key: string; label: string; running: string; saved: string }

const show = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v) ?? "");

function valueAt(obj: unknown, key: string): unknown {
  let cur: any = obj;
  for (const part of key.split(".")) cur = cur?.[part];
  return cur;
}

/** The saved settings that apply only after a restart and differ from the running value. */
export function restartNeeded(ctx: ApiContext): RestartNeed[] {
  const out: RestartNeed[] = [];
  const saved = ctx.fileConfig();
  if (effectiveListen(saved.server.listen, inContainer()) !== ctx.listen) out.push({ key: "server.listen", label: "Listen on", running: ctx.listen, saved: saved.server.listen });
  if (ctx.started) {
    for (const s of describeSettings()) {
      if (s.effect !== "restart" || s.key === "server.listen") continue; // listen is compared with the running address above
      const running = valueAt(ctx.started, s.key);
      const now = valueAt(saved, s.key);
      if (JSON.stringify(running) !== JSON.stringify(now)) out.push({ key: s.key, label: s.label, running: show(running), saved: show(now) });
    }
  }
  return out;
}

export interface RestartView {
  needed: RestartNeed[];
  canRestart: boolean;
  manual?: string;
  waiting?: { why: RestartState["why"]; since: string; activeRuns: number; cancellable: boolean };
}

export function restartView(ctx: ApiContext): RestartView {
  const canRestart = !!ctx.settingsRestart?.available();
  const view: RestartView = { needed: restartNeeded(ctx), canRestart };
  if (!canRestart) {
    const why = ctx.settingsRestart?.broken() ? "a new version did not start and the recovery is incomplete" : "it runs without the supervisor, FACTORY_NO_SUPERVISE=1";
    view.manual = `This server cannot restart itself (${why}). Stop it and start it again with scf ui to use the new values.`;
  }
  if (ctx.restart) view.waiting = { why: ctx.restart.why, since: ctx.restart.since, activeRuns: ctx.scheduler.queue().active.length, cancellable: ctx.restart.why === "settings" };
  return view;
}

const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();

export const restartRoutes: Route = async (ctx, _req, res, seg, method, user) => {
  if (seg[0] !== "restart" || seg[1]) return false;
  if (method === "GET") return send(res, 200, restartView(ctx)), true;
  const sr = ctx.settingsRestart;
  const otherWaits = !!ctx.restart && ctx.restart.why !== "settings";
  const otherText = () => ctx.restart?.why === "health"
    ? "The server already waits to restart at a safe moment; that restart applies the settings too"
    : "The server already waits to restart on a new version or a moved data folder; that restart applies the settings too";
  if (method === "POST") {
    if (!sr?.available()) throw new HttpError(409, "This server cannot restart itself: stop it and start it again");
    if (otherWaits) throw new HttpError(409, otherText());
    const needed = restartNeeded(ctx);
    if (needed.length === 0 && !sr.waiting()) throw new HttpError(409, "No saved setting needs a restart");
    const r = sr.request();
    if (r === "unsupervised") throw new HttpError(409, "This server cannot restart itself: stop it and start it again");
    if (r === "other") throw new HttpError(409, otherText());
    if (r === "started") {
      const detail = clean(needed.map((n) => `${n.key}: ${n.running} -> ${n.saved}`).join("; ")).slice(0, DETAIL_MAX);
      auditAction(ctx.diagLog, user.id, "restart-request", "server", detail || undefined);
    }
    return send(res, 200, restartView(ctx)), true;
  }
  if (method === "DELETE") {
    if (!sr?.cancel()) {
      throw new HttpError(409, otherWaits ? "The restart for a new version or a moved data folder cannot be cancelled here" : "Nothing waits to restart");
    }
    auditAction(ctx.diagLog, user.id, "restart-cancel", "server");
    return send(res, 200, restartView(ctx)), true;
  }
  return false;
};
