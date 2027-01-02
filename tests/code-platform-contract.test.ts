import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codePlatformProblem,
  CodePlatformError,
  disposeCodePlatforms,
  readCodePlatform,
  supplyCodePlatform,
  suppliedCodePlatform,
  type CodePlatform,
  type CodePlatformHandle,
  type NewChange,
} from "../src/code-platforms/contract.js";
import { fakeCodePlatform, fakeHeadSha, fakeMergeSha, platformReview } from "./fixtures/fake-code-platform.js";

// The deadline tests run on a fake setTimeout; the synchronous overrun is driven by a controlled performance.now().
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  disposeCodePlatforms("test");
  disposeCodePlatforms("other");
});
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

/** Checks and supplies `platform` the way the loader does. */
const supply = (platform: CodePlatform, plugin = "p1", owner = "test") => {
  const reports: string[] = [];
  const read = readCodePlatform(platform);
  if ("problem" in read) throw new Error(read.problem);
  const r = supplyCodePlatform({ owner, plugin, platform: read.platform, report: (x) => void reports.push(x) });
  return { r, reports };
};
const rejection = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
};
const change = (over: Record<string, unknown> = {}): NewChange => ({ repo: "o/r", head: "feature/x", base: "main", title: "T", body: "B", ...over }) as NewChange;
/** A value the contract must refuse: the one place a deliberately wrong value is passed on purpose. */
const wrong = <T>(v: unknown): T => v as T;

describe("codePlatformProblem", () => {
  const full = fakeCodePlatform().platform;
  it("accepts a full platform, also the name github (shape only)", () => {
    expect(codePlatformProblem(full)).toBeUndefined();
    expect(codePlatformProblem({ ...full, name: "github" })).toBeUndefined();
  });
  it("names the problem", () => {
    expect(codePlatformProblem(null)).toContain("object");
    expect(codePlatformProblem({ ...full, name: undefined })).toContain("needs a name");
    for (const name of ["GitLab", "-x", "a".repeat(41), 5]) expect(codePlatformProblem({ ...full, name })).toContain("lower-case");
    expect(codePlatformProblem({ ...full, comment: undefined })).toContain("comment() is missing");
    expect(codePlatformProblem({ ...full, checks: "x" })).toContain("checks must be a function");
  });
});

describe("readCodePlatform", () => {
  it("reads each part once: a getter that changes later has no effect", () => {
    let reads = 0;
    const p = {
      ...fakeCodePlatform().platform,
      get name() {
        reads++;
        return reads === 1 ? "fake" : "github";
      },
    };
    const read = readCodePlatform(p);
    expect("platform" in read && read.platform.name).toBe("fake");
    expect(reads).toBe(1);
  });
  it("reports a getter that throws", () => {
    const p = {
      ...fakeCodePlatform().platform,
      get reviews(): never {
        throw new Error("boom");
      },
    };
    expect(readCodePlatform(p)).toEqual({ problem: "the platform could not be read" });
  });
  it("refuses the name github as the built-in platform", () => {
    const read = readCodePlatform({ ...fakeCodePlatform().platform, name: "github" });
    expect(read).toEqual({ problem: 'the name "github" is the built-in platform' });
  });
  it("calls the functions of a class instance with this set to the instance", async () => {
    class Mine {
      readonly name = "mine";
      private n = 0;
      openChange() { return { id: ++this.n, url: "https://code.example/c" }; }
      updateChange() {}
      mergeChange() { return { merged: false }; }
      checks() { return []; }
      reviews() { return []; }
      comment() { return { id: "c" }; }
    }
    supply(new Mine());
    const h = suppliedCodePlatform("mine")!;
    expect((await h.openChange(change())).id).toBe(1);
    expect((await h.openChange(change())).id).toBe(2);
  });
});

describe("the registry", () => {
  it("works through the handle against the fake", async () => {
    const f = fakeCodePlatform();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    expect(h.plugin).toBe("p1");
    const opened = await h.openChange(change({ draft: true }));
    expect(opened).toEqual({ id: 1, url: "https://code.example/o/r/changes/1" });
    await h.updateChange("o/r", 1, { title: "New" });
    expect(f.changes.get(1)!.title).toBe("New");
    expect(await h.comment("o/r", 1, "hello")).toBe("n1");
    f.setChecks("o/r", "main", [{ name: "ci", state: "success" }]);
    expect(await h.checks("o/r", "main")).toEqual([{ name: "ci", state: "success" }]);
    expect(await h.checks("o/r", "other")).toEqual([]);
    expect(await h.checks("x/y", "main")).toEqual([]);
    f.addReview("o/r", 1, platformReview("r1", { submittedAt: "2026-01-01T00:00:00Z" }));
    expect(await h.reviews("o/r", 1)).toEqual([platformReview("r1", { submittedAt: "2026-01-01T00:00:00Z" })]);
    expect(await h.mergeChange("o/r", 1, { method: "squash" })).toEqual({ merged: true, sha: fakeMergeSha(1) });
    expect(await h.mergeChange("o/r", 1, { method: "squash" })).toEqual({ merged: false });
  });
  it("keeps changes of another repository apart and honours expectedHead", async () => {
    const f = fakeCodePlatform();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    await h.openChange(change());
    expect((await rejection(h.comment("o/other", 1, "x"))).message).toBe('code platform "fake": comment() failed');
    expect(await h.mergeChange("o/r", 1, { method: "merge", expectedHead: "abcdef0" })).toEqual({ merged: false });
    expect(await h.mergeChange("o/r", 1, { method: "merge", expectedHead: fakeHeadSha(1) })).toEqual({ merged: true, sha: fakeMergeSha(1) });
  });
  it("hands out copies", async () => {
    const f = fakeCodePlatform();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    await h.openChange(change());
    f.addReview("o/r", 1, platformReview("r1"));
    const got = await h.reviews("o/r", 1);
    f.changes.get(1)!.reviews[0]!.body = "changed";
    expect(got[0]!.body).toBe("ok");
  });
  it("refuses a taken name and names the first plugin", () => {
    supply(fakeCodePlatform().platform, "p1");
    expect(supply(fakeCodePlatform().platform, "p2").r).toEqual({ taken: "p1" });
    expect(suppliedCodePlatform("fake")!.plugin).toBe("p1");
  });
  it("disposes one owner only", () => {
    supply(fakeCodePlatform({ name: "one" }).platform, "p1", "test");
    supply(fakeCodePlatform({ name: "two" }).platform, "p2", "other");
    disposeCodePlatforms("test");
    expect(suppliedCodePlatform("one")).toBeUndefined();
    expect(suppliedCodePlatform("two")).toBeDefined();
  });
  it("makes a stale handle refuse without calling the plugin", async () => {
    const f = fakeCodePlatform();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    disposeCodePlatforms("test");
    expect((await rejection(h.comment("o/r", 1, "x"))).message).toContain("is no longer supplied");
    expect(f.calls).toEqual([]);
  });
  it("binds the functions when supplied", async () => {
    const f = fakeCodePlatform();
    const p = { ...f.platform };
    supply(p);
    p.openChange = () => {
      throw new Error("replaced");
    };
    expect((await suppliedCodePlatform("fake")!.openChange(change())).id).toBe(1);
  });
});

describe("the options of mergeChange (#1876)", () => {
  it("does not call the plugin when the passed signal is already aborted", async () => {
    const merge = vi.fn(() => ({ merged: true, sha: "a".repeat(40) }));
    supply({ ...fakeCodePlatform().platform, mergeChange: merge });
    const ac = new AbortController();
    ac.abort();
    expect((await rejection(suppliedCodePlatform("fake")!.mergeChange("acme/app", 1, { method: "squash" }, { signal: ac.signal }))).message).toContain("cancelled");
    expect(merge).not.toHaveBeenCalled();
  });
  it("aborts the plugin's signal on cancel, and shortens the deadline with timeoutMs", async () => {
    let seen: AbortSignal | undefined;
    supply({ ...fakeCodePlatform().platform, mergeChange: (_r, _i, _o, s) => { seen = s; return new Promise(() => undefined); } });
    const ac = new AbortController();
    const p = rejection(suppliedCodePlatform("fake")!.mergeChange("acme/app", 1, { method: "squash" }, { signal: ac.signal }));
    await vi.waitFor(() => expect(seen).toBeDefined());
    ac.abort();
    expect(seen!.aborted).toBe(true);
    expect((await p).message).toContain("was cancelled");
    const slow = rejection(suppliedCodePlatform("fake")!.mergeChange("acme/app", 1, { method: "squash" }, { timeoutMs: 20 }));
    expect((await slow).message).toContain("did not answer");
  });
});

describe("the options of checks, reviews and comment (#1968)", () => {
  it("does not call the plugin for a signal that is already aborted, and cancels a pending call at once", async () => {
    const never = vi.fn(() => new Promise<never>(() => undefined));
    supply({ ...fakeCodePlatform().platform, checks: never, reviews: never, comment: never });
    const h = suppliedCodePlatform("fake")!;
    const done = new AbortController();
    done.abort();
    for (const call of [() => h.checks("acme/app", "feat/x", { signal: done.signal }), () => h.reviews("acme/app", 1, { signal: done.signal }), () => h.comment("acme/app", 1, "x", { signal: done.signal })]) {
      expect((await rejection(call())).message).toContain("cancelled");
    }
    expect(never).not.toHaveBeenCalled();
    const ac = new AbortController();
    const pending = rejection(h.checks("acme/app", "feat/x", { signal: ac.signal }));
    await vi.waitFor(() => expect(never).toHaveBeenCalledTimes(1));
    ac.abort();
    expect((await pending).message).toContain("was cancelled");
  });
  it("shortens the deadline with timeoutMs", async () => {
    const never = () => new Promise<never>(() => undefined);
    supply({ ...fakeCodePlatform().platform, checks: never, reviews: never, comment: never });
    const h = suppliedCodePlatform("fake")!;
    for (const call of [() => h.checks("acme/app", "feat/x", { timeoutMs: 20 }), () => h.reviews("acme/app", 1, { timeoutMs: 20 }), () => h.comment("acme/app", 1, "x", { timeoutMs: 20 })]) {
      expect((await rejection(call())).message).toContain("did not answer");
    }
  });
});

describe("the options of updateChange (#1891)", () => {
  it("cancels a pending call at once, and does not call the plugin for a signal that is already aborted", async () => {
    const never = vi.fn(() => new Promise<never>(() => undefined));
    supply({ ...fakeCodePlatform().platform, updateChange: never });
    const h = suppliedCodePlatform("fake")!;
    const done = new AbortController();
    done.abort();
    expect((await rejection(h.updateChange("acme/app", 1, { title: "T" }, { signal: done.signal }))).message).toContain("cancelled");
    expect(never).not.toHaveBeenCalled();
    const ac = new AbortController();
    const pending = rejection(h.updateChange("acme/app", 1, { title: "T" }, { signal: ac.signal }));
    await vi.waitFor(() => expect(never).toHaveBeenCalledTimes(1));
    ac.abort();
    expect((await pending).message).toContain("was cancelled");
  });
  it("shortens the deadline with timeoutMs, and works as before without options", async () => {
    supply({ ...fakeCodePlatform().platform, updateChange: () => new Promise<never>(() => undefined) });
    expect((await rejection(suppliedCodePlatform("fake")!.updateChange("acme/app", 1, { title: "T" }, { timeoutMs: 20 }))).message).toContain("did not answer");
    disposeCodePlatforms("test");
    const fake = fakeCodePlatform();
    supply(fake.platform);
    fake.platform.openChange({ repo: "acme/app", head: "feat/x", base: "main", title: "T", body: "" }, new AbortController().signal);
    await suppliedCodePlatform("fake")!.updateChange("acme/app", 1, { title: "T2" });
    expect(fake.changes.get(1)?.title).toBe("T2");
  });
});

describe("the options of openChange (#1875)", () => {
  const ok = { id: 1, url: "https://code.example/c" };
  it("does not call the plugin when the passed signal is already aborted", async () => {
    const open = vi.fn(() => ok);
    supply({ ...fakeCodePlatform().platform, openChange: open });
    const ac = new AbortController();
    ac.abort();
    expect((await rejection(suppliedCodePlatform("fake")!.openChange(change(), { signal: ac.signal }))).message).toContain("cancelled");
    expect(open).not.toHaveBeenCalled();
  });
  it("aborts the plugin's signal when the passed signal aborts", async () => {
    let seen: AbortSignal | undefined;
    supply({ ...fakeCodePlatform().platform, openChange: (_c, s) => { seen = s; return new Promise(() => undefined); } });
    const ac = new AbortController();
    const p = rejection(suppliedCodePlatform("fake")!.openChange(change(), { signal: ac.signal, timeoutMs: 20 }));
    await vi.waitFor(() => expect(seen).toBeDefined());
    ac.abort();
    expect(seen!.aborted).toBe(true);
    expect((await p).message).toContain("was cancelled");
  });
  it("settles at once on cancel, even when the plugin ignores its signal", async () => {
    supply({ ...fakeCodePlatform().platform, openChange: () => new Promise(() => undefined) });
    const ac = new AbortController();
    const p = rejection(suppliedCodePlatform("fake")!.openChange(change(), { signal: ac.signal }));
    ac.abort();
    expect((await p).message).toContain("was cancelled");
  });
  it("rejects a late successful answer after cancel, and reports nothing", async () => {
    let answer!: (v: unknown) => void;
    const { reports } = supply({ ...fakeCodePlatform().platform, openChange: () => new Promise((r) => (answer = r)) });
    const ac = new AbortController();
    const p = rejection(suppliedCodePlatform("fake")!.openChange(change(), { signal: ac.signal }));
    ac.abort();
    answer({ id: 1, url: "https://code.example/c" });
    expect((await p).message).toContain("was cancelled");
    expect(reports).toEqual([]);
  });
  it("applies a timeout shorter than the contract's and ignores a longer one", async () => {
    fakeClock();
    supply({ ...fakeCodePlatform().platform, openChange: () => new Promise(() => undefined) });
    const h = suppliedCodePlatform("fake")!;
    const short = rejection(h.openChange(change(), { timeoutMs: 1000 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await short).message).toContain("did not answer within");
    const long = rejection(h.openChange(change(), { timeoutMs: 10 * 60_000 }));
    let settled = false;
    void long.then(() => void (settled = true));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await long).message).toContain("did not answer within");
  });
});
describe("the guard", () => {
  it("gives fixed words when the plugin throws or rejects, reports once, and never shows its text", async () => {
    const throwing = { ...fakeCodePlatform().platform, comment: () => { throw new Error("secret-xyz"); } };
    const { reports } = supply(throwing);
    const h = suppliedCodePlatform("fake")!;
    const e1 = await rejection(h.comment("o/r", 1, "x"));
    const e2 = await rejection(h.comment("o/r", 1, "x"));
    expect(e1).toBeInstanceOf(CodePlatformError);
    expect(e1.message).toBe('code platform "fake": comment() failed');
    expect(e2.message).toBe(e1.message);
    expect(reports).toEqual(['code platform "fake": comment() failed']);
    disposeCodePlatforms("test");
    const rejecting = { ...fakeCodePlatform().platform, comment: () => Promise.reject(new Error("secret-xyz")) };
    supply(rejecting);
    const e3 = await rejection(suppliedCodePlatform("fake")!.comment("o/r", 1, "x"));
    expect(e3.message).toBe('code platform "fake": comment() failed');
    expect(e3.message).not.toContain("secret-xyz");
  });
  it("does not let a throwing report reach the caller", async () => {
    const p = readCodePlatform({ ...fakeCodePlatform().platform, comment: () => { throw new Error("x"); } });
    if ("problem" in p) throw new Error(p.problem);
    supplyCodePlatform({ owner: "test", plugin: "p", platform: p.platform, report: () => { throw new Error("report"); } });
    expect((await rejection(suppliedCodePlatform("fake")!.comment("o/r", 1, "x"))).message).toContain("comment() failed");
  });
  it("stops at the deadline and aborts the signal", async () => {
    fakeClock();
    let signal: AbortSignal | undefined;
    supply({ ...fakeCodePlatform().platform, checks: (_r, _ref, s) => { signal = s; return new Promise(() => {}); } });
    const r = rejection(suppliedCodePlatform("fake", { timeoutMs: 50 })!.checks("o/r", "main"));
    await vi.advanceTimersByTimeAsync(49);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await r).message).toBe('code platform "fake": checks() did not answer within 50 ms');
    expect(signal!.aborted).toBe(true);
  });
  it("aborts the signal when a synchronous call overruns the deadline", async () => {
    fakeClock();
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(30);
    let signal: AbortSignal | undefined;
    supply({ ...fakeCodePlatform().platform, checks: (_r, _ref, s) => { signal = s; return []; } });
    const e = await rejection(suppliedCodePlatform("fake", { timeoutMs: 10 })!.checks("o/r", "main"));
    expect(e.message).toBe('code platform "fake": checks() did not answer within 10 ms');
    expect(signal!.aborted).toBe(true);
  });
  it("caps the calls that wait, and frees a slot when one settles", async () => {
    fakeClock();
    const resolvers: ((v: never[]) => void)[] = [];
    let reached = 0;
    supply({ ...fakeCodePlatform().platform, checks: () => { reached++; return new Promise<never[]>((r) => resolvers.push(r)); } });
    const h = suppliedCodePlatform("fake", { timeoutMs: 20 })!;
    const eight = Array.from({ length: 8 }, () => rejection(h.checks("o/r", "main")));
    await vi.advanceTimersByTimeAsync(20);
    for (const p of eight) expect((await p).message).toContain("did not answer");
    expect(reached).toBe(8);
    expect((await rejection(h.checks("o/r", "main"))).message).toContain("has 8 calls waiting");
    expect(reached).toBe(8);
    resolvers[0]!([]);
    await Promise.resolve();
    await Promise.resolve();
    const tenth = rejection(h.checks("o/r", "main"));
    await vi.advanceTimersByTimeAsync(20);
    expect((await tenth).message).toContain("did not answer");
    expect(reached).toBe(9);
  });
});

describe("bad answers", () => {
  const invalid = (fn: string) => `code platform "fake": ${fn}() gave an answer that is not valid`;
  const checkOf = (over: Record<string, unknown> = {}) => ({ name: "ci", state: "success", ...over });
  const reviewOf = (over: Record<string, unknown> = {}) => ({ id: "r1", author: "a", state: "approved", body: "", ...over });
  const cases: [string, unknown, (h: CodePlatformHandle) => Promise<unknown>][] = [
    ["openChange id 0", { id: 0, url: "https://code.example/c" }, (h) => h.openChange(change())],
    ["openChange ftp url", { id: 1, url: "ftp://x" }, (h) => h.openChange(change())],
    ["openChange url with a space", { id: 1, url: "https://code.example/a b" }, (h) => h.openChange(change())],
    ["updateChange answering something", { ok: true }, (h) => h.updateChange("o/r", 1, { title: "x" })],
    ["mergeChange merged as text", { merged: "yes" }, (h) => h.mergeChange("o/r", 1, { method: "merge" })],
    ["mergeChange bad sha", { merged: true, sha: "xyz" }, (h) => h.mergeChange("o/r", 1, { method: "merge" })],
    ["checks not an array", { name: "ci" }, (h) => h.checks("o/r", "main")],
    ["checks 501 entries", Array.from({ length: 501 }, () => checkOf()), (h) => h.checks("o/r", "main")],
    ["checks bad state", [checkOf({ state: "red" })], (h) => h.checks("o/r", "main")],
    ["checks control character", [checkOf({ name: "a\u0000b" })], (h) => h.checks("o/r", "main")],
    ["checks name too long", [checkOf({ name: "a".repeat(201) })], (h) => h.checks("o/r", "main")],
    ["reviews duplicate ids", [reviewOf(), reviewOf()], (h) => h.reviews("o/r", 1)],
    ["reviews body too long", [reviewOf({ body: "a".repeat(100_001) })], (h) => h.reviews("o/r", 1)],
    ["reviews bad date", [reviewOf({ submittedAt: "not a date" })], (h) => h.reviews("o/r", 1)],
    ["reviews author with a control character", [reviewOf({ author: "a\nb" })], (h) => h.reviews("o/r", 1)],
    ["comment without id", {}, (h) => h.comment("o/r", 1, "x")],
  ];
  it.each(cases)("refuses %s", async (title, answer, run) => {
    const fn = title.split(" ")[0]!;
    supply({ ...fakeCodePlatform().platform, [fn]: () => answer });
    const e = await rejection(run(suppliedCodePlatform("fake")!));
    expect(e).toBeInstanceOf(CodePlatformError);
    expect(e.message).toBe(invalid(fn));
  });
  it("reports each problem once", async () => {
    const { reports } = supply({ ...fakeCodePlatform().platform, comment: () => ({}) });
    const h = suppliedCodePlatform("fake")!;
    await rejection(h.comment("o/r", 1, "x"));
    await rejection(h.comment("o/r", 1, "x"));
    expect(reports).toEqual([invalid("comment")]);
  });
  it("drops sha when not merged and strips extra fields", async () => {
    supply({ ...fakeCodePlatform().platform, mergeChange: () => ({ merged: false, sha: "abcdef0", extra: 1 }) });
    expect(await suppliedCodePlatform("fake")!.mergeChange("o/r", 1, { method: "merge" })).toEqual({ merged: false });
  });
});

describe("bad arguments", () => {
  const f = fakeCodePlatform();
  const calls: [string, (h: CodePlatformHandle) => Promise<unknown>][] = [
    ["repo without a slash", (h) => h.openChange(change({ repo: "noslash" }))],
    ["repo with ..", (h) => h.checks("a/../b", "main")],
    ["repo with an empty segment", (h) => h.reviews("a//b", 1)],
    ["head equal to base", (h) => h.openChange(change({ head: "main" }))],
    ["head starting with a dash", (h) => h.openChange(change({ head: "-x" }))],
    ["ref with ..", (h) => h.checks("o/r", "a..b")],
    ["id 0", (h) => h.comment("o/r", 0, "x")],
    ["id 1.5", (h) => h.reviews("o/r", 1.5)],
    ["empty title", (h) => h.openChange(change({ title: "" }))],
    ["title with a newline", (h) => h.openChange(change({ title: "a\nb" }))],
    ["body too long", (h) => h.comment("o/r", 1, "a".repeat(100_001))],
    ["draft as text", (h) => h.openChange(change({ draft: "yes" }))],
    ["empty edit", (h) => h.updateChange("o/r", 1, {})],
    ["edit with a bad state", (h) => h.updateChange("o/r", 1, wrong({ state: "gone" }))],
    ["merge method fast", (h) => h.mergeChange("o/r", 1, wrong({ method: "fast" }))],
    ["expectedHead zz", (h) => h.mergeChange("o/r", 1, { method: "merge", expectedHead: "zz" })],
    ["a change whose getter throws", (h) => h.openChange(wrong({ get repo(): never { throw new Error("boom"); } }))],
  ];
  it.each(calls)("refuses %s before the plugin is called", async (_title, run) => {
    supply(f.platform);
    const e = await rejection(run(suppliedCodePlatform("fake")!));
    expect(e).toBeInstanceOf(CodePlatformError);
    expect(e.message).toMatch(/^code platform "fake": \w+\(\) got .+ that is not valid$/);
    expect(f.calls).toEqual([]);
  });
  it("refuses an oversized list of checks or reviews without reading any entry", async () => {
    let entryReads = 0;
    const oversized = (n: number) =>
      new Proxy(Array.from({ length: n }, () => ({ name: "ci", state: "success" })), {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) entryReads++;
          return Reflect.get(target, key, receiver);
        },
      });
    supply({ ...fakeCodePlatform().platform, checks: () => oversized(501), reviews: () => oversized(1001) });
    const h = suppliedCodePlatform("fake")!;
    expect((await rejection(h.checks("o/r", "main"))).message).toBe('code platform "fake": checks() gave an answer that is not valid');
    expect((await rejection(h.reviews("o/r", 1))).message).toBe('code platform "fake": reviews() gave an answer that is not valid');
    expect(entryReads).toBe(0);
  });
  it("hands the plugin a frozen copy with the known keys only", async () => {
    let seen: NewChange | undefined;
    supply({ ...fakeCodePlatform().platform, openChange: (c) => { seen = c; return { id: 1, url: "https://code.example/c" }; } });
    await suppliedCodePlatform("fake")!.openChange(change({ extra: "x" }));
    expect(Object.isFrozen(seen)).toBe(true);
    expect(seen).toEqual(change());
    expect(Object.keys(seen!)).not.toContain("extra");
  });
});

describe("the change lookups (#2202)", () => {
  const url = "https://code.example/o/r/changes/1";
  const full = fakeCodePlatform().platform;
  const seeded = () => {
    const f = fakeCodePlatform();
    f.branch("o/r", "main", "c".repeat(40));
    f.branch("o/r", "feature/x", fakeHeadSha(1));
    return f;
  };
  it("codePlatformProblem accepts none or all three, and refuses one or two", () => {
    expect(codePlatformProblem({ ...full, findChange: undefined, changeState: undefined, branchMerged: undefined })).toBeUndefined();
    expect(codePlatformProblem(full)).toBeUndefined();
    const two = codePlatformProblem({ ...full, changeState: undefined, branchMerged: undefined });
    expect(two).toContain("come together");
    expect(two).toContain("changeState()");
    expect(two).toContain("branchMerged()");
    expect(codePlatformProblem({ ...full, branchMerged: undefined })).toContain("branchMerged() is missing");
    expect(codePlatformProblem({ ...full, findChange: "x" })).toBe("findChange must be a function");
    expect(codePlatformProblem({ ...full, changeState: 5 })).toBe("changeState must be a function");
  });
  it("readCodePlatform reads the lookups once, refuses a getter that throws and gives them this", async () => {
    let reads = 0;
    const p = { ...full };
    Object.defineProperty(p, "findChange", { get: () => (reads++, full.findChange) });
    const read = readCodePlatform(p);
    expect("platform" in read).toBe(true);
    expect(reads).toBe(1);
    const bad = { ...full };
    Object.defineProperty(bad, "changeState", {
      get: () => {
        throw new Error("no");
      },
    });
    expect(readCodePlatform(bad)).toEqual({ problem: "the platform could not be read" });
    class Counting {
      readonly name = "counting";
      n = 0;
      openChange = full.openChange;
      updateChange = full.updateChange;
      mergeChange = full.mergeChange;
      checks = full.checks;
      reviews = full.reviews;
      comment = full.comment;
      findChange() {
        this.n++;
        return null;
      }
      changeState() {
        return "gone" as const;
      }
      branchMerged() {
        return "gone" as const;
      }
    }
    const inst = new Counting();
    supply(inst);
    expect(await suppliedCodePlatform("counting")!.findChange!("o/r", "feature/x")).toBeNull();
    expect(inst.n).toBe(1);
  });
  it("finds, tells the state and tells the merge through the handle", async () => {
    const f = seeded();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    expect(await h.findChange!("o/r", "feature/x")).toBeNull();
    expect(await h.branchMerged!("o/r", "main", "feature/x")).toBe("not_merged");
    const opened = await h.openChange(change());
    expect(await h.findChange!("o/r", "feature/x")).toEqual({ id: 1, url });
    expect(opened.id).toBe(1);
    expect(await h.changeState!("o/r", 1)).toBe("open");
    await h.mergeChange("o/r", 1, { method: "merge" });
    expect(await h.findChange!("o/r", "feature/x")).toBeNull();
    expect(await h.changeState!("o/r", 1)).toBe("merged");
    expect(await h.branchMerged!("o/r", "main", "feature/x")).toBe("merged");
    expect(await h.branchMerged!("o/r", "main", fakeHeadSha(1))).toBe("merged");
    expect(await h.branchMerged!("o/r", "main", "no/such")).toBe("gone");
    expect(await h.branchMerged!("o/r", "nobase", "feature/x")).toBe("gone");
  });
  it("tells a closed change, gone for an unknown id and for another repository", async () => {
    const f = seeded();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    await h.openChange(change());
    await h.updateChange("o/r", 1, { state: "closed" });
    expect(await h.changeState!("o/r", 1)).toBe("closed");
    expect(await h.findChange!("o/r", "feature/x")).toBeNull();
    expect(await h.changeState!("o/r", 99)).toBe("gone");
    expect(await h.changeState!("o/other", 1)).toBe("gone");
  });
  it("gives no lookups on the handle of a platform without them, next to one with them", () => {
    supply({ ...full, findChange: undefined, changeState: undefined, branchMerged: undefined, name: "plain" }, "p1");
    supply(full, "p2");
    const plain = suppliedCodePlatform("plain")!;
    expect([plain.findChange, plain.changeState, plain.branchMerged]).toEqual([undefined, undefined, undefined]);
    expect(typeof suppliedCodePlatform("fake")!.findChange).toBe("function");
  });
  it("refuses bad answers in fixed words, and reports each once", async () => {
    const table: [string, Partial<CodePlatform>, (h: CodePlatformHandle) => Promise<unknown>][] = [
      ["findChange", { findChange: () => undefined as never }, (h) => h.findChange!("o/r", "f")],
      ["findChange", { findChange: () => ({ id: 0, url }) }, (h) => h.findChange!("o/r", "f")],
      ["findChange", { findChange: () => ({ id: 1, url: "ftp://example.invalid/x" }) }, (h) => h.findChange!("o/r", "f")],
      ["changeState", { changeState: () => "opened" as never }, (h) => h.changeState!("o/r", 1)],
      ["changeState", { changeState: () => 5 as never }, (h) => h.changeState!("o/r", 1)],
      ["branchMerged", { branchMerged: () => "yes" as never }, (h) => h.branchMerged!("o/r", "main", "f")],
      ["branchMerged", { branchMerged: () => null as never }, (h) => h.branchMerged!("o/r", "main", "f")],
    ];
    for (const [fn, patch, run] of table) {
      const { reports } = supply({ ...full, ...patch });
      const h = suppliedCodePlatform("fake")!;
      const message = `code platform "fake": ${fn}() gave an answer that is not valid`;
      expect((await rejection(run(h))).message).toBe(message);
      expect((await rejection(run(h))).message).toBe(message);
      expect(reports).toEqual([message]);
      disposeCodePlatforms("test");
    }
  });
  it("refuses bad arguments before the plugin is called", async () => {
    const f = fakeCodePlatform();
    supply(f.platform);
    const h = suppliedCodePlatform("fake")!;
    const refused = [
      h.findChange!("o/r", "-x"),
      h.findChange!("noslash", "f"),
      h.changeState!("o/r", 0),
      h.branchMerged!("o/r", "a..b", "f"),
      h.branchMerged!("o/r", "main", "/x"),
    ];
    for (const p of refused) expect((await rejection(p)).message).toContain("that is not valid");
    expect(f.calls).toEqual([]);
  });
  it("guards the deadline and the cancel, and never shows the text of a failure", async () => {
    const f = fakeCodePlatform();
    let called = 0;
    supply({ ...f.platform, changeState: () => (called++, "open" as const) });
    const aborted = AbortSignal.abort();
    expect((await rejection(suppliedCodePlatform("fake")!.changeState!("o/r", 1, { signal: aborted }))).message).toContain("was not called");
    expect(called).toBe(0);
    disposeCodePlatforms("test");
    const ctl = new AbortController();
    supply({ ...f.platform, findChange: () => new Promise<never>(() => {}) });
    const pending = rejection(suppliedCodePlatform("fake")!.findChange!("o/r", "f", { signal: ctl.signal }));
    ctl.abort();
    expect((await pending).message).toContain("was cancelled");
    disposeCodePlatforms("test");
    fakeClock();
    supply({ ...f.platform, branchMerged: () => new Promise<never>(() => {}) });
    const slow = rejection(suppliedCodePlatform("fake")!.branchMerged!("o/r", "main", "f", { timeoutMs: 20 }));
    await vi.advanceTimersByTimeAsync(20);
    expect((await slow).message).toContain("did not answer");
    disposeCodePlatforms("test");
    supply({
      ...f.platform,
      findChange: () => {
        throw new Error("secret-xyz");
      },
    });
    const e = await rejection(suppliedCodePlatform("fake")!.findChange!("o/r", "f"));
    expect(e.message).toBe('code platform "fake": findChange() failed');
    expect(e).toBeInstanceOf(CodePlatformError);
  });
});
