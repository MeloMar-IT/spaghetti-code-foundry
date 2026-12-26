// test-budget: about 60 s alone, on purpose: it is the one end-to-end run of the pr-review watcher (real watcher, scheduler and flow, with
// the fake gh and claude), and each case waits for the run to finish. The decisions are unit-tested in pr-review-watch.test.ts.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The pr-review watcher end to end: the real watcher, scheduler and pr-review flow with the fake gh and the fake claude.
// The decisions themselves are unit-tested in pr-review-watch.test.ts.
const sha = (c: string) => c.repeat(40);
const PAGE_1 = "gh api repos/acme/app/pulls?state=open&sort=created&direction=asc&per_page=100&page=1";
const PAGE_2 = "gh api repos/acme/app/pulls?state=open&sort=created&direction=asc&per_page=100&page=2";

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let head = "";
const lines: string[] = [];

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
  const work = mkdtempSync(join(gh.tmp, "w-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe", encoding: "utf8" });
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
