// test-budget: about 60 s alone, on purpose: it is the one end-to-end run of the pr-review watcher (real watcher, scheduler and flow, with
// the fake gh and claude), and each case waits for the run to finish. The decisions are unit-tested in pr-review-watch.test.ts.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { postResumesFile } from "../src/queue/pr-review-resumes.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { loadRun, saveRun } from "../src/engine/state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { kindMarker } from "../src/review/acceptance.js";
import { readAcceptance } from "../src/repos/review-acceptance.js";
import { claudeBin, fakeGit, fakeGithub, fakeThread } from "./helpers/fake-github.js";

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
/** The daily budget in USD the watcher is given (its `dailyBudget`); undefined: no cap. */
let watcherUsd: number | undefined;
const watcher = (over: Record<string, unknown> = {}, extra: { dailyBudget?: () => number | undefined } = {}) =>
  new Watcher(WatcherSchema.parse({ id: "rv", github_repo: "acme/app", source: "pr-review", exclude_labels: ["No-Review"], ...over }), {
    scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: (l) => lines.push(l), ...extra,
  });
const reviewRuns = () => scheduler.list().filter((s) => s.flow === "pr-review");

// A scheduler on the shared runs folder and queue file; a second one built the same way is a restart.
const makeScheduler = () =>
  new Scheduler({
    runsDir: join(gh.tmp, "runs"), queueFile: join(gh.tmp, "queue.json"), claudeBin,
    config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }),
  });

beforeAll(() => {
  gh = fakeGithub();
  fakeGit(gh); // the flow clones https://github.com/acme/app: the fake remote, not the network
  scheduler = makeScheduler();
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
    const w = watcher({ vars: { review_status: "high" } });
    const posted = gh.postedReviews().length;
    await w.tick();
    await scheduler.idle();
    expect(w.status.lastError).toBeUndefined();
    const runs = reviewRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.vars).toMatchObject({ github_repo: "acme/app", pr: "7", pr_head: head, review_status: "high" });
    // the merge check set by the watcher's vars reaches the run: pending, then the final status (the fake reviews have no findings)
    expect(gh.commitStatuses().filter((s) => s.sha === head).map((s) => s.state)).toEqual(["pending", "success"]);
    expect(runs[0]!.status).toBe("succeeded");
    expect(gh.postedReviews().length - posted).toBe(1);
    // every page is read: the eligible pull request is on the second one
    expect(gh.ghLog()).toContain(PAGE_1);
    expect(gh.ghLog()).toContain(PAGE_2);
    // a writer's thumbs up on a comment of the review that was posted: the next check counts it without any review run (#2016)
    gh.setPrReviews([{ body: reviewMarker("r-0", head), commitId: head, login: "foundry-owner", id: 11 }]);
    gh.setPrThreads([fakeThread("T-up", { reviewId: 11, body: `**high** t\n\nd\n\n${kindMarker("style")}`, up: ["alice"] })]);
    await w.tick();
    await scheduler.idle();
    expect(reviewRuns()).toHaveLength(1);
    expect(readAcceptance("acme/app").threads["T-up"]).toMatchObject({ kind: "style", outcome: "accepted", pr: 7 });
    gh.setPrReviews([]);
    gh.setPrThreads([]);
  });

  it("with a GitHub App sign-in (no login): recovers the kinds of a receipt and counts a thread, by GitHub's own marks (#2096)", async () => {
    const run = reviewRuns().find((r) => r.source?.startsWith("watcher rv pr #7 "));
    const dir = scheduler.briefs().find((b) => b.runId === run?.runId)?.runDir;
    expect(dir).toBeDefined();
    const receiptFile = join(dir!, "posted.json");
    // the receipt as the posting step leaves it when its thread read failed: the review is found, the kinds are missing
    const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>;
    delete receipt.kinds;
    writeFileSync(receiptFile, JSON.stringify({ ...receipt, head, found: true }));
    gh.setPrReviews([{ body: reviewMarker("r-0", head), commitId: head, login: "foundry-owner", id: 11 }, { body: "x", commitId: head, login: "someone", id: 12 }]);
    gh.setPrThreads([
      fakeThread("T-app", { reviewId: 11, body: `**high** t\n\nd\n\n${kindMarker("style")}`, up: ["alice"] }),
      fakeThread("T-other", { reviewId: 12, author: "someone", body: `x\n\n${kindMarker("style")}`, up: ["alice"] }),
    ]);
    process.env.FAKE_GH_NO_USER = "1";
    try {
      listing(head);
      const w = watcher();
      await w.tick();
      await scheduler.idle();
    } finally {
      delete process.env.FAKE_GH_NO_USER;
      gh.setPrReviews([]);
      gh.setPrThreads([]);
    }
    expect(JSON.parse(readFileSync(receiptFile, "utf8"))).toMatchObject({ kinds: { style: 1 } });
    const found = readAcceptance("acme/app").threads;
    expect(found["T-app"]).toMatchObject({ kind: "style", outcome: "accepted", pr: 7 });
    expect(found["T-other"]).toBeUndefined();
  });

  it("starts nothing for a new head while the daily cap is reached, and says why", async () => {
    listing(sha("d"));
    const w = watcher({ max_reviews_per_day: 1 });
    await w.tick();
    await scheduler.idle();
    expect(reviewRuns()).toHaveLength(1);
    expect(w.status.lastActions.some((a) => a.includes("max_reviews_per_day"))).toBe(true);
  });

  it("reads more than 1000 open pull requests 1000 at a time, and starts again at page 1", async () => {
    // Compact entries: one environment variable of 128 KB or more cannot be passed to a process on Linux.
    const pr = (number: number, sha: string) => ({ number, draft: number !== 7, head: { ref: "f", sha } });
    // 1000 drafts fill pages 1-10; PR 7 is the 1001st entry, on page 11
    process.env.FAKE_GH_PULLS = JSON.stringify({ "acme/app": [...Array.from({ length: 1000 }, (_, i) => pr(2000 + i, sha("c"))), pr(7, head)] });
    expect(process.env.FAKE_GH_PULLS.length).toBeLessThan(120_000);
    const w = watcher({ id: "pg" });
    const reads = (p: number) => gh.ghLog().split("\n").filter((l) => l.startsWith("gh api repos/acme/app/pulls?state=open") && l.endsWith(`per_page=100&page=${p}`)).length;
    const mine = () => reviewRuns().filter((r) => r.source?.startsWith("watcher pg "));
    const [p10, p11, p1] = [reads(10), reads(11), reads(1)];
    await w.tick();
    await scheduler.idle();
    expect([reads(10) - p10, reads(11) - p11]).toEqual([1, 0]);
    expect(mine()).toHaveLength(0);
    expect(w.status.lastActions.some((a) => a.includes("each check reads the next"))).toBe(true);
    await w.tick();
    await scheduler.idle();
    expect(reads(11) - p11).toBe(1);
    expect(mine().map((r) => r.vars?.pr_head)).toEqual([head]);
    const afterSecond = reads(1);
    await w.tick();
    await scheduler.idle();
    expect(reads(1) - afterSecond).toBe(1);
    expect(afterSecond - p1).toBe(1);
  });

  it("resumes a review that a daily budget stopped: the same run, once, when the budget has room", async () => {
    listing(head);
    const id = "bd";
    const prefix = `watcher ${id} pr #`;
    const mine = () => reviewRuns().filter((r) => r.source?.startsWith(prefix));
    const runsDir = join(gh.tmp, "runs");
    const w = watcher({ id }, { dailyBudget: () => watcherUsd });
    const oldScheduler = scheduler;
    let release = () => {};
    let release2 = () => {};
    let unsubscribe: (() => void) | undefined;
    let closed = false;
    let handedOver = false;
    try {
      watcherUsd = undefined;
      await w.tick();
      await scheduler.idle();
      expect(mine()).toHaveLength(1);
      const { runId, source } = mine()[0]!;
      expect(source).toMatch(prefix);
      expect(scheduler.get(runId)).toMatchObject({ status: "succeeded" });
      // A daily budget stops a run at a step boundary (the runner words it like this); the stored run is rewritten to that state,
      // the way tests/watch.test.ts does, so the case does not depend on what the fake agents cost.
      const stored = loadRun(runsDir, runId)!;
      saveRun({ ...stored, status: "stopped", reason: "daily budget of $5 reached — resume tomorrow", finishedAt: new Date().toISOString(), state: { ...stored.state, next: "review" } });
      expect(scheduler.get(runId)).toMatchObject({ status: "stopped" });

      // the budget is still spent: the watcher resumes nothing
      watcherUsd = 0;
      await w.tick();
      await scheduler.idle();
      expect(scheduler.get(runId)).toMatchObject({ status: "stopped" });
      expect(scheduler.queue().pending.some((p) => p.runId === runId)).toBe(false);
      expect(mine().map((r) => r.runId)).toEqual([runId]);

      // the budget has room again: the watcher queues the same run. The scheduler is held, so the queued resume stays visible.
      const pendingOf = (s: Scheduler) => s.queue().pending.filter((p) => p.runId === runId);
      const lockKey = "acme/app#7";
      release = () => {};
      const held = new Promise<void>((r) => (release = r));
      oldScheduler.holdUntil(held);
      watcherUsd = undefined;
      await w.tick();
      expect(w.status.lastError).toBeUndefined();
      expect(w.status.lastActions.some((a) => a.includes(`review run ${runId} was stopped by a daily budget → resuming it`))).toBe(true);
      expect(pendingOf(oldScheduler)).toHaveLength(1);
      expect(pendingOf(oldScheduler)[0]).toMatchObject({ kind: "resume", lockKey, source });
      expect(oldScheduler.isLocked(lockKey)).toBe(true);

      // restart: a new scheduler on the same queue file and a new watcher; the queued resume comes back with its lock and source
      oldScheduler.close();
      closed = true;
      scheduler = makeScheduler();
      release2 = () => {};
      const held2 = new Promise<void>((r) => (release2 = r));
      scheduler.holdUntil(held2);
      handedOver = true;
      release(); // the closed scheduler starts nothing
      expect(pendingOf(scheduler)).toHaveLength(1);
      expect(pendingOf(scheduler)[0]).toMatchObject({ kind: "resume", lockKey, source });
      expect(scheduler.isLocked(lockKey)).toBe(true);
      const starts: { id: string; locked: boolean }[] = [];
      const current = scheduler;
      unsubscribe = current.onStarted((started) => starts.push({ id: started, locked: current.isLocked(lockKey) }));
      const w2 = watcher({ id }, { dailyBudget: () => watcherUsd });
      await w2.tick();
      expect(w2.status.lastError).toBeUndefined();
      expect(w2.status.lastActions.some((a) => a.includes("resuming it"))).toBe(false);
      expect(pendingOf(scheduler)).toHaveLength(1);
      expect(mine().map((r) => r.runId)).toEqual([runId]);

      // the resume starts with the lock held, and the run ends as the same run with its source
      release2();
      await scheduler.idle();
      expect(starts.filter((s) => s.id === runId)).toEqual([{ id: runId, locked: true }]);
      expect(scheduler.get(runId)).toMatchObject({ status: "succeeded", source });
      expect(mine().map((r) => r.runId)).toEqual([runId]);

      // a later check does not resume it again
      await w2.tick();
      await scheduler.idle();
      expect(w2.status.lastError).toBeUndefined();
      expect(w2.status.lastActions.some((a) => a.includes("resuming it"))).toBe(false);
      expect(starts.filter((s) => s.id === runId)).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(mine().map((r) => r.runId)).toEqual([runId]);
    } finally {
      watcherUsd = undefined;
      unsubscribe?.();
      release();
      release2();
      if (!handedOver && !closed) await oldScheduler.idle();
    }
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
    git("push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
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
      // the recovery is used up: two records of the posting step
      expect((headRuns()[0]!.history ?? []).filter((h) => h.id === "post_review")).toHaveLength(2);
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

  it("resumes the same run again when its resume at the posting step could not start, also after the watcher is created anew", async () => {
    git("commit", "-q", "--allow-empty", "-m", "a fourth head");
    git("push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
    const head4 = git("rev-parse", "HEAD").trim();
    gh.setPrView({ number: 7, state: "OPEN", title: "A change", body: "Please review", baseRefName: "main", headRefOid: head4 });
    listing(head4);
    gh.setPrReviews([{ body: reviewMarker("r-0", head), commitId: head, login: "foundry-owner", id: 1 }]);
    gh.setPrThreads([fakeThread("T1", { reviewId: 1 })]);
    const oldReview = process.env.FAKE_PR_REVIEW;
    const oldVerify = process.env.FAKE_PR_VERIFY;
    const fixed = [{ comment: "C1", reason: "changed" }];
    process.env.FAKE_PR_REVIEW = JSON.stringify({ findings: [], fixed });
    process.env.FAKE_PR_VERIFY = JSON.stringify({ confirmed: [], dropped: [], fixed });
    process.env.FAKE_GH_FAIL_API = "resolve";
    let release = () => {};
    let lock = "";
    try {
      const w = watcher({ id: "rs" });
      const posted = gh.postedReviews().length;
      const resolved = gh.resolvedThreads().length;
      const headRuns = () => reviewRuns().filter((s) => s.vars?.pr_head === head4);
      const posts = () => (headRuns()[0]!.history ?? []).filter((h) => h.id === "post_review").length;
      await w.tick();
      await scheduler.idle();
      expect(headRuns()).toHaveLength(1);
      expect(headRuns()[0]!.status).toBe("failed");
      expect(posts()).toBe(1);
      const runId = headRuns()[0]!.runId;
      delete process.env.FAKE_GH_FAIL_API;

      // the resume is queued, then another process takes the run's driver lock: it never reaches the posting step
      const held = new Promise<void>((r) => (release = r));
      scheduler.holdUntil(held);
      await w.tick();
      expect(w.status.lastActions.some((a) => a.includes("start 1 of 3"))).toBe(true);
      lock = join(scheduler.get(runId)!.runDir, "driver.lock");
      writeFileSync(lock, JSON.stringify({ version: 1, pid: process.ppid, host: hostname(), startedAt: new Date().toISOString(), token: "t" }));
      release();
      await scheduler.idle();
      expect(headRuns()[0]!.status).toBe("failed");
      expect(posts()).toBe(1);
      expect(gh.postedReviews().length - posted).toBe(1);
      rmSync(lock, { force: true });

      // the count file cannot be read: no run is resumed, and a watcher created anew does not reset anything
      const countFile = postResumesFile("rs");
      writeFileSync(countFile, "{ broken");
      const w2 = watcher({ id: "rs" });
      await w2.tick();
      await scheduler.idle();
      expect(w2.status.lastActions.some((a) => a.includes("cannot be read"))).toBe(true);
      expect(w2.status.lastActions.some((a) => a.includes("start 2 of 3"))).toBe(false);
      expect(headRuns()[0]!.status).toBe("failed");
      expect(readFileSync(countFile, "utf8")).toBe("{ broken");
      const w3 = watcher({ id: "rs" });
      await w3.tick();
      await scheduler.idle();
      expect(w3.status.lastActions.some((a) => a.includes("start 2 of 3"))).toBe(false);
      expect(headRuns()).toHaveLength(1);
      expect(headRuns()[0]!.status).toBe("failed");

      // the owner removes the file: the same watcher reads it again at its next check and resumes the run, which succeeds
      rmSync(countFile, { force: true });
      const w4 = w3;
      await w4.tick();
      await scheduler.idle();
      expect(w4.status.lastActions.some((a) => a.includes("start 1 of 3"))).toBe(true);
      expect(headRuns()).toHaveLength(1);
      expect(headRuns()[0]!.runId).toBe(runId);
      expect(headRuns()[0]!.status).toBe("succeeded");
      expect(posts()).toBe(2);
      expect(gh.resolvedThreads().slice(resolved)).toEqual(["T1"]);
      expect(gh.postedReviews().length - posted).toBe(1);

      await w4.tick();
      await scheduler.idle();
      expect(headRuns()).toHaveLength(1);
    } finally {
      release();
      if (lock) rmSync(lock, { force: true });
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
