import { randomUUID } from "node:crypto";
import { withAuthLock } from "../auth/store.js";
import { breakDeps } from "../ci-watch.js";
import type { Config } from "../config.js";
import { redactText } from "../credentials/redact.js";
import { findOwnComment } from "../github.js";
import type { GapPolicy } from "../monitor/gap-stories.js";
import type { Verdict } from "../monitor/guard.js";
import { storeFor, type StoryStore } from "../stories/store.js";
import { releasesClosing, type ClosingRelease, type RefsProblem } from "../release/tag-claims.js";
import type { LockFn } from "./investigate.js";
import type { ProductFault } from "./model.js";
import { changeFaultVerify, productFaultsFile, readFaultVerify, readProductFaults, saveFaultCheck, type FaultCheck, type FaultHealth, type FaultSnap } from "./store.js";
import { readFaultStories } from "./story-files.js";
import { faultHash } from "./stories.js";

/**
 * After a fault's fix is released (#1806): the fault is `verifying` for a quiet window (24 hours, `verify_hours` of the repository).
 * No new alert and no failed health check in the window: `gone`, one comment, the story is closed. One of them: `back`, one redacted
 * comment, the story is reopened. The decision is pure (`verifyDecision`); the rest saves what it decided before each GitHub write.
 */

export const DEFAULT_VERIFY_HOURS = 24;
export const CLAIM_MS = 3 * 60_000;
const HOUR_MS = 3_600_000;
const CALL_MS = 30_000;
const LOCK_WAIT_MS = 2000;
/** A pass finishes at most this many outcomes, and starts one only with this many calls left (read, comments, comment, close or reopen). */
export const MAX_OUTCOMES = 3;
export const OUTCOME_CALLS = 4;

export const CHECK_PROBLEM_CALL = "The result of the check of this fault could not be written to its story now. The Foundry tries again at the next check.";
export const CHECK_PROBLEM_NO_WATCHER = "No issues watcher follows this repository, so the story of this fault is not changed. Add one, or close or reopen the story by hand.";
export const CHECK_PROBLEM_GUARD = "Stories wait now, so the story of this fault is not reopened yet. The Foundry tries again at the next check.";

/** What is known of one source of events (the alerts of a fault, or the failed health checks of its repository). */
export interface EventSource {
  /** The time of the newest event (ISO). */
  last: string | undefined;
  count: number;
}

/**
 * Did an event come after `madeAt`? Its time is later than the release (an event at the same moment is not counted) and, when a count
 * from before the release is known (`before`), the count has risen since: an event counted before the release is not a new one.
 * Without a count from before, any later event counts (the safer choice).
 */
export function newAfter(src: EventSource, madeAt: number, before: number | undefined): boolean {
  const last = src.last === undefined ? Number.NaN : Date.parse(src.last);
  if (!(last > madeAt)) return false;
  return before === undefined || src.count > before;
}

/** The newest snapshot taken at or before `madeAt`; undefined when there is none. */
export function pickSnapshot(snaps: readonly FaultSnap[], madeAt: number): FaultSnap | undefined {
  let best: FaultSnap | undefined;
  for (const s of snaps) {
    const at = Date.parse(s.at);
    if (at <= madeAt && (best === undefined || at > Date.parse(best.at))) best = s;
  }
  return best;
}

export interface VerifyInput {
  check: Pick<FaultCheck, "state" | "madeAt" | "until" | "baseline">;
  fault: { count: number; lastSeen: string };
  health: FaultHealth | undefined;
  /** The snapshots of this fault (counts seen on earlier passes). */
  snaps: readonly FaultSnap[];
  /** ms since the epoch. */
  now: number;
}

export type VerifyDecision =
  | { kind: "wait" }
  | { kind: "gone"; baseline: { count: number; healthCount: number } }
  | { kind: "back"; by: "alert" | "health" };

/**
 * Pure. `verifying`: a new alert is `back` by alert, else a new failed health check is `back` by health, else the end of the window is
 * `gone` (with the counts of now as the baseline), else wait. `gone`: a count above the baseline is `back` (the fault recurs without a
 * new release). `back` is final until a newer release starts a new check.
 */
export function verifyDecision(i: VerifyInput): VerifyDecision {
  const { check, fault, health } = i;
  const healthCount = health?.count ?? 0;
  if (check.state === "back") return { kind: "wait" };
  if (check.state === "gone") {
    const b = check.baseline;
    if (!b) return { kind: "wait" };
    if (fault.count > b.count) return { kind: "back", by: "alert" };
    if (healthCount > b.healthCount) return { kind: "back", by: "health" };
    return { kind: "wait" };
  }
  const madeAt = Date.parse(check.madeAt);
  const before = pickSnapshot(i.snaps, madeAt);
  if (newAfter({ last: fault.lastSeen, count: fault.count }, madeAt, before?.count)) return { kind: "back", by: "alert" };
  if (newAfter({ last: health?.at, count: healthCount }, madeAt, before?.healthCount)) return { kind: "back", by: "health" };
  if (i.now >= Date.parse(check.until)) return { kind: "gone", baseline: { count: fault.count, healthCount } };
  return { kind: "wait" };
}

/** The release that starts a check: the newest tag made after the story was made whose pull request closes the story. */
export function releaseFor(issue: number, storyAt: string, releases: readonly ClosingRelease[]): ClosingRelease | undefined {
  const from = Date.parse(storyAt);
  let best: ClosingRelease | undefined;
  for (const r of releases) {
    if (!(r.rec.closes.includes(issue) || r.rec.checks.includes(issue)) || !(Date.parse(r.rec.madeAt) > from)) continue;
    if (best === undefined || Date.parse(r.rec.madeAt) > Date.parse(best.rec.madeAt)) best = r;
  }
  return best;
}

/** What a decided outcome was made from. When any part changes, the outcome is dropped and decided again. */
export function fingerprint(fault: { count: number; lastSeen: string }, health: FaultHealth | undefined, check: Pick<FaultCheck, "sha" | "madeAt" | "state">): string {
  return [fault.count, fault.lastSeen, health?.at ?? "-", health?.count ?? 0, check.sha, check.madeAt, check.state].join("|");
}

/** The hidden line that finds a comment of the check again: one for each release and kind. */
export const checkMarker = (repo: string, id: string, sha: string, kind: "gone" | "back"): string =>
  `<!-- claude-factory product-fault-check=${faultHash(repo, id)} sha=${sha.slice(0, 12)} kind=${kind} -->`;

const clean = (t: string): string => breakDeps(redactText(t));

/** The comment when the fault stayed quiet. Fixed text, the tag, the window and the short fault id only. */
export function goneComment(repo: string, id: string, c: FaultCheck): string {
  const text = `The fault \`${id.slice(0, 12)}\` did not come back after the release \`${c.tag}\`. The Foundry watched it for ${c.hours} ${c.hours === 1 ? "hour" : "hours"}, from ${c.madeAt} to ${c.until}, and saw no new alert and no failed health check. This story is closed.`;
  return `${clean(text)}\n\n${checkMarker(repo, id, c.sha, "gone")}`;
}

/** The comment when the fault came back. No alert text: only fixed text, the tag and the time. */
export function backComment(repo: string, id: string, c: FaultCheck): string {
  const what = c.by === "health" ? "a health check of the product failed" : "the product reported the fault again";
  const text = `The fault \`${id.slice(0, 12)}\` is not gone: after the release \`${c.tag}\` (made at ${c.madeAt}), ${what}. This story is open again.`;
  return `${clean(text)}\n\n${checkMarker(repo, id, c.sha, "back")}`;
}

export interface VerifyDeps {
  config: () => Config;
  /** May the monitor make or change stories now? Asked before a reopen. */
  guard: () => Verdict;
  policy: (repo: string) => GapPolicy;
  /** Runs GitHub calls with the repository's own sign-in. Fails (throws) when there is none: no outcome is written then. */
  signIn: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
  act: (m: string) => void;
  log: (m: string) => void;
  /** The monitor's GitHub call budget of this check: the calls that are left. */
  budget: { left(): number; spend(n: number): void };
  file?: string;
  lock?: LockFn;
  /** The release records of a repository that name issues they close (default: the release tags' own). */
  releases?: (repo: string) => ClosingRelease[];
  store?: (repo: string) => Pick<StoryStore, "get" | "comments" | "comment" | "close" | "reopen">;
  ownComment?: typeof findOwnComment;
  timeoutMs?: number;
  /** The current time, read under the lock when the counts are read. Without it the time of the check is used (tests with a fake clock). */
  clock?: () => Date;
  /** A name for the claim of this process (default: random). */
  claimId?: () => string;
}

const prefixed = (m: string): string => `product fault checks: ${m.slice(0, 200)}`;

/** A promise with a time limit: when it passes, this rejects (the call itself may still finish; its answer is dropped). */
function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the call timed out")), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

/**
 * One pass: notes the release of each fault with a story, decides the checks, and finishes the outcomes that are due. Never throws:
 * a failure is logged and the outcome stays pending for the next pass.
 */
export async function checkFaultFixes(now: Date, d: VerifyDeps): Promise<{ started: number; decided: number; done: number }> {
  const out = { started: 0, decided: 0, done: 0 };
  try {
    await run(now, d, out);
  } catch (e) {
    d.log(prefixed(`failed: ${(e as Error).message}`));
  }
  return out;
}

const lockOf = (d: VerifyDeps): LockFn => d.lock ?? ((fn, wait) => withAuthLock(fn, wait));

/** The hours of the window of each configured repository (lower case). */
function hoursByRepo(config: Config): Map<string, number> {
  const m = new Map<string, number>();
  for (const [repo, v] of Object.entries(config.product_signals.repositories)) m.set(repo.toLowerCase(), v.verify_hours ?? DEFAULT_VERIFY_HOURS);
  return m;
}

/** Starts the checks of new releases, decides the checks, and takes a snapshot of each fault: one load and one write under the lock. */
function plan(now: Date, d: VerifyDeps, hours: ReadonlyMap<string, number>, file: string, out: { started: number; decided: number }): void {
  const all = d.releases ?? releasesClosing;
  // Releases whose full issue list cannot be used (#1994): one line per release and pass, however many faults the repository has.
  const gaps = new Map<string, string>();
  const releases = (repo: string): ClosingRelease[] => {
    const list = all(repo);
    for (const r of list) if (r.incomplete) gaps.set(`${repo}|${r.sha}`, gapText(repo, r.rec.name, r.incomplete));
    return list;
  };
  lockOf(d)(() => {
    changeFaultVerify((data, faults) => {
      const stories = readFaultStories(file).map;
      // The time the counts are read, under the lock: not the start of the monitor's check, which earlier work (investigations,
      // stories) may have made long ago. A snapshot dated before a release that it was read after would hide an alert of the release.
      const t = timeOf(d, now);
      let changed = false;
      for (const f of faults) {
        const window = hours.get(f.repo.toLowerCase());
        const story = stories.get(f.id);
        if (window === undefined || story?.issue === undefined) continue;
        const health = data.health.get(f.repo.toLowerCase());
        let check = data.checks.get(f.id);
        const rel = releaseFor(story.issue, story.at, releases(f.repo));
        // A newer release supersedes the check of an older one at any state, also a pending outcome that never finished (it is then never sent).
        if (rel && (!check || (check.sha !== rel.sha && Date.parse(rel.rec.madeAt) > Date.parse(check.madeAt)))) {
          const cameBack = check?.state === "back" ? check.decidedAt : check?.cameBack;
          check = { ...(cameBack ? { cameBack } : {}), issue: story.issue, tag: rel.rec.name, sha: rel.sha, madeAt: rel.rec.madeAt, until: new Date(Date.parse(rel.rec.madeAt) + window * HOUR_MS).toISOString(), hours: window, state: "verifying" };
          data.checks.set(f.id, check);
          out.started++;
          changed = true;
        }
        const snaps = data.snaps.get(f.id) ?? [];
        if (check) {
          const next = decide(f, health, snaps, check, t);
          if (next) {
            data.checks.set(f.id, next.check);
            if (next.decided) out.decided++;
            changed = true;
          }
        }
        const last = snaps[snaps.length - 1];
        const healthCount = health?.count ?? 0;
        if (!last || last.count !== f.count || last.healthCount !== healthCount) {
          data.snaps.set(f.id, [...snaps, { at: t.toISOString(), count: f.count, healthCount }].slice(-2));
          changed = true;
        }
      }
      return changed;
    }, now, file);
  }, LOCK_WAIT_MS);
  for (const m of gaps.values()) d.log(m);
}

const PROBLEM_TEXT: Record<RefsProblem, string> = { missing: "is missing", unreadable: "cannot be read", damaged: "is damaged", "other-tag": "belongs to another tag" };

/** Not cut like `prefixed`: the repository, the whole tag name and the reason must all survive (a name can be 140 and a tag 100 characters). */
const gapText = (repo: string, tag: string, problem: RefsProblem): string =>
  `product fault checks: ${repo}: the release ${tag} names more than 100 issues, but its full list ${PROBLEM_TEXT[problem]}; only the first 100 per list are checked`;

/** The new check of a fault, or undefined for no change. `decided`: the state changed. */
function decide(f: ProductFault, health: FaultHealth | undefined, snaps: readonly FaultSnap[], check: FaultCheck, now: Date): { check: FaultCheck; decided: boolean } | undefined {
  const v = verifyDecision({ check, fault: f, health, snaps, now: now.getTime() });
  const settle = (state: FaultCheck["state"], extra: Partial<FaultCheck>): { check: FaultCheck; decided: boolean } => {
    const { done: _d, problem: _p, claim: _c, by: _b, ...rest } = check;
    const next: FaultCheck = { ...rest, ...extra, state, decidedAt: now.toISOString(), ...(state === "back" ? { cameBack: now.toISOString() } : {}) };
    next.fp = fingerprint(f, health, next);
    return { check: next, decided: true };
  };
  if (v.kind === "gone") return settle("gone", { baseline: v.baseline });
  if (v.kind === "back") return settle("back", { by: v.by });
  // Nothing new: a pending outcome is made from what is there now (an unrelated alert after a `back` must not cancel it for good).
  if (check.state !== "verifying" && check.done !== true) {
    const fp = fingerprint(f, health, check);
    if (check.fp !== fp) return { check: { ...check, fp }, decided: false };
  }
  return undefined;
}

type Outcome = "done" | "cancelled" | "pending";

async function run(now: Date, d: VerifyDeps, out: { started: number; decided: number; done: number }): Promise<void> {
  const config = d.config();
  const file = d.file ?? productFaultsFile();
  const hours = hoursByRepo(config);
  if (!hours.size) return;
  try {
    plan(now, d, hours, file, out);
  } catch (e) {
    d.log(prefixed(`the checks could not be saved: ${(e as Error).message}`));
    return;
  }
  // The ones never tried, then the least recently tried: a blocked fault waits its turn behind the others.
  const due = [...readFaultVerify(file).data.checks]
    .filter(([, c]) => c.state !== "verifying" && c.done !== true)
    .sort(([, a], [, b]) => ((a.attempt ?? "") < (b.attempt ?? "") ? -1 : (a.attempt ?? "") > (b.attempt ?? "") ? 1 : 0));
  let tried = 0;
  for (const [id, check] of due) {
    if (tried >= MAX_OUTCOMES || d.budget.left() < OUTCOME_CALLS) break;
    const fault = readProductFaults(file).file.faults.find((x) => x.id === id);
    if (!fault || !hours.has(fault.repo.toLowerCase())) continue;
    tried++;
    try {
      const r = await finish(now, d, file, fault.repo, id, check);
      if (r === "done") {
        out.done++;
        d.act(`product fault ${id.slice(0, 12)} of ${fault.repo}: ${check.state === "gone" ? "gone after the release, story closed" : "came back, story reopened"}`);
      }
    } catch (e) {
      d.log(prefixed(`${fault.repo}: ${(e as Error).message}`));
    }
  }
}

/** The current time, read when it is needed: the clock when there is one, else the time of the check. */
const timeOf = (d: VerifyDeps, now: Date): Date => (d.clock ?? (() => now))();

/**
 * Is everything as it was decided and the claim still ours? If so, the claim is renewed (ends CLAIM_MS after now), all in one lock.
 * Asked before each write to GitHub and before the save, so the claim always outlasts the next bounded call. False writes nothing.
 */
function renewClaim(d: VerifyDeps, file: string, repo: string, id: string, decided: FaultCheck, me: string, now: Date): boolean {
  return lockOf(d)(() => {
    const fault = readProductFaults(file).file.faults.find((f) => f.id === id);
    if (!fault) return false;
    const health = readFaultVerify(file).data.health.get(fault.repo.toLowerCase());
    // The release records are read too: a newer release that arrived during a call cancels this outcome.
    const storyAt = readFaultStories(file).map.get(id)?.at;
    if (storyAt === undefined) return false;
    const newest = releaseFor(decided.issue, storyAt, (d.releases ?? releasesClosing)(repo));
    if (newest?.sha !== decided.sha || newest.rec.madeAt !== decided.madeAt) return false;
    const t = timeOf(d, now);
    return saveFaultCheck(
      id,
      (c) => {
        if (!c || c.done === true || c.claim?.id !== me) return undefined;
        if (c.fp !== decided.fp || fingerprint(fault, health, c) !== decided.fp) return undefined;
        return { ...c, claim: { id: me, until: new Date(t.getTime() + CLAIM_MS).toISOString() } };
      },
      t,
      file,
    );
  }, LOCK_WAIT_MS);
}

/** One outcome: claim, write the comment (once), close or reopen, mark done. Each step starts only if its inputs are as decided. */
async function finish(now: Date, d: VerifyDeps, file: string, repo: string, id: string, decided: FaultCheck): Promise<Outcome> {
  const timeoutMs = d.timeoutMs ?? CALL_MS;
  const kind = decided.state === "gone" ? "gone" : "back";
  const policy = d.policy(repo);
  const hold = (text: string): Outcome => {
    problem(d, file, id, decided, now, text);
    return "pending";
  };
  if (!policy.buildLabel) return hold(CHECK_PROBLEM_NO_WATCHER);
  if (kind === "back") {
    if (!d.guard().go || !policy.allowed) return hold(CHECK_PROBLEM_GUARD);
  }
  d.budget.spend(OUTCOME_CALLS);
  const me = (d.claimId ?? randomUUID)();
  if (!claim(d, file, id, decided, me, now)) return "cancelled";

  /** Is everything as it was decided, and is the claim still ours? Asked before each write to GitHub and before the save. */
  const same = (): boolean => renewClaim(d, file, repo, id, decided, me, now);
  const release = (text?: string): void => {
    try {
      lockOf(d)(() => saveFaultCheck(id, (c) => (c && c.claim?.id === me ? withoutClaim(c, text, now) : undefined), now, file), LOCK_WAIT_MS);
    } catch (e) {
      d.log(prefixed(`a claim could not be given back: ${(e as Error).message}`));
    }
  };
  const cancel = (): Outcome => {
    release();
    return "cancelled";
  };
  try {
    // The repository's own sign-in; without an eligible one this throws and nothing is written.
    return await d.signIn(repo, async (): Promise<Outcome> => {
      const store = (d.store ?? storeFor)(repo);
      const issue = await bounded(store.get(decided.issue, timeoutMs), timeoutMs);
      if (!same()) return cancel();
      if (issue) {
        const marker = checkMarker(repo, id, decided.sha, kind);
        const comments = await bounded(store.comments(decided.issue, timeoutMs), timeoutMs);
        const own = await bounded((d.ownComment ?? findOwnComment)(comments, (c) => c.body.includes(marker), timeoutMs), timeoutMs);
        if (!own) {
          if (!same()) return cancel();
          const body = kind === "gone" ? goneComment(repo, id, decided) : backComment(repo, id, decided);
          await bounded(store.comment(decided.issue, body, timeoutMs), timeoutMs);
        }
        if (!same()) return cancel();
        if (kind === "gone" && issue.state === "open") await bounded(store.close(decided.issue, "completed", timeoutMs), timeoutMs);
        else if (kind === "back" && issue.state === "closed") await bounded(store.reopen(decided.issue, timeoutMs), timeoutMs);
      }
      if (!same()) return cancel();
      const saved = lockOf(d)(() => saveFaultCheck(id, (c) => (c && c.claim?.id === me ? { ...withoutClaim(c), done: true } : undefined), now, file), LOCK_WAIT_MS);
      return saved ? "done" : "cancelled";
    });
  } catch (e) {
    release(CHECK_PROBLEM_CALL);
    throw e;
  }
}

function withoutClaim(c: FaultCheck, text?: string, now?: Date): FaultCheck {
  const { claim: _c, problem: _p, attempt: _a, ...rest } = c;
  return { ...rest, ...(text && now ? { problem: text, attempt: now.toISOString() } : {}) };
}

/** Saves why an outcome waits and when it was last tried (the time is saved every pass, so the order of the passes is fair). A failed save is logged. */
function problem(d: VerifyDeps, file: string, id: string, decided: FaultCheck, now: Date, text: string): void {
  try {
    lockOf(d)(() => saveFaultCheck(id, (c) => (c && c.fp === decided.fp && c.done !== true ? withoutClaim(c, text, now) : undefined), now, file), LOCK_WAIT_MS);
  } catch (e) {
    d.log(prefixed(`a reason could not be saved: ${(e as Error).message}`));
  }
}

/** Takes the claim of one outcome. False when another one holds it, the lock is busy, or the check is not as decided. */
function claim(d: VerifyDeps, file: string, id: string, decided: FaultCheck, me: string, now: Date): boolean {
  try {
    return lockOf(d)(
      () =>
        saveFaultCheck(
          id,
          (c) => {
            if (!c || c.done === true || c.fp !== decided.fp || c.state !== decided.state) return undefined;
            // The time is read here, under the lock, not taken from the start of the check.
            const t = timeOf(d, now).getTime();
            if (c.claim && c.claim.id !== me && Date.parse(c.claim.until) > t) return undefined;
            return { ...c, claim: { id: me, until: new Date(t + CLAIM_MS).toISOString() } };
          },
          now,
          file,
        ),
      LOCK_WAIT_MS,
    );
  } catch (e) {
    d.log(prefixed(`a claim could not be taken: ${(e as Error).message}`));
    return false;
  }
}
