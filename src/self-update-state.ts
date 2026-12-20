import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { factoryHome } from "./flow/load.js";
import { tagOfCommit } from "./release/commit-tag.js";
import { acquireLock, releaseLock } from "./home-migrate.js";
import { claimStart, clearClaims, releaseClaim } from "./self-update-claim.js";
import { scheduleLater } from "./self-update-later.js";
import { runWithTries } from "./self-update-step-tries.js";
import { markFinder } from "./self-update-tests.js";
import { descendants, processTable, signalRows, type ProcRow } from "./steps/proc-tree.js";
import { readSlotWaits, slotClock, slotWaitLimitMs } from "./steps/slot-waits.js";
import { GRACE_MS, supervisorCode, type PendingUpdate, type SelfRestart, type StartGuard } from "./supervise.js";

/**
 * The record of the self-update (`self-update.json` in the data folder) and what both the server and the supervisor do with it:
 * git calls, the install steps, going back to the previous version and confirming a healthy start.
 */

/**
 * How many times one commit is staged (set-up, install, build, tests) before the update is given up. The stages share the count.
 * A bug story is filed per commit when the last try failed in the tests.
 */
export const TEST_TRIES = 3;
/** How many times a commit may fail to start before it is blocked. */
export const START_TRIES = 2;
/** How long a change of the record waits for another process that is writing it. */
const LOCK_WAIT_MS = 5_000;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
export const STAGES = ["install", "build", "test", "apply", "start"] as const;
export type FailStage = (typeof STAGES)[number];
/** The stages of staging that are tried again. "setup": the stage folder and its worktree. */
export const RETRY_STAGES = ["setup", "install", "build", "test"] as const;
export type RetryStage = (typeof RETRY_STAGES)[number];

const StateSchema = z.object({
  /** An install that is not confirmed yet. */
  pending: z.object({
    from: Sha, to: Sha, phase: z.enum(["apply", "installed"]), stamp: z.number().optional(),
    /** Going back was put off: its cause and output, so the next start goes back with them. Absent in older records. */
    why: z.enum(["exit", "timeout", "interrupted", "apply"]).optional(),
    lines: z.array(z.string().max(300)).max(5).optional(),
  }).optional(),
  /** The commit of main that built and passed its tests in the stage folder. */
  tested: z.object({ commit: Sha, at: z.string() }).optional(),
  /**
   * A staging step failed; the same commit is tried again after a wait. No `stage`: the tests failed.
   * `mixed`: at least one try of this commit failed before the tests (no key: none did).
   */
  retry: z.object({ commit: Sha, tries: z.number().int().min(1), at: z.string(), stage: z.enum(RETRY_STAGES).optional(), mixed: z.boolean().optional(),
    /** What each try ended in (at most TEST_TRIES): tells a busy machine from a real failure. Absent in older records. */
    history: z.array(z.object({ stage: z.enum(RETRY_STAGES), tests: z.array(z.string().max(300)).max(20).optional(), timedOut: z.literal(true).optional() })).max(TEST_TRIES).optional(),
  }).optional(),
  failed: z
    .object({
      commit: Sha, stage: z.enum(STAGES), back: Sha.optional(), backOk: z.boolean().optional(), lines: z.array(z.string().max(300)).max(5).optional(), at: z.string(),
      tries: z.number().int().optional(), tests: z.array(z.string().max(300)).max(20).optional(),
      /** How often this commit failed to start. Absent on a `start` failure: once. */
      startTries: z.number().int().min(1).optional(),
      // `mixed`: the last try failed in the tests, an earlier one before them. `setup`: the last try failed at set-up (`stage` is then
      // "install", so that an older supervisor can still read the record). No key: not the case.
      mixed: z.boolean().optional(), setup: z.boolean().optional(),
      /** The failure looked like a busy machine (#1015): it may be tried again by itself, see `later`. */
      load: z.literal(true).optional(),
    })
    .optional(),
  /** The automatic second chance of `failed.commit`: when it is tried again, and how often it was. Absent: no automatic retry. */
  // `trying`: an automatic try was admitted and is not finished; it is checked again (calm, limit) before each try, also after a restart
  later: z.object({ commit: Sha, since: z.string(), rounds: z.number().int().min(0), nextAt: z.string().optional(), trying: z.literal(true).optional() }).optional(),
  /** The last commit whose tests failed in the full run and passed when they ran again alone (#1013): which tests those were. */
  underLoad: z.object({ commit: Sha, at: z.string(), tests: z.array(z.string().max(300)).max(50) }).optional(),
  /** `scf update retry` cleared a failed start or apply of this commit: only a supervisor that can guard it again may install it. */
  needsSupervisor: Sha.optional(),
  updated: z.object({ from: Sha, to: Sha, at: z.string() }).optional(),
  /** Commits whose tests failed for good, until (and after) their bug story is filed. No length limit here: a long list must not make the record broken. */
  reports: z
    .array(
      z.object({
        commit: Sha, at: z.string(), tries: z.number().int(), lines: z.array(z.string().max(300)).max(5).optional(), tests: z.array(z.string().max(300)).max(20).optional(),
        /** As in `failed`: an earlier try failed before the tests. */
        mixed: z.boolean().optional(),
        /** Filing errors so far, and when it is tried again. */
        errors: z.number().int().optional(), nextAt: z.string().optional(),
        story: z.object({ repo: z.string(), issue: z.number().int(), url: z.string(), at: z.string() }).optional(),
      }),
    )
    .optional(),
});
export type UpdateState = z.infer<typeof StateSchema>;

export const updateFile = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "self-update.json");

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

/**
 * Changes the record, under a lock: the server, the supervisor and the CLI do not overwrite each other. False (and nothing written)
 * when the record is broken or `change` returns false. Throws (and writes nothing) when the lock cannot be taken within `waitMs`.
 */
export function updateState(change: (s: UpdateState) => void | boolean, file = updateFile(), waitMs = LOCK_WAIT_MS): boolean {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  if (!acquireLock(lock, waitMs)) throw new Error("the self-update record is locked by another process");
  try {
    const { state, broken } = loadUpdateState(file);
    if (broken || change(state) === false) return false;
    const clean = Object.fromEntries(Object.entries(state).filter(([, v]) => v !== undefined));
    saveUpdateState(clean, file);
    return true;
  } finally {
    releaseLock(lock);
  }
}

export const short = (sha: string): string => sha.slice(0, 7);

export const MAX_REPORTS = 20;

/**
 * Notes that a bug story is owed for `f`: only for tests that failed for good, once per commit. Assigns a new list only when it
 * adds one. Above MAX_REPORTS, the oldest reported entries go; an unreported one is never dropped, so the list may be longer.
 */
export function addReport(s: UpdateState, f: UpdateState["failed"]): void {
  if (!f || f.stage !== "test" || (f.tries ?? 0) < TEST_TRIES || f.backOk === false) return;
  if (s.reports?.some((r) => r.commit === f.commit)) return;
  const list: NonNullable<UpdateState["reports"]> = [
    ...(s.reports ?? []),
    { commit: f.commit, at: f.at, tries: f.tries!, ...(f.lines ? { lines: f.lines } : {}), ...(f.tests ? { tests: f.tests } : {}), ...(f.mixed ? { mixed: true } : {}) },
  ];
  for (let reported = list.findIndex((r) => r.story); list.length > MAX_REPORTS && reported >= 0; reported = list.findIndex((r) => r.story)) {
    list.splice(reported, 1);
  }
  s.reports = list;
}

// ---- git ----

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/** `code`: git's exit code when it failed. Absent when it was killed (a timeout) or could not start. */
type GitResult = { ok: boolean; out: string; code?: number };

/** Runs git in `dir`. Never throws; `out` is stdout (or the error text when it failed). */
export function git(dir: string, args: string[], timeoutMs = 120_000): Promise<GitResult> {
  return new Promise((done) => {
    execFile("git", args, { cwd: dir, env: GIT_ENV, timeout: timeoutMs, maxBuffer: 8_000_000 }, (err, stdout, stderr) =>
      done(err ? { ok: false, out: `${stderr || err.message}`.trim(), ...(typeof err.code === "number" ? { code: err.code } : {}) } : { ok: true, out: stdout.trim() }));
  });
}

/** Runs one git command; `git` itself is the real one. Tests pass a fake. */
export type GitRun = (dir: string, args: string[]) => Promise<GitResult>;

const GIT_ERROR_CHARS = 200;

/**
 * Git's error text as one short line for the log and the record: redacted (`redact`), without colour codes or control
 * characters, without credentials in URLs or token-looking strings, at most 200 characters. Everything is masked before the cut,
 * so no part of a secret is left. The supervisor has no credentials store: it only has these local masks.
 */
export function gitErrorLine(text: string, redact?: (text: string) => string): string {
  let shown: string;
  try {
    shown = redact ? redact(text) : text;
  } catch {
    return "the output is not shown";
  }
  const line = shown
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" / ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/:\/\/[^\s/@]+@/g, "://***@")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{8,}/g, "<token>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, GIT_ERROR_CHARS);
  return line || "no error text";
}

/** Git names files by their full path: the folder of the checkout is shown as `…`, also when git resolved a link in it. */
function withoutDir(text: string, dir: string): string {
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // the folder cannot be read: only its given name is hidden
  }
  // the resolved name first: it may contain the given one
  return text.replaceAll(real, "…").replaceAll(dir, "…");
}

/**
 * `failed`: the first check that failed, as the git command and git's raw error text (clean it before it is shown).
 * `detached`: that check is the branch one, and git confirmed that HEAD is detached.
 */
export type CheckoutState = { state: "same" | "changed" } | { state: "unknown"; failed: string; detached?: true };

/**
 * Is HEAD `head`, the branch main and the tree clean? "changed": a probe that worked shows something else. "unknown": a probe
 * failed (a lock, a busy machine) and none of the others shows a change; that is a failed try, not a changed checkout.
 */
export async function checkoutState(dir: string, head: string, run: GitRun = git): Promise<CheckoutState> {
  const h = await run(dir, ["rev-parse", "HEAD"]);
  const b = await run(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const s = await run(dir, ["--no-optional-locks", "status", "--porcelain"]);
  if ((h.ok && h.out !== head) || (b.ok && b.out !== "main") || (s.ok && s.out !== "")) return { state: "changed" };
  if (!h.ok) return { state: "unknown", failed: `git rev-parse HEAD failed: ${h.out}` };
  // with -q, exit code 1 means "not a symbolic ref"; anything else (a timeout, a fatal error) says nothing about HEAD
  if (!b.ok) return { state: "unknown", failed: `git symbolic-ref HEAD failed: ${b.out}`, ...(b.code === 1 ? { detached: true as const } : {}) };
  if (!s.ok) return { state: "unknown", failed: `git status --porcelain failed: ${s.out}` };
  return { state: "same" };
}

/**
 * The in-place fast-forward to `commit`, tried again on failure (up to the limit of `runWithTries`). Before every try the checkout
 * must still be `from` on main and clean: otherwise no try is made and `moved` is true. Stops with `stopped`.
 */
export async function mergeInPlace(o: { dir: string; from: string; commit: string; log: (m: string) => void; stopped?: () => boolean; waitMs?: number; run?: GitRun }): Promise<{ ok: boolean; moved: boolean; output: string }> {
  const run = o.run ?? git;
  let moved = false;
  const r = await runWithTries(async () => {
    // the checkout may have changed during the wait: look again before every try
    const probe = await checkoutState(o.dir, o.from, run);
    if (probe.state === "changed") {
      moved = true;
      return { ok: false, output: "", killed: true };
    }
    if (probe.state === "unknown") return { ok: false, output: probe.failed }; // a failed try: it is tried again within the limit
    const m = await run(o.dir, ["merge", "--ff-only", "--quiet", o.commit]);
    return { ok: m.ok, output: m.ok ? m.out : `git merge --ff-only failed: ${m.out}` };
  }, { what: `the merge of ${short(o.commit)}`, log: o.log, stopped: o.stopped, waitMs: o.waitMs });
  return { ok: r.ok, moved, output: r.output };
}

type TryOptions = { what: string; log: (m: string) => void; waitMs?: number; stopped?: () => boolean };

/** HEAD of `dir`, read with tries: the commit, or `failed` (the git command and git's raw error) when no try read it. */
async function headWithTries(dir: string, run: GitRun, o: TryOptions): Promise<{ ok: true; head: string } | { ok: false; failed: string }> {
  const r = await runWithTries(async () => {
    const h = await run(dir, ["rev-parse", "HEAD"]);
    if (h.ok && /^[0-9a-f]{40}$/.test(h.out)) return { ok: true, output: h.out };
    return { ok: false, output: `git rev-parse HEAD failed: ${h.ok ? "not a commit" : h.out}` };
  }, o);
  return r.ok ? { ok: true, head: r.output } : { ok: false, failed: r.output || "the check was not made" };
}

/** Is HEAD `head` and the tree clean? With tries: a failed probe is tried again, a change ends the tries at once. The branch is not checked. */
async function stateAfterReset(dir: string, head: string, run: GitRun, o: TryOptions): Promise<CheckoutState> {
  let changed = false;
  const r = await runWithTries(async () => {
    const h = await run(dir, ["rev-parse", "HEAD"]);
    const s = await run(dir, ["--no-optional-locks", "status", "--porcelain"]);
    if ((h.ok && h.out !== head) || (s.ok && s.out !== "")) {
      changed = true;
      return { ok: false, output: "", killed: true };
    }
    if (!h.ok) return { ok: false, output: `git rev-parse HEAD failed: ${h.out}` };
    if (!s.ok) return { ok: false, output: `git status --porcelain failed: ${s.out}` };
    return { ok: true, output: "" };
  }, o);
  if (changed) return { state: "changed" };
  if (r.ok) return { state: "same" };
  return { state: "unknown", failed: r.output || "the check was not made" };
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

/** The commit and date of the checkout the Foundry runs from, and its tag when the commit has one (read locally); undefined when `dir` is not the top of a git checkout. */
export function readVersion(dir: string): { commit: string; date: string; tag?: string } | undefined {
  try {
    const run = (args: string[]) => execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim();
    if (realpathSync(run(["rev-parse", "--show-toplevel"])) !== realpathSync(dir)) return undefined;
    const commit = run(["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(commit)) return undefined;
    const tag = tagOfCommit(dir, commit, GIT_ENV);
    return { commit, date: run(["log", "-1", "--format=%cI", "HEAD"]), ...(tag ? { tag } : {}) };
  } catch {
    return undefined;
  }
}

/** The commit date of `commit`; undefined when the commit is not here. */
export const commitDate = async (dir: string, commit: string): Promise<string | undefined> => {
  const r = await git(dir, ["log", "-1", "--format=%cI", commit, "--"]);
  return r.ok && r.out ? r.out : undefined;
};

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

/** Removes the slots in `dir` held by one of `pids` (a killed `test-slot` cannot free its own). Slots of others stay. */
function freeSlots(dir: string, pids: number[]): void {
  // a Linux server with team runs keeps the slot folders in <dir>/shared (tools/test-slot)
  if (basename(dir) !== "shared" && existsSync(join(dir, "shared"))) freeSlots(join(dir, "shared"), pids);
  try {
    for (const name of readdirSync(dir)) {
      if (!/^slot-\d+$/.test(name)) continue;
      try {
        if (pids.map(String).includes(readFileSync(join(dir, name, "pid"), "utf8").trim())) rmSync(join(dir, name), { recursive: true, force: true });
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
  // The whole suite takes about 19 minutes on a quiet machine and up to 31 while stories run their tests. The silence watchdog
  // may run it a second time after a hang, so the limit leaves room for two attempts.
  { name: "test", cmd: "npm", args: ["test"], timeoutMs: 120 * MIN },
];

const running = new Set<ChildProcess>();
/** What ran below a step when it was killed: with the watchdog in between, test-slot is one of these, not the step itself. */
const killedBelow = new WeakMap<ChildProcess, number[]>();
let killed = 0;

/** The environment of a step: the Foundry's own settings and tokens stay out, tests run with CI=1. */
function stepEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(FACTORY_|SCF_|GH_TOKEN$|GITHUB_TOKEN$)/.test(k)) env[k] = v;
  return { ...env, CI: "1" };
}

export interface StepResult {
  ok: boolean;
  output: string;
  killed?: boolean;
  timedOut?: true;
  /** The exit code (null: ended by a signal); not there when the step could not be started. */
  code?: number | null;
  /** With a start mark: whether the step printed it. */
  started?: boolean;
  /** With a start mark: the time from the start of the step to the mark, or to its end when the mark never came. */
  waitedMs?: number;
}

/** Runs a step in its own process group. Never throws. `output` is the tail of stdout and stderr. `onOutput` watches stdout only. */
export function runStep(step: UpdateStep, cwd: string, o: { onOutput?: (text: string) => void } = {}): Promise<StepResult> {
  return new Promise((done) => {
    const mark = killed;
    const spawnedAt = Date.now();
    let markedAt: number | undefined;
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
      return done({ ok: false, output: String((e as Error).message), ...(step.startMark ? { started: false, waitedMs: 0 } : {}) });
    }
    running.add(child);
    const take = (b: Buffer) => { output = (output + b.toString()).slice(-20_000); };
    const watch = (text: string) => {
      try {
        o.onOutput?.(text);
      } catch {
        // a watcher that fails must not change the step
      }
    };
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
      child.stdout?.on("data", (b: Buffer) => {
        const text = finder.push(b.toString());
        if (text) {
          output = (output + text).slice(-20_000);
          watch(text);
        }
        if (markedAt === undefined && finder.found()) {
          markedAt = Date.now();
          clearTimeout(timer);
          deadline(own);
        }
      });
    } else {
      child.stdout?.on("data", (b: Buffer) => {
        take(b);
        if (o.onOutput) watch(b.toString());
      });
    }
    child.stderr?.on("data", take);
    const end = (ok: boolean, extra = "", code?: number | null) => {
      const waited = finder ? { started: markedAt !== undefined, waitedMs: (markedAt ?? Date.now()) - spawnedAt } : {};
      if (finder) output = (output + finder.rest()).slice(-20_000);
      if (step.slotsDir && child.pid) freeSlots(step.slotsDir, [child.pid, ...(killedBelow.get(child) ?? [])]);
      clearTimeout(timer);
      running.delete(child);
      if (runWaitDir) rmSync(runWaitDir, { recursive: true, force: true });
      done({
        ok, output: output + extra, ...(killed !== mark ? { killed: true } : {}), ...(timedOut && !ok ? { timedOut: true as const } : {}),
        ...(code !== undefined ? { code } : {}), ...waited,
      });
    };
    child.on("error", (e) => end(false, `\n${e.message}`));
    child.on("close", (code) => end(code === 0, "", code));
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
  if (below.length) killedBelow.set(c, below.map((r) => r.pid));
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
  /** For tests: the wait between two tries of the install and build. */
  stepRetryWaitMs?: number;
  /** True: stop trying; the go-back is left for the next start. */
  stopped?: () => boolean;
  /** Redacts git's error text before it is logged or stored (the server passes its redactor). */
  redact?: (text: string) => string;
  /** For tests: git for the checks, the reset and the diff. */
  run?: GitRun;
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
 * False: it did not go back (or there was nothing to go back from). With `pending` kept, going back is left for the next start:
 * it was stopped, or the checkout could not be read. The next start, which calls this as "interrupted", goes back with the cause
 * and output lines kept in `pending`. Logs and stores fixed words and short SHAs, and, when git could not read or
 * reset the checkout, the git command and git's error (redacted, one line, at most 200 characters; an unreadable checkout is
 * only logged).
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
    // a go-back that was put off keeps its first cause: "interrupted" only says that this is a later start
    const stored = loaded.state.pending;
    const resumed = o.why === "interrupted" && stored?.from === from && stored.to === to ? stored : undefined;
    const why = resumed?.why ?? o.why;
    // each line is cut to the record's limit; how many are kept is decided where they are written
    const recoveryLines = (o.lines ?? resumed?.lines)?.map((l) => l.slice(0, 300));
    // a cut-off go-back is finished at the next start
    try {
      updateState((s) => { s.pending = { ...(s.pending ?? p!), from, to, phase: "apply", why, lines: recoveryLines?.slice(0, 5) }; }, file);
    } catch {
      o.log("the self-update record could not be written"); // going back matters more
    }
    o.log(`${CAUSE[why]}; going back to ${short(from)}`);

    let refused: string | undefined;
    let detail: string | undefined; // why the reset failed, for the record
    const run = o.run ?? git;
    const hidden = (text: string) => withoutDir(o.redact ? o.redact(text) : text, dir);
    const tries = { log: o.log, waitMs: o.stepRetryWaitMs, stopped: o.stopped };
    // an unconfirmed reading is no change: the record stays, and the next start finishes going back
    const unreadable = (failed: string): false => {
      o.log(`the checkout could not be read, so going back is left for the next start: ${gitErrorLine(failed, hidden)}`);
      return false;
    };
    // HEAD is `to`: the checks (HEAD, main, clean) run before every try of the reset, so a failed check is reported like a failed
    // reset. Another HEAD gets no reset: the check after this block decides.
    const head = await headWithTries(dir, run, { what: "the check of the checkout", ...tries });
    if (o.stopped?.()) return false;
    if (!head.ok) return unreadable(head.failed);
    if (head.head === to) {
      let moved = false;
      // the last probe that could not read HEAD, the branch or the tree (only a confirmed detached HEAD ends the recovery: see below)
      let unreadableProbe: string | undefined;
      let resetError = ""; // set once a reset reported a failure
      // A reset can report a failure (a timeout) after it moved the checkout: clean at `from` on main counts as done. An unreadable
      // checkout after it is a failed try, not a change. Undefined: not at `from`, so the check against `to` decides.
      const landed = async (): Promise<StepResult | undefined> => {
        if (!resetError) return undefined;
        const at = await checkoutState(dir, from, run);
        if (at.state === "same") {
          unreadableProbe = undefined;
          o.log(`the reset to ${short(from)} reported a failure, but the checkout is at ${short(from)}, so going back goes on: ${gitErrorLine(resetError, hidden)}`);
          return { ok: true, output: "" };
        }
        if (at.state === "unknown" && !at.detached) {
          unreadableProbe = at.failed;
          return { ok: false, output: at.failed };
        }
        return undefined;
      };
      const reset = await runWithTries(async () => {
        const early = await landed();
        if (early) return early;
        // the checkout may have changed during the wait: look again before every try
        const probe = await checkoutState(dir, to, run);
        if (probe.state === "changed") {
          moved = true;
          return { ok: false, output: "", killed: true };
        }
        if (probe.state === "unknown") {
          // a failed try: it is tried again within the limit
          unreadableProbe = probe.detached ? undefined : probe.failed;
          return { ok: false, output: probe.failed };
        }
        unreadableProbe = undefined;
        const r = await run(dir, ["reset", "--hard", "--quiet", from]);
        if (r.ok) return { ok: true, output: r.out };
        resetError = `git reset --hard failed: ${r.out}`;
        return (await landed()) ?? { ok: false, output: resetError };
      }, { what: `the reset to ${short(from)}`, log: o.log, waitMs: o.stepRetryWaitMs, stopped: o.stopped });
      if (!reset.ok && o.stopped?.()) return false; // stopped while trying: `pending.phase` stays "apply"; the next start goes back
      // every try of the checks failed to read the checkout: no change is confirmed, so the record stays
      if (!reset.ok && !moved && unreadableProbe !== undefined) return unreadable(unreadableProbe);
      if (!reset.ok && !moved) detail = `git could not reset the checkout${reset.output ? `: ${gitErrorLine(reset.output, hidden)}` : ""}`;
      if (!reset.ok) refused = moved ? CHANGED : detail;
    }
    if (!refused) {
      const now = await stateAfterReset(dir, from, run, { what: `the check of ${short(from)}`, ...tries });
      if (o.stopped?.()) return false; // `pending.phase` stays "apply"; the next start finishes going back
      if (now.state === "unknown") return unreadable(now.failed);
      if (now.state === "changed") refused = CHANGED;
    }
    if (!refused) {
      const differs = !(await run(dir, ["diff", "--quiet", from, to, "--", "package.json", "package-lock.json"])).ok;
      const install = stepOf(steps, "install");
      const build = stepOf(steps, "build");
      const tried = (step: UpdateStep, what: string) => runWithTries(() => runStep(step, dir), { what: `the ${what} of the previous version`, log: o.log, waitMs: o.stepRetryWaitMs, stopped: o.stopped });
      if (differs && install && !(await tried(install, "install")).ok) refused = "the previous version could not be installed";
      else if (o.stopped?.()) return false; // stopped after the install: `pending.phase` stays "apply"; the next start finishes going back
      else if (!build || !(await tried(build, "build")).ok) refused = "the previous version could not be built";
      // stopped while trying: leave `pending.phase = "apply"`; the next start finishes going back
      if (refused && o.stopped?.()) return false;
    }
    if (refused) o.log(refused);
    else o.log(`went back to ${short(from)}`);
    const backOk = !refused;
    try {
      updateState((s) => {
        const stage: FailStage = why === "apply" || why === "interrupted" ? "apply" : "start";
        const before = s.failed?.commit === to && s.failed.stage === "start" ? (s.failed.startTries ?? 1) : 0;
        const startTries = stage === "start" ? before + 1 : undefined;
        // after a first failed start the build stays tested: it is installed again once the machine is calm
        if (!(startTries !== undefined && startTries < START_TRIES && backOk && s.tested?.commit === to)) s.tested = undefined;
        s.pending = undefined;
        // the reset line stays next to the cause: the record holds at most 5 lines
        const failureLines = detail ? [...(recoveryLines ?? []).slice(-4), detail] : recoveryLines?.slice(0, 5);
        if (s.updated?.to === to) s.updated = undefined;
        // only a start that ran out of time looks like load; a first failed start leaves the schedule as it is
        const load = stage === "start" && why === "timeout";
        if (stage !== "start" || (startTries ?? 0) >= START_TRIES) s.later = scheduleLater(s.later, to, load, Date.now());
        s.failed = {
          commit: to,
          stage,
          ...(startTries !== undefined ? { startTries } : {}),
          ...(load ? { load: true as const } : {}),
          back: from,
          backOk,
          ...(failureLines?.length ? { lines: failureLines } : {}),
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
  /** How long it keeps asking (default 600 000, the longest a supervisor waits). There is always at least one probe. */
  untilMs?: number;
  /** The wait between two tries (default 5 000). */
  everyMs?: number;
  /** For tests: the wait itself. */
  sleep?: (ms: number) => Promise<void>;
  /** The least time left once an unreadable record can be read again (default GRACE_MS). */
  graceMs?: number;
  /** Under a guarding supervisor: an unreadable record does not end the call. */
  waitForRecord?: boolean;
  /** Called each time the record shows an unconfirmed install, before anything else happens with it. */
  onPending?: () => void;
  /** Called when a readable record has no unconfirmed install: there is nothing left to confirm. */
  onCleared?: () => void;
}

const pause = (ms: number) => new Promise<void>((r) => void setTimeout(r, ms).unref());

/** True when the record can be read and shows an install that waits for confirmation. */
export const startAwaitsConfirm = (file = updateFile()): boolean => loadUpdateState(file).state.pending?.phase === "installed";

/**
 * Called by the server once it listens: when it is the build of an install that is waiting for confirmation, clears the
 * record's `pending` and writes `updated`. It asks again until `untilMs` is over, while the record holds the same pending install.
 * Every other case logs a fixed line and leaves the record alone. True only when the record was written.
 */
export async function confirmStart(url: string, o: ConfirmOptions): Promise<boolean> {
  try {
    const file = o.file ?? updateFile();
    const answer = o.fetch ?? ((u: string) => fetch(u, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok));
    const wait = () => (o.sleep ?? pause)(o.everyMs ?? 5_000);
    const said = new Set<string>();
    const once = (m: string) => {
      if (!said.has(m)) o.log(`self-update: ${m}`);
      said.add(m);
    };
    const stop = (why: string) => (o.log(`self-update: ${why}; the start is not confirmed`), false);
    let end = Date.now() + (o.untilMs ?? 600_000);
    let unknown = false;
    let probed = false; // the first probe happens whatever the time says
    let why = "the server did not answer"; // what the last try failed on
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
      if (probed && Date.now() >= end) return stop(why);
      probed = true;
      why = "the server did not answer";
      if (!(await answer(`${url.replace(/\/$/, "")}/api/ready`).catch(() => false))) {
        if (Date.now() >= end) return stop(why);
        once(`${why}; asking again`);
        await wait();
        continue;
      }
      // from here to the write there is no await: the record, the claim and the write belong together
      const now = loadUpdateState(file);
      if (now.broken) {
        probed = false; // probe again once the record is back
        continue;
      }
      const same = (q: UpdateState["pending"]) => q?.to === p.to && q.phase === "installed" && q.stamp === p.stamp;
      if (!now.state.pending) {
        o.onCleared?.();
        return false;
      }
      if (!same(now.state.pending)) return stop("the install changed");
      if (!claimStart(file, p, "confirm")) return stop("the time to confirm has passed");
      let written = false;
      let other = false; // another process changed the record before the lock was taken
      try {
        written = updateState((s) => {
          if (!same(s.pending)) {
            other = true;
            return false;
          }
          s.pending = undefined;
          s.failed = undefined;
          s.later = undefined;
          s.tested = undefined;
          if (s.needsSupervisor === p.to) s.needsSupervisor = undefined;
          s.updated = { from: p.from, to: p.to, at: new Date().toISOString() };
        }, file);
      } catch {
        // locked or not writable: asked again below
      }
      if (written) {
        o.log(`self-update: now running ${short(p.to)}`);
        return true;
      }
      releaseClaim(file, p);
      if (other) continue; // the top of the loop reads what is there now
      why = "the record could not be written";
      if (Date.now() >= end) return stop(why);
      once(`${why}; asking again`);
      await wait();
    }
  } catch {
    return false;
  }
}

/** What the supervisor uses to guard the start of a new version. */
export function startGuard(log: (m: string) => void, o: { dir?: string; file?: string; steps?: UpdateStep[]; stepRetryWaitMs?: number } & Pick<StartGuard, "healthMs" | "pollMs" | "graceMs" | "load" | "loadStepMs" | "maxHealthMs" | "stallMs"> = {}): StartGuard {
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
    rollBack: (why, p, stopped) => rollBack({ why, pending: p, log, dir: o.dir, file: o.file, steps: o.steps, stepRetryWaitMs: o.stepRetryWaitMs, stopped }),
    claimTimeout: (p) => claimStart(o.file ?? updateFile(), p, "timeout"),
    reset: () => clearClaims(o.file ?? updateFile()),
    ...(o.graceMs !== undefined ? { graceMs: o.graceMs } : {}),
    ...(o.healthMs !== undefined ? { healthMs: o.healthMs } : {}),
    ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
    ...(o.load ? { load: o.load } : {}),
    ...(o.loadStepMs !== undefined ? { loadStepMs: o.loadStepMs } : {}),
    ...(o.maxHealthMs !== undefined ? { maxHealthMs: o.maxHealthMs } : {}),
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
  };
}

/** What the supervisor uses to start its own new code: the version of that code, and whether the record allows it. */
export function selfRestart(o: { dir?: string; file?: string } = {}): SelfRestart {
  const dir = o.dir ?? foundryDir();
  const dist = o.dir ? join(o.dir, "dist") : dirname(fileURLToPath(import.meta.url));
  return {
    code: () => supervisorCode(dist),
    commit: () => readVersion(dir)?.commit,
    // pending() is not enough: it hides a broken record, and a go-back that failed clears `pending` too
    mayRenew: () => {
      const { state, broken } = loadUpdateState(o.file);
      return !broken && !state.pending && state.failed?.backOk !== false;
    },
  };
}
