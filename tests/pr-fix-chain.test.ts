import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { reviewMarker } from "../src/review/pull-request.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The /fix command end to end: the real pr-review watcher, scheduler and generated pr-fix flow, with the fake gh, the fake claude and a
// local bare repository as the remote. The decisions are unit-tested in pr-fix.test.ts and pr-fix-steps.test.ts.
const ME = "foundry-owner";
const HEAD = "c".repeat(40);

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
const lines: string[] = [];
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
const repliesFile = () => `${join(gh.tmp, "gh.log")}.review-replies.json`;
const replies = (): Array<{ body: string }> => (existsSync(repliesFile()) ? JSON.parse(readFileSync(repliesFile(), "utf8")) : []);
const fixRuns = () => scheduler.list().filter((s) => s.flow === "pr-fix");
const watcher = () =>
  new Watcher(WatcherSchema.parse({ id: "rv", github_repo: "acme/app", source: "pr-review" }), {
    scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: (l) => lines.push(l),
  });

/** Branches of the remote: one with passing tests (the test command is pinned in the repository) and one with failing tests. */
function branch(name: string, testCmd: string) {
  const work = mkdtempSync(join(gh.tmp, "w-"));
  git(work, "clone", "-q", gh.remote, ".");
  git(work, "checkout", "-q", "-b", name);
  mkdirSync(join(work, ".claude-factory"));
  writeFileSync(join(work, ".claude-factory", "config.yaml"), `vars:\n  test_cmd: "${testCmd}"\n`);
  git(work, "add", ".");
  git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", `tests ${testCmd}`);
  git(work, "push", "-q", "origin", name);
}

/** One pull request with one Foundry line comment and one reply. */
function plant(o: { pr: number; branch: string; fork?: boolean; note?: string; author?: string }) {
  const comment = (id: number, extra: Record<string, unknown>) => ({
    id, body: "", pull_request_url: `https://api.github.com/repos/acme/app/pulls/${o.pr}`, created_at: "2026-12-22T10:00:00Z", path: "src/a.ts", line: 3,
    diff_hunk: "@@ -1 +1 @@\n+x", ...extra,
  });
  const root = o.pr * 100;
  process.env.FAKE_GH_PULLS = JSON.stringify({
    "acme/app": [{
      // a draft: it gets no review run of its own, which would hold the lock of the pull request
      number: o.pr, draft: true, body: "", labels: [], user: { login: "alice", type: "User" },
      head: { ref: o.branch, sha: HEAD, repo: { full_name: o.fork ? "alice/app" : "acme/app" } },
    }],
  });
  process.env.FAKE_GH_PR_FIX_VIEW = JSON.stringify({ number: o.pr, state: "OPEN", headRefName: o.branch, headRefOid: HEAD, baseRefName: "main", isCrossRepository: o.fork === true, title: "t" });
  process.env.FAKE_GH_REVIEWS_BY_ID = JSON.stringify({ 5: { body: `Review\n\n${reviewMarker("r-0", HEAD)}`, user: { login: ME } } });
  process.env.FAKE_GH_REVIEW_COMMENTS = JSON.stringify([
    comment(root, { body: "Needs a fix", user: { login: ME, type: "User" }, pull_request_review_id: 5 }),
    comment(root + 1, { in_reply_to_id: root, body: `/fix\n${o.note ?? ""}`, user: { login: o.author ?? "bob", type: "User" } }),
  ]);
  return { root, command: root + 1 };
}

beforeAll(() => {
  gh = fakeGithub();
  scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
  branch("feature", "true");
  branch("feature-red", "false");
});
afterAll(async () => {
  await scheduler.idle();
  for (const k of ["FAKE_GH_PULLS", "FAKE_GH_PR_FIX_VIEW", "FAKE_GH_REVIEWS_BY_ID", "FAKE_GH_REVIEW_COMMENTS", "FAKE_GH_READONLY"]) delete process.env[k];
  gh.restore();
});

describe("/fix on a Foundry review comment", { timeout: 180_000 }, () => {
  it("queues one run, which tests, commits and pushes the fix, and replies queued then done; a restart queues nothing", async () => {
    const { command } = plant({ pr: 7, branch: "feature", note: "WRITE fixed.txt by the agent" });
    const w = watcher();
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(fixRuns(), w.status.lastActions.join("\n")).toHaveLength(1);
    expect(fixRuns()[0]!.source).toBe(`watcher rv pr-fix #7 command ${command}`);
    expect(fixRuns()[0]!.vars).toMatchObject({ github_repo: "acme/app", pr: "7", comment: "700", command: String(command) });
    // the restart: a new watcher over the same scheduler sees the run in the history, whatever its own memory
    await watcher().tick();
    await w.tick();
    expect(fixRuns()).toHaveLength(1);
    await scheduler.idle();
    expect(fixRuns()[0]!.status, JSON.stringify(fixRuns()[0])).toBe("succeeded");
    const pushed = mkdtempSync(join(gh.tmp, "p-"));
    git(pushed, "clone", "-q", "-b", "feature", gh.remote, ".");
    expect(readFileSync(join(pushed, "fixed.txt"), "utf8")).toContain("by the agent");
    expect(git(pushed, "log", "-1", "--format=%B")).toContain(`run ${fixRuns()[0]!.runId}`);
    const bodies = replies().map((r) => r.body);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain(`command=${command} queued run=${fixRuns()[0]!.runId}`);
    expect(bodies[1]).toContain(`command=${command} done run=${fixRuns()[0]!.runId}`);
    // after the run: still nothing more
    await w.tick();
    expect(fixRuns()).toHaveLength(1);
    expect(replies()).toHaveLength(2);
  });

  it("pushes nothing when the tests fail, and the watcher posts one failure reply", async () => {
    const { command } = plant({ pr: 8, branch: "feature-red", note: "WRITE broken.txt x" });
    const before = replies().length;
    const w = watcher();
    await w.tick();
    await scheduler.idle();
    const run = fixRuns().find((r) => r.vars?.pr === "8")!;
    expect(run.status).toBe("failed");
    const other = mkdtempSync(join(gh.tmp, "p-"));
    git(other, "clone", "-q", "-b", "feature-red", gh.remote, ".");
    expect(existsSync(join(other, "broken.txt"))).toBe(false);
    await w.tick();
    await w.tick();
    const mine = replies().slice(before).map((r) => r.body);
    expect(mine.filter((b) => b.includes(`command=${command} queued`))).toHaveLength(1);
    expect(mine.filter((b) => b.includes(`command=${command} failed run=${run.runId}`))).toHaveLength(1);
  });

  it("refuses a fork with one reply and a reader with none, and starts no run", async () => {
    const runs = fixRuns().length;
    const before = replies().length;
    const fork = plant({ pr: 9, branch: "feature", fork: true });
    const w = watcher();
    await w.tick();
    await w.tick();
    expect(fixRuns()).toHaveLength(runs);
    const mine = replies().slice(before).map((r) => r.body);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain(`command=${fork.command} refused`);
    process.env.FAKE_GH_READONLY = "bob";
    plant({ pr: 10, branch: "feature" });
    await w.tick();
    expect(fixRuns()).toHaveLength(runs);
    expect(replies()).toHaveLength(before + 1);
    expect(w.status.lastActions.some((a) => a.includes("no write access"))).toBe(true);
  });
});
