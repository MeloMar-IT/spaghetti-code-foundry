import { describe, expect, it } from "vitest";
import { RepoWatcherSchema, WatcherSchema } from "../src/config.js";
import { CONNECTOR_ID_RE as FROM_CONNECTORS, ConnectorSchema, type Connector } from "../src/connectors/schema.js";
import { stepConnectorGrant } from "../src/agents/tool-gate.js";
import { parseFlow } from "../src/flow/load.js";
import { ClaudeStepSchema } from "../src/flow/schema.js";
import { assembleToolProfile, resolveStepConnectors, unknownConnectorsText, unknownFlowConnectors, type OperationGrant } from "../src/tool-profile/resolve.js";
import { CONNECTOR_ID_RE, checkedConnectorIds } from "../src/workspaces/list.js";

const jira: Connector = ConnectorSchema.parse({
  id: "jira",
  title: "Jira",
  transport: { type: "http", url: "https://example.invalid/jira" },
  hosts: ["example.invalid"],
  tools: [
    { name: "jira/search", access: "read" },
    { name: "jira/create_issue", access: "write" },
  ],
});
const wiki: Connector = ConnectorSchema.parse({
  id: "wiki",
  title: "Wiki",
  transport: { type: "http", url: "https://example.invalid/wiki" },
  hosts: ["example.invalid"],
  tools: [{ name: "wiki/get_page", access: "read" }],
});
const approved = [jira, wiki];
const none = { workspace: [], repository: [] };

const mcpProfile = (targets: string[] | undefined, approval: "none" | "required" = "none") => {
  const grants: OperationGrant[] = [{ kind: "builtin", operation: "call", targets: ["*"], dataClassification: "restricted", credential: "none", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval: "none" }];
  if (targets) grants.push({ kind: "mcp", operation: "call", targets, dataClassification: "restricted", credential: "none", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval });
  return assembleToolProfile({ id: "p", version: "1" }, grants);
};

describe("resolveStepConnectors", () => {
  it("grants nothing when the step names nothing, even if everything is allowed", () => {
    const allowed = { workspace: ["jira"], repository: ["jira"] };
    for (const step of [undefined, []]) {
      expect(resolveStepConnectors({ step, approved, allowed })).toEqual({ ok: true, grant: { connectors: [], mcp: [], withheld: [] } });
    }
  });

  it("refuses a named connector that neither the workspace nor the watcher allows", () => {
    const r = resolveStepConnectors({ step: ["jira"], approved, allowed: none });
    expect(r).toMatchObject({ ok: false, refused: [{ id: "jira", code: "connector-unavailable", why: "not-allowed" }] });
    if (!r.ok) expect(r.reason).toMatch(/^connectors: .*jira \[connector-unavailable\]/);
  });

  it.each([
    ["the workspace", { workspace: ["jira"], repository: [] }],
    ["the watcher", { workspace: [], repository: ["jira"] }],
    ["both", { workspace: ["jira"], repository: ["jira"] }],
  ])("grants a read tool and leaves out a write tool when %s allows it", (_n, allowed) => {
    expect(resolveStepConnectors({ step: ["jira"], approved, allowed })).toEqual({ ok: true, grant: { connectors: ["jira"], mcp: ["jira/search"], withheld: ["jira/create_issue"] } });
  });

  it("refuses the whole step when one of two ids is refused", () => {
    const r = resolveStepConnectors({ step: ["jira", "wiki"], approved, allowed: { workspace: ["jira"], repository: [] } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refused.map((x) => x.id)).toEqual(["wiki"]);
  });

  it("refuses an id that is not approved", () => {
    const r = resolveStepConnectors({ step: ["nope"], approved, allowed: { workspace: ["nope"], repository: [] } });
    expect(r).toMatchObject({ ok: false, refused: [{ id: "nope", why: "not-approved" }] });
    if (!r.ok) expect(r.reason).toContain("nope [connector-unavailable]");
  });

  it("refuses stored step data that is not a list of ids, and never shows the raw text", () => {
    for (const step of ["jira", ["Bad Id <script>"], [3]]) {
      const r = resolveStepConnectors({ step, approved, allowed: { workspace: ["jira"], repository: [] } });
      expect(r).toMatchObject({ ok: false, refused: [{ why: "invalid" }] });
      if (!r.ok) expect(r.reason).not.toMatch(/Bad Id|script/);
    }
  });

  it("lists a repeated id once", () => {
    const r = resolveStepConnectors({ step: ["jira", "jira"], approved, allowed: { workspace: ["jira"], repository: [] } });
    expect(r).toMatchObject({ ok: true, grant: { connectors: ["jira"] } });
  });

  it("follows the declared profile: write only when it allows mcp call on the tool", () => {
    const allowed = { workspace: ["jira"], repository: [] };
    const run = (profile: ReturnType<typeof mcpProfile>) => resolveStepConnectors({ step: ["jira"], approved, allowed, profile });
    expect(run(mcpProfile(["jira/*"]))).toEqual({ ok: true, grant: { connectors: ["jira"], mcp: ["jira/create_issue", "jira/search"], withheld: [] } });
    expect(run(mcpProfile(["jira/search"]))).toEqual({ ok: true, grant: { connectors: ["jira"], mcp: ["jira/search"], withheld: ["jira/create_issue"] } });
    expect(run(mcpProfile(undefined))).toEqual({ ok: true, grant: { connectors: [], mcp: [], withheld: ["jira/create_issue", "jira/search"] } });
    // a tool that needs approval is still granted: the profile holds the approval
    expect(run(mcpProfile(["jira/*"], "required"))).toMatchObject({ ok: true, grant: { mcp: ["jira/create_issue", "jira/search"] } });
  });

  it("gives a sorted result whatever the order of the tools", () => {
    const reversed: Connector = { ...jira, tools: [...jira.tools].reverse() };
    const r = resolveStepConnectors({ step: ["jira"], approved: [reversed], allowed: { workspace: ["jira"], repository: [] }, profile: mcpProfile(["jira/*"]) });
    expect(r).toMatchObject({ ok: true, grant: { mcp: ["jira/create_issue", "jira/search"] } });
  });

  it("keeps the reason short for many refused ids", () => {
    const many = Array.from({ length: 14 }, (_v, i) => `x${i}`);
    const r = resolveStepConnectors({ step: many, approved, allowed: none });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("(+4 more)");
  });
});

describe("stepConnectorGrant (the gate's decision, in-process)", () => {
  const base = { approved, watcherConnectors: undefined, workspaceAllows: [] as string[] };
  const LINE = "connectors: granted jira — 1 MCP tool(s), 1 left out (write tools need a declared tool profile that allows them); no MCP server is started yet";

  it("grants nothing and logs nothing for a step that names no connector, even when allowed", () => {
    expect(stepConnectorGrant({ ...base, connectors: undefined, workspaceAllows: ["jira"] })).toEqual({ grant: { connectors: [], mcp: [], withheld: [] } });
  });

  it("logs what it grants when the step names a connector", () => {
    expect(stepConnectorGrant({ ...base, connectors: ["jira"], workspaceAllows: ["jira"] })).toEqual({
      grant: { connectors: ["jira"], mcp: ["jira/search"], withheld: ["jira/create_issue"] },
      line: LINE,
    });
  });

  it("refuses when the saved watcher list is malformed: fails closed", () => {
    expect(stepConnectorGrant({ ...base, connectors: ["jira"], watcherConnectors: "jira" })).toMatchObject({ refused: expect.stringContaining("jira [connector-unavailable]") });
  });

  it("uses a valid saved watcher list as the repository's allowance", () => {
    expect(stepConnectorGrant({ ...base, connectors: ["jira"], watcherConnectors: ["jira"] })).toMatchObject({ grant: { connectors: ["jira"] } });
  });

  it("takes write tools only from a declared profile that allows them", () => {
    const r = stepConnectorGrant({ ...base, connectors: ["jira"], workspaceAllows: ["jira"], declared: mcpProfile(["jira/*"]) });
    expect(r).toMatchObject({ grant: { mcp: ["jira/create_issue", "jira/search"], withheld: [] } });
    expect(r).toMatchObject({ line: expect.stringContaining("connectors: granted jira — 2 MCP tool(s), 0 left out") });
  });
});

describe("the load error for unknown connectors", () => {
  const flow = parseFlow("name: t\nsteps:\n  - {id: a, type: claude, connectors: [jira, nope], prompt: p}\n  - {id: b, type: shell, run: echo}\n  - {id: c, type: claude, prompt: p}\n");

  it("finds each unapproved id with its place, and ignores steps without the field", () => {
    expect(unknownFlowConnectors(flow.steps, [jira])).toEqual([{ path: "steps.0.connectors.1", id: "nope" }]);
    expect(unknownFlowConnectors(flow.steps, approved.concat({ ...jira, id: "nope" }))).toEqual([]);
  });

  it("says where and which, and shows only ids that are slugs", () => {
    expect(unknownConnectorsText([{ path: "steps.0.connectors.1", id: "nope" }])).toContain('steps.0.connectors.1: unknown connector "nope"');
    expect(unknownConnectorsText([{ path: "steps.0.connectors.0", id: "Bad <b>" }])).not.toContain("Bad");
  });
});

describe("the connector fields of the schemas", () => {
  it("accepts slug ids on a claude step and refuses repeats, other text and more than 50", () => {
    const base = { id: "a", type: "claude", prompt: "p" };
    expect(ClaudeStepSchema.safeParse({ ...base, connectors: ["jira"] }).success).toBe(true);
    expect(ClaudeStepSchema.safeParse({ ...base, connectors: ["Jira"] }).success).toBe(false);
    expect(ClaudeStepSchema.safeParse({ ...base, connectors: ["jira", "jira"] }).success).toBe(false);
    expect(ClaudeStepSchema.safeParse({ ...base, connectors: Array.from({ length: 51 }, (_v, i) => `c${i}`) }).success).toBe(false);
  });

  it("lets a watcher list connectors, and a monitor refuses them", () => {
    const w = { id: "w", github_repo: "acme/app", source: "issues" };
    expect(WatcherSchema.parse({ ...w, connectors: ["jira"] }).connectors).toEqual(["jira"]);
    expect(RepoWatcherSchema.parse({ id: "w", connectors: ["jira"] }).connectors).toEqual(["jira"]);
    const m = WatcherSchema.safeParse({ id: "m", source: "monitor", github_repo: "", connectors: ["jira"] });
    expect(m.success).toBe(false);
    expect(JSON.stringify(m.error?.issues)).toContain("a monitor does not use this");
  });
});

describe("checkedConnectorIds", () => {
  it("copies a valid list and fails closed for anything else", () => {
    const list = ["jira"];
    const copy = checkedConnectorIds(list);
    expect(copy).toEqual(["jira"]);
    expect(copy).not.toBe(list);
    for (const bad of [[], "x", ["Bad"], ["a", "a"], Array.from({ length: 51 }, (_v, i) => `c${i}`), undefined, null]) expect(checkedConnectorIds(bad)).toBeUndefined();
  });

  it("shares one id pattern with the connector schema", () => {
    expect(FROM_CONNECTORS).toBe(CONNECTOR_ID_RE);
  });
});
