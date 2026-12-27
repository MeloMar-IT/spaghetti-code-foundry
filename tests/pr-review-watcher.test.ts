import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { claudeBin, fakeGithub, fakeThread } from "./helpers/fake-github.js";

// The pr-review watcher end to end: the real watcher, scheduler and pr-review flow with the fake gh and the fake claude.
// The decisions themselves are unit-tested in pr-review-watch.test.ts.
const sha = (c: string) => c.repeat(40);
const PAGE_1 = "gh api repos/acme/app/pulls?state=open&sort=created&direction=asc&per_page=100&page=1";
const PAGE_2 = "gh api repos/acme/app/pulls?state=open&sort=created&direction=asc&per_page=100&page=2";

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let head = "";
const lines: string[] = [];
let work = "";
const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe", encoding: "utf8" });

/**
 * The open pull requests in REST form, oldest first: 100 drafts fill the first page, so PR 7 (a fork, the eligible one)
 * is on the second page and only a read of every page finds it.
 */
const listing = (first: string) => {
  const pr = (number: number, o: { ref?: string; sha?: string; draft?: boolean; labels?: string[]; fork?: boolean; type?: string; login?: string }) => ({
    number, draft: o.draft ?? false, body: "", labels: (o.labels ?? []).map((name) => ({ name })),
    user: { login: o.login ?? "alice", type: o.type ?? "User" },
    head: { ref: o.ref ?? `feature/${number}`, sha: o.sha ?? sha("c"), repo: { full_name: o.fork === false ? "acme/app" : "alice/app" } },
  });
  const drafts = Array.from({ length: 100 }, (_, i) => pr(1000 + i, { draft: true }));
  process.env.FAKE_GH_PULLS = JSON.stringify({
    "acme/app": [
      ...drafts,
      pr(10, { labels: ["no-review"] }),
      pr(9, { ref: "factory/9", fork: false }),
      pr(8, { draft: true, fork: false }),
      pr(7, { sha: first }),
    ],
  });
};
const watcher = (over: Record<string, unknown> = {}) =>
  new Watcher(WatcherSchema.parse({ id: "rv", github_repo: "acme/app", source: "pr-review", exclude_labels: ["No-Review"], ...over }), {
    scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: (l) => lines.push(l),
  });
const reviewRuns = () => scheduler.list().filter((s) => s.flow === "pr-review");

beforeAll(() => {
  gh = fakeGithub();
  scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
  // refs/pull/7/head on the fake remote: main plus one new file
  work = mkdtempSync(join(gh.tmp, "w-"));
  git("clone", "-q", gh.remote, ".");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "app.js"), "const a = 1;\nconst b = a / 0;\nexport { b };\n");
  git("add", ".");
  git("commit", "-qm", "add app");
  git("push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
  head = git("rev-parse", "HEAD").trim();
  gh.setPrView({ number: 7, state: "OPEN", title: "A change", body: "Please review", baseRefName: "main", headRefOid: head });
  process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [] });
  process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [] });
});
afterAll(async () => {
  await scheduler.idle();
  delete process.env.FAKE_PR_REVIEW;
  delete process.env.FAKE_PR_VERIFY;
  delete process.env.FAKE_GH_PULLS;
  gh.restore();
});

describe("pr-review watcher", { timeout: 120_000 }, () => {
  it("reviews the eligible fork pull request once, and nothing else", async () => {
    listing(head);
    const w = watcher();
    const posted = gh.postedReviews().length;
    await w.tick();
    await scheduler.idle();
    expect(w.status.lastError).toBeUndefined();
    const runs = reviewRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.vars).toMatchObject({ github_repo: "acme/app", pr: "7", pr_head: head });
    expect(runs[0]!.status).toBe("succeeded");
    expect(gh.postedReviews().length - posted).toBe(1);
    // every page is read: the eligible pull request is on the second one
    expect(gh.ghLog()).toContain(PAGE_1);
    expect(gh.ghLog()).toContain(PAGE_2);
    await w.tick();
    await scheduler.idle();
    expect(reviewRuns()).toHaveLength(1);
  });

  it("starts nothing for a new head while the daily cap is reached, and says why", async () => {
    listing(sha("d"));
    const w = watcher({ max_reviews_per_day: 1 });
    await w.tick();
    await scheduler.idle();
    expect(reviewRuns()).toHaveLength(1);
    expect(w.status.lastActions.some((a) => a.includes("max_reviews_per_day"))).toBe(true);
  });

  it("resumes a run whose posting step failed while resolving, resolves the comment and posts nothing again", async () => {
    git("commit", "-q", "--allow-empty", "-m", "a newer head");
    git("push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
    const head2 = git("rev-parse", "HEAD").trim();
    gh.setPrView({ number: 7, state: "OPEN", title: "A change", body: "Please review", baseRefName: "main", headRefOid: head2 });
    listing(head2);
    gh.setPrReviews([{ body: reviewMarker("r-0", head), commitId: head, login: "foundry-owner", id: 1 }]);
    gh.setPrThreads([fakeThread("T1", { reviewId: 1 })]);
    const fixed = [{ comment: "C1", reason: "changed" }];
    const oldReview = process.env.FAKE_PR_REVIEW;
    const oldVerify = process.env.FAKE_PR_VERIFY;
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [], fixed });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [], fixed });
    process.env.FAKE_GH_FAIL_API = "resolve";
    try {
      const w = watcher();
      const posted = gh.postedReviews().length;
      const resolved = gh.resolvedThreads().length;
      await w.tick();
      await scheduler.idle();
      const first = reviewRuns().filter((s) => s.vars?.pr_head === head2);
      expect(first).toHaveLength(1);
      expect(first[0]!.status).toBe("failed");
      expect(gh.postedReviews().length - posted).toBe(1);
      expect(gh.resolvedThreads().length).toBe(resolved);

      delete process.env.FAKE_GH_FAIL_API;
      await w.tick();
      await scheduler.idle();
      const second = reviewRuns().filter((s) => s.vars?.pr_head === head2);
      expect(second).toHaveLength(1);
      expect(second[0]!.runId).toBe(first[0]!.runId);
      expect(second[0]!.status).toBe("succeeded");
      expect(gh.resolvedThreads().slice(resolved)).toEqual(["T1"]);
      expect(gh.postedReviews().length - posted).toBe(1);
      const ids = (second[0]!.history ?? []).map((h) => h.id);
      expect(ids.filter((id) => id === "post_review")).toHaveLength(2);
      expect(ids.filter((id) => id === "review")).toHaveLength(1);
      expect(w.status.lastActions.some((a) => a.includes("goes on at post_review"))).toBe(true);

      await w.tick();
      await scheduler.idle();
      expect(reviewRuns().filter((s) => s.vars?.pr_head === head2)).toHaveLength(1);
    } finally {
      delete process.env.FAKE_GH_FAIL_API;
      process.env.FAKE_PR_REVIEW = oldReview;
      process.env.FAKE_PR_VERIFY = oldVerify;
    }
  });

  it("holds a head whose posting step failed twice: no fresh run, and nothing posted again", async () => {
    git("commit", "-q", "--allow-empty", "-m", "a third head");
    const head3 = git("rev-parse", "HEAD").trim();
    gh.setPrView({ number: 7, state: "OPEN", title: "A change", body: "Please review", baseRefName: "main", headRefOid: head3 });
    listing(head3);
    gh.setPrReviews([{ body: reviewMarker("r-0", head), commitId: head, login: "foundry-owner", id: 1 }]);
    gh.setPrThreads([fakeThread("T1", { reviewId: 1 })]);
    const oldReview = process.env.FAKE_PR_REVIEW;
    const oldVerify = process.env.FAKE_PR_VERIFY;
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [], fixed: [{ comment: "C1", reason: "changed" }] });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [], fixed: [{ comment: "C1", reason: "changed" }] });
    process.env.FAKE_GH_FAIL_API = "resolve";
    try {
      const w = watcher();
      const posted = gh.postedReviews().length;
      const resolved = gh.resolvedThreads().length;
      const headRuns = () => reviewRuns().filter((s) => s.vars?.pr_head === head3);
      await w.tick();
      await scheduler.idle();
      await w.tick(); // the resume fails again: two posting records
      await scheduler.idle();
      expect(headRuns()).toHaveLength(1);
      expect(headRuns()[0]!.status).toBe("failed");
      await w.tick(); // held: no fresh run that would stop at ALREADY_REVIEWED
      await scheduler.idle();
      expect(headRuns()).toHaveLength(1);
      expect(gh.postedReviews().length - posted).toBe(1);
      expect(gh.resolvedThreads().length).toBe(resolved);
    } finally {
      delete process.env.FAKE_GH_FAIL_API;
      process.env.FAKE_PR_REVIEW = oldReview;
      process.env.FAKE_PR_VERIFY = oldVerify;
    }
  });

  it("starts nothing for a disabled watcher", async () => {
    const before = gh.ghLog().split(PAGE_1).length;
    const config = ConfigSchema.parse({ watchers: [{ id: "off", github_repo: "acme/app", source: "pr-review", enabled: false }] });
    const m = new WatcherManager({ scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, config: () => config, log: () => {} });
    m.sync();
    expect(m.tracked()).toEqual([]);
    m.stopAll();
    expect(gh.ghLog().split(PAGE_1).length).toBe(before);
  });
});
