import { describe, expect, it } from "vitest";
import { ConfigIssuesError, ConfigSchema, parseConfigText } from "../src/config.js";
import {
  ConnectorListSchema, ConnectorSchema, ConnectorToolSchema, connectorLabel, isConnectorUrl,
} from "../src/connectors/schema.js";
import { isTarget } from "../src/tool-profile/schema.js";
import { connectorsView } from "../src/server/api-connectors.js";
import { SYSTEM } from "../src/remote/areas/system.js";
import { findRule, serviceAllows, neverGranted, dataClassOf } from "../src/server/permissions.js";

const stdio = (over: Record<string, unknown> = {}) => ({
  id: "jira", title: "Jira", transport: { type: "stdio", command: "jira-mcp", args: ["--a", "--b"] }, hosts: [],
  tools: [{ name: "jira/search_issues", access: "read" }, { name: "jira/create_issue", access: "write" }], ...over,
});
const http = (over: Record<string, unknown> = {}) => ({
  id: "wiki", title: "Wiki", transport: { type: "http", url: "https://mcp.example.invalid/token/FAKE-PATH" },
  hosts: ["mcp.example.invalid", "*.example.invalid:8443"], tools: [{ name: "wiki/get_page", access: "read" }], credential: "wiki-token", ...over,
});
const fails = (v: unknown) => {
  const r = ConnectorListSchema.safeParse(v);
  return r.success ? undefined : r.error.issues;
};

describe("connector schema", () => {
  it("accepts a stdio and an http connector; args default to []", () => {
    const list = ConnectorListSchema.parse([stdio({ transport: { type: "stdio", command: "/usr/bin/x" } }), http()]);
    expect(list[0]!.transport).toEqual({ type: "stdio", command: "/usr/bin/x", args: [] });
    for (const c of list) for (const t of c.tools) expect(isTarget("mcp", t.name)).toBe(true);
  });

  it("refuses a duplicate id at [1, id]", () => {
    const issues = fails([stdio(), stdio()])!;
    expect(issues[0]!.path).toEqual([1, "id"]);
    expect(issues[0]!.message).toContain('"jira"');
  });

  it("refuses an unknown access and a tool without a name", () => {
    expect(ConnectorToolSchema.safeParse({ name: "jira/x", access: "admin" }).error?.issues[0]!.message).toBe("must be read or write");
    const issues = fails([stdio({ tools: [{ access: "read" }] })])!;
    expect(issues[0]!.path).toEqual([0, "tools", 0, "name"]);
  });

  it.each(["search", "other/search", "jira/*", "*", "jira/a/b"])("refuses the tool name %s", (name) => {
    expect(fails([stdio({ tools: [{ name, access: "read" }] })])).toBeDefined();
  });

  it("refuses a tool named twice, an empty tools list and unknown fields", () => {
    const t = { name: "jira/a", access: "read" };
    expect(fails([stdio({ tools: [t, t] })])![0]!.message).toContain("twice");
    expect(fails([stdio({ tools: [] })])).toBeDefined();
    expect(fails([stdio({ env: { A: "b" } })])).toBeDefined();
    expect(fails([stdio({ transport: { type: "stdio", command: "x", token: "y" } })])).toBeDefined();
  });

  it("checks the transport", () => {
    expect(fails([stdio({ transport: { type: "ftp" } })])![0]!.message).toContain("stdio, http or plugin");
    for (const url of ["http://mcp.example.invalid/x", "https://u:p@mcp.example.invalid/", "https://mcp.example.invalid/?t=1", "https://mcp.example.invalid/#a"]) {
      expect(isConnectorUrl(url), url).toBe(false);
    }
    expect(isConnectorUrl("http://127.0.0.1:8080/mcp")).toBe(true);
    expect(fails([stdio({ transport: { type: "stdio", command: "" } })])).toBeDefined();
    expect(fails([stdio({ transport: { type: "stdio", command: "a\u0001b" } })])).toBeDefined();
  });

  it("checks hosts, title and credential and the number of connectors", () => {
    expect(fails([http({ hosts: ["10.0.0.1"] })])).toBeDefined();
    expect(fails([http({ hosts: ["a.example.invalid", "a.example.invalid"] })])).toBeDefined();
    expect(fails([stdio({ title: "a\u0007b" })])).toBeDefined();
    expect(fails([http({ credential: "a\u0007b" })])).toBeDefined();
    const many = Array.from({ length: 51 }, (_, i) => stdio({ id: `c${i}`, tools: [{ name: `c${i}/t`, access: "read" }] }));
    expect(fails(many)).toBeDefined();
    expect(ConnectorSchema.safeParse(stdio({ id: "Bad Id" })).success).toBe(false);
  });
});

describe("the plugin transport (#1941)", () => {
  const plug = (over: Record<string, unknown> = {}, plugin = "docs.mjs") => ({
    id: "docs", title: "Docs", transport: { type: "plugin", plugin }, hosts: [], tools: [{ name: "docs/search", access: "read" }], ...over,
  });
  it("parses, and refuses a credential or a host at its own path", () => {
    expect(ConnectorListSchema.parse([plug()])[0]!.transport).toEqual({ type: "plugin", plugin: "docs.mjs" });
    expect(fails([plug({ credential: "x" })])![0]!.path).toEqual([0, "credential"]);
    expect(fails([plug({ hosts: ["a.example.invalid"] })])![0]!.path).toEqual([0, "hosts"]);
  });
  it("takes a plugin name, never a path", () => {
    for (const bad of ["/abs/p.mjs", "a\\b", "a/b", "", "a\u0001b"]) expect(fails([plug({}, bad)]), JSON.stringify(bad)).toBeDefined();
    for (const good of ["@acme/docs", "docs.mjs"]) expect(fails([plug({}, good)]), good).toBeUndefined();
  });
  it("shows the plugin name in the view and the CLI table, and refuses a row without it", () => {
    const list = ConnectorListSchema.parse([plug()]);
    const view = connectorsView(list);
    expect(view.connectors[0]!.transport).toEqual({ type: "plugin", plugin: "docs.mjs" });
    const show = SYSTEM.find((c) => c.area === "connectors")!.show!;
    expect(show(view)).toContain("plugin docs.mjs");
    expect(() => show({ connectors: [{ ...view.connectors[0], transport: { type: "plugin" } }] })).toThrow("does not understand");
  });
});

describe("connectorLabel", () => {
  const doc = { connectors: [{ id: "jira" }, { title: "x" }, { id: "BAD ID SECRET" }] };
  it("names the entry by id or by position", () => {
    expect(connectorLabel(doc, ["connectors", 0, "tools"])).toBe(' (connector "jira")');
    expect(connectorLabel(doc, ["connectors", 1, "id"])).toBe(" (connector 2)");
    expect(connectorLabel(doc, ["connectors", 2, "id"])).toBe(" (connector 3)");
  });
  it("gives nothing for another path or a doc that is not an object", () => {
    expect(connectorLabel(doc, ["concurrency"])).toBe("");
    expect(connectorLabel(doc, ["connectors"])).toBe("");
    expect(connectorLabel("x", ["connectors", 0])).toBe(" (connector 1)");
    expect(connectorLabel(null, ["plugins", 0])).toBe("");
  });
});

describe("connectors in config.yaml", () => {
  it("names the entry in the load error", () => {
    const text = "connectors:\n  - id: jira\n    title: Jira\n    transport: { type: stdio, command: x }\n    hosts: []\n    tools:\n      - { name: jira/a, access: read }\n      - { name: jira/b, access: admin }\n";
    let err: unknown;
    try { parseConfigText(text, "config.yaml"); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConfigIssuesError);
    expect((err as Error).message).toContain('connectors.0.tools.1.access (connector "jira"): must be read or write');
  });
  it("loads valid entries; none means []", () => {
    const text = "connectors:\n  - id: wiki\n    title: Wiki\n    transport: { type: http, url: 'https://mcp.example.invalid/x' }\n    hosts: [mcp.example.invalid]\n    tools: [{ name: wiki/get, access: read }]\n";
    expect(parseConfigText(text).connectors).toHaveLength(1);
    expect(parseConfigText("").connectors).toEqual([]);
    expect(parseConfigText("concurrency: 3\n").connectors).toEqual([]);
    expect(ConfigSchema.parse({}).connectors).toEqual([]);
  });
});

describe("connectorsView and the CLI table", () => {
  const list = ConnectorListSchema.parse([stdio({ transport: { type: "stdio", command: "jira-mcp", args: ["--token", "FAKE-ARG"] }, credential: "jira-cred" }), http()]);
  it("shows no argument value and no URL path", () => {
    const v = connectorsView(list);
    const s = JSON.stringify(v);
    expect(s).not.toContain("FAKE-ARG");
    expect(s).not.toContain("FAKE-PATH");
    expect(v.connectors[0]!.transport).toEqual({ type: "stdio", command: "jira-mcp", arg_count: 2 });
    expect(v.connectors[1]!.transport).toEqual({ type: "http", origin: "https://mcp.example.invalid" });
    expect(v.connectors[0]!.credential).toBe("jira-cred");
  });
  it("refuses a malformed answer instead of printing no connectors", () => {
    const show = SYSTEM.find((c) => c.area === "connectors")!.show!;
    expect(() => show({})).toThrow("without a connectors list");
    expect(() => show(null)).toThrow("without a connectors list");
    expect(() => show({ connectors: [{ id: "jira" }] })).toThrow("does not understand");
    expect(() => show({ connectors: [{ ...connectorsView(list).connectors[0], transport: { type: "ftp" } }] })).toThrow("does not understand");
    expect(() => show({ connectors: [{ ...connectorsView(list).connectors[0], tools: [{ name: 1, access: "read" }] }] })).toThrow("does not understand");
    expect(() => show({ connectors: [{ ...connectorsView(list).connectors[0], hosts: "x" }] })).toThrow("does not understand");
  });
  it("renders the table, or a line for none", () => {
    const show = SYSTEM.find((c) => c.area === "connectors")!.show!;
    const out = show(connectorsView(list));
    expect(out).toContain("jira/search_issues (read)");
    expect(out).toContain("+2 args");
    expect(out).toContain("http https://mcp.example.invalid");
    expect(out).not.toContain("FAKE-ARG");
    expect(out).not.toContain("FAKE-PATH");
    expect(show({ connectors: [] })).toContain("no connectors approved");
  });
});

describe("who may read connectors", () => {
  it("is never granted to a service account", () => {
    const rule = findRule("GET", ["connectors"])!;
    expect(neverGranted("connectors")).toBe(true);
    expect(dataClassOf(rule)).toBe("secret");
    expect(serviceAllows({ scope: ["class:admin"] }, rule)).toBe(false);
    expect(serviceAllows({ scope: ["GET connectors"] }, rule)).toBe(false);
  });
});
