import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectorTargetRefusal } from "../src/agents/tool-gate.js";
import {
  claudeConnectorNameCollisions, claudeConnectorRules, claudeMcpConfig, claudeServerName, codexMcpServers, connectorConfigFile, grantedServers, writeConnectorConfig,
} from "../src/connectors/session.js";
import { ConnectorSchema, type Connector } from "../src/connectors/schema.js";
import { SESSION_DENY_RULES, buildClaudeArgs } from "../src/steps/claude.js";
import { buildCodexArgs } from "../src/steps/codex.js";
import { assembleToolProfile, resolveStepConnectors, type StepConnectorGrant } from "../src/tool-profile/resolve.js";

const http = (id: string, tools: [string, "read" | "write"][]): Connector =>
  ConnectorSchema.parse({ id, title: id, transport: { type: "http", url: `https://example.invalid/${id}` }, hosts: [], tools: tools.map(([name, access]) => ({ name: `${id}/${name}`, access })) });
const jira = http("jira", [["search", "read"], ["create_issue", "write"]]);
const wiki = http("wiki", [["get_page", "read"]]);
const stdio = ConnectorSchema.parse({ id: "local", title: "Local", transport: { type: "stdio", command: "local-mcp", args: [] }, hosts: [], tools: [{ name: "local/run", access: "read" }] });
const approved = [jira, wiki, stdio];
const partial: StepConnectorGrant = { connectors: ["jira"], mcp: ["jira/search"], withheld: ["jira/create_issue"] };
const whole: StepConnectorGrant = { connectors: ["jira"], mcp: ["jira/create_issue", "jira/search"], withheld: [] };

describe("grantedServers", () => {
  it("says whether every approved tool is granted, and leaves out connectors that are not in the grant", () => {
    expect(grantedServers(partial, approved)).toEqual([{ id: "jira", url: "https://example.invalid/jira", tools: ["search"], all: false }]);
    expect(grantedServers(whole, approved).map((s) => [s.id, s.all])).toEqual([["jira", true]]);
  });

  it("maps a plugin connector with no address of its own and the granted tool parts (#1942)", () => {
    const plug = ConnectorSchema.parse({ id: "docs", title: "Docs", transport: { type: "plugin", plugin: "docs.mjs" }, hosts: [], tools: [{ name: "docs/search", access: "read" }, { name: "docs/read_page", access: "read" }] });
    expect(grantedServers({ connectors: ["docs"], mcp: ["docs/read_page"], withheld: [] }, [...approved, plug])).toEqual([{ id: "docs", url: "", tools: ["read_page"], all: false }]);
  });

  it("maps no stdio connector", () => {
    expect(grantedServers({ connectors: ["local"], mcp: ["local/run"], withheld: [] }, approved)).toEqual([]);
  });
});

describe("resolveStepConnectors with a plugin connector (#1942)", () => {
  const plug = ConnectorSchema.parse({
    id: "docs",
    title: "Docs",
    transport: { type: "plugin", plugin: "docs.mjs" },
    hosts: [],
    tools: [{ name: "docs/search", access: "read" }, { name: "docs/read_page", access: "read" }, { name: "docs/edit_page", access: "write" }, { name: "docs/delete_page", access: "read" }],
  });
  const allowed = { workspace: ["docs", "jira"], repository: [] as string[] };
  const offered = (c: Connector): ReadonlySet<string> | undefined => (c.id === "docs" ? new Set(["search", "read_page", "edit_page"]) : undefined);
  const allow = (targets: string[]) => {
    const g = (kind: "builtin" | "mcp", t: string[]) => ({ kind, operation: "call", targets: t, dataClassification: "restricted", credential: "none", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval: "none" }) as const;
    return assembleToolProfile({ id: "p", version: "1" }, [g("builtin", ["*"]), g("mcp", targets)]);
  };

  it("grants only tools that are offered and listed read; the rest is withheld", () => {
    const r = resolveStepConnectors({ step: ["docs"], approved: [plug], allowed, offered });
    expect(r).toEqual({ ok: true, grant: { connectors: ["docs"], mcp: ["docs/read_page", "docs/search"], withheld: ["docs/delete_page", "docs/edit_page"] } });
  });

  it("never grants a write tool, also under a profile that allows mcp call on it", () => {
    const r = resolveStepConnectors({ step: ["docs"], approved: [plug], allowed, offered, profile: allow(["docs/*"]) });
    expect(r.ok && r.grant.mcp).toEqual(["docs/read_page", "docs/search"]);
    expect(r.ok && r.grant.withheld).toContain("docs/edit_page");
  });

  it("grants no tool without `offered`, or when the plugin is not loaded", () => {
    for (const o of [undefined, () => undefined]) {
      expect(resolveStepConnectors({ step: ["docs"], approved: [plug], allowed, ...(o ? { offered: o } : {}) })).toEqual({
        ok: true,
        grant: { connectors: [], mcp: [], withheld: ["docs/delete_page", "docs/edit_page", "docs/read_page", "docs/search"] },
      });
    }
  });

  it("leaves an http connector as it was, with or without `offered`", () => {
    const base = resolveStepConnectors({ step: ["jira"], approved: [jira], allowed });
    expect(resolveStepConnectors({ step: ["jira"], approved: [jira], allowed, offered })).toEqual(base);
    expect(base).toEqual({ ok: true, grant: { connectors: ["jira"], mcp: ["jira/search"], withheld: ["jira/create_issue"] } });
  });
});

describe("Claude names", () => {
  it("allows granted tools and denies withheld ones, with no server wildcard", () => {
    const r = claudeConnectorRules(partial);
    expect(r).toEqual({ allow: ["mcp__jira__search"], deny: ["mcp__jira__create_issue"] });
    expect([...r.allow, ...r.deny].some((x) => x.includes("*"))).toBe(false);
  });

  it("replaces characters outside the name set", () => {
    expect(claudeServerName("my.wiki")).toBe("my_wiki");
    expect(claudeConnectorRules({ connectors: ["my.wiki"], mcp: ["my.wiki/get.page"], withheld: [] }).allow).toEqual(["mcp__my_wiki__get_page"]);
  });

  it("finds names that two different servers or tools share, withheld tools included", () => {
    const servers = (ids: string[]) => ids.map((id) => ({ id, url: "https://example.invalid/x", tools: [], all: true }));
    expect(claudeConnectorNameCollisions({ connectors: ["a.b", "a_b"], mcp: [], withheld: [] }, servers(["a.b", "a_b"]))).toEqual(["mcp__a_b"]);
    const g: StepConnectorGrant = { connectors: ["s"], mcp: ["s/search.read"], withheld: ["s/search_read"] };
    expect(claudeConnectorNameCollisions(g, servers(["s"]))).toEqual(["mcp__s__search_read"]);
    expect(claudeConnectorNameCollisions(partial, servers(["jira"]))).toEqual([]);
  });
});

describe("the session forms", () => {
  const servers = grantedServers(partial, approved);

  it("builds the Claude config and the Codex table", () => {
    expect(claudeMcpConfig(servers)).toEqual({ mcpServers: { jira: { type: "http", url: "https://example.invalid/jira" } } });
    expect(codexMcpServers(servers)).toBe('{"jira"={url="https://example.invalid/jira"}}');
    expect(codexMcpServers([])).toBe("{}");
  });

  const base = { prompt: "p", cwd: "/w", logFile: "/l" };
  it("leaves the Claude arguments alone without connectors", () => {
    for (const isolated of [true, false]) {
      const args = buildClaudeArgs({ ...base, isolated, allowedTools: ["Read"] });
      expect(args).not.toContain("--mcp-config");
      expect(args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--disallowedTools") + 1 + SESSION_DENY_RULES.length)).toEqual([...SESSION_DENY_RULES]);
    }
    expect(buildClaudeArgs({ ...base })).not.toContain("--strict-mcp-config");
  });

  it("adds the config, one strict flag and the rules next to the step's own", () => {
    const connectors = { configFile: "/r/connectors/a.json", allow: ["mcp__jira__search"], deny: ["mcp__jira__create_issue"] };
    for (const extra of [{}, { isolated: true }, { noMcp: true }]) {
      const args = buildClaudeArgs({ ...base, ...extra, allowedTools: ["Read"], connectors });
      expect(args[args.indexOf("--mcp-config") + 1]).toBe("/r/connectors/a.json");
      expect(args.filter((a) => a === "--strict-mcp-config")).toHaveLength(1);
      expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,mcp__jira__search");
      const at = args.indexOf("--disallowedTools");
      expect(args.slice(at + 1, at + 2 + SESSION_DENY_RULES.length)).toEqual([...SESSION_DENY_RULES, "mcp__jira__create_issue"]);
    }
  });

  it("puts the Codex table in place of an empty one, only in a clean or reviewer session", () => {
    const common = { prompt: "p", cwd: "/w", logFile: "/l", sandbox: "read-only" as const };
    const clean = buildCodexArgs({ ...common, clean: true, mcpServers: codexMcpServers(servers) });
    expect(clean.filter((a) => a.startsWith("mcp_servers="))).toEqual(['mcp_servers={"jira"={url="https://example.invalid/jira"}}']);
    expect(buildCodexArgs({ ...common, clean: true })).toContain("mcp_servers={}");
    expect(buildCodexArgs({ ...common, mcpServers: codexMcpServers(servers) }).some((a) => a.startsWith("mcp_servers="))).toBe(false);
  });
});

describe("connectorTargetRefusal", () => {
  const o = { agent: "claude" as const, via: false, container: false, permissionMode: "default", requested: ["jira"], grant: partial, approved, allowedRules: [] as string[] };

  it("never refuses a step that names no connectors", () => {
    for (const agent of ["claude", "codex", "copilot"] as const) {
      for (const permissionMode of ["default", "bypassPermissions", "auto"]) {
        expect(connectorTargetRefusal({ ...o, agent, permissionMode, requested: [], grant: { connectors: [], mcp: [], withheld: [] }, via: true, container: true })).toBeUndefined();
      }
    }
  });

  it("lets Claude Code use a granted plugin connector and refuses the other targets (#1942)", () => {
    const plug = ConnectorSchema.parse({ id: "docs", title: "Docs", transport: { type: "plugin", plugin: "docs.mjs" }, hosts: [], tools: [{ name: "docs/search", access: "read" }] });
    const grant: StepConnectorGrant = { connectors: ["docs"], mcp: ["docs/search"], withheld: [] };
    const p = { ...o, requested: ["docs"], grant, approved: [...approved, plug] };
    expect(connectorTargetRefusal({ ...p, agent: "claude" })).toBeUndefined();
    expect(connectorTargetRefusal({ ...p, agent: "codex" })).toContain("[connector-plugin-codex]");
    expect(connectorTargetRefusal({ ...p, agent: "copilot" })).toContain("[connector-copilot]");
    expect(connectorTargetRefusal({ ...p, via: true })).toContain("[connector-api]");
    // plugin code runs in the server, so the container's host list does not limit it (#2126)
    expect(connectorTargetRefusal({ ...p, container: true })).toContain("[connector-container-plugin]");
    expect(connectorTargetRefusal({ ...p, container: true, hosts: { listed: ["docs"], gaps: [] } })).toContain("[connector-container-plugin]");
    expect(connectorTargetRefusal({ ...o, requested: [] })).toBeUndefined();
  });

  it("refuses a requested plugin connector that got no tool as [connector-plugin], not as [connector-none]", () => {
    const plug = ConnectorSchema.parse({ id: "docs", title: "Docs", transport: { type: "plugin", plugin: "docs.mjs" }, hosts: [], tools: [{ name: "docs/search", access: "read" }] });
    const r = connectorTargetRefusal({ ...o, requested: ["docs"], grant: { connectors: [], mcp: [], withheld: [] }, approved: [...approved, plug] });
    expect(r).toContain("[connector-plugin]");
    expect(r).not.toContain("[connector-none]");
  });

  it("refuses a named connector with no granted tool", () => {
    expect(connectorTargetRefusal({ ...o, grant: { connectors: [], mcp: [], withheld: ["jira/search"] } })).toContain("[connector-none]");
  });

  it("refuses a partial grant on Codex only, and lets a whole one through", () => {
    const r = connectorTargetRefusal({ ...o, agent: "codex" });
    expect(r).toContain("[connector-partial]");
    expect(r).toContain("jira");
    expect(connectorTargetRefusal({ ...o, agent: "codex", grant: whole })).toBeUndefined();
    expect(connectorTargetRefusal(o)).toBeUndefined();
  });

  it("refuses a connector with a credential on Codex (its address would be on the command line), and not on Claude", () => {
    const withCredential = approved.map((c) => (c.id === "jira" ? { ...c, credential: "jira-token" } : c));
    expect(connectorTargetRefusal({ ...o, agent: "codex", grant: whole, approved: withCredential })).toContain("[connector-credential-codex]");
    expect(connectorTargetRefusal({ ...o, agent: "claude", approved: withCredential })).toBeUndefined();
    expect(connectorTargetRefusal({ ...o, agent: "codex", grant: whole })).toBeUndefined();
  });

  it("refuses stdio on every agent, and Copilot always", () => {
    const grant = { connectors: ["local"], mcp: ["local/run"], withheld: [] };
    for (const agent of ["claude", "codex", "copilot"] as const) expect(connectorTargetRefusal({ ...o, agent, requested: ["local"], grant })).toContain("[connector-stdio]");
    expect(connectorTargetRefusal({ ...o, agent: "copilot" })).toContain("[connector-copilot]");
  });

  it("refuses the API runner, a run container, Claude's open modes and a name collision", () => {
    expect(connectorTargetRefusal({ ...o, via: true })).toContain("[connector-api]");
    // #2126: a container with no host listing is refused (fail closed)
    expect(connectorTargetRefusal({ ...o, container: true })).toContain("[connector-host]");
    // #1743: a granted connector that is not on the container's list gets the more precise reason first
    const off = { listed: [] as string[], gaps: [{ id: "jira", why: "a wildcard" }] };
    const r = connectorTargetRefusal({ ...o, container: true, hosts: off });
    expect(r).toContain("[connector-host]");
    expect(r).toContain("jira (a wildcard)");
    expect(connectorTargetRefusal({ ...o, container: true, hosts: { listed: [], gaps: [] } })).toContain("its hosts are not on the run container's list");
    // #2126: Claude Code in a run container uses a granted connector whose hosts are listed; the old text is gone
    expect(connectorTargetRefusal({ ...o, container: true, hosts: { listed: ["jira"], gaps: [] } })).toBeUndefined();
    expect(connectorTargetRefusal({ ...o, agent: "codex", container: true, hosts: { listed: ["jira"], gaps: [] } })).toContain("[connector-container-codex]");
    expect(connectorTargetRefusal({ ...o, agent: "copilot", container: true, hosts: { listed: ["jira"], gaps: [] } })).toContain("[connector-copilot]");
    expect(connectorTargetRefusal({ ...o, permissionMode: "bypassPermissions", container: true, hosts: { listed: ["jira"], gaps: [] } })).toContain("[connector-permission-mode]");
    const stdio = { connectors: ["local"], mcp: ["local/run"], withheld: [] };
    expect(connectorTargetRefusal({ ...o, requested: ["local"], grant: stdio, container: true, hosts: { listed: ["local"], gaps: [] } })).toContain("[connector-stdio]");
    expect(connectorTargetRefusal({ ...o, container: false, hosts: off })).toBeUndefined();
    expect(connectorTargetRefusal({ ...o, container: true, requested: [], hosts: off })).toBeUndefined();
    for (const permissionMode of ["bypassPermissions", "auto"]) expect(connectorTargetRefusal({ ...o, permissionMode })).toContain("[connector-permission-mode]");
    const clash = { connectors: ["jira"], mcp: ["jira/search.read"], withheld: ["jira/search_read"] };
    expect(connectorTargetRefusal({ ...o, grant: clash })).toContain("[connector-name]");
  });
});

describe("allow rules that reach MCP", () => {
  const o = { agent: "claude" as const, via: false, container: false, permissionMode: "default", requested: ["jira"], grant: partial, approved, allowedRules: [] as string[] };

  it("refuses a whole-server, wildcard or uncatalogued MCP rule, and keeps ordinary rules", () => {
    for (const rule of ["mcp__*", "mcp__jira", "mcp__jira__*", "mcp__jira__get_secret", "mcp", "mcp(x)"]) {
      expect(connectorTargetRefusal({ ...o, allowedRules: ["Read", rule] }), rule).toContain("[connector-own-rule]");
    }
    expect(connectorTargetRefusal({ ...o, allowedRules: ["Read", "Bash(npm test)", "Edit"] })).toBeUndefined();
  });
});

describe("writeConnectorConfig", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "connector-session-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("names the file in the run folder with a cleaned step key", () => {
    expect(connectorConfigFile("/run", "sub/../a b", 2, "claude")).toBe("/run/connectors/sub____a_b-2-claude.json");
  });

  it("writes a private file under connectors/", () => {
    const file = connectorConfigFile(dir, "a", 1, "claude");
    writeConnectorConfig(file, { mcpServers: {} });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: {} });
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(file.startsWith(join(dir, "connectors"))).toBe(true);
  });

  it("replaces a link planted at the path and leaves its target alone", () => {
    const file = connectorConfigFile(dir, "a", 1, "claude");
    mkdirSync(join(dir, "connectors"));
    const target = join(dir, "target.txt");
    writeFileSync(target, "keep");
    symlinkSync(target, file);
    writeConnectorConfig(file, { mcpServers: {} });
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
  });
});
