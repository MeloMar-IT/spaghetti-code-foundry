// The stubs of the /fix check: a repository with review comments, a permission lookup, a queue. Used by pr-fix.test.ts and pr-fix-backlog.test.ts.
import type { FixCheckDeps } from "../../src/queue/pr-fix-watch.js";
import { emptyBacklog, type FixBacklog } from "../../src/queue/pr-fix-backlog.js";
import type { ReviewCandidate, ReviewHistoryEntry } from "../../src/queue/pr-review-watch.js";
import { fixSource } from "../../src/review/pr-fix.js";
import { reviewMarker } from "../../src/review/pull-request.js";

export const HEAD = "a".repeat(40);
export const ME = "foundry-owner";
export const REVIEW_BODY = `Foundry review\n\n${reviewMarker("r-0", HEAD)}`;
export const NOW = Date.parse("2026-12-23T10:00:00Z");

export const raw = (o: Record<string, unknown> = {}) => ({
  id: 10, body: "text", pull_request_url: "https://api.github.com/repos/acme/app/pulls/7", user: { login: "bob", type: "User" },
  created_at: "2026-12-22T10:00:00Z", pull_request_review_id: 5, path: "src/a.ts", line: 3, diff_hunk: "@@ -1 +1 @@", ...o,
});

export const pr = (o: Partial<ReviewCandidate> = {}): ReviewCandidate => ({
  number: 7, headRefName: "feature/x", headRefOid: HEAD, isDraft: false, fork: false, labels: [], author: "alice", bot: false, releasePr: false, ...o,
});
export const root = raw({ id: 100, user: { login: ME, type: "User" }, body: "finding" });
export const cmd = (o: Record<string, unknown> = {}) => raw({ id: 200, in_reply_to_id: 100, body: "/fix", user: { login: "bob", type: "User" }, ...o });

export interface Rig {
  d: FixCheckDeps; queued: string[]; replies: string[]; acts: string[]; writerCalls: string[]; history: ReviewHistoryEntry[]; locked: Set<string>;
  saves: number; calls: Record<string, number>; backlog: FixBacklog;
  /** The listing pages asked for, in order. */
  listed: number[];
}
export interface RigOptions {
  writer?: (l: string) => Promise<boolean>; prs?: ReviewCandidate[]; review?: { body: string; login: string }; limit?: string; alive?: () => boolean;
  deadlineMs?: number; login?: string; maxPerTick?: number; extra?: Partial<FixCheckDeps>;
  /** What the window listing holds (default: all comments and the replies); `more` as the listing says. */
  window?: { entries?: unknown[]; more?: boolean };
  /** The comments of a pull request as its own list holds them (default: all comments of that pull request and the replies). */
  prComments?: (pr: number) => unknown[];
  /** Comments to a page of the pull request list (default: all on one page). */
  pageSize?: number;
  view?: (pr: number) => Promise<{ number: number; state: string; headRefName: string; headRefOid: string; baseRefName: string; fork: boolean; title: string }>;
  openPrsComplete?: boolean; backlog?: FixBacklog; now?: number;
  /** A page of the open-pull-request listing past the pages the watcher reads (default: an empty last page). */
  listing?: (page: number) => { entries: unknown[]; more: boolean } | Promise<{ entries: unknown[]; more: boolean }>;
  /** Replaces the lookup of a comment by its id. */
  lookup?: (id: number) => Promise<unknown>;
}

export function rig(comments: unknown[], o: RigOptions = {}): Rig {
  const r: Rig = { queued: [], replies: [], acts: [], writerCalls: [], history: [], locked: new Set(), saves: 0, calls: {}, listed: [], backlog: o.backlog ?? emptyBacklog(), d: undefined as unknown as FixCheckDeps };
  const count = (k: string) => { r.calls[k] = (r.calls[k] ?? 0) + 1; };
  const replyEntries = () => r.replies.map((body, i) => raw({ id: 5000 + i, in_reply_to_id: 100, body, user: { login: ME, type: "User" } }));
  r.d = {
    repo: "acme/app", maxPerTick: o.maxPerTick ?? 5, now: o.now ?? NOW, openPrs: o.prs ?? [pr()], openPrsComplete: o.openPrsComplete ?? true, openPrsPages: 10,
    backlog: r.backlog, saveBacklog: () => { r.saves++; },
    history: () => r.history,
    store: {
      stepLogin: async () => o.login ?? ME,
      recentReviewComments: async () => ({ entries: o.window?.entries ?? [...comments, ...replyEntries()], more: o.window?.more ?? false }),
      changeReviewComments: async (n: number, pages: number, _t?: number, from = 1) => {
        count("changeReviewComments");
        const all = o.prComments ? o.prComments(n) : [...comments, ...replyEntries()].filter((c) => String((c as { pull_request_url: string }).pull_request_url).endsWith(`/pulls/${n}`));
        if (!o.pageSize) return { entries: all, more: false };
        const start = (from - 1) * o.pageSize;
        const end = start + pages * o.pageSize;
        return { entries: all.slice(start, end), more: all.length > end };
      },
      changeForFix: async (n: number) => {
        count("changeForFix");
        if (!o.view) throw new Error("not found");
        return o.view(n);
      },
      openChangesForReview: async (_pages: number, _t?: number, from = 1) => {
        count("openChangesForReview");
        r.listed.push(from);
        return o.listing ? o.listing(from) : { entries: [], more: false };
      },
      reviewComment: async (id: number) => {
        count("reviewComment");
        if (o.lookup) return o.lookup(id);
        return comments.find((c) => (c as { id: number }).id === id);
      },
      changeReviewById: async () => {
        count("changeReviewById");
        return o.review ?? { body: REVIEW_BODY, login: ME };
      },
      replyToReviewComment: async (_pr: number, _id: number, body: string) => {
        r.replies.push(body);
        return { id: 1, url: "" };
      },
    },
    writer: async (l) => {
      r.writerCalls.push(l);
      return (o.writer ?? (async () => true))(l);
    },
    limitReason: () => o.limit,
    isLocked: (k) => r.locked.has(k),
    queueFix: (p, _root, c) => {
      const id = `run-${c.id}`;
      r.queued.push(id);
      r.history.push({ runId: id, source: fixSource("w1", p.number, c.id), startedAt: "", status: "queued" });
      return id;
    },
    act: (m) => r.acts.push(m), actOnce: (m) => { if (!r.acts.includes(m)) r.acts.push(m); },
    ignored: new Set(), reported: new Set(), runLink: () => undefined, alive: o.alive ?? (() => true),
    ...(o.deadlineMs ? { deadlineMs: o.deadlineMs } : {}), ...o.extra,
  };
  return r;
}
