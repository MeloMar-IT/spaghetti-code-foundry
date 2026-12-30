import { afterEach, describe, expect, it } from "vitest";
import { faultSourceFor, type FaultSource } from "../src/fault-sources/contract.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";

// api.faultSource (#1801): the plugin point, as api.alertSource is tested. Inline modules, no files.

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
const invalid = (source: unknown): FaultSource => source as FaultSource;
const source = (name = "fake"): FaultSource => ({ name, webhook: () => ({ kind: "ignored" }) });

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

describe("api.faultSource", () => {
  it("registers a source, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.faultSource(source())]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "fault-source", name: "fake" }]);
    expect(faultSourceFor("fake")?.name).toBe("fake");
    reg.dispose!();
    expect(faultSourceFor("fake")).toBeUndefined();
  });
  it("reports the api version 0.16", async () => {
    let version = "";
    await load([(api) => { version = api.version; }]);
    expect(version).toBe("0.16");
  });
  it("refuses a source without webhook, naming it", async () => {
    const err = await failure(load([(api) => api.faultSource(invalid({ name: "fake" }))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("webhook");
  });
  it("refuses a bad name and a source that is not an object", async () => {
    expect((await failure(load([(api) => api.faultSource(invalid({ name: "Bad", webhook() {} }))]))).message).toContain("lower-case");
    expect((await failure(load([(api) => api.faultSource(invalid(5))]))).message).toContain("must be an object");
  });
  it("refuses a second call by the same plugin", async () => {
    const err = await failure(load([(api) => { api.faultSource(source()); api.faultSource(source("other")); }]));
    expect(err.message).toContain("only be called once");
  });
  it("refuses a call after register ended", async () => {
    let captured: PluginApi | undefined;
    await load([(api) => { captured = api; }]);
    expect(() => captured!.faultSource(source())).toThrow("while register(api) runs");
  });
  it("reports a name another plugin holds in the problem list and does not use the second source", async () => {
    const reg = await load([(api) => api.faultSource(source()), (api) => api.faultSource(source())]);
    expect(reg.problems.map((p) => p.reason).join("\n")).toContain('supplies the fault source "fake" already');
    expect(reg.plugins[1]!.registered).toEqual([]);
  });
  it("removes what was supplied when a later plugin fails to start", async () => {
    await failure(load([(api) => api.faultSource(source()), () => { throw new Error("later plugin failed"); }]));
    expect(faultSourceFor("fake")).toBeUndefined();
  });
});
