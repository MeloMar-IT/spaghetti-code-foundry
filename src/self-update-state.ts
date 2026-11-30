import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { FACTORY_HOME } from "./flow/load.js";
import { claimStart, clearClaims, releaseClaim } from "./self-update-claim.js";
import { markFinder } from "./self-update-tests.js";
import { descendants, processTable, signalRows, type ProcRow } from "./steps/proc-tree.js";
import { readSlotWaits, slotClock, slotWaitLimitMs } from "./steps/slot-waits.js";
import { GRACE_MS, HEALTH_MS, type PendingUpdate, type StartGuard } from "./supervise.js";

/**
 * The record of the self-update (`self-update.json` in the data folder) and what both the server and the supervisor do with it:
 * git calls, the install steps, going back to the previous version and confirming a healthy start.
 */

/** How many times the tests of one commit run before the update is given up (the monitor files a story after the last). */
export const TEST_TRIES = 3;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
export const STAGES = ["install", "build", "test", "apply", "start"] as const;
export type FailStage = (typeof STAGES)[number];

const StateSchema = z.object({
  /** An install that is not confirmed yet. */
  pending: z.object({ from: Sha, to: Sha, phase: z.enum(["apply", "installed"]), stamp: z.number().optional() }).optional(),
  /** The commit of main that built and passed its tests in the stage folder. */
  tested: z.object({ commit: Sha, at: z.string() }).optional(),
  /** The test step failed; the same commit is tried again after a wait. */
  retry: z.object({ commit: Sha, tries: z.number().int().min(1), at: z.string() }).optional(),
  failed: z
    .object({
      commit: Sha, stage: z.enum(STAGES), back: Sha.optional(), backOk: z.boolean().optional(), lines: z.array(z.string().max(300)).max(5).optional(), at: z.string(),
      tries: z.number().int().optional(), tests: z.array(z.string().max(300)).max(20).optional(),
    })
    .optional(),
  updated: z.object({ from: Sha, to: Sha, at: z.string() }).optional(),
});
export type UpdateState = z.infer<typeof StateSchema>;

export const updateFile = (): string => join(process.env.FACTORY_HOME ?? FACTORY_HOME, "self-update.json");

/** The folder of the Foundry itself (the parent of `dist/`). */
export const foundryDir = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Reads the record. Missing file: empty. A file that cannot be read or is not valid: `broken`, and it is never overwritten. */
export function loadUpdateState(file = updateFile()): { state: UpdateState; broken: boolean } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return { state: {}, broken: (e as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  try {
    const res = StateSchema.safeParse(JSON.parse(text));
    return res.success ? { state: res.data, broken: false } : { state: {}, broken: true };
  } catch {
    return { state: {}, broken: true };
  }
}

export function saveUpdateState(state: UpdateState, file = updateFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Changes the record. False (and nothing written) when the record is broken. */
export function updateState(change: (s: UpdateState) => void, file = updateFile()): boolean {
  const { state, broken } = loadUpdateState(file);
  if (broken) return false;
  change(state);
  const clean = Object.fromEntries(Object.entries(state).filter(([, v]) => v !== undefined));
  saveUpdateState(clean, file);
  return true;
}

export const short = (sha: string): string => sha.slice(0, 7);

// ---- git ----

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/** Runs git in `dir`. Never throws; `out` is stdout (or the error text when it failed). */
export function git(dir: string, args: string[], timeoutMs = 120_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((done) => {
    execFile("git", args, { cwd: dir, env: GIT_ENV, timeout: timeoutMs, maxBuffer: 8_000_000 }, (err, stdout, stderr) =>
      done(err ? { ok: false, out: `${stderr || err.message}`.trim() } : { ok: true, out: stdout.trim() }));
  });
}

export const headOf = async (dir: string): Promise<string | undefined> => {
  const r = await git(dir, ["rev-parse", "HEAD"]);
  return r.ok && /^[0-9a-f]{40}$/.test(r.out) ? r.out : undefined;
};
export const branchOf = async (dir: string): Promise<string | undefined> => {
  const r = await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return r.ok ? r.out : undefined;
};
/** No changed and no untracked file (ignored files do not count). */
export const isClean = async (dir: string): Promise<boolean> => {
  const r = await git(dir, ["--no-optional-locks", "status", "--porcelain"]);
  return r.ok && r.out === "";
};

/** The commit and date of the checkout the Foundry runs from; undefined when `dir` is not the top of a git checkout. */
export function readVersion(dir: string): { commit: string; date: string } | undefined {
  try {
    const run = (args: string[]) => execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim();
    if (realpathSync(run(["rev-parse", "--show-toplevel"])) !== realpathSync(dir)) return undefined;
    const commit = run(["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(commit)) return undefined;
    return { commit, date: run(["log", "-1", "--format=%cI", "HEAD"]) };
  } catch {
    return undefined;
  }
}

// ---- steps ----

export interface UpdateStep {
  name: "install" | "build" | "test";
  cmd: string;
  args: string[];
  timeoutMs?: number;
  /** Added to the environment of the step, over `stepEnv()`. */
  env?: Record<string, string>;
  /** With `startMark`: how long the step may wait before it prints the mark. */
  waitMs?: number;
  /** A line on stdout that says the real work started: the time limit starts again there, and the line is not kept. */
  startMark?: string;
  /** The test slot folder the step runs through: a slot held by the killed step itself is freed when it ends. */
  slotsDir?: string;
  /** A folder for the pause records of test-slot: each run gets one of its own inside it, removed when the step ends. The time limit leaves the pauses out. */
  waitDir?: string;
}

/** A folder for one run's pause records under `root` (test-slot writes them there); undefined when it cannot be made: the limit then counts the pauses. */
function newRunWaitDir(root: string): string | undefined {
  try {
    mkdirSync(root, { recursive: true });
    return mkdtempSync(join(root, "run-"));
  } catch {
    return undefined;
  }
}

/** Removes the slots in `dir` whose holder is `pid` (a killed `test-slot` cannot free its own). Slots of others stay. */
function freeSlots(dir: string, pid: number): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!/^slot-\d+$/.test(name)) continue;
      try {
        if (readFileSync(join(dir, name, "pid"), "utf8").trim() === String(pid)) rmSync(join(dir, name), { recursive: true, force: true });
      } catch {
        // no pid file: not ours
      }
    }
  } catch {
    // no slots folder
  }
}
const MIN = 60_000;
export const DEFAULT_STEPS: UpdateStep[] = [
  { name: "install", cmd: "npm", args: ["ci", "--no-audit", "--no-fund"], timeoutMs: 10 * MIN },
  { name: "build", cmd: "npm", args: ["run", "build"], timeoutMs: 10 * MIN },
  // The whole suite takes about 19 minutes on a quiet machine and up to 31 while stories run their tests: 30 was no longer enough.
  { name: "test", cmd: "npm", args: ["test"], timeoutMs: 60 * MIN },
];

const running = new Set<ChildProcess>();
let killed = 0;

/** The environment of a step: the Foundry's own settings and tokens stay out, tests run with CI=1. */
function stepEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(FACTORY_|SCF_|GH_TOKEN$|GITHUB_TOKEN$)/.test(k)) env[k] = v;
  return { ...env, CI: "1" };
}

/** Runs a step in its own process group. Never throws. `output` is the tail of stdout and stderr. */
export function runStep(step: UpdateStep, cwd: string): Promise<{ ok: boolean; output: string; killed?: boolean; timedOut?: true }> {
  return new Promise((done) => {
    const mark = killed;
    let output = "";
    let child: ChildProcess;
    const runWaitDir = step.waitDir ? newRunWaitDir(step.waitDir) : undefined;
    try {
      child = spawn(step.cmd, step.args, {
        cwd,
        env: { ...stepEnv(), ...step.env, ...(runWaitDir ? { FACTORY_TEST_SLOT_WAIT_DIR: runWaitDir } : {}) },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      if (runWaitDir) rmSync(runWaitDir, { recursive: true, force: true });
      return done({ ok: false, output: String((e as Error).message) });
    }
    running.add(child);
    const take = (b: Buffer) => { output = (output + b.toString()).slice(-20_000); };
    const own = step.timeoutMs ?? 10 * MIN;
    const finder = step.startMark ? markFinder(step.startMark) : undefined;
    // The time limit counts working time: the time test-slot paused the step is left out (its pause records in the run's folder).
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const deadline = (limitMs: number) => {
      const began = Date.now();
      const check = () => {
        const now = Date.now();
        const pauses = runWaitDir ? readSlotWaits(runWaitDir, now).filter((w) => w.kind === "pause") : [];
        const next = slotClock(pauses, { began, limitMs, maxExtraMs: slotWaitLimitMs(step.env), now }).nextCheckMs;
        if (next > 0) timer = setTimeout(check, next);
        else {
          timedOut = true;
          killGroup(child);
        }
      };
      timer = setTimeout(check, limitMs);
    };
    deadline(finder ? (step.waitMs ?? 0) + own : own);
    if (finder) {
      let started = false;
      child.stdout?.on("data", (b: Buffer) => {
        const text = finder.push(b.toString());
        if (text) output = (output + text).slice(-20_000);
        if (!started && finder.found()) {
          started = true;
          clearTimeout(timer);
          deadline(own);
        }
      });
    } else {
      child.stdout?.on("data", take);
    }
    child.stderr?.on("data", take);
    const end = (ok: boolean, extra = "") => {
      if (finder) output = (output + finder.rest()).slice(-20_000);
      if (step.slotsDir && child.pid) freeSlots(step.slotsDir, child.pid);
      clearTimeout(timer);
      running.delete(child);
      if (runWaitDir) rmSync(runWaitDir, { recursive: true, force: true });
      done({ ok, output: output + extra, ...(killed !== mark ? { killed: true } : {}), ...(timedOut && !ok ? { timedOut: true as const } : {}) });
    };
    child.on("error", (e) => end(false, `\n${e.message}`));
    child.on("close", (code) => end(code === 0));
  });
}

function killGroup(c: ChildProcess) {
  // The command of a test-slot runs in a group of its own (test-slot pauses it by group), so the step's group does not hold it:
  // note what runs below the step first, and kill that too.
  let table: ProcRow[] | undefined;
  let below: ProcRow[] = [];
  try {
    table = c.pid ? processTable(1500) : undefined;
    below = table && c.pid ? descendants(table, c.pid) : [];
  } catch {
    // only the group is killed
  }
  try {
    if (c.pid) process.kill(-c.pid, "SIGKILL");
  } catch {
    try {
      c.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  if (table && below.length) signalRows(below, "SIGKILL", table);
}

/** Kills every running step and its children, now. */
export function killSteps(): void {
  killed++;
  for (const c of running) killGroup(c);
  running.clear();
}

// ---- going back, confirming ----

export interface RollBackOptions {
  why: "exit" | "timeout" | "interrupted" | "apply";
  pending?: PendingUpdate;
  log: (m: string) => void;
  /** Output lines of the step that failed (already redacted). */
  lines?: string[];
  dir?: string;
  file?: string;
  steps?: UpdateStep[];
}

const CAUSE: Record<RollBackOptions["why"], string> = {
  exit: "the server stopped before it was healthy",
  timeout: "the server did not answer in time",
  interrupted: "the install was cut off",
  apply: "the install did not finish",
};
const CHANGED = "the checkout changed, so it was left as it is";

const stepOf = (steps: UpdateStep[], name: UpdateStep["name"]) => steps.find((s) => s.name === name);

/**
 * Puts the previous version back after an install that failed, was cut off or did not start healthy. Never throws.
 * False: it did not go back (or there was nothing to go back from). Logs and stores only fixed words and short SHAs.
 */
export async function rollBack(o: RollBackOptions): Promise<boolean> {
  const dir = o.dir ?? foundryDir();
  const file = o.file ?? updateFile();
  const steps = o.steps ?? DEFAULT_STEPS;
  let p: PendingUpdate | undefined;
  try {
    const loaded = loadUpdateState(file);
    if (loaded.broken) return false;
    p = o.pending ?? loaded.state.pending;
    if (!p) return false;
    const { from, to } = p;
    // a cut-off go-back is finished at the next start
    updateState((s) => { s.pending = { ...(s.pending ?? p!), from, to, phase: "apply" }; }, file);
    o.log(`${CAUSE[o.why]}; going back to ${short(from)}`);

    let refused: string | undefined;
    if ((await headOf(dir)) === to) {
      if ((await branchOf(dir)) === "main" && (await isClean(dir))) {
        if (!(await git(dir, ["reset", "--hard", "--quiet", from])).ok) refused = "git could not reset the checkout";
      } else refused = CHANGED;
    }
    if (!refused && ((await headOf(dir)) !== from || !(await isClean(dir)))) refused = CHANGED;
    if (!refused) {
      const differs = !(await git(dir, ["diff", "--quiet", from, to, "--", "package.json", "package-lock.json"])).ok;
      const install = stepOf(steps, "install");
      const build = stepOf(steps, "build");
      if (differs && install && !(await runStep(install, dir)).ok) refused = "the previous version could not be installed";
      else if (!build || !(await runStep(build, dir)).ok) refused = "the previous version could not be built";
    }
    if (refused) o.log(refused);
    else o.log(`went back to ${short(from)}`);
    const backOk = !refused;
    try {
      updateState((s) => {
        s.pending = undefined;
        s.tested = undefined;
        if (s.updated?.to === to) s.updated = undefined;
        s.failed = {
          commit: to,
          stage: o.why === "apply" || o.why === "interrupted" ? "apply" : "start",
          back: from,
          backOk,
          ...(o.lines?.length ? { lines: o.lines.slice(0, 5) } : {}),
          at: new Date().toISOString(),
        };
      }, file);
    } catch {
      o.log("the self-update record could not be written");
    }
    return backOk;
  } catch {
    try {
      o.log("going back failed");
    } catch {
      // nothing left to do
    }
    return false;
  }
}

export interface ConfirmOptions {
  /** The build stamp of the dist folder this server loaded. */
  stamp: number;
  log: (m: string) => void;
  dir?: string;
  file?: string;
  /** For tests: true when the server answers. */
  fetch?: (url: string) => Promise<boolean>;
  /** The wait between two tries (default 5 000). */
  retryMs?: number;
  /** How long it keeps trying (default HEALTH_MS). There is always at least one probe. */
  forMs?: number;
  /** The least time left once an unreadable record can be read again (default GRACE_MS). */
  graceMs?: number;
  /** Under a guarding supervisor: an unreadable record does not end the call. */
  waitForRecord?: boolean;
  /** Called each time the record shows an unconfirmed install, before anything else happens with it. */
  onPending?: () => void;
  /** Called when a readable record has no unconfirmed install: there is nothing left to confirm. */
  onCleared?: () => void;
}

/** True when the record can be read and shows an install that waits for confirmation. */
export const startAwaitsConfirm = (file = updateFile()): boolean => loadUpdateState(file).state.pending?.phase === "installed";

/**
 * Called by the server once it listens: when it is the build of an install that is waiting for confirmation, clears the
 * record's `pending` and writes `updated`. It tries until the server answers or the time is up. Every other case logs one
 * fixed line and leaves the record alone.
 */
export async function confirmStart(url: string, o: ConfirmOptions): Promise<boolean> {
  try {
    const file = o.file ?? updateFile();
    const answer = o.fetch ?? ((u: string) => fetch(u, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok));
    const wait = () => new Promise<void>((r) => setTimeout(r, o.retryMs ?? 5_000));
    const said = new Set<string>();
    const once = (m: string) => {
      if (!said.has(m)) o.log(`self-update: ${m}`);
      said.add(m);
    };
    const stop = (why: string) => (o.log(`self-update: ${why}; the start is not confirmed`), false);
    let end = Date.now() + (o.forMs ?? HEALTH_MS);
    let unknown = false;
    let probed = false; // the first probe happens whatever the time says
    for (;;) {
      const { state, broken } = loadUpdateState(file);
      if (broken) {
        if (!o.waitForRecord) return stop("the record could not be read");
        once("the record could not be read; waiting for it before the start is confirmed");
        unknown = true; // the time cannot run out here
        await wait();
        continue;
      }
      if (unknown) end = Math.max(end, Date.now() + (o.graceMs ?? GRACE_MS));
      unknown = false;
      const p = state.pending;
      if (!p) {
        o.onCleared?.();
        return false;
      }
      if (p.phase !== "installed") return stop("the install is not finished");
      o.onPending?.();
      if ((await headOf(o.dir ?? foundryDir())) !== p.to) return stop("the checkout is not at the installed commit");
      if (p.stamp !== o.stamp) return stop("this is not the build that was installed");
      if (probed && Date.now() >= end) return stop("the server did not answer in time");
      probed = true;
      if (!(await answer(`${url.replace(/\/$/, "")}/api/ready`).catch(() => false))) {
        if (Date.now() >= end) return stop("the server did not answer in time");
        once("the server did not answer; trying again");
        await wait();
        continue;
      }
      // from here to the write there is no await: the record, the claim and the write belong together
      const now = loadUpdateState(file);
      if (now.broken) {
        probed = false; // probe again once the record is back
        continue;
      }
      const same = now.state.pending;
      if (!same) {
        o.onCleared?.();
        return false;
      }
      if (same.phase !== "installed" || same.to !== p.to || same.stamp !== p.stamp) return stop("the install changed");
      if (!claimStart(file, p, "confirm")) return stop("the time to confirm has passed");
      let written = false;
      try {
        written = updateState((s) => {
          s.pending = undefined;
          s.failed = undefined;
          s.tested = undefined;
          s.updated = { from: p.from, to: p.to, at: new Date().toISOString() };
        }, file);
      } catch {
        // tried again below
      }
      if (written) {
        o.log(`self-update: now running ${short(p.to)}`);
        return true;
      }
      releaseClaim(file, p);
      if (Date.now() >= end) return stop("the record could not be written");
      once("the record could not be written; trying again");
      await wait();
    }
  } catch {
    return false;
  }
}

/** What the supervisor uses to guard the start of a new version. */
export function startGuard(log: (m: string) => void, o: { dir?: string; file?: string; steps?: UpdateStep[]; healthMs?: number; pollMs?: number; graceMs?: number } = {}): StartGuard {
  let warned = false;
  return {
    pending: () => {
      const { state, broken } = loadUpdateState(o.file);
      if (broken) {
        if (!warned) log("self-update: self-update.json could not be read; self-update is stopped until a person checks the checkout");
        warned = true;
        return "unknown";
      }
      return state.pending;
    },
    rollBack: (why, p) => rollBack({ why, pending: p, log, dir: o.dir, file: o.file, steps: o.steps }),
    claimTimeout: (p) => claimStart(o.file ?? updateFile(), p, "timeout"),
    reset: () => clearClaims(o.file ?? updateFile()),
    ...(o.graceMs !== undefined ? { graceMs: o.graceMs } : {}),
    ...(o.healthMs !== undefined ? { healthMs: o.healthMs } : {}),
    ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
  };
}
