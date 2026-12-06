import { nextStep } from "../next-step.js";
import type { Hold } from "./watcher.js";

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

/** The run is queued or running now. Used for the run that holds a code area another story waits for. */
export function runIsLive(q: { pending: readonly { runId: string }[]; active: readonly { runId: string }[] }, runId: string): boolean {
  return q.pending.some((p) => p.runId === runId) || q.active.some((a) => a.runId === runId);
}
