import { randomUUID } from "node:crypto";
import { nextStep, type NextStep } from "../next-step.js";
import { issueUrl } from "../refinement/publish.js";
import { storeFor, type StoryState } from "../stories/store.js";
import { bodyOf, findMarkedIssue, reasonOf, triggerLabelOf, type FilingDeps } from "./filing.js";
import {
  APPROVE_LIMITS,
  AWAITING_APPROVAL,
  CAP_REACHED,
  DRY_RUN,
  FINISHED,
  MAX_TRIES,
  RUNNING,
  STOPPED,
  TAKEN_BACK,
  dryRunTargets,
  type Campaign,
  type CampaignNote,
  type CampaignRepo,
} from "./model.js";
import { learnedSection, pickNotes, type NoteResult } from "./notes.js";
import { beginAttempt, claimLease, endFiling, keepAttempt, markChecked, markCreating, moveCampaign, readCampaign, recordFiling, recordOutcome, releaseAttempt } from "./store.js";

/**
 * The sweep of an approved campaign (#1763). A timer files the next stories, at most `parallel` open, and no more once the spend of
 * its stories reaches `capUsd`. A filing attempt is saved (`pending`) before any call to GitHub and is settled only by the marker
 * lookup: it keeps its slot and blocks new filings until the story is found (`filed`) or proved absent. Every early return keeps the
 * attempt and gives no verdict. One sweep at a time per campaign, across processes: a lease in the campaign file.
 */

export const CAMPAIGN_SWEEP_MS = 60_000;
/** How long the first pass waits for the run index, so the first look is not made on an empty one. */
const READY_MS = 10_000;

/** Where each repository's story stands, by `repoId`. */
export type SweepProgress = Map<string, { state: string; runId?: string }>;
export type RepoEnd = "unfiled" | "open" | "ended";

/**
 * An attempt whose result is not known: a saved `pending` attempt, or a `failed` filing that no marker lookup has checked (a create
 * whose answer was lost is recorded `failed` by a dry run, yet the story may exist). It keeps its slot and blocks filing and approval.
 */
export const unsettled = (r: CampaignRepo): boolean => r.filing === "pending" || (r.filing === "failed" && r.checked !== true);

/** Is this repository not filed yet, open (filed and running, or an attempt not settled), or ended? */
export function repoEnd(r: CampaignRepo, progress: SweepProgress): RepoEnd {
  if (r.filing === undefined) return "unfiled";
  if (unsettled(r)) return "open";
  if (r.filing !== "filed") return "ended";
  if (r.outcome !== undefined) return "ended";
  const s = progress.get(r.repoId)?.state;
  return s === "done" || s === "failed" ? "ended" : "open";
}

/**
 * A filed story of a `stopped` or `taken_back` campaign whose cleanup (#1766) has not gone through: its repository is not `checked`. A
 * late create saves `filed` without it, and a cleanup that failed leaves it off, so the sweep goes on until it is set. A stopped
 * campaign leaves a story with a saved outcome alone.
 */
export const needsCleanup = (c: Campaign, r: CampaignRepo): boolean =>
  (c.state === STOPPED || c.state === TAKEN_BACK) && r.filing === "filed" && r.checked !== true && (c.state === TAKEN_BACK || r.outcome === undefined);

export interface CampaignDecision {
  /** The state the campaign should be in. */
  state: string;
  /** Stories open now: filed and not ended, and every attempt not settled. */
  open: number;
  /** The repositories to file now, in stored order. */
  file: CampaignRepo[];
}

/** The next state, and what to file: from the record, where the stories stand and the spend (undefined: it cannot be read). Pure. */
export function decideCampaign(c: Campaign, progress: SweepProgress, spentUsd: number | undefined): CampaignDecision {
  const ends = c.repos.map((r) => repoEnd(r, progress));
  const open = ends.filter((e) => e === "open").length;
  const keep: CampaignDecision = { state: c.state, open, file: [] };
  if (c.state === DRY_RUN) {
    const targets = dryRunTargets(c);
    return targets.length > 0 && targets.every((r) => repoEnd(r, progress) === "ended") ? { ...keep, state: AWAITING_APPROVAL } : keep;
  }
  if (c.state !== RUNNING && c.state !== CAP_REACHED) return keep;
  if (c.repos.length > 0 && ends.every((e) => e === "ended")) return { ...keep, state: FINISHED };
  if (spentUsd === undefined || c.capUsd === undefined) return keep;
  if (spentUsd >= c.capUsd) return { ...keep, state: CAP_REACHED };
  const room = (c.parallel ?? APPROVE_LIMITS.parallel.default) - open;
  // An attempt that is not settled may have made a story whose spend is not known: nothing is filed until it is settled.
  if (room <= 0 || c.repos.some(unsettled)) return { ...keep, state: RUNNING };
  return { state: RUNNING, open, file: c.repos.filter((r) => r.filing === undefined).slice(0, room) };
}

/** The key of a filed story in the run files: `repo#issue`, lowercase. */
export const storyKey = (r: CampaignRepo): string | undefined => (r.filing === "filed" && r.issue !== undefined ? `${r.name}#${r.issue}`.toLowerCase() : undefined);

/** The summed cost of the filed stories of a campaign. */
export function campaignSpend(c: Campaign, byStory: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const r of c.repos) {
    const k = storyKey(r);
    if (k !== undefined) total += byStory.get(k) ?? 0;
  }
  return total;
}

/** The Your turn record of a campaign that waits for its owner; undefined for any other state. It holds no amount. */
export function campaignNext(c: Campaign): NextStep | undefined {
  if (c.state !== AWAITING_APPROVAL && c.state !== CAP_REACHED) return undefined;
  return nextStep("campaign", { title: c.title }, { campaign: { id: c.id, ...(c.state === CAP_REACHED ? { cap: true } : {}) } });
}

// ---- One filing attempt -------------------------------------------------------------------------------------------------------

export interface CampaignSweepDeps {
  list: () => Campaign[];
  /** Where each filed story stands, by `repoId` (from the persisted run records). May throw: then nothing changes. */
  progress: (c: Campaign) => SweepProgress;
  /** The cost of every story, by `repo#issue` (lowercase). May throw: then nothing is filed. */
  storySpend: () => Map<string, number>;
  /** Read fresh for each attempt, so a turned-off watcher is seen. */
  filing: () => Omit<FilingDeps, "record">;
  log: (m: string) => void;
  /** The note of the newest run of a finished story (#1765). May throw: then the outcome is saved with no note, and a diagnostic is logged. */
  noteOf?: (runId: string, r: CampaignRepo) => NoteResult;
  /** Resolves when the run index is ready (waited for at most 10 s). */
  ready?: () => Promise<void>;
  now?: () => Date;
  /** True: do nothing (a retired install, an import that waits, or a stopped sweep). */
  off?: () => boolean;
  /** The lease token of this sweep: random per instance when not given. */
  token?: string;
  /** Cleans up a `stopped` or `taken_back` campaign that still has a filing not settled, or a filed story whose cleanup has not gone through (#1766). Called every pass until none is left. */
  cleanup?: (c: Campaign) => Promise<void>;
  /** The live state of a story's issue, with the owner's sign-in (#1848). May throw: no verdict. Without it (and `storyHasRuns`) no closure is checked. */
  issueState?: (c: Campaign, r: CampaignRepo, issue: number) => Promise<StoryState>;
  /** Does the scheduler know a run or a queued job of the story? True also when it cannot tell; a throw counts as true. */
  storyHasRuns?: (name: string, issue: number) => boolean;
}

/** What one attempt gave. Only `filed` and `terminal` (a verdict reached before an attempt, or by proof) and `released` change a record. */
export type AttemptResult = { kind: "filed"; issue: number } | { kind: "terminal" } | { kind: "released" } | { kind: "unresolved"; reason?: string; leaseLost?: true };

export interface Pass {
  d: CampaignSweepDeps;
  token: string;
  now: () => Date;
  off: () => boolean;
}

const NOT_OWNED = "the repository is not the owner's any more";
const NO_STORY = `no story was filed in ${MAX_TRIES} tries`;
const NO_CHECK = "could not check for an earlier story";
const noRecord = (): void => undefined;
const full = (f: Omit<FilingDeps, "record">): FilingDeps => ({ ...f, record: noRecord });

/** The attempt stays `pending`; only its last reason is saved. Never a verdict. */
function unresolved(c: Campaign, r: CampaignRepo, reason: string): AttemptResult {
  try {
    keepAttempt(c.id, r.repoId, reason);
  } catch {
    // the reason is a courtesy: the attempt itself is saved already
  }
  return { kind: "unresolved", reason };
}

const lostLease = (): AttemptResult => ({ kind: "unresolved", leaseLost: true });

type Found = { found: number; url?: string };

/** A story that exists is committed like fileOne does (a local project), and only then recorded as filed. A failing commit throws. */
async function adopt(c: Campaign, r: CampaignRepo, f: FilingDeps, seen: Found, store: ReturnType<NonNullable<FilingDeps["store"]>>, guard: (() => void) | undefined): Promise<AttemptResult> {
  await store.commitCreated?.(seen.found, f.timeoutMs, guard);
  recordFiling(c.id, r.repoId, { filing: "filed", issue: seen.found, ...(seen.url !== undefined ? { url: seen.url } : {}) });
  return { kind: "filed", issue: seen.found };
}

/** The marker lookup proved there is no story: the repository is unfiled again, or `failed` after its last try. */
function settleNone(c: Campaign, r: CampaignRepo, x: Pass): AttemptResult {
  if ((r.tries ?? 0) < MAX_TRIES) return releaseAttempt(c.id, r.repoId, x.token, x.now()) ? { kind: "released" } : lostLease();
  return endFiling(c.id, r.repoId, x.token, x.now(), "pending", { filing: "failed", reason: NO_STORY }) ? { kind: "terminal" } : lostLease();
}

/**
 * Settles a saved attempt with the marker lookup. Every early return (a lookup that fails or is cut, a repository that is not the owner's
 * any more, a commit that fails) keeps the attempt and gives no verdict.
 */
export async function resolveAttempt(c: Campaign, r: CampaignRepo, x: Pass): Promise<AttemptResult> {
  try {
    const f = full(x.d.filing());
    if (!f.stillOwned(c.owner, r)) return unresolved(c, r, NOT_OWNED);
    return await f.asOwner(c.owner, r.name, async (): Promise<AttemptResult> => {
      const store = (f.store ?? storeFor)(r.name);
      const guard = f.guardFor?.(c.owner, r.name);
      const seen = await findMarkedIssue(r.name, c.id, f);
      if (seen.found !== undefined) return adopt(c, r, f, { found: seen.found, ...(seen.url !== undefined ? { url: seen.url } : {}) }, store, guard);
      if (!seen.complete) return unresolved(c, r, NO_CHECK);
      return settleNone(c, r, x);
    });
  } catch (e) {
    return unresolved(c, r, reasonOf(e));
  }
}

const verdict = (done: boolean): AttemptResult => (done ? { kind: "terminal" } : lostLease());

/** Files the story of one unfiled repository: the attempt is saved first, and the lease is checked right before the create call. */
export async function fileNew(c: Campaign, r: CampaignRepo, x: Pass): Promise<AttemptResult> {
  const first = full(x.d.filing());
  // before an attempt exists a refusal is a verdict, as for fileOne
  if (!first.stillOwned(c.owner, r)) return verdict(endFiling(c.id, r.repoId, x.token, x.now(), "unfiled", { filing: "failed", reason: NOT_OWNED }));
  if (triggerLabelOf(r.name, first.watchers, c.owner) === undefined) {
    return verdict(endFiling(c.id, r.repoId, x.token, x.now(), "unfiled", { filing: "not_watched", reason: "no enabled issues watcher follows this repository, so nothing would build the story" }));
  }
  if (!beginAttempt(c.id, r.repoId, x.token, x.now())) return lostLease();
  try {
    // from here on the attempt is saved: every early return keeps it
    const f = full(x.d.filing());
    const label = triggerLabelOf(r.name, f.watchers, c.owner);
    if (!f.stillOwned(c.owner, r)) return unresolved(c, r, NOT_OWNED);
    if (label === undefined) return unresolved(c, r, "the watcher was turned off");
    return await f.asOwner(c.owner, r.name, async (): Promise<AttemptResult> => {
      const store = (f.store ?? storeFor)(r.name);
      const guard = f.guardFor?.(c.owner, r.name);
      const seen = await findMarkedIssue(r.name, c.id, f);
      if (seen.found !== undefined) return adopt(c, r, f, { found: seen.found, ...(seen.url !== undefined ? { url: seen.url } : {}) }, store, guard);
      if (!seen.complete) return unresolved(c, r, NO_CHECK);
      if (x.off()) return unresolved(c, r, "the sweep was stopped");
      // The lookup took time: an approval, a changed spend or another open story may have changed the limits since the decision. The
      // lookup proved there is no story, so the attempt is released (no verdict) and the next pass decides again.
      if (!mayFileNow(c.id, r.repoId, x)) return settleChanged(c, r, x);
      // The lease is checked right here, under the lock. The gap between this check and the create call below is accepted: a sweep that
      // lost its lease in it can still create one story. The marker in the body repairs that: every pass reconciles first.
      if (markCreating(c.id, r.repoId, x.token, x.now()) === undefined) return lostLease();
      // what the campaign's other repositories learned, only from those the owner still owns (#1765)
      const learned = learnedSection(pickNotes(c, r.repoId, (o) => f.stillOwned(c.owner, o)));
      const made = await store.create({ title: c.title, body: bodyOf(c, learned), labels: [label] }, f.timeoutMs, guard);
      // a known story is always recorded, also after a stop or a lost lease
      recordFiling(c.id, r.repoId, { filing: "filed", issue: made.number, url: issueUrl(r.name, made.number, made.html_url) });
      return { kind: "filed", issue: made.number };
    });
  } catch (e) {
    return unresolved(c, r, reasonOf(e));
  }
}

// ---- One pass --------------------------------------------------------------------------------------------------------------------

/** The note of a finished story, once. None without a report; an unreadable run or credential store (or a throwing `noteOf`) logs a reason code only. */
function noteFor(r: CampaignRepo, runId: string | undefined, x: Pass): CampaignNote | undefined {
  if (!x.d.noteOf || runId === undefined) return undefined;
  let res: NoteResult;
  try {
    res = x.d.noteOf(runId, r);
  } catch {
    res = { none: "unreadable" };
  }
  if ("text" in res) return { text: res.text, at: x.now().toISOString() };
  if (res.none === "unreadable") x.d.log("! campaigns: a story's note could not be read");
  return undefined;
}

/** The end of every filed story that the progress knows is saved once on the repository, so a later pass does not need it. */
function saveOutcomes(c: Campaign, progress: SweepProgress, x: Pass): Campaign {
  let any = false;
  for (const r of c.repos) {
    const p = progress.get(r.repoId);
    const s = p?.state;
    if (r.filing === "filed" && r.outcome === undefined && (s === "done" || s === "failed")) {
      const note = noteFor(r, p?.runId, x);
      recordOutcome(c.id, r.repoId, s, note ? { note } : {});
      any = true;
    }
  }
  return (any && readCampaign(c.id)) || c;
}

/** A filed story with no outcome, no run record and no run or queued job whose issue is closed can never end by a run (#1848). */
export const CLOSED_BEFORE_RUN = "the issue was closed before a run started";
/** How long the sweep waits before it asks again whether the issue of the same story is closed. */
export const CLOSED_CHECK_MS = 10 * 60_000;

/**
 * The filed stories that might have been closed before a run: no outcome, nothing in the progress, and `hasRuns` says no. A `hasRuns` that
 * throws counts as "has runs": no verdict.
 */
export function closureCandidates(c: Campaign, progress: SweepProgress, hasRuns: (name: string, issue: number) => boolean): (CampaignRepo & { issue: number })[] {
  const out: (CampaignRepo & { issue: number })[] = [];
  for (const r of c.repos) {
    if (r.filing !== "filed" || r.issue === undefined || r.outcome !== undefined || progress.has(r.repoId)) continue;
    let has = true;
    try {
      has = hasRuns(r.name, r.issue);
    } catch {
      // the scheduler cannot be read: no verdict
    }
    if (!has) out.push({ ...r, issue: r.issue });
  }
  return out;
}

/** Per sweep instance: when each story was asked about last, and whether a failed lookup was told. */
const closedAsked = new WeakMap<CampaignSweepDeps, Map<string, number>>();
const closedTold = new WeakMap<CampaignSweepDeps, boolean>();

/**
 * Ends the filed stories whose issue was closed before any run (#1848) as `failed`. The lookup runs with the owner's sign-in, at most
 * once per story every CLOSED_CHECK_MS. Every failure, an open issue or a run that appeared meanwhile gives no verdict.
 */
export async function settleClosed(c: Campaign, progress: SweepProgress, x: Pass): Promise<Campaign> {
  const { issueState, storyHasRuns } = x.d;
  if (!issueState || !storyHasRuns) return c;
  let asked = closedAsked.get(x.d);
  if (!asked) {
    asked = new Map();
    closedAsked.set(x.d, asked);
  }
  let saved = false;
  for (const r of closureCandidates(c, progress, storyHasRuns)) {
    if (x.off()) break;
    const key = `${c.id}/${r.repoId}`;
    const at = x.now().getTime();
    const last = asked.get(key);
    if (last !== undefined && at - last >= 0 && at - last < CLOSED_CHECK_MS) continue;
    asked.set(key, at);
    let state: string;
    try {
      if (!x.d.filing().stillOwned(c.owner, r)) continue;
      state = await issueState(c, r, r.issue);
    } catch {
      if (!closedTold.get(x.d)) {
        closedTold.set(x.d, true);
        x.d.log("! campaigns: the state of a story's issue could not be read");
      }
      continue;
    }
    if (closedTold.get(x.d)) {
      closedTold.set(x.d, false);
      x.d.log("campaigns: the state of a story's issue can be read again");
    }
    if (state !== "closed" || x.off()) continue;
    // The lookup took time: a run, a job or an outcome may have appeared. Read everything again; a run that started wins.
    const cur = readCampaign(c.id);
    if (!cur || (cur.state !== DRY_RUN && cur.state !== RUNNING && cur.state !== CAP_REACHED)) continue;
    let again: SweepProgress;
    try {
      again = x.d.progress(cur);
    } catch {
      continue;
    }
    if (!closureCandidates(cur, again, storyHasRuns).some((f) => f.repoId === r.repoId && f.issue === r.issue)) continue;
    recordOutcome(c.id, r.repoId, "failed", { reason: CLOSED_BEFORE_RUN });
    saved = true;
  }
  return (saved && readCampaign(c.id)) || c;
}

/** Log state of the spend reads, per sweep instance: one line for a run of failed reads, and one again after a good read. */
const spendTold = new WeakMap<CampaignSweepDeps, boolean>();

function spendOf(c: Campaign, x: Pass): number | undefined {
  try {
    const spent = campaignSpend(c, x.d.storySpend());
    spendTold.set(x.d, false);
    return spent;
  } catch {
    if (!spendTold.get(x.d)) {
      spendTold.set(x.d, true);
      x.d.log("! campaigns: the spend could not be read");
    }
    return undefined;
  }
}

/**
 * The limits as they are now, on fresh reads, for one attempt that is about to create: the campaign is still running, the spend is known
 * and below the cap, no other attempt is pending, and the open stories (not this one) leave a place under `parallel`.
 */
function mayFileNow(id: string, repoId: string, x: Pass): boolean {
  const c = readCampaign(id);
  if (!c || c.state !== RUNNING || c.capUsd === undefined) return false;
  if (c.repos.some((r) => unsettled(r) && r.repoId !== repoId)) return false;
  const spent = spendOf(c, x);
  if (spent === undefined || spent >= c.capUsd) return false;
  const open = c.repos.filter((r) => r.repoId !== repoId && repoEnd(r, x.d.progress(c)) === "open").length;
  return open < (c.parallel ?? APPROVE_LIMITS.parallel.default);
}

/** The lookup proved there is no story, but the limits changed: the attempt is released, with its tries kept. */
function settleChanged(c: Campaign, r: CampaignRepo, x: Pass): AttemptResult {
  return releaseAttempt(c.id, r.repoId, x.token, x.now()) ? { kind: "released" } : lostLease();
}

/** Reconciles every saved attempt. false: the lease was lost, the pass of this campaign ends. */
async function reconcile(c: Campaign, x: Pass): Promise<boolean> {
  for (const r of c.repos) {
    if (!unsettled(r)) continue;
    if (x.off()) return true;
    if (!claimLease(c.id, x.token, x.now())) return false;
    const fresh = readCampaign(c.id)?.repos.find((p) => p.repoId === r.repoId);
    if (!fresh || !unsettled(fresh)) continue;
    const res = fresh.filing === "pending" ? await resolveAttempt(c, fresh, x) : await recheckFailed(c, fresh, x);
    if (res.kind === "unresolved" && res.leaseLost) return false;
  }
  return true;
}

/**
 * Looks for the story of a `failed` filing that no lookup has checked: a dry run records `failed` also when GitHub made the story and the answer
 * was lost. A story found is committed and recorded `filed` (it is open and its cost counts); none found makes the verdict final. A lookup that
 * fails or is cut, or a repository that is not the owner's any more, leaves it unchecked: it stays open and blocks approval and filing.
 * Needs no lease: a `filed` record is always kept, and the check mark only ever follows a failure.
 */
export async function recheckFailed(c: Campaign, r: CampaignRepo, x: Pass): Promise<AttemptResult> {
  try {
    const f = full(x.d.filing());
    if (!f.stillOwned(c.owner, r)) return { kind: "unresolved", reason: NOT_OWNED };
    return await f.asOwner(c.owner, r.name, async (): Promise<AttemptResult> => {
      const store = (f.store ?? storeFor)(r.name);
      const guard = f.guardFor?.(c.owner, r.name);
      const seen = await findMarkedIssue(r.name, c.id, f);
      if (seen.found !== undefined) return adopt(c, r, f, { found: seen.found, ...(seen.url !== undefined ? { url: seen.url } : {}) }, store, guard);
      if (!seen.complete) return { kind: "unresolved", reason: NO_CHECK };
      markChecked(c.id, r.repoId);
      return { kind: "terminal" };
    });
  } catch (e) {
    return { kind: "unresolved", reason: reasonOf(e) };
  }
}

async function sweepOne(c0: Campaign, x: Pass): Promise<{ moved: number; filed: number }> {
  const out = { moved: 0, filed: 0 };
  if (c0.state === DRY_RUN) {
    // a failed dry-run filing may hide a story whose answer was lost: look for it before the dry run can end
    for (const r of c0.repos) {
      if (r.filing === "failed" && r.checked !== true && !x.off()) await recheckFailed(c0, r, x);
    }
    const fresh = readCampaign(c0.id) ?? c0;
    if (fresh.state !== DRY_RUN) return out;
    const progress = x.d.progress(fresh);
    let c = saveOutcomes(fresh, progress, x);
    c = await settleClosed(c, progress, x);
    const d = decideCampaign(c, progress, undefined);
    if (d.state !== c.state && moveCampaign(c.id, c.state, d.state, { now: x.now() })) out.moved++;
    return out;
  }
  if ((c0.state === STOPPED || c0.state === TAKEN_BACK) && x.d.cleanup && c0.repos.some((r) => unsettled(r) || needsCleanup(c0, r))) {
    await x.d.cleanup(c0);
    return out;
  }
  if (c0.state !== RUNNING && c0.state !== CAP_REACHED) return out;
  if (!claimLease(c0.id, x.token, x.now())) return out;
  let c = saveOutcomes(c0, x.d.progress(c0), x);
  if (!(await reconcile(c, x))) return out;
  const afterReconcile = readCampaign(c.id) ?? c;
  c = await settleClosed(afterReconcile, x.d.progress(afterReconcile), x);
  // each round files one story, or ends the pass: at most one round per repository, and one more to see the end
  for (let round = 0; round <= c0.repos.length; round++) {
    const cur = readCampaign(c.id);
    if (!cur || (cur.state !== RUNNING && cur.state !== CAP_REACHED)) return out;
    c = cur;
    // a saved attempt that is not settled blocks everything: its spend is not known, so the cap cannot be checked
    if (c.repos.some(unsettled)) return out;
    if (!claimLease(c.id, x.token, x.now())) return out;
    const progress = x.d.progress(c);
    c = saveOutcomes(c, progress, x);
    const d = decideCampaign(c, progress, spendOf(c, x));
    if (d.state !== c.state) {
      const moved = moveCampaign(c.id, c.state, d.state, { now: x.now() });
      if (!moved) return out;
      out.moved++;
      c = moved;
    }
    const next = d.file[0];
    if (d.state !== RUNNING || next === undefined || x.off()) return out;
    const res = await fileNew(c, next, x);
    if (res.kind === "filed") out.filed++;
    else if (res.kind !== "terminal") return out;
  }
  return out;
}

/** One pass over the campaigns that are in their dry run or approved. A failing campaign does not stop the others; the first error is thrown at the end. */
export async function sweepCampaigns(d: CampaignSweepDeps): Promise<{ moved: number; filed: number }> {
  const off = () => !!d.off?.();
  const x: Pass = { d, token: d.token ?? randomUUID(), now: d.now ?? (() => new Date()), off };
  const total = { moved: 0, filed: 0 };
  if (off()) return total;
  let failure: unknown;
  for (const c of d.list()) {
    if (off()) break;
    try {
      const r = await sweepOne(c, x);
      total.moved += r.moved;
      total.filed += r.filed;
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure !== undefined) throw failure;
  return total;
}

/**
 * A timer that runs one pass now and then every `everyMs`; `kick` runs one at once and resolves when it ends. Never two at a time. An error is
 * logged once in a row; the timer is unref'd. After `stop`, a pass that is out files nothing more.
 */
export function startCampaignSweep(d: CampaignSweepDeps, everyMs = CAMPAIGN_SWEEP_MS): { stop: () => void; kick: () => Promise<void> } {
  let stopped = false;
  let told = false;
  let running: Promise<void> | undefined;
  const off = () => stopped || !!d.off?.();
  const mine: CampaignSweepDeps = { ...d, token: d.token ?? randomUUID(), off };
  const waitReady = async (): Promise<void> => {
    if (!d.ready) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([d.ready(), new Promise<void>((resolve) => { timer = setTimeout(resolve, READY_MS); timer.unref(); })]);
    } catch {
      // an index that cannot be waited for is no reason to skip the pass
    } finally {
      clearTimeout(timer);
    }
  };
  const look = async (): Promise<void> => {
    try {
      await waitReady();
      const { moved, filed } = await sweepCampaigns(mine);
      if (filed > 0) d.log(`campaigns: ${filed} stor${filed === 1 ? "y" : "ies"} filed`);
      if (moved > 0) d.log(`campaigns: ${moved} campaign(s) changed state`);
      told = false;
    } catch (e) {
      if (told) return;
      told = true;
      d.log(`! campaigns sweep: ${e instanceof Error ? e.name : "error"}`);
    }
  };
  const kick = (): Promise<void> => {
    if (off()) return Promise.resolve();
    running ??= look().finally(() => {
      running = undefined;
    });
    return running;
  };
  void kick();
  const timer = setInterval(() => void kick(), everyMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    kick,
  };
}
