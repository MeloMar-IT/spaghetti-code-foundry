import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { ConfigIssuesError, ConfigSchema, parseConfigText, resetConfigText, storedConfigTree } from "../src/config.js";
import { HttpError } from "../src/server/http.js";
import {
  ConnectorListSchema, ConnectorSchema, ConnectorToolSchema, connectorLabel, isConnectorUrl,
} from "../src/connectors/schema.js";
import { isTarget } from "../src/tool-profile/schema.js";
import { connectorsView, currentConnectorsView } from "../src/server/api-connectors.js";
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
  it("may leave out hosts (#2151): they parse as [], and the input is not changed", () => {
    const { hosts: _h, ...input } = plug();
    expect("hosts" in input).toBe(false);
    expect(ConnectorListSchema.parse([input])[0]!.hosts).toEqual([]);
    expect("hosts" in input).toBe(false);
    expect(ConnectorListSchema.parse([plug({ hosts: [] })])[0]!.hosts).toEqual([]);
  });
  it("refuses hosts on a plugin connector with a clear message, and null hosts", () => {
    const issues = fails([plug({ hosts: ["a.example.invalid"] })])!;
    expect(issues[0]!.path).toEqual([0, "hosts"]);
    expect(issues[0]!.message).toContain("leave the list out or empty");
    expect(fails([plug({ hosts: null })])).toBeDefined();
  });
  it("still needs hosts for stdio and http", () => {
    for (const make of [stdio, http]) {
      const { hosts: _h, ...input } = make();
      expect(fails([input])![0]!.path).toEqual([0, "hosts"]);
    }
  });
  it("loads the documented connector example from config.yaml without hosts (#2151)", () => {
    const md = readFileSync(new URL("../docs/PLUGIN_API.md", import.meta.url), "utf8");
    const start = md.indexOf("\n## Connectors\n");
    expect(start, "the ## Connectors heading").toBeGreaterThan(-1);
    const open = md.indexOf("```yaml\n", start);
    const close = md.indexOf("\n```", open + 8);
    expect(open, "a yaml block under ## Connectors").toBeGreaterThan(-1);
    const block = md.slice(open + 8, close + 1);
    expect(block).toContain("type: plugin");
    expect(block).not.toMatch(/^\s*hosts:/m);
    const loaded = parseConfigText(block, "PLUGIN_API.md").connectors;
    expect(loaded[0]!.id).toBe("docs-site");
    expect(loaded[0]!.hosts).toEqual([]);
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

const JIRA_TEXT = "connectors:\n  - id: jira\n    title: Jira\n    transport: { type: stdio, command: jira-mcp, args: [FAKE-ARG] }\n    hosts: []\n    tools:\n      - { name: jira/a, access: read }\n";

describe("GET /api/connectors reads the file (#1780)", () => {
  it("lists the file and says whether new runs use it", () => {
    const fresh = currentConnectorsView(JIRA_TEXT, []);
    expect(fresh.connectors.map((c) => c.id)).toEqual(["jira"]);
    expect(fresh.applied).toBe(false);
    expect(JSON.stringify(fresh)).not.toContain("FAKE-ARG");
    expect(currentConnectorsView(JIRA_TEXT, parseConfigText(JIRA_TEXT, "config.yaml").connectors).applied).toBe(true);
  });
  it("an empty file is an empty list", () => {
    expect(currentConnectorsView("", [])).toEqual({ connectors: [], applied: true });
  });
  it("a bad file gives 409 with the problem and no path", () => {
    const err = (() => { try { currentConnectorsView(JIRA_TEXT.replace("read", "admin"), []); } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    const msg = (err as Error).message;
    expect(msg).toContain('connectors.0.tools.0.access (connector "jira")');
    expect(msg).toContain("the server still uses the list it read last");
    expect(msg).not.toContain(process.env.FACTORY_HOME ?? "\u0000none");
  });
  it("text that is not YAML gives 409", () => {
    const err = (() => { try { currentConnectorsView("connectors: [\n", []); } catch (e) { return e; } })();
    expect((err as HttpError).status).toBe(409);
    expect((err as Error).message).toContain("is not valid YAML");
  });
  it("the CLI adds a line only when applied is false", () => {
    const show = SYSTEM.find((c) => c.area === "connectors")!.show!;
    const view = connectorsView(parseConfigText(JIRA_TEXT, "config.yaml").connectors);
    expect(show({ ...view, applied: false })).toContain("config.yaml changed since the server read it");
    expect(show({ ...view, applied: true })).not.toContain("changed since");
    expect(show(view)).not.toContain("changed since");
  });
});

describe("going back to a version without connectors (#1780)", () => {
  const top = "connectors:\n  - id: jira\n    title: Jira\n    transport: { type: stdio, command: jira-mcp }\n    hosts: []\n    tools: [{ name: jira/a, access: read }]\n";
  const text = `concurrency: 3\n${top}`;
  it("removing and restoring the top-level block leaves other settings unchanged", () => {
    const original = parseConfigText(text, "config.yaml");
    const out = resetConfigText(text, "connectors", "config.yaml").text;
    expect("connectors" in storedConfigTree(out)).toBe(false);
    expect(parseConfigText(out, "config.yaml")).toEqual({ ...original, connectors: [] });
    expect(parseConfigText(`${out}${top}`, "config.yaml")).toEqual(original);
  });
  it("a representative older strict schema refuses connectors, then loads the stripped text", () => {
    // Stands in for a release without the connectors key: an unknown key is refused by a strict schema.
    const older = z.object({ concurrency: z.number().int() }).strict();
    expect(older.safeParse(parse(text)).success).toBe(false);
    const out = resetConfigText(text, "connectors", "config.yaml").text;
    expect(older.parse(parse(out))).toEqual({ concurrency: 3 });
    expect(older.safeParse(parse(`${out}${top}`)).success).toBe(false);
  });
  it("an unknown root key is refused by the current schema too", () => {
    expect(() => parseConfigText("unknown_key: 1\n", "config.yaml")).toThrow(ConfigIssuesError);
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
