import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLinearSource, parseLinearOptions } from "../plugins/linear/linear-plugin.mjs";
import { ConfigSchema } from "../src/config.js";
import { approvalWaitKey, answerWaitKey } from "../src/engine/runner.js";
import type { RunSummary } from "../src/engine/state.js";
import { JIRA_DENIED_TEXT, type JiraApprovalDeps } from "../src/queue/jira-approvals.js";
import { noteLock } from "../src/queue/jira-notes.js";
import { LINEAR_TRACKER, ignoredLine, trackerCommentRef, trackerMarker, type JiraPerson } from "../src/queue/jira-replies.js";
import { JiraPostLog, checkJira, type JiraCheckDeps, type JiraReplyDeps, type JiraRunRef } from "../src/queue/jira-watch.js";
import { disposeWorkSources, suppliedWorkSource, supplyWorkSource, type WorkSourceHandle } from "../src/work-sources/contract.js";
import { fakeLinear, fakeUuid, type FakeLinearComment, type FakeLinearIssue } from "./fixtures/fake-linear.js";

// One check of a Linear watcher (checkJira with the Linear tracker) over the real Linear plugin on the fake Linear endpoint, with a
// strict post log in a temporary folder. The accounts, the scheduler and the real watcher are in linear-watch-chain.test.ts.
const KEY = "fake-linear-key-for-tests";
const OWNER = "linear-check-test";
const OPTS = { token_secret: "linear-key", team: "ENG", api_url: "https://linear.example.invalid/graphql" };
const VIEWER = fakeUuid(6, 1);
const ANN = fakeUuid(6, 2);
const BOB = fakeUuid(6, 3);
const STRANGER = fakeUuid(6, 4);
const issue = (n: number, o: Partial<FakeLinearIssue> = {}): FakeLinearIssue => ({ number: n, title: `Task ${n}`, description: `Do thing ${n}`, state: "Todo", labels: ["factory"], ...o });
const cid = (n: number) => fakeUuid(2, 500 + n);
const say = (n: number, user: string, body: string, at = "2026-07-02T10:00:00.000Z"): FakeLinearComment => ({ id: cid(n), body, createdAt: at, user, userName: `name of ${user}` });
const foundry = (n: number, body: string): FakeLinearComment => ({ id: cid(n), body, createdAt: "2026-07-02T09:00:00.000Z", user: VIEWER });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "linear-check-"));
});
afterEach(() => {
  disposeWorkSources(OWNER);
  rmSync(dir, { recursive: true, force: true });
});

const askedMarker = (round = 0) => trackerMarker(LINEAR_TRACKER, "r1", "ENG-1", `needs_info-${round}`);
const approvalMarker = trackerMarker(LINEAR_TRACKER, "r1", "ENG-1", "approval-0");
const stoppedRun = (): RunSummary =>
  ({ runId: "r1", flow: "jira-story", status: "stopped", resumes: 0, history: [{ id: "ask_for_info", type: "claude", visit: 1, ok: true, output: "Which file?" }] }) as unknown as RunSummary;
const waitingRun = (): RunSummary =>
  ({ runId: "r1", flow: "jira-story", status: "waiting", resumes: 0, waiting: { stepId: "gate", message: "Push it?", since: "2026-01-01T00:00:00.000Z" }, history: [] }) as unknown as RunSummary;

function world(o: { issues?: FakeLinearIssue[]; wrap?: (h: WorkSourceHandle) => WorkSourceHandle; record?: RunSummary; status?: JiraRunRef["status"]; file?: string } = {}) {
  disposeWorkSources(OWNER);
  const fake = fakeLinear({ token: KEY, team: "ENG", viewerId: VIEWER, issues: o.issues ?? [issue(1)] });
  const source = createLinearSource(parseLinearOptions(OPTS), { token: () => KEY, fetch: fake.fetch });
  expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
  const handle = suppliedWorkSource("linear")!;
  const file = o.file ?? join(dir, "linear-posts.json");
  const st = {
    runs: [] as JiraRunRef[], records: new Map<string, RunSummary>(), locked: new Set<string>(), hold: undefined as string | undefined, alive: true,
    started: [] as { id: string; ticketId: number; ticket: string; task: string }[], acts: [] as string[], logged: [] as string[],
    /** Which Foundry accounts may approve, and which may answer. */
    may: new Map<string, boolean>([["u-ann", true]]),
    people: new Map<string, string>([[ANN, "u-ann"], [BOB, "u-bob"]]),
    answers: [] as Parameters<JiraReplyDeps["answer"]>[0][], decisions: [] as Parameters<JiraApprovalDeps["decide"]>[0][],
  };
  if (o.record) {
    st.records.set("r1", o.record);
    st.runs.push({ runId: "r1", ticketId: 1, watcherId: "w1", status: o.status ?? o.record.status, archived: false, interrupted: false, startedAt: "2026-01-01T00:00:00Z", updatedAt: "u1" });
  }
  const person = (userId: string): JiraPerson => ({ userId, name: userId, mayApprove: async () => st.may.get(userId) === true });
  const replies: JiraReplyDeps = {
    cursor: { value: 0 },
    person: (id) => (st.people.has(id) ? person(st.people.get(id)!) : undefined),
    mayAnswer: (_run, userId) => userId === "u-ann",
    answer: (a) => { st.answers.push(a); return "saved"; },
    replay: () => "queued",
    liveLog: async (_runId, line) => { st.logged.push(line); },
    logTail: async () => ({ size: st.logged.length, endsWithNewline: true }),
    searchLogLine: async (_runId, from, line) => {
      for (let i = from; i < st.logged.length; i++) if (st.logged[i] === line) return { found: true, at: i, read: 0 };
      return { found: false, next: st.logged.length, done: true, read: 0 };
    },
    noteCursor: {},
    noteLock: noteLock(),
  };
  const approvals: JiraApprovalDeps = {
    target: () => ({ owner: "u-owner", workspace: "default", repo: "acme/app", config: ConfigSchema.parse({ protected_branches: [] }) }),
    decide: (d) => { st.decisions.push(d); return "queued"; },
    cursor: { value: 0 },
  };
  const open = () => new JiraPostLog(file, "Linear post log", true);
  let n = 0;
  const deps = (over: Partial<JiraCheckDeps> = {}): JiraCheckDeps => ({
    tracker: LINEAR_TRACKER,
    source: o.wrap ? o.wrap(handle) : handle, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick: 5,
    runs: () => ({ runs: st.runs, unreadable: 0 }), getRun: (id) => st.records.get(id), isLocked: (k) => st.locked.has(k), holdReason: () => st.hold,
    start: (x) => {
      const id = `run-${++n}`;
      st.started.push({ id, ...x });
      st.runs.push({ runId: id, watcherId: "w1", ticketId: x.ticketId, status: "queued", archived: false, interrupted: false });
      return id;
    },
    posts: open(), seen: new Map(), retry: new Map(), readRetry: new Map(), discovery: {},
    act: (m) => st.acts.push(m), actOnce: (m) => { if (!st.acts.includes(m)) st.acts.push(m); },
    runLink: () => undefined, alive: () => st.alive, now: () => Date.now(),
    ...over,
  });
  const mine = (text: string) => fake.issues[0]!.comments?.filter((c) => c.user === VIEWER && c.body.includes(text)) ?? [];
  return { fake, handle, st, deps, open, file, replies, approvals, mine };
}

describe("starting runs", () => {
  it("starts one run per labelled open issue, with the lock key and the text, and never a second one", async () => {
    const w = world({ issues: [issue(1), issue(2, { labels: ["other"] }), issue(3, { labels: ["factory", "wontdo"] }), issue(4), issue(5, { state: "Done" })] });
    w.st.locked.add("acme/app#linear:4");
    const d = w.deps({ excludeLabels: ["wontdo"] });
    await checkJira(d);
    expect(w.st.started.map((s) => s.ticketId)).toEqual([1]);
    expect(w.st.started[0]).toMatchObject({ ticket: "ENG-1" });
    expect(w.st.started[0]!.task.startsWith("# ENG-1: Task 1\n")).toBe(true);
    expect(w.st.acts).toContain("Linear ENG-1 → run run-1");
    await checkJira(d);
    expect(w.st.started).toHaveLength(1);
  });

  it("lists by the assignee when the watcher has one", async () => {
    const w = world({ issues: [issue(1, { labels: [], assignee: ANN }), issue(2, { labels: ["factory"] })] });
    await checkJira(w.deps({ trigger: `assignee:${ANN}` }));
    expect(w.st.started.map((s) => s.ticketId)).toEqual([1]);
  });
});

describe("posts", () => {
  it("posts the start once with the linear marker, moves the issue, and does not post again after the post log is lost", async () => {
    const w = world({ record: { runId: "r1", flow: "jira-story", status: "running", history: [] } as unknown as RunSummary });
    await checkJira(w.deps({ transitions: { started: "In Progress" } }));
    const posted = w.mine("post=started");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("<!-- claude-factory run=r1 linear=ENG-1 post=started -->");
    expect(posted[0]!.body).toContain("started work on this issue");
    expect(w.fake.issues[0]!.state).toBe("In Progress");
    // the post log is lost: the marker on the issue is found, so nothing is posted twice
    rmSync(w.file);
    await checkJira(w.deps({ posts: new JiraPostLog(w.file, "Linear post log", true) }));
    expect(w.mine("post=started")).toHaveLength(1);
  });

  it("does not post twice when the answer of a post was lost", async () => {
    let lost = false;
    const w = world({
      record: { runId: "r1", flow: "jira-story", status: "running", history: [] } as unknown as RunSummary,
      wrap: (h) => ({ ...h, postComment: async (id, body) => { const r = await h.postComment(id, body); if (!lost) { lost = true; throw new Error("connection lost"); } return r; } }),
    });
    await checkJira(w.deps());
    expect(w.st.acts.some((a) => a.includes("could not be delivered"))).toBe(true);
    expect(w.mine("post=started")).toHaveLength(1);
    await checkJira(w.deps({ retry: new Map() }));
    expect(w.mine("post=started")).toHaveLength(1);
  });

  it("writes nothing for a check that was given up", async () => {
    const w = world({ record: { runId: "r1", flow: "jira-story", status: "running", history: [] } as unknown as RunSummary });
    w.st.alive = false;
    await checkJira(w.deps());
    expect(w.mine("post=")).toHaveLength(0);
    expect(w.st.started).toHaveLength(0);
  });
});

describe("replies", () => {
  const issues = () => [issue(1, { comments: [foundry(1, `questions\n${askedMarker()}`), say(2, ANN, "use file B"), say(3, STRANGER, "secret words of a stranger"), say(4, BOB, "bob's words")] })];

  it("answers with the owner's comment, and notes the unmapped and the not-owner comment by their UUID, without their text", async () => {
    const w = world({ issues: issues(), record: stoppedRun() });
    await checkJira(w.deps({ replies: w.replies }));
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]).toMatchObject({ runId: "r1", ticketId: 1, by: "u-ann", comments: [trackerCommentRef(LINEAR_TRACKER, 1, cid(2))], waitKey: answerWaitKey(stoppedRun()) });
    expect(w.st.answers[0]!.text).toContain("Comment by u-ann (Linear):\nuse file B");
    expect(w.st.logged.filter((l) => l === ignoredLine("unmapped", cid(3), LINEAR_TRACKER))).toHaveLength(1);
    expect(w.st.logged.filter((l) => l === ignoredLine("not-owner", cid(4), LINEAR_TRACKER))).toHaveLength(1);
    expect(w.st.logged.join("\n")).not.toContain("secret words");
    expect(w.st.logged[0]).toBe(`· Linear: a comment by a person who is not mapped to a Foundry account was ignored (comment ${cid(3)})`);
  });

  it("does not take the answer of a mapped owner whose right to answer is refused, and notes it as not the owner's", async () => {
    const w = world({ issues: [issue(1, { comments: [foundry(1, `questions\n${askedMarker()}`), say(2, ANN, "use file B")] })], record: stoppedRun() });
    const replies = { ...w.replies, mayAnswer: async () => false };
    await checkJira(w.deps({ replies }));
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toEqual([ignoredLine("not-owner", cid(2), LINEAR_TRACKER)]);
  });

  it("notes an ignored comment once over two checks and after a restart of the post log", async () => {
    const w = world({ issues: [issue(1, { comments: [foundry(1, `questions\n${askedMarker()}`), say(3, STRANGER, "hello")] })], record: stoppedRun() });
    await checkJira(w.deps({ replies: w.replies }));
    await checkJira(w.deps({ replies: w.replies }));
    await checkJira(w.deps({ replies: w.replies, posts: w.open() }));
    expect(w.st.logged).toEqual([ignoredLine("unmapped", cid(3), LINEAR_TRACKER)]);
    expect(w.st.answers).toEqual([]);
  });
});

describe("approvals", () => {
  const ask = () => foundry(1, `waits\n${approvalMarker}`);
  const deps = (w: ReturnType<typeof world>) => ({ replies: w.replies, approvals: w.approvals });

  it("decides once, bound to the wait, for a mapped person who may approve", async () => {
    const w = world({ issues: [issue(1, { comments: [ask(), say(2, ANN, "/approve ok")] })], record: waitingRun() });
    await checkJira(w.deps(deps(w)));
    expect(w.st.decisions).toEqual([{ runId: "r1", ticketId: 1, decision: { approved: true, by: "u-ann", note: "ok", wait: approvalWaitKey(waitingRun())! } }]);
  });

  it("answers a command of a mapped person who may not approve with one comment, however often it is checked", async () => {
    const w = world({ issues: [issue(1, { comments: [ask(), say(2, BOB, "/approve"), say(3, ANN, "/approve fine")] })], record: waitingRun() });
    for (let i = 0; i < 3; i++) await checkJira(w.deps(deps(w)));
    expect(w.mine("post=denied-")).toHaveLength(1);
    expect(w.mine("post=denied-")[0]!.body).toContain(JIRA_DENIED_TEXT);
    expect(w.mine("post=denied-")[0]!.body).toContain(trackerMarker(LINEAR_TRACKER, "r1", "ENG-1", `denied-${cid(2)}`));
    expect(w.st.decisions.length).toBeGreaterThan(0);
    expect(w.st.decisions.every((x) => x.decision.by === "u-ann")).toBe(true);
  });

  it("never counts a person without the right, and a command by a person who is not mapped is noted once, also after a restart", async () => {
    const w = world({ issues: [issue(1, { comments: [ask(), say(2, STRANGER, "/approve"), say(3, BOB, "/approve")] })], record: waitingRun() });
    await checkJira(w.deps(deps(w)));
    await checkJira(w.deps({ ...deps(w), posts: w.open() })); // a restart: the same file
    await checkJira(w.deps({ ...deps(w), posts: w.open() }));
    expect(w.st.decisions).toEqual([]);
    expect(w.st.logged.filter((l) => l === ignoredLine("unmapped", cid(2), LINEAR_TRACKER))).toHaveLength(1);
    expect(w.mine("post=denied-")).toHaveLength(1);
  });

  it("asks for the approval once with the Linear words", async () => {
    const w = world({ issues: [issue(1)], record: waitingRun() });
    await checkJira(w.deps(deps(w)));
    await checkJira(w.deps(deps(w)));
    const said = w.mine("post=approval-0");
    expect(said).toHaveLength(1);
    expect(said[0]!.body).toContain("on this issue");
    expect(said[0]!.body).toContain("whose Linear user is mapped");
  });
});

describe("a post log that cannot be read", () => {
  it("stops every phase, says so once, and keeps the bytes of the file", async () => {
    const file = join(dir, "broken.json");
    const bytes = "{ this is not a post log";
    writeFileSync(file, bytes);
    const w = world({ file, issues: [issue(1, { comments: [foundry(1, `waits\n${approvalMarker}`), say(2, ANN, "/approve")] })], record: waitingRun() });
    const posts = w.open();
    expect(posts.blocked).toBe(true);
    const d = w.deps({ replies: w.replies, approvals: w.approvals, posts });
    await checkJira(d);
    await checkJira(d);
    expect(w.fake.issues[0]!.comments).toHaveLength(2); // the two comments it had: nothing was posted
    expect(w.fake.issues[0]!.state).toBe("Todo");
    expect(w.st.started).toEqual([]);
    expect(w.st.answers).toEqual([]);
    expect(w.st.decisions).toEqual([]);
    expect(w.st.logged).toEqual([]);
    expect(w.st.acts.filter((a) => a.startsWith("Linear: ") && a.includes("nothing is posted"))).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });
});

describe("a read that fails", () => {
  it("backs off the issue, and starts the others", async () => {
    const w = world({
      issues: [issue(1), issue(2)],
      wrap: (h) => ({ ...h, read: async (id) => { if (id === 1) throw new Error("read failed"); return h.read(id); } }),
    });
    const d = w.deps();
    await expect(checkJira(d)).rejects.toThrow("1 Linear issue could not be read");
    expect(w.st.started.map((s) => s.ticketId)).toEqual([2]);
    expect(d.readRetry.has(1)).toBe(true);
  });
});
