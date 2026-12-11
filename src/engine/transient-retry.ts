import { isAuthError, isTransientError } from "../agents/targets.js";
import { isTimedOut } from "../errors.js";
import type { Step } from "../flow/schema.js";

/** Why a shell step is tried again: a brief outage (always 2 retries) or any other failure (`shellFailureRetries()`). */
export type ShellRetryCause = "outage" | "failure";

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

export interface ShellRetryAsk {
  stepType: Step["type"];
  ownFailurePath: boolean;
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

/** Whether a failed shell step is tried again after a brief outage or a failure, and after how long. */
export function shellRetryAction(o: ShellRetryAsk): ShellRetry | undefined {
  if (o.stepType !== "shell" || o.ownFailurePath || o.accessFailed || o.envFailed) return undefined;
  if (o.ranAndFailed === false) return undefined;
  if (isTimedOut(o.error) || o.error === "cancelled") return undefined;
  if (isAuthError(o.error, o.output)) return undefined;
  const outage = isTransientError(o.error, o.output);
  const of = outage ? SHELL_RETRIES : (o.failureRetries ?? 0);
  if (o.tries >= of) return undefined;
  const waits = transientWaits();
  return { attempt: o.tries + 1, of, waitMs: waits[Math.min(o.tries, waits.length - 1)] ?? 0, cause: outage ? "outage" : "failure" };
}

function firstLine(error: string | undefined, output: string): string {
  // the classified outage text is often in the output, not in "exit code 1"
  const text = isTransientError(undefined, output) ? output : error || output;
  return (text.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 120);
}

export function shellRetryLine(step: string, error: string | undefined, output: string, a: ShellRetry): string {
  return `    ↻ ${step}: ${firstLine(error, output)} — trying again in ${Math.round(a.waitMs / 1000)}s (retry ${a.attempt} of ${a.of})`;
}

export function noRetryLeftLine(step: string, tries: number): string {
  return `    ! ${step}: still failing after ${tries + 1} tries — no retry left`;
}
