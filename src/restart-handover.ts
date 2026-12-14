// The server side of a side-by-side start (#1112): instead of exiting for a new version, the server asks its supervisor
// to start that version next to it, and stops only when the new one is ready.
import { uncuttableRuns, type StepScheduler } from "./safe-restart.js";
import { RESTART_CODE } from "./supervise.js";

/** The part of `process` the handover uses. */
export interface HandoverProcess {
  send?: (message: object, handle?: undefined, options?: undefined, callback?: (e: Error | null) => void) => unknown;
  connected?: boolean;
  on(event: "message" | "disconnect", listener: (m?: unknown) => void): unknown;
  off(event: "message" | "disconnect", listener: (m?: unknown) => void): unknown;
}

export interface RestartHandoverOptions {
  /** The normal port of the server. */
  port: number;
  scheduler: StepScheduler;
  /** True for the source of a run that a watcher resumes. All other interrupted runs get a saved resume job. */
  watcherResumes: (source: string | undefined) => boolean;
  updaterBusy: () => boolean;
  /** Drains and stops the updater. Called before the supervisor is asked; must not wait for anything. */
  onOpen: () => void;
  /** The server goes on serving. `updates` false: the recovery is incomplete, so nothing more is installed. */
  onStay: (updates: boolean) => void;
  beforeExit: () => void;
  log: (m: string) => void;
  proc?: HandoverProcess;
  exit?: (code: number) => void;
  /** How long the supervisor has to answer (default 5 000). */
  answerMs?: number;
  /** How often the safe moment is looked for (default 1 000). */
  everyMs?: number;
}

export interface RestartHandover {
  /** Restarts for a new version. A second call while a handover is open does nothing. */
  restart(): void;
  open(): boolean;
  /** True while nothing else may restart the server: a handover is open, or one ended with an incomplete recovery. */
  held(): boolean;
  /** True after an incomplete recovery: a person has to restart the Foundry. */
  broken(): boolean;
  /** How many handovers ended with the server staying and updates on. */
  stays(): number;
}

export function createRestartHandover(o: RestartHandoverOptions): RestartHandover {
  const proc: HandoverProcess = o.proc ?? (process as HandoverProcess);
  let open = false;
  let broken = false;
  let stays = 0;
  let answered = false;
  let answer: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  /** Changes whenever the safe stop is armed or disarmed: a check that waited across that gives up. */
  let round = 0;
  let checking = false;

  const exit = () => {
    o.beforeExit();
    (o.exit ?? ((c: number) => process.exit(c)))(RESTART_CODE);
  };
  const disarm = () => {
    answered = true;
    round++;
    clearTimeout(answer);
    clearInterval(timer);
  };
  const send = (message: object, failed: () => void = () => {}) => {
    try {
      if (!proc.send || !proc.connected) return failed();
      proc.send(message, undefined, undefined, (e) => {
        if (e) failed();
      });
    } catch {
      failed();
    }
  };

  const check = async (mine: number): Promise<void> => {
    const s = o.scheduler;
    if (o.updaterBusy() || uncuttableRuns(s).length) return;
    // nothing is awaited between the step check and the abort, so no run can reach such a step in between
    const ids = s.queue().active.map((a) => a.runId);
    if (ids.length && !(await s.interrupt(ids, undefined, { resume: (q) => !o.watcherResumes(q.source) }))) return;
    // looked at again after the wait, with nothing awaited from here to the exit; a resume that is not saved waits
    if (mine !== round || !s.retryResumes() || o.updaterBusy() || s.queue().active.length) return;
    disarm();
    exit();
  };
  const stopSafely = () => {
    disarm();
    const mine = round;
    const tick = () => {
      if (checking || mine !== round) return;
      checking = true;
      void check(mine)
        .catch((e: unknown) => o.log(`self-update: the check for a safe moment failed (${e instanceof Error ? e.message : String(e)}); trying again`))
        .finally(() => (checking = false));
    };
    timer = setInterval(tick, o.everyMs ?? 1_000);
    timer.unref();
    tick();
  };

  const stay = (updates: boolean) => {
    disarm();
    open = false;
    proc.off("message", onMessage);
    proc.off("disconnect", onGone);
    if (updates) stays++;
    else broken = true;
    o.log(updates
      ? "self-update: the new version did not get ready; this server keeps running"
      : "self-update: the recovery is incomplete; this server keeps running, and nothing is installed or restarted by itself until you stop and start the Foundry");
    o.onStay(updates);
  };
  const onMessage = (m?: unknown) => {
    if (typeof m !== "object" || m === null || !("type" in m)) return;
    if (m.type === "warming" && !answered) {
      answered = true;
      clearTimeout(answer);
    } else if ((m.type === "restart" && !answered) || m.type === "stop") stopSafely();
    else if (m.type === "cancel") {
      disarm();
      send({ type: "cancelled" });
    } else if (m.type === "stay" && "updates" in m && typeof m.updates === "boolean") stay(m.updates);
  };
  const onGone = () => stay(false);

  return {
    restart: () => {
      if (open || broken) return;
      open = true;
      answered = false;
      o.onOpen();
      if (!proc.send || !proc.connected) return exit();
      proc.on("message", onMessage);
      proc.on("disconnect", onGone);
      answer = setTimeout(stopSafely, o.answerMs ?? 5_000);
      answer.unref();
      send({ type: "handover", port: o.port }, () => {
        disarm();
        exit();
      });
    },
    open: () => open,
    held: () => open || broken,
    broken: () => broken,
    stays: () => stays,
  };
}

/**
 * Loads every module the server would otherwise import later, so that a build that changes `dist/` while the server runs
 * cannot change its code. A test checks that the list is complete. Never throws.
 */
export async function pinLazyModules(log: (m: string) => void): Promise<void> {
  const modules = [
    () => import("./stories/local-binding.js"),
    () => import("./containers/images.js"),
    () => import("./skill-eval/score.js"),
    () => import("./promotion/gate.js"),
    () => import("./server/health.js"),
    () => import("./self-update-state.js"),
  ];
  for (const load of modules) {
    try {
      await load();
    } catch (e) {
      log(`a module could not be loaded early (${e instanceof Error ? e.message : String(e)})`);
    }
  }
}
