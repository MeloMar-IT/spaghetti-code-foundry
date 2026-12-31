// A feedback read of a big pull request, in bounded batches over several checks (#2096). One check reads at most one page of review threads
// and looks up at most FEEDBACK_PEOPLE_BATCH people; what is read so far is kept in memory (per pull request), and the pull request is
// folded once, when every page is read. Nothing is written before that, so a restart just begins the read again.
import { feedbackLogins, observedOutcomes, MAX_FEEDBACK_OUTCOMES, MAX_FEEDBACK_PEOPLE, type ObservedOutcome, type OutcomeThread } from "../review/acceptance.js";

/** The most permission lookups of one check for one pull request. */
export const FEEDBACK_PEOPLE_BATCH = 50;
/** The most thread pages (of 100) of one read; a longer pull request is never read complete. */
export const MAX_FEEDBACK_PAGES = 50;
/** A read that is older than this is started again (the reviews and threads may have changed). */
export const FEEDBACK_PROGRESS_MS = 6 * 3600_000;

export interface FeedbackProgress {
  startedAt: number;
  /** Whether the pull request was closed when the read started: a read begun while it was open is not used once it is closed. */
  closed: boolean;
  /** The review ids that hold comments of the Foundry (read when the read started). */
  trusted: ReadonlySet<number>;
  /** The cursor of the next page of threads; undefined with `exhausted`: there is none. */
  cursor?: string;
  exhausted: boolean;
  pages: number;
  /** When the page being counted was read (ISO): each outcome keeps it, also across retries of the fold. */
  pageAt: string;
  /** The threads of the page being counted, and the people of that page whose access is not known yet. */
  page: OutcomeThread[];
  queue: string[];
  /** The access level of each person looked up so far. */
  levels: Map<string, string>;
  outcomes: ObservedOutcome[];
}

export const newProgress = (now: number, trusted: ReadonlySet<number>, closed: boolean): FeedbackProgress => ({
  startedAt: now, closed, trusted, exhausted: false, pages: 0, pageAt: "", page: [], queue: [], levels: new Map(), outcomes: [],
});

export interface FeedbackIo {
  login: string;
  /** The time of this check (ISO): a page read now is observed now. */
  at: string;
  readPage(after: string | undefined): Promise<{ threads: OutcomeThread[]; next?: string }>;
  permission(who: string): Promise<string>;
  alive(): boolean;
}

/**
 * One batch: reads the next page when the last one is counted, looks up at most FEEDBACK_PEOPLE_BATCH people of the page, and counts the page
 * once all its people are known. "done": every page is read and counted (`outcomes` is complete). "more": the next check goes on.
 * "stopped": the watcher stopped or the deadline passed. Throws when a read or a lookup fails: the progress is kept as it is, so the next
 * check repeats just that call.
 */
export async function advanceFeedback(p: FeedbackProgress, io: FeedbackIo): Promise<"done" | "more" | "stopped"> {
  if (p.page.length === 0 && p.queue.length === 0) {
    if (p.exhausted) return "done";
    if (p.pages >= MAX_FEEDBACK_PAGES) throw new Error("too many review threads");
    const got = await io.readPage(p.cursor);
    if (!io.alive()) return "stopped";
    p.pages++;
    p.pageAt = io.at;
    p.page = got.threads;
    p.cursor = got.next;
    p.exhausted = got.next === undefined;
    p.queue = feedbackLogins(got.threads, io.login, p.trusted, Number.MAX_SAFE_INTEGER).logins.filter((who) => !p.levels.has(who));
  }
  for (const who of p.queue.slice(0, FEEDBACK_PEOPLE_BATCH)) {
    if (!io.alive()) return "stopped";
    if (p.levels.size >= MAX_FEEDBACK_PEOPLE) throw new Error("too many people");
    const level = await io.permission(who);
    if (!io.alive()) return "stopped";
    p.levels.set(who, level);
    p.queue.shift();
  }
  if (p.queue.length > 0) return "more";
  const people = new Set([...p.levels].filter(([, level]) => ["write", "maintain", "admin"].includes(level)).map(([who]) => who));
  const found = observedOutcomes(p.page, io.login, p.trusted, people).map((o) => ({ ...o, at: p.pageAt }));
  // the limit is checked before any state changes: a retry of an overflowing page overflows again, so nothing is folded
  if (p.outcomes.length + found.length > MAX_FEEDBACK_OUTCOMES) throw new Error("too many outcomes");
  p.outcomes.push(...found);
  p.page = [];
  return p.exhausted ? "done" : "more";
}
