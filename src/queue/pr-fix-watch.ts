// The /fix command of the pr-review watcher (#1735): one check looks for replies `/fix` to the Foundry's line comments, and starts one
// pr-fix run for each. Everything the watcher has (the store, the permission lookup, the scheduler) comes in through `FixCheckDeps`,
// so this is tested without a watcher, a server or git. Comment text is untrusted data: it is never run, only parsed.
// The newest comments of the repository are the fast path. Commands that wait (a locked pull request, a budget) are kept in the backlog
// (pr-fix-backlog.ts), and a sweep reads the comments of a few open pull requests at every check, so a command is not lost when the
// window of newest comments moved on (#1872).
import {
  fixMarks, foundryBranchReply, forkReply, isFoundryReview, parseFixCommand, parseFixSource, queuedReply, reviewCommentFacts,
  type ReviewCommentFacts,
} from "../review/pr-fix.js";
import type { StoryStore } from "../stories/store.js";
import { FIX_MAX_PENDING, type FixBacklog } from "./pr-fix-backlog.js";
import { FIX_CALL_TIMEOUT_MS, FIX_PR_PAGES, firstLine, GaveUp, isGone, reportFailures, scanThread, threadMinPageMs, threadPageMs, type Call, type ThreadMarks } from "./pr-fix-thread.js";
import { reviewCandidate, type ReviewCandidate, type ReviewHistoryEntry } from "./pr-review-watch.js";

export { FIX_CALL_TIMEOUT_MS, FIX_PR_CHUNKS, FIX_PR_PAGES, FIX_REPORT_READS_PER_CHECK } from "./pr-fix-thread.js";

export const FIX_LOOKBACK_MS = 3 * 24 * 3600_000;
export const FIX_PAGES = 3;
export const FIX_LOOKUPS_PER_CHECK = 10;
export const FIX_DEADLINE_MS = 60_000;
/** Waiting commands that are looked up by their id at one check. */
export const FIX_PENDING_LOOKUPS_PER_CHECK = 10;
export const FIX_SWEEP_READS_PER_CHECK = 2;
/** Pages of the open-pull-request listing, past the ones the watcher reads, that the sweep reads at one check. */
export const FIX_LIST_PAGES_PER_CHECK = 2;
/** The share of the deadline in which the lookups and the sweep start calls and wait for them; the rest is for deciding the commands. */
export const FIX_READ_SHARE = 0.5;
const MAX_IGNORED = 1000;

export type FixStore = Required<Pick<StoryStore, "recentReviewComments" | "reviewComment" | "changeReviewById" | "replyToReviewComment" | "stepLogin" | "changeReviewComments" | "changeForFix" | "openChangesForReview">>;
export type FixPr = Pick<ReviewCandidate, "number" | "fork" | "headRefName">;

export interface FixCheckDeps {
  repo: string;
  maxPerTick: number;
  now: number;
  openPrs: readonly ReviewCandidate[];
  /** False when the list of open pull requests was cut off by its limit: a pull request missing from it may still be open. */
  openPrsComplete: boolean;
  /** The pages of 100 that `openPrs` covers from page 1: when it was cut off, the sweep goes on with the next page of the listing. 0: `openPrs` is a later window, the sweep does not read on. */
  openPrsPages: number;
  /** Kept by the caller between checks, changed in place by the check, and saved at its end. */
  backlog: FixBacklog;
  saveBacklog: () => void;
  /** The runs of the watchers of this repository, read again at every call (a second watcher may have queued the command meanwhile). */
  history: () => readonly ReviewHistoryEntry[];
  store: FixStore;
  /** Does this login have write access? Rejects when the lookup fails. */
  writer: (login: string, timeoutMs?: number) => Promise<boolean>;
  /** The sentence for the budget that stops new runs, or undefined. */
  limitReason: () => string | undefined;
  isLocked: (key: string) => boolean;
  /** Queues the run; the run's id, or undefined when the flow is refused. */
  queueFix: (pr: FixPr, root: ReviewCommentFacts, command: ReviewCommentFacts) => string | undefined;
  act: (msg: string) => void;
  /** Like `act`, but not again when the last lines already say it. */
  actOnce: (msg: string) => void;
  /** Commands that need no more looks (not writers, not ours, refused). Kept by the caller between checks. */
  ignored: Set<number>;
  /** Failed fix runs that got their failure reply. */
  reported: Set<string>;
  runLink: (runId: string) => string | undefined;
  alive: () => boolean;
  deadlineMs?: number;
}

/** The time for reading (lookups, the sweep) is over: the check goes on with deciding the commands. */
class ReadOver extends Error {}

/** The refusals being posted right now, by repository and command: two watchers of one repository post one refusal. */
const refusing = new Set<string>();

/** Repositories whose last check skipped a thread read for lack of time: the next check reads the failure reports first, with its full time. */
const owedReads = new Set<string>();

const handledByHistory = (history: readonly ReviewHistoryEntry[]): Set<number> => {
  const out = new Set<number>();
  for (const h of history) {
    const s = parseFixSource(h.source);
    if (s) out.add(s.command);
  }
  return out;
};

const byId = (a: ReviewCommentFacts, b: ReviewCommentFacts): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const isCommand = (f: ReviewCommentFacts): boolean => f.inReplyTo !== undefined && !f.bot && parseFixCommand(f.body) !== undefined;

/** One check for fix commands. Throws only when the first reads fail; a failure for one command is a line of activity. */
export async function checkFixCommands(d: FixCheckDeps): Promise<void> {
  let expired = false;
  let readExpired = false;
  let onDeadline: (e: Error) => void = () => undefined;
  let onReadDeadline: (e: Error) => void = () => undefined;
  const deadline = new Promise<never>((_, reject) => { onDeadline = reject; });
  const readDeadline = new Promise<never>((_, reject) => { onReadDeadline = reject; });
  deadline.catch(() => undefined); // nobody may be racing it when it fires
  readDeadline.catch(() => undefined);
  const total = d.deadlineMs ?? FIX_DEADLINE_MS;
  const startedAt = Date.now();
  const timeLeft = () => (alive() ? total - (Date.now() - startedAt) : 0);
  const timer = setTimeout(() => { expired = true; onDeadline(new GaveUp("the check ran out of time")); }, total);
  const readTimer = setTimeout(() => { readExpired = true; onReadDeadline(new ReadOver("the time for reading is over")); }, Math.max(1, Math.floor(total * FIX_READ_SHARE)));
  function alive(): boolean { return !expired && d.alive(); }
  const readTime = () => !readExpired && alive();
  // every answer after the deadline (or after the watcher gave the check up) is dropped
  const call: Call = async (f) => {
    if (!alive()) throw new GaveUp("given up");
    const r = await Promise.race([f(), deadline]);
    if (!alive()) throw new GaveUp("given up");
    return r;
  };
  // a read: it also stops at the end of the reading time, so one that never answers cannot take the time for deciding the commands
  const readCall: Call = async (f) => {
    if (!alive()) throw new GaveUp("given up");
    if (readExpired) throw new ReadOver("the time for reading is over");
    const r = await Promise.race([f(), deadline, readDeadline]);
    if (!alive()) throw new GaveUp("given up");
    return r;
  };
  try {
    await run(d, call, readCall, readTime, alive, { timeLeft, pageMs: threadPageMs(total), minPageMs: threadMinPageMs(total) });
  } catch (e) {
    if (!(e instanceof GaveUp)) throw e;
  } finally {
    clearTimeout(timer);
    clearTimeout(readTimer);
    try {
      d.saveBacklog(); // also after the deadline: what was found is kept with the place of the sweep
    } catch (e) {
      d.actOnce(`the /fix backlog was not saved: ${firstLine(e)}`);
    }
  }
}

async function run(d: FixCheckDeps, call: Call, readCall: Call, readTime: () => boolean, alive: () => boolean, time: { timeLeft: () => number; pageMs: number; minPageMs: number }): Promise<void> {
  const t = FIX_CALL_TIMEOUT_MS;
  const login = (await call(() => d.store.stepLogin(t))).trim();
  if (!login) return d.actOnce("fix commands are not looked for: the account gh acts as is not known");
  const b = d.backlog;
  const floor = new Date(d.now - FIX_LOOKBACK_MS).toISOString();
  b.since ??= floor;

  const facts = new Map<number, ReviewCommentFacts>();
  const add = (entries: readonly unknown[]): ReviewCommentFacts[] => {
    const fresh: ReviewCommentFacts[] = [];
    for (const e of entries) {
      const f = reviewCommentFacts(e);
      if (f && !facts.has(f.id)) {
        facts.set(f.id, f);
        fresh.push(f);
      }
    }
    return fresh;
  };
  const marksNow = () => fixMarks([...facts.values()], login);
  const isHandled = (id: number, marks: { commands: ReadonlySet<number> }, hist: ReadonlySet<number>) => d.ignored.has(id) || marks.commands.has(id) || hist.has(id);
  const ignore = (id: number) => {
    d.ignored.add(id);
    b.pending.delete(id);
    if (d.ignored.size > MAX_IGNORED) d.ignored.delete(d.ignored.values().next().value!);
  };
  /** A command that must be tried later goes to the back, so older stuck commands cannot starve newer ones. */
  const defer = (id: number) => {
    const pr = b.pending.get(id);
    if (pr === undefined) return;
    b.pending.delete(id);
    b.pending.set(id, pr);
  };
  let overflowed = false;
  /** Keeps the commands among `found` that are not decided, before anything else is awaited (a deadline must not lose them). */
  const enrol = (found: readonly ReviewCommentFacts[], fromWindow: boolean) => {
    const marks = marksNow();
    const hist = handledByHistory(d.history());
    const since = Date.parse(b.since ?? floor);
    const fresh = found.filter((f) => isCommand(f) && !b.pending.has(f.id) && !isHandled(f.id, marks, hist) && (fromWindow || Date.parse(f.createdAt) >= since)).sort(byId);
    for (const f of fresh) {
      if (b.pending.size >= FIX_MAX_PENDING) {
        b.sweepGap = true; // `since` stays, so a later pass finds it again
        overflowed = true;
        d.actOnce(`more than ${FIX_MAX_PENDING} /fix commands are waiting: the newer ones are looked at later`);
        break;
      }
      b.pending.set(f.id, f.pr);
    }
  };
  // a thread read to its end over as many checks as it takes (see pr-fix-thread.ts); the finished ones are kept for the rest of this check
  const finished = new Map<number, ThreadMarks>();
  const scan = async (pr: number, reuse: boolean): Promise<ThreadMarks | undefined> => {
    const hit = reuse ? finished.get(pr) : undefined;
    if (hit) return hit;
    // the comments a thread read finds are enrolled here, not only by the listing or the sweep: `add` leaves out the ones already seen
    const m = await scanThread(pr, { backlog: b, login, call, read: (n, page, pages, ms) => d.store.changeReviewComments(n, pages, Math.min(t, time.pageMs, ms), page), minPageMs: time.minPageMs, add: (entries) => { const fresh = add(entries); enrol(fresh, false); return fresh; }, failed: (msg) => d.actOnce(msg), timeLeft: time.timeLeft, pageMs: time.pageMs, onTimeShort: () => { owedReads.add(d.repo); } });
    if (m?.complete) finished.set(pr, m);
    return m;
  };
  // a check that skipped a read for lack of time reads the saved threads of the waiting commands and the failure reports first, before the
  // listing: the discovery cannot use up their time. A read that is still short of time marks the next check the same way.
  const reportsFirst = owedReads.delete(d.repo);
  if (reportsFirst) {
    for (const pr of new Set(b.pending.values())) if (b.scans.has(pr)) await scan(pr, true);
    await reportFailures(d, call, { facts, marksNow, scan: (pr) => scan(pr, true) });
  }
  const listing = await call(() => d.store.recentReviewComments({ since: floor, pages: FIX_PAGES }, t));
  if (listing.more) d.actOnce(`more than ${FIX_PAGES * 100} review comments in 3 days: the older ones are found by reading the open pull requests one by one`);
  enrol(add(listing.entries), true);

  // 1. commands that wait and are not in the window: each is looked up by its comment id (one call), the ones tried longest ago first.
  // It goes to the back before the call, so a lookup that runs out of time still gives the others their turn.
  let lookedUp = 0;
  for (const id of [...b.pending.keys()]) {
    if (facts.has(id)) continue;
    if (lookedUp >= FIX_PENDING_LOOKUPS_PER_CHECK || !readTime()) break;
    lookedUp++;
    defer(id);
    try {
      const found = await readCall(() => d.store.reviewComment(id, t));
      if (reviewCommentFacts(found)?.id !== id) { // not a usable answer: the comment is gone
        b.pending.delete(id);
        continue;
      }
      enrol(add([found]), false);
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      if (e instanceof ReadOver) break;
      if (isGone(e)) {
        b.pending.delete(id);
        continue;
      }
      d.actOnce(`the /fix command ${id} could not be looked up: ${firstLine(e)}`);
    }
  }

  // 2. the sweep: a few open pull requests in the order of their numbers, then on from the saved place. A cut-off list goes on page by page.
  const open = d.openPrs.map((p) => p.number).sort((x, y) => x - y);
  const maxOpen = open.at(-1) ?? 0;
  const extra = new Map<number, ReviewCandidate>(); // pull requests found in the listing past the open list: they count as open at this check
  let candidates: number[] = []; // the numbers of the listing page being read, ascending
  let listed: { page: number; more: boolean } | undefined;
  let listReads = 0;
  let listFailed = false;
  type Next = { n: number } | { end: true } | { stop: true };
  const nextPr = async (): Promise<Next> => {
    const inList = open.find((x) => x >= b.cursor);
    if (inList !== undefined) return { n: inList };
    if (d.openPrsComplete || d.openPrsPages === 0) return { end: true };
    for (;;) {
      // a page stays the current one until every pull request on it is swept
      const c = candidates.find((x) => x >= b.cursor);
      if (c !== undefined) return { n: c };
      if (listed && !listed.more) return { end: true };
      if (listed) {
        b.listPage = listed.page + 1;
        listed = undefined;
        candidates = [];
      }
      if (listReads >= FIX_LIST_PAGES_PER_CHECK || !readTime()) return { stop: true };
      listReads++;
      const page = b.listPage ?? d.openPrsPages + 1;
      try {
        const r = await readCall(() => d.store.openChangesForReview(1, t, page));
        const found = r.entries.flatMap((e) => reviewCandidate(e, d.repo) ?? []).filter((p) => p.number > maxOpen);
        for (const p of found) extra.set(p.number, p);
        candidates = found.map((p) => p.number).sort((x, y) => x - y);
        listed = { page, more: r.more };
        b.listPage = page;
      } catch (e) {
        if (e instanceof GaveUp) throw e;
        if (e instanceof ReadOver) return { stop: true };
        d.actOnce(`the open pull requests past the first ${d.openPrsPages * 100} could not be listed: ${firstLine(e)}`);
        listFailed = true;
        return { end: true };
      }
    }
  };
  let sweeps = 0;
  sweep: for (;;) {
    const next = await nextPr();
    if ("stop" in next) break;
    if ("end" in next) {
      const start = Date.parse(b.sweepStart ?? new Date(d.now).toISOString());
      const since = new Date(start - FIX_LOOKBACK_MS).toISOString();
      // a pull request read in part that left the list has comments nobody read: the pass proves nothing
      if (b.pagePr !== undefined) b.sweepGap = true;
      // a pass over a cut-off list, or with an unread pull request, does not prove that nothing was missed
      if (!b.sweepGap && d.openPrsComplete && since > (b.since ?? floor)) b.since = since;
      b.cursor = 0;
      b.page = 1;
      b.pagePr = undefined;
      delete b.listPage;
      b.sweepGap = overflowed || listFailed; // a command left out in this check must be found again by the next pass
      delete b.sweepStart;
      break;
    }
    const n = next.n;
    if (sweeps >= FIX_SWEEP_READS_PER_CHECK) break;
    sweeps++;
    b.sweepStart ??= new Date(d.now).toISOString();
    // the saved page belongs to one pull request: when another is read, it starts at its first page. A pull request that was read
    // in part and is gone from the list may have comments nobody read, so the pass proves nothing.
    if (b.pagePr !== undefined && b.pagePr !== n) b.sweepGap = true;
    let page = b.pagePr === n ? b.page : 1;
    b.pagePr = n;
    b.page = page;
    try {
      // one page to a call, the place saved after each: running out of time keeps what was read
      for (let i = 0; i < FIX_PR_PAGES; i++) {
        if (!readTime()) break sweep;
        const at = page;
        const r = await readCall(() => d.store.changeReviewComments(n, 1, t, at));
        enrol(add(r.entries), false);
        if (!r.more) {
          b.cursor = n + 1;
          b.page = 1;
          b.pagePr = undefined;
          break;
        }
        page++;
        b.page = page; // the next check goes on in the same thread
      }
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      if (e instanceof ReadOver) break;
      d.actOnce(`the review comments of pull request #${n} could not be read: ${firstLine(e)}`);
      b.sweepGap = true; // the pull request is read again in the next pass; the others go on
      b.cursor = n + 1;
      b.page = 1;
      b.pagePr = undefined;
    }
  }

  // the thread reads kept for pull requests that nothing waits for any more (a command edited, a failure reported) are dropped, so they
  // do not hold the places of the others (the admission limit of pr-fix-thread.ts)
  const needed = new Set<number>(b.pending.values());
  for (const h of d.history()) {
    const s = parseFixSource(h.source);
    if (h.status === "failed" && s && !d.reported.has(h.runId)) needed.add(s.pr);
  }
  for (const pr of [...b.scans.keys()]) if (!needed.has(pr)) b.scans.delete(pr);

  // 3. decide the waiting commands
  const marks = marksNow();
  const prs = new Map<number, FixPr>([...d.openPrs, ...extra.values()].map((p) => [p.number, p] as const));
  const resolved = new Map<number, FixPr | undefined>();
  let lookups = 0;
  let started = 0;
  const resolvePr = async (n: number): Promise<FixPr | undefined> => {
    if (resolved.has(n)) return resolved.get(n);
    let found: FixPr | undefined = prs.get(n);
    if (!found && !d.openPrsComplete) {
      lookups++;
      const view = await call(() => d.store.changeForFix(n, t));
      if (view.state === "OPEN") found = { number: n, fork: view.fork, headRefName: view.headRefName };
    }
    resolved.set(n, found);
    return found;
  };
  for (const id of [...b.pending.keys()]) {
    const command = facts.get(id);
    if (!command) continue; // not read at this check
    // the comment may have changed since it waited: no /fix any more, or a reply, means nothing to do
    if (!isCommand(command) || isHandled(id, marks, handledByHistory(d.history()))) {
      b.pending.delete(id);
      continue;
    }
    if (started >= d.maxPerTick || lookups >= FIX_LOOKUPS_PER_CHECK) break;
    try {
      // the lock first: a locked pull request costs no lookup
      if (d.isLocked(`${d.repo}#${command.pr}`)) {
        defer(id);
        continue;
      }
      defer(id); // before the first call: a check that runs out of time here still gives the others their turn
      let root = facts.get(command.inReplyTo!);
      if (!root) {
        lookups++;
        root = reviewCommentFacts(await call(() => d.store.reviewComment(command.inReplyTo!, t)));
      }
      // a thread of the Foundry's own line comment: the root is ours and belongs to a review of ours
      if (!root || root.login !== login || root.inReplyTo !== undefined || root.reviewId === undefined || root.pr !== command.pr) {
        ignore(id);
        continue;
      }
      lookups++;
      const reviewId = root.reviewId;
      const review = await call(() => d.store.changeReviewById(command.pr, reviewId, t));
      if (!isFoundryReview(review, login)) {
        ignore(id);
        continue;
      }
      if (!(await call(() => d.writer(command.login, t)))) {
        d.act(`ignored /fix from @${command.login} on pull request #${command.pr} (no write access)`);
        ignore(id);
        continue;
      }
      const pr = await resolvePr(command.pr);
      if (!pr) {
        ignore(id);
        continue;
      }
      const rootId = root.id;
      const refusal = pr.fork ? { text: forkReply(id), why: "refused, the pull request is from a fork" }
        : pr.headRefName.startsWith("factory/") ? { text: foundryBranchReply(id), why: "refused, a branch of the Foundry" } : undefined;
      if (refusal) {
        if (!(await refuse(command, rootId, refusal.text))) {
          defer(id);
          continue;
        }
        d.act(`/fix on pull request #${pr.number}: ${refusal.why}`);
        ignore(id);
        continue;
      }
      const why = d.limitReason();
      if (why) {
        d.actOnce(`no new fixes: ${why}`);
        break;
      }
      if (d.isLocked(`${d.repo}#${pr.number}`)) {
        defer(id);
        continue;
      }
      if (!alive()) return;
      // no await between this look at the history and the queue: a second watcher in this process cannot slip in
      if (handledByHistory(d.history()).has(id)) {
        b.pending.delete(id);
        continue;
      }
      const runId = d.queueFix(pr, root, command);
      if (runId === undefined) {
        defer(id);
        continue;
      }
      ignore(id);
      started++;
      d.act(`/fix on pull request #${pr.number} (comment ${id}) → fix run ${runId}`);
      try {
        await call(() => d.store.replyToReviewComment(pr.number, rootId, queuedReply(id, runId, d.runLink(runId)), t));
      } catch (e) {
        if (e instanceof GaveUp) throw e;
        d.actOnce(`the reply to /fix ${id} was not posted: ${firstLine(e)}`);
      }
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      d.actOnce(`/fix ${id} on pull request #${command.pr} could not be checked: ${firstLine(e)}`);
      defer(id);
    }
  }
  if (!reportsFirst) await reportFailures(d, call, { facts, marksNow, scan: (pr) => scan(pr, true) });

  /** Posts a refusal once for the command: claimed per repository and command, and only when the whole thread shows no marker yet. */
  async function refuse(command: ReviewCommentFacts, rootId: number, text: string): Promise<boolean> {
    const claim = `${d.repo}#${command.id}`;
    if (refusing.has(claim)) return false; // another watcher is posting it: look again at the next check
    refusing.add(claim);
    try {
      lookups++;
      const read = await scan(command.pr, true); // a thread read to its end earlier in this check is used as it is
      // a thread that cannot be read to its end (yet) may hold the marker on a page we did not see
      if (!read?.complete) return false;
      if (!read.commands.has(command.id) && !marksNow().commands.has(command.id)) await call(() => d.store.replyToReviewComment(command.pr, rootId, text, t));
      return true;
    } finally {
      refusing.delete(claim);
    }
  }
}
