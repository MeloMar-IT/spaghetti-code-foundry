// The hosts of a run container's proxy (#1468): what the server sends with the start. Unit tests: the flow, the config, the environment
// and the workspace list are injected; nothing reads the real home folder or the network.
import { describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { type HostsDeps, runEgressHosts } from "../src/containers/hosts.js";
import { MAX_EGRESS_HOSTS, isEgressHost } from "../src/containers/requests.js";
import { GITHUB_HOSTS, PACKAGE_HOSTS } from "../src/engine/egress.js";
import { parseFlow } from "../src/flow/load.js";
import type { PluginHostLookup } from "../src/plugins/needs.js";

const workspaces: { id: string; hosts: string[] }[] = [];
vi.mock("../src/workspaces/index.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/workspaces/index.js")>()), currentWorkspaces: () => workspaces }));

const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...over });
const flow = (steps: string) => parseFlow(`name: t\nsteps:\n${steps}`);
const CLAUDE = flow("  - {id: a, type: claude, prompt: x}");
const run = (over: Partial<HostsDeps> = {}) => runEgressHosts({ config: cfg(), flow: CLAUDE, repo: "/repo", env: {}, ...over });
const GATEWAY = cfg({ providers: { gw: { kind: "anthropic-compatible", base_url: "https://gw.example.invalid:8443", api_key_env: "GW_KEY_VAR" } } });
const GW_FLOW = flow("  - {id: a, type: claude, provider: gw, prompt: x}");

describe("runEgressHosts", () => {
  it("lists GitHub, the package registries and the default Claude host, and says how many", () => {
    const { hosts, lines } = run();
    for (const h of [...GITHUB_HOSTS, ...PACKAGE_HOSTS, "api.anthropic.com:443"]) expect(hosts).toContain(h);
    expect(lines.at(-1)).toMatch(/^network: \d+ hosts through the run's proxy: .*api\.anthropic\.com:443/);
    expect(hosts.every((h) => isEgressHost(h))).toBe(true);
    expect(new Set(hosts).size).toBe(hosts.length);
  });

  it("lists the host and port of an anthropic-compatible provider's https endpoint", () => {
    const { hosts, lines } = run({ config: GATEWAY, flow: GW_FLOW });
    expect(hosts).toContain("gw.example.invalid:8443");
    expect(lines.at(-1)).toContain("gw.example.invalid:8443");
  });

  it("gives a target with an assigned AI account the default endpoint, not one the environment names", () => {
    const env = { ANTHROPIC_BASE_URL: "https://override.example.invalid" };
    expect(run({ env }).hosts).toContain("override.example.invalid:443");
    const readAccount = () => ({ id: "a1", name: "Team", kind: "claude-oauth-token" as const, secret: "fake-account-secret-value-0004" });
    const { hosts } = run({ env, aiAccounts: { claude: "a1" }, readAccount });
    expect(hosts).not.toContain("override.example.invalid:443");
    expect(hosts).toContain("api.anthropic.com:443");
  });

  it("takes the endpoint the environment names, and leaves out one that agent_env tries to set (the step ignores it too)", () => {
    expect(run({ env: { ANTHROPIC_BASE_URL: "https://env.example.invalid:9443" } }).hosts).toContain("env.example.invalid:9443");
    const { hosts } = run({ vars: { agent_env: "ANTHROPIC_BASE_URL=https://agent-env.example.invalid" } });
    expect(hosts).not.toContain("agent-env.example.invalid:443");
    expect(hosts).toContain("api.anthropic.com:443");
  });

  it("gives a local model a line and no host", () => {
    const { hosts, lines } = run({ flow: flow("  - {id: a, type: claude, model: ollama:qwen, prompt: x}") });
    expect(lines.join("\n")).toContain("a local model (ollama) on this computer cannot be reached from a run container");
    expect(hosts.some((h) => h.startsWith("localhost") || h.startsWith("127."))).toBe(false);
  });

  it("refuses an http endpoint that is not local, with a line and no host", () => {
    const http = cfg({ providers: { gw: { kind: "anthropic-compatible", base_url: "http://gw.example.invalid", api_key_env: "GW_KEY_VAR" } } });
    const { hosts, lines } = run({ config: http, flow: GW_FLOW });
    expect(lines.join("\n")).toContain("the model endpoint of claude (gw) is not allowed in a run container");
    expect(hosts.some((h) => h.startsWith("gw.example.invalid"))).toBe(false);
  });

  it("says so when the provider cannot be worked out, and still lists the rest", () => {
    const broken = cfg({ providers: { gw: { kind: "anthropic-compatible", api_key_env: "GW_KEY_VAR" } } });
    const { hosts, lines } = run({ config: broken, flow: GW_FLOW });
    expect(lines.join("\n")).toMatch(/model host of claude \(gw\) could not be worked out/);
    expect(hosts).toContain("github.com");
  });

  it("lists the workspace's hosts in lower case, and leaves out an entry that is not valid, with a line", () => {
    workspaces.splice(0, workspaces.length, { id: "w1", hosts: ["Build.Example.Invalid", "bad host", "x;y"] });
    const { hosts, lines } = run({ workspace: "w1" });
    expect(hosts).toContain("build.example.invalid");
    expect(hosts).not.toContain("bad host");
    expect(lines.filter((l) => l.includes("not valid"))).toHaveLength(2);
    workspaces.splice(0);
  });

  it("stops at the most hosts, keeps the model host, and says that the rest was left out", () => {
    workspaces.splice(0, workspaces.length, { id: "w2", hosts: Array.from({ length: 100 }, (_, i) => `h${i}.example.invalid`) });
    const { hosts, lines } = run({ workspace: "w2" });
    expect(hosts).toHaveLength(MAX_EGRESS_HOSTS);
    expect(hosts).toContain("api.anthropic.com:443");
    expect(lines.join("\n")).toContain(`more than ${MAX_EGRESS_HOSTS} hosts`);
    workspaces.splice(0);
  });

  it("gives only the base hosts for a flow with no agent step", () => {
    const { hosts, lines } = run({ flow: flow('  - {id: a, type: shell, run: "true"}') });
    expect(hosts).toEqual([...GITHUB_HOSTS, ...PACKAGE_HOSTS]);
    expect(lines.at(-1)).toContain("no model host");
  });
});

describe("runEgressHosts with connectors (#1743)", () => {
  const conn = (id: string, hosts: string[]) => ({ id, title: id, transport: { type: "http", url: `https://${id}.example.invalid/mcp` }, hosts, tools: [{ name: `${id}/search`, access: "read" }] });
  const withConnectors = cfg({ connectors: [conn("jira", ["jira.example.invalid"]), conn("wiki", ["*.wiki.example.invalid"])] });
  const JIRA_FLOW = flow("  - {id: a, type: claude, prompt: x, connectors: [jira]}");

  it("gives exactly today's hosts and lines for a flow without connector steps", () => {
    expect(run({ config: withConnectors, watcherConnectors: ["jira", "wiki"] })).toEqual({ ...run(), connectors: { listed: [], gaps: [] } });
  });

  it("adds the hosts of a granted connector, after today's list", () => {
    const base = run();
    const r = run({ config: withConnectors, flow: JIRA_FLOW, watcherConnectors: ["jira"] });
    expect(r.hosts).toEqual([...base.hosts, "jira.example.invalid"]);
    expect(r.lines).toContain("network: connector hosts: jira.example.invalid");
    expect(r.lines.at(-1)).toContain(`${base.hosts.length + 1} hosts`);
    expect(r.connectors.listed).toEqual(["jira"]);
  });

  it("adds nothing when the run does not allow the connector", () => {
    const base = run();
    for (const watcherConnectors of [undefined, ["Bad id"], []]) {
      const r = run({ config: withConnectors, flow: JIRA_FLOW, ...(watcherConnectors ? { watcherConnectors } : {}) });
      expect(r.hosts).toEqual(base.hosts);
      expect(r.lines.some((l) => l.includes("connector"))).toBe(false);
    }
  });

  it("refuses a wildcard host, with a line, and does not list the connector", () => {
    const r = run({ config: withConnectors, flow: flow("  - {id: a, type: claude, prompt: x, connectors: [wiki]}"), watcherConnectors: ["wiki"] });
    expect(r.hosts).toEqual(run().hosts);
    expect(r.lines.join("\n")).toMatch(/network: connector wiki cannot be reached from the run container: .*wildcard/);
    expect(r.connectors.listed).toEqual([]);
    expect(r.connectors.gaps.map((g) => g.id)).toEqual(["wiki"]);
  });

  it("lists the hosts of a connector granted to one step for the whole container, also for a step that has no connector (the container is started once per run)", () => {
    const twoSteps = flow("  - {id: a, type: claude, prompt: x, connectors: [jira]}\n  - {id: b, type: claude, prompt: y}");
    const r = run({ config: withConnectors, flow: twoSteps, watcherConnectors: ["jira"] });
    expect(r.hosts).toContain("jira.example.invalid");
    expect(r.connectors.listed).toEqual(["jira"]);
  });

  it("grants nothing under a declared profile that cannot be read", () => {
    const r = run({ config: withConnectors, flow: JIRA_FLOW, watcherConnectors: ["jira"], toolProfile: null });
    expect(r.hosts).toEqual(run().hosts);
  });
});

describe("runEgressHosts with plugins (#1771)", () => {
  const withPlugins = (names: string[]) => parseFlow(`name: t\nplugins: ${JSON.stringify(names)}\nsteps:\n  - {id: a, type: claude, prompt: x}`);
  const known = (plugin: string): PluginHostLookup =>
    plugin === "p.mjs" ? { kind: "ok", hosts: ["p.example.invalid", "p2.example.invalid:8443"] } : plugin === "dup.mjs" ? { kind: "shared" } : { kind: "missing" };

  it("adds the hosts of a named plugin after the other hosts, with a line", () => {
    const base = run();
    const r = run({ flow: withPlugins(["p.mjs"]), pluginHosts: known });
    expect(r.hosts).toEqual([...base.hosts, "p.example.invalid", "p2.example.invalid:8443"]);
    expect(r.lines).toContain("network: plugin hosts: p.example.invalid, p2.example.invalid:8443");
    expect(r.lines.at(-1)).toContain(`${r.hosts.length} hosts`);
  });

  it("gives exactly the old list and lines for a flow without `plugins`, whatever is loaded", () => {
    expect(run({ pluginHosts: known })).toEqual(run());
  });

  it("adds a host once and leaves out a host the plugin did not declare", () => {
    const r = run({ flow: withPlugins(["p.mjs", "p.mjs"]), pluginHosts: known });
    expect(r.hosts.filter((h) => h === "p.example.invalid")).toHaveLength(1);
    expect(r.hosts).not.toContain("other.example.invalid");
  });

  it("says so for a name that is not loaded or is shared, and adds no hosts", () => {
    const r = run({ flow: withPlugins(["gone.mjs", "dup.mjs"]), pluginHosts: known });
    expect(r.hosts).toEqual(run().hosts);
    expect(r.lines).toContain("network: plugin gone.mjs is not loaded, so its hosts are not added");
    expect(r.lines).toContain("network: plugin dup.mjs is shared by two loaded plugins, so its hosts are not added");
    expect(r.lines).toContain("network: plugin hosts: none");
  });

  it("leaves out the plugin hosts that do not fit, keeps the other hosts, and says so", () => {
    const many = Array.from({ length: MAX_EGRESS_HOSTS }, (_, i) => `h${i}.example.invalid`);
    const r = run({ flow: withPlugins(["big.mjs"]), pluginHosts: () => ({ kind: "ok", hosts: many }) });
    expect(r.hosts).toHaveLength(MAX_EGRESS_HOSTS);
    expect(r.hosts.slice(0, run().hosts.length)).toEqual(run().hosts);
    expect(r.lines).toContain("network: plugin big.mjs: the run's list of hosts is full; some of its hosts were left out");
  });

  it("reads the flow key: refuses a control character and more than 20 names, accepts a name with a space", () => {
    const parse = (names: unknown) => () => parseFlow(`name: t\nplugins: ${JSON.stringify(names)}\nsteps:\n  - {id: a, type: shell, run: "true"}`);
    expect(parse(["a\u0001b"])).toThrow();
    expect(parse(Array.from({ length: 21 }, (_, i) => `p${i}.mjs`))).toThrow();
    expect(parse([""])).toThrow();
    expect(parse(["my plugin.mjs", "@acme/x"])).not.toThrow();
  });
});
