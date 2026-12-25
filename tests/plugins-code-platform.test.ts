import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codePlatformContract } from "../src/code-platforms/contract-suite.js";
import { disposeCodePlatforms, supplyCodePlatform, suppliedCodePlatform, type CodePlatform } from "../src/code-platforms/contract.js";
import { ContractFailure } from "../src/work-sources/contract-suite.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";
import { suppliedWorkSource } from "../src/work-sources/contract.js";
import { fakeCodePlatform } from "./fixtures/fake-code-platform.js";
import { fakeWorkSource } from "./fixtures/fake-work-source.js";

const entry = (module: string): PluginEntry => ({ module, options: {} });
const failure = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
/** A platform that the loader must refuse: the one place a deliberately wrong value is passed on purpose. */
const invalid = (platform: unknown): CodePlatform => platform as CodePlatform;

const loaded: PluginRegistry[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const r of loaded.splice(0)) r.dispose?.();
});
const load = async (registers: ((api: PluginApi) => unknown)[]): Promise<PluginRegistry> => {
  const reg = await loadPlugins(registers.map((_, i) => entry(`/abs/p${i}.mjs`)), {
    blockedDirs: [],
    resolve: (s) => s,
    importModule: async (url) => ({ register: registers[Number(/p(\d+)\.mjs/.exec(url)![1])] }),
  });
  loaded.push(reg);
  return reg;
};

describe("api.codePlatform", () => {
  it("registers a platform, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.codePlatform(fakeCodePlatform().platform)]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "code-platform", name: "fake" }]);
    expect(suppliedCodePlatform("fake")).toBeDefined();
    reg.dispose!();
    expect(suppliedCodePlatform("fake")).toBeUndefined();
  });
  it("refuses a platform without reviews, naming it", async () => {
    const { reviews: _gone, ...rest } = fakeCodePlatform().platform;
    const err = await failure(load([(api) => api.codePlatform(invalid(rest))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("reviews");
  });
  it("refuses a second call by the same plugin", async () => {
    const err = await failure(
      load([
        (api) => {
          api.codePlatform(fakeCodePlatform().platform);
          api.codePlatform(fakeCodePlatform({ name: "other" }).platform);
        },
      ]),
    );
    expect(err.message).toContain("only be called once");
  });
  it("refuses a call after register ended and supplies nothing", async () => {
    let kept: PluginApi | undefined;
    await load([
      (api) => {
        kept = api;
      },
    ]);
    expect(() => kept!.codePlatform(fakeCodePlatform().platform)).toThrow("only be called while register(api) runs");
    expect(suppliedCodePlatform("fake")).toBeUndefined();
  });
  it("refuses the name github", async () => {
    const err = await failure(load([(api) => api.codePlatform({ ...fakeCodePlatform().platform, name: "github" })]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("built-in");
    expect(suppliedCodePlatform("github")).toBeUndefined();
  });
  it("goes on when two plugins use one name and keeps the first", async () => {
    const reg = await load([(api) => api.codePlatform(fakeCodePlatform().platform), (api) => api.codePlatform(fakeCodePlatform().platform)]);
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.plugin).toBe("p1.mjs");
    expect(reg.problems[0]!.reason).toContain('"p0.mjs"');
    expect(suppliedCodePlatform("fake")!.plugin).toBe("p0.mjs");
    expect(reg.plugins[1]!.registered).toEqual([]);
  });
  it("removes an earlier plugin's platform when a later plugin fails the start", async () => {
    const err = await failure(
      load([
        (api) => api.codePlatform(fakeCodePlatform().platform),
        () => {
          throw new Error("boom");
        },
      ]),
    );
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(suppliedCodePlatform("fake")).toBeUndefined();
  });
  it("lists a work source and a code platform of one plugin", async () => {
    const reg = await load([
      (api) => {
        api.workSource(fakeWorkSource().source);
        api.codePlatform(fakeCodePlatform().platform);
      },
    ]);
    expect(reg.plugins[0]!.registered).toEqual([
      { point: "work-source", name: "fake" },
      { point: "code-platform", name: "fake" },
    ]);
    expect(suppliedWorkSource("fake")).toBeDefined();
    expect(suppliedCodePlatform("fake")).toBeDefined();
  });
  it("reports the api version 0.11", async () => {
    let version = "";
    await load([
      (api) => {
        version = api.version;
      },
    ]);
    expect(version).toBe("0.11");
  });
  it("lets the fake work through a loaded plugin", async () => {
    const f = fakeCodePlatform();
    await load([(api) => api.codePlatform(f.platform)]);
    const h = suppliedCodePlatform("fake")!;
    const opened = await h.openChange({ repo: "o/r", head: "feature/x", base: "main", title: "T", body: "B" });
    expect(await h.comment("o/r", opened.id, "hi")).toBe("n1");
    expect(f.changes.get(opened.id)!.comments).toEqual([{ id: "n1", body: "hi" }]);
  });
});

describe("a plugin file loaded by the real loader", () => {
  it("is guarded when called, reports the failure in its registry, and refuses after dispose", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scf-code-platform-"));
    try {
      const file = join(dir, "demo.mjs");
      writeFileSync(
        file,
        `export function register(api) {
  api.codePlatform({
    name: "demo",
    openChange() { return { id: 7, url: "https://example.invalid/c/7" }; },
    updateChange() {},
    mergeChange() { return { merged: false }; },
    checks() { return []; },
    reviews() { throw new Error("secret-xyz"); },
    comment() { return { id: "c1" }; },
  });
}\n`,
      );
      const reg = await loadPlugins([entry(file)], { blockedDirs: [] });
      loaded.push(reg);
      expect(reg.plugins[0]!.registered).toEqual([{ point: "code-platform", name: "demo" }]);
      const h = suppliedCodePlatform("demo")!;
      expect((await h.openChange({ repo: "o/r", head: "f", base: "main", title: "T", body: "" })).id).toBe(7);
      const err = await failure(h.reviews("o/r", 7));
      expect(err.message).toBe('code platform "demo": reviews() failed');
      expect(reg.problems).toEqual([{ plugin: "demo.mjs", reason: 'code platform "demo": reviews() failed' }]);
      expect(JSON.stringify(reg.problems)).not.toContain("secret-xyz");
      reg.dispose!();
      expect((await failure(h.comment("o/r", 7, "x"))).message).toContain("is no longer supplied");
      expect(suppliedCodePlatform("demo")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- the contract suite (#1874) ----
type Patch = Partial<Record<keyof CodePlatform, unknown>>;
const patchOf = (p: Patch): Partial<CodePlatform> => p as Partial<CodePlatform>;
const subjectOf = (patch: Patch = {}, over: Record<string, unknown> = {}) => {
  const f = fakeCodePlatform();
  f.setChecks("o/r", "feature/x", [{ name: "build", state: "success", url: "https://example.invalid/ci/1" }]);
  return { platform: { ...f.platform, ...patchOf(patch) }, repo: "o/r", head: "feature/x", base: "main", missing: 99, ...over };
};
const CASES = codePlatformContract(() => subjectOf()).map((c) => c.name);
const caseOf = (name: string, patch: Patch, o?: { timeoutMs?: number }) => codePlatformContract(() => subjectOf(patch), o).find((c) => c.name === name)!;
const rejectionOf = async (name: string, patch: Patch, o?: { timeoutMs?: number }): Promise<Error> => failure(caseOf(name, patch, o).run());

describe("codePlatformContract: the fake passes", () => {
  for (const name of CASES) {
    it(`fake: ${name}`, async () => {
      await expect(caseOf(name, {}).run()).resolves.toBeUndefined();
    });
  }
  it("lists ten unique cases and builds the subject only when a case runs", async () => {
    let made = 0;
    const cases = codePlatformContract(() => (made++, subjectOf()));
    expect(cases).toHaveLength(10);
    expect(new Set(cases.map((c) => c.name)).size).toBe(10);
    expect(cases[0]!.name).toBe("has a valid name and all six functions");
    expect(cases[9]!.name).toBe("fails for a change that is not there");
    expect(made).toBe(0);
    await cases[1]!.run();
    expect(made).toBe(1);
  });
  it("throws TypeError for bad arguments", () => {
    expect(() => codePlatformContract(5 as never)).toThrow(TypeError);
    for (const timeoutMs of [0, 30001, 1.5]) expect(() => codePlatformContract(() => subjectOf(), { timeoutMs })).toThrow(TypeError);
  });
  it("imports no test framework", () => {
    const text = readFileSync(new URL("../src/code-platforms/contract-suite.ts", import.meta.url), "utf8");
    expect(text).not.toMatch(/from "vitest"|from "node:test"/);
  });
});

describe("codePlatformContract: the subject", () => {
  it("fails with 'the subject is not valid' for a bad subject", async () => {
    const run = (over: Record<string, unknown>) => failure(codePlatformContract(() => subjectOf({}, over))[1]!.run());
    expect((await run({ missing: 0 })).message).toContain("the subject is not valid: missing");
    expect((await run({ base: "feature/x" })).message).toContain("the subject is not valid: head and base must differ");
    expect((await run({ repo: "nope" })).message).toContain("the subject is not valid: repo");
    expect((await run({ platform: undefined })).message).toContain("the subject is not valid: platform is missing");
  });
  it("fails with the text of a make() that throws, or that never answers", async () => {
    const e = await failure(
      codePlatformContract(() => {
        throw new Error("boom");
      })[0]!.run(),
    );
    expect(e.message).toBe("the subject could not be made: boom");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = failure(codePlatformContract(() => new Promise<never>(() => {}), { timeoutMs: 20 })[0]!.run());
    await vi.advanceTimersByTimeAsync(20);
    expect((await p).message).toContain("could not be made");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("codePlatformContract: broken platforms fail the matching case", () => {
  const review = (id: string, over: Record<string, unknown> = {}) => ({ id, author: "a", state: "approved", body: "", ...over });
  const merged = () => ({ merged: true, sha: "abc1234" });
  const cases: [string, number, Patch, string][] = [
    ["a missing reviews", 0, { reviews: undefined }, "reviews() is missing"],
    ["a bad name", 0, { name: "Bad" }, "lower-case"],
    ["open id 0", 1, { openChange: () => ({ id: 0, url: "https://example.invalid/c/1" }) }, "id"],
    ["open with an ftp url", 1, { openChange: () => ({ id: 1, url: "ftp://example.invalid/c/1" }) }, "url"],
    [
      "open that throws",
      1,
      {
        openChange: () => {
          throw new Error("down");
        },
      },
      'openChange("o/r", "feature/x") threw: down',
    ],
    ["update that answers something", 2, { updateChange: () => ({}) }, "not nothing"],
    ["checks that answers text", 3, { checks: () => "x" }, "not a list"],
    ["a check with a bad state", 3, { checks: () => [{ name: "b", state: "ok" }] }, "check state"],
    ["501 checks", 3, { checks: () => Array.from({ length: 501 }, () => ({ name: "b", state: "success" })) }, "more than 500"],
    ["two reviews with one id", 4, { reviews: () => [review("r"), review("r")] }, "twice"],
    ["a review with a bad date", 4, { reviews: () => [review("r", { submittedAt: "never" })] }, "submittedAt"],
    ["a sparse list of checks", 3, { checks: () => new Array(1) }, "not an object at [0]"],
    ["a sparse list of reviews", 4, { reviews: () => new Array(1) }, "not an object at [0]"],
    ["a comment without id", 5, { comment: () => ({}) }, "{ id }"],
    ["a comment with the same id", 5, { comment: () => ({ id: "n1" }) }, "the same id"],
    ["a merge that is refused", 6, { mergeChange: () => ({ merged: false }) }, "answered merged: false"],
    ["a merge with a bad sha", 6, { mergeChange: () => ({ merged: true, sha: "XYZ" }) }, "sha"],
    ["a merge that always merges (twice)", 6, { mergeChange: merged }, "merged already"],
    ["a merge that always merges (moved head)", 7, { mergeChange: merged }, "answered merged: true for a head that moved"],
    ["a refusal with a bad sha", 9, { mergeChange: () => ({ merged: false, sha: "invalid" }) }, "sha that is not"],
    ["a refusal that is not an object", 9, { mergeChange: () => "no" }, "not { merged }"],
    ["an update that ignores the state", 8, { updateChange: () => undefined, mergeChange: merged }, "closed change"],
    ["reviews that answer for any id", 9, { reviews: () => [] }, 'reviews("o/r", 99) answered for a change that is not there'],
    ["an update that does nothing", 9, { updateChange: () => undefined }, "updateChange"],
  ];
  it.each(cases)("%s", async (_what, index, patch, text) => {
    const e = await rejectionOf(CASES[index]!, patch);
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.name).toBe("ContractFailure");
    expect(e.message).toContain(text);
  });
  it("starts the message with the platform name and cleans the error text of the platform", async () => {
    const e = await rejectionOf(CASES[1]!, {
      openChange: () => {
        throw new Error(`bad\u0007${"x".repeat(400)}`);
      },
    });
    expect(e.message.startsWith('code platform "fake": ')).toBe(true);
    expect(e.message).not.toContain("\u0007");
    expect(e.message.length).toBeLessThan(400);
  });
});

describe("codePlatformContract: deadline", () => {
  it("fails a call that never answers, aborts its signal and clears the timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let signal: AbortSignal | undefined;
    const reviews = (_r: string, _i: number, s: AbortSignal) => {
      signal = s;
      return new Promise(() => {});
    };
    const p = rejectionOf("reads the reviews of the change it opened", { reviews }, { timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    const e = await p;
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.message).toContain('reviews("o/r", 1) did not answer within 20 ms');
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("handles a rejection after the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let rejectLate: ((e: Error) => void) | undefined;
    const checks = () => new Promise((_ok, no) => (rejectLate = no));
    const p = rejectionOf("reads the checks of the head branch", { checks }, { timeoutMs: 30 });
    await vi.advanceTimersByTimeAsync(30);
    expect((await p).message).toContain("did not answer within 30 ms");
    rejectLate!(new Error("late"));
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("counts a comment that never answers for a missing change as a failure, not a pass", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = rejectionOf("fails for a change that is not there", { comment: () => new Promise(() => {}) }, { timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    const e = await p;
    expect(e.message).toContain("comment");
    expect(e.message).toContain("did not answer within 20 ms");
  });
});

describe("codePlatformContract: agrees with the guard", () => {
  const url = "https://example.invalid/c/1";
  const rv = (over: Record<string, unknown> = {}) => ({ id: "r", author: "a", state: "approved", body: "", ...over });
  type Fn = "openChange" | "mergeChange" | "checks" | "reviews" | "comment";
  const groups: { fn: Fn; caseIndex: number; samples: [string, unknown][] }[] = [
    { fn: "openChange", caseIndex: 1, samples: [["valid", { id: 1, url }], ["id 0", { id: 0, url }], ["id 1.5", { id: 1.5, url }], ["ftp url", { id: 1, url: "ftp://example.invalid/" }], ["url with space", { id: 1, url: "https://example.invalid/a b" }], ["no url", { id: 1 }], ["null", null], ["text", "x"]] },
    { fn: "mergeChange", caseIndex: 6, samples: [["merged with sha", { merged: true, sha: "abc1234" }], ["merged without sha", { merged: true }], ["bad sha", { merged: true, sha: "XYZ" }], ["merged as text", { merged: "yes" }], ["null", null]] },
    { fn: "checks", caseIndex: 3, samples: [["empty", []], ["valid", [{ name: "b", state: "success", url }]], ["bad state", [{ name: "b", state: "ok" }]], ["empty name", [{ name: "", state: "success" }]], ["bad url", [{ name: "b", state: "success", url: "x" }]], ["text", "x"], ["sparse list", new Array(1)]] },
    { fn: "reviews", caseIndex: 4, samples: [["empty", []], ["valid", [rv({ submittedAt: "2026-11-04T10:00:00Z" })]], ["same id twice", [rv(), rv()]], ["bad state", [rv({ state: "ok" })]], ["bad date", [rv({ submittedAt: "never" })]], ["no body", [{ id: "r", author: "a", state: "approved" }]], ["sparse list", new Array(1)]] },
    { fn: "comment", caseIndex: 5, samples: [["valid", { id: "c1" }], ["empty id", { id: "" }], ["number id", { id: 5 }], ["no id", {}], ["null", null]] },
  ];
  const guardAccepts = async (fn: Fn, platform: CodePlatform): Promise<boolean> => {
    expect(supplyCodePlatform({ owner: "agree", plugin: "agree", platform, report: () => {} })).toBe("ok");
    try {
      const h = suppliedCodePlatform(platform.name)!;
      if (fn === "openChange") await h.openChange({ repo: "o/r", head: "feature/x", base: "main", title: "T", body: "" });
      else if (fn === "mergeChange") await h.mergeChange("o/r", 1, { method: "merge" });
      else if (fn === "checks") await h.checks("o/r", "feature/x");
      else if (fn === "reviews") await h.reviews("o/r", 1);
      else await h.comment("o/r", 1, "x");
      return true;
    } catch {
      return false;
    } finally {
      disposeCodePlatforms("agree");
    }
  };
  for (const g of groups) {
    for (const [what, answer] of g.samples) {
      it(`${g.fn}: ${what}`, async () => {
        const given = (): unknown => answer;
        // the sample is the first answer only: a second merge must be refused and a second comment needs its own id
        let n = 0;
        const first = (later: unknown) => () => (n++ === 0 ? answer : later);
        const patch: Patch = g.fn === "mergeChange" ? { mergeChange: first({ merged: false }) } : g.fn === "comment" ? { comment: first({ id: "c2" }) } : { [g.fn]: given };
        const accepted = await guardAccepts(g.fn, { ...subjectOf().platform, name: "agree", ...patchOf({ [g.fn]: given }) });
        // a merge that answers merged: false is valid for the guard, but the merge case wants a merge
        const refusal = g.fn === "mergeChange" && typeof answer === "object" && answer !== null && (answer as { merged?: unknown }).merged === false;
        const passes = await caseOf(CASES[g.caseIndex]!, { ...patch, name: "agree" }).run().then(() => true, () => false);
        expect(passes).toBe(accepted && !refusal);
      });
    }
  }
});
