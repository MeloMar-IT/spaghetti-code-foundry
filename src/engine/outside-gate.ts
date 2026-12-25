import type { ApprovalStep } from "../flow/schema.js";
import { cleanReason } from "../plugins/checks.js";
import { OUTSIDE_GATE_TIMEOUT_MS, suppliedOutsideGate, type OutsideGateAnswer, type OutsideGateRequest, type OutsideWait } from "../plugins/outside-gates.js";
import type { StepResult } from "./execute.js";
import { baseFacts, repositoryFact } from "./policy-hooks.js";
import type { RunSummary } from "./state.js";
import { pause } from "./transient-retry.js";

/**
 * An `approval` step with `outside:` (#1772): a gate that a plugin supplies answers instead of a person. The run waits in the
 * step by asking the gate at once and then every `every_sec` until it passes, refuses or `wait_sec` is over. It fails closed:
 * no gate, three failed calls in a row or no decision in time stop the run, and a resume asks again.
 */

export interface OutsideSpec {
  gate: string;
  wait_for: OutsideWait;
  every_sec?: number | undefined;
  wait_sec?: number | undefined;
}
export const DEFAULT_EVERY_SEC = 30;
export const DEFAULT_WAIT_SEC = 3600;
export const MAX_FAILS_IN_A_ROW = 3;

/** The facts a gate gets (ids and counts only, no task, issue text or path), without the attempt. */
export function outsideRequestBase(summary: Pick<RunSummary, "runId" | "flow" | "flowDef" | "vars" | "owner" | "workspace" | "branch">, stepId: string, visit: number, wait: OutsideWait): Omit<OutsideGateRequest, "attempt"> {
  const facts = baseFacts(summary);
  const n = Number(summary.vars?.issue);
  const repository = repositoryFact(summary.vars);
  return {
    wait,
    runId: summary.runId,
    flow: String(facts.flow ?? summary.flow),
    workspace: summary.workspace ?? "default",
    step: stepId,
    visit,
    ...(repository ? { repository } : {}),
    ...(Number.isInteger(n) && n > 0 ? { issue: n } : {}),
    ...(summary.branch ? { branch: summary.branch } : {}),
  };
}

export type OutsideWaitResult =
  | { kind: "passed" | "refused"; plugin: string; answer: OutsideGateAnswer }
  | { kind: "stop"; reason: string }
  | { kind: "cancelled" };

export interface OutsideWaitDeps {
  log: (line: string) => void;
  signal?: AbortSignal | undefined;
  /** True when this driver lost the run: the wait ends without a result. */
  lost?: (() => boolean) | undefined;
  /** Sleeps; false when `signal` ended the sleep. Default: `pause`. */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<boolean>) | undefined;
  now?: (() => number) | undefined;
  message?: string | undefined;
}

const minutes = (sec: number): string => (sec < 60 ? `${sec} s` : `${Math.round(sec / 60)} min`);

/** Asks the gate until it decides. A cancel, a restart or a lost driver ends the wait with "cancelled". */
export async function waitForOutsideGate(spec: OutsideSpec, base: Omit<OutsideGateRequest, "attempt">, deps: OutsideWaitDeps): Promise<OutsideWaitResult> {
  const everyMs = (spec.every_sec ?? DEFAULT_EVERY_SEC) * 1000;
  const waitSec = spec.wait_sec ?? DEFAULT_WAIT_SEC;
  const sleep = deps.sleep ?? pause;
  const now = deps.now ?? Date.now;
  const deadline = now() + waitSec * 1000;
  const g = spec.gate;
  deps.log(`⏳ waiting for outside gate "${g}" (${spec.wait_for})${deps.message ? `: ${deps.message}` : ""}`);
  let attempt = 0;
  let fails = 0;
  let lastPending: string | undefined;
  const ended = (): boolean => deps.signal?.aborted === true || deps.lost?.() === true;
  const undecided = (): OutsideWaitResult => ({ kind: "stop", reason: `outside gate "${g}" did not decide within ${minutes(waitSec)} — resume the run to ask again` });
  for (;;) {
    if (ended()) return { kind: "cancelled" };
    // no call starts once the wait is over, and a call is cut at the end of the wait
    const left = deadline - now();
    if (left <= 0) return undecided();
    const handle = suppliedOutsideGate(g, { timeoutMs: Math.min(OUTSIDE_GATE_TIMEOUT_MS, left) });
    if (!handle) return { kind: "stop", reason: `no plugin supplies the outside gate "${g}"` };
    attempt++;
    let answer: OutsideGateAnswer | undefined;
    try {
      answer = await handle.ask({ ...base, attempt }, deps.signal);
    } catch {
      answer = undefined;
    }
    if (ended()) return { kind: "cancelled" };
    // an answer that arrives after the wait is over is dropped: no decision was made in time
    if (now() >= deadline) return undecided();
    if (answer === undefined) {
      fails++;
      if (fails >= MAX_FAILS_IN_A_ROW) return { kind: "stop", reason: `outside gate "${g}" could not be asked ${MAX_FAILS_IN_A_ROW} times in a row — resume the run to ask again` };
      deps.log(`! plugin ${handle.plugin} · gate ${g}: the call failed — asking again in ${Math.round(everyMs / 1000)} s`);
    } else {
      fails = 0;
      const reason = answer.reason ?? "";
      if (answer.state === "passed" || answer.state === "refused") {
        deps.log(`· plugin ${handle.plugin} · gate ${g}: ${answer.state}${reason ? ` — ${reason}` : ""}`);
        return { kind: answer.state, plugin: handle.plugin, answer };
      }
      const shown = cleanReason(answer.reason);
      if (shown !== lastPending) deps.log(`· plugin ${handle.plugin} · gate ${g}: pending — ${shown}`);
      lastPending = shown;
    }
    const slept = await sleep(Math.min(everyMs, deadline - now()), deps.signal);
    if (!slept || ended()) return { kind: "cancelled" };
  }
}

const checkLines = (a: OutsideGateAnswer): string =>
  (a.checks ?? []).map((c) => `\n- ${c.name}: ${c.state}${c.summary ? ` — ${c.summary}` : ""}`).join("");

/**
 * The result of a gate step. "cancelled" when the wait was ended from outside (nothing is recorded; the step runs again on resume).
 * `beforePass` runs on a passed answer, before the step succeeds: a result it gives (a refusal by policy) replaces the pass.
 */
export async function outsideGateStep(
  step: Pick<ApprovalStep, "on_failure"> & { outside: OutsideSpec },
  base: Omit<OutsideGateRequest, "attempt">,
  deps: OutsideWaitDeps & { beforePass?: (() => StepResult | undefined) | undefined },
): Promise<StepResult | "cancelled"> {
  const r = await waitForOutsideGate(step.outside, base, deps);
  if (r.kind === "cancelled") return "cancelled";
  if (r.kind === "stop") return { ok: false, output: r.reason, error: r.reason, outsideStop: r.reason };
  const g = step.outside.gate;
  const reason = r.answer.reason ?? "";
  if (r.kind === "passed") {
    const denied = deps.beforePass?.();
    if (denied) return denied;
    return { ok: true, output: `passed by plugin ${r.plugin} (gate ${g})${reason ? `: ${reason}` : ""}${checkLines(r.answer)}` };
  }
  const why = reason || "no reason given";
  const stop = `stopped by plugin ${r.plugin}: ${why}`;
  return {
    ok: false,
    output: `refused by plugin ${r.plugin} (gate ${g}): ${why}${checkLines(r.answer)}`,
    error: stop,
    ...(step.on_failure === undefined ? { outsideStop: stop } : {}),
  };
}
