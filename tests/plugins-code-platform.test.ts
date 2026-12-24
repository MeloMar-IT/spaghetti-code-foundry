import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { suppliedCodePlatform, type CodePlatform } from "../src/code-platforms/contract.js";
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
  it("reports the api version 0.9", async () => {
    let version = "";
    await load([
      (api) => {
        version = api.version;
      },
    ]);
    expect(version).toBe("0.9");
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
