import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { createUserWithLink, setJiraAccount } from "../src/auth/users.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { JiraPostLog, jiraMarker, jiraPostsFile } from "../src/queue/jira-watch.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { jiraPersonOf } from "../src/server/jira-people.js";
import { disposeWorkSources, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeJira, type FakeIssue } from "./fixtures/fake-jira.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The rotating reply cursor on the real chain: 21 stopped runs, a reply on the 21st ticket only. The real watcher and scheduler (drained, so a
// queued resume never starts a flow), the real Jira plugin on the fake Jira. The decisions are unit-tested in jira-replies.test.ts.
const SITE = "https://example.invalid";
const EMAIL = "bot@example.invalid";
const TOKEN = "placeholder-credential-0001";
const OWNER = "jira-replies-cursor-chain";
const COUNT = 21;
const runId = (n: number) => `r-${String(n).padStart(2, "0")}`;

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
beforeAll(() => {
  gh = fakeGithub();
  scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
  scheduler.drain();
});
afterEach(() => disposeWorkSources(OWNER));
afterAll(() => {
  scheduler.close();
  gh.restore();
});

describe("the reply cursor", { timeout: 60_000 }, () => {
  it("reads 20 tickets at the first check and the 21st at the second, which takes its reply", async () => {
    const ann = (await createUserWithLink({ name: "Ann", email: "ann@example.com" })).user;
    setJiraAccount(ann.id, "acct-ann", { by: ann.id });
    const issues: FakeIssue[] = Array.from({ length: COUNT }, (_, i) => ({
      id: i + 1, key: `PROJ-${i + 1}`, summary: `Task ${i + 1}`, labels: ["factory"], status: "To Do",
      comments: [{ id: String(100 + i), accountId: "acct-me", displayName: "Foundry", body: `questions\n${jiraMarker(runId(i + 1), `PROJ-${i + 1}`, "needs_info-0")}`, created: "2026-01-02T09:00:00.000+0000" }],
    }));
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues });
    const source = createJiraSource(
      parseJiraOptions({ site: SITE, email: EMAIL, token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" }),
      { token: () => TOKEN, fetch: fake.fetch },
    );
    expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");

    const posts = new JiraPostLog(jiraPostsFile("jira-21"));
    for (let n = 1; n <= COUNT; n++) {
      const dir = join(gh.tmp, "runs", runId(n));
      mkdirSync(dir, { recursive: true });
      saveRun({
        runId: runId(n), owner: ann.id, flow: "jira-story", flowDef: { name: "jira-story", steps: [{ id: "pull_ticket" }, { id: "plan" }, { id: "ask_for_info" }] }, task: `# PROJ-${n}: Task\n`,
        vars: { github_repo: "acme/app", jira_issue: String(n), ticket: `PROJ-${n}` }, repo: gh.tmp, status: "stopped", runDir: dir, source: `watcher jira-21 jira #${n}`,
        startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0,
        history: [{ id: "ask_for_info", type: "shell", visit: 1, ok: true, output: "Which file?" }], state: { next: "pull_ticket", steps: {}, visits: {} },
      } as unknown as RunSummary);
      // the posts are delivered already: the post phase reads nothing
      posts.add(runId(n), "started");
      posts.add(runId(n), "needs_info-0");
    }
    fake.issues[COUNT - 1]!.comments!.push({ id: "500", accountId: "acct-ann", displayName: "Ann", body: "use file B", created: "2026-01-02T10:00:00.000+0000" });

    const w = new Watcher(WatcherSchema.parse({ id: "jira-21", source: "jira", github_repo: "acme/app", label: "factory", max_per_tick: 5 }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => undefined, jiraPerson: jiraPersonOf,
    });
    const readTickets = () => new Set(fake.requests.filter((r) => r.method === "GET").map((r) => /\/issue\/(\d+)$/.exec(r.url.split("?")[0]!)?.[1]).filter((x) => x !== undefined));
    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    expect(readTickets().size).toBe(20);
    expect(readTickets().has(String(COUNT))).toBe(false);
    expect(loadRun(join(gh.tmp, "runs"), runId(COUNT))?.answers).toBeUndefined();

    await w.tick();
    expect(w.status.lastError, w.status.lastActions.join("\n")).toBeUndefined();
    const answers = loadRun(join(gh.tmp, "runs"), runId(COUNT))?.answers;
    expect(answers).toHaveLength(1);
    expect(answers![0]!.comments).toEqual([`jira#${COUNT}:500`]);
    expect(answers![0]!.by).toBe(ann.id);
    expect(scheduler.queue().pending.map((p) => p.runId)).toEqual([runId(COUNT)]);
  });
});
