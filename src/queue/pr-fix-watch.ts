// The /fix command of the pr-review watcher (#1735): one check looks for replies `/fix` to the Foundry's line comments, and starts one
// pr-fix run for each. Everything the watcher has (the store, the permission lookup, the scheduler) comes in through `FixCheckDeps`,
// so this is tested without a watcher, a server or git. Comment text is untrusted data: it is never run, only parsed.
// The newest comments of the repository are the fast path. Commands that wait (a locked pull request, a budget) are kept in the backlog
// (pr-fix-backlog.ts), and a sweep reads the comments of a few open pull requests at every check, so a command is not lost when the
// window of newest comments moved on (#1872).
import {
  failedReply, fixMarks, foundryBranchReply, forkReply, isFoundryReview, parseFixCommand, parseFixSource, queuedReply, reviewCommentFacts,
  type ReviewCommentFacts,
} from "../review/pr-fix.js";
import type { StoryStore } from "../stories/store.js";
import { FIX_MAX_PENDING, type FixBacklog } from "./pr-fix-backlog.js";
import type { ReviewCandidate, ReviewHistoryEntry } from "./pr-review-watch.js";

export const FIX_LOOKBACK_MS = 3 * 24 * 3600_000;
export const FIX_PAGES = 3;
export const FIX_LOOKUPS_PER_CHECK = 10;
export const FIX_DEADLINE_MS = 60_000;
export const FIX_CALL_TIMEOUT_MS = 15_000;
/** Pages of 100 for one read of a pull request; a complete read goes on up to FIX_PR_CHUNKS times that many. */
export const FIX_PR_PAGES = 3;
export const FIX_PR_CHUNKS = 4;
export const FIX_PENDING_READS_PER_CHECK = 2;
export const FIX_SWEEP_READS_PER_CHECK = 2;
export const FIX_REPORT_READS_PER_CHECK = 2;
const MAX_IGNORED = 1000;

export type FixStore = Required<Pick<StoryStore, "recentReviewComments" | "reviewComment" | "changeReviewById" | "replyToReviewComment" | "stepLogin" | "changeReviewComments" | "changeForFix">>;
export type FixPr = Pick<ReviewCandidate, "number" | "fork" | "headRefName">;

export interface FixCheckDeps {
  repo: string;
  maxPerTick: number;
  now: number;
  openPrs: readonly ReviewCandidate[];
  /** False when the list of open pull requests was cut off by its limit: a pull request missing from it may still be open. */
  openPrsComplete: boolean;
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

class GaveUp extends Error {}
type Call = <T>(f: () => Promise<T>) => Promise<T>;

/** The refusals being posted right now, by repository and command: two watchers of one repository post one refusal. */
const refusing = new Set<string>();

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
const firstLine = (e: unknown): string => String(e instanceof Error ? e.message : e).split("\n")[0]!.slice(0, 200);

/** One check for fix commands. Throws only when the first reads fail; a failure for one command is a line of activity. */
export async function checkFixCommands(d: FixCheckDeps): Promise<void> {
  let expired = false;
  let onDeadline: (e: Error) => void = () => undefined;
  const deadline = new Promise<never>((_, reject) => { onDeadline = reject; });
  deadline.catch(() => undefined); // nobody may be racing it when it fires
  const timer = setTimeout(() => { expired = true; onDeadline(new GaveUp("the check ran out of time")); }, d.deadlineMs ?? FIX_DEADLINE_MS);
  const alive = () => !expired && d.alive();
  // every answer after the deadline (or after the watcher gave the check up) is dropped
  const call: Call = async (f) => {
    if (!alive()) throw new GaveUp("given up");
    const r = await Promise.race([f(), deadline]);
    if (!alive()) throw new GaveUp("given up");
    return r;
  };
  try {
    await run(d, call, alive);
  } catch (e) {
    if (!(e instanceof GaveUp)) throw e;
  } finally {
    clearTimeout(timer);
    try {
      d.saveBacklog(); // also after the deadline: what was found is kept with the place of the sweep
    } catch (e) {
      d.actOnce(`the /fix backlog was not saved: ${firstLine(e)}`);
    }
  }
}

interface Read { entries: unknown[]; facts: ReviewCommentFacts[]; more: boolean }

async function run(d: FixCheckDeps, call: Call, alive: () => boolean): Promise<void> {
  const t = FIX_CALL_TIMEOUT_MS;
  const login = (await call(() => d.store.stepLogin(t))).trim();
  if (!login) return d.actOnce("fix commands are not looked for: the account gh acts as is not known");
  const b = d.backlog;
  const floor = new Date(d.now - FIX_LOOKBACK_MS).toISOString();
  b.since ??= floor;
  const listing = await call(() => d.store.recentReviewComments({ since: floor, pages: FIX_PAGES }, t));
  if (listing.more) d.actOnce(`more than ${FIX_PAGES * 100} review comments in 3 days: the older ones are found by reading the open pull requests one by one`);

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
  enrol(add(listing.entries), true);

  // one pull request read to the end (or to the limit: `more`), by chunks of pages; a failure is a line of activity
  const full = new Map<number, Read>();
  const readFull = async (n: number, fresh = false): Promise<Read | undefined> => {
    const cached = fresh ? undefined : full.get(n);
    if (cached) return cached;
    try {
      const entries: unknown[] = [];
      let more = true;
      for (let chunk = 0; chunk < FIX_PR_CHUNKS && more; chunk++) {
        const from = chunk * FIX_PR_PAGES + 1;
        const r = await call(() => d.store.changeReviewComments(n, FIX_PR_PAGES, t, from));
        entries.push(...r.entries);
        more = r.more;
      }
      const read: Read = { entries, facts: entries.flatMap((e) => reviewCommentFacts(e) ?? []), more };
      if (!fresh) full.set(n, read);
      return read;
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      d.actOnce(`the review comments of pull request #${n} could not be read: ${firstLine(e)}`);
      return undefined;
    }
  };

  // 1. commands that wait and are not in the window: read their pull requests, the ones tried longest ago first
  const wanted: number[] = [];
  for (const [id, n] of b.pending) if (!facts.has(id) && !wanted.includes(n)) wanted.push(n);
  for (const n of wanted.slice(0, FIX_PENDING_READS_PER_CHECK)) {
    const read = await readFull(n);
    const waiting = [...b.pending].filter(([, p]) => p === n).map(([id]) => id);
    if (!read) {
      for (const id of waiting) defer(id); // the others get their turn
      continue;
    }
    // the commands this read finds are enrolled too: their dedup must not hide them from the sweep
    enrol(add(read.entries), false);
    for (const id of waiting) {
      // a complete read without the command: the comment is gone; otherwise it goes to the back, so the next read is another pull request
      if (!read.more && !facts.has(id)) b.pending.delete(id);
      else defer(id);
    }
  }

  // 2. the sweep: a few open pull requests in the order of their numbers, then on from the saved place
  const open = d.openPrs.map((p) => p.number).sort((x, y) => x - y);
  let sweeps = 0;
  for (;;) {
    const n = open.find((x) => x >= b.cursor);
    if (n === undefined) {
      const start = Date.parse(b.sweepStart ?? new Date(d.now).toISOString());
      const next = new Date(start - FIX_LOOKBACK_MS).toISOString();
      // a pass over a cut-off list, or with an unread pull request, does not prove that nothing was missed
      if (!b.sweepGap && d.openPrsComplete && next > (b.since ?? floor)) b.since = next;
      b.cursor = 0;
      b.page = 1;
      b.pagePr = undefined;
      b.sweepGap = overflowed; // a command left out in this check must be found again by the next pass
      delete b.sweepStart;
      break;
    }
    if (sweeps >= FIX_SWEEP_READS_PER_CHECK) break;
    sweeps++;
    b.sweepStart ??= new Date(d.now).toISOString();
    // the saved page belongs to one pull request: when another is read, it starts at its first page
    const from = b.pagePr === n ? b.page : 1;
    try {
      const r = await call(() => d.store.changeReviewComments(n, FIX_PR_PAGES, t, from));
      enrol(add(r.entries), false);
      if (r.more) {
        b.pagePr = n;
        b.page = from + FIX_PR_PAGES; // the next check goes on in the same thread
      } else {
        b.cursor = n + 1;
        b.page = 1;
        b.pagePr = undefined;
      }
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      d.actOnce(`the review comments of pull request #${n} could not be read: ${firstLine(e)}`);
      b.sweepGap = true; // the pull request is read again in the next pass; the others go on
      b.cursor = n + 1;
      b.page = 1;
      b.pagePr = undefined;
    }
  }

  // 3. decide the waiting commands
  const marks = marksNow();
  const prs = new Map(d.openPrs.map((p) => [p.number, p] as const));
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
  await reportFailures(d, call, { facts, add, marksNow, readFull });

  /** Posts a refusal once for the command: claimed per repository and command, and only when the whole thread shows no marker yet. */
  async function refuse(command: ReviewCommentFacts, rootId: number, text: string): Promise<boolean> {
    const claim = `${d.repo}#${command.id}`;
    if (refusing.has(claim)) return false; // another watcher is posting it: look again at the next check
    refusing.add(claim);
    try {
      lookups++;
      const read = await readFull(command.pr, true);
      // a thread that cannot be read to its end may hold the marker on a page we did not see
      if (!read || read.more) return false;
      if (!fixMarks(read.facts, login).commands.has(command.id)) await call(() => d.store.replyToReviewComment(command.pr, rootId, text, t));
      return true;
    } finally {
      refusing.delete(claim);
    }
  }
}

interface Late {
  facts: Map<number, ReviewCommentFacts>;
  add: (entries: readonly unknown[]) => ReviewCommentFacts[];
  marksNow: () => ReturnType<typeof fixMarks>;
  readFull: (n: number) => Promise<Read | undefined>;
}

/** One failure reply for each failed fix run that has no `done` or `failed` marker in its thread, also when its command left the window. */
async function reportFailures(d: FixCheckDeps, call: Call, c: Late): Promise<void> {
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
    const read = await c.readFull(s.pr);
    if (!read) {
      tries.set(h.runId, (tries.get(h.runId) ?? 0) + 1);
      continue;
    }
    c.add(read.entries);
    if (c.marksNow().runs.has(h.runId)) {
      d.reported.add(h.runId); // the thread has its outcome already
      continue;
    }
    if (read.more) { // a marker may be on a page that was not read
      tries.set(h.runId, (tries.get(h.runId) ?? 0) + 1);
      d.actOnce(`the failure of fix run ${h.runId} is not reported yet: the thread of pull request #${s.pr} is too long to read to its end`);
      continue;
    }
    const command = c.facts.get(s.command);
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
