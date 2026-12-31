import { basename, dirname } from "node:path";
import { isAuthError, isTransientError } from "../agents/targets.js";
import { isAgentCrash, isTimedOut } from "../errors.js";
import { RESERVED_TARGETS } from "../flow/schema.js";
import type { Step } from "../flow/schema.js";
import { SLOT_WAITS_DIR } from "../steps/slot-waits.js";

/**
 * Why a step is tried again: a brief outage (always 2 retries, also for a step whose on_failure names a handler), its own test run did not start, or any other failure
 * (both `shellFailureRetries()`), or a crashed top-level agent step (`agentFailureRetries()`).
 */
export type ShellRetryCause = "outage" | "failure" | "not-run" | "agent";

/** How many times a shell step is tried again after a brief outage (3 tries in all). */
export const SHELL_RETRIES = 2;

const DEFAULT_WAITS = [60000, 180000];

/** Waits before each retry of a briefly unavailable service (1 and 3 minutes; tests set them short). */
export function transientWaits(): number[] {
  const raw = process.env.FACTORY_TRANSIENT_RETRY_MS;
  if (raw === undefined || raw.trim() === "") return [...DEFAULT_WAITS];
  const waits = raw.split(",").map((v) => (v.trim() === "" ? Number.NaN : Number(v)));
  if (waits.length === 0 || waits.some((w) => !Number.isFinite(w) || w < 0)) return [...DEFAULT_WAITS];
  return waits;
}

/** Sleeps, unless the run is cancelled meanwhile (then false). Timer and listener are always removed. */
export function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** How many times a shell step with a plain failure is tried again: FACTORY_SHELL_FAILURE_RETRIES (0 to 5), default 2. */
export function shellFailureRetries(): number {
  const raw = process.env.FACTORY_SHELL_FAILURE_RETRIES ?? "";
  if (!/^\d+$/.test(raw)) return 2;
  const n = Number.parseInt(raw, 10);
  return n <= 5 ? n : 2;
}

/** True for a shell step whose `on_failure` names another step (not next, end, fail or stop). */
export function hasFailureHandler(step: { type: Step["type"]; on_failure?: string }): boolean {
  return step.type === "shell" && typeof step.on_failure === "string" && step.on_failure !== "" && !(RESERVED_TARGETS as readonly string[]).includes(step.on_failure);
}

export interface ShellRetryAsk {
  stepType: Step["type"];
  ownFailurePath: boolean;
  /** on_failure names another step: a brief outage is tried again before it is followed */
  failureHandler?: boolean;
  /** This step's own test run did not start: test-slot could not record it. Tried again also with a failure path. */
  notRun?: boolean;
  error?: string;
  output: string;
  accessFailed: boolean;
  envFailed?: boolean;
  /** true when the command itself failed (not only a check on its result) */
  ranAndFailed?: boolean;
  tries: number;
  /** retries for a failure that is not an outage (default 0) */
  failureRetries?: number;
}

export interface ShellRetry {
  attempt: number;
  of: number;
  waitMs: number;
  cause: ShellRetryCause;
}

// The words of tools/test-slot when it cannot write its record of the run: nothing was started then.
const NOT_RECORDED_START = "test-slot: cannot record the test run in ";
const NOT_RECORDED_END = " — not running";
const NOT_RECORDED_RESULT = "result: FAILED (exit 75)";

/**
 * True when the step of this log file failed because test-slot could not record its test run. The line must name the step's
 * own folder (a step may quote another step's output). The order of the lines is not known: the output is stdout and then
 * stderr (steps/shell.ts), so a refusal on stderr can sit after tests that ran on stdout. Therefore a test summary that does
 * not say exit 75 anywhere in the output rules the refusal out (the flows print one `result:` line after every test run).
 * A test run without such a line is not told apart from a refusal here: the refusal line is then the only evidence.
 */
export function ownTestRunNotStarted(output: string, logFile: string): boolean {
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const own = basename(logFile).replace(/\.log$/, "");
  const refused = lines.some((l) => {
    if (!l.startsWith(NOT_RECORDED_START) || !l.endsWith(NOT_RECORDED_END)) return false;
    const dir = l.slice(NOT_RECORDED_START.length, -NOT_RECORDED_END.length);
    return basename(dir) === own && basename(dirname(dir)) === SLOT_WAITS_DIR;
  });
  return refused && lines.every((l) => !l.startsWith("result:") || l === NOT_RECORDED_RESULT);
}

/** Whether a failed shell step is tried again after a brief outage or a failure, and after how long. */
export function shellRetryAction(o: ShellRetryAsk): ShellRetry | undefined {
  if (o.stepType !== "shell" || o.accessFailed || o.envFailed) return undefined;
  if (o.ranAndFailed === false) return undefined;
  if (isTimedOut(o.error) || o.error === "cancelled") return undefined;
  if (isAuthError(o.error, o.output)) return undefined;
  const outage = isTransientError(o.error, o.output);
  if (o.ownFailurePath && !o.notRun && !(outage && o.failureHandler)) return undefined;
  const cause: ShellRetryCause = o.notRun ? "not-run" : outage ? "outage" : "failure";
  const of = cause === "outage" ? SHELL_RETRIES : (o.failureRetries ?? 0);
  if (o.tries >= of) return undefined;
  const waits = transientWaits();
  return { attempt: o.tries + 1, of, waitMs: waits[Math.min(o.tries, waits.length - 1)] ?? 0, cause };
}

/** How many times a crashed top-level agent step is tried again: FACTORY_AGENT_FAILURE_RETRIES (0 to 5), default 2. */
export function agentFailureRetries(): number {
  const raw = process.env.FACTORY_AGENT_FAILURE_RETRIES ?? "";
  if (!/^\d+$/.test(raw)) return 2;
  const n = Number.parseInt(raw, 10);
  return n <= 5 ? n : 2;
}

export interface StepRetryAsk extends ShellRetryAsk {
  /** retries for a crashed agent step (default 0: none) */
  agentRetries?: number;
  /** the adapter saw the agent's execution fail (a structured event), not only the text of the error */
  crashed?: boolean;
  /** the broker carried out repository requests, or a connector may have written, in this try (pushes, pull requests, comments or connector writes), so a repeat could repeat them */
  externalEffects?: boolean;
}

/** Whether a crashed agent step is tried again, and after how long. */
export function agentRetryAction(o: StepRetryAsk): ShellRetry | undefined {
  if (o.stepType !== "claude" || o.ownFailurePath || o.accessFailed || o.envFailed || o.ranAndFailed === false) return undefined;
  if (o.externalEffects) return undefined;
  if (!(o.crashed || isAgentCrash(o.error)) || isAuthError(o.error, o.output)) return undefined;
  const of = o.agentRetries ?? 0;
  if (o.tries >= of) return undefined;
  const waits = transientWaits();
  return { attempt: o.tries + 1, of, waitMs: waits[Math.min(o.tries, waits.length - 1)] ?? 0, cause: "agent" };
}

/** The retry of a failed step: agent steps by `agentRetryAction`, all others by `shellRetryAction`. */
export function stepRetryAction(o: StepRetryAsk): ShellRetry | undefined {
  return o.stepType === "claude" ? agentRetryAction(o) : shellRetryAction(o);
}

/** True when a step was tried again and still fails: the "no retry left" line is due. */
export function noRetryLeft(o: Pick<StepRetryAsk, "stepType" | "ownFailurePath" | "notRun" | "error" | "ranAndFailed" | "tries" | "crashed" | "externalEffects"> & Partial<Pick<StepRetryAsk, "output" | "failureHandler">>): boolean {
  if (o.tries <= 0 || !o.ranAndFailed) return false;
  if (o.stepType === "shell") return !o.ownFailurePath || o.notRun === true || (o.failureHandler === true && isTransientError(o.error, o.output ?? ""));
  if (o.stepType === "claude") return !o.ownFailurePath && !o.externalEffects && (o.crashed === true || isAgentCrash(o.error));
  return false;
}

function firstLine(error: string | undefined, output: string): string {
  // the classified outage text is often in the output, not in "exit code 1"
  const text = isTransientError(undefined, output) ? output : error || output;
  return (text.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 120);
}

export function shellRetryLine(step: string, error: string | undefined, output: string, a: ShellRetry): string {
  const why = a.cause === "not-run" ? "the tests did not start (test-slot could not record the test run)" : firstLine(error, output);
  return `    ↻ ${step}: ${why} — trying again in ${Math.round(a.waitMs / 1000)}s (retry ${a.attempt} of ${a.of})`;
}

export interface AgentOutageAsk {
  error?: string;
  output: string;
  /** outage retries already used (blips - blipsBefore) */
  used: number;
  /** waits before each retry, from transientWaits(); its length is the limit */
  waits: number[];
}

/** Whether an agent try that could not reach its AI service is tried again in the same step, and after how long. */
export function agentOutageRetry(o: AgentOutageAsk): ShellRetry | undefined {
  if (!isTransientError(o.error, o.output) || isAuthError(o.error, o.output)) return undefined;
  const of = o.waits.length;
  if (o.used >= of) return undefined;
  return { attempt: o.used + 1, of, waitMs: o.waits[o.used] ?? 0, cause: "outage" };
}

/** True when the outage retries of an agent step were used and the try still could not reach the service. */
export function agentOutageSpent(o: AgentOutageAsk): boolean {
  return o.used > 0 && o.used >= o.waits.length && isTransientError(o.error, o.output) && !isAuthError(o.error, o.output);
}

/** The last line of an agent step whose outage retries are used up (no count: a fallback model shares the budget). */
export function agentOutageStopLine(label: string): string {
  return `    ! ${label}: still unavailable — no retry left, the run pauses`;
}

export function noRetryLeftLine(step: string, tries: number): string {
  return `    ! ${step}: still failing after ${tries + 1} tries — no retry left`;
}
