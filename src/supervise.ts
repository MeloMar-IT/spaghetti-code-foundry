import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Exit code a server uses to ask its supervisor for a restart (a new build is installed). */
export const RESTART_CODE = 75;

/** Exit code a handed-over supervisor uses to ask the original one for a fresh supervisor (its code changed again). */
export const RENEW_CODE = 76;

/**
 * The built files that make up the supervisor, with the code that starts it. A test checks that no import is missing.
 * `flow/load.js` is left out on purpose: it pulls in much of the server, so almost every update would count.
 */
export const SUPERVISOR_FILES: readonly string[] = [
  "supervisor-start.js", "supervise.js", "self-update-state.js", "self-update-claim.js", "self-update-tests.js", "steps/proc-tree.js", "steps/slot-waits.js",
  "home-migrate.js", "auth/repo-url.js", "ops/load.js",
];

/** The version of the supervisor's code in `distDir`: a hash over the contents of SUPERVISOR_FILES (a build changes mtimes, not this). */
export function supervisorCode(distDir: string): string {
  const hash = createHash("sha256");
  for (const name of SUPERVISOR_FILES) {
    let content: Buffer | undefined;
    try {
      content = readFileSync(join(distDir, name));
    } catch {
      // counts as missing
    }
    if (content) hash.update(`${name}\0`).update(content);
    else hash.update(`${name}\0missing`);
  }
  return hash.digest("hex").slice(0, 12);
}

/** Newest modification time of the built JavaScript (changes whenever `npm run build` runs). */
export function buildStamp(distDir: string): number {
  let newest = 0;
  for (const f of readdirSync(distDir, { recursive: true }) as string[]) {
    if (!f.endsWith(".js")) continue;
    try {
      newest = Math.max(newest, statSync(join(distDir, f)).mtimeMs);
    } catch {
      // removed while building
    }
  }
  return newest;
}

/** An install of a new version that the server has not confirmed yet (kept in `self-update.json`). */
export interface PendingUpdate { from: string; to: string; phase: "apply" | "installed"; stamp?: number }

/** How long a new version has to confirm it is healthy on a machine that is not loaded. */
export const HEALTH_MS = 180_000;
export const LOAD_STEP_MS = 30_000;
export const MAX_HEALTH_MS = 600_000;
/** The least time left to confirm once an unreadable record can be read again. */
export const GRACE_MS = 30_000;
/** How long a new version that reports progress may stay silent before it is stopped. */
export const STALL_MS = 90_000;

/** How long a new version may take to confirm its start: the base, plus a step for each unit of load per core above 1, at most `maxMs` (never less than the base). */
export function healthWaitMs(loadPerCore: number, o: { baseMs?: number; stepMs?: number; maxMs?: number } = {}): number {
  const base = o.baseMs ?? HEALTH_MS;
  if (!Number.isFinite(loadPerCore)) return base;
  return Math.round(Math.max(base, Math.min(o.maxMs ?? MAX_HEALTH_MS, base + Math.max(0, loadPerCore - 1) * (o.stepMs ?? LOAD_STEP_MS))));
}

/**
 * A message of a starting server: `{type:"beat"}` or `{type:"stage", stage}`. Anything else is undefined and counts for nothing.
 * Stages are checked by their form, not by a list, so a newer server works under an older supervisor.
 */
export function progressOf(m: unknown): { stage?: string } | undefined {
  if (typeof m !== "object" || m === null || Array.isArray(m)) return undefined;
  const { type, stage } = m as { type?: unknown; stage?: unknown };
  if (type === "beat") return {};
  return type === "stage" && typeof stage === "string" && /^[a-z][a-z-]{0,31}$/.test(stage) ? { stage } : undefined;
}

export interface StartGuard {
  /** An install that is not confirmed yet. "unknown": the record cannot be read (a call that throws counts the same). */
  pending: () => PendingUpdate | "unknown" | undefined;
  /** Puts the previous version back. Never throws. False: it could not. */
  rollBack: (why: "exit" | "timeout" | "interrupted", p: PendingUpdate) => Promise<boolean>;
  /** How long a new version that sends no progress has to confirm it is healthy on a machine that is not loaded (default 180 000). */
  healthMs?: number;
  /** How long a version that reports progress may stay silent (default 90 000). */
  stallMs?: number;
  /** The 1-minute load per core now: a loaded machine gets a longer wait. Without it the wait is `healthMs`. */
  load?: () => number;
  /** How much longer the wait gets for each unit of load per core above 1 (default 30 000). */
  loadStepMs?: number;
  /** The longest wait a load can give; for a version that reports progress, the longest total wait (default 600 000). */
  maxHealthMs?: number;
  /** How often the record is read (default 1 000). */
  pollMs?: number;
  /** Asked before the server is stopped for a timeout. False: the server is confirming this install, so it goes on. */
  claimTimeout?: (p: PendingUpdate) => boolean;
  /** Called before each start, while no server runs. */
  reset?: () => void;
  /** The least time left to confirm after an unreadable record can be read again (default 30 000). */
  graceMs?: number;
}

/** What a supervisor needs to start its own new code. */
export interface SelfRestart {
  /** The version of the supervisor's code on disk now. */
  code: () => string;
  /** The commit of the checkout now. */
  commit?: () => string | undefined;
  /** True when the update record allows starting the new code. */
  mayRenew: () => boolean;
  /** Only in a handed-over supervisor: says it is ready and waits for the word to start. False: do not start. */
  takeOver?: () => Promise<boolean>;
  /** How long a new supervisor has to say it is ready (default 30 000). */
  readyMs?: number;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The exit of a child. A child that could not be spawned has no exit event: it counts as exit 1. */
const exitOf = (c: ChildProcess) =>
  new Promise<Exit>((r) => {
    c.once("exit", (code, signal) => r({ code, signal }));
    c.on("error", () => {
      if (c.pid === undefined) r({ code: 1, signal: null });
    });
  });

/** Waits for a new supervisor to say it is ready. False: it ended, said nothing in time, or the wait was stopped. */
function readyOf(c: ChildProcess, exit: Promise<Exit>, ms: number, onStop: (stop: () => void) => void): Promise<boolean> {
  return new Promise((done) => {
    const end = (ok: boolean) => {
      clearTimeout(timer);
      done(ok);
    };
    const timer = setTimeout(() => end(false), ms);
    c.on("message", (m) => {
      if (m === "ready") end(true);
    });
    c.once("error", () => end(false));
    void exit.then(() => end(false));
    onStop(() => end(false));
  });
}

/** Stops a child and waits until it is gone: SIGTERM first, SIGKILL after 5 seconds. */
async function stopChild(c: ChildProcess, exit: Promise<unknown>): Promise<void> {
  c.kill("SIGTERM");
  const hard = setTimeout(() => c.kill("SIGKILL"), 5_000);
  await exit;
  clearTimeout(hard);
}

/**
 * Runs the server as a child process and starts it again when it exits with RESTART_CODE, so a
 * `factory ui` in a terminal (or under launchd) picks up new builds by itself. Ctrl+C reaches the
 * child directly (same process group); the supervisor then exits with the child's code.
 *
 * With `self`, it also starts its own new code: when a server asks for a restart and the supervisor's files changed, the
 * original process starts a new supervisor as its child and then only waits for it, so its pid stays the same.
 */
export async function supervise(cliPath: string, args: string[], log: (m: string) => void, guard?: StartGuard, self?: SelfRestart): Promise<number> {
  let stopping = false;
  let child: ChildProcess | undefined;
  let stopWait: (() => void) | undefined;
  const quietly = <T>(f: () => T): T | undefined => {
    try {
      return f();
    } catch {
      return undefined;
    }
  };
  // what this process runs, read once: the files on disk change with an update
  const loaded = quietly(() => self?.code());
  const loadedCommit = quietly(() => self?.commit?.());
  let canRenew = loaded !== undefined;
  process.on("SIGINT", () => {
    stopping = true; // the child gets Ctrl+C itself
    stopWait?.();
  });
  process.on("SIGTERM", () => {
    stopping = true;
    child?.kill("SIGTERM");
    stopWait?.();
  });
  if (self?.takeOver && (!(await self.takeOver()) || stopping)) return stopping ? 130 : 1;
  // installs that were put back: not guarded again. A later install of the same commit has a new build stamp and is guarded.
  const tried = new Set<string>();
  const keyOf = (p: PendingUpdate) => `${p.to}@${p.phase === "apply" ? "apply" : p.stamp}`;
  const readPending = (): PendingUpdate | "unknown" | undefined => {
    try {
      return guard?.pending();
    } catch {
      return "unknown";
    }
  };
  const goBack = async (why: "exit" | "timeout" | "interrupted", p: PendingUpdate): Promise<boolean> => {
    tried.add(keyOf(p));
    let ok = false;
    try {
      ok = await guard!.rollBack(why, p);
    } catch {
      // rollBack never throws; the record tells what happened
    }
    if (!ok) canRenew = false; // the checkout needs a person: no new code from it
    return ok;
  };
  const logVersions = () => {
    if (!self) return;
    const name = (sha: string | undefined) => sha?.slice(0, 7) ?? "unknown";
    const now = quietly(() => self.code());
    const next = now === undefined || now === loaded ? "" : canRenew ? "; it starts its new code at the next restart" : "; stop and start the Foundry to load its new code";
    log(`supervisor: version ${name(loadedCommit)} (code ${loaded ?? "unknown"}); server version ${name(quietly(() => self.commit?.()))}${next}`);
  };
  /** May the supervisor start its new code now? Anything that cannot be read means no. */
  const renewNow = (): boolean => {
    if (!self || !canRenew || stopping) return false;
    try {
      return !guard?.pending() && self.mayRenew() && self.code() !== loaded;
    } catch {
      return false;
    }
  };
  /**
   * Runs new supervisors as children, one at a time, until one ends for another reason than RENEW_CODE. Resolves to the
   * exit code for this process, or undefined when a new one did not get ready: then this one goes on supervising.
   */
  const handOver = async (): Promise<number | undefined> => {
    for (;;) {
      const env: NodeJS.ProcessEnv = { ...process.env, FACTORY_NO_OPEN: "1", FACTORY_SUPERVISOR_RELAY: String(process.pid) };
      for (const k of ["FACTORY_SUPERVISED", "SCF_SUPERVISED", "SCF_NO_OPEN", "SCF_SUPERVISOR_RELAY"]) delete env[k];
      let c: ChildProcess;
      try {
        c = spawn(process.execPath, [...process.execArgv, cliPath, ...args], { stdio: ["inherit", "inherit", "inherit", "ipc"], env });
      } catch {
        return undefined;
      }
      child = c; // SIGTERM reaches it
      const exit = exitOf(c);
      let ok = await readyOf(c, exit, self!.readyMs ?? 30_000, (stop) => (stopWait = stop));
      stopWait = undefined;
      if (ok && !stopping) ok = await new Promise<boolean>((done) => c.send("go", (e) => done(!e)));
      if (!ok || stopping) {
        if (c.connected) c.disconnect(); // one that waits for "go" ends without starting a server
        await stopChild(c, exit);
        return stopping ? 130 : undefined;
      }
      // it runs now: only wait (SIGTERM is passed on above, Ctrl+C reaches it itself)
      const { code, signal } = await exit;
      if (code === RENEW_CODE && !stopping) continue;
      return code ?? (signal ? 130 : 0);
    }
  };

  let restarted = false;
  let said = false;
  for (;;) {
    let watch: PendingUpdate | undefined;
    let unknownAtStart = false;
    if (guard) {
      try {
        guard.reset?.();
      } catch {
        // a leftover claim counts for one install only
      }
      const p = readPending();
      if (p === "unknown") unknownAtStart = true;
      else if (p && !tried.has(keyOf(p))) {
        if (p.phase === "apply") {
          // an install that was cut off: finish going back first
          if (!(await goBack("interrupted", p))) log("could not go back to the previous version; starting the server as it is (see the Health view)");
        }
        else watch = p;
      }
      if (stopping) return 130;
    }
    if (!said) logVersions();
    said = true;
    const c = spawn(process.execPath, [cliPath, ...args], {
      // a guarded server reports its start-up progress over the message channel
      stdio: guard ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
      // FACTORY_START_RETRY: this supervisor also guards a second start of a commit, so the server may try a failed update again
      env: {
        ...process.env, FACTORY_SUPERVISED: "1", ...(guard ? { FACTORY_START_GUARD: "1", FACTORY_START_RETRY: "1" } : {}), ...(restarted ? { FACTORY_NO_OPEN: "1" } : {}),
        FACTORY_SUPERVISOR_CODE: loaded ?? "", FACTORY_SUPERVISOR_COMMIT: loadedCommit ?? "", FACTORY_SUPERVISOR_RENEW: canRenew ? "1" : "0",
      },
    });
    child = c;
    const exit = new Promise<Exit>((r) => c.once("exit", (code, signal) => r({ code, signal })));
    let verdict: "exit" | "timeout" | "healthy" = "healthy";
    if (watch || unknownAtStart) {
      // decided in memory, with the values read before the start: a record that is cleared right after cannot change it
      const started = Date.now();
      const base = guard!.healthMs ?? HEALTH_MS;
      let allowed = base; // grows with the load, never shrinks
      let graceUntil = 0; // set when an unreadable record can be read again
      let toldBusy = false;
      // only the time of the last valid message and the last stage name are kept
      let lastProgress: number | undefined;
      let stage = "unknown";
      let why = "silent" as "silent" | "stall" | "limit"; // set inside poll()
      const onMessage = (m: unknown) => {
        const p = progressOf(m);
        if (!p) return;
        lastProgress = Date.now();
        stage = p.stage ?? stage;
      };
      c.on("message", onMessage); // added before any await: nothing is missed
      const stretch = () => {
        if (!guard!.load) return;
        let load: number;
        try {
          load = guard!.load();
        } catch {
          return;
        }
        const wait = healthWaitMs(load, { baseMs: base, stepMs: guard!.loadStepMs, maxMs: guard!.maxHealthMs });
        if (wait <= allowed) return;
        allowed = wait;
        if (toldBusy) return;
        toldBusy = true;
        log(`the machine is busy (load ${load.toFixed(1)} per core); the new version may take up to ${Math.ceil(wait / 1000)} s to start`);
      };
      let over = false;
      // an unknown record is never a verdict: nothing is stopped or put back, and it is read again
      let unknown = false;
      let told = false;
      const nowUnknown = () => {
        unknown = true;
        if (!told) log("self-update: the record could not be read; still watching the start");
        told = true;
      };
      if (unknownAtStart) nowUnknown();
      const claim = (p: PendingUpdate): boolean => {
        try {
          return guard!.claimTimeout?.(p) ?? true;
        } catch {
          return true; // going back must still work
        }
      };
      const poll = async (): Promise<"timeout" | "healthy" | "exit"> => {
        for (;;) {
          await sleep(guard!.pollMs ?? 1_000);
          if (over) return "exit";
          const p = readPending();
          if (p === "unknown") {
            nowUnknown();
            continue;
          }
          if (unknown) graceUntil = Date.now() + (guard!.graceMs ?? GRACE_MS);
          unknown = false;
          if (!p) return "healthy";
          if (!watch) {
            // unknown before the start: an unconfirmed install is watched from here; a cut-off one is left to the next start
            if (p.phase !== "installed" || tried.has(keyOf(p))) return "healthy";
            watch = p;
          }
          let due: number;
          if (lastProgress === undefined) {
            stretch();
            why = "silent";
            due = started + allowed;
          } else {
            const stalled = lastProgress + (guard!.stallMs ?? STALL_MS);
            const limit = started + (guard!.maxHealthMs ?? MAX_HEALTH_MS);
            why = limit <= stalled ? "limit" : "stall";
            due = Math.min(stalled, limit);
          }
          if (Date.now() >= Math.max(due, graceUntil) && claim(watch)) return "timeout";
        }
      };
      verdict = await Promise.race([exit.then(() => "exit" as const), poll()]);
      over = true;
      c.off("message", onMessage);
      if (verdict === "healthy") logVersions();
      else if (!stopping && verdict === "timeout") {
        if (why === "stall") log(`the new version stopped making progress at stage '${stage}'`);
        else if (why === "limit") log(`the new version was still starting after ${Math.ceil((Date.now() - started) / 1000)} s, the longest wait (last stage '${stage}')`);
      } else if (!stopping && watch && lastProgress !== undefined) log(`the new version ended during its start at stage '${stage}'`);
    }
    if (verdict === "timeout" && !stopping) await stopChild(c, exit);
    const { code, signal } = await exit;
    if (stopping) return code ?? (signal ? 130 : 0);
    if (watch && verdict !== "healthy") {
      log((await goBack(verdict, watch)) ? "restarting with the previous version…" : "could not go back to the previous version; starting the server as it is (see the Health view)");
      logVersions();
      restarted = true;
      continue;
    }
    if (code === RESTART_CODE) {
      if (renewNow()) {
        if (self!.takeOver) return RENEW_CODE; // the original supervisor starts a fresh one
        log("supervisor: its code changed; starting its new code");
        const result = await handOver();
        if (result !== undefined) return result;
        canRenew = false;
        log("supervisor: could not start its new code; it keeps the running one");
      }
      log("restarting with the new version…");
      restarted = true;
      continue;
    }
    return code ?? (signal ? 130 : 0);
  }
}

/**
 * Inside a supervised server: every `everyMs`, if the build changed (and has been stable since the
 * previous check, so a build in progress is not picked up half-way) and nothing is running, exit
 * with RESTART_CODE.
 */
export function restartOnNewBuild(o: {
  distDir: string;
  idle: () => boolean;
  /** Called once when a new version is waiting but runs are active: stop starting new work. */
  drain?: () => void;
  beforeExit: () => void;
  log: (m: string) => void;
  everyMs?: number;
}) {
  const started = buildStamp(o.distDir);
  let last = started;
  let told = false;
  const timer = setInterval(() => {
    const now = buildStamp(o.distDir);
    const stable = now === last;
    last = now;
    if (now === started || !stable) return;
    if (!o.idle()) {
      if (!told) {
        o.log("a new version is installed — no new runs start; restarting when the active ones are done");
        o.drain?.();
      }
      told = true;
      return;
    }
    clearInterval(timer);
    o.log("a new version is installed — restarting");
    o.beforeExit();
    process.exit(RESTART_CODE);
  }, o.everyMs ?? 15_000);
  timer.unref();
  return () => clearInterval(timer);
}

/** What a supervised server knows about its supervisor. */
export interface SupervisorInfo {
  commit?: string;
  code?: string;
  /** The supervisor can start its own new code. */
  renew: boolean;
}

/** From the environment supervise() sets; undefined when the server is not supervised. Odd values count as absent. */
export function supervisorFromEnv(env: NodeJS.ProcessEnv = process.env): SupervisorInfo | undefined {
  if (env.FACTORY_SUPERVISED !== "1") return undefined;
  const commit = env.FACTORY_SUPERVISOR_COMMIT;
  const code = env.FACTORY_SUPERVISOR_CODE;
  return {
    ...(commit && /^[0-9a-f]{40}$/.test(commit) ? { commit } : {}),
    ...(code && /^[0-9a-f]{12}$/.test(code) ? { code } : {}),
    renew: env.FACTORY_SUPERVISOR_RENEW === "1",
  };
}

/** The supervisor as GET /api/health shows it. */
export interface SupervisorView {
  commit?: string;
  code?: string;
  /** It runs the supervisor code that is installed with this server. */
  current: boolean;
  canRestartItself: boolean;
}

/** `installed`: the supervisorCode() of the server's own build. */
export function supervisorView(info: SupervisorInfo | undefined, installed: string): SupervisorView | undefined {
  if (!info) return undefined;
  const { renew, ...version } = info;
  return { ...version, current: info.code === installed, canRestartItself: renew };
}

/**
 * Inside a server that just confirmed an update: when the supervisor runs other code than is installed, asks for one more
 * restart, so the supervisor can start its new code. Nothing new starts, and it exits with RESTART_CODE when nothing runs.
 * The first check waits a full interval: the supervisor must first see that the update is confirmed.
 */
export function restartForNewSupervisor(o: {
  supervisor: SupervisorInfo | undefined;
  installed: string;
  idle: () => boolean;
  drain: () => void;
  beforeExit: () => void;
  log: (m: string) => void;
  everyMs?: number;
  exit?: (code: number) => void;
}): "none" | "unknown" | "cannot" | "waiting" {
  const s = o.supervisor;
  if (!s) return "none";
  if (!s.code) {
    o.log("supervisor: it is older than this version; stop and start the Foundry once, so it runs the new code");
    return "unknown";
  }
  if (s.code === o.installed) return "none";
  if (!s.renew) {
    o.log("supervisor: its code changed, but it cannot start the new code itself; stop and start the Foundry");
    return "cannot";
  }
  o.log("supervisor: its code changed — no new runs start; restarting once more when the active ones are done");
  o.drain();
  const timer = setInterval(() => {
    if (!o.idle()) return;
    clearInterval(timer);
    o.log("supervisor: restarting so that it can start its new code");
    o.beforeExit();
    (o.exit ?? ((c: number) => process.exit(c)))(RESTART_CODE);
  }, o.everyMs ?? 15_000);
  timer.unref();
  return "waiting";
}
