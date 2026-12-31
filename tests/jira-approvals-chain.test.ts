import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { createUserWithLink, setJiraAccount } from "../src/auth/users.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { loadRun, readLiveLog } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { jiraLockKey, jiraRunSource } from "../src/queue/jira-watch.js";
import { JIRA_UNMAPPED_LINE } from "../src/queue/jira-replies.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { jiraPersonOf } from "../src/server/jira-people.js";
import { disposeWorkSources, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeJira } from "./fixtures/fake-jira.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// Approvals on a Jira ticket, end to end: the real Jira plugin on the fake Jira, the real watcher and scheduler, the real right check
// on real accounts. The run is a shell-only flow with an approval step, submitted as the watcher's own run. The decisions of the
// phase are unit-tested in jira-approvals.test.ts.
const SITE = "https://example.invalid";
const EMAIL = "bot@example.invalid";
const TOKEN = "placeholder-credential-0001";
const OWNER = "jira-approvals-chain";
const FLOW = `
name: gated
workspace: empty
steps:
  - {id: first, type: shell, run: 'true'}
  - {id: gate, type: approval, message: "Ship it?"}
  - {id: after, type: shell, run: 'true'}
`;

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let fake: ReturnType<typeof fakeJira>;
const runsDir = () => join(gh.tmp, "runs");
const config = () => ConfigSchema.parse({ protected_branches: [], concurrency: 2, approvals: { four_eyes: true } });
const newScheduler = () => new Scheduler({ runsDir: runsDir(), config, claudeBin });
const watcher = () =>
  new Watcher(WatcherSchema.parse({ id: "jira-1", source: "jira", github_repo: "acme/app", label: "factory", owner: "ann@example.com" }), {
    scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => undefined, jiraPerson: jiraPersonOf, config,
  });
const comments = (ticket: number) => (fake.issues[ticket - 1]!.comments ??= []);
const say = (ticket: number, accountId: string, body: string): string => {
  const id = String(1000 + comments(1).length + comments(2).length);
  comments(ticket).push({ id, accountId, displayName: `Name of ${accountId}`, body, created: "2026-01-03T10:00:00.000+0000" });
  return id;
};
const runOf = (ticket: number) => scheduler.list().find((s) => s.source === jiraRunSource("jira-1", ticket))!;
const submitGated = (ticket: number, owner: string) =>
  scheduler.submit(
    { kind: "run", flow: parseFlow(FLOW), repo: gh.tmp, task: "t", vars: { github_repo: "acme/app", jira_issue: String(ticket), ticket: `PROJ-${ticket}` } },
    { lockKey: jiraLockKey("acme/app", ticket), source: jiraRunSource("jira-1", ticket), owner },
  );

beforeAll(() => {
  gh = fakeGithub();
  scheduler = newScheduler();
  fake = fakeJira({
    site: SITE, email: EMAIL, token: TOKEN,
    issues: [1, 2].map((n) => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, description: "x", labels: ["factory"], status: "To Do" })),
  });
  const source = createJiraSource(
    parseJiraOptions({ site: SITE, email: EMAIL, token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" }),
    { token: () => TOKEN, fetch: fake.fetch },
  );
  expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
});
afterAll(async () => {
  await scheduler.idle();
  disposeWorkSources(OWNER);
  gh.restore();
});

describe("an approval on a Jira ticket", { timeout: 120_000 }, () => {
  it("is taken from a mapped person who may approve, denied once for the owner, ignored for a stranger, and used once across a restart", async () => {
    const ann = (await createUserWithLink({ name: "Ann", email: "ann@example.com", role: "admin" })).user;
    setJiraAccount(ann.id, "acct-ann", { by: ann.id });
    const bob = (await createUserWithLink({ name: "Bob", email: "bob@example.com" })).user;
    setJiraAccount(bob.id, "acct-bob", { by: ann.id });

    // the run waits at its approval step, and the ticket is told so (once)
    submitGated(1, ann.id);
    await scheduler.idle();
    expect(runOf(1).status).toBe("waiting");
    let w = watcher();
    await w.tick();
    await w.tick();
    expect(comments(1).filter((c) => c.body.includes("post=approval-0"))).toHaveLength(1);

    // the run's owner may not approve it (four-eyes): one comment, however often the check runs, and the run waits
    say(1, "acct-ann", "/approve I started it");
    await w.tick();
    await w.tick();
    await w.tick();
    expect(comments(1).filter((c) => c.body.includes("post=denied-"))).toHaveLength(1);
    expect(runOf(1).status).toBe("waiting");

    // a person who is not mapped changes nothing, and the log says so once
    const stranger = say(1, "acct-stranger", "/approve secret words");
    await w.tick();
    await w.tick();
    expect(readLiveLog(runOf(1).runDir).filter((l) => l === `${JIRA_UNMAPPED_LINE} (comment ${stranger})`)).toHaveLength(1);
    expect(readLiveLog(runOf(1).runDir).join("\n")).not.toContain("secret words");
    expect(runOf(1).status).toBe("waiting");
    const total = comments(1).length;

    // a restart: nothing is posted again
    await scheduler.idle();
    scheduler = newScheduler();
    w = watcher();
    await w.tick();
    expect(comments(1)).toHaveLength(total);
    expect(runOf(1).status).toBe("waiting");

    // Bob may approve it: the run goes on once, with his account and his note
    say(1, "acct-bob", "/approve ok");
    await w.tick();
    await scheduler.idle();
    let run = loadRun(runsDir(), runOf(1).runId)!;
    expect(run.status, `${run.reason} | ${w.status.lastActions.join("\n")}`).toBe("succeeded");
    expect(run.resumes).toBe(1);
    expect(run.history.find((h) => h.id === "gate")!.output).toBe(`approved by ${bob.id}: ok`);
    await w.tick();
    await scheduler.idle();
    run = loadRun(runsDir(), run.runId)!;
    expect(run.resumes).toBe(1);

    // a second ticket: a rejection stops the run, with the note
    submitGated(2, ann.id);
    await scheduler.idle();
    await w.tick();
    say(2, "acct-bob", "/reject not now");
    await w.tick();
    await scheduler.idle();
    const rejected = loadRun(runsDir(), runOf(2).runId)!;
    expect(rejected.status).toBe("failed");
    expect(rejected.history.find((h) => h.id === "gate")!.output).toBe(`rejected by ${bob.id}: not now`);
  });
});
