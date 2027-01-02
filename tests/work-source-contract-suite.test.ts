import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContractFailure, workSourceContract } from "../src/index.js";
import type { ContractCase, WorkSourceContractSubject } from "../src/index.js";
import type { WorkSource } from "../src/work-sources/contract.js";
import { fakeWorkSource, workItem } from "./fixtures/fake-work-source.js";

const comment = { id: "c0", author: "bob", body: "hi", createdAt: "2026-01-01T00:00:00Z", mine: false };
const base = () =>
  fakeWorkSource({ items: [{ item: workItem(1, { statuses: ["ready"] }), comments: [comment] }, { item: workItem(2) }, { item: workItem(3, { state: "closed" }) }] }).source;
const subjectOf = (patch: Partial<WorkSource> = {}, extra: Partial<WorkSourceContractSubject> = {}): WorkSourceContractSubject => ({
  source: { ...base(), ...patch },
  open: { id: 1, status: "ready" },
  missing: 99,
  closed: 3,
  ...extra,
});
const fakeSubject = () => subjectOf();

/** Runs the case of this name of a suite over a source patched with `patch`; resolves to the rejection. */
async function rejectionOf(name: string, patch: Partial<WorkSource>, o: { timeoutMs?: number } = {}): Promise<Error> {
  const c = workSourceContract(() => subjectOf(patch), o).find((x) => x.name === name);
  if (!c) throw new Error(`no case ${name}`);
  try {
    await c.run();
  } catch (e) {
    return e as Error;
  }
  throw new Error(`case "${name}" did not fail`);
}
const names = (cs: ContractCase[]) => cs.map((c) => c.name);

afterEach(() => {
  vi.useRealTimers();
});

describe("workSourceContract: the fake source", () => {
  for (const c of workSourceContract(fakeSubject)) {
    it(`fake: ${c.name}`, async () => {
      await expect(c.run()).resolves.toBeUndefined();
    });
  }
});

const writesSubject = (patch: Partial<WorkSource> = {}): WorkSourceContractSubject => ({
  source: {
    ...fakeWorkSource({ writes: true, items: [{ item: workItem(1, { statuses: ["ready"] }), comments: [comment] }, { item: workItem(2) }, { item: workItem(3, { state: "closed" }) }] }).source,
    ...patch,
  },
  open: { id: 1, status: "ready" },
  missing: 99,
  closed: 3,
});
const WRITE_CASES = ["creates an item and reads it back", "edits the title and text of an item it created", "closes an item it created, and tells that it is closed", "reopens an item it closed"];

describe("workSourceContract: the writes", () => {
  for (const c of workSourceContract(() => writesSubject())) {
    it(`fake with writes: ${c.name}`, async () => {
      await expect(c.run()).resolves.toBeUndefined();
    });
  }
  it("returns at once, with no write call, for a source without writes", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1, { statuses: ["ready"] }) }, { item: workItem(3, { state: "closed" }) }] });
    const cs = workSourceContract(() => ({ source: f.source, open: { id: 1, status: "ready" }, missing: 99, closed: 3 }));
    for (const c of cs.filter((x) => WRITE_CASES.includes(x.name))) await expect(c.run()).resolves.toBeUndefined();
    expect(f.calls.filter((x) => /^(create|edit|close|reopen) /.test(x))).toEqual([]);
    expect(f.calls).toEqual([]);
  });
  it("fails a source with only some of the four, in the shape case and in a write case", async () => {
    const { reopen: _gone, ...some } = writesSubject().source;
    const partial = () => ({ ...writesSubject(), source: some });
    for (const name of ["has a valid name and all seven functions", "creates an item and reads it back"]) {
      const c = workSourceContract(partial).find((x) => x.name === name)!;
      await expect(c.run()).rejects.toThrow("come as a set");
    }
  });
  const broken: [string, string, Partial<WorkSource>, string][] = [
    ["a create that answers a closed item", "creates an item and reads it back", { create: () => workItem(7, { state: "closed" }) }, "which is not open"],
    ["a create that answers {}", "creates an item and reads it back", { create: () => ({}) as never }, "answered an item that is not valid"],
    ["a create that answers another title", "creates an item and reads it back", { create: () => workItem(7, { title: "other" }) }, "other title or text than was sent"],
    ["a create that stores nothing", "creates an item and reads it back", { create: (i) => workItem(7, { title: i.title, body: i.body }) }, "read(7) answered null"],
    ["an edit that does nothing", "edits the title and text of an item it created", { edit: () => undefined }, "does not show the new title and text"],
    ["a close that does nothing", "closes an item it created, and tells that it is closed", { close: () => undefined }, 'isClosed(4) answered false after close(4, "completed")'],
    ["a reopen that does nothing", "reopens an item it closed", { reopen: () => undefined }, "answered true after reopen("],
    ["a rejecting reopen", "reopens an item it closed", { reopen: () => Promise.reject(new Error("no way")) }, "reopen(4) threw: no way"],
  ];
  for (const [what, name, patch, text] of broken) {
    it(`${what}: "${name}" fails with a readable message`, async () => {
      const c = workSourceContract(() => writesSubject(patch)).find((x) => x.name === name)!;
      const e = await c.run().then(
        () => new Error("passed"),
        (x: Error) => x,
      );
      expect(e).toBeInstanceOf(ContractFailure);
      expect(e.message).toContain(text);
    });
  }
  it("fails an edit that clears the title when the text alone is edited", async () => {
    const items = new Map<number, { title: string; body: string }>();
    const base = writesSubject();
    const source: WorkSource = {
      ...base.source,
      create: (i) => {
        items.set(4, { title: i.title, body: i.body });
        return workItem(4, { title: i.title, body: i.body });
      },
      edit: (id, ch) => {
        items.set(id, { title: ch.title ?? "a reset title", body: ch.body });
      },
      read: (id) => (items.has(id) ? { item: workItem(id, { ...items.get(id)!, statuses: ["scf-contract-added"] }), comments: [] } : null),
    };
    const c = workSourceContract(() => ({ ...base, source })).find((x) => x.name === "edits the title and text of an item it created")!;
    await expect(c.run()).rejects.toThrow("shows another title");
  });
});

describe("workSourceContract: the list of cases", () => {
  it("has the same 16 unique cases for every source, in order", () => {
    const all = names(workSourceContract(fakeSubject));
    expect(all).toHaveLength(16);
    expect(new Set(all).size).toBe(16);
    expect(all.slice(0, 12)).toEqual([
      "has a valid name and all seven functions",
      "lists open items with a status",
      "lists nothing for a status no item has",
      "reads an item with its comments",
      "answers null for an item that is not there",
      "tells that an open item is not closed",
      "posts a comment and answers its id",
      "edits the comment it posted",
      "adds and removes a status",
      "tells that a closed item is closed",
      "shows a posted and edited comment on the next read",
      "shows an added status, and not after removing it",
    ]);
    expect(all.slice(12)).toEqual(WRITE_CASES);
  });
  it("makes the subject when a case runs, once for each run", async () => {
    const make = vi.fn(fakeSubject);
    const cs = workSourceContract(make);
    expect(make).not.toHaveBeenCalled();
    await cs[0]!.run();
    await cs[0]!.run();
    expect(make).toHaveBeenCalledTimes(2);
  });
  it("refuses bad arguments at once", () => {
    expect(() => workSourceContract("x" as never)).toThrow(TypeError);
    for (const timeoutMs of [0, 30_001, 1.5]) expect(() => workSourceContract(fakeSubject, { timeoutMs })).toThrow(TypeError);
  });
  it("does not import a test framework", () => {
    expect(readFileSync("src/work-sources/contract-suite.ts", "utf8")).not.toMatch(/from\s+["'](?:vitest|node:test)/);
  });
});

describe("workSourceContract: the subject", () => {
  const run = (subject: () => WorkSourceContractSubject) => workSourceContract(subject)[0]!.run();
  it("fails when the missing id is the open id", async () => {
    const p = run(() => subjectOf({}, { missing: 1 }));
    await expect(p).rejects.toThrow(ContractFailure);
    await expect(p).rejects.toThrow("the subject is not valid");
  });
  it("fails when a status is used twice, or the closed id is missing or equal to another id", async () => {
    await expect(run(() => subjectOf({}, { unusedStatus: "ready" }))).rejects.toThrow("must differ");
    await expect(run(() => subjectOf({}, { closed: undefined as never }))).rejects.toThrow("closed must be a positive whole number");
    await expect(run(() => subjectOf({}, { closed: 1 }))).rejects.toThrow("closed must differ");
  });
  it("fails with the text of a make() that throws, or that never answers", async () => {
    await expect(run(() => { throw new Error("boom"); })).rejects.toThrow("the subject could not be made: boom");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = expect(workSourceContract(() => new Promise<WorkSourceContractSubject>(() => {}), { timeoutMs: 20 })[0]!.run()).rejects.toThrow("could not be made");
    await vi.advanceTimersByTimeAsync(20);
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("workSourceContract: broken sources fail the matching case", () => {
  const cases: [string, string, Partial<WorkSource>, string][] = [
    ["a missing isClosed", "has a valid name and all seven functions", { isClosed: undefined } as never, "isClosed() is missing"],
    ["a name with capitals", "has a valid name and all seven functions", { name: "Bad" }, "lower-case"],
    ["an item with an empty title", "reads an item with its comments", { read: () => ({ item: workItem(1, { title: "" }), comments: [] }) }, "read(1) answered an item that is not valid: title:"],
    ["a title with a control character", "reads an item with its comments", { read: () => ({ item: workItem(1, { title: "a\u0000b" }), comments: [] }) }, "has a control character"],
    ["a comment with a bad date", "reads an item with its comments", { read: () => ({ item: workItem(1, { statuses: ["ready"] }), comments: [{ ...comment, createdAt: "x" }] }) }, "is not a date"],
    ["another item than asked", "reads an item with its comments", { read: () => ({ item: workItem(2), comments: [] }) }, "read(1) answered item 2"],
    ["something instead of null", "answers null for an item that is not there", { read: () => ({}) as never }, "read(99) answered something other than null"],
    ["a list that drops the open item", "lists open items with a status", { listOpen: () => [] }, "did not answer item 1"],
    ["a list with a closed item", "lists open items with a status", { listOpen: () => [workItem(3, { state: "closed", statuses: ["ready"] })] }, "which is not open"],
    ["a list with an item twice", "lists open items with a status", { listOpen: () => [workItem(1, { statuses: ["ready"] }), workItem(1, { statuses: ["ready"] })] }, "twice"],
    ["a list for a status no item has", "lists nothing for a status no item has", { listOpen: () => [workItem(1)] }, "answered 1 item"],
    ["isClosed answering text", "tells that an open item is not closed", { isClosed: () => "no" as never }, 'isClosed(1) answered "no", not true or false'],
    ["isClosed false for a closed item", "tells that a closed item is closed", { isClosed: () => false }, "answered false for a closed item"],
    ["postComment without an id", "posts a comment and answers its id", { postComment: () => ({}) as never }, "postComment(1) answered something that is not { id }"],
    ["a throwing read", "reads an item with its comments", { read: () => { throw new Error("db down"); } }, "read(1) threw: db down"],
    ["a rejecting addStatus", "adds and removes a status", { addStatus: () => Promise.reject(new Error("no way")) }, "addStatus(1, \"scf-contract-added\") threw: no way"],
    ["a postComment that stores nothing", "shows a posted and edited comment on the next read", { postComment: () => ({ id: "c1" }) }, 'does not show comment "c1"'],
    ["an editComment that does nothing", "shows a posted and edited comment on the next read", { editComment: () => undefined }, "does not show the new text of comment"],
    ["an isClosed that always says open", "tells that a closed item is closed", { isClosed: () => false }, "isClosed(3) answered false for a closed item"],
    ["an isClosed that says closed for every item", "tells that an open item is not closed", { isClosed: () => true }, "isClosed(1) answered true for an open item"],
    ["a removeStatus that does nothing", "shows an added status, and not after removing it", { removeStatus: () => undefined }, "still shows the status"],
    ["an addStatus that does nothing", "shows an added status, and not after removing it", { addStatus: () => undefined }, 'does not show the status "scf-contract-added"'],
  ];
  for (const [what, name, patch, text] of cases) {
    it(`${what}: "${name}" fails with a readable message`, async () => {
      const e = await rejectionOf(name, patch);
      expect(e).toBeInstanceOf(ContractFailure);
      expect(e.name).toBe("ContractFailure");
      expect(e.message).toContain(text);
    });
  }
  it("names the source in the message and cleans the error text of the source", async () => {
    const e = await rejectionOf("reads an item with its comments", { read: () => { throw new Error(`bad\u0007${"x".repeat(400)}`); } });
    expect(e.message.startsWith('work source "fake": read(1) threw: bad ')).toBe(true);
    expect(e.message).not.toContain("\u0007");
    expect(e.message.length).toBeLessThan(400);
  });
});

describe("workSourceContract: deadline", () => {
  it("fails a call that never answers, aborts its signal and clears the timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let signal: AbortSignal | undefined;
    const c = workSourceContract(() => subjectOf({ read: (_id, s) => { signal = s; return new Promise(() => {}); } }), { timeoutMs: 20 }).find((x) => x.name === "reads an item with its comments")!;
    const p = c.run().then(
      () => new Error("passed"),
      (e: Error) => e,
    );
    await vi.advanceTimersByTimeAsync(20);
    const e = await p;
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.message).toContain("read(1) did not answer within 20 ms");
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("counts the time of all calls of a case, and handles a rejection after the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let rejectLate: ((e: Error) => void) | undefined;
    const c = workSourceContract(() => subjectOf({ addStatus: () => new Promise((_ok, no) => { rejectLate = no; }) }), { timeoutMs: 30 }).find((x) => x.name === "adds and removes a status")!;
    const p = c.run().then(
      () => new Error("passed"),
      (e: Error) => e,
    );
    await vi.advanceTimersByTimeAsync(30);
    expect((await p).message).toContain("addStatus(1, \"scf-contract-added\") did not answer within 30 ms");
    rejectLate!(new Error("late"));
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
