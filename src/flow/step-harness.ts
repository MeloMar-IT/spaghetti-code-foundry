/**
 * Runs one shell step of a flow on its own, for flow authors and tests. The command and the environment come from the
 * engine's own code (renderTrusted, stepEnv), so they cannot drift from a real run. Not given: a push grant, repository
 * access, the OS sandbox or Docker, learnings, `fail_if` and `routes`. Ambient credentials of this process stay.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, posix, resolve } from "node:path";
import { loadConfig, type Config } from "../config.js";
import { SHELL_TEMPLATE_ROOTS, stepEnv, type Scope, type StepContext, type StepEnvEngine } from "../engine/execute.js";
import { stepMaxOutput, TOOLS_DIR } from "../engine/guards.js";
import { renderTrusted, stepTypesOf } from "../engine/untrusted.js";
import { isTimedOut } from "../errors.js";
import { inheritedEnv } from "../steps/process.js";
import { runShell } from "../steps/shell.js";
import type { Flow, ShellStep } from "./schema.js";
import { compareCodeUnits } from "../code-unit-order.js";

export class StepHarnessError extends Error {}

/** The limit of a harnessed step that has none in its flow (10 minutes). */
export const HARNESS_TIMEOUT_MS = 10 * 60 * 1000;

export interface StepHarnessOptions {
  flow: Flow;
  stepId: string;
  /** Where the step runs. Must exist. */
  workspace: string;
  /** `{{run.dir}}`. Must exist. */
  runDir: string;
  /** Over the flow's own `vars`. */
  vars?: Record<string, string>;
  /** Outputs of earlier steps, in run order. */
  outputs?: Array<[stepId: string, output: string]>;
  task?: string;
  branch?: string;
  runId?: string;
  /** A folder of fake tools, put first on PATH. */
  fakeTools?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  config?: Config;
  /** Default: a private temporary folder. */
  lockDir?: string;
  /** More variables, over the engine's own: stands in for what the engine sets from repository access (a test of a clone step). `undefined` removes an inherited variable. */
  env?: Record<string, string | undefined>;
}

export interface StepHarnessResult {
  stepId: string;
  command: string;
  ok: boolean;
  exitCode: number | null;
  output: string;
  stderr: string;
  error?: string;
  timedOut: boolean;
  cancelled: boolean;
  /** Relative paths with "/", sorted, without .git. */
  runFiles: string[];
  workspaceFiles: string[];
}

export interface StepExpectations {
  exitCode?: number;
  runFiles?: string[];
  workspaceFiles?: string[];
}

export interface CheckLine {
  ok: boolean;
  line: string;
}

/** The step to test: a top-level shell step of the flow. */
export function harnessStep(flow: Flow, stepId: string): ShellStep {
  const step = flow.steps.find((s) => s.id === stepId);
  if (!step) throw new StepHarnessError(`flow "${flow.name}" has no step "${stepId}" (steps: ${flow.steps.map((s) => s.id).join(", ")})`);
  if (step.type !== "shell") throw new StepHarnessError(`step "${stepId}" is a ${step.type} step; only shell steps can be tested alone`);
  return step;
}

/** The files below a folder. Links are listed, not followed. A folder that is not there has no files. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch (e) {
      // the step (or something it left running) may have removed it
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk("");
  return out.sort(compareCodeUnits);
}

function context(o: StepHarnessOptions): StepContext {
  const outputs = o.outputs ?? [];
  const steps = Object.fromEntries(
    outputs.map(([id, output]) => [id, { ok: true, output, error: "", exit_code: 0, session_id: "", codex_home: "", agent: "", skills_digest: "", visit: 1 }]),
  );
  return {
    task: o.task ?? "",
    vars: { ...o.flow.vars, ...o.vars },
    workdir: o.workspace,
    run: { id: o.runId ?? "step-harness", dir: o.runDir, branch: o.branch ?? "", history: outputs.map(([id]) => `- ${id}: ok`).join("\n") },
    steps,
    learnings: "",
  };
}

/** The whole environment of the step: this process's, without any live run's FACTORY_ / SCF_ values, then the engine's. */
export function harnessEnv(o: StepHarnessOptions & { step: ShellStep; lockDir: string; testedDir: string; homeDir: string }): Record<string, string> {
  const ctx = context(o);
  const baseEnv: Record<string, string> = {
    FACTORY_TASK: o.task ?? "",
    FACTORY_RUN_ID: o.runId ?? "step-harness",
    FACTORY_WORKDIR: o.workspace,
    FACTORY_BRANCH: o.branch ?? "",
    FACTORY_TOOLS: TOOLS_DIR,
    FACTORY_BASE_SHA: "",
    // inherited FACTORY_ values are stripped above, so a harnessed step never reaches a real osv-scanner; a test overrides it with `env`
    FACTORY_OSV_BIN: join(o.homeDir, "no-osv-scanner"),
    // private folders: a tool never touches the locks, the tested state or anything else in the real data folder
    FACTORY_HOME: o.homeDir,
    FACTORY_LOCK_DIR: o.lockDir,
    FACTORY_TESTED_DIR: o.testedDir,
  };
  const scope: Scope = { flow: o.flow, ctx, visits: {}, prefix: "", depth: 0 };
  const engine: StepEnvEngine = {
    baseEnv,
    config: o.config ?? loadConfig(),
    runsDir: o.runDir,
    summary: { history: (o.outputs ?? []).map(([id]) => ({ id })), runDir: o.runDir },
  };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(inheritedEnv())) if (v !== undefined && !/^(FACTORY_|SCF_)/.test(k)) env[k] = v;
  Object.assign(env, stepEnv(scope, engine, o.step));
  for (const [k, v] of Object.entries(o.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  if (o.fakeTools) env.PATH = [o.fakeTools, env.PATH].filter(Boolean).join(delimiter);
  return env;
}

function folder(path: string, what: string): string {
  const full = resolve(path);
  if (!existsSync(full) || !statSync(full).isDirectory()) throw new StepHarnessError(`the ${what} ${full} is not a folder`);
  return full;
}

/**
 * The time limit of a harnessed step: the option, then the step's or the flow's `timeout_sec`, then HARNESS_TIMEOUT_MS.
 * A flow without a limit still gets one here, so an unattended check cannot hang for ever.
 */
export function harnessTimeoutMs(flow: Flow, step: ShellStep, timeoutMs?: number): number {
  if (timeoutMs !== undefined) return timeoutMs;
  const sec = step.timeout_sec ?? flow.defaults.timeout_sec;
  return sec ? sec * 1000 : HARNESS_TIMEOUT_MS;
}

export async function runShellStepAlone(given: StepHarnessOptions): Promise<StepHarnessResult> {
  const step = harnessStep(given.flow, given.stepId);
  const o: StepHarnessOptions = {
    ...given,
    workspace: folder(given.workspace, "workspace"),
    runDir: folder(given.runDir, "run folder"),
    ...(given.fakeTools !== undefined ? { fakeTools: folder(given.fakeTools, "fake tools folder") } : {}),
  };
  const own = mkdtempSync(join(tmpdir(), "scf-step-"));
  try {
    const lockDir = o.lockDir ? resolve(o.lockDir) : join(own, "locks");
    const homeDir = join(own, "home");
    mkdirSync(homeDir);
    const command = renderTrusted(step.run, context(o), stepTypesOf(o.flow), SHELL_TEMPLATE_ROOTS);
    const r = await runShell({
      command,
      cwd: o.workspace,
      env: harnessEnv({ ...o, step, lockDir, homeDir, testedDir: join(own, "tested") }),
      cleanEnv: true,
      logFile: join(own, "step.log"),
      timeoutMs: harnessTimeoutMs(o.flow, step, o.timeoutMs),
      signal: o.signal,
      maxOutput: stepMaxOutput(step, 0, o.flow.name),
    });
    return {
      stepId: step.id,
      command,
      ok: r.ok,
      exitCode: r.exitCode,
      output: r.output,
      stderr: r.stderr,
      ...(r.error ? { error: r.error } : {}),
      timedOut: isTimedOut(r.error),
      cancelled: r.error === "cancelled",
      runFiles: listFiles(o.runDir),
      workspaceFiles: listFiles(o.workspace),
    };
  } finally {
    try {
      rmSync(own, { recursive: true, force: true });
    } catch {
      // a leftover temporary folder must not replace the result or the real error
    }
  }
}

/** One line per check. A timeout or a cancel fails the exit code check, whatever the number is. */
export function checkStepResult(r: StepHarnessResult, e: StepExpectations): CheckLine[] {
  const want = e.exitCode ?? 0;
  const lines: CheckLine[] = [];
  const add = (ok: boolean, line: string) => lines.push({ ok, line: `${ok ? "✔" : "✘"} ${line}` });
  if (r.timedOut || r.cancelled) add(false, `exit code: ${r.error}`);
  else if (r.exitCode === want) add(true, `exit code ${want}`);
  else add(false, `exit code: expected ${want}, got ${r.exitCode}`);
  const files = (label: string, wanted: string[], there: string[]) => {
    for (const p of wanted) {
      const path = posix.normalize(p);
      if (isAbsolute(p) || path === "." || path === ".." || path.startsWith("../")) add(false, `${label} ${p}: not inside the folder`);
      else if (there.includes(path)) add(true, `${label} ${p}`);
      else add(false, `${label} ${p}: missing`);
    }
  };
  files("workspace file", e.workspaceFiles ?? [], r.workspaceFiles);
  files("run file", e.runFiles ?? [], r.runFiles);
  return lines;
}
