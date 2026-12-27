// The pr-review watcher's decisions as plain functions: which pull request gets a review run, and when the
// watcher must stop starting them. No server, git or child process, so they are cheap to test.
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

/** How many reviews this watcher started on `now`'s calendar day (this machine's), counting each run once. */
export function reviewsToday(history: readonly ReviewHistoryEntry[], watcherId: string, now = new Date()): number {
  const prefix = `watcher ${watcherId} pr #`;
  const day = now.toDateString();
  return dedupe(history).filter((h) => h.source?.startsWith(prefix) && new Date(h.startedAt).toDateString() === day).length;
}

/** The sentence for the limit that stops new reviews, or undefined when none does. */
export function reviewLimitReason(o: { cap?: number; today: number; repoLeft: boolean; ownerLeft: boolean; budgetLeft: boolean }): string | undefined {
  if (o.cap !== undefined && o.today >= o.cap) return `the limit of ${o.cap} reviews a day (max_reviews_per_day) is reached`;
  if (!o.repoLeft) return "the daily budget of this repository is spent";
  if (!o.ownerLeft) return "the daily budget of the watcher's owner is spent";
  if (!o.budgetLeft) return "the daily budget is spent";
  return undefined;
}
