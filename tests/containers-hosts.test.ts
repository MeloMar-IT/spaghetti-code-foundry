// The hosts of a run container's proxy (#1468): what the server sends with the start. Unit tests: the flow, the config, the environment
// and the workspace list are injected; nothing reads the real home folder or the network.
import { describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { type HostsDeps, runEgressHosts } from "../src/containers/hosts.js";
import { MAX_EGRESS_HOSTS, isEgressHost } from "../src/containers/requests.js";
import { GITHUB_HOSTS, PACKAGE_HOSTS } from "../src/engine/egress.js";
import { parseFlow } from "../src/flow/load.js";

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
