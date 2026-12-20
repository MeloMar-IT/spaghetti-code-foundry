import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { KeptContainerStep, RunSummary } from "../engine/state.js";
import type { ContainerClient } from "./run-steps.js";

/**
 * A step of a run container that goes on while the server restarts (#1467): the record in `run.json` (`containerStep`), the keeper
 * object that the engine and the step process share, and the check on resume that the container and the step are still there.
 */

const REQUEST_ID_RE = /^[0-9a-f]{32}$/;
const MAX_STEP_ID = 200;
const PLACE_RE = /^[a-z][\w-]*$/; // the key rule of ConfigSchema.providers (src/config.ts)
/** How long the questions to the container service are retried on resume, and the pause between two tries. */
const WINDOW_MS = 30_000;
const TRY_MS = 2000;

/** The kept step could not be looked up (no confirmed answer): the run stays resumable with its container and record. */
export class KeptStepUnknownError extends Error {}

/** Whether `x` is a usable `containerStep` record: a 32-hex request id, a step id, byte counts that are safe non-negative integers. */
export function validKeptStep(x: unknown): x is KeptContainerStep {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const r = x as Record<string, unknown>;
  const bytes = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const place = r.place === undefined || (typeof r.place === "string" && PLACE_RE.test(r.place));
  return typeof r.requestId === "string" && REQUEST_ID_RE.test(r.requestId) && typeof r.stepId === "string" && r.stepId.length > 0 && r.stepId.length <= MAX_STEP_ID && bytes(r.stdoutBytes) && bytes(r.stderrBytes) && place;
}

/** What the step process (steps/process.ts) and the engine share about the step in flight. */
export interface StepKeeper {
  /** The top-level step that may go on through a restart, or undefined (a parallel step, a sub-flow, no step). */
  current(): string | undefined;
  /** Whether an abort with this reason leaves the step running. */
  keeps(reason: unknown): boolean;
  /** The kept step of an earlier process for the current step, once: the field is cleared at every call. */
  take(): KeptContainerStep | undefined;
  /** Records the step and saves the run. false when the save failed (the caller stops the step as it did before). Never throws. */
  kept(rec: Omit<KeptContainerStep, "stepId">): boolean;
}

export function runStepKeeper(summary: Pick<RunSummary, "containerStep">, o: { current: () => string | undefined; place?: () => string | undefined; save: () => void; restartReason: unknown; log?: (line: string) => void }): StepKeeper {
  return {
    current: o.current,
    keeps: (reason) => reason === o.restartReason && o.current() !== undefined,
    take() {
      const rec = summary.containerStep;
      delete summary.containerStep;
      return rec && rec.stepId === o.current() ? rec : undefined;
    },
    kept(rec) {
      const stepId = o.current();
      if (stepId === undefined) return false;
      const place = o.place?.();
      summary.containerStep = { requestId: rec.requestId, stepId, stdoutBytes: rec.stdoutBytes, stderrBytes: rec.stderrBytes, ...(place ? { place } : {}) };
      try {
        o.save();
        return true;
      } catch (e) {
        delete summary.containerStep;
        o.log?.(`! the step could not be kept for the restart: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    },
  };
}

/** Whether this try of `stepId` picks up the step that went on through a restart: it starts no process (#1618). */
export function keptPickup(engine: { container?: unknown; keptStepId?: string; summary: Pick<RunSummary, "containerStep"> }, stepId: string): boolean {
  return Boolean(engine.container) && engine.keptStepId === stepId && engine.summary.containerStep?.stepId === stepId;
}

/** Whether a top-level step ended while the record still names it: the step goes on in the container and nobody collected it (#1618). */
export function keptStepUncollected(summary: Pick<RunSummary, "containerStep">, stepId: string | null, o: { top: boolean; inContainer: boolean; aborted: boolean }): boolean {
  return o.top && o.inContainer && !o.aborted && stepId !== null && summary.containerStep?.stepId === stepId;
}

const MAX_WHY = 200;

export function keptStepWaitsLine(stepId: string, why: string): string {
  const short = (why.trim().split("\n")[0] ?? "").trim().slice(0, MAX_WHY);
  return `the step "${stepId}" that went on through the restart could not be picked up (${short}); the run container and the step are kept, resume the run to pick it up`;
}

export const KEPT_SIGN_IN_LINE = "the step that went on through the restart is picked up with the sign-in it started with";

const REPLAY_CHUNK = 64 * 1024;

/**
 * Reads the first `bytes` bytes of a stream of a step that went on through a restart (`<results>/<requestId>/stdout|stderr`, written by the
 * step runner in the container), chunk by chunk, so the parsers and collectors of the resumed step see the output the log already has.
 * Only a plain file in a plain folder is read (no link, no pipe). false when the file is missing, not plain or shorter than `bytes`.
 */
export function replayKeptOutput(resultsDir: string, requestId: string, name: "stdout" | "stderr", bytes: number, onChunk: (chunk: Buffer) => void): boolean {
  if (bytes === 0) return true;
  try {
    const dir = join(resultsDir, requestId);
    const d = lstatSync(dir);
    if (!d.isDirectory() || d.isSymbolicLink()) return false;
    const file = join(dir, name);
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size < bytes) return false;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) return false;
      const buf = Buffer.alloc(Math.min(REPLAY_CHUNK, bytes));
      for (let at = 0; at < bytes; ) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, bytes - at), at);
        if (n <= 0) return false;
        onChunk(Buffer.from(buf.subarray(0, n)));
        at += n;
      }
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((done) => {
    const t = setTimeout(end, ms);
    function end(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", end);
      done();
    }
    signal?.addEventListener("abort", end, { once: true });
  });

/**
 * Why the kept step cannot be reused (a text for the run log), or undefined when the container runs and the service knows the step.
 * "Gone" is decided only from a confirmed answer; a question that fails or times out is asked again until the window is over.
 */
export async function keptStepGone(
  client: ContainerClient,
  runId: string,
  kept: KeptContainerStep,
  resumeAt: string | undefined,
  signal?: AbortSignal,
  o: { windowMs?: number; stepMs?: number } = {},
): Promise<{ why: string; unknown?: true } | undefined> {
  if (resumeAt !== kept.stepId) return { why: "the run resumes at another step" };
  const until = Date.now() + (o.windowMs ?? WINDOW_MS);
  let unsure = "the run container service did not answer";
  do {
    try {
      const s = await client.request({ op: "status", runId }, { signal });
      // a refusal of `status` is a failure of Docker, not a confirmed absence: asked again
      if (s.ok) {
        if (s.state !== "running") return { why: "the run container is gone" };
        const r = await client.request({ op: "step", runId, stepId: kept.requestId }, { signal });
        // the service answered: it does not know the step (a restarted helper with no record of it)
        if (!r.ok) return { why: "the run container service does not know the step" };
        if (r.step) return undefined;
      } else unsure = `the run container service refused: ${s.error}`;
    } catch {
      // the service did not answer in time: asked again
    }
    if (signal?.aborted) return { why: "the run was stopped", unknown: true };
    await wait(o.stepMs ?? TRY_MS, signal);
  } while (Date.now() < until);
  // no confirmed answer: the container may still run the step, so it is not removed and the step is not run again
  return { why: unsure, unknown: true };
}

/**
 * Whether a kept step needs no model any more: it finished in its run container, or the container is gone. Only a confirmed
 * answer counts; a refused or failed question means "not ended", so the place stays taken (#1657 review). Never throws.
 */
export async function keptStepEnded(client: ContainerClient, runId: string, kept: KeptContainerStep): Promise<boolean> {
  try {
    const s = await client.request({ op: "status", runId });
    if (!s.ok) return false;
    if (s.state !== "running") return true;
    const r = await client.request({ op: "step", runId, stepId: kept.requestId });
    return r.ok && r.step?.state === "finished";
  } catch {
    return false;
  }
}
