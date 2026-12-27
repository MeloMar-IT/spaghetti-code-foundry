import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { labelNames } from "../src/queue/status-labels.js";
import { disposeWorkSources, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeWorkSource, workItem } from "./fixtures/fake-work-source.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The work source watcher end to end: the real watcher, scheduler and generated jira-story flow, a fake work source supplied like a
// plugin supplies it, the fake gh and the fake claude. The decisions are unit-tested in work-source-watch.test.ts.
const L = labelNames({ status_labels: {} });
let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let previousPlan: string | undefined;
const fake = fakeWorkSource({ items: [{ item: workItem(1, { title: "Add a file", body: "Add a file for the item", statuses: ["claude-factory"] }) }] });

const watcher = () =>
  new Watcher(WatcherSchema.parse({ id: "ws-1", source: "work-source", work_source: "fake", github_repo: "acme/app" }), {
    scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => undefined,
  });
const workRuns = () => scheduler.list().filter((s) => s.flow === "jira-story");
const questions = () => fake.items.get(1)!.comments.filter((c) => c.mine && c.body.includes("post=question-"));

beforeAll(() => {
  previousPlan = process.env.FAKE_PLAN;
  process.env.FAKE_PLAN = "Which file?\nPLAN_STATUS: NEEDS_INFO";
  gh = fakeGithub();
  scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
  expect(supplyWorkSource({ owner: "work-chain", plugin: "test", source: fake.source, report: () => undefined })).toBe("ok");
});
afterAll(async () => {
  try {
    await scheduler.idle();
  } finally {
    disposeWorkSources("work-chain");
    if (previousPlan === undefined) delete process.env.FAKE_PLAN;
    else process.env.FAKE_PLAN = previousPlan;
    gh.restore();
  }
});

describe("a labelled item of a work source", { timeout: 180_000 }, () => {
  it("is picked up, asks its question on the item, is answered by a comment and resumes", async () => {
    const w = watcher();
    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    expect(workRuns(), w.status.lastActions.join("\n")).toHaveLength(1);
    const run = workRuns()[0]!;
    expect(run.source).toBe("watcher ws-1 work fake #1");
    expect(run.task.startsWith("# Add a file")).toBe(true);
    expect(run.vars).toMatchObject({ github_repo: "acme/app", work_source: "fake", work_item: "1" });

    // the run plans, needs information and stops; the next check puts the question on the item
    await scheduler.idle();
    expect(scheduler.get(run.runId)?.status).toBe("stopped");
    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    expect(questions()).toHaveLength(1);
    expect(questions()[0]!.body).toContain("Which file?");
    expect(questions()[0]!.body).toContain("post=question-0 -->");
    expect(fake.items.get(1)!.item.statuses).toContain(L.needsInfo);

    // a person answers on the item: the next check saves the answer and resumes the run
    const answer = fake.addComment(1, { author: "ann", body: "Use feature.txt" });
    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    await scheduler.idle();
    const after = scheduler.get(run.runId)!;
    expect(after.resumes).toBe(1);
    expect(after.history.filter((h) => h.id === "pull_ticket")).toHaveLength(2);
    expect(after.answers).toHaveLength(1);
    expect(after.answers![0]!.text).toContain("Comment by ann:\nUse feature.txt");
    expect(after.answers![0]!.comments).toEqual([`fake#1:${answer.id}`]);
    const saved = JSON.parse(readFileSync(join(after.runDir, "run.json"), "utf8")) as { answers?: { text: string }[] };
    expect(saved.answers?.[0]?.text).toContain("Use feature.txt");

    // the planner still has questions: a second question, with its own marker
    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    expect(questions()).toHaveLength(2);
    expect(questions()[1]!.body).toContain("post=question-1 -->");
    expect(workRuns()).toHaveLength(1);
    expect(fake.items.get(1)!.item.statuses).toContain(L.needsInfo);
  });
});
