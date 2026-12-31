// Feedback on the Foundry's review comments, read apart from review runs (#2016). A review run reads the feedback of a pull request only
// when it starts, so a 👍 on a pull request nobody pushes to again (or the last word before it closes) was never counted. The pr-review
// watcher calls checkReviewFeedback at the end of each check: a few reviewed pull requests, oldest attempt first, each open one every few
// hours, and one last complete read when it has closed. The outcomes are counted by the same rule as in a review run (outcomesOfPeople).
// What the sweep has read is kept in memory only: after a restart each pull request is read once more, and the fold is idempotent.
// A GitHub App sign-in has no login (#2096): the Foundry's reviews and comments are then told by GitHub's own marks (ownReviewIds, `mine`).
// A big pull request is read in bounded batches over several checks (pr-feedback-progress.ts) and folded once, when the read is complete.
import { kindFromBody, type ObservedOutcome } from "../review/acceptance.js";
import { trustedReviewIds } from "../review/pull-request.js";
import { readPostedReceipt, writePostedKinds, type FoldResult } from "../repos/review-acceptance.js";
import type { StoryStore } from "../stories/store.js";
import { advanceFeedback, FEEDBACK_PROGRESS_MS, newProgress, type FeedbackProgress } from "./pr-feedback-progress.js";
import { parseReviewSource, type OpenHeads, type ReviewHistoryEntry } from "./pr-review-watch.js";

/** At most this many pull requests are read by one check. */
export const FEEDBACK_PRS_PER_CHECK = 3;
/** An open pull request is read again after this time. */
export const FEEDBACK_INTERVAL_MS = 6 * 3600_000;
/** The most one gh call may take. */
export const FEEDBACK_CALL_MS = 60_000;
/** The most the whole sweep of one check may take. */
export const FEEDBACK_DEADLINE_MS = 90_000;
/** `reviewThreads` reads at most this many review threads of a pull request; a read of that many is cut, so it is never taken as complete. */
export const MAX_REVIEW_THREADS = 1000;
/** The receipt scan of one check looks at most at this many history entries (local files only). */
export const RECOVER_SCAN_WINDOW = 200;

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
export type FeedbackStore = Required<Pick<StoryStore, "reviewThreads" | "stepLogin">> &
  Pick<StoryStore, "changeReviews" | "permission" | "changeForFix" | "ownReviewIds" | "reviewThreadPage">;

type OwnedStore = Pick<StoryStore, "changeReviews" | "ownReviewIds">;

/**
 * The login gh acts as. A GitHub App token has none: `gh api user` fails, and that is "" (as in tools/pr-review), not a failed read; the
 * reviews and threads are then told apart by GitHub's own marks. A login that fails for another reason gives "" too, which is safe: only
 * what GitHub marks as written by this account counts then.
 */
async function loginOf(store: Pick<FeedbackStore, "stepLogin">, timeoutMs: number): Promise<string> {
  try {
    return (await store.stepLogin(timeoutMs)).trim();
  } catch {
    return "";
  }
}

/**
 * The reviews of a pull request. With a login they are as `changeReviews` gives them. With none (a GitHub App), each is marked `mine` when
 * GitHub says the account wrote it (`ownReviewIds`, read second, so a review missing from it counts as not ours); `alive()` is checked
 * between the two requests. Returns undefined when the watcher stopped. Throws when a read fails, or when there is no login and the store
 * cannot tell its own reviews.
 */
export async function readOwnedReviews(
  store: OwnedStore, pr: number, login: string, left: () => number, alive: () => boolean,
): Promise<Awaited<ReturnType<StoryStore["changeReviews"]>> | undefined> {
  const reviews = await store.changeReviews(pr, left());
  if (!alive()) return undefined;
  if (login) return reviews;
  if (!store.ownReviewIds) throw new Error("this store cannot tell its own reviews without a login");
  const own = new Set(await store.ownReviewIds(pr, left()));
  if (!alive()) return undefined;
  return reviews.map((r) => ({ ...r, mine: typeof r.id === "number" && own.has(r.id) }));
}

export interface FeedbackCheckDeps {
  watcherId: string;
  clock(): number;
  history: readonly ReviewHistoryEntry[];
  /** Did this run post its review (its posted.json is there)? */
  hasReceipt(runId: string): boolean;
  open: OpenHeads;
  marks: Map<number, FeedbackMark>;
  /** The batches read so far of the pull requests being read (memory only; dropped when a pull request is folded). */
  progress: Map<number, FeedbackProgress>;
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
    for (const pr of d.progress.keys()) if (!tracked.has(pr)) d.progress.delete(pr);
    const due = feedbackDue(prs.filter((pr) => !d.busy(pr)), d.marks, now);
    if (due.length === 0) return result;
    const login = await loginOf(d.store, left());
    if (!alive()) return result;
    // no login is fine when the store can tell its own reviews (a GitHub App): `mine` and ownReviewIds stand in for it
    if (!login && !d.store.ownReviewIds) return { ...result, skipped: "no-login" };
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
      let progress = d.progress.get(pr);
      // a read is dropped when it is too old, or when it began with the pull request in another state (a read begun while it was open
      // may have counted pages that changed before it closed, so a closed pull request is read again from its first page)
      if (progress && (now - progress.startedAt > FEEDBACK_PROGRESS_MS || progress.closed !== closed)) {
        d.progress.delete(pr);
        progress = undefined;
      }
      if (!progress) {
        const reviews = await readOwnedReviews(d.store, pr, login, left, alive);
        if (!reviews || !alive()) return "dropped";
        const trusted = trustedReviewIds(reviews, login || undefined);
        // no login and none of the reviews found as ours: the read of the ownership is not trusted, so nothing is counted or made final
        if (!login && trusted.size === 0) return "dropped";
        progress = newProgress(now, trusted, closed);
        d.progress.set(pr, progress);
      }
      const step = await advanceFeedback(progress, {
        login,
        at: new Date(now).toISOString(),
        alive,
        permission: (who) => d.store.permission(who, left()),
        readPage: async (after) => {
          if (d.store.reviewThreadPage) return d.store.reviewThreadPage(pr, after, left());
          const threads = await d.store.reviewThreads(pr, left());
          // the store stops at this many threads: the rest is not seen, so the read is not complete
          if (threads.length >= MAX_REVIEW_THREADS) throw new Error("the thread list was cut");
          return { threads };
        },
      });
      if (step !== "done" || !alive()) return "dropped"; // "more": the next check goes on with the next batch
      const at = new Date(now).toISOString();
      // each outcome keeps the time its page was read; `at` is only the fallback of the fold
      const folded = d.fold(pr, progress.outcomes, at);
      if (folded === "pending") return "dropped"; // the read is kept: the next check tries the fold again
      d.progress.delete(pr);
      d.marks.set(pr, { at: now, tried: now, final: closed });
      if (progress.outcomes.length > 0) d.log(`[feedback] #${pr}: ${progress.outcomes.length} comments accepted or rejected`);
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
  store: Pick<FeedbackStore, "reviewThreads" | "stepLogin"> & OwnedStore;
  /** Run id → when its kinds were last tried (ms; memory only). The ones tried longest ago go first. */
  tried: Map<string, number>;
  /** Where the next scan of the history starts (memory only); the scan wraps around. */
  scan: { at: number };
  /** Folds a run's accounting into the data file, after its kinds were written. */
  fold(runId: string): FoldResult;
  log(m: string): void;
}

/**
 * Reads again the kinds of a review that is on GitHub but whose receipt has none: the thread read failed when the step wrote the receipt,
 * and no later run of that head would read it (#2016). The receipt stays on disk until its kinds are read, so this is retried at each
 * check, at most FEEDBACK_PRS_PER_CHECK receipts a check: those tried longest ago first, so receipts that keep failing do not keep the
 * others from being read. One check scans a window of RECOVER_SCAN_WINDOW history entries that moves on at each check and wraps around.
 * A read that is incomplete writes nothing; with no login (a GitHub App) that includes a head where none of the reviews is found as ours,
 * since an empty list would be kept for good. Returns how many receipts were completed. Never throws; the logs name no thread text,
 * login or path.
 */
export async function recoverPostedKinds(d: PostedKindsDeps): Promise<number> {
  let recovered = 0;
  try {
    const deadline = d.clock() + FEEDBACK_DEADLINE_MS;
    const alive = (): boolean => !d.stopped() && d.clock() < deadline;
    const left = (): number => Math.max(1000, Math.min(FEEDBACK_CALL_MS, deadline - d.clock()));
    const wanted: { runId: string; pr: number; head: string; dir: string; receipt: NonNullable<ReturnType<typeof readPostedReceipt>> }[] = [];
    const seen = new Set<string>();
    const total = d.history.length;
    const first = total === 0 ? 0 : d.scan.at % total;
    const count = Math.min(RECOVER_SCAN_WINDOW, total);
    d.scan.at = total === 0 ? 0 : (first + count) % total;
    for (let i = 0; i < count; i++) {
      const h = d.history[(first + i) % total]!;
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
    const lastTried = (runId: string): number => d.tried.get(runId) ?? 0;
    wanted.sort((a, b) => lastTried(a.runId) - lastTried(b.runId)); // stable: ties stay in history order
    wanted.length = Math.min(wanted.length, FEEDBACK_PRS_PER_CHECK);
    // no login is fine here: a GitHub App token has none, and the review ids GitHub marks as ours and the thread's `mine` flag stand in
    const login = await loginOf(d.store, left());
    if (!alive() || (!login && !d.store.ownReviewIds)) return 0;
    for (const w of wanted) {
      if (!alive()) break;
      // stamped right before the attempt: a receipt the deadline stopped before it was reached keeps its place at the front
      d.tried.set(w.runId, Math.max(1, d.clock()));
      try {
        const reviews = await readOwnedReviews(d.store, w.pr, login, left, alive);
        if (!reviews || !alive()) break;
        const ids = trustedReviewIds(reviews.filter((r) => r.commitId === w.head), login || undefined);
        if (!login && ids.size === 0) {
          d.log(`[feedback] #${w.pr}: the posted review was not found as our own; tried again later`);
          continue;
        }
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
          d.tried.delete(w.runId);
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
