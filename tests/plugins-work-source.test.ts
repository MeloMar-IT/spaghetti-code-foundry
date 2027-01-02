import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPlugins, MAX_USAGE_HANDLERS, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";
import { suppliedWorkSource, type WorkSource } from "../src/work-sources/contract.js";
import { fakeWorkSource, workItem } from "./fixtures/fake-work-source.js";

const entry = (module: string): PluginEntry => ({ module, options: {} });
const failure = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
/** A source that the loader must refuse: the one place a deliberately wrong value is passed on purpose. */
const invalid = (source: unknown): WorkSource => source as WorkSource;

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

describe("api.workSource", () => {
  it("registers a source, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.workSource(fakeWorkSource().source)]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "work-source", name: "fake" }]);
    expect(suppliedWorkSource("fake")).toBeDefined();
    reg.dispose!();
    expect(suppliedWorkSource("fake")).toBeUndefined();
  });
  it("refuses a source without isClosed, naming it", async () => {
    const { isClosed: _gone, ...rest } = fakeWorkSource().source;
    const err = await failure(load([(api) => api.workSource(invalid(rest))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("isClosed");
  });
  it("refuses a second call by the same plugin", async () => {
    const err = await failure(
      load([
        (api) => {
          api.workSource(fakeWorkSource().source);
          api.workSource(fakeWorkSource({ name: "other" }).source);
        },
      ]),
    );
    expect(err.message).toContain("only be called once");
  });
  it("refuses a call after register ended", async () => {
    let kept: PluginApi | undefined;
    await load([
      (api) => {
        kept = api;
      },
    ]);
    expect(() => kept!.workSource(fakeWorkSource().source)).toThrow("only be called while register(api) runs");
  });
  it("refuses the name github", async () => {
    const err = await failure(load([(api) => api.workSource({ ...fakeWorkSource().source, name: "github" })]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("built-in");
  });
  it("registers the name it checked when a getter answers differently later", async () => {
    let reads = 0;
    const reg = await load([
      (api) =>
        api.workSource({
          ...fakeWorkSource().source,
          get name() {
            reads++;
            return reads === 1 ? "fake" : "github";
          },
        }),
    ]);
    expect(reads).toBe(1);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "work-source", name: "fake" }]);
    expect(suppliedWorkSource("fake")).toBeDefined();
    expect(suppliedWorkSource("github")).toBeUndefined();
  });
  it("goes on when two plugins use one name and keeps the first", async () => {
    const reg = await load([(api) => api.workSource(fakeWorkSource().source), (api) => api.workSource(fakeWorkSource().source)]);
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.plugin).toBe("p1.mjs");
    expect(reg.problems[0]!.reason).toContain('"p0.mjs"');
    expect(suppliedWorkSource("fake")!.plugin).toBe("p0.mjs");
    expect(reg.plugins[1]!.registered).toEqual([]);
  });
  it("removes an earlier plugin's source when a later plugin fails the start", async () => {
    const err = await failure(
      load([
        (api) => api.workSource(fakeWorkSource().source),
        () => {
          throw new Error("boom");
        },
      ]),
    );
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(suppliedWorkSource("fake")).toBeUndefined();
  });
  it("reports the api version 0.18", async () => {
    let version = "";
    await load([
      (api) => {
        version = api.version;
      },
    ]);
    expect(version).toBe("0.18");
  });
  it("refuses a source that gives only some of create, edit, close and reopen", async () => {
    const { reopen: _gone, ...rest } = fakeWorkSource({ writes: true }).source;
    const err = await failure(load([(api) => api.workSource(invalid(rest))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("come as a set");
  });
  it("accepts a source with all four", async () => {
    const reg = await load([(api) => api.workSource(fakeWorkSource({ writes: true }).source)]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "work-source", name: "fake" }]);
    const made = await suppliedWorkSource("fake")!.create({ title: "New", body: "b", statuses: [] });
    expect(made).toMatchObject({ id: 1, state: "open", title: "New" });
  });
  it("leaves the full allowance of usage handlers, in either order", async () => {
    for (const sourceFirst of [true, false]) {
      const reg = await load([
        (api) => {
          if (sourceFirst) api.workSource(fakeWorkSource().source);
          for (let i = 0; i < MAX_USAGE_HANDLERS; i++) api.onUsage(() => {});
          if (!sourceFirst) api.workSource(fakeWorkSource().source);
          expect(() => api.onUsage(() => {})).toThrow("at most");
        },
      ]);
      expect(reg.plugins[0]!.registered).toHaveLength(MAX_USAGE_HANDLERS + 1);
      reg.dispose!();
    }
  });
});

describe("a plugin file loaded by the real loader", () => {
  it("is guarded when called, reports the failure in its registry, and refuses after dispose", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scf-work-source-"));
    try {
      const file = join(dir, "demo.mjs");
      const fns = ["listOpen", "postComment", "editComment", "addStatus", "removeStatus", "isClosed"]
        .map((n) => `${n}() { return ${n === "isClosed" ? "false" : "{ id: '1' }"}; }`)
        .join(",\n");
      writeFileSync(file, `export function register(api) { api.workSource({ name: "demo", read() { throw new Error("secret-xyz"); }, ${fns} }); }\n`);
      const reg = await loadPlugins([entry(file)], { blockedDirs: [] });
      loaded.push(reg);
      expect(reg.plugins[0]!.registered).toEqual([{ point: "work-source", name: "demo" }]);
      const h = suppliedWorkSource("demo")!;
      expect(await h.isClosed(1)).toBe(false);
      const err = await failure(h.read(1));
      expect(err.message).toBe('work source "demo": read() failed');
      expect(reg.problems).toEqual([{ plugin: "demo.mjs", reason: 'work source "demo": read() failed' }]);
      reg.dispose!();
      expect((await failure(h.isClosed(1))).message).toContain("is no longer supplied");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the fake source", () => {
  it("works through a loaded plugin", async () => {
    const f = fakeWorkSource({ items: [{ item: workItem(1, { statuses: ["ready"] }) }] });
    await load([(api) => api.workSource(f.source)]);
    expect((await suppliedWorkSource("fake")!.listOpen("ready", 5)).map((i) => i.id)).toEqual([1]);
  });
});
