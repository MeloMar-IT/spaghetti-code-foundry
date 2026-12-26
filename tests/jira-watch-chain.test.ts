import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { disposeWorkSources, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeJira } from "./fixtures/fake-jira.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The Jira watcher end to end: the real watcher, scheduler and generated jira-story flow, the real Jira plugin on the fake Jira, the fake gh
// and the fake claude. The decisions are unit-tested in jira-watch.test.ts.
const SITE = "https://example.invalid";
const EMAIL = "bot@example.invalid";
const TOKEN = "placeholder-credential-0001";

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let fake: ReturnType<typeof fakeJira>;
const lines: string[] = [];
const newScheduler = () => new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
const watcher = () =>
  new Watcher(WatcherSchema.parse({ id: "jira-1", source: "jira", github_repo: "acme/app", label: "factory" }), {
    scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: (l) => lines.push(l),
  });
const jiraRuns = () => scheduler.list().filter((s) => s.flow === "jira-story");
const comments = () => (fake.issues[0]!.comments ?? []).map((c) => c.body);

beforeAll(() => {
  gh = fakeGithub();
  scheduler = newScheduler();
  fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [{ id: 1, key: "PROJ-1", summary: "Add a file", description: "WRITE jira.txt by the agent", labels: ["factory"], status: "To Do" }] });
  const source = createJiraSource(
    parseJiraOptions({ site: SITE, email: EMAIL, token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" }),
    { token: () => TOKEN, fetch: fake.fetch },
  );
  expect(supplyWorkSource({ owner: "jira-chain", plugin: "test", source, report: () => undefined })).toBe("ok");
});
afterAll(async () => {
  await scheduler.idle();
  disposeWorkSources("jira-chain");
  gh.restore();
});

describe("a labelled Jira ticket", { timeout: 180_000 }, () => {
  it("gets one run, which reports on the ticket; a restart starts and posts nothing again", async () => {
    const w = watcher();
    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    expect(jiraRuns(), w.status.lastActions.join("\n")).toHaveLength(1);
    const run = jiraRuns()[0]!;
    expect(run.source).toBe("watcher jira-1 jira #1");
    expect(run.task.startsWith("# PROJ-1: Add a file")).toBe(true);
    expect(run.vars).toMatchObject({ github_repo: "acme/app", ticket: "PROJ-1", jira_issue: "1" });
    // the same watcher again, while the run works: nothing new
    await w.tick();
    expect(jiraRuns()).toHaveLength(1);
    await scheduler.idle();

    // the restart: a new scheduler over the same run folder and a new watcher with no memory
    scheduler = newScheduler();
    const again = watcher();
    await again.tick();
    expect(again.status.lastError).toBeUndefined();
    expect(jiraRuns()).toHaveLength(1);
    await scheduler.idle();
    await again.tick();
    expect(jiraRuns()).toHaveLength(1);

    const final = jiraRuns()[0]!;
    const posted = comments();
    expect(posted.filter((b) => b.includes(`run=${final.runId} jira=PROJ-1 post=started -->`))).toHaveLength(1);
    // the run succeeded, and its result (with the pull request) is on the ticket once
    expect(final.status, JSON.stringify({ reason: final.reason, history: final.history.map((h) => [h.id, h.ok, h.output.slice(0, 200)]) })).toBe("succeeded");
    const prUrl = final.outputs?.pull_request;
    expect(prUrl).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/); // the fake gh answers with its own address
    const done = posted.filter((b) => b.includes("post=done"));
    expect(done, JSON.stringify(posted)).toHaveLength(1);
    expect(done[0]).toContain(`Pull request: ${prUrl}`);
    expect(posted.some((b) => b.includes("post=plan-"))).toBe(true);
    expect(posted.some((b) => b.includes("post=failed"))).toBe(false);
    // the change was committed and pushed to the work branch of the run
    const branch = final.history.find((h) => h.id === "pull_repo")?.output.match(/branch: (\S+)/)?.[1];
    expect(branch).toBeTruthy();
    const pushed = mkdtempSync(join(gh.tmp, "p-"));
    execFileSync("git", ["clone", "-q", "-b", branch!, gh.remote, "."], { cwd: pushed, stdio: "pipe" });
    expect(readFileSync(join(pushed, "jira.txt"), "utf8")).toContain("by the agent");
    const count = posted.length;
    await again.tick();
    expect(comments()).toHaveLength(count);
  });
});
