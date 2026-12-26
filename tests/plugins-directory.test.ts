import { describe, expect, it } from "vitest";
import { hasDirectory } from "../src/auth/directory.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry } from "../src/plugins/load.js";

// api.directory (#1708): one directory per install, only while register(api) runs.

const entry = (module: string): PluginEntry => ({ module, options: {} });
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
const load = (registers: ((api: PluginApi) => unknown)[]) =>
  loadPlugins(registers.map((_, i) => entry(`/abs/p${i}.mjs`)), {
    blockedDirs: [],
    resolve: (s) => s,
    importModule: async (url) => ({ register: registers[Number(/p(\d+)\.mjs/.exec(url)![1])] }),
  });
const directory = { signIn: () => null, lookup: () => null };

describe("api.directory", () => {
  it("registers one directory, lists it and frees the slot on dispose", async () => {
    const reg = await load([(api) => api.directory(directory)]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "directory", name: "directory" }]);
    expect(hasDirectory()).toBe(true);
    reg.dispose!();
    expect(hasDirectory()).toBe(false);
  });
  it("stops the start for a directory without signIn() and lookup(), and for a second call", async () => {
    for (const bad of [undefined, {}, { signIn: () => null }, { signIn: 1, lookup: 2 }]) {
      const err = await failure(load([(api) => api.directory(bad as never)])); // deliberately invalid
      expect(err).toBeInstanceOf(PluginLoadError);
      expect(err.message).toContain("needs signIn() and lookup()");
    }
    const twice = await failure(load([(api) => (api.directory(directory), api.directory(directory))]));
    expect(twice.message).toContain("only be called once");
    expect(hasDirectory()).toBe(false);
  });
  it("lists a second plugin's directory as a problem and keeps the first", async () => {
    const reg = await load([(api) => api.directory(directory), (api) => api.directory(directory)]);
    expect(reg.problems).toEqual([{ plugin: "p1.mjs", reason: expect.stringContaining('plugin "p0.mjs" is the directory already') }]);
    expect(reg.plugins[1]!.registered).toEqual([]);
    reg.dispose!();
    expect(hasDirectory()).toBe(false);
  });
  it("refuses a call after register ended", async () => {
    let late: (() => void) | undefined;
    const reg = await load([(api) => void (late = () => api.directory(directory))]);
    expect(late).toThrow("only be called while register(api) runs");
    expect(hasDirectory()).toBe(false);
    reg.dispose!();
  });
});
