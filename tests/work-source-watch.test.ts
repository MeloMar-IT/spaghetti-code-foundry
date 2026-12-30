import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RepoWatcherSchema, WatcherSchema } from "../src/config.js";
import { STOPPED_CANCEL_REASON, type RunSummary, type StepRecord } from "../src/engine/state.js";
import { interruptedLockKey } from "../src/queue/interrupted-runs.js";
import { labelNames } from "../src/queue/status-labels.js";
import { Watcher, loadWatcherFlow } from "../src/queue/watcher.js";
import {
  WORK_FAIL_LIMIT, WORK_PAGES_PER_CHECK, WORK_SKIP_CHECKS, answerBy, answerText, answersAfter, checkWorkSource, openWorkPostLog, questionsOf, sortComments,
  workCommentRef, workLockKey, workPostsFile, workQuestionMarker, workRunSource, type WorkCheckDeps, type WorkFailure, type WorkListPosition, type WorkRunRef,
} from "../src/queue/work-source-watch.js";
import { JIRA_POST_LOG_RUNS } from "../src/queue/jira-watch.js";
import { localWatcherConfig } from "../src/queue/watcher-local.js";
import { MAX_COMMENTS, MAX_LIST, disposeWorkSources, suppliedWorkSource, supplyWorkSource, type WorkComment } from "../src/work-sources/contract.js";
import { fakeWorkSource, workItem } from "./fixtures/fake-work-source.js";

const L = labelNames({ status_labels: {} });
const BUILD = "claude-factory";
const ASK = "Which API?\nPLAN_STATUS: NEEDS_INFO";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "work-watch-"));
});
afterEach(() => {
  disposeWorkSources("work-watch-test");
  rmSync(dir, { recursive: true, force: true });
});

const rec = (id: string, ok = true, output = "", visit = 1): StepRecord => ({ id, type: "claude", visit, ok, output });
const record = (over: Partial<RunSummary>): RunSummary => ({ runId: "r1", flow: "jira-story", status: "running", history: [], ...over }) as RunSummary;
const comment = (id: string, over: Partial<WorkComment> = {}): WorkComment => ({ id, author: "ann", body: `body ${id}`, createdAt: "2026-06-01T00:00:00Z", mine: false, ...over });

interface Options { ids?: number[]; statuses?: string[]; wrap?: boolean }

/** A fake work source with items 1..n, supplied under the name "fake", and the in-memory runs of a watcher over it. */
function world(o: Options = {}) {
  const ids = o.ids ?? [1];
  const fake = fakeWorkSource({ items: ids.map((id) => ({ item: workItem(id, { title: `Item ${id}`, body: `Do ${id}`, statuses: o.statuses ?? [BUILD] }) })) });
  expect(supplyWorkSource({ owner: "work-watch-test", plugin: "test", source: fake.source, report: () => undefined })).toBe("ok");
  const handle = suppliedWorkSource("fake")!;
  const state = {
    runs: [] as WorkRunRef[], unreadable: 0, records: new Map<string, RunSummary>(), jobs: new Map<string, "active" | "queued">(), locked: new Set<string>(),
    hold: undefined as string | undefined, started: [] as { id: string; itemId: number; task: string }[],
    answers: [] as { runId: string; itemId: number; text: string; by: string; comments: string[] }[], room: Number.POSITIVE_INFINITY, replays: [] as string[], answerError: undefined as Error | undefined, alive: true,
    acts: [] as string[],
  };
  const file = join(dir, "posts.json");
  const shared = { posts: openWorkPostLog(file), labelSet: new Map<string, string>(), cursor: { value: 0 }, listAt: { offset: 0, first: new Set() } as WorkListPosition, failures: new Map<string, WorkFailure>() };
  let n = 0;
  const deps = (over: Partial<WorkCheckDeps> = {}): WorkCheckDeps => ({
    source: handle, watcherId: "w1", repo: "acme/app", label: BUILD, labels: L, excludeLabels: [], removeOnDone: [], maxPerTick: 5,
    runs: () => ({ runs: state.runs, unreadable: state.unreadable }),
    getRun: (id) => state.records.get(id),
    job: (id) => state.jobs.get(id),
    isLocked: (k) => state.locked.has(k),
    holdReason: () => state.hold,
    start: (x) => {
      const id = `run-${++n}`;
      state.started.push({ id, ...x });
      state.runs.push({ runId: id, watcherId: "w1", source: "fake", itemId: x.itemId, status: "queued", archived: false, interrupted: false, startedAt: `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`, updatedAt: `u${n}` });
      state.jobs.set(id, "queued");
      return id;
    },
    answer: (x) => {
      if (state.answerError) throw state.answerError;
      if (x.text.length > state.room) return "too long";
      state.answers.push(x);
      const r = state.records.get(x.runId);
      if (r) state.records.set(x.runId, { ...r, answers: [...(r.answers ?? []), { at: "now", text: x.text, by: x.by, comments: x.comments }] });
      state.jobs.set(x.runId, "queued");
      return "saved";
    },
    replay: (id) => {
      state.replays.push(id);
      state.jobs.set(id, "queued");
    },
    ...shared,
    act: (m) => state.acts.push(m), actOnce: (m) => { if (!state.acts.includes(m)) state.acts.push(m); },
    runLink: () => undefined, alive: () => state.alive,
    ...over,
  });
  const check = (over: Partial<WorkCheckDeps> = {}) => checkWorkSource(deps(over));
  /** The run stopped with questions (as the plan step leaves it). */
  const ask = (runId: string, resumes = 0, output = ASK) => {
    state.jobs.delete(runId);
    state.records.set(runId, record({ runId, status: "stopped", resumes, history: [rec("ask_for_info", true, output)], answers: state.records.get(runId)?.answers ?? [] }));
    const r = state.runs.find((x) => x.runId === runId);
    if (r) {
      r.status = "stopped";
      r.updatedAt = `${r.updatedAt}+`;
    }
  };
  const statuses = (id = 1) => [...fake.items.get(id)!.item.statuses].sort((a, b) => a.localeCompare(b));
  const mine = (id = 1) => fake.items.get(id)!.comments.filter((c) => c.mine);
  return { fake, state, deps, check, ask, statuses, mine, file, shared, handle };
}

describe("the whole loop", () => {
  it("picks an item up, labels it, posts the question once, takes the answer and resumes", async () => {
    const w = world();
    await w.check();
    expect(w.state.started).toHaveLength(1);
    expect(w.state.started[0]!.task).toContain("# Item 1");
    expect(w.statuses()).toEqual([BUILD, L.queued].sort((a, b) => a.localeCompare(b)));
    const runId = w.state.started[0]!.id;

    w.state.jobs.set(runId, "active");
    await w.check();
    expect(w.statuses()).toEqual([BUILD, L.working].sort((a, b) => a.localeCompare(b)));

    w.ask(runId);
    await w.check();
    const posted = w.mine();
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("Which API?");
    expect(posted[0]!.body).not.toContain("PLAN_STATUS");
    expect(posted[0]!.body).toContain(workQuestionMarker(runId, "fake", 1, 0));
    expect(w.statuses()).toContain(L.needsInfo);
    expect(w.statuses()).not.toContain(L.working);
    await w.check();
    expect(w.mine()).toHaveLength(1); // nothing posted again
    expect(w.state.answers).toHaveLength(0);

    const answer = w.fake.addComment(1, { author: "ann", body: "The new one" });
    await w.check();
    expect(w.state.answers).toHaveLength(1);
    expect(w.state.answers[0]).toMatchObject({ runId, itemId: 1 });
    expect(w.state.answers[0]!.text).toContain("Comment by ann:\nThe new one");
    expect(w.state.answers[0]!.by).toContain("ann");
    expect(w.state.answers[0]!.comments).toEqual([workCommentRef("fake", 1, answer.id)]);
    expect(w.statuses()).toContain(L.queued);
    expect(w.statuses()).not.toContain(L.needsInfo);

    w.state.jobs.set(runId, "active");
    w.state.records.set(runId, record({ runId, status: "running", resumes: 1 }));
    await w.check();
    expect(w.statuses()).toEqual([BUILD, L.working].sort((a, b) => a.localeCompare(b)));
    expect(w.state.answers).toHaveLength(1); // the same comment is never answered twice
  });

  it("a second question after a resume has its own marker, and only comments after it count", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.ask(runId);
    await w.check();
    w.fake.addComment(1, { body: "first answer" });
    await w.check();
    w.state.jobs.delete(runId);
    w.ask(runId, 1, "Which version?");
    await w.check();
    expect(w.mine()).toHaveLength(2);
    expect(w.mine()[1]!.body).toContain("post=question-1 -->");
    await w.check();
    expect(w.state.answers).toHaveLength(1); // the first answer is before the second question
    w.fake.addComment(1, { body: "version 3" });
    await w.check();
    expect(w.state.answers).toHaveLength(2);
    expect(w.state.answers[1]!.text).toContain("version 3");
    expect(w.state.answers[1]!.text).not.toContain("first answer");
  });
});

describe("which comments are answers", () => {
  const marker = "<!-- claude-factory run=r1 work=fake#1 post=question-0 -->";
  const comments = [
    comment("a", { body: "too early", createdAt: "2026-06-01T00:00:01Z" }),
    comment("q", { mine: true, author: "foundry", body: `Questions\n\n${marker}`, createdAt: "2026-06-01T00:00:02Z" }),
    comment("m", { mine: true, author: "foundry", body: "a status of ours", createdAt: "2026-06-01T00:00:03Z" }),
    comment("b", { body: "answer one", createdAt: "2026-06-01T00:00:04Z" }),
    comment("c", { body: "answer two", createdAt: "2026-06-01T00:00:04Z" }),
  ];

  it("takes the comments of people after the question comment, whatever the order they are listed in", () => {
    const ids = (cs: WorkComment[]) => answersAfter(cs, marker).map((c) => c.id);
    expect(ids(comments)).toEqual(["b", "c"]);
    expect(ids([...comments].reverse())).toEqual(["b", "c"]);
    expect(ids([comments[3]!, comments[0]!, comments[4]!, comments[1]!, comments[2]!])).toEqual(["b", "c"]);
  });

  it("sorts by time, then by id, and finds nothing without a question comment", () => {
    expect(sortComments([comments[4]!, comments[3]!, comments[0]!]).map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(answersAfter(comments.filter((c) => c.id !== "q"), marker)).toEqual([]);
    expect(answersAfter(comments, "<!-- other -->")).toEqual([]);
  });

  it("tells comments with the very time of the question apart by the record of what was there, never by their ids", () => {
    const at = "2026-06-01T00:00:02Z";
    const same = [
      comment("99", { body: "was there", createdAt: at }),
      comment("9", { mine: true, author: "foundry", body: marker, createdAt: at }),
      comment("10", { body: "the answer", createdAt: at }),
    ];
    for (const cs of [same, [...same].reverse()]) {
      expect(answersAfter(cs, marker, new Set(["99"])).map((c) => c.id)).toEqual(["10"]);
      expect(answersAfter(cs, marker)).toEqual([]); // the record was lost: neither is taken for an answer
    }
    // a comment that was there is no answer, even when its time says later
    expect(answersAfter(comments, marker, new Set(["a", "b"])).map((c) => c.id)).toEqual(["c"]);
  });

  it("keeps the whole text of several long comments", () => {
    const text = answerText([comment("x", { body: "y".repeat(3000) }), comment("z", { body: "w".repeat(3000) })]);
    expect(text).toContain("y".repeat(3000));
    expect(text).toContain("w".repeat(3000));
  });

  it("reads the questions of a stopped run only", () => {
    expect(questionsOf(record({ status: "stopped", history: [rec("ask_for_info", true, ASK)] }))).toBe("Which API?");
    expect(questionsOf(record({ status: "running", history: [rec("ask_for_info", true, ASK)] }))).toBeUndefined();
    expect(questionsOf(record({ status: "stopped", history: [rec("plan", true, "x")] }))).toBeUndefined();
  });
});

describe("when an answer is not taken", () => {
  const cases: [string, (w: ReturnType<typeof world>) => Partial<WorkCheckDeps> | void][] = [
    ["a hold reason", (w) => void (w.state.hold = "the daily budget is used up")],
    ["a closed item", (w) => void (w.fake.items.get(1)!.item.state = "closed")],
    ["the build label removed", (w) => void (w.fake.items.get(1)!.item.statuses = [L.needsInfo])],
    ["an excluded label", (w) => void w.fake.items.get(1)!.item.statuses.push("Blocked")],
    ["a locked item", (w) => void w.state.locked.add(workLockKey("acme/app", "fake", 1))],
    ["unreadable run records", (w) => void (w.state.unreadable = 1)],
    ["the limit of the check", () => ({ maxPerTick: 0 })],
  ];
  it.each(cases)("%s: the label stays needs-info and the answer waits", async (_name, setup) => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.ask(runId);
    await w.check();
    w.fake.addComment(1, { body: "go on" });
    const over = setup(w) ?? {};
    await w.check({ excludeLabels: ["blocked"], ...over });
    expect(w.state.answers).toHaveLength(0);
    expect(w.statuses()).toContain(L.needsInfo);
    // nothing is lost: once the condition is gone the answer is taken
    w.state.hold = undefined;
    w.state.unreadable = 0;
    w.state.locked.clear();
    w.fake.items.get(1)!.item.state = "open";
    w.fake.items.get(1)!.item.statuses = [BUILD, L.needsInfo];
    await w.check();
    expect(w.state.answers).toHaveLength(1);
  });

  it("takes at most max_per_tick answers in one check", async () => {
    const w = world({ ids: [1, 2] });
    await w.check({ maxPerTick: 2 });
    for (const s of w.state.started) w.ask(s.id);
    await w.check();
    w.fake.addComment(1, { body: "one" });
    w.fake.addComment(2, { body: "two" });
    await w.check({ maxPerTick: 1 });
    expect(w.state.answers).toHaveLength(1);
    await w.check({ maxPerTick: 1 });
    expect(w.state.answers).toHaveLength(2);
  });

  it("an answer that cannot be saved is said once, keeps the label, takes the comment back and leaves the other items alone", async () => {
    const w = world({ ids: [1, 2] });
    await w.check({ maxPerTick: 2 });
    for (const s of w.state.started) w.ask(s.id);
    await w.check();
    w.fake.addComment(1, { body: "one" });
    w.state.answerError = new Error("the run is held by another process");
    await w.check();
    await w.check();
    expect(w.state.acts.filter((a) => a.includes("held by another process"))).toHaveLength(1);
    expect(w.statuses(1)).toContain(L.needsInfo);
    expect(w.shared.posts.keys(w.state.started[0]!.id).filter((k) => k.startsWith("answer-"))).toEqual([]);
    expect(w.mine(2)).toHaveLength(1); // item 2 was looked after in the same checks
    w.state.answerError = undefined;
    await w.check();
    expect(w.state.answers).toHaveLength(1);
  });

  it("takes an answer with the very time of the question, and not a comment that was there before with that time", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    const at = new Date(Date.UTC(2026, 0, 1) + 2000).toISOString(); // the question gets the second stamp of the fake clock
    w.fake.addComment(1, { id: "zz", body: "was there", createdAt: at });
    w.ask(runId);
    await w.check();
    expect(w.mine()[0]!.createdAt).toBe(at);
    await w.check({ posts: openWorkPostLog(w.file) }); // read back from the file, as after a restart
    expect(w.state.answers).toHaveLength(0);
    w.fake.addComment(1, { id: "a", body: "the answer", createdAt: at });
    await w.check({ posts: openWorkPostLog(w.file) });
    expect(w.state.answers.map((a) => a.text)).toEqual(["Comment by ann:\nthe answer"]);
  });

  it("an answer the run has no room for is refused as a whole, said once on the item, and taken when it is shorter", async () => {
    const w = world({ ids: [1, 2] });
    await w.check();
    const [one, two] = w.state.started.map((s) => s.id);
    w.ask(one!);
    w.ask(two!);
    await w.check();
    w.fake.addComment(1, { body: "x".repeat(3000) });
    const second = w.fake.addComment(1, { body: "y".repeat(3000) });
    w.fake.addComment(2, { body: "short" });
    w.state.room = 5000;
    await w.check({ maxPerTick: 1 });
    await w.check({ maxPerTick: 1 });
    expect(w.state.answers.map((a) => a.runId)).toEqual([two]); // nothing of item 1 was used, and it did not hold back item 2
    expect(w.mine(1).filter((c) => c.body.includes("post=too-long-0 -->"))).toHaveLength(1);
    expect(w.statuses(1)).toContain(L.needsInfo);
    w.fake.items.get(1)!.comments.find((c) => c.id === second.id)!.body = "and y";
    await w.check();
    expect(w.state.answers).toHaveLength(2);
    expect(w.state.answers[1]!.text).toContain("x".repeat(3000));
    expect(w.state.answers[1]!.text).toContain("and y");
  });
});

describe("a restart at the answer boundary", () => {
  it("queues the resume of a saved answer once and saves nothing again", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.ask(runId);
    await w.check();
    const c = w.fake.addComment(1, { body: "the answer" });
    // the answer is saved (it names the comment), the job was never queued
    w.state.records.set(runId, { ...w.state.records.get(runId)!, answers: [{ at: "now", text: "x", by: answerBy("fake", [c]), comments: [workCommentRef("fake", 1, c.id)] }] });
    await w.check();
    expect(w.state.answers).toHaveLength(0);
    expect(w.state.replays).toEqual([runId]);
    expect(w.statuses()).toContain(L.queued);
    await w.check(); // the job is there now
    expect(w.state.replays).toHaveLength(1);
    expect(w.state.answers).toHaveLength(0);
  });

  it("never takes the name of an author for a saved comment, and saves only what is not saved yet", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.ask(runId);
    await w.check();
    const c = w.fake.addComment(1, { id: "7] [8", author: "Ann [42] fake#1:42", body: "saved before" });
    w.state.records.set(runId, { ...w.state.records.get(runId)!, answers: [{ at: "now", text: "x", by: answerBy("fake", [c]), comments: [workCommentRef("fake", 1, c.id)] }] });
    for (const id of ["42", "8"]) w.fake.addComment(1, { id, body: `new ${id}` });
    await w.check();
    expect(w.state.replays).toEqual([]);
    expect(w.state.answers).toHaveLength(1);
    expect(w.state.answers[0]!.comments).toEqual(["fake#1:42", "fake#1:8"]);
    expect(w.state.answers[0]!.text).not.toContain("saved before");
  });

  it("the comment recorded in the log but not saved is answered again", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.ask(runId);
    await w.check();
    const c = w.fake.addComment(1, { body: "the answer" });
    expect(w.shared.posts.add(runId, `answer-${c.id}`)).toBe(true); // a crash after this record and before the save
    await w.check();
    expect(w.state.answers).toHaveLength(1);
    expect(w.state.replays).toHaveLength(0);
  });
});

describe("the question comment", () => {
  it("is not posted again when its marker is on the item and the log was lost", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.ask(runId);
    await w.check();
    expect(w.mine()).toHaveLength(1);
    await w.check({ posts: openWorkPostLog(join(dir, "lost.json")), labelSet: new Map() });
    expect(w.mine()).toHaveLength(1);
    expect(readFileSync(join(dir, "lost.json"), "utf8")).toContain("question-0");
  });

  it("is not posted when the item has too many comments to look for the marker", async () => {
    const w = world();
    await w.check();
    const runId = w.state.started[0]!.id;
    w.fake.items.get(1)!.comments = Array.from({ length: MAX_COMMENTS }, (_, i) => comment(`c${i}`));
    w.ask(runId);
    await w.check();
    expect(w.mine()).toHaveLength(0);
    expect(w.state.acts.some((a) => a.includes("too many comments"))).toBe(true);
  });

  it("waits when the comments that are there cannot be recorded", async () => {
    const w = world();
    await w.check();
    w.ask(w.state.started[0]!.id);
    mkdirSync(`${w.file}.${process.pid}.tmp`);
    await w.check();
    expect(w.mine()).toHaveLength(0);
    rmSync(`${w.file}.${process.pid}.tmp`, { recursive: true });
    await w.check();
    expect(w.mine()).toHaveLength(1);
  });
});

describe("the post log", () => {
  it("never overwrites a file it cannot read or parse, and waits with posts and answers", async () => {
    for (const bytes of ["{ not json", JSON.stringify({ version: 2, runs: {} })]) {
      const w = world();
      writeFileSync(w.file, bytes);
      const blocked = openWorkPostLog(w.file);
      expect(blocked.blocked).toBe(true);
      expect(blocked.add("r1", "question-0")).toBe(false);
      expect(blocked.replace("r1", ["question-0"])).toBe(false);
      blocked.prune(new Set());
      expect(readFileSync(w.file, "utf8")).toBe(bytes);
      await w.check({ posts: blocked });
      const runId = w.state.started[0]!.id;
      w.ask(runId);
      await w.check({ posts: blocked });
      w.fake.addComment(1, { body: "x" });
      await w.check({ posts: blocked });
      expect(w.mine()).toHaveLength(0);
      expect(w.state.answers).toHaveLength(0);
      expect(w.state.acts.some((a) => a.includes("left as it is"))).toBe(true);
      expect(readFileSync(w.file, "utf8")).toBe(bytes);
      disposeWorkSources("work-watch-test");
    }
  });

  it("reads a file it wrote, and keeps the old file when a write or the rename fails", () => {
    const file = join(dir, "log", "a.json");
    const log = openWorkPostLog(file);
    expect(log.add("r1", "question-0")).toBe(true);
    const old = readFileSync(file, "utf8");
    // the temporary file cannot be written
    mkdirSync(`${file}.${process.pid}.tmp`);
    expect(log.add("r1", "question-1")).toBe(false);
    expect(log.has("r1", "question-1")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(old);
    expect(log.problem).toContain("cannot be written");
    rmSync(`${file}.${process.pid}.tmp`, { recursive: true });
    // a reader that opens the file replaces the log of this process: a replaced log writes nothing more (it reads the old file)
    expect(openWorkPostLog(file).has("r1", "question-0")).toBe(true);
    expect(log.add("r1", "question-2")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(old);
    // the rename fails: the target is a folder, and no temporary file is left
    const other = join(dir, "log", "b.json");
    const second = openWorkPostLog(other);
    mkdirSync(other);
    expect(second.add("r1", "k")).toBe(false);
    expect(readdirSync(join(dir, "log")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("holds every comment an item can have, and stays readable", () => {
    const file = join(dir, "many.json");
    const keys = Array.from({ length: 2 * MAX_COMMENTS }, (_, i) => `before-0:${i}`);
    expect(openWorkPostLog(file).replace("r1", keys)).toBe(true);
    const again = openWorkPostLog(file);
    expect(again.blocked).toBe(false);
    expect(again.keys("r1")).toHaveLength(keys.length);
  });

  it("drops the oldest finished, archived and gone runs over the limit, and keeps the ones that still need their keys", async () => {
    const w = world({ ids: [1, 2] });
    await w.check();
    const [pending, finished] = w.state.started.map((s) => s.id);
    w.ask(pending!);
    await w.check(); // the first run of the log: a question that waits
    w.state.jobs.delete(finished!);
    w.state.records.set(finished!, record({ runId: finished!, status: "succeeded" }));
    w.state.runs[1]!.status = "succeeded";
    await w.check();
    expect(w.shared.posts.has(finished!, "final-0")).toBe(true);
    const runs = JSON.parse(readFileSync(w.file, "utf8")) as { version: 1; runs: Record<string, string[]> };
    for (let i = 0; i < JIRA_POST_LOG_RUNS; i++) runs.runs[`gone-${i}`] = ["final-0"];
    writeFileSync(w.file, JSON.stringify(runs));
    const posts = openWorkPostLog(w.file);
    w.shared.labelSet.set("gone-1", "x");
    w.shared.failures.set("gone-1", { n: 1, skip: 0 });
    await w.check({ posts });
    const left = Object.keys((JSON.parse(readFileSync(w.file, "utf8")) as typeof runs).runs);
    expect(left).toHaveLength(JIRA_POST_LOG_RUNS);
    expect(left).toContain(pending);
    expect(left).not.toContain(finished);
    expect(left).not.toContain("gone-0");
    expect(w.shared.labelSet.has("gone-1")).toBe(false);
    expect(w.shared.failures.has("gone-1")).toBe(false);
  });

  it("lives in the work-posts folder of the data folder", () => {
    expect(workPostsFile("a b")).toMatch(/work-posts[\\/]a%20b\.json$/);
  });
});

describe("limits and fairness", () => {
  it("handles every run across successive checks when there are more than 20", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => i + 1);
    const w = world({ ids });
    await w.check({ maxPerTick: 25 });
    expect(w.state.started).toHaveLength(25);
    for (const s of w.state.started) w.ask(s.id);
    await w.check();
    const asked = () => ids.filter((id) => w.mine(id).length > 0).length;
    expect(asked()).toBe(20);
    await w.check();
    expect(asked()).toBe(25);
  });

  it("starts every one of more than 100 items across checks, and items with a run do not use up the budget", async () => {
    const ids = Array.from({ length: 105 }, (_, i) => i + 1);
    const w = world({ ids });
    let checks = 0;
    while (w.state.started.length < 105 && checks < 10) {
      await w.check({ maxPerTick: 50 });
      checks++;
    }
    expect(w.state.started).toHaveLength(105);
    expect(checks).toBe(3);
    expect(new Set(w.state.started.map((s) => s.itemId)).size).toBe(105);
  });

  /** Items 1..n, all but the last `free` with a run that is finished and looked after. */
  const crowded = (n: number, free: number) => {
    const w = world({ ids: Array.from({ length: n }, (_, i) => i + 1) });
    for (let id = 1; id <= n - free; id++) w.state.runs.push({ runId: `old-${id}`, watcherId: "w9", source: "fake", itemId: id, status: "succeeded", archived: false, interrupted: false });
    return w;
  };

  it("reaches the items after a full page of items that have a run", async () => {
    const w = crowded(MAX_LIST + 1, 1);
    await w.check();
    expect(w.state.started.map((s) => s.itemId)).toEqual([MAX_LIST + 1]);
    expect(w.shared.listAt.offset).toBe(0); // the list ended: it starts over
  });

  it("goes on at the next check where a very long list stopped", async () => {
    const w = crowded(WORK_PAGES_PER_CHECK * MAX_LIST + 1, 1);
    await w.check();
    expect(w.state.started).toHaveLength(0);
    await w.check();
    expect(w.state.started.map((s) => s.itemId)).toEqual([WORK_PAGES_PER_CHECK * MAX_LIST + 1]);
  });

  it("keeps its place in the list when a check is given up, and starts over when a page cannot be read", async () => {
    const w = crowded(MAX_LIST + 1, 1);
    const original = w.fake.source.listOpen;
    let onSecondPage = () => {};
    w.fake.source.listOpen = (status, limit, signal, offset) => {
      if (offset) onSecondPage();
      return original(status, limit, signal, offset);
    };
    supplyAgain(w);
    onSecondPage = () => void (w.state.alive = false);
    await expect(w.check()).rejects.toThrow("given up");
    expect(w.shared.listAt.offset).toBe(MAX_LIST);
    w.state.alive = true;
    onSecondPage = () => {
      throw new Error("down");
    };
    await expect(w.check()).rejects.toThrow(/listOpen/);
    expect(w.shared.listAt.offset).toBe(0);
  });

  it("says so when the plugin ignores the offset, and goes on with the first page", async () => {
    const w = crowded(MAX_LIST + 1, 1);
    const original = w.fake.source.listOpen;
    w.fake.source.listOpen = (status, limit, signal) => original(status, limit, signal);
    supplyAgain(w);
    await w.check();
    await w.check();
    expect(w.state.acts.filter((a) => a.includes("ignores the offset"))).toHaveLength(1);
    expect(w.shared.listAt.offset).toBe(0);
  });

  it("goes on with the next run when checks are given up during a visit", async () => {
    const w = world({ ids: [1, 2, 3] });
    await w.check();
    for (const s of w.state.started) w.ask(s.id);
    const original = w.fake.source.read;
    const visited: number[] = [];
    w.fake.source.read = (id, signal) => {
      visited.push(id);
      w.state.alive = false; // the watcher's time is up while this read runs
      return original(id, signal);
    };
    supplyAgain(w);
    for (let i = 0; i < 3; i++) {
      w.state.alive = true;
      await w.check();
    }
    expect([...visited].sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("skips a run whose item fails in 5 checks in a row for 10 checks and reports it once", async () => {
    const w = world({ ids: [1, 2] });
    await w.check({ maxPerTick: 2 });
    for (const s of w.state.started) w.ask(s.id);
    const bad = w.state.started[0]!.itemId;
    const reads = () => w.fake.calls.filter((c) => c === `read ${bad}`).length;
    const readsBefore = reads();
    const original = w.fake.source.read;
    w.fake.source.read = (id, signal) => {
      if (id === bad) throw new Error("boom");
      return original(id, signal);
    };
    supplyAgain(w);
    for (let i = 0; i < WORK_FAIL_LIMIT; i++) await w.check();
    expect(w.state.acts.filter((a) => a.includes("skipped for"))).toHaveLength(1);
    const skipped = w.state.acts.filter((a) => a.includes(`skipped for ${WORK_SKIP_CHECKS} checks`));
    expect(skipped).toHaveLength(1);
    const before = w.state.acts.length;
    for (let i = 0; i < WORK_SKIP_CHECKS; i++) await w.check();
    expect(w.state.acts.length).toBe(before); // nothing said while it is skipped
    expect(reads()).toBe(readsBefore); // the failing read never reached the fake
    expect(w.mine(2)).toHaveLength(1); // the other run was looked after meanwhile
  });
});

/** Supplies the fake again after a test changed one of its functions (the registry binds the functions when the source is supplied). */
function supplyAgain(w: ReturnType<typeof world>) {
  disposeWorkSources("work-watch-test");
  expect(supplyWorkSource({ owner: "work-watch-test", plugin: "test", source: w.fake.source, report: () => undefined })).toBe("ok");
  const handle = suppliedWorkSource("fake")!;
  const orig = w.deps;
  Object.assign(w, { deps: (over: Partial<WorkCheckDeps> = {}) => orig({ source: handle, ...over }) });
  w.check = (over: Partial<WorkCheckDeps> = {}) => checkWorkSource(w.deps(over));
}

describe("starting runs", () => {
  it("skips items with an excluded status (any case), a lock, a run, unreadable records or a hold", async () => {
    const w = world({ ids: [1, 2, 3, 4] });
    w.fake.items.get(1)!.item.statuses.push("BLOCKED");
    w.state.locked.add(workLockKey("acme/app", "fake", 2));
    w.state.runs.push({ runId: "old", watcherId: "w9", source: "fake", itemId: 3, status: "failed", archived: false, interrupted: false });
    await w.check({ excludeLabels: ["blocked"] });
    expect(w.state.started.map((s) => s.itemId)).toEqual([4]);

    w.state.unreadable = 1;
    w.fake.items.get(1)!.item.statuses = [BUILD];
    await w.check();
    expect(w.state.started).toHaveLength(1);
    w.state.unreadable = 0;
    w.state.hold = "the daily budget is used up";
    await w.check();
    await w.check();
    expect(w.state.started).toHaveLength(1);
    expect(w.state.acts.filter((a) => a.includes("no new work source runs: the daily budget"))).toHaveLength(1);
  });

  it("starts an item again once its run is archived", async () => {
    const w = world();
    await w.check();
    const first = w.state.runs[0]!;
    await w.check();
    expect(w.state.started).toHaveLength(1);
    first.archived = true;
    await w.check();
    expect(w.state.started).toHaveLength(2);
  });

  it("starts at most max_per_tick runs", async () => {
    const w = world({ ids: [1, 2, 3] });
    await w.check({ maxPerTick: 2 });
    expect(w.state.started).toHaveLength(2);
  });

  it("lets one unreadable item pass, starts the next, and rejects at the end", async () => {
    const w = world({ ids: [1, 2] });
    const original = w.fake.source.read;
    w.fake.source.read = (id, signal) => {
      if (id === 1) throw new Error("boom");
      return original(id, signal);
    };
    supplyAgain(w);
    await expect(w.check()).rejects.toThrow(/1 work source item could not be read/);
    expect(w.state.started.map((s) => s.itemId)).toEqual([2]);
  });

  it("rejects when the listing fails, and writes nothing once the check is given up", async () => {
    const w = world();
    w.fake.source.listOpen = () => {
      throw new Error("down");
    };
    supplyAgain(w);
    await expect(w.check()).rejects.toThrow(/listOpen/);
    disposeWorkSources("work-watch-test");
    const g = world();
    g.state.alive = false;
    await g.check();
    expect(g.state.started).toHaveLength(0);
    expect(g.fake.calls).toEqual([]);
  });
});

describe("final labels", () => {
  const finished = (w: ReturnType<typeof world>, status: RunSummary["status"], over: Partial<RunSummary> = {}) => {
    const runId = w.state.started[0]!.id;
    w.state.jobs.delete(runId);
    w.state.records.set(runId, record({ runId, status, resumes: 0, ...over }));
    const r = w.state.runs[0]!;
    r.status = status;
    r.updatedAt = `${r.updatedAt}+`;
    return runId;
  };

  it("puts done on a succeeded run once, removes the other status labels and remove_on_done, and survives a new watcher", async () => {
    const w = world();
    await w.check({ removeOnDone: ["wip"] });
    w.fake.items.get(1)!.item.statuses.push("wip", L.working);
    const runId = finished(w, "succeeded");
    await w.check({ removeOnDone: ["wip"] });
    expect(w.statuses()).toEqual([BUILD, L.done].sort((a, b) => a.localeCompare(b)));
    expect(w.shared.posts.has(runId, "final-0")).toBe(true);
    const calls = w.fake.calls.length;
    await w.check();
    expect(w.fake.calls.length).toBe(calls + 1); // only the list of the start phase
    // a new watcher with no memory but the same log
    await w.check({ labelSet: new Map(), posts: openWorkPostLog(w.file) });
    expect(w.fake.calls.length).toBe(calls + 2);
    expect(w.fake.calls.slice(calls).every((c) => c.startsWith("listOpen"))).toBe(true);
  });

  it("puts failed on a failed run, and done after it was resumed and succeeded", async () => {
    const w = world();
    await w.check();
    const runId = finished(w, "failed", { reason: "a step failed" });
    await w.check();
    expect(w.statuses()).toContain(L.failed);
    expect(w.shared.posts.has(runId, "final-0")).toBe(true);
    // resumed (one more resume), then it succeeded
    w.state.jobs.set(runId, "active");
    w.state.runs[0]!.updatedAt = "later";
    await w.check();
    expect(w.statuses()).toContain(L.working);
    finished(w, "succeeded", { resumes: 1 });
    await w.check();
    expect(w.statuses()).toContain(L.done);
    expect(w.statuses()).not.toContain(L.failed);
    expect(w.shared.posts.has(runId, "final-1")).toBe(true);
  });

  it("removes all status labels of a run cancelled while it was stopped", async () => {
    const w = world();
    await w.check();
    finished(w, "cancelled", { reason: STOPPED_CANCEL_REASON });
    await w.check();
    expect(w.statuses()).toEqual([BUILD]);
  });
});

describe("the watcher config and keys", () => {
  const base = { id: "t1", source: "work-source", work_source: "tracker", github_repo: "owner/repo" };
  it("accepts a work-source watcher and refuses the wrong ones", () => {
    expect(WatcherSchema.safeParse(base).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, work_source: undefined }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, work_source: "github" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, work_source: "Bad Name" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, source: "issues" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, label: "" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, label: "x".repeat(101) }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, label: "a\u0007b" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, status_labels: { done: "a\u0007b" } }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, status_labels: { done: "finished" } }).success).toBe(true);
  });

  it("keeps its build label on a local project; a story watcher there uses go", () => {
    // the schema of config.yaml takes GitHub names only; a local project's name comes in after it
    const localRepo = "local:app-0a1b2c3d";
    const local = { ...WatcherSchema.parse({ ...base, label: "build-me" }), github_repo: localRepo };
    expect(localWatcherConfig(local).label).toBe("build-me");
    // the watcher itself, which passes its config through that function
    const deps = { runsDir: dir, repo: dir, log: () => undefined } as unknown as ConstructorParameters<typeof Watcher>[1];
    expect(new Watcher(local, deps).cfg.label).toBe("build-me");
    const story = { ...WatcherSchema.parse({ id: "t2", source: "issues", github_repo: "owner/repo", label: "build-me" }), github_repo: localRepo };
    expect(localWatcherConfig(story).label).toBe("go");
  });

  it("is refused in a repository watcher", () => {
    expect(RepoWatcherSchema.safeParse({ id: "t1", source: "work-source" }).success).toBe(false);
    expect(RepoWatcherSchema.safeParse({ id: "t1", work_source: "tracker" }).success).toBe(false);
  });

  it("gives interrupted runs their lock key, and a bad item no key", () => {
    const run = (vars: Record<string, string>) => ({ source: workRunSource("w", "tracker", 3), vars });
    expect(interruptedLockKey("w", "acme/app", run({ work_source: "tracker", work_item: "3" }))).toBe("acme/app#work:tracker:3");
    expect(interruptedLockKey("w", "acme/app", run({ work_source: "tracker", work_item: "x" }))).toBeUndefined();
    expect(interruptedLockKey("w", "acme/app", run({ work_source: "Bad", work_item: "3" }))).toBeUndefined();
    expect(interruptedLockKey("w", "acme/app", run({ work_item: "3" }))).toBeUndefined();
  });

  it("runs the jira-story flow by default", () => {
    expect(loadWatcherFlow({ flow: "default", source: "work-source" }, "acme/app").name).toBe("jira-story");
  });
});
