// The pr-review watcher's decisions as plain functions: which pull request gets a review run, and when the
// watcher must stop starting them. No server, git or child process, so they are cheap to test.
import { isDailyBudgetStop, isProjectBudgetStop, isUserBudgetStop, type RunPlace } from "../engine/state.js";
import { isReleasePrBody } from "./release-tags.js";

/** What the watcher reads of an open pull request (checked: gh's answer is unknown data). */
export interface ReviewCandidate {
  number: number;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  fork: boolean;
  labels: string[];
  author: string;
  bot: boolean;
  releasePr: boolean;
}

const HEAD_RE = /^[0-9a-f]{40}$/;

/** A value as a record: an object, or {} for anything else (the answer of GitHub is unknown data). */
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

/**
 * A pull request of the REST list (`GET repos/R/pulls`) as a candidate, or undefined when it has no usable number, branch or
 * head commit. A head whose repository is not `repo` (or was deleted) is a fork.
 */
export function reviewCandidate(raw: unknown, repo: string): ReviewCandidate | undefined {
  const r = rec(raw);
  const number = r.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return undefined;
  const head = rec(r.head);
  const headRefName = head.ref;
  const headRefOid = head.sha;
  if (typeof headRefName !== "string" || typeof headRefOid !== "string" || !HEAD_RE.test(headRefOid)) return undefined;
  const user = rec(r.user);
  const author = typeof user.login === "string" ? user.login : "";
  const headRepo = typeof head.repo === "object" && head.repo !== null ? rec(head.repo).full_name : undefined;
  const labels = Array.isArray(r.labels)
    ? (r.labels as unknown[]).flatMap((l) => {
        const name = rec(l).name;
        return typeof name === "string" ? [name] : [];
      })
    : [];
  return {
    number, headRefName, headRefOid,
    isDraft: r.draft === true,
    fork: typeof headRepo !== "string" || headRepo.toLowerCase() !== repo.toLowerCase(),
    labels, author,
    bot: user.type === "Bot" || author.toLowerCase().endsWith("[bot]"),
    releasePr: typeof r.body === "string" && isReleasePrBody(r.body),
  };
}

export type ReviewVerdict = { review: true } | { review: false; why: string };

/** One run of this watcher for a pull request: a stored run or a queued job. */
export interface ReviewHistoryEntry {
  runId: string;
  source?: string;
  startedAt: string;
  /** A run's status, or "queued" for a job that has not started. */
  status: string;
}

/** At most this many runs for one head commit: the first one and one more after it failed. */
export const MAX_ATTEMPTS_PER_HEAD = 2;

/** The source a review run is queued with; it names the head, so the history is kept by repository, pull request and head. */
export const reviewSource = (watcherId: string, pr: number, head: string): string => `watcher ${watcherId} pr #${pr} ${head}`;

/** The runs of this watcher for this head commit, each run once (by run id: a queued job and its stored run are one). */
function forHead(history: readonly ReviewHistoryEntry[], watcherId: string, pr: number, head: string): ReviewHistoryEntry[] {
  const source = reviewSource(watcherId, pr, head);
  return dedupe(history).filter((h) => h.source === source);
}

/** Every entry for this head, before dedupe: a queued job that shares a stored run's id is still seen. */
function rawForHead(history: readonly ReviewHistoryEntry[], watcherId: string, pr: number, head: string): ReviewHistoryEntry[] {
  const source = reviewSource(watcherId, pr, head);
  return history.filter((h) => h.source === source);
}

/** The step that posts the review and resolves the fixed comments (flows/pr-review.yaml). */
export const POST_STEP = "post_review";

/**
 * The failed runs of this head, newest first, when every entry of the head failed (none queued, running, waiting or done,
 * and no queued job, such as a resume, shares a run's id). Otherwise none.
 */
export function failedRunsForHead(history: readonly ReviewHistoryEntry[], watcherId: string, pr: number, head: string): string[] {
  const raw = rawForHead(history, watcherId, pr, head);
  if (raw.some((r) => r.status !== "failed")) return [];
  return dedupe(raw)
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
    .map((r) => r.runId);
}

/**
 * Can this failed run go on at its posting step? Only when it reached that step and has not had its one more try
 * (fewer than MAX_ATTEMPTS_PER_HEAD records of it), and it can be resumed at all (its flow and state are stored).
 */
export function resumeAtPost(run: { status: string; history?: readonly { id: string }[]; flowDef?: unknown; state?: unknown }): boolean {
  if (run.status !== "failed" || !run.flowDef || !run.state) return false;
  const n = postAttempts(run);
  return n >= 1 && n < MAX_ATTEMPTS_PER_HEAD;
}

/** At most this many starts of a resume at the posting step for one run and posting count (a start that never reaches the step leaves no record). */
export const MAX_POST_RESUME_STARTS = 3;

/** What to do with a failed run of a head: resume it at the posting step, leave it to a person (starts used up), or only hold the head. */
export function postRecovery(
  run: { status: string; history?: readonly { id: string }[]; flowDef?: unknown; state?: unknown },
  starts: number,
): "resume" | "exhausted" | "hold" {
  if (!resumeAtPost(run)) return "hold";
  return starts < MAX_POST_RESUME_STARTS ? "resume" : "exhausted";
}

/** How many records of the posting step a run has (each time it reached that step). */
export function postAttempts(run: { history?: readonly { id: string }[] }): number {
  return (run.history ?? []).filter((h) => h.id === POST_STEP).length;
}

function dedupe(history: readonly ReviewHistoryEntry[]): ReviewHistoryEntry[] {
  const byId = new Map<string, ReviewHistoryEntry>();
  for (const h of history) if (!byId.has(h.runId) || h.status !== "queued") byId.set(h.runId, h);
  return [...byId.values()];
}

/**
 * Does this head commit still need a run? No while one is queued, running, waiting or done. A run that failed is
 * tried again once (a network failure before the review is posted must not leave the pull request unreviewed;
 * the flow itself ends early when GitHub already has its review).
 */
export function headNeedsRun(history: readonly ReviewHistoryEntry[], watcherId: string, pr: number, head: string): boolean {
  if (rawForHead(history, watcherId, pr, head).some((r) => r.status !== "failed")) return false; // also a queued resume of a failed run
  const runs = forHead(history, watcherId, pr, head);
  if (runs.some((r) => r.status !== "failed")) return false;
  return runs.length < MAX_ATTEMPTS_PER_HEAD;
}

/** Should this pull request get a review run now? A fork pull request is judged like any other. */
export function shouldReview(pr: ReviewCandidate, f: { excludeLabels: readonly string[]; headNeedsRun: boolean }): ReviewVerdict {
  const no = (why: string): ReviewVerdict => ({ review: false, why });
  if (pr.headRefName.startsWith("factory/")) return no("a branch of the Foundry");
  if (pr.releasePr) return no("a release pull request of the Foundry");
  if (pr.isDraft) return no("a draft");
  if (pr.bot) return no("opened by a bot");
  const norm = (s: string) => s.trim().toLowerCase(); // GitHub label names ignore case
  const excluded = new Set(f.excludeLabels.map(norm));
  const label = pr.labels.find((l) => excluded.has(norm(l)));
  if (label !== undefined) return no(`has the label ${label}`);
  if (!f.headNeedsRun) return no(`head ${pr.headRefOid.slice(0, 12)} has a review run already`);
  return { review: true };
}

/**
 * How many reviews count against this watcher's daily cap, each run once: every review still queued (whatever day it was
 * queued: it will start, so a backlog that runs past midnight must not open a new day's room), and every stored run that
 * started on `now`'s calendar day (this machine's). A queued resume of a run that started earlier is its stored run: not counted.
 */
export function reviewsToday(history: readonly ReviewHistoryEntry[], watcherId: string, now = new Date()): number {
  const prefix = `watcher ${watcherId} pr #`;
  const day = now.toDateString();
  return dedupe(history).filter((h) => h.source?.startsWith(prefix) && (h.status === "queued" || new Date(h.startedAt).toDateString() === day)).length;
}

/** The pull request number and head commit a review source names, or undefined when it is not this watcher's review source. */
export function parseReviewSource(source: string | undefined, watcherId: string): { pr: number; head: string } | undefined {
  const prefix = `watcher ${watcherId} pr #`;
  if (!source?.startsWith(prefix)) return undefined;
  const m = /^(\d{1,9}) ([0-9a-f]{40})$/.exec(source.slice(prefix.length));
  if (!m) return undefined;
  const pr = Number.parseInt(m[1]!, 10);
  return Number.isSafeInteger(pr) && pr >= 1 ? { pr, head: m[2]! } : undefined;
}

/** What the watcher knows of a run that has a kept count of resume starts (#2051). */
export interface CountedRun {
  /** Queued or running in this scheduler. */
  busy: boolean;
  /** undefined: the run is in no run list. */
  brief?: { status: string; source?: string; archived?: boolean; githubRepo?: string };
  /** Looked at only when there is no brief. */
  place?: RunPlace;
}

/**
 * The open pull requests of this check (number → head), the ones looked up alone and found closed, and whether the
 * whole list was read.
 */
export interface OpenHeads {
  heads: Map<number, string>;
  closed: Set<number>;
  complete: boolean;
}

/** How many pull requests one check looks up alone (#2051): a few calls, however many counts there are. */
export const PULL_LOOKUPS_PER_CHECK = 10;

/**
 * The pull requests of counted runs (their sources; busy runs left out by the caller) that the open list does not settle:
 * none when the list is complete, else at most PULL_LOOKUPS_PER_CHECK. They are taken in ascending order starting after
 * `after` (the last number the previous check picked) and wrapping around, so every one is looked up in time even when
 * some lookups keep failing (#2052).
 */
export function pullsToLookUp(sources: readonly (string | undefined)[], watcherId: string, open: OpenHeads, after: number): number[] {
  if (open.complete) return [];
  const unique = new Set<number>();
  for (const source of sources) {
    const parsed = parseReviewSource(source, watcherId);
    if (parsed && !open.heads.has(parsed.pr) && !open.closed.has(parsed.pr)) unique.add(parsed.pr);
  }
  const nums = [...unique].sort((a, b) => a - b);
  return [...nums.filter((n) => n > after), ...nums.filter((n) => n <= after)].slice(0, PULL_LOOKUPS_PER_CHECK);
}

/** What happens to the count of a run: it stays, it is parked (kept apart, for a pull request that may come back), or it is dropped. */
export type CountFate = "keep" | "park" | "drop";

/**
 * What to do with the count of resume starts of a run. It is dropped only when the run can never be a recovery target again.
 * It is parked when it can be one again if its pull request comes back (another head, closed, or missing from a complete
 * list): a head that returns or a reopened pull request must not get fresh starts. Anything unknown keeps it (#2051, #2052).
 */
export function postResumeCountFate(run: CountedRun, o: { watcherId: string; repo: string; open: OpenHeads }): CountFate {
  if (run.busy) return "keep";
  const b = run.brief;
  if (!b) return run.place !== "archive" && run.place !== "absent" ? "keep" : "drop";
  if (b.archived) return "drop";
  if (b.status === "succeeded" || b.status === "cancelled") return "drop";
  // a damaged but readable file without this metadata is unknown, not ineligible
  if (b.githubRepo === undefined || b.source === undefined) return "keep";
  if (b.githubRepo !== o.repo) return "drop";
  const parsed = parseReviewSource(b.source, o.watcherId);
  if (!parsed) return "drop";
  const head = o.open.heads.get(parsed.pr);
  if (head !== undefined) return head === parsed.head ? "keep" : "park";
  if (o.open.closed.has(parsed.pr)) return "park";
  return o.open.complete ? "park" : "keep";
}

/** What a stopped run's file says that decides a resume. */
export interface StoppedRunFacts {
  status: string;
  reason?: string;
  source?: string;
  vars?: Record<string, string>;
  archivedAt?: string;
}

/**
 * The pull request and head of a review run that a global or owner daily budget stopped, or undefined for any other run.
 * A project-cap stop is left to the project sweep (resumeProjectStopped).
 */
export function budgetStoppedReview(run: StoppedRunFacts, watcherId: string, repo: string): { pr: number; head: string } | undefined {
  if (run.status !== "stopped" || run.archivedAt) return undefined;
  if (!isDailyBudgetStop(run.reason) && !(isUserBudgetStop(run.reason) && !isProjectBudgetStop(run.reason))) return undefined;
  if (run.vars?.github_repo !== repo) return undefined;
  const parsed = parseReviewSource(run.source, watcherId);
  if (!parsed || run.vars.pr !== String(parsed.pr) || run.vars.pr_head !== parsed.head) return undefined;
  return parsed;
}

/** One stop of a run is resumed once: the key is the run and the time it stopped. */
export const resumeKey = (runId: string, finishedAt?: string): string => `${runId}|${finishedAt ?? ""}`;

/** A review run that a daily budget stopped (see budgetStoppedReview). */
export interface StoppedReview {
  runId: string;
  finishedAt?: string;
  owner?: string;
  source: string;
  pr: number;
  head: string;
}

/**
 * Which stopped reviews to resume now, in the order given (oldest first): the pull request is listed with the same head, this
 * stop was not queued before, nothing holds its lock, and the budgets have room. One per pull request; at most `room`.
 */
export function reviewsToResume(o: {
  stopped: readonly StoppedReview[];
  listed: readonly Pick<ReviewCandidate, "number" | "headRefOid">[];
  done: ReadonlySet<string>;
  room: number;
  repo: string;
  isLocked: (lockKey: string) => boolean;
  budgetsLeft: (owner?: string) => boolean;
}): StoppedReview[] {
  const heads = new Map(o.listed.map((p) => [p.number, p.headRefOid] as const));
  const taken = new Set<string>();
  const out: StoppedReview[] = [];
  for (const s of o.stopped) {
    if (out.length >= o.room) break;
    const lockKey = `${o.repo}#${s.pr}`;
    if (heads.get(s.pr) !== s.head || o.done.has(resumeKey(s.runId, s.finishedAt)) || taken.has(lockKey)) continue;
    if (o.isLocked(lockKey) || !o.budgetsLeft(s.owner)) continue;
    taken.add(lockKey);
    out.push(s);
  }
  return out;
}

/** Highest first page a check starts at (as for review comments). */
export const MAX_REVIEW_PAGE = 100_000;

/** The page the next check starts at: the next window after one that was cut off, else page 1. */
export function nextReviewPage(first: number, pages: number, more: boolean): number {
  return more && first + pages <= MAX_REVIEW_PAGE ? first + pages : 1;
}

/** Was the whole list of open pull requests read (from page 1 to its end)? */
export const reviewListComplete = (first: number, more: boolean): boolean => first === 1 && !more;

/** The sentence for the limit that stops new reviews, or undefined when none does. */
export function reviewLimitReason(o: { cap?: number; today: number; repoLeft: boolean; ownerLeft: boolean; budgetLeft: boolean }): string | undefined {
  if (o.cap !== undefined && o.today >= o.cap) return `the limit of ${o.cap} reviews a day (max_reviews_per_day) is reached`;
  if (!o.repoLeft) return "the daily budget of this repository is spent";
  if (!o.ownerLeft) return "the daily budget of the watcher's owner is spent";
  if (!o.budgetLeft) return "the daily budget is spent";
  return undefined;
}
