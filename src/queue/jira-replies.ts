import type { Config } from "../config.js";
import { BOT_MARKERS } from "../github.js";
import { answerWaitKey } from "../engine/runner.js";
import type { RunSummary } from "../engine/state.js";
import type { WorkComment } from "../work-sources/contract.js";
import { JIRA_FOLD_FREE, JIRA_POST_LOG_KEYS, REJECTED_EXACT, REJECTED_RANGE, REJECTED_UPTO } from "./jira-post-log.js";
import { parseOverrule } from "./overrule.js";

/**
 * Jira replies as answers (#1948): the pure decisions of the reply phase of the Jira watcher (see jira-watch.ts). A reply by a person
 * who is mapped to a Foundry account, written after the questions comment of the run's current round, is the run's answer.
 */

/** The only line the run's live log gets for a comment by someone who is not mapped. It holds no text of the comment. */
export const JIRA_UNMAPPED_LINE = "· Jira: a comment by a person who is not mapped to a Foundry account was ignored";

const TICKET_KEY_RE = /^([A-Z][A-Z0-9_]{0,29}-[1-9]\d{0,9}): /;
/** The ticket key (PROJ-12) at the start of a work item's title; undefined when the title has none. */
export function ticketKeyOf(title: string): string | undefined {
  return TICKET_KEY_RE.exec(title)?.[1];
}

/**
 * What differs between the trackers that share this code (#1747): the name in markers, lock keys, comment references and run sources,
 * the words of the texts, and how comment ids are ordered. Jira's numeric comment ids rise with time, so one watermark key covers
 * every id below it; Linear's ids are UUIDs without an order, so each gets its own exact key.
 */
export interface Tracker {
  readonly name: "jira" | "linear";
  readonly label: string;
  /** The word for one item: "ticket" or "issue". */
  readonly item: string;
  /** What is mapped to a Foundry account. */
  readonly account: string;
  readonly risingIds: boolean;
  readonly sourceRe: RegExp;
}
export const JIRA_TRACKER: Tracker = {
  name: "jira", label: "Jira", item: "ticket", account: "Jira account", risingIds: true, sourceRe: /^watcher ([\w-]+) jira #(\d+)$/,
};
export const LINEAR_TRACKER: Tracker = {
  name: "linear", label: "Linear", item: "issue", account: "Linear user", risingIds: false, sourceRe: /^watcher ([\w-]+) linear #(\d+)$/,
};
/** The tracker a watcher source kind stands for; undefined for any other source. */
export function trackerOf(source: string): Tracker | undefined {
  return source === "jira" ? JIRA_TRACKER : source === "linear" ? LINEAR_TRACKER : undefined;
}

export const trackerMarker = (t: Tracker, runId: string, key: string, postKey: string): string => `<!-- claude-factory run=${runId} ${t.name}=${key} post=${postKey} -->`;
/** One run per item at a time, in any watcher of the repository. */
export const trackerLockKey = (t: Tracker, repo: string, id: number): string => `${repo}#${t.name}:${id}`;
/** The reference a saved answer keeps for a comment. */
export const trackerCommentRef = (t: Tracker, id: number, commentId: string): string => `${t.name}#${id}:${commentId}`;

export const jiraMarker = (runId: string, ticketKey: string, postKey: string): string => trackerMarker(JIRA_TRACKER, runId, ticketKey, postKey);
/** One run per ticket at a time, in any watcher of the repository. */
export const jiraLockKey = (repo: string, ticketId: number): string => trackerLockKey(JIRA_TRACKER, repo, ticketId);

/** What the right to approve is checked for: the run's owner, workspace and repository, and the settings in force. */
export interface JiraApproveTarget {
  owner: string;
  workspace: string;
  repo?: string;
  config: Pick<Config, "approvals">;
}

/** The Foundry account a Jira account is mapped to. */
export interface JiraPerson {
  userId: string;
  name: string;
  /** Whether the person may approve this run (#1949). Never rejects: false on any error. */
  mayApprove(t: JiraApproveTarget): Promise<boolean>;
}

/** The reference a saved answer keeps for a Jira comment. */
export const jiraCommentRef = (ticketId: number, commentId: string): string => trackerCommentRef(JIRA_TRACKER, ticketId, commentId);

/** The most characters of the `by` text of an answer. */
const BY_MAX = 200;
const DIGITS = /^\d{1,40}$/;
/** A comment id that is not a number (a UUID) may be noted: letters, digits, `_` and `-`, at most 64 characters (so keys stay short). */
export const OPAQUE_COMMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Whether a comment id can be kept in a post log key for this tracker. */
export const notableId = (t: Tracker, id: string): boolean => (t.risingIds ? DIGITS.test(id) : OPAQUE_COMMENT_ID.test(id));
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
export function jiraAnswerText(used: { comment: WorkComment; person: JiraPerson }[], t: Tracker = JIRA_TRACKER): string {
  const text = used.map((u) => `Comment by ${u.person.name} (${t.label}):\n${u.comment.body}`).join("\n\n");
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
export function pendingRef(run: RunSummary, ticketId: number, t: Tracker = JIRA_TRACKER): string | undefined {
  const last = run.answers?.at(-1);
  if (run.status !== "stopped" || !last || last.round !== answerWaitKey(run)) return undefined;
  const prefix = `${t.name}#${ticketId}:`;
  return last.comments?.find((c) => c.startsWith(prefix));
}

/** The post log key that holds the largest id of the ignored comments of a run. */
export const ignoredKey = (commentId: string): string => `${IGNORED}${commentId}`;
/** A reply that was too long for an answer: never taken again for this run, so a shorter reply alone can be (the post log key). */
const rejectedKey = (commentId: string): string => `${REJECTED}${commentId}`;

/**
 * The largest numeric id of the `rejected:<id>` and `rejected:upto-<id>` keys: every numeric id at or below it was rejected. The build
 * of #2062 wrote one such exact key as its mark, so every numeric key is read as a mark.
 */
function rejectedMark(keys: readonly string[]): string | undefined {
  const ids: string[] = [];
  for (const k of keys) {
    if (!k.startsWith(REJECTED)) continue;
    const rest = k.slice(REJECTED.length);
    const id = rest.startsWith("upto-") ? rest.slice("upto-".length) : rest;
    if (DIGITS.test(id)) ids.push(id);
  }
  return ids.sort(compareJiraIds).at(-1);
}

/** The largest numeric id of the `rejected:upto-<id>` keys only. */
function uptoMark(keys: readonly string[]): string | undefined {
  const ids: string[] = [];
  for (const k of keys) {
    if (!k.startsWith(REJECTED_UPTO)) continue;
    const id = k.slice(REJECTED_UPTO.length);
    if (DIGITS.test(id)) ids.push(id);
  }
  return ids.sort(compareJiraIds).at(-1);
}

/**
 * Whether a reply was rejected as too long: its own `rejected:<id>` key (any id), or a numeric id at or below a mark. In a run with the
 * `rejected:format-exact` key (written by this build) only the `rejected:upto-` keys are marks. In an older record the largest numeric
 * `rejected:` key, exact or `upto`, is the mark.
 */
export function rejectedOf(keys: readonly string[]): (commentId: string) => boolean {
  const mark = keys.includes(REJECTED_EXACT) ? uptoMark(keys) : rejectedMark(keys);
  const exact = new Set(keys);
  const ranges = rangesOf(keys);
  return (id) => {
    if (exact.has(rejectedKey(id))) return true;
    if (!DIGITS.test(id)) return false;
    if (mark !== undefined && compareJiraIds(id, mark) <= 0) return true;
    if (ranges.length === 0) return false;
    const n = BigInt(id);
    return ranges.some(([lo, hi]) => lo <= n && n <= hi);
  };
}

const RANGE_REJECTED = /^rejected:range-(\d{1,40})-(\d{1,40})$/;
const EXACT_REJECTED = /^rejected:(\d{1,40})$/;
const UPTO_REJECTED = /^rejected:upto-(\d{1,40})$/;
const cmpBig = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

/** The `rejected:range-<lo>-<hi>` keys as number pairs. A malformed range (lo above hi) rejects nothing. */
function rangesOf(keys: readonly string[]): [bigint, bigint][] {
  const out: [bigint, bigint][] = [];
  for (const k of keys) {
    const m = RANGE_REJECTED.exec(k);
    if (!m) continue;
    const lo = BigInt(m[1]!);
    const hi = BigInt(m[2]!);
    if (lo <= hi) out.push([lo, hi]);
  }
  return out;
}

/**
 * The rejected ids of a record that holds too many keys, written as ranges that keep their gaps. The rejected numeric ids (exact keys and
 * ranges, those above the largest `upto` mark) are put in order and two neighbours are joined only when no comment of the ticket
 * (`open`) that is not rejected lies between them. Jira ids rise with time, so a later comment is never inside a range. A lone id stays
 * an exact key. The other keys keep their place and come first.
 */
function asRanges(keys: readonly string[], open: readonly string[]): string[] {
  const upto = uptoMark(keys);
  const floor = upto === undefined ? undefined : BigInt(upto);
  const others: string[] = [];
  const spans: [bigint, bigint][] = [];
  for (const k of keys) {
    const e = EXACT_REJECTED.exec(k);
    const r = RANGE_REJECTED.exec(k);
    if (e) spans.push([BigInt(e[1]!), BigInt(e[1]!)]);
    else if (r) {
      if (BigInt(r[1]!) <= BigInt(r[2]!)) spans.push([BigInt(r[1]!), BigInt(r[2]!)]);
    } else others.push(k);
  }
  const live = spans.filter(([, hi]) => floor === undefined || hi > floor).sort((a, b) => cmpBig(a[0], b[0]));
  const gaps = open.filter((id) => DIGITS.test(id)).map((id) => BigInt(id))
    .filter((n) => (floor === undefined || n > floor) && !live.some(([lo, hi]) => lo <= n && n <= hi))
    .sort(cmpBig);
  const merged: [bigint, bigint][] = [];
  for (const span of live) {
    const last = merged.at(-1);
    if (last && (span[0] <= last[1] + 1n || !gaps.some((g) => g > last[1] && g < span[0]))) {
      if (span[1] > last[1]) last[1] = span[1];
    } else merged.push([span[0], span[1]]);
  }
  return [...others, ...merged.map(([lo, hi]) => (lo === hi ? `${REJECTED}${lo}` : `${REJECTED_RANGE}${lo}-${hi}`))];
}

/**
 * The keys with these replies added as rejected: one exact key each, and the format key (`rejected:format-exact`), so that an exact key
 * means that comment only. A record without the format key is first migrated: its old mark becomes `rejected:upto-<mark>`, so no reply
 * rejected before is offered again. When the result holds more than JIRA_POST_LOG_KEYS - JIRA_FOLD_FREE keys, the rejected ids are
 * written as ranges that keep their gaps (`open`: the comment ids of the ticket; see asRanges). Nothing is ever folded into a mark that
 * would reject a comment that was not rejected. The post log refuses what still does not fit.
 */
export function withRejected(keys: readonly string[], ids: readonly string[], open: readonly string[]): string[] {
  if (ids.length === 0) return [...keys];
  const out = [...keys];
  if (!out.includes(REJECTED_EXACT)) {
    const old = rejectedMark(out);
    if (old !== undefined && !out.includes(`${REJECTED_UPTO}${old}`)) out.push(`${REJECTED_UPTO}${old}`);
    out.push(REJECTED_EXACT);
  }
  const covered = rejectedOf(out); // an id that a range or a mark covers already needs no key of its own
  for (const id of ids) if (!out.includes(rejectedKey(id)) && !covered(id)) out.push(rejectedKey(id));
  return out.length > JIRA_POST_LOG_KEYS - JIRA_FOLD_FREE ? asRanges(out, open) : out;
}

export type IgnoredKind = "unmapped" | "not-owner";

/** The line of an ignored comment: it names the comment, so a restart can tell whether it was written. No text of the comment. */
export function ignoredLine(kind: IgnoredKind, commentId: string, t: Tracker = JIRA_TRACKER): string {
  const line = kind === "unmapped" ? JIRA_UNMAPPED_LINE : JIRA_NOT_OWNER_LINE;
  return `${t === JIRA_TRACKER ? line : line.replace("· Jira:", `· ${t.label}:`)} (comment ${commentId})`;
}

/**
 * The post log key of a note that is recorded and not yet cleared. `offset` is the byte position in the run's live log where the line
 * is written: a recovery checks that one place, it does not search the log.
 */
export const noteKey = (commentId: string, kind: IgnoredKind, offset: number): string => `note:${commentId}:${kind}:${offset}`;
const NOTE_KEY = /^note:([A-Za-z0-9_-]{1,64}):(unmapped|not-owner):(\d{1,15})$/;

/** The notes recorded and not yet cleared. */
export function pendingNotes(keys: readonly string[]): { key: string; commentId: string; kind: IgnoredKind; offset: number }[] {
  const out: { key: string; commentId: string; kind: IgnoredKind; offset: number }[] = [];
  for (const key of keys) {
    const m = NOTE_KEY.exec(key);
    if (m) out.push({ key, commentId: m[1]!, kind: m[2] === "unmapped" ? "unmapped" : "not-owner", offset: Number.parseInt(m[3]!, 10) });
  }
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

/**
 * The ignored comments not yet noted. Rising ids (Jira): those above the watermark, by id. Ids without an order (Linear): those that
 * have no `ignored:<id>` key, in the order given (time, then id). Comments whose id cannot be kept in a key are left out.
 */
export function unnoted(t: Tracker, ignored: WorkComment[], keys: readonly string[]): WorkComment[] {
  if (t.risingIds) return ignoredSince(ignored, ignoredWatermark(keys));
  const have = new Set(keys);
  return ignored.filter((c) => notableId(t, c.id) && !have.has(ignoredKey(c.id)));
}
