import { afterEach, describe, expect, it, vi } from "vitest";
import { auditSinkStats, startAuditDelivery, type AuditSink } from "../src/audit-sinks/contract.js";
import { writeAudit } from "../src/auth/audit.js";
import { loadPlugins, PluginLoadError, PLUGIN_API_VERSION, pluginProblems, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";

const entry = (module: string): PluginEntry => ({ module, options: {} });
const failure = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
/** A sink that the loader must refuse: the one place a deliberately wrong value is passed on purpose. */
const invalid = (sink: unknown): AuditSink => sink as AuditSink;
const quiet = (name = "fake"): AuditSink => ({ name, send: () => new Promise<boolean>(() => undefined) });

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

describe("api.auditSink", () => {
  it("registers a sink, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.auditSink(quiet())]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "audit-sink", name: "fake" }]);
    expect(auditSinkStats().map((s) => s.name)).toEqual(["fake"]);
    reg.dispose!();
    expect(auditSinkStats()).toEqual([]);
  });
  it("refuses a sink without send, naming it", async () => {
    const err = await failure(load([(api) => api.auditSink(invalid({ name: "fake" }))]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("send");
  });
  it("refuses a second call by the same plugin", async () => {
    const err = await failure(
      load([
        (api) => {
          api.auditSink(quiet());
          api.auditSink(quiet("other"));
        },
      ]),
    );
    expect(err.message).toContain("only be called once");
  });
  it("refuses a call after register ended", async () => {
    let captured: PluginApi | undefined;
    await load([(api) => { captured = api; }]);
    expect(() => captured!.auditSink(quiet())).toThrow("while register(api) runs");
  });
  it("reports a name another plugin supplies, and keeps the first", async () => {
    const reg = await load([(api) => api.auditSink(quiet()), (api) => api.auditSink(quiet())]);
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.reason).toContain('supplies the audit sink "fake" already');
    expect(reg.plugins[1]!.registered).toEqual([]);
    expect(auditSinkStats()).toHaveLength(1);
  });
  it("removes the sink when a later plugin fails", async () => {
    const err = await failure(
      load([
        (api) => api.auditSink(quiet()),
        () => {
          throw new Error("later failure");
        },
      ]),
    );
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(auditSinkStats()).toEqual([]);
  });
  it("shows a sink that does not accept the lines in the plugin problems and the log", async () => {
    const log: string[] = [];
    const reg = await loadPlugins([entry("/abs/p0.mjs")], {
      blockedDirs: [],
      resolve: (s) => s,
      log: (m) => log.push(m),
      importModule: async () => ({ register: (api: PluginApi) => api.auditSink({ name: "fake", send: () => false }) }),
    });
    loaded.push(reg);
    expect(pluginProblems(reg, reg.entries)).toEqual([]);
    startAuditDelivery({ limits: { retryFirstMs: 1, retryMaxMs: 1 } });
    writeAudit("cli", { action: "sign-in", result: "ok", target: "private-name" });
    await vi.waitFor(() => expect(pluginProblems(reg, reg.entries)[0]?.reason).toContain('audit sink "fake": audit lines are not delivered'));
    expect(log.some((m) => m.startsWith('plugin p0.mjs: audit sink "fake": audit lines are not delivered'))).toBe(true);
    expect(JSON.stringify([log, pluginProblems(reg, reg.entries)])).not.toContain("private-name");
  });
  it("shows a refusing sink in the plugin problems at once", async () => {
    const log: string[] = [];
    const reg = await loadPlugins([entry("/abs/p0.mjs")], {
      blockedDirs: [],
      resolve: (s) => s,
      log: (m) => log.push(m),
      importModule: async () => ({ register: (api: PluginApi) => api.auditSink({ name: "fake", send: (_l, _s, answers) => (answers?.includes("refused") ? "refused" : false) }) }),
    });
    loaded.push(reg);
    startAuditDelivery({ limits: { retryFirstMs: 1, retryMaxMs: 1 } });
    writeAudit("cli", { action: "sign-in", result: "ok", target: "x" });
    await vi.waitFor(() => expect(pluginProblems(reg, reg.entries)[0]?.reason).toContain('audit sink "fake": audit lines are not delivered: the receiver refuses them'));
    expect(log.some((m) => m.startsWith('plugin p0.mjs: audit sink "fake"'))).toBe(true);
  });
  it("reports the api version 0.17", async () => {
    let version = "";
    await load([(api) => { version = api.version; }]);
    expect(version).toBe("0.17");
    expect(PLUGIN_API_VERSION).toBe("0.17");
  });
});
