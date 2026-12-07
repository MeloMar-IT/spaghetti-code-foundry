import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, setRepoSettings } from "../src/auth/repos.js";
import { BOT_PR_COMMENT } from "../src/bot-prs.js";
import { ciWatchFile, watchCi, writeCi } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { storeFor } from "../src/stories/store.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

let gh: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  gh = fakeGithub();
  Object.assign(process.env, { FAKE_GH_STORIES: "1", FAKE_GH_COMMENTS_FROM_LOG: "1" });
  resetRepairMemory();
});
afterEach(() => gh.restore());

const run = (id: number, conclusion: string) => ({ id, workflow_id: 7, name: "Build", event: "push", conclusion, created_at: new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString() });

describe("GitHub CI with the fake gh", () => {
  it("does not start a story that the same watcher check has just closed", async () => {
    const runsDir = join(gh.tmp, "runs");
    const label = "claude-factory";
    gh.setBugIssues([{ number: 10, state: "open", state_reason: null, title: "GitHub CI fails", body: "x", labels: [{ name: label }], html_url: "u", created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
    writeCi(ciWatchFile(runsDir), "acme/app", { repo: "acme/app", main: "main", checkedAt: "2026-01-01T00:00:00Z", workflows: { 7: { name: "Build", path: "", first: 1, since: "2026-01-01T00:00:00Z", red: {}, named: ["main"], story: { issue: 10, label, listed: ["main"] } } } });
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ main: [run(4, "success")] });
    const scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({}), claudeBin });
    const w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "github-issue" }), { scheduler, runsDir, repo: gh.tmp, log: () => {} });
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    expect(gh.bugIssues()[0]!.state).toBe("closed");
    expect(scheduler.list(10)).toEqual([]);
  });

  it("closes only the bot pull request of a repository set to close, from a watcher check", async () => {
    const owner = "11111111-1111-4111-8111-111111111111";
    const repoId = addRepo(owner, { url: "https://github.com/acme/app.git" }, { ownerOk: () => true }).id;
    setRepoSettings(repoId, { bot_prs: "close" });
    const pull = (number: number, login: string, type: string) => ({ number, title: `Bump ${number}`, user: { login, type }, head: { ref: "b", repo: { full_name: "acme/app" } } });
    process.env.FAKE_GH_OPEN_PULLS = JSON.stringify([pull(21, "dependabot[bot]", "Bot"), pull(22, "ann", "User")]);
    const runsDir = join(gh.tmp, "runs");
    const scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({}), claudeBin });
    const w = new Watcher({ ...WatcherSchema.parse({ id: "w", github_repo: "acme/app", flow: "github-issue" }), repoId, ownerId: owner },{ scheduler, runsDir, repo: gh.tmp, log: () => {} });
    const before = repairsSince(0).length;
    await w.tick();
    expect(w.status.lastError).toBeUndefined();
    const log = readFileSync(process.env.FAKE_GH_LOG!, "utf8");
    expect(log).toContain(`pr close 21 --repo acme/app --comment ${BOT_PR_COMMENT} --delete-branch`);
    expect(log).not.toContain("pr close 22");
    expect(repairsSince(0)).toHaveLength(before + 1);
  });

  it("files one story for two red runs and closes it on green", async () => {
    const before = repairsSince(0).length; // the repair log is shared by the tests of this file
    let clock = Date.UTC(2026, 0, 2);
    const check = async (...develop: object[]) => {
      process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ develop });
      const r = await watchCi({ repo: "acme/app", file: join(gh.tmp, "ci-watch.json"), main: "main", develop: "develop", label: "go", store: storeFor("acme/app"), noStory: () => undefined, alive: () => {}, log: () => {}, now: () => new Date(clock) });
      clock += 16 * 60_000;
      return r;
    };
    process.env.FAKE_GH_ACTION_JOBS = JSON.stringify({ jobs: [{ id: 5, name: "unit", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }] });
    process.env.FAKE_GH_JOB_LOG = "expected 2, got 3";

    await check(run(2, "failure"), run(1, "failure"));
    expect(gh.bugIssues()).toHaveLength(1);
    const story = gh.bugIssues()[0]!;
    for (const part of ["Job: unit", "Step: npm test", "expected 2, got 3", "claude-factory ci-watch="]) expect(story.body).toContain(part);

    await check(run(3, "failure"), run(2, "failure"));
    expect(gh.bugIssues()).toHaveLength(1);

    expect((await check(run(4, "success"), run(3, "failure"))).closed).toEqual([story.number]);
    expect(gh.bugIssues()[0]).toMatchObject({ state: "closed", state_reason: "completed" });
    expect(gh.comments().filter((c) => c.issue === story.number)).toHaveLength(1);
    expect(repairsSince(0)).toHaveLength(before + 2);
  });
});
