// Feedback on the Foundry's review comments, read apart from review runs (#2016). A review run reads the feedback of a pull request only
// when it starts, so a 👍 on a pull request nobody pushes to again (or the last word before it closes) was never counted. The pr-review
// watcher calls checkReviewFeedback at the end of each check: a few reviewed pull requests, oldest attempt first, each open one every few
// hours, and one last complete read when it has closed. The outcomes are counted by the same rule as in a review run (outcomesOfPeople).
// What the sweep has read is kept in memory only: after a restart each pull request is read once more, and the fold is idempotent.
import { kindFromBody, outcomesOfPeople, type ObservedOutcome } from "../review/acceptance.js";
import { trustedReviewIds } from "../review/pull-request.js";
import { readPostedReceipt, writePostedKinds, type FoldResult } from "../repos/review-acceptance.js";
import type { StoryStore } from "../stories/store.js";
import { parseReviewSource, type OpenHeads, type ReviewHistoryEntry } from "./pr-review-watch.js";

/** At most this many pull requests are read by one check. */
export const FEEDBACK_PRS_PER_CHECK = 3;
/** An open pull request is read again after this time. */
export const FEEDBACK_INTERVAL_MS = 6 * 3600_000;
/** The most one gh call may take. */
export const FEEDBACK_CALL_MS = 60_000;
/** The most the whole sweep of one check may take. */
export const FEEDBACK_DEADLINE_MS = 90_000;
/** The store reads at most this many review threads of a pull request; a pull request with that many is never read complete. */
export const MAX_REVIEW_THREADS = 1000;

/**
 * What the sweep knows of one pull request. `at`: the last complete, folded read (0: never). `tried`: the last attempt, whether or not it
 * worked, so a pull request that keeps failing moves behind the others. `final`: closed and read completely; not read again unless reopened.
 */
export interface FeedbackMark { at: number; tried: number; final: boolean }

/**
 * The pull requests this watcher reviewed and posted to (a run with a posted receipt, whatever its final status), newest run first, each
 * once. No age limit and no count limit: the rotation of feedbackDue works through any number of them.
 */
export function reviewedPrs(history: readonly ReviewHistoryEntry[], watcherId: string, hasReceipt: (runId: string) => boolean): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  const newestFirst = [...history].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  for (const h of newestFirst) {
    const src = parseReviewSource(h.source, watcherId);
    if (!src || seen.has(src.pr)) continue;
    if (!hasReceipt(h.runId)) continue;
    seen.add(src.pr);
    out.push(src.pr);
  }
  return out;
}

/**
 * The pull requests to read now: not final, and (never read, or last read at least FEEDBACK_INTERVAL_MS ago); the ones tried longest ago
 * first (a never tried one counts as 0), at most `max`. A failed attempt sets `tried` and not `at`, so it stays due but moves to the back.
 */
export function feedbackDue(prs: readonly number[], marks: ReadonlyMap<number, FeedbackMark>, now: number, max: number = FEEDBACK_PRS_PER_CHECK): number[] {
  const due = prs.filter((pr) => {
    const m = marks.get(pr);
    return !m?.final && (m === undefined || m.at === 0 || now - m.at >= FEEDBACK_INTERVAL_MS);
  });
  const tried = (pr: number): number => marks.get(pr)?.tried ?? 0;
  return due.sort((a, b) => tried(a) - tried(b)).slice(0, Math.max(0, max));
}

/** What the sweep uses of the store (bound by the caller). */
export type FeedbackStore = Required<Pick<StoryStore, "reviewThreads" | "stepLogin">> & Pick<StoryStore, "changeReviews" | "permission" | "changeForFix">;

export interface FeedbackCheckDeps {
  watcherId: string;
  clock(): number;
  history: readonly ReviewHistoryEntry[];
  /** Did this run post its review (its posted.json is there)? */
  hasReceipt(runId: string): boolean;
  open: OpenHeads;
  marks: Map<number, FeedbackMark>;
  /** A review or fix run is queued or running for this pull request: it is left alone. */
  busy(pr: number): boolean;
  stopped(): boolean;
  store: FeedbackStore;
  fold(pr: number, outcomes: ObservedOutcome[], at: string): FoldResult;
  log(m: string): void;
}

export interface FeedbackCheckResult { sampled: number[]; final: number[]; skipped?: "no-login" }

/**
 * One feedback sweep. Never throws; the logs carry the pull request number and counts only (no thread text, reply or login).
 * Liveness is checked after every awaited call and right before a fold: when the watcher is stopped or the deadline has passed, a
 * late answer is dropped. An incomplete observation (a permission lookup failed) is neither folded nor made final.
 */
export async function checkReviewFeedback(d: FeedbackCheckDeps): Promise<FeedbackCheckResult> {
  const result: FeedbackCheckResult = { sampled: [], final: [] };
  try {
    const now = d.clock();
    const deadline = now + FEEDBACK_DEADLINE_MS;
    const alive = (): boolean => !d.stopped() && d.clock() < deadline;
    const left = (): number => Math.max(1000, Math.min(FEEDBACK_CALL_MS, deadline - d.clock()));
    if (!alive()) return result;
    const prs = reviewedPrs(d.history, d.watcherId, d.hasReceipt);
    const tracked = new Set(prs);
    for (const [pr, m] of d.marks) {
      if (!tracked.has(pr)) d.marks.delete(pr);
      else if (m.final && d.open.heads.has(pr)) d.marks.set(pr, { at: 0, tried: m.tried, final: false }); // reopened
      else if (!m.final && !d.open.heads.has(pr) && d.open.complete) m.at = 0; // closed since the last read: the last read is due now
    }
    const due = feedbackDue(prs.filter((pr) => !d.busy(pr)), d.marks, now);
    if (due.length === 0) return result;
    let login = "";
    try {
      login = (await d.store.stepLogin(left())).trim();
    } catch {
      d.log("[feedback] the login could not be read");
      return result;
    }
    if (!alive()) return result;
    if (!login) return { ...result, skipped: "no-login" };
    const permissions = new Map<string, string>();
    const permissionOf = async (who: string): Promise<string> => {
      const known = permissions.get(who);
      if (known !== undefined) return known;
      const level = await d.store.permission(who, left());
      permissions.set(who, level);
      return level;
    };
    /** Reads, counts and folds one pull request. "final": a closed one was read completely and folded. */
    const readOne = async (pr: number): Promise<"final" | "open" | "dropped"> => {
      let closed = false;
      if (!d.open.heads.has(pr)) {
        if (d.open.complete) {
          closed = true;
        } else {
          const change = await d.store.changeForFix?.(pr, left());
          if (!alive() || !change) return "dropped";
          const state = String(change.state).toUpperCase();
          if (state === "CLOSED" || state === "MERGED") closed = true;
          else if (state !== "OPEN") return "dropped";
        }
      }
      const reviews = await d.store.changeReviews(pr, left());
      if (!alive()) return "dropped";
      const trusted = trustedReviewIds(reviews, login);
      const threads = await d.store.reviewThreads(pr, left());
      if (!alive()) return "dropped";
      // the store stops at this many threads: the rest is not seen, so the read is not complete
      if (threads.length >= MAX_REVIEW_THREADS) return "dropped";
      const seen = await outcomesOfPeople(threads, login, trusted, permissionOf, alive);
      if (!alive() || !seen.complete) return "dropped";
      const at = new Date(now).toISOString();
      if (!alive()) return "dropped"; // right before the fold: a late answer is dropped
      const folded = d.fold(pr, seen.outcomes.map((o) => ({ ...o, at })), at);
      if (folded === "pending") return "dropped";
      d.marks.set(pr, { at: now, tried: now, final: closed });
      if (seen.outcomes.length > 0) d.log(`[feedback] #${pr}: ${seen.outcomes.length} comments accepted or rejected`);
      return closed ? "final" : "open";
    };
    for (const pr of due) {
      if (!alive()) break;
      result.sampled.push(pr);
      // `tried` is stamped right before this pull request is attempted: one not reached (the deadline) keeps its place at the front
      const prev = d.marks.get(pr) ?? { at: 0, tried: 0, final: false };
      d.marks.set(pr, { ...prev, tried: d.clock() });
      try {
        const done = await readOne(pr);
        if (done === "final") result.final.push(pr);
      } catch {
        d.log(`[feedback] #${pr}: could not be read; tried again later`);
      }
    }
    return result;
  } catch {
    d.log("[feedback] the sweep stopped on an error");
    return result;
  }
}

export interface PostedKindsDeps {
  watcherId: string;
  history: readonly ReviewHistoryEntry[];
  clock(): number;
  /** The run folder of a run, when the watcher knows it. */
  runDir(runId: string): string | undefined;
  busy(pr: number): boolean;
  stopped(): boolean;
  store: Pick<FeedbackStore, "reviewThreads" | "stepLogin"> & Pick<StoryStore, "changeReviews">;
  /** Folds a run's accounting into the data file, after its kinds were written. */
  fold(runId: string): FoldResult;
  log(m: string): void;
}

/**
 * Reads again the kinds of a review that is on GitHub but whose receipt has none: the thread read failed when the step wrote the receipt,
 * and no later run of that head would read it (#2016). The receipt stays on disk until its kinds are read, so this is retried at each
 * check, at most FEEDBACK_PRS_PER_CHECK receipts a check. A read that is incomplete writes nothing. Returns how many receipts were
 * completed. Never throws; the logs name no thread text, login or path.
 */
export async function recoverPostedKinds(d: PostedKindsDeps): Promise<number> {
  let recovered = 0;
  try {
    const deadline = d.clock() + FEEDBACK_DEADLINE_MS;
    const alive = (): boolean => !d.stopped() && d.clock() < deadline;
    const left = (): number => Math.max(1000, Math.min(FEEDBACK_CALL_MS, deadline - d.clock()));
    const wanted: { runId: string; pr: number; head: string; dir: string; receipt: NonNullable<ReturnType<typeof readPostedReceipt>> }[] = [];
    const seen = new Set<string>();
    for (const h of d.history) {
      if (wanted.length >= FEEDBACK_PRS_PER_CHECK) break;
      if (seen.has(h.runId)) continue;
      seen.add(h.runId);
      const src = parseReviewSource(h.source, d.watcherId);
      const dir = d.runDir(h.runId);
      if (!src || !dir || d.busy(src.pr)) continue;
      const receipt = readPostedReceipt(dir, src.head);
      if (!receipt || receipt.found !== true || receipt.kinds !== undefined) continue;
      wanted.push({ runId: h.runId, pr: src.pr, head: src.head, dir, receipt });
    }
    if (wanted.length === 0 || !alive()) return 0;
    // no login is fine here: a GitHub App token has none, and the thread's `mine` flag says which comments are the Foundry's
    const login = (await d.store.stepLogin(left())).trim();
    for (const w of wanted) {
      if (!alive()) break;
      try {
        const reviews = await d.store.changeReviews(w.pr, left());
        if (!alive()) break;
        const ids = trustedReviewIds(reviews.filter((r) => r.commitId === w.head), login || undefined);
        const threads = await d.store.reviewThreads(w.pr, left());
        if (!alive()) break;
        // the store stops at MAX_REVIEW_THREADS: a count from a cut list would be wrong, so nothing is written
        if (threads.length >= MAX_REVIEW_THREADS) continue;
        const kinds: Record<string, number> = {};
        for (const t of threads) {
          const ours = login ? t.author === login : t.mine === true;
          const kind = ours && ids.has(t.reviewId) ? kindFromBody(t.body) : undefined;
          if (kind) kinds[kind] = (kinds[kind] ?? 0) + 1;
        }
        if (!alive()) break;
        if (writePostedKinds(w.dir, w.receipt, kinds)) {
          recovered++;
          d.fold(w.runId);
        }
      } catch {
        d.log(`[feedback] #${w.pr}: the kinds of a posted review could not be read; tried again at the next check`);
      }
    }
    return recovered;
  } catch {
    d.log("[feedback] the kinds of posted reviews could not be read");
    return recovered;
  }
}
