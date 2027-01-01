import type { Flow, Step } from "../flow/schema.js";
import { isTimedOut } from "../errors.js";
import { isFoundryComment, type Comment } from "../github.js";
import { isTimeLimitStop, TEST_SLOT_WAIT_STEP, type RunBrief, type RunSummary, type StepRecord, type TimeLimitEvent } from "./state.js";

/**
 * Retries by themselves (auto_retry.timeouts): a step of a watcher story run that ran out of time stops the run
 * (instead of failing it), and the watcher resumes it. The decisions are here, apart from the engine, so they can be tested alone.
 */

/** The stop reason, and the text of the issue comment (only the step id and numbers: no untrusted text). */
export function timeLimitReason(step: string, attempt: number, of: number): string {
  return `ran out of time in \`${step}\`; trying again (${attempt} of ${of})`;
}

/** A run of a watcher for one issue (a story). Runs started by a person or by the command line are not. */
export function isStoryRun(s: Pick<RunSummary, "source" | "vars" | "localTest">): boolean {
  return !s.localTest && /^watcher \S+ issue #\d+$/.test(s.source ?? "") && typeof s.vars?.issue === "string" && s.vars.issue !== "";
}

const startedEvents = (events: unknown): TimeLimitEvent[] =>
  Array.isArray(events) ? events.filter((e): e is TimeLimitEvent => !!e && typeof e === "object" && typeof (e as TimeLimitEvent).startedAt === "string") : [];

/** The retries of a story that began: the run's own, and those of the other runs of the same issue. */
export function timeLimitsUsed(
  own: Pick<RunSummary, "runId" | "timeLimits" | "vars">,
  briefs: readonly Pick<RunBrief, "runId" | "githubRepo" | "issue" | "timeLimits">[],
  step?: string,
): number {
  const mine = (events: unknown): number => startedEvents(events).filter((e) => step === undefined || e.step === step).length;
  let n = mine(own.timeLimits);
  const repo = own.vars?.github_repo;
  const issue = own.vars?.issue;
  if (!repo || !issue) return n;
  for (const b of briefs) {
    if (b.runId === own.runId || b.githubRepo !== repo || b.issue !== issue) continue;
    n += mine(b.timeLimits);
  }
  return n;
}

type RetryAsk = {
  top: boolean;
  stepType: Step["type"];
  /** The step names its own failure path (`on_failure`, also `fail`): it decides itself. */
  ownFailurePath?: boolean;
  error?: string;
  accessFailed?: boolean;
  storyRun: boolean;
  limit: number;
  used: () => number;
};

/** Everything that must hold before the retries count at all. */
function retryable(o: RetryAsk): boolean {
  if (!o.top || (o.stepType !== "claude" && o.stepType !== "shell") || o.ownFailurePath) return false;
  return isTimedOut(o.error) && !o.accessFailed && o.storyRun && o.limit > 0;
}

/** Should the step that just failed be answered with a retry? `used` is asked last, and only when everything else says yes. */
export function timeLimitAction(o: RetryAsk): { attempt: number; of: number } | undefined {
  if (!retryable(o)) return undefined;
  const used = o.used();
  return used < o.limit ? { attempt: used + 1, of: o.limit } : undefined;
}

/** The reason the planner gets (only a number: no untrusted text). */
export function tooBigReason(n: number): string {
  return `too big for one coding turn: timed out ${n} ${n === 1 ? "time" : "times"}`;
}

/** The flow's force_split can take a story that keeps timing out: its prompt names the reason. */
export function takesTooBig(flow: Pick<Flow, "steps">): boolean {
  const f = flow.steps.find((s) => s.id === "force_split");
  return !!f && f.type === "claude" && typeof f.prompt === "string" && f.prompt.includes("steps.implement.too_big");
}

/**
 * After the retries: the reason to hand `implement` to the planner, or undefined (the run fails as before).
 * Call it only when timeLimitAction gave no retry. `coded` counts the time-outs of `implement` so far (asked last).
 */
export function timeLimitHandover(o: RetryAsk & { stepId: string; flow: Pick<Flow, "steps">; coded: () => number }): string | undefined {
  if (o.stepId !== "implement" || !retryable(o) || !takesTooBig(o.flow)) return undefined;
  return tooBigReason(o.coded() + 1);
}

/** With too_big set: did the planner give a split (parts) or a question? */
export function splitAnswered(routed: string | undefined, output: string): boolean {
  if (routed === "split_gate" || routed === "split_check") return /^### ISSUE [0-9]/m.test(output);
  if (routed === "send_back") return /^\*\*Q\d+\./m.test(output);
  return false;
}

/**
 * Where a retry of `stepId` starts. The areas the run claimed may be held by another run by now, so a step that ran after
 * a successful claim goes through `claim_areas` first and continues at the step. This follows what ran (the history), not the
 * order of the steps in the flow: a handler can run after the claim wherever it is declared. A claim that only waited
 * (WAIT_AREA) did not claim anything.
 */
export function retryEntry(flow: Pick<Flow, "steps">, history: readonly StepRecord[], stepId: string): { next: string; retryStep?: string } {
  if (stepId === "claim_areas" || !flow.steps.some((s) => s.id === "claim_areas")) return { next: stepId };
  const top = history.filter((h) => !h.parent);
  const last = top.length - 1;
  let claim = -1;
  for (let i = last - 1; i >= 0; i--) {
    if (top[i]!.id === "claim_areas") { claim = i; break; }
  }
  const c = claim >= 0 ? top[claim]! : undefined;
  if (c && c.ok && !/^WAIT_AREA\s*$/m.test(c.output ?? "")) return { next: "claim_areas", retryStep: stepId };
  return { next: stepId };
}

/** Steps that push a story to develop and give its code areas back, when they delivered (their `COMMIT:` line). */
const AREA_PUSH_STEPS: readonly string[] = ["push_develop", "sonar_deliver_push"];

/** True for a record after which the run no longer holds its code areas. A push that only asks for a retry keeps them. */
function releasedAreas(h: StepRecord): boolean {
  if (!h.ok) return false;
  if (h.id === "hotfix_done") return true;
  return AREA_PUSH_STEPS.includes(h.id) && /^COMMIT: \S/m.test(h.output ?? "");
}

/**
 * Where a run that was paused before `stepId` starts again (#1588). Its area locks went when it ended, so a run that
 * claimed areas and has not delivered them takes them again through `claim_areas` and then goes on at the step.
 * Unlike retryEntry, the step is not in the history yet, so the last record counts too.
 */
export function pauseEntry(flow: Pick<Flow, "steps">, history: readonly StepRecord[], stepId: string): { next: string; retryStep?: string } {
  if (stepId === "claim_areas" || !flow.steps.some((s) => s.id === "claim_areas")) return { next: stepId };
  const top = history.filter((h) => !h.parent);
  const claim = top.map((h) => h.id).lastIndexOf("claim_areas");
  const c = top[claim];
  if (!c?.ok || /^WAIT_AREA\s*$/m.test(c.output ?? "")) return { next: stepId };
  if (top.slice(claim + 1).some(releasedAreas)) return { next: stepId };
  return { next: "claim_areas", retryStep: stepId };
}

/**
 * Where a run that stopped at `stepId` starts again (#2133). A stop at `wait_for_test_slot` gave up its code areas, so it takes
 * them again (pauseEntry) before the chain tests run again. Every other stop goes on at `resumeAt`, the step's own resume point.
 */
export function stopEntry(flow: Pick<Flow, "steps">, history: readonly StepRecord[], stepId: string, resumeAt: string): { next: string; retryStep?: string } {
  return stepId === TEST_SLOT_WAIT_STEP ? pauseEntry(flow, history, resumeAt) : { next: resumeAt };
}

/** On a resume: remembers when a retry began (once), or drops `retryStep` when the resume starts somewhere else. */
export function markRetryStart(s: RunSummary, from: string, at: string): void {
  if (from !== s.state.next) {
    s.retryStep = undefined;
    return;
  }
  if (!isTimeLimitStop(s.reason)) return;
  const last = Array.isArray(s.timeLimits) ? s.timeLimits.at(-1) : undefined;
  if (last && last.startedAt === undefined) last.startedAt = at;
}

/** The last retry event of a run that stopped on a time limit and has not begun yet, if any. */
function unstartedRetry(s: Pick<RunSummary, "reason" | "timeLimits">): TimeLimitEvent | undefined {
  if (!isTimeLimitStop(s.reason)) return undefined;
  const last = Array.isArray(s.timeLimits) ? s.timeLimits.at(-1) : undefined;
  return last && last.startedAt === undefined ? last : undefined;
}

/** The last retry that is stopped and has not begun yet (the resume that is about to start it), if any. */
export function pendingRetry(s: Pick<RunSummary, "reason" | "timeLimits">, from: string, next: string | null): TimeLimitEvent | undefined {
  return from === next ? unstartedRetry(s) : undefined;
}

export type RetryOutcome = "finished" | "split" | "failed" | "cancelled" | "open";
export interface RunRetries { started: number; waiting: boolean; outcome: RetryOutcome }

/** How a run ended, as the run page and the digest tell it. */
export function retryOutcome(s: Pick<RunSummary, "status" | "history">): RetryOutcome {
  if (s.status === "succeeded") return s.history?.at(-1)?.id === "create_split" ? "split" : "finished";
  return s.status === "failed" || s.status === "cancelled" ? s.status : "open";
}

/** The automatic retries of one run: how many began, whether one is waiting, and how the run ended. Undefined when there is nothing to tell. */
export function retriesOf(s: Pick<RunSummary, "status" | "reason" | "history" | "timeLimits">): RunRetries | undefined {
  const started = startedEvents(s.timeLimits).length;
  const waiting = s.status === "stopped" && unstartedRetry(s) !== undefined;
  return started || waiting ? { started, waiting, outcome: retryOutcome(s) } : undefined;
}

const NOTE_START = "**Nothing needed from you** — ran out of time in ";

/** The marker that ends the note of one retry: a comment with it is the note, so a note is never posted twice. */
export const retryNoteMarker = (runId: string, attempt: number): string => `<!-- claude-factory run=${runId} retry=${attempt} -->`;

/** The comment for the last retry of a run (its id and number make the marker). */
export function retryComment(run: Pick<RunSummary, "runId" | "timeLimits">): string | undefined {
  const ev = Array.isArray(run.timeLimits) ? run.timeLimits.at(-1) : undefined;
  if (!ev || typeof ev.step !== "string" || !/^[\w-]+$/.test(ev.step) || !Number.isInteger(ev.attempt) || !Number.isInteger(ev.of)) return undefined;
  return `**Nothing needed from you** — ${timeLimitReason(ev.step, ev.attempt, ev.of)}.\n\n${retryNoteMarker(run.runId, ev.attempt)}`;
}

/** A comment of the Foundry that says a step ran out of time: it asks nothing. */
export function isTimeLimitNote(c: Pick<Comment, "body" | "viewerDidAuthor">): boolean {
  return isFoundryComment(c) && c.body.startsWith(NOTE_START);
}
