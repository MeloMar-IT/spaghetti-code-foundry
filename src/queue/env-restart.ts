import { connect } from "node:net";
import { containerServiceFailed, isEnvironmentFailure, notAFixOf } from "../failure.js";
import type { RunSummary } from "../engine/state.js";

/** A run that failed because of its environment (a cut network) is restarted at most this many times. */
export const ENV_RESTART_MAX = 3;
/** The wait before the first, second and third restart, counted from the end of the failed run: 5, 15 and 45 minutes. */
export const ENV_BACKOFF_MS: readonly number[] = [5, 15, 45].map((m) => m * 60_000);

export type EnvRestart =
  | { kind: "none" }
  /** A restart is planned for `at` (ms); `tries` restarts were used. */
  | { kind: "wait"; at: number; tries: number }
  | { kind: "due"; tries: number }
  /** All restarts are used and the run failed again for the same kind of reason. */
  | { kind: "spent"; tries: number };

type Planned = Pick<RunSummary, "status" | "reason" | "history" | "failureNote" | "finishedAt" | "envRestarts" | "workspaceFailed">;

/**
 * What a watcher does with a failed run. Only a failure of the environment is restarted, never a failure of the code.
 * Pure: the clock and the backoff are arguments, so a test never waits.
 */
export function envRestart(run: Planned, now: number, backoff: readonly number[] = ENV_BACKOFF_MS): EnvRestart {
  if (!restartCause(run)) return { kind: "none" };
  const tries = Math.max(0, Math.trunc(run.envRestarts ?? 0));
  if (tries >= ENV_RESTART_MAX) return { kind: "spent", tries };
  const ended = Date.parse(run.finishedAt ?? "");
  const at = (Number.isFinite(ended) ? ended : 0) + (backoff[tries] ?? backoff.at(-1) ?? 0);
  return now >= at ? { kind: "due", tries } : { kind: "wait", at, tries };
}

export type RestartCause = "network" | "setup" | "limit";

/**
 * Why a failed run is restarted by itself, or `undefined` when it is not: the network failed, it failed before the work
 * started (setup), or it hit a usage limit. A test that was red before the change (`baseline`) has its own hold. Pure.
 */
export function restartCause(run: Planned): RestartCause | undefined {
  // A container service that did not answer has its own single retry (#1600): no restart of this kind, and no try used.
  if (containerServiceFailed(run)) return undefined;
  const k = notAFixOf(run);
  // A run with no step records is restarted only when its workspace failed: a refusal (policy, autonomy, governance) is a decision.
  if (k === "setup" && !run.history?.length && !run.workspaceFailed) return undefined;
  if (k === "network" || k === "setup" || k === "limit") return k;
  return k === undefined && isEnvironmentFailure(run) ? "network" : undefined;
}

/** The cause in a few words, for the log and the comment (fixed text only). */
export function restartWhy(cause: RestartCause): string {
  if (cause === "setup") return "it failed before the work started (workspace or branch setup)";
  if (cause === "limit") return "it hit a usage limit, not the code";
  return "the network failed, not the code";
}

/** The sentence of the comment on the story after the last restart failed too. */
export function envSpentSentence(cause: RestartCause = "network"): string {
  if (cause !== "network") return `The Foundry restarted this run ${ENV_RESTART_MAX} times by itself after ${restartWhy(cause)}, and it ended the same way again. It stops trying: the cause is not the code. Fix the cause, then resume the run on its page.`;
  return `The Foundry restarted this run ${ENV_RESTART_MAX} times by itself after the network failed, and it failed the same way again. It stops trying: the cause is the network or the machine, not the code. Fix the connection, then resume the run on its page.`;
}

/**
 * The waits before the first, second and third retry of a run that stopped on a usage limit. Longer than for the network:
 * a provider's limit can take hours to reset.
 */
export const LIMIT_BACKOFF_MS: readonly number[] = [30, 120, 360].map((m) => m * 60_000);

/** When a run that stopped on a usage limit is tried again, at most `ENV_RESTART_MAX` times. Pure. */
export function limitRestart(run: Pick<RunSummary, "startedAt" | "finishedAt" | "envRestarts">, now: number): EnvRestart {
  const tries = Math.max(0, Math.trunc(run.envRestarts ?? 0));
  if (tries >= ENV_RESTART_MAX) return { kind: "spent", tries };
  const ended = Date.parse(run.finishedAt ?? run.startedAt);
  const at = (Number.isFinite(ended) ? ended : 0) + (LIMIT_BACKOFF_MS[tries] ?? 0);
  return now >= at ? { kind: "due", tries } : { kind: "wait", at, tries };
}

/** The marker of the comment after the last retry on a usage limit. */
export function limitSpentMarker(runId: string): string {
  return `<!-- claude-factory run=${runId} limit-spent -->`;
}

/** The comment after the last retry on a usage limit failed too. */
export function limitSpentComment(runId: string): string {
  return `${envSpentSentence("limit")}\n\n${limitSpentMarker(runId)}`;
}

/** Does the issue show that comment already? Also in the form it had before it got a marker of its own. */
export function hasLimitSpentNote(comments: readonly { body: string }[], runId: string): boolean {
  const before = `<!-- claude-factory run=${runId} -->`;
  return comments.some((c) => c.body.includes(limitSpentMarker(runId)) || (c.body.includes(before) && c.body.includes(envSpentSentence("limit"))));
}

/** The sentence of the comment when the tests were still red before the change after the last new try. */
export function baselineSpentSentence(): string {
  return `The tests failed before any change in the first run and in ${ENV_RESTART_MAX} more after it. The Foundry stops trying: fix the tests on the base branch, then resume the run on its page or remove the failed label.`;
}

/** A cheap check that GitHub can be reached: a TCP connection to port 443, up to 5 seconds. Never throws. */
export function githubReachable(host = "github.com", timeoutMs = 5000): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port: 443 });
    const end = (ok: boolean) => { socket.destroy(); done(ok); };
    socket.setTimeout(timeoutMs, () => end(false));
    socket.once("connect", () => end(true));
    socket.once("error", () => end(false));
  });
}
