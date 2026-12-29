import { BOT_MARKERS } from "../github.js";
import { answerWaitKey } from "../engine/runner.js";
import type { RunSummary } from "../engine/state.js";
import type { WorkComment } from "../work-sources/contract.js";
import { parseOverrule } from "./overrule.js";

/**
 * Jira replies as answers (#1948): the pure decisions of the reply phase of the Jira watcher (see jira-watch.ts). A reply by a person
 * who is mapped to a Foundry account, written after the questions comment of the run's current round, is the run's answer.
 */

/** The only line the run's live log gets for a comment by someone who is not mapped. It holds no text of the comment. */
export const JIRA_UNMAPPED_LINE = "· Jira: a comment by a person who is not mapped to a Foundry account was ignored";

/** The Foundry account a Jira account is mapped to. */
export interface JiraPerson {
  userId: string;
  name: string;
  /** Whether the person may approve (decided in a later change; false until then). */
  mayApprove: boolean;
}

/** The reference a saved answer keeps for a Jira comment. */
export const jiraCommentRef = (ticketId: number, commentId: string): string => `jira#${ticketId}:${commentId}`;

/** The most characters of the `by` text of an answer. */
const BY_MAX = 200;
const DIGITS = /^\d{1,40}$/;
const IGNORED = "ignored:";
const REJECTED = "rejected:";
/** The fixed line for a comment by a mapped person who may not answer this run (only the run's owner may). */
export const JIRA_NOT_OWNER_LINE = "· Jira: a comment by a person who may not answer this run was ignored";

/** The question round of a run that waits for an answer (its `resumes`); undefined for any other run. */
export function questionRound(run: RunSummary): number | undefined {
  return run.status === "stopped" && run.history.at(-1)?.id === "ask_for_info" ? (run.resumes ?? 0) : undefined;
}

/** The order of Jira ids: by number when both are numbers (Jira ids rise with time), else by code units. */
export function compareJiraIds(a: string, b: string): number {
  if (DIGITS.test(a) && DIGITS.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

const timeOf = (c: WorkComment): number => {
  const t = Date.parse(c.createdAt);
  return Number.isNaN(t) ? 0 : t;
};

/** Comments by time, then by id. */
export function jiraCommentOrder(a: WorkComment, b: WorkComment): number {
  return timeOf(a) - timeOf(b) || compareJiraIds(a.id, b.id);
}

/** True when the text carries a marker of the Foundry: such a comment is never a person's answer. */
export function isFoundryText(body: string): boolean {
  return BOT_MARKERS.some((m) => body.includes(m));
}

/**
 * The comments that may answer: those after the last questions comment (the one of ours that holds `marker`), by time. Foundry
 * comments, comments with a Foundry marker and `/overrule` commands are left out; `/defaults` is a normal answer.
 * Without a questions comment the result is empty.
 */
export function repliesAfter(comments: WorkComment[], marker: string): WorkComment[] {
  const sorted = [...comments].sort(jiraCommentOrder);
  let at = -1;
  for (let i = 0; i < sorted.length; i++) if (sorted[i]!.mine && sorted[i]!.body.includes(marker)) at = i;
  if (at < 0) return [];
  return sorted.slice(at + 1).filter((c) => !c.mine && !isFoundryText(c.body) && parseOverrule(c.body) === undefined);
}

/** The comment references the saved answers of a run already name. */
export function savedRefs(run: RunSummary): Set<string> {
  return new Set((run.answers ?? []).flatMap((a) => a.comments ?? []));
}

/** The text of the answer: each comment with the name of the Foundry account, oldest first. NUL characters are replaced. */
export function jiraAnswerText(used: { comment: WorkComment; person: JiraPerson }[]): string {
  const text = used.map((u) => `Comment by ${u.person.name} (Jira):\n${u.comment.body}`).join("\n\n");
  return text.replaceAll("\u0000", "\uFFFD");
}

/** Who answered: the Foundry account ids, once each. */
export function jiraAnswerBy(used: { person: JiraPerson }[]): string {
  return [...new Set(used.map((u) => u.person.userId))].join(", ").slice(0, BY_MAX).replaceAll("\u0000", "\uFFFD");
}

/**
 * The comment reference of the last answer when it was saved for the run's current round (its `round` is the wait key of this stop)
 * and names a comment of this ticket: saved, not yet resumed (a crash between the two). Matching the round, not the clock, decides it.
 */
export function pendingRef(run: RunSummary, ticketId: number): string | undefined {
  const last = run.answers?.at(-1);
  if (run.status !== "stopped" || !last || last.round !== answerWaitKey(run)) return undefined;
  const prefix = `jira#${ticketId}:`;
  return last.comments?.find((c) => c.startsWith(prefix));
}

/** The post log key that holds the largest id of the ignored comments of a run. */
export const ignoredKey = (commentId: string): string => `${IGNORED}${commentId}`;
/** A reply that was too long for an answer: never taken again for this run, so a shorter reply alone can be (the post log key). */
const rejectedKey = (commentId: string): string => `${REJECTED}${commentId}`;

/** The largest numeric id of the `rejected:` keys. */
function rejectedWatermark(keys: readonly string[]): string | undefined {
  return keys.filter((k) => k.startsWith(REJECTED)).map((k) => k.slice(REJECTED.length)).filter((id) => DIGITS.test(id)).sort(compareJiraIds).at(-1);
}

/**
 * Whether a reply was rejected as too long. A numeric id counts when it is at or below the watermark (the largest rejected id: one key
 * for all of them, so the log stays small); any other id needs its own key.
 */
export function rejectedOf(keys: readonly string[]): (commentId: string) => boolean {
  const mark = rejectedWatermark(keys);
  const exact = new Set(keys);
  return (id) => (DIGITS.test(id) ? mark !== undefined && compareJiraIds(id, mark) <= 0 : exact.has(rejectedKey(id)));
}

/** The keys with these replies added as rejected: one watermark key for the numeric ids (old per-id keys are folded into it), one key for each other id. */
export function withRejected(keys: readonly string[], ids: readonly string[]): string[] {
  const numeric = [rejectedWatermark(keys), ...ids.filter((id) => DIGITS.test(id))].filter((id): id is string => id !== undefined).sort(compareJiraIds);
  const kept = keys.filter((k) => !(k.startsWith(REJECTED) && DIGITS.test(k.slice(REJECTED.length))));
  const out = [...kept];
  const top = numeric.at(-1);
  if (top !== undefined) out.push(rejectedKey(top));
  for (const id of ids) if (!DIGITS.test(id) && !out.includes(rejectedKey(id))) out.push(rejectedKey(id));
  return out;
}
/** The largest ignored id a run's post log keys hold. */
export function ignoredWatermark(keys: readonly string[]): string | undefined {
  return keys.filter((k) => k.startsWith(IGNORED)).map((k) => k.slice(IGNORED.length)).sort(compareJiraIds).at(-1);
}

/** Keys of a post log without the ignored-comment key. */
export const withoutIgnored = (keys: readonly string[]): string[] => keys.filter((k) => !k.startsWith(IGNORED));

/**
 * The ignored comments not yet noted, by id (a number): the ones whose id is larger than the watermark. All of them without a
 * watermark. A comment whose id is not a number cannot be noted and is left out.
 */
export function ignoredSince(ignored: WorkComment[], watermark: string | undefined): WorkComment[] {
  return ignored
    .filter((c) => DIGITS.test(c.id) && (watermark === undefined || compareJiraIds(c.id, watermark) > 0))
    .sort((a, b) => compareJiraIds(a.id, b.id));
}
