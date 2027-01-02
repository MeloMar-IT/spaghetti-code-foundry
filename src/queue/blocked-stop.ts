/**
 * A run stopped by a refused command asks no question: the label, the status comment and Your turn say so, and a
 * `/defaults` on it gets a short note. Pure helpers; the reason of the run is the only input, so old runs work too.
 */
import type { RunSummary } from "../engine/state.js";
import { isBot, type Comment } from "../github.js";

/**
 * The reason `refusedCommandReason()` writes: the step id (a flow step id, with its sub-flow prefix), then the command (never read here).
 * The id format is the one of the flow schema (a letter first, then letters, digits, _ or -); no length limit beyond the reason's own.
 */
const REFUSED = /\bstep "((?:[\w-]+\/)*[a-zA-Z][\w-]*)" is blocked by a refused command: /;
const STORY_ASKS = '. The story asks for it: "';

/** The step a refused command blocks, and whether the story itself asked for the command; undefined for any other reason. */
export function refusedStop(reason: string | undefined): { step: string; storyAsks: boolean } | undefined {
  if (!reason) return undefined;
  const m = REFUSED.exec(reason);
  if (!m?.[1]) return undefined;
  return { step: m[1], storyAsks: reason.includes(STORY_ASKS) };
}

/** A stopped run whose reason is a refused command. */
export const isRefusedCommandStop = (s: Pick<RunSummary, "status" | "reason">): boolean => s.status === "stopped" && refusedStop(s.reason) !== undefined;

/** The marker of the note on a `/defaults` that has nothing to answer: one per run. */
export function nothingToAnswerMarker(runId: string): string {
  return `<!-- claude-factory run=${runId} nothing-to-answer -->`;
}

/** Is this comment that note? It is the Foundry's, but no question. */
export const isNothingToAnswerNote = (c: { body: string }): boolean => /<!-- claude-factory run=\S+ nothing-to-answer -->/.test(c.body);

const plain = (t: string): string => t.replace(/\s+/g, " ").trim().replace(/<!--|-->/g, "").replace(/@(?=\w)/g, "@\u200b");
const endless = (t: string): string => plain(t).replace(/[.!?]+$/, "");

/** The note: there is nothing to answer, why the run stopped, what to do. Never holds the command. */
export function nothingToAnswerComment(runId: string, next: { why: string; action: string }): string {
  return `**Nothing to answer** — this run asks no questions, so /defaults changes nothing. ${endless(next.why)}. What to do: ${endless(next.action)}.\n\n${nothingToAnswerMarker(runId)}`;
}

const DEFAULTS_LINE = /^[^\S\r\n]*\/defaults\b/im;
const at = (iso: string | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

/**
 * The newest `/defaults` of a person written after the run ended, when the issue does not show this run's note yet.
 * A comment before the stop was meant for an earlier question; one written by the Foundry is never a person's.
 */
export function defaultsToNote(comments: readonly Comment[], run: Pick<RunSummary, "runId" | "finishedAt" | "startedAt">): Comment | undefined {
  const marker = nothingToAnswerMarker(run.runId);
  if (comments.some((c) => c.body.includes(marker))) return undefined;
  const since = at(run.finishedAt ?? run.startedAt);
  if (Number.isNaN(since)) return undefined;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (isBot(c) || !DEFAULTS_LINE.test(c.body)) continue;
    if (at(c.createdAt) >= since) return c;
  }
  return undefined;
}

/** Does the failure comment (the step output) follow a label? Not for a stop: the status comment covers it. */
export function postsFailureComment(label: string | undefined, s: Pick<RunSummary, "status">, failed: string): boolean {
  return label === failed && s.status !== "stopped";
}
