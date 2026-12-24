import { nextStep, type NextKind, type NextStep } from "../next-step.js";
import type { Hold, TrackedIssue } from "./watcher.js";

/** The part of Scheduler.queue() that tells whether a bug story is live. */
export interface LiveJobs {
  pending: readonly { priority?: boolean; githubRepo?: string; runRepo?: string }[];
  active: readonly { priority?: boolean; githubRepo?: string }[];
}

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** A bug story (a job of the priority block) of this repository is queued or running now. The repository is compared without case. */
export function bugStoryLive(q: LiveJobs, repo: string | undefined): boolean {
  return q.pending.some((p) => p.priority && same(p.githubRepo ?? p.runRepo, repo)) || q.active.some((a) => a.priority && same(a.githubRepo, repo));
}

/** The kind of a hold for a story held back for bug stories: "a bug story goes first" only while one is live. */
export function bugFirstKind(q: LiveJobs, repo: string): "bug_first" | "held_unknown" {
  return bugStoryLive(q, repo) ? "bug_first" : "held_unknown";
}

/**
 * The hold as it holds now. A `bug_first` hold without a live bug story, and a `held_unknown` hold with one, are
 * rebuilt with the kind that the queue shows. Other holds are returned as they are. Nothing is stored.
 */
export function honestHold(h: Hold, q: LiveJobs): Hold {
  const kind = h.next.kind;
  if (kind !== "bug_first" && kind !== "held_unknown") return h;
  const repo = h.next.repo;
  const want = bugFirstKind(q, repo);
  if (want === kind) return h;
  const issueUrl = repo && h.issue !== undefined ? `https://github.com/${repo}/issues/${h.issue}` : undefined;
  const next = nextStep(want, { repo, issue: h.issue, title: h.next.title, runId: h.next.runId }, { watched: true, issueUrl });
  return { ...h, reason: next.text, url: next.where.url, next };
}

const holdKey = (h: Hold) => `${h.issue ?? ""}|${h.next.kind}|${h.next.runId ?? ""}`;

/** The kinds of wait that count as "queued without starting" for long-wait. */
export const LONG_WAIT_KINDS: ReadonlySet<NextKind> = new Set<NextKind>(["queued", "starting", "bug_first", "budget_first", "capped", "one_at_a_time", "area_lock", "red_base", "held_unknown", "dependency"]);

/** Does long-wait judge this wait? Not a wait for a person, a kind it knows, and not a chain within one repository. */
export function judgedWait(next: Pick<NextStep, "kind" | "who" | "blockers">): boolean {
  if (next.who === "You" || !LONG_WAIT_KINDS.has(next.kind)) return false;
  // a chain within one repository is normal work (dead-chain looks at those that never move)
  if (next.kind === "dependency") return !!next.blockers?.some((b) => b.repo);
  return true;
}

/**
 * Since when each issue waits (`long-wait`): the earliest time of its holds and of its queued job in the last check.
 * A wait that long-wait does not judge (a person, a limit, a release, an epic, a chain within the repository) does not count.
 */
export function waitStarts(holds: readonly Hold[], tracked: readonly TrackedIssue[] = []): Map<number, string> {
  const out = new Map<number, string>();
  const add = (issue: number, at: string | undefined) => {
    const have = out.get(issue);
    if (at && (!have || at < have)) out.set(issue, at);
  };
  for (const t of tracked) if (t.waitingJudged !== false) add(t.issue, t.waiting);
  for (const h of holds) if (h.issue !== undefined && judgedWait(h.next)) add(h.issue, h.waiting ?? h.seen);
  return out;
}

/** Sets `seen` (per issue, kind and run) and `waiting` (per issue, from `starts` of the last check) on the holds of this check. */
export function stampHolds(before: readonly Hold[], holds: Hold[], now: string, starts: ReadonlyMap<number, string> = waitStarts(before)): void {
  const prev = new Map(before.map((h) => [holdKey(h), h]));
  for (const h of holds) {
    const old = prev.get(holdKey(h));
    h.seen = old?.seen ?? now;
    // a wait that long-wait ignored before and judges now starts its clock now, not at the old `seen`
    const judgedNow = !!old && !judgedWait(old.next) && judgedWait(h.next);
    if (h.issue !== undefined) h.waiting = starts.get(h.issue) ?? (judgedNow ? now : h.seen);
  }
}

/** The run is queued or running now. Used for the run that holds a code area another story waits for. */
export function runIsLive(q: { pending: readonly { runId: string }[]; active: readonly { runId: string }[] }, runId: string): boolean {
  return q.pending.some((p) => p.runId === runId) || q.active.some((a) => a.runId === runId);
}
