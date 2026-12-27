import { describe, expect, it } from "vitest";
import { RepoWatcherSchema, WatcherSchema } from "../src/config.js";
import { localWatcherProblem } from "../src/repos/watchers.js";
import { DEFAULT_FLOWS, loadWatcherFlow } from "../src/queue/watcher.js";
import {
  failedRunsForHead, postAttempts, resumeAtPost, headNeedsRun, reviewCandidate, reviewLimitReason, reviewSource, reviewsToday, shouldReview,
  type ReviewCandidate, type ReviewHistoryEntry,
} from "../src/queue/pr-review-watch.js";
import { SHARE_SOURCES } from "../src/metrics-share/report.js";
import { WATCHER_SOURCES } from "../src/telemetry/envelope.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
/** A pull request of the REST list (GET repos/acme/app/pulls). */
const entry = (o: { number?: number; ref?: string; sha?: string; draft?: boolean; fork?: boolean; labels?: string[]; login?: string; type?: string; body?: string } = {}) => ({
  number: o.number ?? 7, draft: o.draft ?? false, body: o.body ?? "", labels: (o.labels ?? []).map((name) => ({ name })),
  user: { login: o.login ?? "alice", type: o.type ?? "User" },
  head: { ref: o.ref ?? "feature/x", sha: o.sha ?? HEAD, repo: { full_name: o.fork ? "alice/app" : "acme/app" } },
});
const cand = (o: Partial<ReviewCandidate> = {}): ReviewCandidate => ({ ...reviewCandidate(entry(), "acme/app")!, ...o });
const NO_FILTER = { excludeLabels: [] as string[], headNeedsRun: true };

describe("reviewCandidate", () => {
  it("parses a full entry: labels by name, the head and the author", () => {
    expect(reviewCandidate(entry({ labels: ["a", "b"] }), "acme/app")).toEqual({
      number: 7, headRefName: "feature/x", headRefOid: HEAD, isDraft: false, fork: false, labels: ["a", "b"], author: "alice", bot: false, releasePr: false,
    });
  });

  it("a head in another repository, or with no repository (deleted), is a fork; the name is compared without case", () => {
    expect(reviewCandidate(entry({ fork: true }), "acme/app")!.fork).toBe(true);
    expect(reviewCandidate({ ...entry(), head: { ref: "x", sha: HEAD, repo: null } }, "acme/app")!.fork).toBe(true);
    expect(reviewCandidate(entry(), "ACME/app")!.fork).toBe(false);
  });

  it("skips labels that are not named, and an entry without a usable number, branch or 40-hex head", () => {
    const e = { ...entry(), labels: [{ name: "a" }, 3, null, {}] };
    expect(reviewCandidate(e, "acme/app")!.labels).toEqual(["a"]);
    const bad = [
      null, "x", 3,
      { ...entry(), number: 0 }, { ...entry(), number: 1.5 },
      { ...entry(), head: { ref: "x", sha: "abc" } }, { ...entry(), head: { ref: "x", sha: "A".repeat(40) } },
      { ...entry(), head: { ref: 4, sha: HEAD } },
    ];
    for (const b of bad) expect(reviewCandidate(b, "acme/app")).toBeUndefined();
  });

  it("knows a bot and a release pull request", () => {
    expect(reviewCandidate(entry({ type: "Bot" }), "acme/app")!.bot).toBe(true);
    expect(reviewCandidate(entry({ login: "dependabot[bot]" }), "acme/app")!.bot).toBe(true);
    expect(reviewCandidate(entry({ body: "<!-- claude-factory run=r1 release -->" }), "acme/app")!.releasePr).toBe(true);
  });
});

describe("shouldReview", () => {
  it("says yes for a plain pull request and for one from a fork", () => {
    expect(shouldReview(cand(), NO_FILTER)).toEqual({ review: true });
    expect(shouldReview(cand({ fork: true }), NO_FILTER)).toEqual({ review: true });
  });

  it("says no, with its reason, for each skipped kind", () => {
    const why = (pr: Partial<ReviewCandidate>, f = NO_FILTER) => {
      const v = shouldReview(cand(pr), f);
      return v.review ? "yes" : v.why;
    };
    expect(why({ headRefName: "factory/9" })).toMatch(/Foundry/);
    expect(why({ releasePr: true })).toMatch(/release/);
    expect(why({ isDraft: true })).toBe("a draft");
    expect(why({ bot: true })).toBe("opened by a bot");
    expect(why({ labels: ["no-review"] }, { excludeLabels: ["No-Review"], headNeedsRun: true })).toBe("has the label no-review");
    expect(why({}, { excludeLabels: [], headNeedsRun: false })).toMatch(/review run already/);
    expect(why({ labels: ["other"] }, { excludeLabels: ["No-Review"], headNeedsRun: true })).toBe("yes");
  });
});

describe("headNeedsRun and reviewsToday", () => {
  const now = new Date("2026-03-10T12:00:00");
  const run = (o: Partial<ReviewHistoryEntry> = {}): ReviewHistoryEntry => ({
    runId: "r1", source: reviewSource("rv", 7, HEAD), startedAt: "2026-03-10T09:00:00", status: "succeeded", ...o,
  });

  it("a queued, running or finished run for the head means no new run", () => {
    expect(headNeedsRun([], "rv", 7, HEAD)).toBe(true);
    for (const status of ["queued", "running", "waiting", "succeeded"]) expect(headNeedsRun([run({ status })], "rv", 7, HEAD)).toBe(false);
  });

  it("a head the watcher never ran for, or another watcher's run, needs one", () => {
    expect(headNeedsRun([run()], "rv", 7, OTHER)).toBe(true);
    expect(headNeedsRun([run()], "rv", 8, HEAD)).toBe(true);
    expect(headNeedsRun([run()], "other", 7, HEAD)).toBe(true);
  });

  it("a failed run is tried once more, then left to a person (failure, then recovery)", () => {
    const failed = run({ status: "failed" });
    expect(headNeedsRun([failed], "rv", 7, HEAD)).toBe(true);
    expect(headNeedsRun([failed, run({ runId: "r2", status: "failed" })], "rv", 7, HEAD)).toBe(false);
    expect(headNeedsRun([failed, run({ runId: "r2", status: "succeeded" })], "rv", 7, HEAD)).toBe(false);
  });

  it("no new run while a resume of the head's failed run is queued", () => {
    expect(headNeedsRun([run({ status: "failed" }), run({ status: "queued" })], "rv", 7, HEAD)).toBe(false);
  });

  it("failedRunsForHead: the failed runs of the head, newest first; none when anything else is there", () => {
    const old = run({ runId: "old", status: "failed", startedAt: "2026-03-10T08:00:00" });
    const recent = run({ runId: "new", status: "failed", startedAt: "2026-03-10T10:00:00" });
    expect(failedRunsForHead([old, recent], "rv", 7, HEAD)).toEqual(["new", "old"]);
    const elsewhere = [
      run({ runId: "o1", status: "failed", source: reviewSource("rv", 7, OTHER) }), run({ runId: "o2", status: "failed", source: reviewSource("rv", 8, HEAD) }),
      run({ runId: "o3", status: "failed", source: reviewSource("other", 7, HEAD) }),
    ];
    expect(failedRunsForHead([...elsewhere, old], "rv", 7, HEAD)).toEqual(["old"]);
    for (const status of ["succeeded", "running", "waiting", "queued"]) expect(failedRunsForHead([old, run({ runId: "x", status })], "rv", 7, HEAD)).toEqual([]);
    expect(failedRunsForHead([old, run({ runId: "old", status: "queued" })], "rv", 7, HEAD)).toEqual([]);
  });

  it("returning to an earlier head is still known (the history is not capped)", () => {
    const history = [run({ runId: "a" }), run({ runId: "b", source: reviewSource("rv", 7, OTHER) })];
    expect(headNeedsRun(history, "rv", 7, HEAD)).toBe(false);
  });

  it("counts only this watcher's reviews of today, a queued job and its run once", () => {
    const history = [
      run({ runId: "a" }),
      run({ runId: "q", status: "queued", startedAt: "2026-03-10T11:00:00", source: reviewSource("rv", 8, OTHER) }),
      run({ runId: "q", status: "running", startedAt: "2026-03-10T11:01:00", source: reviewSource("rv", 8, OTHER) }),
      run({ runId: "old", startedAt: "2026-03-09T09:00:00" }),
      run({ runId: "else", source: reviewSource("other", 7, HEAD) }),
      run({ runId: "chore", source: "watcher rv schedule" }),
    ];
    expect(reviewsToday(history, "rv", now)).toBe(2);
  });
});

describe("resumeAtPost", () => {
  const rec = (...ids: string[]) => ids.map((id) => ({ id }));
  const base = { status: "failed", flowDef: {}, state: {} };
  it("a failed run with one posting record can go on, once", () => {
    expect(resumeAtPost({ ...base, history: rec("read_pr", "review", "post_review") })).toBe(true);
    expect(resumeAtPost({ ...base, history: rec("review", "post_review", "post_review") })).toBe(false);
  });
  it("not a run that failed before the posting step, a run that did not fail, or one that cannot be resumed", () => {
    expect(resumeAtPost({ ...base, history: rec("read_pr", "review") })).toBe(false);
    expect(resumeAtPost({ ...base, status: "succeeded", history: rec("post_review") })).toBe(false);
    expect(resumeAtPost({ ...base })).toBe(false);
    expect(resumeAtPost({ status: "failed", history: rec("post_review") })).toBe(false);
  });
});

describe("postAttempts", () => {
  it("counts the posting records of a run, and none when it has no history", () => {
    expect(postAttempts({ history: [{ id: "review" }, { id: "post_review" }, { id: "post_review" }] })).toBe(2);
    expect(postAttempts({ history: [{ id: "read_pr" }] })).toBe(0);
    expect(postAttempts({})).toBe(0);
  });
});

describe("reviewLimitReason", () => {
  const free = { today: 0, repoLeft: true, ownerLeft: true, budgetLeft: true };

  it("the cap is reached at the cap, not before; no cap means no reason", () => {
    expect(reviewLimitReason({ ...free, cap: 3, today: 2 })).toBeUndefined();
    expect(reviewLimitReason({ ...free, cap: 3, today: 3 })).toMatch(/max_reviews_per_day/);
    expect(reviewLimitReason({ ...free, today: 500 })).toBeUndefined();
  });

  it("each spent budget has its own sentence, and the cap comes first", () => {
    expect(reviewLimitReason({ ...free, repoLeft: false })).toMatch(/repository/);
    expect(reviewLimitReason({ ...free, ownerLeft: false })).toMatch(/owner/);
    expect(reviewLimitReason({ ...free, budgetLeft: false })).toBe("the daily budget is spent");
    expect(reviewLimitReason({ ...free, cap: 1, today: 1, repoLeft: false })).toMatch(/max_reviews_per_day/);
  });
});

describe("pr-review in the settings", () => {
  it("a stored watcher parses without max_reviews_per_day, and the cap has limits", () => {
    const w = RepoWatcherSchema.parse({ id: "r", source: "pr-review" });
    expect("max_reviews_per_day" in w).toBe(false);
    expect(RepoWatcherSchema.parse({ id: "r", source: "issues" })).toEqual(RepoWatcherSchema.parse({ id: "r" }));
    expect(RepoWatcherSchema.parse({ id: "r", source: "pr-review", max_reviews_per_day: 5 }).max_reviews_per_day).toBe(5);
    for (const bad of [0, 1.5, 1001]) expect(RepoWatcherSchema.safeParse({ id: "r", source: "pr-review", max_reviews_per_day: bad }).success).toBe(false);
  });

  it("the cap is refused on another source, naming the field", () => {
    const r = RepoWatcherSchema.safeParse({ id: "r", source: "issues", max_reviews_per_day: 2 });
    expect(r.success ? [] : r.error.issues.map((i) => i.path.join("."))).toEqual(["max_reviews_per_day"]);
    expect(WatcherSchema.safeParse({ id: "w", github_repo: "acme/app", source: "pr-review" }).success).toBe(true);
    expect(WatcherSchema.safeParse({ id: "w", github_repo: "acme/app", max_reviews_per_day: 2 }).success).toBe(false);
  });

  it("the source is known everywhere, has a default flow, and a local project refuses it", () => {
    expect(WATCHER_SOURCES).toContain("pr-review");
    expect(SHARE_SOURCES).toContain("pr-review");
    expect(DEFAULT_FLOWS["pr-review"]).toBe("pr-review");
    expect(loadWatcherFlow({ flow: "default", source: "pr-review" }, ".").name).toBe("pr-review");
    expect(localWatcherProblem({ source: "pr-review" })).toMatch(/^source: .*pull requests/);
  });
});
