import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { ConfigSchema } from "../src/config.js";
import { approvalWaitKey, resumeRun, runFlow } from "../src/engine/runner.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import {
  JIRA_DENIED_TEXT, approvalCommands, approvalPost, spentMark, waitOf, type JiraApprovalDeps,
} from "../src/queue/jira-approvals.js";
import { noteLock } from "../src/queue/jira-notes.js";
import { JIRA_UNMAPPED_LINE, jiraMarker, type JiraPerson } from "../src/queue/jira-replies.js";
import { JiraPostLog, checkJira, type JiraCheckDeps, type JiraReplyDeps, type JiraRunRef } from "../src/queue/jira-watch.js";
import { disposeWorkSources, suppliedWorkSource, supplyWorkSource, type WorkComment } from "../src/work-sources/contract.js";
import { fakeJira, type FakeComment, type FakeIssue } from "./fixtures/fake-jira.js";

const SITE = "https://example.invalid";
const OPTS = { site: SITE, email: "bot@example.invalid", token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" };
const OWNER = "jira-approvals-test";
const MARKER = jiraMarker("r1", "PROJ-1", "approval-0");

const waitingRun = (runId = "r1", over: Partial<RunSummary> = {}): RunSummary =>
  ({ runId, flow: "jira-story", status: "waiting", resumes: 0, waiting: { stepId: "gate", message: "Push it?", since: "2026-01-01T00:00:00.000Z" }, history: [], ...over }) as unknown as RunSummary;
const c = (id: string, body: string, over: Partial<WorkComment> = {}): WorkComment => ({ id, author: "x", body, createdAt: "2026-01-02T10:00:00.000Z", mine: false, ...over });
const asked = (over: Partial<WorkComment> = {}) => c("10", `waits\n${MARKER}`, { mine: true, createdAt: "2026-01-02T09:00:00.000Z", ...over });
const denied = (id: string) => jiraMarker("r1", "PROJ-1", `denied-${id}`);

describe("the stale-wait guard of resume", () => {
  let tmp: string;
  let runsDir: string;
  const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
  const config = () => ConfigSchema.parse({ protected_branches: [] });
  const FLOW = `
name: t
workspace: empty
steps:
  - {id: first, type: shell, run: 'true'}
  - {id: gate, type: approval, message: "Go?"}
  - {id: after, type: shell, run: 'true'}
`;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "jira-approvals-run-"));
    runsDir = join(tmp, "runs");
    mkdirSync(join(tmp, "repo"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  const wait = () => runFlow(parseFlow(FLOW), { task: "t", repo: join(tmp, "repo"), runsDir, claudeBin, config: config() });

  it("refuses a decision read for another wait and leaves the run waiting", async () => {
    const run = await wait();
    expect(run.status).toBe("waiting");
    await expect(resumeRun({ runId: run.runId, runsDir, claudeBin, config: config(), decision: { approved: true, by: "u", wait: "0@gate@other" } })).rejects.toThrow(/moved on/);
    const after = loadRun(runsDir, run.runId)!;
    expect(after.status).toBe("waiting");
    expect(after.resumes ?? 0).toBe(0);
  });

  it("resumes with the matching wait key, and without any wait", async () => {
    const run = await wait();
    const key = approvalWaitKey(run)!;
    expect(key).toMatch(/^0@gate@/);
    const done = await resumeRun({ runId: run.runId, runsDir, claudeBin, config: config(), decision: { approved: true, by: "u", wait: key } });
    expect(done.status).toBe("succeeded");
    expect(done.history.find((h) => h.id === "gate")!.output).toBe("approved by u");
    const other = await wait();
    const plain = await resumeRun({ runId: other.runId, runsDir, claudeBin, config: config(), decision: { approved: true, by: "u" } });
    expect(plain.status).toBe("succeeded");
  });

  it("has no wait key for a run that does not wait", () => {
    expect(approvalWaitKey({ resumes: 1, waiting: undefined })).toBeUndefined();
    expect(approvalWaitKey({ resumes: 1, waiting: { stepId: "g", message: "m", since: "s" } })).toBe("1@g@s");
  });
});

describe("what a waiting run says to its ticket", () => {
  it("has a post only for a waiting run, keyed by its wait, with the redacted message", () => {
    expect(waitOf(waitingRun("r1", { status: "stopped" }))).toBeUndefined();
    expect(approvalPost(waitingRun("r1", { status: "failed" }))).toBeUndefined();
    const post = approvalPost(waitingRun("r1", { resumes: 2 }), "https://example.invalid/#/runs/r1")!;
    expect(post.key).toBe("approval-2");
    expect(post.body).toContain("Push it?");
    expect(post.body).toContain("/approve");
    expect(post.body).toContain("/reject");
    expect(post.body).toContain("Run: https://example.invalid/#/runs/r1");
    const long = approvalPost(waitingRun("r1", { waiting: { stepId: "gate", message: "x".repeat(5000), since: "s" } }))!;
    expect(long.body.length).toBeLessThan(3000);
  });
});

describe("approvalCommands", () => {
  const ids = (list: WorkComment[], spent?: string) => approvalCommands(list, MARKER, spent, denied).map((x) => x.comment.id);

  it("takes only commands after the approval comment, by id, and leaves out what never counts", () => {
    const list = [
      c("9", "/approve early", { createdAt: "2026-01-02T08:00:00.000Z" }), asked(),
      c("12", "/reject no"), c("11", "/approve yes"), c("13", "/overrule Q1 x"), c("14", "hello"),
      c("15", "/approve", { mine: true }), c("16", `/approve\n${denied("x")}`), c("abc", "/approve"),
      c("17", "<!-- claude-factory run=r1 --> /approve"),
    ];
    expect(ids(list)).toEqual(["11", "12"]);
    expect(ids(list, "11")).toEqual(["12"]);
    expect(ids(list, "12")).toEqual([]);
    expect(approvalCommands([c("11", "/approve"), c("12", "/approve")], MARKER, undefined, denied)).toEqual([]);
  });

  it("flags a command that has its own not-allowed comment, and cuts the note", () => {
    const list = [asked(), c("11", "/approve a"), c("12", `/approve ${"n".repeat(3000)}\u0000`), c("13", `${JIRA_DENIED_TEXT}\n${denied("11")}`, { mine: true })];
    const found = approvalCommands(list, MARKER, undefined, denied);
    expect(found.map((x) => x.deniedOnTicket)).toEqual([true, false]);
    expect(found[1]!.note).toHaveLength(2000);
    expect(approvalCommands([asked(), c("11", "/approve a\u0000b")], MARKER, undefined, denied)[0]!.note).toBe("a\uFFFDb");
  });

  it("reads the spent mark from the denied and the ignored keys", () => {
    expect(spentMark([])).toBeUndefined();
    expect(spentMark(["denied:9", "denied:12", "ignored:10"])).toBe("12");
    expect(spentMark(["denied:9", "ignored:100"])).toBe("100");
    expect(spentMark(["denied:x", "started"])).toBeUndefined();
  });
});

describe("the approval phase", () => {
  let dir: string;
  let fake: ReturnType<typeof fakeJira>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jira-approval-phase-"));
  });
  afterEach(() => {
    disposeWorkSources(OWNER);
    rmSync(dir, { recursive: true, force: true });
  });

  const issue = (n: number, comments: FakeComment[] = [], over: Partial<FakeIssue> = {}): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", comments, ...over });
  const ask = (id = "10"): FakeComment => ({ id, accountId: "acct-me", displayName: "Foundry", body: `waits\n${MARKER}`, created: "2026-01-02T09:00:00.000+0000" });
  const say = (id: string, who: string, body: string): FakeComment => ({ id, accountId: who, displayName: `name of ${who}`, body, created: "2026-01-02T10:00:00.000+0000" });

  function world(issues: FakeIssue[]) {
    disposeWorkSources(OWNER);
    fake = fakeJira({ site: SITE, email: OPTS.email, token: "placeholder-credential-0001", issues });
    const source = createJiraSource(parseJiraOptions(OPTS), { token: () => "placeholder-credential-0001", fetch: fake.fetch });
    expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
    const refs: JiraRunRef[] = [{ runId: "r1", ticketId: 1, watcherId: "w1", status: "waiting", archived: false, interrupted: false, startedAt: "2026-01-01T00:00:00Z", updatedAt: "u1" }];
    const st = {
      records: new Map<string, RunSummary>([["r1", waitingRun()]]),
      locked: new Set<string>(), hold: undefined as string | undefined, alive: true, acts: [] as string[], logged: [] as string[],
      /** Which Foundry accounts may approve. */
      may: new Map<string, boolean>([["u-ann", true]]),
      people: new Map<string, "throw" | string>([["acct-ann", "u-ann"], ["acct-bob", "u-bob"]]),
      asked: [] as string[], decisions: [] as Parameters<JiraApprovalDeps["decide"]>[0][], decideResult: "queued", targetThrows: false,
      /** Runs inside the right check of every person. */
      inCheck: undefined as undefined | (() => void), failLog: false,
    };
    const personOf = (userId: string): JiraPerson => ({
      userId, name: userId,
      mayApprove: async () => {
        st.asked.push(userId);
        st.inCheck?.();
        return st.may.get(userId) === true;
      },
    });
    const replies: JiraReplyDeps = {
      cursor: { value: 0 },
      person: (id) => {
        const p = st.people.get(id);
        if (p === "throw") throw new Error("accounts cannot be read");
        return p === undefined ? undefined : personOf(p);
      },
      mayAnswer: () => true,
      answer: () => { throw new Error("no answer in this test"); },
      replay: () => { throw new Error("no replay in this test"); },
      liveLog: async (_runId, line) => {
        if (st.failLog) throw new Error("disk full");
        st.logged.push(line);
      },
      logTail: async () => ({ size: st.logged.length, endsWithNewline: true }),
      searchLogLine: async (_runId, from, line) => {
        for (let i = from; i < st.logged.length; i++) if (st.logged[i] === line) return { found: true, at: i, read: 0 };
        return { found: false, next: st.logged.length, done: true, read: 0 };
      },
      noteCursor: {},
      noteLock: noteLock(),
    };
    const approvals: JiraApprovalDeps = {
      target: () => {
        if (st.targetThrows) throw new Error("the run's owner is not known");
        return { owner: "u-owner", workspace: "default", repo: "acme/app", config: ConfigSchema.parse({ protected_branches: [] }) };
      },
      decide: (o) => {
        st.decisions.push(o);
        return st.decideResult;
      },
      cursor: { value: 0 },
    };
    const posts = new JiraPostLog(join(dir, "posts.json"));
    const source2 = suppliedWorkSource("jira")!;
    const deps = (over: Partial<JiraCheckDeps> = {}): JiraCheckDeps => ({
      source: source2, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick: 5,
      runs: () => ({ runs: refs, unreadable: 0 }), getRun: (id) => st.records.get(id), isLocked: (k) => st.locked.has(k), holdReason: () => st.hold,
      start: () => { throw new Error("no start in this test"); },
      posts, seen: new Map(), retry: new Map(), readRetry: new Map(), discovery: {},
      act: (m) => st.acts.push(m), actOnce: (m) => { if (!st.acts.includes(m)) st.acts.push(m); },
      runLink: () => undefined, alive: () => st.alive, now: () => Date.now(), replies, approvals, ...over,
    });
    // the posts are delivered already: the post phase has nothing to do
    for (const k of ["started", "approval-0"]) posts.add("r1", k);
    const mine = () => fake.issues[0]!.comments!.filter((x) => x.accountId === "acct-me" && x.body.includes("post=denied-"));
    return { st, deps, posts, comments: () => fake.issues[0]!.comments!, mine, replies, approvals };
  }
  const run = (w: ReturnType<typeof world>, over: Partial<JiraCheckDeps> = {}) => checkJira(w.deps(over));
  const keysOf = (w: ReturnType<typeof world>) => w.posts.keys("r1");

  it("hands an approval of a mapped person who may to decide once, bound to the wait", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/approve ok")])]);
    await run(w);
    expect(w.st.decisions).toEqual([{ runId: "r1", ticketId: 1, decision: { approved: true, by: "u-ann", note: "ok", wait: approvalWaitKey(waitingRun())! } }]);
    expect(w.st.logged).toEqual([]);
    expect(w.mine()).toEqual([]);
  });

  it("hands a rejection on, without a note when there is none", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/reject")])]);
    await run(w);
    expect(w.st.decisions[0]!.decision).toEqual({ approved: false, by: "u-ann", wait: approvalWaitKey(waitingRun())! });
  });

  it("posts the approval comment once when the run waits", async () => {
    const w = world([issue(1)]);
    w.posts.replace("r1", ["started"]);
    await run(w);
    await run(w);
    const said = w.comments().filter((x) => x.body.includes("post=approval-0"));
    expect(said).toHaveLength(1);
    expect(said[0]!.body).toContain("/approve");
  });

  it("denies a command before an allowed one once, and decides the allowed one", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve"), say("12", "acct-ann", "/approve fine")])]);
    await run(w);
    expect(w.mine()).toHaveLength(1);
    expect(w.mine()[0]!.body).toContain(JIRA_DENIED_TEXT);
    expect(w.mine()[0]!.body).toContain(denied("11"));
    expect(w.mine()[0]!.body).not.toContain("u-bob");
    expect(w.st.decisions).toHaveLength(1);
    expect(w.st.decisions[0]!.decision.note).toBe("fine");
    expect(keysOf(w)).toContain("denied:11");
    expect(keysOf(w).some((k) => k.startsWith("denial-due:"))).toBe(false);
  });

  it("does not ask about the commands after an allowed one", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/approve"), say("12", "acct-bob", "/approve")])]);
    await run(w);
    expect(w.st.decisions).toHaveLength(1);
    expect(w.st.asked).toEqual(["u-ann"]);
    expect(w.mine()).toEqual([]);
  });

  it("posts one denial per command and never decides it later, also without the post log and the comment, and after the right is given", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve")])]);
    await run(w);
    await run(w);
    expect(w.mine()).toHaveLength(1);
    expect(w.st.decisions).toEqual([]);
    // a restart with an empty post log: the comment on the ticket still names the command
    w.st.may.set("u-bob", true);
    const fresh = new JiraPostLog(join(dir, "other-posts.json"));
    for (const k of ["started", "approval-0"]) fresh.add("r1", k);
    await run(w, { posts: fresh });
    expect(w.mine()).toHaveLength(1);
    expect(w.st.decisions).toEqual([]);
    expect(fresh.keys("r1")).toContain("denied:11");
    // the comment is deleted too: the post log still has the command
    fake.issues[0]!.comments = fake.issues[0]!.comments!.filter((x) => !x.body.includes("post=denied-"));
    await run(w);
    expect(w.mine()).toHaveLength(0);
    expect(w.st.decisions).toEqual([]);
    // a new command counts
    fake.issues[0]!.comments!.push(say("13", "acct-bob", "/approve now"));
    await run(w);
    expect(w.st.decisions).toHaveLength(1);
    expect(w.st.decisions[0]!.decision.by).toBe("u-bob");
  });

  it("posts a denial once after a stop between its record and its post", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve")])]);
    const handle = suppliedWorkSource("jira")!;
    let stopped = false;
    const dying = { ...handle, postComment: async (id: number, text: string) => { stopped = true; throw new Error("the process stopped"); void id; void text; } };
    await run(w, { source: dying });
    expect(stopped).toBe(true);
    expect(w.mine()).toHaveLength(0);
    expect(keysOf(w)).toEqual(expect.arrayContaining(["denied:11", "denial-due:11"]));
    w.st.may.set("u-bob", true);
    const restarted = new JiraPostLog(join(dir, "posts.json"));
    await run(w, { posts: restarted });
    await run(w, { posts: restarted });
    expect(w.mine()).toHaveLength(1);
    expect(w.st.decisions).toEqual([]);
    expect(restarted.keys("r1").some((k) => k.startsWith("denial-due:"))).toBe(false);
  });

  it("posts no second denial after a stop between the post and the removal of its due key", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve")])]);
    const real = w.posts.replaceAsync.bind(w.posts);
    let calls = 0;
    const spy = vi.spyOn(w.posts, "replaceAsync").mockImplementation(async (id, keys) => (++calls === 2 ? "failed" : real(id, keys)));
    await run(w);
    spy.mockRestore();
    expect(w.mine()).toHaveLength(1);
    expect(keysOf(w)).toContain("denial-due:11");
    await run(w);
    expect(w.mine()).toHaveLength(1);
    expect(keysOf(w).some((k) => k.startsWith("denial-due:"))).toBe(false);
  });

  it("decides nothing in a check whose post log cannot record the denial, and says so", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve"), say("12", "acct-ann", "/approve")])]);
    const spy = vi.spyOn(w.posts, "replaceAsync").mockResolvedValue("failed");
    await run(w);
    spy.mockRestore();
    expect(w.st.decisions).toEqual([]);
    expect(w.mine()).toHaveLength(0);
    expect(w.st.acts.some((a) => a.includes("waits"))).toBe(true);
    await run(w);
    expect(w.st.decisions).toHaveLength(1);
  });

  it("notes an unmapped command once, posts nothing, and never lets it decide, also after the person is mapped and a restart", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-stranger", "/approve secret words")])]);
    await run(w);
    await run(w);
    expect(w.st.logged).toEqual([`${JIRA_UNMAPPED_LINE} (comment 11)`]);
    expect(w.st.decisions).toEqual([]);
    expect(w.mine()).toEqual([]);
    expect(JSON.stringify(w.st.logged)).not.toContain("secret");
    expect(keysOf(w)).toContain("ignored:11");
    w.st.people.set("acct-stranger", "u-ann");
    const restarted = new JiraPostLog(join(dir, "posts.json"));
    await run(w, { posts: restarted });
    expect(w.st.decisions).toEqual([]);
    fake.issues[0]!.comments!.push(say("12", "acct-stranger", "/approve"));
    await run(w, { posts: restarted });
    expect(w.st.decisions).toHaveLength(1);
  });

  it("writes a denial before the note of a later unmapped command: a stop between the two loses no denial", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve"), say("12", "acct-stranger", "/approve")])]);
    const real = w.posts.replaceAsync.bind(w.posts);
    // the write of the note fails: the stop comes after the denial was recorded and posted
    const spy = vi.spyOn(w.posts, "replaceAsync").mockImplementation(async (id, keys) => (keys.some((k) => k.startsWith("ignored:")) ? "failed" : real(id, keys)));
    await run(w);
    spy.mockRestore();
    expect(w.mine()).toHaveLength(1);
    expect(keysOf(w)).toContain("denied:11");
    expect(w.st.logged).toEqual([]);
    // a restart: the denial is not posted again, and the unmapped command is noted once
    const restarted = new JiraPostLog(join(dir, "posts.json"));
    await run(w, { posts: restarted });
    await run(w, { posts: restarted });
    expect(w.mine()).toHaveLength(1);
    expect(w.st.logged).toEqual([`${JIRA_UNMAPPED_LINE} (comment 12)`]);
    expect(w.st.decisions).toEqual([]);
  });

  it("notes an unmapped command below a denial before the denial's record moves the spent mark past it", async () => {
    const w = world([issue(1, [ask(), say("10", "acct-stranger", "/approve"), say("11", "acct-bob", "/approve")])]);
    await run(w);
    expect(w.st.logged).toEqual([`${JIRA_UNMAPPED_LINE} (comment 10)`]);
    expect(w.mine()).toHaveLength(1);
    expect(keysOf(w)).toEqual(expect.arrayContaining(["ignored:10", "denied:11"]));
    expect(w.st.decisions).toEqual([]);
  });

  it("keeps an unmapped command used up when its note could not be written", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-stranger", "/approve")])]);
    w.st.failLog = true;
    await run(w);
    w.st.people.set("acct-stranger", "u-ann");
    await run(w, { posts: new JiraPostLog(join(dir, "posts.json")) });
    expect(w.st.decisions).toEqual([]);
  });

  it("takes nothing when the person or the target cannot be read, and says so", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/approve"), say("12", "acct-bob", "/approve")])]);
    w.st.people.set("acct-ann", "throw");
    await run(w);
    expect(w.st.decisions).toEqual([]);
    expect(w.st.logged).toEqual([]);
    expect(w.st.acts.filter((a) => a.includes("accounts cannot be read"))).toHaveLength(1);
    w.st.people.set("acct-ann", "u-ann");
    w.st.targetThrows = true;
    await run(w);
    expect(w.st.decisions).toEqual([]);
    expect(w.mine()).toEqual([]);
    expect(w.st.acts.some((a) => a.includes("owner is not known"))).toBe(true);
  });

  it("denies and decides nothing when the check is given up while the right is looked up", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve")])]);
    w.st.inCheck = () => { w.st.alive = false; };
    await run(w);
    expect(w.mine()).toEqual([]);
    expect(w.st.decisions).toEqual([]);
    expect(keysOf(w).some((k) => k.startsWith("denied"))).toBe(false);
  });

  it("stops before the decision when the phase time is over after a denial post", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-bob", "/approve"), say("12", "acct-ann", "/approve")])]);
    let t = 1_000_000;
    const handle = suppliedWorkSource("jira")!;
    const slow = { ...handle, postComment: async (id: number, text: string) => { const r = await handle.postComment(id, text); t += 10 * 60_000; return r; } };
    await run(w, { source: slow, now: () => t });
    expect(w.mine()).toHaveLength(1);
    expect(w.st.decisions).toEqual([]);
  });

  it("skips a locked ticket, a hold, a missing label and a closed ticket", async () => {
    const list = [ask(), say("11", "acct-ann", "/approve")];
    let w = world([issue(1, list)]);
    w.st.locked.add("acme/app#jira:1");
    await run(w);
    expect(w.st.decisions).toEqual([]);
    w = world([issue(1, list)]);
    w.st.hold = "a budget is used up";
    await run(w);
    expect(w.st.decisions).toEqual([]);
    expect(w.st.acts).toContain("no Jira approvals taken: a budget is used up");
    w = world([issue(1, list, { labels: [] })]);
    await run(w);
    expect(w.st.decisions).toEqual([]);
  });

  it("does not decide when the run moved on between the read and the decision", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/approve")])]);
    w.st.inCheck = () => { w.st.records.set("r1", waitingRun("r1", { resumes: 1 })); };
    await run(w);
    expect(w.st.decisions).toEqual([]);
    expect(w.st.acts.some((a) => a.includes("moved on"))).toBe(true);
  });

  it("reports a decision that was not queued", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/approve")])]);
    w.st.decideResult = "the run is already queued or running";
    await run(w);
    expect(w.st.acts.some((a) => a.includes("was not resumed: the run is already queued or running"))).toBe(true);
  });

  it("takes nothing from a stopped or archived run, and reads nothing without approval deps", async () => {
    const w = world([issue(1, [ask(), say("11", "acct-ann", "/approve")])]);
    w.st.records.set("r1", waitingRun("r1", { status: "stopped" }));
    await run(w);
    expect(w.st.decisions).toEqual([]);
    w.st.records.set("r1", waitingRun());
    await run(w, { approvals: undefined });
    expect(w.st.decisions).toEqual([]);
  });
});
