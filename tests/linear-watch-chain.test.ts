import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLinearSource, parseLinearOptions } from "../plugins/linear/linear-plugin.mjs";
import { createUserWithLink, setLinearUser, setStatus } from "../src/auth/users.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { answerWaitKey, saveAnswer } from "../src/engine/runner.js";
import { loadRun, readLiveLog } from "../src/engine/state.js";
import { LINEAR_TRACKER, ignoredLine, trackerCommentRef } from "../src/queue/jira-replies.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { jiraMayAnswer, linearPersonOf } from "../src/server/jira-people.js";
import { disposeWorkSources, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeLinear, fakeUuid } from "./fixtures/fake-linear.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// A Linear watcher end to end: the real Linear plugin on the fake Linear endpoint, the real watcher, scheduler and accounts (mapped with
// setLinearUser), the generated jira-story flow, the fake gh and the fake claude (which asks a question at the plan step).
// The decisions are unit-tested in linear-watch.test.ts and linear-watch-check.test.ts.
const KEY = "fake-linear-key-for-tests";
const OWNER = "linear-watch-chain";
const ANN = fakeUuid(6, 2);
const BOB = fakeUuid(6, 3);
const STRANGER = fakeUuid(6, 4);

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
let fake: ReturnType<typeof fakeLinear>;
let savedPlan: string | undefined;
const runsDir = () => join(gh.tmp, "runs");
const newScheduler = () => new Scheduler({ runsDir: runsDir(), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
const watcher = () =>
  // the watcher's runs belong to the account with this e-mail: only that person may answer them (the run page's own-runs rule)
  new Watcher(WatcherSchema.parse({ id: "linear-1", source: "linear", github_repo: "acme/app", label: "factory", owner: "ann@example.com" }), {
    scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => undefined, linearPerson: linearPersonOf, linearMayAnswer: jiraMayAnswer,
  });
const linearRun = () => scheduler.list().filter((s) => s.flow === "jira-story")[0]!;
const comments = () => (fake.issues[0]!.comments ??= []);
let seq = 0;
/** A comment by a person on the issue (later than every comment the Foundry writes). */
const say = (user: string, body: string): string => {
  const id = fakeUuid(2, 900 + ++seq);
  comments().push({ id, body, createdAt: new Date(Date.UTC(2026, 11, 1) + seq * 1000).toISOString(), user, userName: `Name of ${user}` });
  return id;
};

beforeAll(() => {
  gh = fakeGithub();
  scheduler = newScheduler();
  savedPlan = process.env.FAKE_PLAN;
  process.env.FAKE_PLAN = "Which file?\nPLAN_STATUS: NEEDS_INFO";
  fake = fakeLinear({ token: KEY, team: "ENG", issues: [{ number: 1, title: "Add a file", description: "WRITE linear.txt by the agent", state: "Todo", labels: ["factory"] }] });
  const source = createLinearSource(parseLinearOptions({ token_secret: "linear-key", team: "ENG", api_url: "https://linear.example.invalid/graphql" }), { token: () => KEY, fetch: fake.fetch });
  expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
});
afterAll(async () => {
  await scheduler.idle();
  disposeWorkSources(OWNER);
  if (savedPlan === undefined) delete process.env.FAKE_PLAN;
  else process.env.FAKE_PLAN = savedPlan;
  gh.restore();
});

describe("a Linear issue", { timeout: 120_000 }, () => {
  it("starts one run, asks its questions on the issue, takes the owner's reply as the answer, and survives a restart between save and resume", async () => {
    // Ann is the admin: her runs use the server's own GitHub access, and only she may answer them (the owner rule)
    const ann = (await createUserWithLink({ name: "Ann", email: "ann@example.com", role: "admin" })).user;
    setLinearUser(ann.id, ANN, { by: ann.id });
    const bob = (await createUserWithLink({ name: "Bob", email: "bob@example.com" })).user;
    setLinearUser(bob.id, BOB, { by: ann.id });

    // the run starts under the issue's lock and source, and stops with questions, which the issue gets (with the way to answer)
    const w = watcher();
    await w.tick();
    await scheduler.idle();
    const started = linearRun();
    expect(started.status, `${started.reason} | ${w.status.lastActions.join("\n")}`).toBe("stopped");
    expect(loadRun(runsDir(), started.runId)!.source).toBe("watcher linear-1 linear #1");
    expect(loadRun(runsDir(), started.runId)!.vars).toMatchObject({ linear_issue: "1", ticket: "ENG-1" });
    await w.tick();
    expect(comments().filter((c) => c.body.includes("post=started"))).toHaveLength(1);
    const asked = comments().filter((c) => c.body.includes("post=needs_info-0"));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.body).toContain("comment on this issue");
    expect(asked[0]!.body).toContain("linear=ENG-1");
    expect(scheduler.list().filter((s) => s.flow === "jira-story")).toHaveLength(1); // no second run for the same issue

    // a mapped person replies: the run resumes at the next check, with the reply as its answer
    const first = say(ANN, "use file B");
    await w.tick();
    await scheduler.idle();
    let run = loadRun(runsDir(), linearRun().runId)!;
    expect(run.answers).toHaveLength(1);
    expect(run.answers![0]!.comments).toEqual([trackerCommentRef(LINEAR_TRACKER, 1, first)]);
    expect(run.answers![0]!.text).toContain("Comment by Ann (Linear):\nuse file B");
    expect(run.answers![0]!.by).toBe(ann.id);
    expect(run.resumes).toBe(1);
    expect(run.status).toBe("stopped"); // the fake plan asks again

    // the next round: an unmapped person's comment changes nothing, and the log says so once, without the text
    await w.tick();
    expect(comments().filter((c) => c.body.includes("post=needs_info-1"))).toHaveLength(1);
    const stranger = say(STRANGER, "secret words of a stranger");
    // a mapped person who is not the run's owner: refused, with its own fixed line
    const notOwner = say(BOB, "bob's words");
    await w.tick();
    await w.tick();
    run = loadRun(runsDir(), linearRun().runId)!;
    expect(run.answers).toHaveLength(1);
    expect(run.resumes).toBe(1);
    const log = readLiveLog(run.runDir);
    expect(log.filter((l) => l === ignoredLine("unmapped", stranger, LINEAR_TRACKER))).toHaveLength(1);
    expect(log.filter((l) => l === ignoredLine("not-owner", notOwner, LINEAR_TRACKER))).toHaveLength(1);
    expect(log.join("\n")).not.toContain("secret words");
    expect(log.join("\n")).not.toContain("bob's words");

    // a crash between saving the answer and queueing the resume: a new process finds the answer, and resumes once
    const second = say(ANN, "now use file C");
    saveAnswer(runsDir(), run.runId, "Comment by Ann (Linear):\nnow use file C", ann.id, [trackerCommentRef(LINEAR_TRACKER, 1, second)], answerWaitKey(run));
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

  it("maps only active accounts, and the approval check of Jira decides for a mapped Linear user (four-eyes refuses the run's owner)", async () => {
    const dan = (await createUserWithLink({ name: "Dan", email: "dan@example.com" })).user;
    const danId = fakeUuid(6, 8);
    setLinearUser(dan.id, danId, { by: dan.id });
    const person = linearPersonOf(danId);
    expect(person?.userId).toBe(dan.id);
    expect(linearPersonOf(fakeUuid(6, 9))).toBeUndefined(); // not mapped
    const target = (fourEyes: boolean) => ({ owner: dan.id, workspace: "default", config: ConfigSchema.parse({ protected_branches: [], approvals: { four_eyes: fourEyes } }) });
    // the same right check as for Jira (jiraMayApprove): the person who started the run may not approve it under four-eyes
    expect(await person!.mayApprove(target(true))).toBe(false);
    // the owner may answer her own run (the run page's answer needs the same right, without four-eyes)
    const owner = { owner: dan.id, workspace: "default", config: ConfigSchema.parse({ protected_branches: [], approvals: { four_eyes: true } }) };
    expect(await jiraMayAnswer(dan.id, owner)).toBe(true);
    await setStatus(dan.id, "blocked", { by: dan.id });
    expect(linearPersonOf(danId)).toBeUndefined(); // a blocked account is as good as not mapped
    // a revoked owner cannot answer either: the right check refuses the answer of a run that was left to her
    expect(await jiraMayAnswer(dan.id, owner)).toBe(false);
    expect(await person!.mayApprove(target(false))).toBe(false); // and one that was revoked after the lookup cannot approve either
  });
});
