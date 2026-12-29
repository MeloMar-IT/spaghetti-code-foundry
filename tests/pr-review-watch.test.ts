import { describe, expect, it } from "vitest";
import { RepoWatcherSchema, WatcherSchema } from "../src/config.js";
import { localWatcherProblem } from "../src/repos/watchers.js";
import { DEFAULT_FLOWS, loadWatcherFlow } from "../src/queue/watcher.js";
import { PROJECT_BUDGET_REASON, USER_BUDGET_REASON, isDailyBudgetStop } from "../src/engine/state.js";
import {
  MAX_POST_RESUME_STARTS, MAX_REVIEW_PAGE, postResumeCountFate, pullsToLookUp, postRecovery, budgetStoppedReview, failedRunsForHead, postAttempts, resumeAtPost, headNeedsRun, nextReviewPage, parseReviewSource, resumeKey, reviewCandidate, reviewLimitReason,
  reviewListComplete, reviewSource, reviewsToResume, reviewsToday, shouldReview,
  type ReviewCandidate, type ReviewHistoryEntry, type StoppedReview, type StoppedRunFacts,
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

  it("counts a queued review of an earlier day, but not a queued resume of a run that started earlier", () => {
    const queuedOld = run({ runId: "q", status: "queued", startedAt: "2026-03-09T23:00:00", source: reviewSource("rv", 8, OTHER) });
    expect(reviewsToday([queuedOld], "rv", now)).toBe(1);
    const stopped = run({ runId: "s", status: "stopped", startedAt: "2026-03-09T22:00:00" });
    const resume = run({ runId: "s", status: "queued", startedAt: "2026-03-10T00:30:00" });
    expect(reviewsToday([stopped, resume], "rv", now)).toBe(0);
  });

  it("drains a backlog across midnight: never more than the cap start on one day", () => {
    const cap = 3;
    const day1 = new Date("2026-03-10T23:00:00");
    const day2 = new Date("2026-03-11T00:10:00");
    const history: ReviewHistoryEntry[] = [];
    let n = 0;
    const queueUntilCapped = (at: Date) => {
      while (!reviewLimitReason({ cap, today: reviewsToday(history, "rv", at), repoLeft: true, ownerLeft: true, budgetLeft: true })) {
        history.push({ runId: `r${++n}`, source: reviewSource("rv", n, HEAD), startedAt: at.toISOString(), status: "queued" });
      }
    };
    queueUntilCapped(day1);
    expect(history).toHaveLength(cap);
    // one starts before midnight, two after it
    history[0] = { ...history[0]!, status: "running", startedAt: "2026-03-10T23:30:00" };
    for (const i of [1, 2]) history[i] = { ...history[i]!, status: "running", startedAt: "2026-03-11T00:05:00" };
    expect(reviewsToday(history, "rv", day2)).toBe(2);
    queueUntilCapped(day2);
    expect(history.filter((h) => new Date(h.startedAt).toDateString() === day2.toDateString() || h.status === "queued")).toHaveLength(cap);
  });
});

describe("budget-stopped reviews", () => {
  const WID = "rv";
  const stopped = (o: Partial<StoppedRunFacts> = {}): StoppedRunFacts => ({
    status: "stopped", reason: "daily budget of $5 reached — resume tomorrow", source: reviewSource(WID, 7, HEAD),
    vars: { github_repo: "acme/app", pr: "7", pr_head: HEAD }, ...o,
  });

  it("isDailyBudgetStop matches the runner's reason only, and is fast on long input", () => {
    expect(isDailyBudgetStop("daily budget of $5 reached — resume tomorrow")).toBe(true);
    expect(isDailyBudgetStop("daily budget of $0.01 reached — resume tomorrow")).toBe(true);
    for (const r of [USER_BUDGET_REASON, PROJECT_BUDGET_REASON, undefined, "daily budget of $5 reached — resume tomorrow!"]) expect(isDailyBudgetStop(r)).toBe(false);
    const t = Date.now();
    expect(isDailyBudgetStop(`daily budget of $${"9".repeat(100_000)}`)).toBe(false);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("parseReviewSource round-trips reviewSource and refuses anything else", () => {
    expect(parseReviewSource(reviewSource(WID, 7, HEAD), WID)).toEqual({ pr: 7, head: HEAD });
    for (const s of [reviewSource("other", 7, HEAD), `watcher rv pr #7 ${"a".repeat(39)}`, `watcher rv pr #0 ${HEAD}`, `${reviewSource(WID, 7, HEAD)} x`, undefined]) {
      expect(parseReviewSource(s, WID)).toBeUndefined();
    }
  });

  it("budgetStoppedReview takes a global or owner stop, never a project stop or another run", () => {
    expect(budgetStoppedReview(stopped(), WID, "acme/app")).toEqual({ pr: 7, head: HEAD });
    expect(budgetStoppedReview(stopped({ reason: USER_BUDGET_REASON }), WID, "acme/app")).toEqual({ pr: 7, head: HEAD });
    expect(budgetStoppedReview(stopped({ reason: PROJECT_BUDGET_REASON }), WID, "acme/app")).toBeUndefined();
    expect(budgetStoppedReview(stopped({ status: "failed" }), WID, "acme/app")).toBeUndefined();
    expect(budgetStoppedReview(stopped({ archivedAt: "2026-03-10T00:00:00Z" }), WID, "acme/app")).toBeUndefined();
    expect(budgetStoppedReview(stopped(), WID, "acme/other")).toBeUndefined();
    expect(budgetStoppedReview(stopped({ source: reviewSource("other", 7, HEAD) }), WID, "acme/app")).toBeUndefined();
    expect(budgetStoppedReview(stopped({ vars: { github_repo: "acme/app", pr: "8", pr_head: HEAD } }), WID, "acme/app")).toBeUndefined();
    expect(budgetStoppedReview(stopped({ vars: { github_repo: "acme/app", pr: "7", pr_head: OTHER } }), WID, "acme/app")).toBeUndefined();
  });

  const s = (o: Partial<StoppedReview> = {}): StoppedReview => ({ runId: "r1", finishedAt: "t1", source: reviewSource(WID, 7, HEAD), pr: 7, head: HEAD, ...o });
  const base = { listed: [{ number: 7, headRefOid: HEAD }, { number: 8, headRefOid: HEAD }], done: new Set<string>(), room: 5, repo: "acme/app", isLocked: () => false, budgetsLeft: () => true };

  it("reviewsToResume resumes a listed same-head run and skips the rest", () => {
    expect(reviewsToResume({ ...base, stopped: [s()] })).toEqual([s()]);
    expect(reviewsToResume({ ...base, stopped: [s({ head: OTHER })] })).toEqual([]); // the head moved
    expect(reviewsToResume({ ...base, stopped: [s({ pr: 9 })] })).toEqual([]); // not listed
    expect(reviewsToResume({ ...base, stopped: [s()], isLocked: (k) => k === "acme/app#7" })).toEqual([]);
    expect(reviewsToResume({ ...base, stopped: [s()], room: 0 })).toEqual([]);
  });

  it("reviewsToResume queues one stop once; a new stop of the same run is resumed again", () => {
    const done = new Set([resumeKey("r1", "t1")]);
    expect(reviewsToResume({ ...base, stopped: [s()], done })).toEqual([]);
    expect(reviewsToResume({ ...base, stopped: [s({ finishedAt: "t2" })], done })).toHaveLength(1);
  });

  it("reviewsToResume asks the budget of each owner, takes one run per pull request and stops at the room", () => {
    const two = [s({ runId: "a", owner: "full" }), s({ runId: "b", pr: 8, source: reviewSource(WID, 8, HEAD), owner: "free" })];
    expect(reviewsToResume({ ...base, stopped: two, budgetsLeft: (o) => o === "free" }).map((r) => r.runId)).toEqual(["b"]);
    expect(reviewsToResume({ ...base, stopped: [s({ runId: "a" }), s({ runId: "c" })] }).map((r) => r.runId)).toEqual(["a"]);
    expect(reviewsToResume({ ...base, stopped: two, room: 1 }).map((r) => r.runId)).toEqual(["a"]);
  });

  it("nextReviewPage moves to the next window after a cut-off list, else back to page 1", () => {
    expect(nextReviewPage(1, 10, true)).toBe(11);
    expect(nextReviewPage(11, 10, false)).toBe(1);
    expect(nextReviewPage(1, 10, false)).toBe(1);
    expect(nextReviewPage(MAX_REVIEW_PAGE - 5, 10, true)).toBe(1);
    expect(reviewListComplete(1, false)).toBe(true);
    expect(reviewListComplete(11, false)).toBe(false);
    expect(reviewListComplete(1, true)).toBe(false);
  });
});

describe("postRecovery", () => {
  const rec = (...ids: string[]) => ids.map((id) => ({ id }));
  const base = { status: "failed", flowDef: {}, state: {} };
  it("resumes a failed run with one posting record while starts are left, then leaves it to a person", () => {
    const run = { ...base, history: rec("review", "post_review") };
    expect([0, 1, 2].map((s) => postRecovery(run, s))).toEqual(["resume", "resume", "resume"]);
    expect(postRecovery(run, MAX_POST_RESUME_STARTS)).toBe("exhausted");
  });
  it("only holds a run that cannot be resumed at the posting step", () => {
    expect(postRecovery({ ...base, history: rec("post_review", "post_review") }, 0)).toBe("hold");
    expect(postRecovery({ ...base, history: rec("review") }, 0)).toBe("hold");
    expect(postRecovery({ ...base, status: "succeeded", history: rec("post_review") }, 0)).toBe("hold");
    expect(postRecovery({ status: "failed", history: rec("post_review") }, 0)).toBe("hold");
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

describe("postResumeCountFate", () => {
  const src = reviewSource("w", 8, HEAD);
  const open = (heads: [number, string][], complete = true, closed: number[] = []) => ({ heads: new Map(heads), closed: new Set(closed), complete });
  const at = open([[8, HEAD]]);
  const keep = (run: Parameters<typeof postResumeCountFate>[0], o = at) => postResumeCountFate(run, { watcherId: "w", repo: "acme/app", open: o });
  const brief = (over: Record<string, unknown> = {}) => ({ status: "failed", source: src, githubRepo: "acme/app", ...over });

  it("keeps the count of a busy run and of a run that is unknown", () => {
    expect(keep({ busy: true, brief: brief({ status: "succeeded" }) })).toBe("keep");
    expect(keep({ busy: false, place: "runs" })).toBe("keep");
    expect(keep({ busy: false, place: "unknown" })).toBe("keep");
    expect(keep({ busy: false })).toBe("keep");
  });
  it("drops the count of a run that is archived or gone", () => {
    expect(keep({ busy: false, place: "archive" })).toBe("drop");
    expect(keep({ busy: false, place: "absent" })).toBe("drop");
    expect(keep({ busy: false, brief: brief({ archived: true }) })).toBe("drop");
  });
  it("drops a finished run and keeps every run that can still be resumed", () => {
    expect(keep({ busy: false, brief: brief({ status: "succeeded" }) })).toBe("drop");
    expect(keep({ busy: false, brief: brief({ status: "cancelled" }) })).toBe("drop");
    for (const status of ["failed", "stopped", "waiting", "running"]) expect(keep({ busy: false, brief: brief({ status }) })).toBe("keep");
  });
  it("follows the pull request: another head or a missing one in a complete list parks it", () => {
    expect(keep({ busy: false, brief: brief() }, open([[8, OTHER]]))).toBe("park");
    expect(keep({ busy: false, brief: brief() }, open([]))).toBe("park");
    expect(keep({ busy: false, brief: brief() }, open([], false))).toBe("keep");
  });
  it("parks the count of a pull request that a look found closed, even in an incomplete list", () => {
    expect(keep({ busy: false, brief: brief() }, open([], false, [8]))).toBe("park");
    expect(keep({ busy: false, brief: brief() }, open([[8, HEAD]], false, [8]))).toBe("keep");
  });
  it("looks up only the counted pull requests the list does not settle, at most the cap, and none when complete", () => {
    const src = (pr: number, head = HEAD) => reviewSource("w", pr, head);
    const list = (heads: [number, string][], complete: boolean, closed: number[] = []) => ({ heads: new Map(heads), closed: new Set(closed), complete });
    // an incomplete list settles 1 (open, with its head) and 2 (closed): 3, 4, 3 again and an unknown source are looked up, once each
    const sources = [src(1), src(2), src(3), src(4), src(3), undefined, "not a review source"];
    expect(pullsToLookUp(sources, "w", list([[1, HEAD]], false, [2]), 0)).toEqual([3, 4]);
    expect(pullsToLookUp(sources, "w", list([[1, HEAD]], true, [2]), 0)).toEqual([]);
    const many = Array.from({ length: 25 }, (_, i) => src(100 + i));
    expect(pullsToLookUp(many, "w", list([], false), 0)).toHaveLength(10);
    expect(pullsToLookUp(many, "w", list([], false), 0)[0]).toBe(100);
    expect(pullsToLookUp(many, "w", list([], true), 110)).toEqual([]);
  });
  it("rotates the lookups: every counted pull request is picked within a few checks, also when lookups fail", () => {
    const src = (pr: number) => reviewSource("w", pr, HEAD);
    const none = { heads: new Map<number, string>(), closed: new Set<number>(), complete: false };
    const many = Array.from({ length: 25 }, (_, i) => src(100 + i));
    const seen = new Set<number>();
    let after = 0;
    for (let check = 0; check < 3; check++) {
      const picked = pullsToLookUp(many, "w", none, after);
      for (const n of picked) seen.add(n);
      after = picked.at(-1) ?? 0;
    }
    expect(seen.size).toBe(25);
    // the eleventh pull request is not starved by ten that always fail
    const eleven = Array.from({ length: 11 }, (_, i) => src(i + 1));
    const first = pullsToLookUp(eleven, "w", none, 0);
    expect(first).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const second = pullsToLookUp(eleven, "w", none, first.at(-1) ?? 0);
    expect(second[0]).toBe(11);
    const closed = { ...none, closed: new Set([11]) };
    expect(postResumeCountFate({ busy: false, brief: { status: "failed", source: src(11), githubRepo: "acme/app" } }, { watcherId: "w", repo: "acme/app", open: closed })).toBe("park");
  });
  it("drops a run of another repository or watcher, and keeps one with missing metadata", () => {
    expect(keep({ busy: false, brief: brief({ githubRepo: "other/app" }) })).toBe("drop");
    expect(keep({ busy: false, brief: brief({ source: reviewSource("x", 8, HEAD) }) })).toBe("drop");
    expect(keep({ busy: false, brief: { status: "failed", githubRepo: "acme/app" } })).toBe("keep");
    expect(keep({ busy: false, brief: { status: "failed", source: src } })).toBe("keep");
  });
});
