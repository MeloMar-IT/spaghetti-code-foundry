// The records and the at-most-once rules of the pull requests a run opens and merges through a plugin code platform (#1876).
// Unit tests: the fake platform, a temporary data folder, no process and no server.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform, suppliedCodePlatform, type CodePlatform } from "../src/code-platforms/contract.js";
import {
  changesFile, mergeWithPlatform, openWithPlatform, PLATFORM_URL_TOO_LONG, platformNotOpened, platformUnknownOutcome, readChanges, withChangeFile, withChangeLock, writeChanges,
  type ChangeRecord, type PlatformCall, type Reply,
} from "../src/engine/repo-broker-platform.js";
import { fakeCodePlatform } from "./fixtures/fake-code-platform.js";

let data: string;
let n = 0;
beforeAll(() => {
  data = mkdtempSync(join(tmpdir(), "broker-platform-"));
});
afterAll(() => rmSync(data, { recursive: true, force: true }));
afterEach(() => disposeCodePlatforms("test"));

const reply: Reply = (outcome, text, prefix = "", pullRequest) => ({ outcome, output: prefix ? `${prefix}\n${text}` : text, ...(pullRequest ? { pullRequest } : {}) });
const OPEN = { op: "pull-request", head: "feat/x", base: "main", title: "T" } as const;
const MERGE = { op: "merge", head: "feat/x" } as const;

/** A platform from the fake one, with some functions replaced. */
function supply(over: Partial<CodePlatform> = {}, fake = fakeCodePlatform()) {
  const read = readCodePlatform({ ...fake.platform, ...over });
  if (!("platform" in read)) throw new Error(read.problem);
  expect(supplyCodePlatform({ owner: "test", plugin: "p", platform: read.platform, report: () => undefined })).toBe("ok");
  return fake;
}
const rig = (over: Partial<PlatformCall> = {}): PlatformCall => ({ handle: suppliedCodePlatform("fake")!, platform: "fake", repository: "acme/app", runId: `run${++n}`, data, timeoutMs: 5000, reply, ...over });
const records = (c: PlatformCall): ChangeRecord[] => {
  const list = readChanges(changesFile(data, c.runId), c.runId);
  if ("problem" in list) throw new Error(list.problem);
  return list;
};

describe("the records file", () => {
  it("refuses an address that is longer once normalised than a record keeps, and keeps the records readable", async () => {
    let calls = 0;
    supply({
      // 400 letters of 2 bytes each: 421 characters as answered, 2421 once the address is percent-encoded
      openChange: () => {
        calls++;
        return { id: 1, url: `https://code.example/${"\u00e9".repeat(400)}` };
      },
    });
    const c = rig();
    const res = await openWithPlatform(c, OPEN);
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain(PLATFORM_URL_TOO_LONG);
    expect(readChanges(changesFile(data, c.runId), c.runId)).not.toHaveProperty("problem");
    // the intent is kept, so the next open does not call the platform again
    expect(await openWithPlatform(c, OPEN)).toMatchObject({ outcome: "failed", output: platformUnknownOutcome("feat/x") });
    expect(calls).toBe(1);
  });

  it("reads a missing file as an empty list and refuses what it cannot check", () => {
    const file = changesFile(data, "recs");
    expect(readChanges(file, "recs")).toEqual([]);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{not json");
    expect(readChanges(file, "recs")).toHaveProperty("problem");
    writeFileSync(file, JSON.stringify({ version: 1, runId: "other", changes: [] }));
    expect(readChanges(file, "recs")).toHaveProperty("problem");
    const many = Array.from({ length: 101 }, (_, i) => ({ repository: "a/b", platform: "fake", branch: `b${i}`, state: "opened" }));
    writeFileSync(file, JSON.stringify({ version: 1, runId: "recs", changes: many }));
    expect(readChanges(file, "recs")).toHaveProperty("problem");
  });

  it("writes whole, leaves no temporary file, and refuses a run id that could name another path", () => {
    const file = changesFile(data, "recs2");
    const one: ChangeRecord = { repository: "a/b", platform: "fake", branch: "x", state: "opened", id: 1, url: "https://code.example/1" };
    writeChanges(file, "recs2", [one]);
    expect(readChanges(file, "recs2")).toEqual([one]);
    expect(readdirSync(dirname(file)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(() => changesFile(data, "../x")).toThrow();
    expect(() => writeChanges(file, "recs2", Array.from({ length: 101 }, () => one))).toThrow();
  });

  it("runs every read-modify-write one after another", async () => {
    const file = changesFile(data, "queue");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = withChangeFile(file, async () => {
      order.push("a");
      await gate;
      order.push("a-end");
    });
    const fast = withChangeFile(file, () => {
      order.push("b");
    });
    // the first one is held open until released: a second one that ran at once would land between its two steps
    await vi.waitFor(() => expect(order).toEqual(["a"]));
    release();
    await Promise.all([slow, fast]);
    expect(order).toEqual(["a", "a-end", "b"]);
  });
});

describe("the lock", () => {
  it("lets one run at a time and answers cancelled to a waiter that is cancelled", async () => {
    let release!: () => void;
    const first = withChangeLock("k", undefined, () => new Promise<string>((r) => (release = () => r("first"))));
    const ac = new AbortController();
    const second = withChangeLock("k", ac.signal, async () => "second");
    ac.abort();
    expect(await second).toBe("cancelled");
    release();
    expect(await first).toBe("first");
    expect(await withChangeLock("k", undefined, async () => "third")).toBe("third");
  });
});

describe("open", () => {
  it("records the pull request and answers a second open from the record with no call", async () => {
    const fake = supply();
    const c = rig();
    const first = await openWithPlatform(c, OPEN);
    expect(first).toMatchObject({ outcome: "done", output: "https://code.example/acme/app/changes/1" });
    expect(records(c)).toEqual([{ repository: "acme/app", platform: "fake", branch: "feat/x", state: "opened", id: 1, url: "https://code.example/acme/app/changes/1" }]);
    const again = await openWithPlatform(c, OPEN);
    expect(again).toMatchObject({ outcome: "done" });
    expect(again.output).toContain("already opened by this run");
    expect(again.output.split("\n").pop()).toBe("https://code.example/acme/app/changes/1");
    expect(fake.calls).toEqual(["openChange acme/app feat/x"]);
  });

  it("makes one call for two opens started together", async () => {
    const fake = supply();
    const c = rig();
    const both = await Promise.all([openWithPlatform(c, OPEN), openWithPlatform(c, OPEN)]);
    expect(both.map((r) => r.outcome)).toEqual(["done", "done"]);
    expect(fake.calls).toHaveLength(1);
  });

  it("keeps the intent when the plugin throws, and refuses a later open as no known outcome", async () => {
    const calls: string[] = [];
    supply({ openChange: () => (calls.push("open"), Promise.reject(new Error("plugin words"))) });
    const c = rig();
    const first = await openWithPlatform(c, OPEN);
    expect(first.outcome).toBe("failed");
    expect(first.output).not.toContain("plugin words");
    expect(records(c)[0]).toMatchObject({ branch: "feat/x", state: "opening" });
    const second = await openWithPlatform(c, OPEN);
    expect(second).toMatchObject({ outcome: "failed", output: platformUnknownOutcome("feat/x") });
    expect(calls).toHaveLength(1);
  });

  it("reports failure with the address in the text when the outcome cannot be written", async () => {
    const runId = `run${++n}`;
    const file = changesFile(data, runId);
    supply({
      openChange: () => {
        // the records file becomes a non-empty folder: the write after the call cannot replace it
        rmSync(file, { force: true });
        mkdirSync(file);
        writeFileSync(join(file, "x"), "");
        return { id: 1, url: "https://code.example/acme/app/changes/1" };
      },
    });
    const res = await openWithPlatform(rig({ runId }), OPEN);
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain("https://code.example/acme/app/changes/1");
    expect(res.pullRequest).toBeUndefined();
  });

  it("makes no call when the records file cannot be read", async () => {
    const fake = supply();
    const c = rig();
    mkdirSync(dirname(changesFile(data, c.runId)), { recursive: true });
    writeFileSync(changesFile(data, c.runId), "{broken");
    const res = await openWithPlatform(c, OPEN);
    expect(res.outcome).toBe("failed");
    expect(fake.calls).toEqual([]);
  });

  it("keeps both branches' records when two are opened at the same time", async () => {
    const answers: (() => void)[] = [];
    supply({
      openChange: (change) => new Promise((resolve) => answers.push(() => resolve(fakeOpen(change.head)))),
    });
    const c = rig();
    const both = Promise.all([openWithPlatform(c, { ...OPEN, head: "feat/a" }), openWithPlatform(c, { ...OPEN, head: "feat/b" })]);
    // both calls are in flight before either answers
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers.forEach((answer) => answer());
    await both;
    expect(records(c).map((r) => [r.branch, r.state]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1))).toEqual([["feat/a", "opened"], ["feat/b", "opened"]]);
  });

  it("makes no call and answers cancelled when cancelled while it waits for the same branch", async () => {
    let release!: () => void;
    const calls: string[] = [];
    supply({
      openChange: (change) => {
        calls.push(change.head);
        return new Promise((r) => (release = () => r(fakeOpen(change.head))));
      },
    });
    const c = rig();
    const first = openWithPlatform(c, OPEN);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const ac = new AbortController();
    const second = openWithPlatform({ ...c, signal: ac.signal }, OPEN);
    ac.abort();
    expect(await second).toMatchObject({ outcome: "failed", output: expect.stringContaining("cancelled") });
    release();
    expect((await first).outcome).toBe("done");
    expect(calls).toHaveLength(1);
  });
});

const fakeOpen = (head: string) => ({ id: head.length + 10 + head.charCodeAt(head.length - 1), url: `https://code.example/acme/app/changes/${head.replace("/", "-")}` });

describe("merge", () => {
  it("refuses a branch this run did not open, with no call", async () => {
    const fake = supply();
    const res = await mergeWithPlatform(rig(), MERGE);
    expect(res).toMatchObject({ outcome: "failed", output: platformNotOpened("feat/x") });
    expect(fake.calls).toEqual([]);
  });

  it("refuses another repository's pull request of the same branch name", async () => {
    const fake = supply();
    const c = rig();
    await openWithPlatform(c, OPEN);
    const res = await mergeWithPlatform({ ...c, repository: "acme/other" }, MERGE);
    expect(res.output).toBe(platformNotOpened("feat/x"));
    expect(fake.calls).toEqual(["openChange acme/app feat/x"]);
  });

  it("squash-merges the pull request the run opened, once", async () => {
    const mergeCalls: unknown[] = [];
    const fake = fakeCodePlatform();
    const original = fake.platform.mergeChange.bind(fake.platform);
    supply({ mergeChange: (repo, id, options, signal) => (mergeCalls.push(options), original(repo, id, options, signal)) }, fake);
    const c = rig();
    await openWithPlatform(c, OPEN);
    const res = await mergeWithPlatform(c, MERGE);
    expect(res.outcome).toBe("done");
    expect(res.output).toMatch(/^merged pull request \d+ as [0-9a-f]{40}$/);
    expect(mergeCalls).toEqual([{ method: "squash" }]);
    expect(records(c)[0]).toMatchObject({ state: "merged" });
    const again = await mergeWithPlatform(c, MERGE);
    expect(again.outcome).toBe("done");
    expect(mergeCalls).toHaveLength(1);
    // a merged pull request is not opened again
    expect((await openWithPlatform(c, OPEN)).outcome).toBe("failed");
  });

  it("puts the record back to opened when the platform did not merge", async () => {
    supply({ mergeChange: () => ({ merged: false }) });
    const c = rig();
    await openWithPlatform(c, OPEN);
    const res = await mergeWithPlatform(c, MERGE);
    expect(res.outcome).toBe("failed");
    expect(records(c)[0]).toMatchObject({ state: "opened" });
  });

  it("keeps the intent when the plugin throws, and refuses a rerun", async () => {
    let calls = 0;
    supply({ mergeChange: () => (calls++, Promise.reject(new Error("plugin words"))) });
    const c = rig();
    await openWithPlatform(c, OPEN);
    const first = await mergeWithPlatform(c, MERGE);
    expect(first.outcome).toBe("failed");
    expect(first.output).not.toContain("plugin words");
    expect(records(c)[0]).toMatchObject({ state: "merging" });
    const second = await mergeWithPlatform(c, MERGE);
    expect(second).toMatchObject({ outcome: "failed", output: platformUnknownOutcome("feat/x") });
    expect(calls).toBe(1);
  });

  it("reports failure with the commit in the text when the outcome cannot be written", async () => {
    const runId = `run${++n}`;
    const file = changesFile(data, runId);
    const fake = fakeCodePlatform();
    supply({
      mergeChange: () => {
        rmSync(file, { force: true });
        mkdirSync(file);
        writeFileSync(join(file, "x"), "");
        return { merged: true, sha: "c".repeat(40) };
      },
    }, fake);
    const c = rig({ runId });
    await openWithPlatform(c, OPEN);
    const res = await mergeWithPlatform(c, MERGE);
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain("c".repeat(40));
    expect(res.output).toContain("merged pull request");
  });

  it("aborts the platform's signal and answers cancelled when cancelled during the call", async () => {
    let seen: AbortSignal | undefined;
    supply({
      mergeChange: (_r, _i, _o, signal) => {
        seen = signal;
        return new Promise(() => undefined);
      },
    });
    const ac = new AbortController();
    const c = rig({ signal: ac.signal });
    await openWithPlatform(c, OPEN);
    const pending = mergeWithPlatform(c, MERGE);
    await vi.waitFor(() => expect(seen).toBeDefined());
    ac.abort();
    const res = await pending;
    expect(res.outcome).toBe("failed");
    expect(res.output).toContain("cancelled");
    expect(seen?.aborted).toBe(true);
  });
});
