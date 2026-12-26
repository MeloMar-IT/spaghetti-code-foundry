import { afterEach, describe, expect, it } from "vitest";
import { suppliedAlertSources, type AlertSource, type PluginAlert } from "../src/alert-sources/contract.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";
import { fakeAlertSource } from "./fixtures/fake-alert-source.js";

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
const invalid = (source: unknown): AlertSource => source as AlertSource;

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

describe("api.alertSource", () => {
  it("registers a source, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.alertSource(fakeAlertSource().source)]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "alert-source", name: "fake" }]);
    expect(suppliedAlertSources().map((h) => h.name)).toEqual(["fake"]);
    reg.dispose!();
    expect(suppliedAlertSources()).toEqual([]);
  });
  it("refuses a source without poll, naming it", async () => {
    const err = await failure(load([(api) => api.alertSource(invalid({ name: "fake" }))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("poll");
  });
  it("refuses a second call by the same plugin", async () => {
    const err = await failure(
      load([
        (api) => {
          api.alertSource(fakeAlertSource().source);
          api.alertSource(fakeAlertSource({ name: "other" }).source);
        },
      ]),
    );
    expect(err.message).toContain("only be called once");
  });
  it("refuses a call after register ended", async () => {
    let captured: PluginApi | undefined;
    await load([(api) => { captured = api; }]);
    expect(() => captured!.alertSource(fakeAlertSource().source)).toThrow("while register(api) runs");
  });
  it("reports a name another plugin supplies, and keeps the first", async () => {
    const reg = await load([(api) => api.alertSource(fakeAlertSource().source), (api) => api.alertSource(fakeAlertSource().source)]);
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.reason).toContain('supplies the alert source "fake" already');
    expect(reg.plugins[1]!.registered).toEqual([]);
    expect(suppliedAlertSources()).toHaveLength(1);
  });
  it("removes the source when a later plugin fails", async () => {
    const err = await failure(
      load([
        (api) => api.alertSource(fakeAlertSource().source),
        () => {
          throw new Error("later failure");
        },
      ]),
    );
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(suppliedAlertSources()).toEqual([]);
  });
  it("calls poll on the plugin's own object, so a class with private state works", async () => {
    class Stateful {
      #polls = 0;
      readonly name = "stateful";
      poll(): PluginAlert[] {
        this.#polls++;
        return [{ key: `n${this.#polls}`, title: "t", text: "x" }];
      }
    }
    const reg = await load([(api) => api.alertSource(new Stateful())]);
    const [h] = suppliedAlertSources();
    expect((await h!.poll())[0]!.key).toBe("plugin|stateful|n1");
    expect((await h!.poll())[0]!.key).toBe("plugin|stateful|n2");
    reg.dispose!();
  });
  it("reports the api version 0.12", async () => {
    let version = "";
    await load([(api) => { version = api.version; }]);
    expect(version).toBe("0.12");
  });
});
