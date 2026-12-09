import { connect } from "node:net";
import { isEnvironmentFailure } from "../failure.js";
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

type Planned = Pick<RunSummary, "status" | "reason" | "history" | "failureNote" | "finishedAt" | "envRestarts">;

/**
 * What a watcher does with a failed run. Only a failure of the environment is restarted, never a failure of the code.
 * Pure: the clock and the backoff are arguments, so a test never waits.
 */
export function envRestart(run: Planned, now: number, backoff: readonly number[] = ENV_BACKOFF_MS): EnvRestart {
  if (!isEnvironmentFailure(run)) return { kind: "none" };
  const tries = Math.max(0, Math.trunc(run.envRestarts ?? 0));
  if (tries >= ENV_RESTART_MAX) return { kind: "spent", tries };
  const ended = Date.parse(run.finishedAt ?? "");
  const at = (Number.isFinite(ended) ? ended : 0) + (backoff[tries] ?? backoff.at(-1) ?? 0);
  return now >= at ? { kind: "due", tries } : { kind: "wait", at, tries };
}

/** The sentence of the comment on the story after the last restart failed too. */
export function envSpentSentence(): string {
  return `The Foundry restarted this run ${ENV_RESTART_MAX} times by itself after the network failed, and it failed the same way again. It stops trying: the cause is the network or the machine, not the code. Fix the connection, then resume the run on its page.`;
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
