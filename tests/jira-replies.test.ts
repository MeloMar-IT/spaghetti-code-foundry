import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { ConfigSchema } from "../src/config.js";
import { AnswerRefused, answerWaitKey, saveAnswer } from "../src/engine/runner.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import {
  compareJiraIds, ignoredLine, ignoredSince, jiraAnswerBy, jiraAnswerText, jiraCommentOrder, jiraCommentRef, pendingRef, questionRound, repliesAfter,
  type JiraPerson,
} from "../src/queue/jira-replies.js";
import { JIRA_REPLY_READS_PER_CHECK, JiraPostLog, checkJira, jiraMarker, type JiraCheckDeps, type JiraReplyDeps, type JiraRunRef } from "../src/queue/jira-watch.js";
import { JIRA_NOTE_BYTES_PER_CHECK, noteLock } from "../src/queue/jira-notes.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { disposeWorkSources, suppliedWorkSource, supplyWorkSource, type WorkComment, type WorkSourceHandle } from "../src/work-sources/contract.js";
import { fakeJira, type FakeComment, type FakeIssue } from "./fixtures/fake-jira.js";

const SITE = "https://example.invalid";
const OPTS = { site: SITE, email: "bot@example.invalid", token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" };
const OWNER = "jira-replies-test";
const MARKER = jiraMarker("r1", "PROJ-1", "needs_info-0");
const ANN: JiraPerson = { userId: "u-ann", name: "Ann", mayApprove: async () => false };

const c = (id: string, body: string, over: Partial<WorkComment> = {}): WorkComment => ({ id, author: "x", body, createdAt: "2026-01-02T10:00:00.000Z", mine: false, ...over });
const asked = (id = "10", over: Partial<WorkComment> = {}) => c(id, `questions\n${MARKER}`, { mine: true, createdAt: "2026-01-02T09:00:00.000Z", ...over });

describe("repliesAfter", () => {
  it("takes only the comments after the questions comment, and none without one", () => {
    const list = [c("9", "before", { createdAt: "2026-01-02T08:00:00.000Z" }), asked(), c("11", "after")];
    expect(repliesAfter(list, MARKER).map((x) => x.id)).toEqual(["11"]);
    expect(repliesAfter([c("11", "after")], MARKER)).toEqual([]);
  });

  it("orders by time, then by the number of the id", () => {
    const at = "2026-01-02T09:00:00.000Z";
    const list = [c("1000", "same time, larger id", { createdAt: at }), asked("999", { createdAt: at }), c("998", "same time, smaller id", { createdAt: at })];
    expect(repliesAfter(list, MARKER).map((x) => x.id)).toEqual(["1000"]);
    expect(compareJiraIds("999", "1000")).toBeLessThan(0);
    expect(jiraCommentOrder(c("2", "a"), c("10", "b"))).toBeLessThan(0);
  });

  it("drops our own comments, Foundry markers and /overrule, and keeps /defaults and a quoted /overrule", () => {
    const list = [
      asked(),
      c("11", "ours", { mine: true }),
      c("12", "copy <!-- claude-factory run=r1 -->"),
      c("13", "<!-- spaghetti-code-foundry x -->"),
      c("14", "/overrule Q1 PostgreSQL"),
      c("15", "/overrule nonsense"),
      c("16", "/defaults"),
      c("17", "> /overrule Q1 x\nreal answer"),
    ];
    expect(repliesAfter(list, MARKER).map((x) => x.id)).toEqual(["16", "17"]);
  });
});

describe("the small decisions", () => {
  const run = (over: Partial<RunSummary> = {}) =>
    ({ runId: "r1", status: "stopped", resumes: 2, finishedAt: "2026-01-01T00:01:00.000Z", history: [{ id: "ask_for_info", ok: true, visit: 1, type: "shell", output: "" }], ...over }) as unknown as RunSummary;

  it("knows the round of a run that waits, and of no other", () => {
    expect(questionRound(run())).toBe(2);
    expect(questionRound(run({ status: "running" }))).toBeUndefined();
    expect(questionRound(run({ status: "failed" }))).toBeUndefined();
    expect(questionRound(run({ history: [{ id: "plan", ok: true, visit: 1, type: "claude", output: "" }] }))).toBeUndefined();
  });

  it("replaces NUL in the text and cuts who answered", () => {
    expect(jiraAnswerText([{ comment: c("1", "a\u0000b"), person: ANN }])).toBe("Comment by Ann (Jira):\na\uFFFDb");
    expect(jiraAnswerBy([{ person: ANN }, { person: ANN }])).toBe("u-ann");
    expect(jiraAnswerBy([{ person: { ...ANN, userId: "x".repeat(300) } }])).toHaveLength(200);
  });

  it("calls an answer pending only when it was saved for the current round and names a comment of this ticket", () => {
    // run(): resumes 2, stopped at 00:01. The rounds are compared as text, never by the clock.
    const round = "2@2026-01-01T00:01:00.000Z";
    const answers = (r: string | undefined, comments: string[], at = "2025-12-31T23:00:00.000Z") => [{ at, text: "t", by: "u", comments, ...(r === undefined ? {} : { round: r }) }];
    expect(pendingRef(run({ answers: answers(round, ["jira#1:5"]) }), 1)).toBe("jira#1:5");
    expect(pendingRef(run({ answers: answers(round, ["jira#1:5"], "2026-01-02T00:00:00.000Z") }), 1)).toBe("jira#1:5");
    expect(pendingRef(run({ answers: answers("1@2026-01-01T00:01:00.000Z", ["jira#1:5"]) }), 1)).toBeUndefined();
    expect(pendingRef(run({ answers: answers(round, ["jira#2:5"]) }), 1)).toBeUndefined();
    expect(pendingRef(run({ answers: answers(round, []) }), 1)).toBeUndefined();
    expect(pendingRef(run({ answers: answers(undefined, ["jira#1:5"]) }), 1)).toBeUndefined();
    expect(pendingRef(run(), 1)).toBeUndefined();
  });

  it("compares the ignored ids as numbers", () => {
    const list = [c("999", "a"), c("1000", "b"), c("abc", "c")];
    expect(ignoredSince(list, undefined).map((x) => x.id)).toEqual(["999", "1000"]);
    expect(ignoredSince(list, "999").map((x) => x.id)).toEqual(["1000"]);
    expect(ignoredSince(list, "1000")).toEqual([]);
  });
});

describe("saving an answer for a round", () => {
  let tmp: string;
  let runsDir: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "jira-replies-"));
    runsDir = join(tmp, "runs");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const plant = (runId = "r1", over: Record<string, unknown> = {}): RunSummary => {
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const s = {
      runId, flow: "jira-story", flowDef: { name: "jira-story", steps: [{ id: "pull_ticket" }, { id: "plan" }, { id: "ask_for_info" }] }, task: "# PROJ-1: t\n",
      vars: { github_repo: "acme/app", jira_issue: "1", ticket: "PROJ-1" }, repo: tmp, status: "stopped", runDir, source: "watcher w1 jira #1",
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", totalCostUsd: 0, resumes: 1,
      history: [{ id: "ask_for_info", type: "shell", visit: 1, ok: true, output: "Which file?" }], state: { next: "pull_ticket", steps: {}, visits: {} }, ...over,
    } as unknown as RunSummary;
    saveRun(s);
    return s;
  };
  const scheduler = () => {
    const s = new Scheduler({ runsDir, config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 1 }) });
    s.drain();
    return s;
  };

  it("saves with the key of the round, and refuses a key of another round without touching run.json", () => {
    const s = plant();
    const bytes = readFileSync(join(s.runDir, "run.json"));
    expect(() => saveAnswer(runsDir, "r1", "x", "u", ["jira#1:5"], "0@2026-01-01T00:01:00.000Z")).toThrow(AnswerRefused);
    try {
      saveAnswer(runsDir, "r1", "x", "u", ["jira#1:5"], "1@later");
    } catch (e) {
      expect((e as AnswerRefused).kind).toBe("state");
    }
    expect(readFileSync(join(s.runDir, "run.json")).equals(bytes)).toBe(true);
    saveAnswer(runsDir, "r1", "x", "u", ["jira#1:5"], answerWaitKey(s));
    expect(loadRun(runsDir, "r1")?.answers?.[0]?.comments).toEqual(["jira#1:5"]);
  });

  it("refuses NUL in the text, in who answered and in a comment reference, and queues nothing", () => {
    plant();
    const sch = scheduler();
    try {
      for (const args of [["a\u0000", "u", ["jira#1:5"]], ["a", "u\u0000", ["jira#1:5"]], ["a", "u", ["jira#1:5\u0000"]]] as const) {
        let kind: string | undefined;
        try {
          sch.answer("r1", args[0], args[1], {}, [...args[2]]);
        } catch (e) {
          kind = e instanceof AnswerRefused ? e.kind : undefined;
        }
        expect(kind).toBe("text");
      }
      expect(sch.queue().pending).toHaveLength(0);
      expect(loadRun(runsDir, "r1")?.answers).toBeUndefined();
    } finally {
      sch.close();
    }
  });

  it("queues a replay only in the round, and only for the answer of that reply", () => {
    const s = plant("r1", { answers: [{ at: "2026-01-01T00:02:00.000Z", text: "t", by: "u", comments: ["jira#1:5"], round: "1@2026-01-01T00:01:00.000Z" }] });
    const sch = scheduler();
    try {
      const key = answerWaitKey(s);
      expect(sch.resumeAnswered("r1", "0@old", "jira#1:5")).toMatch(/went on/);
      expect(sch.resumeAnswered("r1", key, "jira#1:6")).toMatch(/not the one/);
      expect(sch.queue().pending).toHaveLength(0);
      expect(sch.resumeAnswered("r1", key, "jira#1:5")).toBe("queued");
      expect(sch.queue().pending.map((p) => p.runId)).toEqual(["r1"]);
      expect(sch.resumeAnswered("r1", key, "jira#1:5")).toMatch(/already queued/);
    } finally {
      sch.close();
    }
  });

  it("does not replay when the run stopped again at a newer round, or the answer belongs to another round", () => {
    plant("r1", { resumes: 2, finishedAt: "2026-01-01T00:05:00.000Z", answers: [{ at: "2026-01-01T00:02:00.000Z", text: "t", by: "u", comments: ["jira#1:5"], round: "1@2026-01-01T00:01:00.000Z" }] });
    const sch = scheduler();
    try {
      expect(sch.resumeAnswered("r1", "1@2026-01-01T00:01:00.000Z", "jira#1:5")).toMatch(/went on/);
      expect(sch.resumeAnswered("r1", "2@2026-01-01T00:05:00.000Z", "jira#1:5")).toMatch(/not the one/); // saved for round 1
      expect(sch.queue().pending).toHaveLength(0);
    } finally {
      sch.close();
    }
  });

  it("keeps the answer and queues nothing when the queue file cannot be written, and queues the resume once it can", () => {
    // a real queue file: a folder where the temporary file goes makes the write fail
    const queueFile = join(tmp, "queue.json");
    const s = plant("r1", { answers: [{ at: "2026-01-01T00:02:00.000Z", text: "t", by: "u", comments: ["jira#1:5"], round: "1@2026-01-01T00:01:00.000Z" }] });
    const sch = new Scheduler({ runsDir, queueFile, config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 1 }) });
    sch.drain();
    const key = answerWaitKey(s);
    try {
      mkdirSync(`${queueFile}.tmp`, { recursive: true });
      expect(() => sch.resumeAnswered("r1", key, "jira#1:5")).toThrow();
      expect(sch.queue().pending).toHaveLength(0);
      expect(loadRun(runsDir, "r1")?.answers).toHaveLength(1); // the saved answer stays
      rmdirSync(`${queueFile}.tmp`);
      expect(sch.resumeAnswered("r1", key, "jira#1:5")).toBe("queued");
      expect(sch.queue().pending.map((p) => p.runId)).toEqual(["r1"]);
    } finally {
      sch.close();
    }
  });

  it("puts run.json back as it was when the answer cannot be queued", () => {
    const queueFile = join(tmp, "queue-answer.json");
    const s = plant("r1");
    const before = readFileSync(join(s.runDir, "run.json"));
    const sch = new Scheduler({ runsDir, queueFile, config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 1 }) });
    sch.drain();
    try {
      mkdirSync(`${queueFile}.tmp`, { recursive: true });
      expect(() => sch.answer("r1", "more", "u-ann", {}, ["jira#1:9"], answerWaitKey(s))).toThrow();
      expect(readFileSync(join(s.runDir, "run.json")).equals(before)).toBe(true);
      rmdirSync(`${queueFile}.tmp`);
    } finally {
      sch.close();
    }
  });
});

describe("the reply phase of a check", () => {
  let dir: string;
  let fake: ReturnType<typeof fakeJira>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jira-reply-phase-"));
  });
  afterEach(() => {
    disposeWorkSources(OWNER);
    rmSync(dir, { recursive: true, force: true });
  });

  const issue = (n: number, comments: FakeComment[] = []): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", comments });
  const q = (id: string, ticket = 1, runId = "r1"): FakeComment => ({ id, accountId: "acct-me", displayName: "Foundry", body: `questions\n${jiraMarker(runId, `PROJ-${ticket}`, "needs_info-0")}`, created: "2026-01-02T09:00:00.000+0000" });
  const reply = (id: string, who: string, body: string): FakeComment => ({ id, accountId: who, displayName: `name of ${who}`, body, created: "2026-01-02T10:00:00.000+0000" });
  const stoppedRun = (runId: string, over: Partial<RunSummary> = {}): RunSummary =>
    ({ runId, flow: "jira-story", status: "stopped", resumes: 0, finishedAt: "2026-01-01T00:01:00.000Z", history: [{ id: "ask_for_info", type: "shell", visit: 1, ok: true, output: "Which file?" }], ...over }) as unknown as RunSummary;

  function world(issues: FakeIssue[], runs: { runId: string; ticketId: number }[] = [{ runId: "r1", ticketId: 1 }]) {
    disposeWorkSources(OWNER); // one world at a time: the name "jira" is taken by the last one
    fake = fakeJira({ site: SITE, email: OPTS.email, token: "placeholder-credential-0001", issues });
    const source = createJiraSource(parseJiraOptions(OPTS), { token: () => "placeholder-credential-0001", fetch: fake.fetch });
    expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
    const refs: JiraRunRef[] = runs.map((r) => ({ ...r, watcherId: "w1", status: "stopped", archived: false, interrupted: false, startedAt: "2026-01-01T00:00:00Z", updatedAt: "u1" }));
    const st = {
      records: new Map<string, RunSummary>(runs.map((r) => [r.runId, stoppedRun(r.runId)])),
      locked: new Set<string>(), hold: undefined as string | undefined, unreadable: 0,
      people: new Map<string, JiraPerson | "throw">([["acct-ann", ANN]]),
      logged: [] as { runId: string; line: string }[], failLog: false, answers: [] as Parameters<JiraReplyDeps["answer"]>[0][], replays: [] as Parameters<JiraReplyDeps["replay"]>[0][],
      answerResult: "saved" as ReturnType<JiraReplyDeps["answer"]>, replayResult: "queued", acts: [] as string[], reads: 0, onAnswer: undefined as undefined | (() => void),
      /** The Foundry accounts that may answer the runs (the owners); undefined: every account. */
      owners: undefined as undefined | Set<string>,
      /** When set, the answer is refused "too long" for a text longer than this. */
      maxLength: undefined as undefined | number,
      /** The bytes the next search of a note log reports as read (once); the check's budget pays for them. */
      firstSearchRead: 0,
    };
    const replies: JiraReplyDeps = {
      cursor: { value: 0 },
      person: (id) => {
        const p = st.people.get(id);
        if (p === "throw") throw new Error("accounts cannot be read");
        return p;
      },
      mayAnswer: (_runId, userId) => st.owners === undefined || st.owners.has(userId),
      answer: (o) => {
        st.answers.push(o);
        st.onAnswer?.();
        if (st.maxLength !== undefined && o.text.length > st.maxLength) return "too long";
        return st.answerResult;
      },
      replay: (o) => {
        st.replays.push(o);
        return st.replayResult;
      },
      liveLog: async (runId, line) => {
        if (st.failLog) throw new Error("disk full");
        st.logged.push({ runId, line });
      },
      // the offset is the index of the line in the run's log (the real one is a byte offset)
      logTail: async (runId) => ({ size: st.logged.filter((x) => x.runId === runId).length, endsWithNewline: true }),
      searchLogLine: async (runId, from, line) => {
        const read = st.firstSearchRead;
        st.firstSearchRead = 0;
        const own = st.logged.filter((x) => x.runId === runId);
        for (let i = from; i < own.length; i++) if (own[i]!.line === line) return { found: true, at: i, read };
        return { found: false, next: own.length, done: true, read };
      },
      noteCursor: {},
      noteLock: noteLock(),
    };
    const posts = new JiraPostLog(join(dir, "posts.json"));
    const handle = suppliedWorkSource("jira")!;
    const source2: WorkSourceHandle = { ...handle, read: (id: number) => { st.reads++; return handle.read(id); } };
    const deps = (over: Partial<JiraCheckDeps> = {}): JiraCheckDeps => ({
      source: source2, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick: 5,
      runs: () => ({ runs: refs, unreadable: st.unreadable }), getRun: (id) => st.records.get(id), isLocked: (k) => st.locked.has(k), holdReason: () => st.hold,
      start: () => { throw new Error("no start in this test"); },
      posts, seen: new Map(), retry: new Map(), readRetry: new Map(), discovery: {},
      act: (m) => st.acts.push(m), actOnce: (m) => { if (!st.acts.includes(m)) st.acts.push(m); },
      runLink: () => undefined, alive: () => true, now: () => Date.now(), replies, ...over,
    });
    // the questions are posted already: the post phase has nothing to read
    for (const r of runs) for (const k of ["started", "needs_info-0"]) posts.add(r.runId, k);
    return { st, deps, posts, refs, comments: (i = 0) => fake.issues[i]!.comments! };
  }

  it("hands a mapped reply to answer once, with its comment reference and the wait key", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "use file B")])]);
    await checkJira(w.deps());
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]).toMatchObject({ runId: "r1", ticketId: 1, comments: [jiraCommentRef(1, "11")], by: "u-ann", waitKey: answerWaitKey(stoppedRun("r1")) });
    expect(w.st.answers[0]!.text).toBe("Comment by Ann (Jira):\nuse file B");
    expect(w.st.logged).toEqual([]);
  });

  it("takes no reply that is before the questions comment, a Foundry comment or an /overrule", async () => {
    const early = reply("5", "acct-ann", "too early");
    early.created = "2026-01-02T08:00:00.000+0000";
    const w = world([issue(1, [early, q("10"), reply("11", "acct-ann", "/overrule Q1 x"), reply("12", "acct-ann", "<!-- claude-factory run=r1 -->")])]);
    await checkJira(w.deps());
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toEqual([]);
  });

  it("passes /defaults on as the answer", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "/defaults")])]);
    await checkJira(w.deps());
    expect(w.st.answers[0]!.text).toContain("/defaults");
  });

  it("notes an unmapped comment once, without its text, also over several checks and after a restart; a new one adds one line", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "secret words here")])]);
    await checkJira(w.deps());
    await checkJira(w.deps());
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toEqual([{ runId: "r1", line: ignoredLine("unmapped", "11") }]);
    expect(JSON.stringify(w.st.logged)).not.toContain("secret");
    // a restart: a new post log over the same file
    const again = new JiraPostLog(join(dir, "posts.json"));
    await checkJira(w.deps({ posts: again }));
    expect(w.st.logged).toHaveLength(1);
    w.comments().push(reply("12", "acct-stranger", "again"));
    await checkJira(w.deps({ posts: again }));
    expect(w.st.logged).toHaveLength(2);
    // the comment that was the watermark is deleted: nothing is repeated
    w.comments().splice(w.comments().findIndex((x) => x.id === "12"), 1);
    await checkJira(w.deps());
    expect(w.st.logged).toHaveLength(2);
  });

  it("keeps the record of a note whose write failed, and writes the line once at a later check", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    w.st.failLog = true;
    await checkJira(w.deps());
    expect(w.st.logged).toEqual([]);
    expect(w.posts.keys("r1")).toContain("ignored:11");
    expect(w.posts.keys("r1").some((k) => k.startsWith("note:11:unmapped:"))).toBe(true);
    w.st.failLog = false;
    await checkJira(w.deps());
    expect(w.st.logged).toEqual([{ runId: "r1", line: ignoredLine("unmapped", "11") }]);
    expect(w.posts.keys("r1").some((k) => k.startsWith("note:"))).toBe(false);
    await checkJira(w.deps());
    expect(w.st.logged).toHaveLength(1);
  });

  it("writes one line when the record was not saved at the first check and the process restarted", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    const spy = vi.spyOn(w.posts, "replaceAsync").mockResolvedValueOnce("failed");
    await checkJira(w.deps());
    spy.mockRestore();
    expect(w.st.logged).toEqual([]);
    expect(w.posts.keys("r1")).not.toContain("ignored:11");
    // a restart: the commenter is mapped now but may not answer, so the fixed line differs; the record decides
    w.st.people.set("acct-stranger", ANN);
    w.st.owners = new Set(["u-other"]);
    const again = new JiraPostLog(join(dir, "posts.json"));
    await checkJira(w.deps({ posts: again }));
    expect(w.st.logged).toEqual([{ runId: "r1", line: ignoredLine("not-owner", "11") }]);
    expect(again.keys("r1")).toContain("ignored:11");
  });

  it("a crash between the record and the line writes the note once after the restart", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    w.st.failLog = true;
    await checkJira(w.deps());
    expect(w.st.logged).toEqual([]);
    expect(w.posts.keys("r1").some((k) => k.startsWith("note:11:unmapped:"))).toBe(true);
    // a restart, the log works again: the record is read from the file
    w.st.failLog = false;
    const again = new JiraPostLog(join(dir, "posts.json"));
    await checkJira(w.deps({ posts: again }));
    expect(w.st.logged).toEqual([{ runId: "r1", line: ignoredLine("unmapped", "11") }]);
    expect(again.keys("r1").some((k) => k.startsWith("note:"))).toBe(false);
    await checkJira(w.deps({ posts: again }));
    expect(w.st.logged).toHaveLength(1);
  });

  it("a crash after the line, before the record is cleared, writes no second line", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    const real = w.posts.replaceAsync.bind(w.posts);
    const spy = vi.spyOn(w.posts, "replaceAsync").mockImplementationOnce(real).mockResolvedValueOnce("failed");
    await checkJira(w.deps());
    spy.mockRestore();
    expect(w.st.logged).toHaveLength(1);
    expect(w.posts.keys("r1").some((k) => k.startsWith("note:11:unmapped:"))).toBe(true);
    const again = new JiraPostLog(join(dir, "posts.json"));
    await checkJira(w.deps({ posts: again }));
    expect(w.st.logged).toHaveLength(1);
    expect(again.keys("r1").some((k) => k.startsWith("note:"))).toBe(false);
  });

  it("resolves a pending record over a long log", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    const real = w.posts.replaceAsync.bind(w.posts);
    const spy = vi.spyOn(w.posts, "replaceAsync").mockImplementationOnce(real).mockResolvedValueOnce("failed");
    await checkJira(w.deps());
    spy.mockRestore();
    for (let i = 0; i < 3000; i++) w.st.logged.push({ runId: "r1", line: `· other line ${i}` });
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", "11"))).toHaveLength(1);
  });

  it("a note whose write failed is written once after the owner's answer, the run's end and a restart", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x"), reply("12", "acct-ann", "use B")])]);
    w.st.failLog = true;
    await checkJira(w.deps());
    expect(w.st.answers).toHaveLength(1); // the answer is not held back by the note
    expect(w.posts.keys("r1").some((k) => k.startsWith("note:11:unmapped:"))).toBe(true);
    // the run finishes: it is no longer waiting, but its note is still owed
    w.refs[0]!.status = "done";
    w.st.failLog = false;
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", "11"))).toHaveLength(1);
    expect(new JiraPostLog(join(dir, "posts.json")).keys("r1").some((k) => k.startsWith("note:"))).toBe(false);
  });

  it("a full post log never blocks the owner's answer", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x"), reply("12", "acct-ann", "use B")])]);
    const full = ["started", "needs_info-0", ...Array.from({ length: 98 }, (_, i) => `plan-${i + 1}`)];
    writeFileSync(join(dir, "posts.json"), JSON.stringify({ version: 1, runs: { r1: full } }));
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "12")]);
    expect(w.st.acts.filter((a) => a.includes("may be missing"))).toHaveLength(1);
  });

  it("a legacy 100-key log followed by an ignored and a valid reply logs the note once and saves the answer", async () => {
    // the comments are newer than every rejected id (the rejected ids are a mark: comments below it are not taken)
    const w = world([issue(1, [q("10"), reply("300", "acct-stranger", "x"), reply("301", "acct-ann", "use B")])]);
    const legacy = ["started", "needs_info-0", ...Array.from({ length: 98 }, (_, i) => `rejected:${100 + i}`)];
    writeFileSync(join(dir, "posts.json"), JSON.stringify({ version: 1, runs: { r1: legacy } }));
    const posts = new JiraPostLog(join(dir, "posts.json"));
    await checkJira(w.deps({ posts }));
    expect(w.st.logged).toEqual([{ runId: "r1", line: ignoredLine("unmapped", "300") }]);
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "301")]);
  });

  it("does not take a comment below a rejected reply (a rejected id is a mark)", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "use B")])]);
    writeFileSync(join(dir, "posts.json"), JSON.stringify({ version: 1, runs: { r1: ["started", "needs_info-0", "rejected:150"] } }));
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toEqual([]);
  });

  it("reads a log of the #2062 build (one mark key): the old long replies are not offered again, a short one is the answer", async () => {
    const long = Array.from({ length: 150 }, (_, i) => reply(String(11 + i), "acct-ann", "x".repeat(20)));
    const w = world([issue(1, [q("10"), ...long, reply("200", "acct-ann", "short")])]);
    w.st.maxLength = 100;
    writeFileSync(join(dir, "posts.json"), JSON.stringify({ version: 1, runs: { r1: ["started", "needs_info-0", "rejected:160"] } }));
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "200")]);
  });

  it("writes a pending note after the ticket lost its trigger label", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    w.st.failLog = true;
    await checkJira(w.deps());
    expect(w.posts.keys("r1").some((k) => k.startsWith("note:11:unmapped:"))).toBe(true);
    fake.issues[0]!.labels = [];
    w.st.failLog = false;
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", "11"))).toHaveLength(1);
  });

  it("does not write a comment's note again after the live log has grown past any tail", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    await checkJira(w.deps());
    expect(w.st.logged).toHaveLength(1);
    // the live log grows a lot before the restart: the record in the post log still holds
    for (let i = 0; i < 3000; i++) w.st.logged.push({ runId: "r1", line: `· other line ${i}` });
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", "11"))).toHaveLength(1);
  });

  it("remap: an unmapped comment 11, a too-long comment 12 rejected, then 11's author is mapped: the next check answers with comment 11", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-bob", "short"), reply("12", "acct-ann", "x".repeat(50))])]);
    w.st.maxLength = 20;
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toEqual(expect.arrayContaining(["rejected:12", "rejected:format-exact"]));
    expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", "11"))).toHaveLength(1);
    w.st.people.set("acct-bob", { userId: "u-bob", name: "Bob", mayApprove: async () => false });
    w.st.answers.length = 0;
    await checkJira(w.deps());
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "11")]);
  });

  it("holds an answer while the check's budget runs out before every ignored comment is noted; the next check notes the rest, then answers", async () => {
    const strangers = Array.from({ length: 21 }, (_, i) => reply(String(11 + i), "acct-stranger", "x"));
    const w = world([issue(1, [q("10"), ...strangers, reply("50", "acct-ann", "use file B")])]);
    await checkJira(w.deps());
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toHaveLength(20);
    await checkJira(w.deps());
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "50")]);
    expect(w.st.logged).toHaveLength(21);
  });

  it("keeps over 100 too-long replies as one record, reopens the log, and answers a later short reply alone", async () => {
    const long = Array.from({ length: 150 }, (_, i) => reply(String(11 + i), "acct-ann", "x".repeat(20)));
    const w = world([issue(1, [q("10"), ...long])]);
    w.st.maxLength = 100;
    await checkJira(w.deps());
    const rejectedKeys = w.posts.keys("r1");
    expect(rejectedKeys).toContain("rejected:range-11-160");
    expect(rejectedKeys.some((k) => k.startsWith("rejected:upto-"))).toBe(false);
    expect(rejectedKeys.length).toBeLessThanOrEqual(100);
    const reopened = new JiraPostLog(join(dir, "posts.json"));
    expect(reopened.problem).toBeUndefined();
    expect(reopened.keys("r1")).toEqual(expect.arrayContaining(["started", "needs_info-0"]));
    w.comments().push(reply("200", "acct-ann", "short"));
    await checkJira(w.deps({ posts: reopened }));
    expect(w.st.answers.at(-1)!.comments).toEqual([jiraCommentRef(1, "200")]);
  });

  it("remap after compaction: 150 rejected replies are one range that keeps comment 11 out; once 11's author is mapped it is the answer", async () => {
    const long = Array.from({ length: 149 }, (_, i) => reply(String(12 + i), "acct-ann", "x".repeat(20)));
    const w = world([issue(1, [q("10"), reply("11", "acct-bob", "short"), ...long])]);
    w.st.maxLength = 100;
    await checkJira(w.deps());
    const keys = w.posts.keys("r1");
    expect(keys).toContain("rejected:range-12-160");
    expect(keys.some((k) => k.startsWith("rejected:upto-"))).toBe(false);
    expect(keys.length).toBeLessThanOrEqual(100);
    expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", "11"))).toHaveLength(1);
    w.st.people.set("acct-bob", { userId: "u-bob", name: "Bob", mayApprove: async () => false });
    w.st.answers.length = 0;
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "11")]);
  });

  it("the same over two checks (12-60, then 61-160) gives one range, and comment 11 stays open", async () => {
    const first = Array.from({ length: 49 }, (_, i) => reply(String(12 + i), "acct-ann", "x".repeat(20)));
    const w = world([issue(1, [q("10"), reply("11", "acct-bob", "short"), ...first])]);
    w.st.maxLength = 100;
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toContain("rejected:60");
    w.comments().push(...Array.from({ length: 100 }, (_, i) => reply(String(61 + i), "acct-ann", "x".repeat(20))));
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toContain("rejected:range-12-160");
    expect(w.posts.keys("r1").length).toBeLessThanOrEqual(100);
    w.st.people.set("acct-bob", { userId: "u-bob", name: "Bob", mayApprove: async () => false });
    w.st.answers.length = 0;
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "11")]);
  });

  it("when the ranges cannot fit (more open comments between the rejected ones than the record holds) nothing is over-rejected and the answer waits", async () => {
    // 100 too-long replies, each followed by a comment of the Foundry itself that is never a reply (it stays open): no two can join
    const mixed: FakeComment[] = [];
    for (let i = 0; i < 100; i++) {
      mixed.push(reply(String(100 + 2 * i), "acct-ann", "x".repeat(20)));
      mixed.push({ ...reply(String(101 + 2 * i), "acct-me", "a note of the Foundry"), displayName: "Foundry" });
    }
    const w = world([issue(1, [q("10"), ...mixed])]);
    w.st.maxLength = 100;
    const before = w.posts.keys("r1");
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toEqual(before); // nothing was added: no id is rejected that was not
    expect(w.posts.keys("r1").some((k) => k.startsWith("rejected:"))).toBe(false);
    expect(w.st.acts.some((a) => a.includes("the answer for run r1 waits"))).toBe(true);
    // the same replies are offered again at the next check (and wait again), not answered
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toEqual(before);
  });

  it("holds the answer while the bytes left pay for less than one search; the next check writes every note once, then answers", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x"), reply("12", "acct-stranger", "x"), reply("13", "acct-stranger", "x"), reply("20", "acct-ann", "use B")])]);
    w.st.firstSearchRead = JIRA_NOTE_BYTES_PER_CHECK - 10;
    await checkJira(w.deps());
    expect(w.st.answers).toEqual([]);
    await checkJira(w.deps());
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "20")]);
    for (const id of ["11", "12", "13"]) expect(w.st.logged.filter((x) => x.line === ignoredLine("unmapped", id))).toHaveLength(1);
    expect(w.st.logged).toHaveLength(3);
  });

  it("answers nothing when the check is given up while the notes are written, even if the storage then fails", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x"), reply("12", "acct-ann", "use B")])]);
    let alive = true;
    const real = w.st; // the note write gives the check up and then fails
    const deps = w.deps({ alive: () => alive, replies: { ...(w.deps().replies as JiraReplyDeps), liveLog: async () => { alive = false; throw new Error(`late failure ${real.answers.length}`); } } });
    await checkJira(deps).catch(() => undefined);
    expect(w.st.answers).toEqual([]);
    expect(w.st.replays).toEqual([]);
  });

  it("keeps the ignored-comment key of a waiting run through the prune, and drops it for a finished one", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toContain("ignored:11");
    // a log over its limit drops the oldest runs: this one is the oldest, and waits
    for (let i = 0; i < 1005; i++) w.posts.replace(`old-${i}`, ["started"]);
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toContain("ignored:11");
    w.refs[0]!.status = "cancelled"; // nothing left to post, and not waiting any more
    for (let i = 0; i < 5; i++) w.posts.replace(`newer-${i}`, ["started"]);
    await checkJira(w.deps());
    expect(w.posts.keys("r1")).toEqual([]);
  });

  it("changes nothing for a blocked account (unmapped), and waits without a note when the accounts cannot be read", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-blocked", "hello")])]);
    await checkJira(w.deps()); // no person for it: unmapped
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toHaveLength(1);

    const x = world([issue(1, [q("10"), reply("11", "acct-broken", "hello")])]);
    x.st.people.set("acct-broken", "throw");
    await checkJira(x.deps());
    expect(x.st.answers).toEqual([]);
    expect(x.st.logged).toEqual([]);
    expect(x.st.acts.some((a) => a.includes("could not be read: accounts cannot be read"))).toBe(true);
  });

  it("answers nothing for a hold, unreadable records, a locked ticket, a ticket without its label, or a run that is no longer asking", async () => {
    const make = () => world([issue(1, [q("10"), reply("11", "acct-ann", "b")])]);
    const hold = make();
    hold.st.hold = "a budget is used up";
    await checkJira(hold.deps());
    expect(hold.st.reads).toBe(0);
    expect(hold.st.answers).toEqual([]);

    const bad = make();
    bad.st.unreadable = 1;
    await checkJira(bad.deps());
    expect(bad.st.reads).toBe(0);

    const locked = make();
    locked.st.locked.add("acme/app#jira:1");
    await checkJira(locked.deps());
    expect(locked.st.answers).toEqual([]);

    const unlabeled = make();
    fake.issues[0]!.labels = [];
    await checkJira(unlabeled.deps());
    expect(unlabeled.st.answers).toEqual([]);

    const moved = make();
    moved.st.records.set("r1", stoppedRun("r1", { status: "running" }));
    await checkJira(moved.deps());
    expect(moved.st.reads).toBe(0);
  });

  it("says a refused or too long answer once and does not replay", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "b")])]);
    w.st.answerResult = "too long";
    await checkJira(w.deps());
    await checkJira(w.deps());
    expect(w.st.acts.filter((a) => a.includes("too long"))).toHaveLength(1);
    // a new reply after the rejected one: the save is refused, and the refusal is said once
    w.comments().push(reply("12", "acct-ann", "c"));
    w.st.answerResult = { refused: "the run went on" };
    await checkJira(w.deps());
    expect(w.st.acts.some((a) => a.includes("was not taken: the run went on"))).toBe(true);
    expect(w.st.replays).toEqual([]);
  });

  it("replays a saved answer that was not resumed, in its round, and not when a newer reply is waiting", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "b")])]);
    w.st.records.set("r1", stoppedRun("r1", { answers: [{ at: "2026-01-01T00:02:00.000Z", text: "t", by: "u-ann", comments: [jiraCommentRef(1, "11")], round: "0@2026-01-01T00:01:00.000Z" }] }));
    await checkJira(w.deps());
    expect(w.st.answers).toEqual([]);
    expect(w.st.replays).toEqual([{ runId: "r1", ticketId: 1, waitKey: answerWaitKey(stoppedRun("r1")), ref: jiraCommentRef(1, "11") }]);
    // a consumed reply of an older stop is no reason to resume
    w.st.replays.length = 0;
    w.st.records.set("r1", stoppedRun("r1", { resumes: 1, finishedAt: "2026-01-01T00:09:00.000Z", answers: [{ at: "2026-01-01T00:02:00.000Z", text: "t", by: "u", comments: [jiraCommentRef(1, "11")], round: "0@2026-01-01T00:01:00.000Z" }] }));
    fake.issues[0]!.comments!.splice(0, fake.issues[0]!.comments!.length, { ...q("10"), body: `q\n${jiraMarker("r1", "PROJ-1", "needs_info-1")}` }, reply("11", "acct-ann", "b"));
    await checkJira(w.deps());
    expect(w.st.replays).toEqual([]);
  });

  it("gets no answer when the run moves on during the read (the real save refuses the stale key)", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "b")])]);
    const tmp = mkdtempSync(join(tmpdir(), "jira-reply-race-"));
    try {
      const runsDir = join(tmp, "runs");
      const runDir = join(runsDir, "r1");
      mkdirSync(runDir, { recursive: true });
      const planted = { ...stoppedRun("r1"), flowDef: { name: "jira-story", steps: [{ id: "ask_for_info" }] }, task: "t", vars: {}, repo: tmp, runDir, startedAt: "2026-01-01T00:00:00.000Z", totalCostUsd: 0, state: { next: "pull_ticket", steps: {}, visits: {} } } as unknown as RunSummary;
      saveRun(planted);
      w.st.records.set("r1", planted);
      w.st.onAnswer = () => {
        // the run was resumed and stopped again while the Jira read was pending
        saveRun({ ...planted, resumes: 1, finishedAt: "2026-01-01T00:09:00.000Z" } as RunSummary);
        let refused: unknown;
        try {
          const o = w.st.answers[0]!;
          saveAnswer(runsDir, o.runId, o.text, o.by, o.comments, o.waitKey);
        } catch (e) {
          refused = e;
        }
        expect(refused).toBeInstanceOf(AnswerRefused);
      };
      await checkJira(w.deps());
      expect(loadRun(runsDir, "r1")?.answers).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("says a read that throws once and goes on with the next run", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "b")]), issue(2, [q("20", 2, "r2"), reply("21", "acct-ann", "c")])], [{ runId: "r1", ticketId: 1 }, { runId: "r2", ticketId: 2 }]);
    fake.issues.splice(0, 1); // ticket 1 is gone
    await checkJira(w.deps());
    expect(w.st.acts.filter((a) => a.includes("replies of run r1 could not be read"))).toHaveLength(1);
    expect(w.st.answers.map((a) => a.runId)).toEqual(["r2"]);
  });

  it("reads at most 20 tickets per check and reads the 21st at the next one", async () => {
    const ids = Array.from({ length: 21 }, (_, i) => i + 1);
    const w = world(
      ids.map((n) => issue(n, n === 21 ? [q("90", n, `r${n}`), reply("91", "acct-ann", "b")] : [q(`${n}0`, n, `r${n}`)])),
      ids.map((n) => ({ runId: `r${String(n).padStart(2, "0")}`, ticketId: n })),
    );
    // the runs are ordered by run id: r01 … r21; the questions comments name those ids
    for (const n of ids) fake.issues[n - 1]!.comments![0]!.body = `questions\n${jiraMarker(`r${String(n).padStart(2, "0")}`, `PROJ-${n}`, "needs_info-0")}`;
    await checkJira(w.deps());
    expect(JIRA_REPLY_READS_PER_CHECK).toBe(20);
    expect(w.st.reads).toBe(20);
    expect(w.st.answers).toEqual([]);
    await checkJira(w.deps());
    expect(w.st.answers.map((a) => a.runId)).toEqual(["r21"]);
  });

  it("reads no reply without reply deps", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "b")])]);
    const { replies: _unused, ...rest } = w.deps();
    await checkJira(rest as JiraCheckDeps);
    expect(w.st.reads).toBe(0);
  });

  it("takes no reply of a mapped person who may not answer this run, and says so with its own line", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "b")])]);
    w.st.owners = new Set(["u-someone-else"]);
    await checkJira(w.deps());
    await checkJira(w.deps());
    expect(w.st.answers).toEqual([]);
    expect(w.st.logged).toEqual([{ runId: "r1", line: ignoredLine("not-owner", "11") }]);
  });

  it("supersedes an oversized reply: the shorter reply after it is answered alone, and the long one is not counted again", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-ann", "x".repeat(50))])]);
    w.st.maxLength = 20;
    await checkJira(w.deps());
    expect(w.st.answers).toHaveLength(1);
    expect(w.st.answers[0]!.comments).toEqual([jiraCommentRef(1, "11")]);
    expect(w.st.acts.some((a) => a.includes("too long"))).toBe(true);
    // a shorter reply comes after the long one
    w.comments().push(reply("12", "acct-ann", "short"));
    await checkJira(w.deps());
    expect(w.st.answers.at(-1)!.comments).toEqual([jiraCommentRef(1, "12")]);
    expect(w.st.answers.at(-1)!.text).toBe("Comment by Ann (Jira):\nshort");
    expect(w.st.answers.at(-1)!.text).not.toContain("xxxx");
  });

  it("writes an ignored comment's line once, at the check after its record could not be saved", async () => {
    const w = world([issue(1, [q("10"), reply("11", "acct-stranger", "x")])]);
    vi.spyOn(w.posts, "replaceAsync").mockResolvedValueOnce("failed");
    await checkJira(w.deps());
    expect(w.st.logged).toEqual([]);
    expect(w.posts.keys("r1").some((k) => k.startsWith("ignored:"))).toBe(false);
    await checkJira(w.deps());
    expect(w.st.logged).toHaveLength(1);
    expect(w.posts.keys("r1")).toContain("ignored:11");
    vi.restoreAllMocks();
  });
});
