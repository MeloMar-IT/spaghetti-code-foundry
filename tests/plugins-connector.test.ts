import { afterEach, describe, expect, it } from "vitest";
import { pluginConnectorProblems, suppliedPluginConnectors, type PluginConnector } from "../src/connectors/plugin-contract.js";
import { ConnectorSchema, type Connector } from "../src/connectors/schema.js";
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
/** A valid connector; `over` replaces parts of it. A deliberately wrong value is passed on purpose in the invalid cases. */
const server = (over: Record<string, unknown> = {}): PluginConnector =>
  ({ name: "docs-site", tools: [{ name: "search", access: "read" }], call: () => "ok", ...over }) as PluginConnector;

describe("api.connector", () => {
  it("registers a connector, lists it and removes it on dispose", async () => {
    const reg = await load([(api) => api.connector(server())]);
    expect(reg.plugins[0]!.registered).toEqual([{ point: "connector", name: "docs-site" }]);
    expect(suppliedPluginConnectors().map((c) => [c.name, c.plugin])).toEqual([["docs-site", "p0.mjs"]]);
    expect(suppliedPluginConnectors()[0]).not.toHaveProperty("call");
    reg.dispose!();
    expect(suppliedPluginConnectors()).toEqual([]);
  });

  it("reports the api version 0.13", async () => {
    let version = "";
    await load([(api) => { version = api.version; }]);
    expect(version).toBe("0.13");
  });

  it("stops the start for a second call, also when the plugin catches the error", async () => {
    const err = await failure(load([(api) => api.connector(server()), (api) => {
      try {
        api.connector(server());
        api.connector(server({ name: "other" }));
      } catch { /* swallowed on purpose */ }
    }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("only be called once");
    expect(suppliedPluginConnectors()).toEqual([]);
  });

  it("stops the start for a call made through an earlier plugin's api while a later plugin loads", async () => {
    let first: PluginApi | undefined;
    const err = await failure(load([(api) => { first = api; }, () => {
      try {
        first!.connector(server());
      } catch { /* swallowed on purpose */ }
    }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("/abs/p0.mjs");
    expect(err.message).toContain("after register(api) ended");
  });

  it("only adds a problem for a call after all plugins have loaded", async () => {
    let captured: PluginApi | undefined;
    const reg = await load([(api) => { captured = api; }]);
    captured!.connector(server());
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.reason).toContain("after register(api) ended");
    expect(suppliedPluginConnectors()).toEqual([]);
  });

  it("stops the start for a getter that calls connector() again, also when it catches the error", async () => {
    const err = await failure(load([(api) => {
      const s = server();
      Object.defineProperty(s, "name", {
        get() {
          try {
            api.connector(server({ name: "nested" }));
          } catch { /* swallowed on purpose */ }
          return "docs-site";
        },
      });
      api.connector(s);
    }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("only be called once");
    expect(suppliedPluginConnectors()).toEqual([]);
  });

  const tooMany = Array.from({ length: 201 }, (_, i) => ({ name: `t${i}`, access: "read" }));
  const cases: [string, Record<string, unknown>][] = [
    ["a bad name", { name: "Bad Name" }],
    ["no name", { name: undefined }],
    ["no tools", { tools: [] }],
    ["more than 200 tools", { tools: tooMany }],
    ["a bad tool name", { tools: [{ name: "a b", access: "read" }] }],
    ["a tool that is not an object", { tools: [5] }],
    ["a duplicate tool", { tools: [{ name: "a", access: "read" }, { name: "a", access: "read" }] }],
    ["a long description", { tools: [{ name: "a", access: "read", description: "x".repeat(1001) }] }],
    ["a description with a control character", { tools: [{ name: "a", access: "read", description: "a\u0007b" }] }],
    ["an inputSchema that is an array", { tools: [{ name: "a", access: "read", inputSchema: [] }] }],
    ["a big inputSchema", { tools: [{ name: "a", access: "read", inputSchema: { x: "y".repeat(17_000) } }] }],
    ["an inputSchema whose toJSON gives null", { tools: [{ name: "a", access: "read", inputSchema: { toJSON: () => null } }] }],
    ["an inputSchema whose toJSON gives an array", { tools: [{ name: "a", access: "read", inputSchema: { toJSON: () => [] } }] }],
    ["an inputSchema whose toJSON gives a text", { tools: [{ name: "a", access: "read", inputSchema: { toJSON: () => "x" } }] }],
    ["no call", { call: undefined }],
    ["a call that is not a function", { call: 5 }],
  ];
  it.each(cases)("stops the start for %s, also when the plugin catches the error", async (_label, over) => {
    const err = await failure(load([(api) => {
      try {
        api.connector(server(over));
      } catch { /* swallowed on purpose */ }
    }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("connector(server)");
    expect(suppliedPluginConnectors()).toEqual([]);
  });

  it("stops the start for something that is not an object", async () => {
    const err = await failure(load([(api) => api.connector(5 as unknown as PluginConnector)]));
    expect(err.message).toContain("must be an object");
  });

  it("stops the start for a tool that is not read-only", async () => {
    const err = await failure(load([(api) => {
      try {
        api.connector(server({ tools: [{ name: "drop", access: "write" }] }));
      } catch { /* swallowed on purpose */ }
    }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain('access must be "read"');
  });

  it("stops the start for a getter that throws", async () => {
    const s = server();
    Object.defineProperty(s, "tools", { get() { throw new Error("secret-detail"); } });
    const err = await failure(load([(api) => api.connector(s)]));
    expect(err.message).toContain("could not be read");
    expect(err.message).not.toContain("secret-detail");
  });

  it("stops the start for a tools list that throws when it is walked, also when the plugin catches the error", async () => {
    const tools = new Proxy([{ name: "a", access: "read" }], { get(t, k, r) { if (k === "length") throw new Error("secret-detail"); return Reflect.get(t, k, r); } });
    const err = await failure(load([(api) => {
      try {
        api.connector(server({ tools }));
      } catch { /* swallowed on purpose */ }
    }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(err.message).toContain("could not be read");
    expect(err.message).not.toContain("secret-detail");
    expect(suppliedPluginConnectors()).toEqual([]);
  });

  it("reads each part once and supplies a copy that later changes do not reach", async () => {
    let reads = 0;
    const tool = { name: "search", access: "read" };
    const s = server({ tools: [tool] });
    Object.defineProperty(s, "name", { get() { reads++; return "docs-site"; } });
    await load([(api) => api.connector(s)]);
    expect(reads).toBe(1);
    tool.name = "changed";
    tool.access = "write";
    const held = suppliedPluginConnectors();
    expect(held).toHaveLength(1);
    expect(held[0]!.name).toBe("docs-site");
    expect(held[0]!.tools[0]).toEqual({ name: "search", access: "read" });
  });

  it("keeps a copy of the input schema that is frozen and not the plugin's object", async () => {
    const schema = { type: "object", properties: { q: { type: "string" } } };
    await load([(api) => api.connector(server({ tools: [{ name: "search", access: "read", inputSchema: schema }] }))]);
    const copy = suppliedPluginConnectors()[0]!.tools[0]!.inputSchema!;
    expect(copy).toEqual(schema);
    expect(copy).not.toBe(schema);
    expect(Object.isFrozen(copy)).toBe(true);
    expect(Object.isFrozen((copy as { properties: object }).properties)).toBe(true);
  });

  it("reports a name another plugin supplies once, and keeps the first", async () => {
    const reg = await load([(api) => api.connector(server()), (api) => api.connector(server())]);
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.reason).toContain('supplies the connector "docs-site" already');
    expect(reg.plugins[1]!.registered).toEqual([]);
    expect(suppliedPluginConnectors()).toHaveLength(1);
    expect(suppliedPluginConnectors()[0]!.plugin).toBe("p0.mjs");
  });

  it("removes the connector when a later plugin fails", async () => {
    const err = await failure(load([(api) => api.connector(server()), () => { throw new Error("later failure"); }]));
    expect(err).toBeInstanceOf(PluginLoadError);
    expect(suppliedPluginConnectors()).toEqual([]);
  });
});

describe("pluginConnectorProblems", () => {
  const conn = (over: Record<string, unknown> = {}): Connector =>
    ConnectorSchema.parse({
      id: "docs-site", title: "Docs", transport: { type: "plugin", plugin: "docs.mjs" }, hosts: [],
      tools: [{ name: "docs-site/search", access: "read" }], ...over,
    });
  const state = (s: "missing" | "shared" | "ok") => () => s;
  const supply = async (s: PluginConnector, label = "docs.mjs"): Promise<void> => {
    const reg = await loadPlugins([entry(`/abs/${label}`)], {
      blockedDirs: [],
      resolve: (x) => x,
      importModule: async () => ({ register: (api: PluginApi) => api.connector(s) }),
    });
    loaded.push(reg);
  };

  it("says the plugin is missing or shared", () => {
    expect(pluginConnectorProblems([conn()], state("missing"))).toEqual([{ plugin: "config.yaml", reason: 'connector "docs-site": no loaded plugin is named "docs.mjs"; steps cannot use it' }]);
    expect(pluginConnectorProblems([conn()], state("shared"))[0]!.reason).toContain("is shared by two plugins");
  });

  it("flags a write tool, also when the plugin is missing", () => {
    const c = conn({ tools: [{ name: "docs-site/search", access: "read" }, { name: "docs-site/drop", access: "write" }] });
    const out = pluginConnectorProblems([c], state("missing"));
    expect(out).toHaveLength(2);
    expect(out[0]!.reason).toBe('connector "docs-site": docs-site/drop listed as write; a plugin connector is read-only');
  });

  it("says when the plugin supplies no connector, a different name, or too few tools", async () => {
    await load([() => undefined]);
    expect(pluginConnectorProblems([conn()], state("ok"))[0]!.reason).toContain("supplies no connector");
    loaded.splice(0).forEach((r) => r.dispose?.());
    await supply(server({ name: "other" }));
    expect(pluginConnectorProblems([conn()], state("ok"))[0]!.reason).toBe('connector "docs-site": plugin "docs.mjs" supplies the connector "other", not "docs-site"');
    loaded.splice(0).forEach((r) => r.dispose?.());
    await supply(server());
    const many = conn({ tools: Array.from({ length: 12 }, (_, i) => ({ name: `docs-site/x${i}`, access: "read" })) });
    const out = pluginConnectorProblems([many], state("ok"));
    expect(out).toHaveLength(1);
    expect(out[0]!.reason).toContain("does not offer x0, x1");
    expect(out[0]!.reason).toContain("(+2 more)");
  });

  it("gives nothing for a matching setup, and ignores stdio and http connectors", async () => {
    await supply(server());
    const stdio = ConnectorSchema.parse({ id: "local", title: "L", transport: { type: "stdio", command: "x" }, hosts: [], tools: [{ name: "local/run", access: "read" }] });
    expect(pluginConnectorProblems([conn(), stdio], state("ok"))).toEqual([]);
    expect(pluginConnectorProblems([stdio], state("missing"))).toEqual([]);
  });
});
