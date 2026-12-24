// The /fix command of the pr-review watcher (#1735): one check looks for replies `/fix` to the Foundry's line comments, and starts one
// pr-fix run for each. Everything the watcher has (the store, the permission lookup, the scheduler) comes in through `FixCheckDeps`,
// so this is tested without a watcher, a server or git. Comment text is untrusted data: it is never run, only parsed.
import {
  failedReply, fixMarks, foundryBranchReply, forkReply, isFoundryReview, parseFixCommand, parseFixSource, queuedReply, reviewCommentFacts,
  type ReviewCommentFacts,
} from "../review/pr-fix.js";
import type { StoryStore } from "../stories/store.js";
import type { ReviewCandidate, ReviewHistoryEntry } from "./pr-review-watch.js";

export const FIX_LOOKBACK_MS = 3 * 24 * 3600_000;
export const FIX_PAGES = 3;
export const FIX_LOOKUPS_PER_CHECK = 10;
export const FIX_DEADLINE_MS = 60_000;
export const FIX_CALL_TIMEOUT_MS = 15_000;
const MAX_IGNORED = 1000;

export type FixStore = Required<Pick<StoryStore, "recentReviewComments" | "reviewComment" | "changeReviewById" | "replyToReviewComment" | "stepLogin">>;

export interface FixCheckDeps {
  repo: string;
  maxPerTick: number;
  now: number;
  openPrs: readonly ReviewCandidate[];
  /** The runs of the watchers of this repository, read again at every call (a second watcher may have queued the command meanwhile). */
  history: () => readonly ReviewHistoryEntry[];
  store: FixStore;
  /** Does this login have write access? Rejects when the lookup fails. */
  writer: (login: string, timeoutMs?: number) => Promise<boolean>;
  /** The sentence for the budget that stops new runs, or undefined. */
  limitReason: () => string | undefined;
  isLocked: (key: string) => boolean;
  /** Queues the run; the run's id, or undefined when the flow is refused. */
  queueFix: (pr: ReviewCandidate, root: ReviewCommentFacts, command: ReviewCommentFacts) => string | undefined;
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

const handledByHistory = (history: readonly ReviewHistoryEntry[]): Set<number> => {
  const out = new Set<number>();
  for (const h of history) {
    const s = parseFixSource(h.source);
    if (s) out.add(s.command);
  }
  return out;
};

const byId = (a: ReviewCommentFacts, b: ReviewCommentFacts): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** One check for fix commands. Throws only when the first reads fail; a failure for one command is a line of activity. */
export async function checkFixCommands(d: FixCheckDeps): Promise<void> {
  let expired = false;
  let onDeadline: (e: Error) => void = () => undefined;
  const deadline = new Promise<never>((_, reject) => { onDeadline = reject; });
  deadline.catch(() => undefined); // nobody may be racing it when it fires
  const timer = setTimeout(() => { expired = true; onDeadline(new GaveUp("the check ran out of time")); }, d.deadlineMs ?? FIX_DEADLINE_MS);
  const alive = () => !expired && d.alive();
  // every answer after the deadline (or after the watcher gave the check up) is dropped
  const call = async <T>(f: () => Promise<T>): Promise<T> => {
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
  }
}

async function run(d: FixCheckDeps, call: <T>(f: () => Promise<T>) => Promise<T>, alive: () => boolean): Promise<void> {
  const t = FIX_CALL_TIMEOUT_MS;
  const login = (await call(() => d.store.stepLogin(t))).trim();
  if (!login) return d.actOnce("fix commands are not looked for: the account gh acts as is not known");
  const since = new Date(d.now - FIX_LOOKBACK_MS).toISOString();
  const listing = await call(() => d.store.recentReviewComments({ since, pages: FIX_PAGES }, t));
  if (listing.more) d.actOnce(`more than ${FIX_PAGES * 100} review comments in 3 days: only the newest are looked at for /fix`);
  const facts = listing.entries.flatMap((raw) => reviewCommentFacts(raw) ?? []);
  const marks = fixMarks(facts, login);
  const ids = new Map(facts.map((f) => [f.id, f] as const));

  const handled = (id: number) => d.ignored.has(id) || marks.commands.has(id) || handledByHistory(d.history()).has(id);
  // No filter on the login: the account gh acts as may be a person's own account, and its writes count like anyone's. The Foundry's own
  // replies never start with /fix (parseFixCommand refuses them), so they are not commands.
  const candidates = facts
    .filter((f) => f.inReplyTo !== undefined && !f.bot && parseFixCommand(f.body) !== undefined && !handled(f.id))
    .sort(byId);
  const ignore = (id: number) => {
    d.ignored.add(id);
    if (d.ignored.size > MAX_IGNORED) d.ignored.delete(d.ignored.values().next().value!);
  };
  const prs = new Map(d.openPrs.map((p) => [p.number, p] as const));

  let lookups = 0;
  let started = 0;
  for (const command of candidates) {
    if (started >= d.maxPerTick || lookups >= FIX_LOOKUPS_PER_CHECK) break;
    try {
      let root = ids.get(command.inReplyTo!);
      if (!root) {
        lookups++;
        root = reviewCommentFacts(await call(() => d.store.reviewComment(command.inReplyTo!, t)));
      }
      // a thread of the Foundry's own line comment: the root is ours and belongs to a review of ours
      if (!root || root.login !== login || root.inReplyTo !== undefined || root.reviewId === undefined || root.pr !== command.pr) {
        ignore(command.id);
        continue;
      }
      lookups++;
      const reviewId = root.reviewId;
      const review = await call(() => d.store.changeReviewById(command.pr, reviewId, t));
      if (!isFoundryReview(review, login)) {
        ignore(command.id);
        continue;
      }
      if (!(await call(() => d.writer(command.login, t)))) {
        d.act(`ignored /fix from @${command.login} on pull request #${command.pr} (no write access)`);
        ignore(command.id);
        continue;
      }
      const pr = prs.get(command.pr);
      if (!pr) {
        ignore(command.id);
        continue;
      }
      const rootId = root.id;
      const refuse = async (text: string, why: string) => {
        await call(() => d.store.replyToReviewComment(command.pr, rootId, text, t));
        d.act(`/fix on pull request #${pr.number}: ${why}`);
        ignore(command.id);
      };
      if (pr.fork) {
        await refuse(forkReply(command.id), "refused, the pull request is from a fork");
        continue;
      }
      if (pr.headRefName.startsWith("factory/")) {
        await refuse(foundryBranchReply(command.id), "refused, a branch of the Foundry");
        continue;
      }
      const why = d.limitReason();
      if (why) {
        d.actOnce(`no new fixes: ${why}`);
        break;
      }
      if (d.isLocked(`${d.repo}#${pr.number}`)) continue; // at the next check
      if (!alive()) return;
      // no await between this look at the history and the queue: a second watcher in this process cannot slip in
      if (handledByHistory(d.history()).has(command.id)) continue;
      const runId = d.queueFix(pr, root, command);
      if (runId === undefined) continue;
      ignore(command.id);
      started++;
      d.act(`/fix on pull request #${pr.number} (comment ${command.id}) → fix run ${runId}`);
      try {
        await call(() => d.store.replyToReviewComment(pr.number, rootId, queuedReply(command.id, runId, d.runLink(runId)), t));
      } catch (e) {
        if (e instanceof GaveUp) throw e;
        d.actOnce(`the reply to /fix ${command.id} was not posted: ${firstLine(e)}`);
      }
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      d.actOnce(`/fix ${command.id} on pull request #${command.pr} could not be checked: ${firstLine(e)}`);
    }
  }
  await reportFailures(d, call, facts, marks.runs);
}

const firstLine = (e: unknown): string => String(e instanceof Error ? e.message : e).split("\n")[0]!.slice(0, 200);

/** One failure reply for each failed fix run that has no `done` or `failed` marker in its thread. */
async function reportFailures(d: FixCheckDeps, call: <T>(f: () => Promise<T>) => Promise<T>, facts: readonly ReviewCommentFacts[], answered: ReadonlySet<string>): Promise<void> {
  const byComment = new Map(facts.map((f) => [f.id, f] as const));
  const seen = new Set<string>();
  for (const h of d.history()) {
    const s = parseFixSource(h.source);
    if (!s || h.status !== "failed" || seen.has(h.runId) || answered.has(h.runId) || d.reported.has(h.runId)) continue;
    seen.add(h.runId);
    const command = byComment.get(s.command);
    if (!command?.inReplyTo) continue; // outside the window we read: it gets no late reply
    try {
      await call(() => d.store.replyToReviewComment(s.pr, command.inReplyTo!, failedReply(s.command, h.runId, d.runLink(h.runId)), FIX_CALL_TIMEOUT_MS));
      d.reported.add(h.runId);
      d.act(`fix run ${h.runId} failed: told the thread of comment ${s.command}`);
    } catch (e) {
      if (e instanceof GaveUp) throw e;
      d.actOnce(`the failure of fix run ${h.runId} was not reported: ${firstLine(e)}`);
    }
  }
}
