import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CURSOR_IDS,
  disposeWorkSources,
  isAfterCursor,
  parseWorkComment,
  parseWorkItem,
  readWorkSource,
  supplyWorkSource,
  suppliedWorkSource,
  workCommentProblem,
  workItemProblem,
  workSourceProblem,
  WorkSourceError,
  type WorkSource,
} from "../src/work-sources/contract.js";
import { fakeWorkSource, workItem } from "./fixtures/fake-work-source.js";
import { fakeLinear, fakeUuid } from "./fixtures/fake-linear.js";
import { createLinearSource, parseLinearOptions } from "../plugins/linear/linear-plugin.mjs";

// The deadline tests run on a fake setTimeout; the synchronous overrun is driven by a controlled performance.now().
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  disposeWorkSources("test");
});
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

const supply = (source: WorkSource, plugin = "p1", owner = "test") => {
  const reports: string[] = [];
  const r = supplyWorkSource({ owner, plugin, source, report: (x) => void reports.push(x) });
  return { r, reports };
};
const NEW = { title: "New", body: "b", statuses: [] as string[] };
const comment = { id: "c1", author: "a", body: "b", createdAt: "2026-01-01T00:00:00Z", mine: false };
const rejection = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
};

describe("workSourceProblem", () => {
  const full = fakeWorkSource().source;
  it("accepts a full source", () => {
    expect(workSourceProblem(full)).toBeUndefined();
  });
  it("names the problem", () => {
    expect(workSourceProblem(null)).toContain("object");
    expect(workSourceProblem({ ...full, name: undefined })).toContain("needs a name");
    for (const name of ["Jira", "-x", "a".repeat(41), 5]) expect(workSourceProblem({ ...full, name })).toContain("lower-case");
    expect(workSourceProblem({ ...full, name: "github" })).toContain("built-in");
    expect(workSourceProblem({ ...full, isClosed: undefined })).toContain("isClosed() is missing");
    expect(workSourceProblem({ ...full, read: "x" })).toContain("read must be a function");
  });
  it("accepts a source with all four writes, and refuses one with some of them", () => {
    const w = fakeWorkSource({ writes: true }).source;
    expect(workSourceProblem(w)).toBeUndefined();
    const SET = "create(), edit(), close() and reopen() come as a set: give all four or none";
    const { reopen: _r, ...noReopen } = w;
    expect(workSourceProblem(noReopen)).toBe(SET);
    expect(workSourceProblem({ ...full, create: w.create })).toBe(SET);
    expect(workSourceProblem({ ...full, create: w.create, edit: w.edit })).toBe(SET);
    expect(workSourceProblem({ ...w, create: "x" })).toBe("create must be a function");
  });
  it("reads each write function once", () => {
    const w = fakeWorkSource({ writes: true }).source;
    let reads = 0;
    const src = { ...w, get create() { reads++; return w.create; } };
    const read = readWorkSource(src);
    expect("source" in read).toBe(true);
    expect(reads).toBe(1);
    expect(readWorkSource({ ...full, create: w.create })).toEqual({ problem: "create(), edit(), close() and reopen() come as a set: give all four or none" });
  });
});

describe("parseWorkItem and parseWorkComment", () => {
  it("copies a valid item and strips extra fields", () => {
    const input = { ...workItem(3, { statuses: ["a"] }), extra: 1 };
    const out = parseWorkItem(input);
    expect(out).toEqual(workItem(3, { statuses: ["a"] }));
    expect(out).not.toBe(input);
    expect(out!.statuses).not.toBe(input.statuses);
  });
  it("refuses an item that is not valid", () => {
    expect(parseWorkItem(workItem(0))).toBeUndefined();
    expect(parseWorkItem({ ...workItem(1), title: "" })).toBeUndefined();
    expect(parseWorkItem({ ...workItem(1), statuses: ["ok", 5] })).toBeUndefined();
    expect(parseWorkItem({ ...workItem(1), title: "a\u0000b" })).toBeUndefined();
    expect(parseWorkItem({ ...workItem(1), createdAt: "not a date" })).toBeUndefined();
    expect(parseWorkItem(null)).toBeUndefined();
  });
  it("checks a comment", () => {
    expect(parseWorkComment({ ...comment, x: 1 })).toEqual(comment);
    expect(parseWorkComment({ ...comment, mine: "yes" })).toBeUndefined();
    expect(parseWorkComment({ ...comment, id: "" })).toBeUndefined();
  });
  it("keeps a valid authorId, refuses a bad one, and adds no key when it is absent (#1947)", () => {
    expect(parseWorkComment({ ...comment, authorId: "557058:abc" })).toEqual({ ...comment, authorId: "557058:abc" });
    for (const authorId of ["a b", "", "x".repeat(129), 5]) expect(parseWorkComment({ ...comment, authorId })).toBeUndefined();
    expect(parseWorkComment(comment)).not.toHaveProperty("authorId");
    expect(workCommentProblem({ ...comment, authorId: "a b" })).toContain("authorId");
  });
  it("read answers the authorId, and a bad one makes the answer invalid (#1947)", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1), comments: [{ ...comment, authorId: "acct-1" }] }] });
    supply(f.source);
    const h = suppliedWorkSource("fake")!;
    expect((await h.read(1))!.comments[0]).toMatchObject({ authorId: "acct-1" });
    const bad = fakeWorkSource({ name: "bad", items: [{ item: workItem(1), comments: [{ ...comment, authorId: "a b" }] }] });
    supply(bad.source, "p2");
    const err = await rejection(suppliedWorkSource("bad")!.read(1));
    expect(err.message).toContain("gave an answer that is not valid");
  });
});

describe("workItemProblem and workCommentProblem", () => {
  const good = { id: "c1", author: "bob", body: "hi", createdAt: "2026-01-01T00:00:00Z", mine: false };
  it("answer the first problem as <field>: <reason>, and undefined for valid values", () => {
    expect(workItemProblem(workItem(1))).toBeUndefined();
    expect(workItemProblem({ ...workItem(1), title: "" })).toMatch(/^title: /);
    expect(workItemProblem({ ...workItem(1), title: "a\u0000b" })).toContain("has a control character");
    expect(workItemProblem(null)).toMatch(/^the value: /);
    expect(workCommentProblem(good)).toBeUndefined();
    expect(workCommentProblem({ ...good, createdAt: "x" })).toContain("is not a date");
  });
});

describe("listOpen cursor", () => {
  const seen = () => {
    const args: unknown[][] = [];
    const f = fakeWorkSource({ items: [{ item: workItem(1, { statuses: ["ready"] }) }] });
    supply({ ...f.source, listOpen: (...a: unknown[]) => { args.push(a); return []; } });
    return { args, h: suppliedWorkSource("fake")! };
  };
  it("calls the plugin with exactly three arguments when there is no cursor", async () => {
    const { args, h } = seen();
    await h.listOpen("ready", 5);
    expect(args[0]).toHaveLength(3);
  });
  it("passes a valid cursor as the fourth argument", async () => {
    const { args, h } = seen();
    await h.listOpen("ready", 5, { createdAt: "2026-01-01T00:00:00.000Z", ids: [3, 4] });
    expect(args[0]).toHaveLength(4);
    expect(args[0]![3]).toEqual({ createdAt: "2026-01-01T00:00:00.000Z", ids: [3, 4] });
  });
  it("refuses a malformed cursor with a TypeError before the plugin is called", async () => {
    const { args, h } = seen();
    const bad: unknown[] = [
      "no", null, [], { ids: [] }, { createdAt: "x", ids: [] }, { createdAt: "2026-01-01T00:00:00Z", ids: [0] },
      { createdAt: "2026-01-01T00:00:00Z", ids: ["1"] }, { createdAt: "2026-01-01T00:00:00Z", ids: "1" },
      { createdAt: "2026-01-01T00:00:00Z", ids: Array.from({ length: MAX_CURSOR_IDS + 1 }, (_, i) => i + 1) },
      { createdAt: "2026-01-01T00:00:00Z".padEnd(41, "0"), ids: [] },
    ];
    for (const c of bad) {
      const e = await rejection(h.listOpen("ready", 5, c as never));
      expect(e, JSON.stringify(c)?.slice(0, 40)).toBeInstanceOf(TypeError);
    }
    expect(args).toHaveLength(0);
  });
  it("says which items are after a cursor", () => {
    const c = { createdAt: "2026-01-01T00:00:00.000Z", ids: [2] };
    expect(isAfterCursor({ id: 1, createdAt: "2026-01-01T00:00:01.000Z" }, c)).toBe(true);
    expect(isAfterCursor({ id: 3, createdAt: "2026-01-01T00:00:00.000Z" }, c)).toBe(true);
    expect(isAfterCursor({ id: 2, createdAt: "2026-01-01T00:00:00.000Z" }, c)).toBe(false);
    expect(isAfterCursor({ id: 9, createdAt: "2025-12-31T23:59:59.000Z" }, c)).toBe(false);
    expect(isAfterCursor({ id: 9 }, c)).toBe(false);
  });
});

describe("registry", () => {
  it("supplies a source and calls it", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1, { statuses: ["ready"] }) }] });
    expect(supply(f.source).r).toBe("ok");
    const h = suppliedWorkSource("fake")!;
    expect(h.plugin).toBe("p1");
    expect((await h.listOpen("ready", 10)).map((i) => i.id)).toEqual([1]);
    expect((await h.read(1))!.item.title).toBe("Item 1");
    expect(await h.read(9)).toBeNull();
    const id = await h.postComment(1, "hello");
    expect(id).toBe("c1");
    await h.editComment(1, id, "changed");
    expect(f.items.get(1)!.comments[0]!.body).toBe("changed");
    await h.addStatus(1, "done");
    await h.removeStatus(1, "ready");
    expect(f.items.get(1)!.item.statuses).toEqual(["done"]);
    expect(await h.isClosed(1)).toBe(false);
  });
  it("returns a copy", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1) }] });
    supply(f.source);
    const got = (await suppliedWorkSource("fake")!.read(1))!;
    f.items.get(1)!.item.title = "changed later";
    expect(got.item.title).toBe("Item 1");
  });
  it("refuses a taken name and names the first plugin", () => {
    supply(fakeWorkSource().source, "p1");
    expect(supply(fakeWorkSource().source, "p2").r).toEqual({ taken: "p1" });
    expect(suppliedWorkSource("fake")!.plugin).toBe("p1");
  });
  it("disposes only the sources of one owner", () => {
    supply(fakeWorkSource({ name: "one" }).source, "p1", "test");
    supply(fakeWorkSource({ name: "two" }).source, "p2", "other");
    disposeWorkSources("test");
    expect(suppliedWorkSource("one")).toBeUndefined();
    expect(suppliedWorkSource("two")).toBeDefined();
    disposeWorkSources("other");
  });
  it("refuses a stale handle without calling the plugin, and a re-supply is new", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1) }] });
    supply(f.source);
    const old = suppliedWorkSource("fake")!;
    disposeWorkSources("test");
    expect((await rejection(old.read(1))).message).toContain("is no longer supplied");
    expect(f.calls).toEqual([]);
    supply(f.source);
    expect(await suppliedWorkSource("fake")!.isClosed(1)).toBe(false);
    expect((await rejection(old.read(1))).message).toContain("is no longer supplied");
  });
  it("uses the functions bound at supply time", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1) }] });
    const mutable = { ...f.source };
    supply(mutable);
    mutable.isClosed = () => true;
    expect(await suppliedWorkSource("fake")!.isClosed(1)).toBe(false);
  });
});

describe("the guard", () => {
  it("rejects with fixed words and reports once, without the plugin's text", async () => {
    const f = fakeWorkSource();
    const { reports } = supply({ ...f.source, read: () => { throw new Error("secret-xyz"); } });
    const h = suppliedWorkSource("fake")!;
    for (let i = 0; i < 2; i++) {
      const e = await rejection(h.read(1));
      expect(e).toBeInstanceOf(WorkSourceError);
      expect(e.message).toBe('work source "fake": read() failed');
    }
    expect(reports).toEqual(['work source "fake": read() failed']);
    disposeWorkSources("test");
    const again = supply({ ...f.source, read: async () => Promise.reject(new Error("secret-xyz")) });
    const e = await rejection(suppliedWorkSource("fake")!.read(1));
    expect(e.message).not.toContain("secret-xyz");
    expect(again.reports).toHaveLength(1);
  });
  it("survives a throwing report", async () => {
    supplyWorkSource({ owner: "test", plugin: "p", source: { ...fakeWorkSource().source, read: () => { throw new Error("x"); } }, report: () => { throw new Error("report"); } });
    expect((await rejection(suppliedWorkSource("fake")!.read(1))).message).toContain("read() failed");
  });
  it("stops at the deadline and aborts the signal", async () => {
    fakeClock();
    let signal: AbortSignal | undefined;
    supply({ ...fakeWorkSource().source, isClosed: (_id, s) => { signal = s; return new Promise<boolean>(() => {}); } });
    const r = rejection(suppliedWorkSource("fake", { timeoutMs: 50 })!.isClosed(1));
    await vi.advanceTimersByTimeAsync(49);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const e = await r;
    expect(e.message).toBe('work source "fake": isClosed() did not answer within 50 ms');
    expect(signal!.aborted).toBe(true);
  });
  it("aborts the signal when a synchronous call overruns the deadline", async () => {
    fakeClock();
    // the first reading starts the clock, the second (after the call) shows 30 ms gone; the timer never fires
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(30);
    let signal: AbortSignal | undefined;
    supply({ ...fakeWorkSource().source, isClosed: (_id, s) => { signal = s; return true; } });
    const e = await rejection(suppliedWorkSource("fake", { timeoutMs: 10 })!.isClosed(1));
    expect(e.message).toBe('work source "fake": isClosed() did not answer within 10 ms');
    expect(signal!.aborted).toBe(true);
  });
  it("caps the calls that wait, and frees a slot when one settles", async () => {
    fakeClock();
    const resolvers: ((v: boolean) => void)[] = [];
    let reached = 0;
    supply({ ...fakeWorkSource().source, isClosed: () => { reached++; return new Promise<boolean>((r) => resolvers.push(r)); } });
    const h = suppliedWorkSource("fake", { timeoutMs: 20 })!;
    const eight = Array.from({ length: 8 }, () => rejection(h.isClosed(1)));
    await vi.advanceTimersByTimeAsync(20);
    for (const p of eight) expect((await p).message).toContain("did not answer");
    expect(reached).toBe(8);
    // 8 calls still wait (the plugin never settled them): a 9th is refused without a call
    expect((await rejection(h.isClosed(1))).message).toContain("has 8 calls waiting");
    expect(reached).toBe(8);
    resolvers[0]!(true);
    await Promise.resolve();
    await Promise.resolve();
    const tenth = rejection(h.isClosed(1));
    await vi.advanceTimersByTimeAsync(20);
    expect((await tenth).message).toContain("did not answer");
    expect(reached).toBe(9);
  });
  it("checks one copy of the source: a getter that changes later has no effect", async () => {
    let reads = 0;
    const src = { ...fakeWorkSource().source, get name() { reads++; return reads === 1 ? "fake" : "github"; } };
    const read = readWorkSource(src);
    expect("problem" in read).toBe(false);
    if ("problem" in read) return;
    expect(read.source.name).toBe("fake");
    expect(reads).toBe(1);
    expect(readWorkSource({ get name() { throw new Error("x"); } }))
      .toEqual({ problem: "the source could not be read" });
    expect(readWorkSource({ ...fakeWorkSource().source, name: "github" })).toEqual({ problem: 'the name "github" is the built-in source' });
  });
  it("rejects answers that are not valid", async () => {
    const base = fakeWorkSource({ writes: true }).source;
    const cases: [string, Partial<WorkSource>, (h: NonNullable<ReturnType<typeof suppliedWorkSource>>) => Promise<unknown>][] = [
      ["id 0", { listOpen: () => [workItem(0)] }, (h) => h.listOpen("x", 5)],
      ["no title", { listOpen: () => [{ ...workItem(1), title: undefined } as never] }, (h) => h.listOpen("x", 5)],
      ["status not a string", { listOpen: () => [{ ...workItem(1), statuses: ["ok", 5] } as never] }, (h) => h.listOpen("x", 5)],
      ["closed item", { listOpen: () => [workItem(1, { state: "closed" })] }, (h) => h.listOpen("x", 5)],
      ["repeated id", { listOpen: () => [workItem(1), workItem(1)] }, (h) => h.listOpen("x", 5)],
      ["not a list", { listOpen: () => "no" as never }, (h) => h.listOpen("x", 5)],
      ["other id", { read: () => ({ item: workItem(2), comments: [] }) }, (h) => h.read(1)],
      ["no comment id", { postComment: () => ({}) as never }, (h) => h.postComment(1, "b")],
      ["not a boolean", { isClosed: () => "yes" as never }, (h) => h.isClosed(1)],
      ["create answers {}", { create: () => ({}) as never }, (h) => h.create(NEW)],
      ["create answers id 0", { create: () => workItem(0) }, (h) => h.create(NEW)],
      ["create answers a closed item", { create: () => workItem(5, { state: "closed" }) }, (h) => h.create(NEW)],
    ];
    for (const [what, patch, run] of cases) {
      disposeWorkSources("test");
      supply({ ...base, ...patch });
      const e = await rejection(run(suppliedWorkSource("fake")!));
      expect(e.message, what).toContain("gave an answer that is not valid");
    }
  });
  it("cuts a list to the limit", async () => {
    const f = fakeWorkSource({ items: [1, 2, 3, 4, 5].map((n) => ({ item: workItem(n, { statuses: ["ready"] }) })) });
    supply({ ...f.source, listOpen: () => [1, 2, 3, 4, 5].map((n) => workItem(n)) });
    expect(await suppliedWorkSource("fake")!.listOpen("ready", 2)).toHaveLength(2);
  });
  it("refuses bad arguments before the plugin is called", async () => {
    const f = fakeWorkSource();
    supply(f.source);
    const h = suppliedWorkSource("fake")!;
    for (const p of [h.read(0), h.addStatus(1, ""), h.listOpen("x", 0), h.editComment(1, "", "b"), h.read(1.5), h.postComment(1, 5 as never)]) {
      expect(await rejection(p)).toBeInstanceOf(TypeError);
    }
    expect(f.calls).toEqual([]);
  });
});

describe("the four writes (#2201)", () => {
  const writes = () => {
    const f = fakeWorkSource({ writes: true, items: [{ item: workItem(1, { statuses: ["ready"] }) }] });
    supply(f.source);
    return { f, h: suppliedWorkSource("fake")! };
  };
  it("creates, edits, closes and reopens through the handle", async () => {
    const { f, h } = writes();
    const made = await h.create({ title: "New", body: "b", statuses: ["ready"] });
    expect(made).toMatchObject({ id: 2, state: "open", title: "New", statuses: ["ready"] });
    expect((await h.read(2))!.item.title).toBe("New");
    await h.edit(2, { title: "T2", body: "b2" });
    await h.edit(2, { body: "b3" });
    expect((await h.read(2))!.item).toMatchObject({ title: "T2", body: "b3" });
    await h.close(2, "not_planned");
    expect(await h.isClosed(2)).toBe(true);
    expect(f.calls).toContain("close 2 not_planned");
    await h.reopen(2);
    expect(await h.isClosed(2)).toBe(false);
  });
  it("gives the plugin frozen copies", async () => {
    const f = fakeWorkSource({ writes: true });
    let got: { title: string; statuses: readonly string[] } | undefined;
    let change: object | undefined;
    supply({ ...f.source, create: (i) => { got = i; return workItem(1); }, edit: (_id, c) => { change = c; } });
    const input = { title: "A", body: "b", statuses: ["x"] };
    await suppliedWorkSource("fake")!.create(input);
    input.statuses.push("y");
    expect(got).not.toBe(input);
    expect(Object.isFrozen(got)).toBe(true);
    expect(Object.isFrozen(got!.statuses)).toBe(true);
    expect(got!.statuses).toEqual(["x"]);
    await suppliedWorkSource("fake")!.edit(1, { body: "c" });
    expect(Object.isFrozen(change)).toBe(true);
    expect(change).not.toHaveProperty("title");
  });
  it("rejects with a fixed text, reports nothing and calls nothing when the source has no writes", async () => {
    const f = fakeWorkSource();
    const { reports } = supply(f.source);
    const h = suppliedWorkSource("fake")!;
    const all: [string, Promise<unknown>][] = [["create", h.create(NEW)], ["edit", h.edit(1, { body: "b" })], ["close", h.close(1, "completed")], ["reopen", h.reopen(1)]];
    for (const [fn, p] of all) {
      const e = await rejection(p);
      expect(e).toBeInstanceOf(WorkSourceError);
      expect(e.message).toBe(`work source "fake": ${fn}() is not supported`);
    }
    expect(reports).toEqual([]);
    expect(f.calls).toEqual([]);
    disposeWorkSources("test");
    expect((await rejection(h.create(NEW))).message).toContain("is no longer supplied");
  });
  it("refuses bad arguments with a TypeError before the plugin is called", async () => {
    const { f, h } = writes();
    const ok = { title: "T", body: "b", statuses: [] };
    const bad: Promise<unknown>[] = [
      h.create(null as never),
      h.create({ ...ok, title: "" }),
      h.create({ ...ok, title: "a\u0000b" }),
      h.create({ ...ok, title: "x".repeat(1001) }),
      h.create({ ...ok, body: 5 as never }),
      h.create({ ...ok, statuses: "a" as never }),
      h.create({ ...ok, statuses: Array.from({ length: 101 }, (_, i) => `s${i}`) }),
      h.create({ ...ok, statuses: ["a", "a"] }),
      h.edit(1, null as never),
      h.edit(1, { title: "", body: "" }),
      h.edit(1, { body: 5 as never }),
      h.close(1, "done" as never),
      h.reopen(0),
    ];
    for (const p of bad) expect(await rejection(p)).toBeInstanceOf(TypeError);
    expect(f.calls).toEqual([]);
  });
  it("says create() failed without the text of the plugin, and reports it once", async () => {
    const f = fakeWorkSource({ writes: true });
    const { reports } = supply({ ...f.source, create: () => { throw new Error("secret-xyz"); } });
    const e = await rejection(suppliedWorkSource("fake")!.create(NEW));
    expect(e.message).toBe('work source "fake": create() failed');
    expect(reports).toEqual(['work source "fake": create() failed']);
  });
  it("stops a close that never answers, and aborts its signal", async () => {
    fakeClock();
    let signal: AbortSignal | undefined;
    supply({ ...fakeWorkSource({ writes: true }).source, close: (_id, _r, s) => { signal = s; return new Promise(() => {}); } });
    const r = rejection(suppliedWorkSource("fake", { timeoutMs: 50 })!.close(1, "completed"));
    await vi.advanceTimersByTimeAsync(50);
    expect((await r).message).toBe('work source "fake": close() did not answer within 50 ms');
    expect(signal!.aborted).toBe(true);
  });
  it("uses the write functions bound at supply time", async () => {
    const f = fakeWorkSource({ writes: true, items: [{ item: workItem(1, { state: "closed" }) }] });
    const mutable = { ...f.source };
    supply(mutable);
    mutable.reopen = () => { throw new Error("changed"); };
    await suppliedWorkSource("fake")!.reopen(1);
    expect(await suppliedWorkSource("fake")!.isClosed(1)).toBe(false);
  });
});

describe("the Linear plugin against the fake Linear (#2101)", () => {
  const KEY = "fake-linear-key-for-tests";
  const user = fakeUuid(6, 2);
  it("answers all seven functions through the handle with answers the guard accepts", async () => {
    const fake = fakeLinear({
      token: KEY,
      team: "ENG",
      issues: [
        { number: 1, title: "One", state: "Todo", labels: ["factory"], assignee: user, comments: [{ body: "old", createdAt: "2026-02-01T10:00:00.000Z", user: fakeUuid(6, 1) }, { body: "new", createdAt: "2026-02-02T10:00:00.000Z", user }] },
        { number: 2, title: "Two", state: "Todo", labels: ["factory"] },
      ],
    });
    const source = createLinearSource(parseLinearOptions({ token_secret: "linear-key", team: "ENG" }), { token: () => KEY, fetch: fake.fetch });
    expect(supply(source, "linear-plugin").r).toBe("ok");
    const h = suppliedWorkSource("linear")!;
    expect((await h.listOpen("factory", 10)).map((i) => i.id)).toEqual([1, 2]);
    const first = (await h.listOpen("factory", 10))[0]!;
    expect((await h.listOpen("factory", 10, { createdAt: first.createdAt!, ids: [1] })).map((i) => i.id)).toEqual([2]);
    const got = (await h.read(1))!;
    expect(got.item.title).toBe("ENG-1: One");
    expect(got.comments.map((c) => [c.body, c.mine, c.authorId])).toEqual([["old", true, fakeUuid(6, 1)], ["new", false, user]]);
    expect(await h.read(99)).toBeNull();
    const id = await h.postComment(1, "hello");
    await h.editComment(1, id, "changed");
    expect(fake.issues[0]!.comments!.at(-1)!.body).toBe("changed");
    await h.addStatus(1, "In Progress");
    expect(fake.issues[0]!.state).toBe("In Progress");
    await h.addStatus(1, "ready");
    await h.removeStatus(1, "ready");
    expect(fake.issues[0]!.labels).toEqual(["factory"]);
    expect(await h.isClosed(1)).toBe(false);
    await h.addStatus(1, "Done");
    expect(await h.isClosed(1)).toBe(true);
    expect(fake.requests.every((r) => r.headers.authorization === KEY && !JSON.stringify(r.variables).includes(KEY))).toBe(true);
  });
});
