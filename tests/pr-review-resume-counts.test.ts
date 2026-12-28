import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { PostResumeStarts, postResumesFile } from "../src/queue/pr-review-resumes.js";
import { reviewSource } from "../src/queue/pr-review-watch.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The cleanup of the resume counts at a check of the real watcher (#2051): a count of a run whose run.json cannot be read stays;
// a count of a run that succeeded goes. The pull request is a draft, so no review run is ever started.
const sha = (c: string) => c.repeat(40);
let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;

beforeAll(() => {
  gh = fakeGithub();
  scheduler = new Scheduler({
    runsDir: join(gh.tmp, "runs"), queueFile: join(gh.tmp, "queue.json"), claudeBin,
    config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }),
  });
  process.env.FAKE_GH_PULLS = JSON.stringify({
    "acme/app": [{
      number: 8, draft: true, body: "", labels: [], user: { login: "alice", type: "User" },
      head: { ref: "feature/8", sha: sha("c"), repo: { full_name: "acme/app" } },
    }],
  });
});
afterAll(async () => {
  await scheduler.idle();
  delete process.env.FAKE_GH_PULLS;
  gh.restore();
});

const runJson = (status: string): string => {
  const runDir = join(gh.tmp, "runs", "uc-1");
  return JSON.stringify({
    runId: "uc-1", flow: "pr-review", status, startedAt: "2026-12-01T10:00:00.000Z", runDir, totalCostUsd: 0, task: "", history: [{ id: "post_review", status: "failed" }],
    source: reviewSource("uc", 8, sha("c")), vars: { github_repo: "acme/app", pr: "8", pr_head: sha("c") },
  });
};
const countOf = (): number => {
  const store = new PostResumeStarts(postResumesFile("uc"));
  store.load();
  return store.starts("uc-1", 1);
};

describe("resume counts at a check of the watcher", () => {
  it("keeps a count while its run file cannot be read, drops it when the run succeeded", async () => {
    const file = join(gh.tmp, "runs", "uc-1", "run.json");
    mkdirSync(join(gh.tmp, "runs", "uc-1"), { recursive: true });
    writeFileSync(file, runJson("failed"));
    const seed = new PostResumeStarts(postResumesFile("uc"));
    seed.load();
    expect(seed.record("uc-1", 1, new Date())).toBe(true);
    const w = new Watcher(WatcherSchema.parse({ id: "uc", github_repo: "acme/app", source: "pr-review" }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => undefined,
    });
    const before = scheduler.list().map((s) => s.runId);
    const tick = async () => {
      await w.tick();
      await scheduler.idle();
    };

    await tick();
    expect(countOf()).toBe(1);

    writeFileSync(file, "{ broken");
    await tick();
    expect(countOf()).toBe(1);

    // a file that parses but has lost what identifies the run: still unknown, not ineligible
    writeFileSync(file, JSON.stringify({ runId: "uc-1", status: "failed" }));
    await tick();
    expect(countOf()).toBe(1);

    writeFileSync(file, runJson("failed"));
    await tick();
    expect(countOf()).toBe(1);

    writeFileSync(file, runJson("succeeded"));
    await tick();
    expect(countOf()).toBe(0);
    const saved = JSON.parse(readFileSync(postResumesFile("uc"), "utf8")) as { entries: { runId: string }[] };
    expect(saved.entries.map((e) => e.runId)).not.toContain("uc-1");
    // nothing was started by any check
    expect(scheduler.list().map((s) => s.runId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([...before].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(scheduler.queue().pending).toHaveLength(0);
  });

  it("looks a counted pull request up when the open list is incomplete: a failed look keeps the count, a closed one drops it", async () => {
    writeFileSync(join(gh.tmp, "runs", "uc-1", "run.json"), runJson("failed"));
    rmSync(postResumesFile("uc"), { force: true }); // a count left by an earlier case or attempt would add up
    const seed = new PostResumeStarts(postResumesFile("uc"));
    seed.load();
    expect(seed.record("uc-1", 1, new Date())).toBe(true);
    const lines: string[] = [];
    // 1000 drafts fill the ten pages of a check: the list is never complete, and pull request 8 is not on it
    const drafts = Array.from({ length: 1000 }, (_, i) => ({
      number: 1000 + i, draft: true, body: "", labels: [], user: { login: "alice", type: "User" },
      head: { ref: `feature/${1000 + i}`, sha: sha("d"), repo: { full_name: "acme/app" } },
    }));
    const pulls = process.env.FAKE_GH_PULLS;
    // (as a file: 1000 entries are more than one environment variable can hold)
    const pullsFile = join(gh.tmp, "pulls-1000.json");
    writeFileSync(pullsFile, JSON.stringify({ "acme/app": drafts }));
    process.env.FAKE_GH_PULLS = `@${pullsFile}`;
    const w = new Watcher(WatcherSchema.parse({ id: "uc", github_repo: "acme/app", source: "pr-review" }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: (l) => lines.push(l),
    });
    try {
      // no answer for the pull request: the look fails, and the count stays
      await w.tick();
      await scheduler.idle();
      expect(countOf()).toBe(1);

      // the look answers closed: the count goes
      process.env.FAKE_GH_PR_FIX_VIEW = JSON.stringify({ number: 8, state: "CLOSED", headRefName: "feature/8", headRefOid: sha("c"), baseRefName: "main", isCrossRepository: true, title: "" });
      // (a slow machine may give a check up: check again, a few times, until the count has gone)
      for (let i = 0; i < 4 && countOf() !== 0; i++) {
        await w.tick();
        await scheduler.idle();
      }
      expect(countOf(), `${w.status.lastError ?? ""}\n${lines.join("\n")}`).toBe(0);
      expect(scheduler.queue().pending).toHaveLength(0);
    } finally {
      delete process.env.FAKE_GH_PR_FIX_VIEW;
      if (pulls === undefined) delete process.env.FAKE_GH_PULLS;
      else process.env.FAKE_GH_PULLS = pulls;
    }
  });
});
