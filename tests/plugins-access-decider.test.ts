import { afterEach, describe, expect, it } from "vitest";
import { hasAccessDecider, REASON_DECIDER_UNREADABLE, type AccessDecider } from "../src/auth/access-decider.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";

const entry = (module: string): PluginEntry => ({ module, options: {} });
const failure = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
/** A decider that the loader must refuse: the one place a deliberately wrong value is passed on purpose. */
const invalid = (decider: unknown): AccessDecider => decider as AccessDecider;
const allow: AccessDecider = { decide: () => ({ decision: "allow" }) };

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

describe("api.accessDecider", () => {
  it("registers a decider, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.accessDecider(allow)]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "access", name: "accessDecider" }]);
    expect(hasAccessDecider()).toBe(true);
    reg.dispose!();
    expect(hasAccessDecider()).toBe(false);
  });
  it("refuses a decider without decide()", async () => {
    const err = await failure(load([(api) => api.accessDecider(invalid({}))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("decide()");
    expect(hasAccessDecider()).toBe(false);
  });
  it("stops the start for a decide getter that throws, even when the plugin catches the error", async () => {
    const err = await failure(
      load([
        (api) => {
          try {
            api.accessDecider(invalid({ get decide(): never { throw new Error("SECRET-XYZ"); } }));
          } catch {
            /* the plugin hides the error */
          }
        },
      ]),
    );
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain(REASON_DECIDER_UNREADABLE);
    expect(err.message).not.toContain("SECRET");
  });
  it("stops the start for a second call, even when the plugin catches the error", async () => {
    const err = await failure(
      load([
        (api) => {
          api.accessDecider(allow);
          try {
            api.accessDecider(allow);
          } catch {
            /* the plugin hides the error */
          }
        },
      ]),
    );
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("only be called once");
    expect(hasAccessDecider()).toBe(false);
  });
  it("stops the start for a second plugin and names the first", async () => {
    const err = await failure(load([(api) => api.accessDecider(allow), (api) => api.accessDecider(allow)]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("is the access decider already");
    expect(hasAccessDecider()).toBe(false);
  });
  it("only adds a problem for a call after loading finished, and the slot stays empty", async () => {
    let captured: PluginApi | undefined;
    const reg = await load([(api) => { captured = api; }]);
    captured!.accessDecider(allow);
    expect(hasAccessDecider()).toBe(false);
    expect(reg.problems.map((p) => p.reason)).toEqual(["accessDecider(decider) was called after register(api) ended; it is not used"]);
  });
});
