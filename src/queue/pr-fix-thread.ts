// Reading a review thread to its end, over as many checks as it takes (#1984), and the late failure reply that needs it.
// A read saves its place in the backlog after every page: the next page, the id of the last comment read, and the markers seen so far
// (numbers and run ids only). Nothing is posted unless the thread was read to its end. Comment text is untrusted: it is only parsed.
import { failedReply, fixMarks, parseFixSource, reviewCommentFacts, type ReviewCommentFacts } from "../review/pr-fix.js";
import { FIX_MAX_SCANS, FIX_RUN_ID, type FixBacklog } from "./pr-fix-backlog.js";
import type { FixCheckDeps } from "./pr-fix-watch.js";

export const FIX_CALL_TIMEOUT_MS = 15_000;
/** Pages of 100 for one visit of a pull request; a thread read goes on up to FIX_PR_CHUNKS times that many pages in one check. */
export const FIX_PR_PAGES = 3;
export const FIX_PR_CHUNKS = 4;
export const FIX_REPORT_READS_PER_CHECK = 2;

export class GaveUp extends Error {}
export type Call = <T>(f: () => Promise<T>) => Promise<T>;

export const firstLine = (e: unknown): string => String(e instanceof Error ? e.message : e).split("\n")[0]!.slice(0, 200);

/** "Not found" as gh words it (a deleted comment); anything else is a failure that may pass. */
export function isGone(e: unknown): boolean {
  const stderr = typeof e === "object" && e !== null && "stderr" in e ? String((e as { stderr: unknown }).stderr) : "";
  return /not found|HTTP 404/i.test(`${e instanceof Error ? e.message : String(e)}\n${stderr}`);
}

export interface ThreadMarks {
  commands: Set<number>;
  runs: Set<string>;
  /** True when the thread was read to its last page; only then may a reply be posted. */
  complete: boolean;
}

export interface ThreadDeps {
  backlog: FixBacklog;
  login: string;
  call: Call;
  /** `pages` pages of the thread from `page` on, in one call; `timeoutMs` is the time for each page request. */
  read: (pr: number, page: number, pages: number, timeoutMs: number) => Promise<{ entries: unknown[]; more: boolean }>;
  /** Puts the entries into the facts of the check. */
  add: (entries: readonly unknown[]) => ReviewCommentFacts[];
  failed: (msg: string) => void;
  /** Milliseconds left before the check gives up; unset means no limit. */
  timeLeft?: () => number;
  /** The time kept for one page request (default FIX_CALL_TIMEOUT_MS). */
  pageMs?: number;
  /** The least time a page request may get before a call is started (default `pageMs`). */
  minPageMs?: number;
  /** Called when a read is not started for lack of time, or fails with a shortened page budget: the next check then reads the failure reports first. */
  onTimeShort?: () => void;
}

/** The time kept for one page request of a thread read: the call timeout, or less when the check has a short deadline. */
export const threadPageMs = (deadlineMs: number): number => Math.min(FIX_CALL_TIMEOUT_MS, Math.floor(deadlineMs / 4));

/** The least time a page request needs before a read is started: a third of `threadPageMs`. */
export const threadMinPageMs = (deadlineMs: number): number => Math.max(1, Math.floor(threadPageMs(deadlineMs) / 3));

/**
 * Reads the thread of a pull request on from its saved place (up to FIX_PR_PAGES * FIX_PR_CHUNKS calls in one check).
 * A resumed read takes the last page read before together with the next one, in one call, and that page must still hold the last comment
 * read: when it does not (comments were deleted, so pages moved), the read starts over, because a marker may have moved to a page already passed.
 * So every successful call moves the read on, also when a check has time for only one. A read error returns undefined, the place kept.
 * With `timeLeft`, a call is started only when each of its page requests can get at least `minPageMs` before the deadline;
 * each gets the time left shared out, at most `pageMs`. Otherwise the read stops, place kept.
 */
export async function scanThread(pr: number, t: ThreadDeps): Promise<ThreadMarks | undefined> {
  const scans = t.backlog.scans;
  const saved = scans.get(pr);
  // a new thread is admitted only while there is room: running reads finish first, so none is pushed out and starved
  const admit = saved !== undefined || scans.size < FIX_MAX_SCANS;
  let from = saved ? Math.max(1, saved.page - 1) : 1;
  let verify = saved?.last;
  const commands = new Set<number>(saved?.commands ?? []);
  const runs = new Set<string>(saved?.runs ?? []);
  let last = saved?.last;
  let more = true;
  // a call given less than the full page time that fails or is cut off by the deadline: the next check reads this thread first, with its full time
  let shortened = false;
  try {
    for (let n = 0; more && n < FIX_PR_PAGES * FIX_PR_CHUNKS; n++) {
      const pages = verify !== undefined ? 2 : 1;
      // each page request gets the time left shared out (at most pageMs); when that is below the minimum, stop, the place is kept
      const full = t.pageMs ?? FIX_CALL_TIMEOUT_MS;
      const least = Math.min(full, t.minPageMs ?? full);
      const each = t.timeLeft ? Math.min(full, Math.floor(t.timeLeft() / pages)) : full;
      if (each < least) {
        t.onTimeShort?.();
        break;
      }
      shortened = each < full;
      const r = await t.call(() => t.read(pr, from, pages, each));
      const facts = r.entries.flatMap((e) => reviewCommentFacts(e) ?? []);
      if (verify !== undefined && !facts.some((f) => f.id === verify)) { // the pages moved: start over
        commands.clear();
        runs.clear();
        last = undefined;
        from = 1;
        verify = undefined;
        scans.delete(pr);
        continue;
      }
      verify = undefined;
      t.add(r.entries);
      const marks = fixMarks(facts, t.login);
      for (const c of marks.commands) commands.add(c);
      for (const id of marks.runs) if (FIX_RUN_ID.test(id)) runs.add(id);
      last = facts.at(-1)?.id ?? last;
      more = r.more;
      from += pages;
      if (more && admit) scans.set(pr, { page: from, ...(last !== undefined ? { last } : {}), commands: [...commands], runs: [...runs] });
    }
  } catch (e) {
    // a call given less than the full page time that fails, or that the check's deadline cuts off, must not starve the thread:
    // the next check reads it first, with the full budget
    if (shortened) t.onTimeShort?.();
    if (e instanceof GaveUp) throw e;
    t.failed(`the review comments of pull request #${pr} could not be read: ${firstLine(e)}`);
    return undefined;
  }
  if (!more) scans.delete(pr);
  return { commands, runs, complete: !more };
}

export interface Late {
  facts: Map<number, ReviewCommentFacts>;
  marksNow: () => ReturnType<typeof fixMarks>;
  scan: (pr: number) => Promise<ThreadMarks | undefined>;
}

/** One failure reply for each failed fix run that has no `done` or `failed` marker in its thread, also when its command left the window. */
export async function reportFailures(d: FixCheckDeps, call: Call, c: Late): Promise<void> {
  const tries = d.backlog.reportTries;
  const seen = new Set<string>();
  const due = d.history()
    .filter((h) => {
      if (h.status !== "failed" || seen.has(h.runId) || d.reported.has(h.runId) || parseFixSource(h.source) === undefined) return false;
      seen.add(h.runId);
      return true;
    })
    .sort((x, y) => (tries.get(x.runId) ?? 0) - (tries.get(y.runId) ?? 0)); // a run whose thread cannot be read does not hold up the others
  let reads = 0;
  for (const h of due) {
    const s = parseFixSource(h.source);
    if (!s) continue;
    if (c.marksNow().runs.has(h.runId)) {
      d.reported.add(h.runId); // the thread has its outcome already
      continue;
    }
    // the marker may sit on any page of the thread, also when the command was found early: the whole thread is read before a reply
    if (reads >= FIX_REPORT_READS_PER_CHECK) continue;
    reads++;
    // the try is counted before the read: a read cut off by the deadline still gives the next run its turn
    tries.set(h.runId, (tries.get(h.runId) ?? 0) + 1);
    const read = await c.scan(s.pr);
    if (!read) continue;
    if (read.runs.has(h.runId) || c.marksNow().runs.has(h.runId)) {
      d.reported.add(h.runId); // the thread has its outcome already
      continue;
    }
    if (!read.complete) { // a marker may be on a page that was not read yet: the read goes on at the next check
      d.actOnce(`the failure of fix run ${h.runId} is not reported yet: the thread of pull request #${s.pr} is read over the next checks`);
      continue;
    }
    let command = c.facts.get(s.command);
    if (!command) { // on a page read at an earlier check: look the comment up by its id
      try {
        command = reviewCommentFacts(await call(() => d.store.reviewComment(s.command, FIX_CALL_TIMEOUT_MS)));
      } catch (e) {
        if (e instanceof GaveUp) throw e;
        if (!isGone(e)) {
          tries.set(h.runId, (tries.get(h.runId) ?? 0) + 1);
          d.actOnce(`the failure of fix run ${h.runId} was not reported: ${firstLine(e)}`);
          continue;
        }
      }
    }
    if (!command?.inReplyTo) {
      d.reported.add(h.runId);
      d.act(`fix run ${h.runId} failed, but its command ${s.command} is gone from pull request #${s.pr}: no reply`);
      continue;
    }
    const inReplyTo = command.inReplyTo;
    try {
      await call(() => d.store.replyToReviewComment(s.pr, inReplyTo, failedReply(s.command, h.runId, d.runLink(h.runId)), FIX_CALL_TIMEOUT_MS));
      d.reported.add(h.runId);
      d.act(`fix run ${h.runId} failed: told the thread of comment ${s.command}`);
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      tries.set(h.runId, (tries.get(h.runId) ?? 0) + 1);
      d.actOnce(`the failure of fix run ${h.runId} was not reported: ${firstLine(e)}`);
    }
  }
}
