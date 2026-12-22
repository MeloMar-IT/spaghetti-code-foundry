// The hosts of the connectors a run container is granted (#1743). Unit tests: pure functions, flows injected, no network.
import { describe, expect, it } from "vitest";
import { ConnectorSchema, type Connector } from "../src/connectors/schema.js";
import { flowConnectors, sameHostList, withConnectorHosts, type FlowConnectorInputs } from "../src/containers/connector-hosts.js";
import { parseFlow } from "../src/flow/load.js";

const make = (id: string, hosts: string[], over: Record<string, unknown> = {}, access: "read" | "write" = "read"): Connector =>
  ConnectorSchema.parse({ id, title: id, transport: { type: "http", url: `https://${id}.example.invalid/mcp` }, hosts, tools: [{ name: `${id}/search`, access }], ...over });
const stdio = (id: string): Connector => make(id, [], { transport: { type: "stdio", command: "tool" } });

describe("withConnectorHosts", () => {
  it("returns the base list when there are no connectors", () => {
    const r = withConnectorHosts(["github.com"], []);
    expect(r).toEqual({ hosts: ["github.com"], added: [], listed: [], gaps: [] });
  });

  it("adds the hosts after the base list, in lower case", () => {
    const upper = { ...make("jira", []), hosts: ["Jira.Example.Invalid"] };
    const r = withConnectorHosts(["github.com"], [upper]);
    expect(r.hosts).toEqual(["github.com", "jira.example.invalid"]);
    expect(r.added).toEqual(["jira.example.invalid"]);
    expect(r.listed).toEqual(["jira"]);
  });

  it("adds a host once: already in the base, or named by two connectors", () => {
    const r = withConnectorHosts(["jira.example.invalid"], [make("jira", ["jira.example.invalid"]), make("a", ["x.example.invalid", "a.example.invalid"]), make("b", ["x.example.invalid", "b.example.invalid"])]);
    expect(r.hosts).toEqual(["jira.example.invalid", "x.example.invalid", "a.example.invalid", "b.example.invalid"]);
    expect(r.listed).toEqual(["jira", "a", "b"]);
  });

  it("counts the same id once", () => {
    const j = make("jira", ["jira.example.invalid"]);
    expect(withConnectorHosts([], [j, j]).listed).toEqual(["jira"]);
  });

  it("refuses a wildcard, keeps the other hosts and does not list the connector", () => {
    const r = withConnectorHosts([], [make("jira", ["*.example.invalid", "jira.example.invalid"])]);
    expect(r.hosts).toEqual(["jira.example.invalid"]);
    expect(r.listed).toEqual([]);
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]?.id).toBe("jira");
    expect(r.gaps[0]?.why).toContain("wildcard");
  });

  it("does not list an http connector without hosts, and lists a stdio one", () => {
    const r = withConnectorHosts([], [make("web", []), stdio("local")]);
    expect(r.hosts).toEqual([]);
    expect(r.listed).toEqual(["local"]);
    expect(r.gaps.map((g) => g.id)).toEqual(["web"]);
  });

  it("lists an address that the base list covers", () => {
    expect(withConnectorHosts(["web.example.invalid"], [make("web", [])]).listed).toEqual(["web"]);
  });

  it("needs the port of the address to be covered", () => {
    const on8443 = (hosts: string[]): Connector => make("web", hosts, { transport: { type: "http", url: "https://web.example.invalid:8443/mcp" } });
    expect(withConnectorHosts([], [on8443(["web.example.invalid"])]).gaps[0]?.why).toContain("web.example.invalid:8443");
    expect(withConnectorHosts([], [on8443(["web.example.invalid:8443"])]).listed).toEqual(["web"]);
  });

  it("does not list a loopback address", () => {
    const r = withConnectorHosts([], [make("web", [], { transport: { type: "http", url: "http://localhost:3000/mcp" } })]);
    expect(r.listed).toEqual([]);
    expect(r.gaps[0]?.why).toContain("this computer");
  });

  it("does not list a connector whose hosts do not fit, and never cuts the base", () => {
    const r = withConnectorHosts(["a.example.invalid"], [make("jira", ["jira.example.invalid"])], 1);
    expect(r.hosts).toEqual(["a.example.invalid"]);
    expect(r.gaps[0]?.why).toContain("full");
  });

  it("gives the same result in either order", () => {
    const a = make("web", []);
    const b = make("api", ["web.example.invalid", "api.example.invalid"]);
    const x = withConnectorHosts([], [a, b]);
    const y = withConnectorHosts([], [b, a]);
    expect(x.listed.slice().sort((p, q) => p.localeCompare(q))).toEqual(["api", "web"]);
    expect(y.listed.slice().sort((p, q) => p.localeCompare(q))).toEqual(["api", "web"]);
    expect(x.hosts).toEqual(y.hosts);
  });
});

describe("flowConnectors", () => {
  const jira = make("jira", ["jira.example.invalid"]);
  const wiki = make("wiki", ["wiki.example.invalid"], {}, "write");
  const inputs = (over: Partial<FlowConnectorInputs> = {}): FlowConnectorInputs => ({
    approved: [jira, wiki], allowed: ["jira", "wiki"], watcherAllowed: [], profile: undefined, repo: "/repo", load: () => { throw new Error("no sub-flow"); }, ...over,
  });
  const flow = (steps: string) => parseFlow(`name: t\nsteps:\n${steps}`);
  const ids = (l: Connector[]): string[] => l.map((c) => c.id);

  it("returns the connectors a step is granted, in the order they are named", () => {
    const f = flow("  - {id: a, type: claude, prompt: x, connectors: [jira]}");
    expect(ids(flowConnectors(f, inputs()))).toEqual(["jira"]);
  });

  it("leaves out a connector that is not allowed or not approved", () => {
    const f = flow("  - {id: a, type: claude, prompt: x, connectors: [jira]}");
    expect(flowConnectors(f, inputs({ allowed: [] }))).toEqual([]);
    expect(flowConnectors(f, inputs({ approved: [] }))).toEqual([]);
    expect(ids(flowConnectors(f, inputs({ allowed: [], watcherAllowed: ["jira"] })))).toEqual(["jira"]);
  });

  it("leaves out a write-only connector without a grant", () => {
    const f = flow("  - {id: a, type: claude, prompt: x, connectors: [wiki]}");
    expect(flowConnectors(f, inputs())).toEqual([]);
  });

  it("grants nothing when the profile cannot be read", () => {
    const f = flow("  - {id: a, type: claude, prompt: x, connectors: [jira]}");
    expect(flowConnectors(f, inputs({ profile: null }))).toEqual([]);
  });

  it("adds nothing for a step without connectors or a shell step", () => {
    const f = flow("  - {id: a, type: claude, prompt: x}\n  - {id: b, type: shell, run: echo}");
    expect(flowConnectors(f, inputs())).toEqual([]);
  });

  it("looks into a sub-flow, stops at a cycle and skips one that does not load", () => {
    const child = flow("  - {id: a, type: claude, prompt: x, connectors: [jira]}");
    const parent = flow("  - {id: s, type: flow, flow: child}\n  - {id: t, type: flow, flow: missing}");
    const load = (name: string) => {
      if (name !== "child") throw new Error("not found");
      return { flow: child, path: "/child.yaml" };
    };
    expect(ids(flowConnectors(parent, inputs({ load: load as unknown as FlowConnectorInputs["load"] })))).toEqual(["jira"]);
    const loop = flow("  - {id: s, type: flow, flow: loop}");
    let calls = 0;
    const again = () => {
      calls++;
      return { flow: loop, path: "/loop.yaml" };
    };
    expect(flowConnectors(loop, inputs({ load: again as unknown as FlowConnectorInputs["load"] }))).toEqual([]);
    expect(calls).toBeLessThan(3);
  });
});

describe("addresses the proxy always refuses", () => {
  const url = (u: string, hosts: string[]): Connector => make("web", hosts, { transport: { type: "http", url: u } });

  it("does not list a private or loopback literal address, and adds nothing for it", () => {
    // the schema refuses an IP address as a host entry, so the address comes from the URL
    for (const u of ["https://10.0.0.5/mcp", "https://192.168.1.20/mcp", "https://172.16.4.4/mcp", "https://169.254.1.1/mcp", "https://100.64.0.9/mcp", "https://127.0.0.2/mcp"]) {
      const r = withConnectorHosts([], [url(u, [])]);
      expect(r.listed, u).toEqual([]);
      expect(r.added, u).toEqual([]);
      expect(r.gaps[0]?.why, u).toContain("its address is");
    }
  });

  it("refuses a private literal entry given to the function (defence in depth: the schema refuses it first), and keeps the other entries", () => {
    // a plain object, not a schema result: the function checks its input again
    const raw = { id: "web", hosts: ["10.0.0.5:8443", "api.example.invalid"], transport: { type: "stdio" as const, command: "tool", args: [] } };
    const r = withConnectorHosts([], [raw]);
    expect(r.hosts).toEqual(["api.example.invalid"]);
    expect(r.gaps[0]?.why).toContain("10.0.0.5:8443");
    expect(r.listed).toEqual([]);
  });

  it("does not list an IPv6 literal address", () => {
    const v6 = withConnectorHosts([], [url("https://[2001:db8::1]/mcp", [])]);
    expect(v6.listed).toEqual([]);
    expect(v6.gaps[0]?.why).toContain("IPv6");
  });

  it("does not refuse a name that merely looks private: DNS is the proxy's check at connect time", () => {
    expect(withConnectorHosts([], [url("https://intranet.example.invalid/mcp", ["intranet.example.invalid"])]).listed).toEqual(["web"]);
  });
});

describe("sameHostList", () => {
  it("compares as sets, and has nothing to compare without a record", () => {
    expect(sameHostList(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameHostList(["a"], ["a", "b"])).toBe(false);
    expect(sameHostList(["a", "b"], ["a"])).toBe(false);
    expect(sameHostList(["a", "b"], ["a", "c"])).toBe(false);
    expect(sameHostList(undefined, ["a"])).toBe(true);
  });
});
