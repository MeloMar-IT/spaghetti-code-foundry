import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { createUserWithLink, setJiraAccount } from "../src/auth/users.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { answerWaitKey, saveAnswer } from "../src/engine/runner.js";
import { loadRun, readLiveLog } from "../src/engine/state.js";
import { ignoredLine, jiraCommentRef } from "../src/queue/jira-replies.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { jiraPersonOf } from "../src/server/jira-people.js";
import { disposeWorkSources, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeJira } from "./fixtures/fake-jira.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// Jira replies as answers, end to end: the real Jira plugin on the fake Jira, the real watcher and scheduler, the generated jira-story
// flow, the fake gh and the fake claude (which asks a question at the plan step). The decisions are unit-tested in jira-replies.test.ts.
const SITE = "https://example.invalid";
const EMAIL = "bot@example.invalid";
const TOKEN = "placeholder-credential-0001";
const OWNER = "jira-replies-chain";

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let fake: ReturnType<typeof fakeJira>;
let savedPlan: string | undefined;
const runsDir = () => join(gh.tmp, "runs");
const newScheduler = () => new Scheduler({ runsDir: runsDir(), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
const watcher = () =>
  // the watcher's runs belong to the account with this e-mail: only that person may answer them (the run page's own-runs rule)
  new Watcher(WatcherSchema.parse({ id: "jira-1", source: "jira", github_repo: "acme/app", label: "factory", owner: "ann@example.com" }), {
    scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => undefined, jiraPerson: jiraPersonOf,
  });
const jiraRun = () => scheduler.list().filter((s) => s.flow === "jira-story")[0]!;
const comments = () => (fake.issues[0]!.comments ??= []);
/** A comment by a person on the ticket; the ids rise, as Jira's do. */
const say = (accountId: string, body: string): string => {
  const id = String(1000 + comments().length);
  comments().push({ id, accountId, displayName: `Name of ${accountId}`, body, created: "2026-01-03T10:00:00.000+0000" });
  return id;
};

beforeAll(() => {
  gh = fakeGithub();
  scheduler = newScheduler();
  savedPlan = process.env.FAKE_PLAN;
  process.env.FAKE_PLAN = "Which file?\nPLAN_STATUS: NEEDS_INFO";
  fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [{ id: 1, key: "PROJ-1", summary: "Add a file", description: "WRITE jira.txt by the agent", labels: ["factory"], status: "To Do" }] });
  const source = createJiraSource(
    parseJiraOptions({ site: SITE, email: EMAIL, token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" }),
    { token: () => TOKEN, fetch: fake.fetch },
  );
  expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
});
afterAll(async () => {
  await scheduler.idle();
  disposeWorkSources(OWNER);
  if (savedPlan === undefined) delete process.env.FAKE_PLAN;
  else process.env.FAKE_PLAN = savedPlan;
  gh.restore();
});

describe("a reply on a Jira ticket", { timeout: 120_000 }, () => {
  it("answers the questions when a mapped person writes it, ignores an unmapped one, and survives a restart between save and resume", async () => {
    // Ann is the admin: her runs use the server's own GitHub access, and only she may answer them (the owner rule)
    const ann = (await createUserWithLink({ name: "Ann", email: "ann@example.com", role: "admin" })).user;
    setJiraAccount(ann.id, "acct-ann", { by: ann.id });
    const bob = (await createUserWithLink({ name: "Bob", email: "bob@example.com" })).user;
    setJiraAccount(bob.id, "acct-bob", { by: ann.id });

    // the run stops with questions, which the ticket gets (with the way to answer)
    const w = watcher();
    await w.tick();
    await scheduler.idle();
    expect(jiraRun().status, `${jiraRun().reason} | ${w.status.lastActions.join("\n")}`).toBe("stopped");
    await w.tick();
    const asked = comments().filter((c) => c.body.includes("post=needs_info-0"));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.body).toContain("comment on this ticket");

    // a mapped person replies: the run resumes at the next check, with the reply as its answer
    const first = say("acct-ann", "use file B");
    await w.tick();
    await scheduler.idle();
    let run = loadRun(runsDir(), jiraRun().runId)!;
    expect(run.answers).toHaveLength(1);
    expect(run.answers![0]!.comments).toEqual([jiraCommentRef(1, first)]);
    expect(run.answers![0]!.text).toContain("use file B");
    expect(run.answers![0]!.by).toBe(ann.id);
    expect(run.resumes).toBe(1);
    expect(run.status).toBe("stopped"); // the fake plan asks again

    // the next round: an unmapped person's comment changes nothing, and the log says so once, without the text
    await w.tick();
    expect(comments().filter((c) => c.body.includes("post=needs_info-1"))).toHaveLength(1);
    const stranger = say("acct-stranger", "secret words of a stranger");
    // a mapped person who is not the run's owner: refused, with its own fixed line
    const notOwner = say("acct-bob", "bob's words");
    await w.tick();
    await w.tick();
    run = loadRun(runsDir(), jiraRun().runId)!;
    expect(run.answers).toHaveLength(1);
    expect(run.resumes).toBe(1);
    const log = readLiveLog(run.runDir);
    expect(log.filter((l) => l === ignoredLine("unmapped", stranger))).toHaveLength(1);
    expect(log.filter((l) => l === ignoredLine("not-owner", notOwner))).toHaveLength(1);
    expect(log.join("\n")).not.toContain("secret words");
    expect(log.join("\n")).not.toContain("bob's words");

    // a crash between saving the answer and queueing the resume: a new process finds the answer, and resumes once
    const second = say("acct-ann", "now use file C");
    saveAnswer(runsDir(), run.runId, "Comment by Ann (Jira):\nnow use file C", ann.id, [jiraCommentRef(1, second)], answerWaitKey(run));
    await scheduler.idle();
    scheduler = newScheduler();
    const again = watcher();
    await again.tick();
    await scheduler.idle();
    run = loadRun(runsDir(), run.runId)!;
    expect(run.answers).toHaveLength(2);
    expect(run.resumes).toBe(2);
    await again.tick();
    await scheduler.idle();
    expect(loadRun(runsDir(), run.runId)!.answers).toHaveLength(2);
  });
});
