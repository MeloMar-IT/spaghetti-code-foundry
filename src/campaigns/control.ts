import { noteSeenClosed } from "../queue/closed-seen.js";
import { storeFor, type StoryStore } from "../stories/store.js";
import { findMarkedIssue, reasonOf, triggerLabelOf, type FilingDeps } from "./filing.js";
import { STOPPED, TAKEN_BACK, type Campaign, type CampaignRepo } from "./model.js";
import { pullRequestOf } from "./progress.js";
import { fingerprint } from "../repos/publish-grants.js";
import { abandonAttempt, CAMPAIGN_LEASE_MS, markCleaned, readCampaign, recordFiling } from "./store.js";
import { needsCleanup, unsettled } from "./sweep.js";

/**
 * The owner's control of a campaign (#1766): stop (take the trigger label off stories that have not started) and take-back (close the
 * stories and the Foundry's open pull requests, cancel the waiting runs). The calls to GitHub run as the owner. Every step is safe to
 * repeat: a closed story or pull request is left alone, and a comment carries a marker, so it is posted once.
 */

export interface RunFacts { runId: string; status: string; githubRepo?: string; issue?: string }
export interface QueuedFacts { runId: string; githubRepo?: string; issue?: string }
export interface StoryRuns {
  /** At least one run record exists for the story. */
  started: boolean;
  /** Runs that wait (or are queued) and may be cancelled. */
  cancel: string[];
  /** Runs that work now: listed, never stopped. */
  running: string[];
  pullRequests: { number: number; url: string }[];
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sameRepo = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

/** The runs of one story from the scheduler's briefs and queue. Pure. */
export function storyRunsOf(
  name: string,
  issue: number,
  src: { briefs: readonly RunFacts[]; pending: readonly QueuedFacts[]; active: (runId: string) => boolean; prLink: (runId: string) => unknown },
): StoryRuns {
  const mine = (x: { githubRepo?: string; issue?: string }): boolean => sameRepo(x.githubRepo, name) && x.issue === String(issue);
  const briefs = src.briefs.filter(mine);
  const ids = new Set(briefs.map((b) => b.runId));
  const waiting = briefs.filter((b) => (b.status === "waiting" || b.status === "stopped") && !src.active(b.runId)).map((b) => b.runId);
  const queued = src.pending.filter((p) => ids.has(p.runId) || mine(p)).map((p) => p.runId);
  const cancel = [...new Set([...waiting, ...queued])].sort(byText);
  const running = [...new Set(briefs.filter((b) => src.active(b.runId) || b.status === "running").map((b) => b.runId))].filter((id) => !cancel.includes(id)).sort(byText);
  const prs = new Map<number, string>();
  for (const id of ids) {
    const url = pullRequestOf(src.prLink(id), name);
    const n = url === undefined ? undefined : /\/pull\/(\d+)$/.exec(url)?.[1];
    if (url !== undefined && n !== undefined) prs.set(Number.parseInt(n, 10), url);
  }
  const pullRequests = [...prs].map(([number, url]) => ({ number, url })).sort((a, b) => a.number - b.number);
  return { started: briefs.length > 0, cancel, running, pullRequests };
}

export type ControlStore = Pick<StoryStore, "get" | "close" | "setLabels" | "changeState" | "closeChange" | "listAll" | "create" | "commitCreated" | "upsertStatusComment">;

export interface ControlDeps {
  filing: Omit<FilingDeps, "record">;
  /** The runs of a story; `unavailable` when the run information is not complete (nothing may be decided then). */
  runs: (name: string, issue: number) => StoryRuns | { unavailable: string };
  /** The runs of a story read again now, just before its cancel (#1887); without it `runs` is used. */
  liveRuns?: (name: string, issue: number) => StoryRuns | { unavailable: string };
  /** Cancels one run, whose status was read just before. */
  cancel: (runId: string) => boolean;
  /** The live status of a run (`queued` for a job in the queue of a run that is not active, whatever its saved status); undefined when there is no such run. */
  runStatus: (runId: string) => { status: string; active: boolean } | undefined;
  store?: (name: string) => ControlStore;
}

/** The run information is not complete: the action changes nothing and the caller answers 503. */
export class RunInfoUnavailable extends Error {
  constructor() {
    super("run information is not available yet; try again in a moment");
    this.name = "RunInfoUnavailable";
  }
}

export const takeBackMarker = (id: string): string => `<!-- claude-factory campaign-take-back=${id} -->`;
export const storyComment = (id: string): string =>
  `This story is closed as not planned: its owner took back the campaign that filed it, so nothing more is built for it.\n\n${takeBackMarker(id)}`;
export const pullRequestComment = (id: string, issue: number): string =>
  `This pull request is closed without a merge: its owner took back the campaign that filed story #${issue}.\n\n${takeBackMarker(id)}`;

const storeOf = (d: ControlDeps, name: string): ControlStore => (d.store ?? storeFor)(name);
const filed = (c: Campaign): (CampaignRepo & { issue: number })[] => c.repos.flatMap((r) => (r.filing === "filed" && r.issue !== undefined ? [{ ...r, issue: r.issue }] : []));

function runsOrThrow(d: ControlDeps, name: string, issue: number): StoryRuns {
  const r = d.runs(name, issue);
  if ("unavailable" in r) throw new RunInfoUnavailable();
  return r;
}

/**
 * Looks for the story of every repository whose filing is not settled and records the ones it finds as `filed`. `unknown` names the
 * repositories whose lookup failed or was cut. Returns the campaign as saved now.
 */
export async function settleUnknown(c: Campaign, d: ControlDeps): Promise<{ campaign: Campaign; unknown: string[]; absent: CampaignRepo[] }> {
  const unknown: string[] = [];
  const absent: CampaignRepo[] = [];
  for (const r of c.repos) {
    if (!unsettled(r) || !d.filing.stillOwned(c.owner, r)) continue;
    try {
      await d.filing.asOwner(c.owner, r.name, async () => {
        const seen = await findMarkedIssue(r.name, c.id, { ...d.filing, record: () => {}, ...(d.store ? { store: d.store } : {}) });
        if (seen.found === undefined) {
          if (!seen.complete) unknown.push(r.name);
          else {
            // a pending attempt, or a failed one (a call that timed out may still be created): the create may be in flight, so it is
            // reported, and the sweep looks again until the lease has run out
            unknown.push(r.name);
            absent.push(r);
          }
          return;
        }
        await storeOf(d, r.name).commitCreated?.(seen.found, d.filing.timeoutMs, d.filing.guardFor?.(c.owner, r.name));
        recordFiling(c.id, r.repoId, { filing: "filed", issue: seen.found, ...(seen.url !== undefined ? { url: seen.url } : {}) });
      });
    } catch {
      unknown.push(r.name);
    }
  }
  return { campaign: readCampaign(c.id) ?? c, unknown, absent };
}

/** The repositories that became `filed` between two saves of the campaign. */
export function newlyFiled(before: Campaign, after: Campaign): CampaignRepo[] {
  const had = new Set(before.repos.filter((r) => r.filing === "filed").map((r) => r.repoId));
  return after.repos.filter((r) => r.filing === "filed" && !had.has(r.repoId));
}

/**
 * The cleanup of an ended campaign (#1766) that the sweep repeats while a filing is not settled: a story a late create made is taken
 * back (closed) or loses its trigger label, and a `pending` attempt that no create can be running for any more (the lease ran out after
 * the campaign ended or the attempt began) is settled as `failed`, checked. Safe to repeat.
 */
export async function reconcileEnded(c: Campaign, d: ControlDeps, now: Date): Promise<{ found: number; abandoned: number; cleaned: number }> {
  const s = await settleUnknown(c, d);
  const fresh = s.campaign;
  // Every filed story whose cleanup has not gone through, whether the lookup just found it or a late create saved it: the obligation is the
  // missing `checked` mark on the repository, so a crash or a failed close leaves it for the next pass.
  const todo = fresh.repos.filter((r) => needsCleanup(fresh, r));
  let cleaned = 0;
  if (todo.length > 0) {
    const sub = { ...fresh, repos: todo };
    cleaned = fresh.state === TAKEN_BACK ? markTakeBackCleaned(fresh, (await takeBackStories(sub, d)).stories) : markStopCleaned(fresh, await removeTriggerLabels(sub, d));
  }
  let abandoned = 0;
  for (const r of s.absent) {
    const since = Math.max(Date.parse(r.attemptAt ?? "") || 0, Date.parse(fresh.stateSince ?? "") || 0);
    if (since > 0 && since + CAMPAIGN_LEASE_MS < now.getTime() && abandonAttempt(c.id, r.repoId)) abandoned++;
  }
  return { found: newlyFiled(c, fresh).length, abandoned, cleaned };
}

const markByStory = (c: Campaign, name: string, issue: number | undefined, state: typeof STOPPED | typeof TAKEN_BACK): boolean => {
  const r = c.repos.find((x) => x.filing === "filed" && x.name === name && x.issue === issue);
  return r !== undefined && issue !== undefined && markCleaned(c.id, r.repoId, { state, issue });
};

/** Saves the mark of every story whose label step went through (anything but `failed`). A failed one is left for the sweep. Returns how many. */
export function markStopCleaned(c: Campaign, results: readonly LabelResult[]): number {
  return results.filter((r) => r.label !== "failed" && markByStory(c, r.name, r.issue, STOPPED)).length;
}

/** The same for take-back: the story and each of its pull requests went through (closed, already closed, gone or skipped; none failed). */
export function markTakeBackCleaned(c: Campaign, stories: readonly StoryOutcome[]): number {
  const through = (s: StoryOutcome): boolean => s.story !== "failed" && s.story !== "unknown" && s.pullRequests.every((p) => p.state !== "failed");
  return stories.filter((s) => through(s) && markByStory(c, s.name, s.issue, TAKEN_BACK)).length;
}

/** Cancels the runs, reading each one's status first and never touching an active run. Repeats while the run still waits. Returns the cancelled ids. */
export function cancelWaiting(ids: readonly string[], d: ControlDeps): string[] {
  const done: string[] = [];
  for (const id of ids) {
    for (let i = 0; i < 3; i++) {
      const st = d.runStatus(id);
      if (!st || st.active || (st.status !== "waiting" && st.status !== "stopped" && st.status !== "queued")) break;
      if (d.cancel(id) && !done.includes(id)) done.push(id);
    }
  }
  return done;
}

/**
 * The runs to cancel for a story, read again from the live scheduler just before the cancel: the earlier list plus the runs that began to
 * wait or joined the queue since. `started` is true when either read has a run record for the story (stop then leaves it alone, #1887).
 * `complete` is false when the fresh read was not possible: the earlier list is used, and the caller must not mark the story as
 * cleaned, so the sweep tries again.
 */
export function cancelCandidates(d: ControlDeps, name: string, issue: number, earlier: StoryRuns): { ids: string[]; complete: boolean; started: boolean } {
  try {
    const fresh = (d.liveRuns ?? d.runs)(name, issue);
    if ("unavailable" in fresh) return { ids: [...earlier.cancel], complete: false, started: earlier.started };
    return { ids: [...new Set([...earlier.cancel, ...fresh.cancel])].sort(byText), complete: true, started: earlier.started || fresh.started };
  } catch {
    return { ids: [...earlier.cancel], complete: false, started: earlier.started };
  }
}

const NOT_REREAD = "the runs could not be read again before they were cancelled; the next pass tries again";

export type LabelResult = { name: string; issue: number; label: "removed" | "started" | "failed" | "skipped"; reason?: string; cancelled: string[] };

/** Stop: for each filed story with no saved outcome that has not started, cancels its waiting runs and takes the trigger label off. */
export async function removeTriggerLabels(c: Campaign, d: ControlDeps): Promise<LabelResult[]> {
  const todo = filed(c).filter((r) => r.outcome === undefined);
  // every run lookup comes first: an incomplete run index stops the action before any write
  const runs = new Map(todo.map((r) => [r.repoId, runsOrThrow(d, r.name, r.issue)]));
  const out: LabelResult[] = [];
  for (const r of todo) {
    const base = { name: r.name, issue: r.issue, cancelled: [] as string[] };
    const label = triggerLabelOf(r.name, d.filing.watchers, c.owner);
    const sr = runs.get(r.repoId)!;
    if (!d.filing.stillOwned(c.owner, r)) out.push({ ...base, label: "skipped", reason: "the repository is not the owner's any more" });
    else if (label === undefined) out.push({ ...base, label: "skipped", reason: "no enabled issues watcher follows this repository" });
    else {
      // read again just before the cancel: a story that started since the first lookup is left alone (#1887)
      const cand = cancelCandidates(d, r.name, r.issue, sr);
      if (cand.started) out.push({ ...base, label: "started" });
      else {
        const cancelled = cancelWaiting(cand.ids, d);
        try {
          await d.filing.asOwner(c.owner, r.name, () => storeOf(d, r.name).setLabels(r.issue, undefined, [label], d.filing.timeoutMs, d.filing.guardFor?.(c.owner, r.name)));
          out.push(cand.complete ? { ...base, cancelled, label: "removed" } : { ...base, cancelled, label: "failed", reason: NOT_REREAD });
        } catch (e) {
          out.push({ ...base, cancelled, label: "failed", reason: reasonOf(e) });
        }
      }
    }
  }
  return out;
}

export interface TakeBackPlan {
  stories: { name: string; issue: number; url?: string; pullRequests: { number: number; url: string }[]; cancel: string[]; running: string[] }[];
  /** Repositories whose filing is not known. */
  unknown: string[];
  /** Repositories that never filed a story. */
  notFiled: string[];
}

/** What a take-back would do, from the records only (no call to GitHub). */
export function takeBackPlan(c: Campaign, d: ControlDeps): TakeBackPlan {
  return {
    stories: filed(c).map((r) => {
      const sr = runsOrThrow(d, r.name, r.issue);
      return { name: r.name, issue: r.issue, ...(r.url !== undefined ? { url: r.url } : {}), pullRequests: sr.pullRequests, cancel: sr.cancel, running: sr.running };
    }),
    unknown: c.repos.filter(unsettled).map((r) => r.name),
    notFiled: c.repos.filter((r) => r.filing !== "filed" && !unsettled(r)).map((r) => r.name),
  };
}

/** Changes when a repository's filing changes: a token made before another story was filed no longer fits. */
export const planFingerprint = (c: Campaign): string => fingerprint(c.repos.map((r) => [r.repoId, r.filing ?? "", r.issue ?? 0]));

export type PrOutcome = { number: number; url: string; state: "closed" | "was_closed" | "merged" | "gone" | "failed"; reason?: string };
export type StoryOutcome = {
  name: string;
  issue?: number;
  story: "closed" | "was_closed" | "gone" | "failed" | "skipped" | "unknown";
  reason?: string;
  pullRequests: PrOutcome[];
  cancelled: string[];
  running: string[];
};

/** Posts the take-back comment once: the marker finds an earlier one (a lost answer, an interrupted close), which is kept. */
async function commentOnce(store: ControlStore, issue: number, body: string, marker: string, on: "issue" | "pr", timeoutMs: number): Promise<void> {
  await store.upsertStatusComment(issue, body, { create: true, on, match: (cm) => cm.body.includes(marker), timeoutMs });
}

async function takeBackPullRequest(store: ControlStore, c: Campaign, issue: number, pr: { number: number; url: string }, timeoutMs: number): Promise<PrOutcome> {
  const base = { number: pr.number, url: pr.url };
  try {
    const st = await store.changeState(pr.number, timeoutMs);
    if (st === "merged") return { ...base, state: "merged" };
    if (st === "gone") return { ...base, state: "gone" };
    if (st === "closed") return { ...base, state: "was_closed" };
    if (st !== "open") return { ...base, state: "failed", reason: "GitHub did not say whether the pull request is open" };
    await commentOnce(store, pr.number, pullRequestComment(c.id, issue), takeBackMarker(c.id), "pr", timeoutMs);
    await store.closeChange(pr.number, timeoutMs);
    return { ...base, state: "closed" };
  } catch (e) {
    return { ...base, state: "failed", reason: reasonOf(e) };
  }
}

/** The story itself: acted on only when GitHub answers with the same issue number and `open`. */
async function takeBackStory(store: ControlStore, c: Campaign, r: CampaignRepo & { issue: number }, timeoutMs: number): Promise<Pick<StoryOutcome, "story" | "reason">> {
  try {
    const s = await store.get(r.issue, timeoutMs);
    if (s === undefined) return { story: "gone" };
    if (!s || s.number !== r.issue) return { story: "failed", reason: "GitHub answered with another issue" };
    if (s.state === "closed") return { story: "was_closed" };
    if (s.state !== "open") return { story: "failed", reason: "GitHub did not say whether the story is open" };
    await commentOnce(store, r.issue, storyComment(c.id), takeBackMarker(c.id), "issue", timeoutMs);
    await store.close(r.issue, "not_planned", timeoutMs);
    noteSeenClosed(r.name, r.issue);
    return { story: "closed" };
  } catch (e) {
    return { story: "failed", reason: reasonOf(e) };
  }
}

/** Take-back: for each filed story, its open pull requests, then the story, then its waiting runs. Merged pull requests are listed, not reverted. */
export async function takeBackStories(c: Campaign, d: ControlDeps): Promise<{ stories: StoryOutcome[]; merged: string[] }> {
  const stories: StoryOutcome[] = [];
  const merged: string[] = [];
  const timeoutMs = d.filing.timeoutMs;
  for (const r of filed(c)) {
    const sr = runsOrThrow(d, r.name, r.issue);
    const base = { name: r.name, issue: r.issue, running: sr.running };
    if (!d.filing.stillOwned(c.owner, r)) {
      stories.push({ ...base, story: "skipped", reason: "the repository is not the owner's any more", pullRequests: [], cancelled: [] });
      continue;
    }
    const pullRequests: PrOutcome[] = [];
    let end: Pick<StoryOutcome, "story" | "reason"> = { story: "failed", reason: "not reached" };
    try {
      await d.filing.asOwner(c.owner, r.name, async () => {
        const store = storeOf(d, r.name);
        for (const pr of sr.pullRequests) pullRequests.push(await takeBackPullRequest(store, c, r.issue, pr, timeoutMs));
        end = await takeBackStory(store, c, r, timeoutMs);
      });
    } catch (e) {
      end = { story: "failed", reason: reasonOf(e) };
    }
    for (const p of pullRequests) if (p.state === "merged") merged.push(p.url);
    // the story is closed before its runs are cancelled, so the watcher sees a cancelled run of a closed issue
    let cancelled: string[] = [];
    if (end.story !== "failed") {
      const cand = cancelCandidates(d, r.name, r.issue, sr);
      cancelled = cancelWaiting(cand.ids, d);
      if (!cand.complete) end = { story: "failed", reason: NOT_REREAD };
    }
    stories.push({ ...base, ...end, pullRequests, cancelled });
  }
  return { stories, merged };
}
