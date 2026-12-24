// The chain of #1771 with the real parts: a real plugin module goes through the loader, and runEgressHosts reads the default
// registry. No server, no Docker; the secret lookup is injected.
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runEgressHosts } from "../src/containers/hosts.js";
import { parseFlow } from "../src/flow/load.js";
import { loadPlugins, pluginsView, type PluginRegistry } from "../src/plugins/load.js";
import { inheritedEnv } from "../src/steps/process.js";

vi.mock("../src/workspaces/index.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/workspaces/index.js")>()), currentWorkspaces: () => [] }));

const TOKEN = "placeholder-credential-0002";
const OPTIONS = { site: "https://site.example.invalid:8443", token_name: "my-token", extra: "not-declared" };
const config = ConfigSchema.parse({ protected_branches: [] });
const flow = (plugins?: string[]) => parseFlow(`name: t\n${plugins ? `plugins: ${JSON.stringify(plugins)}\n` : ""}steps:\n  - {id: a, type: claude, prompt: x}`);
const hostsFor = (f: ReturnType<typeof flow>) => runEgressHosts({ config, flow: f, repo: "/repo", env: {} });

let reg: PluginRegistry | undefined;
afterEach(() => {
  reg?.dispose?.();
  reg = undefined;
});
const start = async (logs: string[] = []) => {
  reg = await loadPlugins([{ module: resolve("tests/fixtures/plugins/needs-hosts.mjs"), options: OPTIONS }], {
    blockedDirs: [],
    secret: (n) => (n === "my-token" ? TOKEN : undefined),
    log: (m) => void logs.push(m),
  });
  return reg;
};

describe("plugin hosts in the run container's list", () => {
  it("adds the declared hosts only when the flow names the plugin, and drops them with dispose()", async () => {
    const logs: string[] = [];
    const r = await start(logs);
    expect(r.plugins[0]!.needs).toEqual({ settings: ["site", "token_name"], secrets: ["my-token"], hosts: ["declared.example.invalid", "site.example.invalid:8443"] });
    const base = hostsFor(flow()).hosts;
    const named = hostsFor(flow(["needs-hosts.mjs"]));
    expect(named.hosts.slice(0, base.length)).toEqual(base); // after every other host
    expect(named.hosts.slice(base.length)).toEqual(["declared.example.invalid", "site.example.invalid:8443"]);
    expect(named.lines).toContain("network: plugin hosts: declared.example.invalid, site.example.invalid:8443");
    expect(hostsFor(flow(["other.mjs"])).hosts).toEqual(base);
    expect(hostsFor(flow(["other.mjs"])).lines).toContain("network: plugin other.mjs is not loaded, so its hosts are not added");

    // the option that was not declared is a problem; the token appears nowhere
    expect(r.problems).toEqual([{ plugin: "needs-hosts.mjs", reason: expect.stringContaining('option "extra" is not declared') }]);
    const everything = JSON.stringify([pluginsView(r, undefined), named.hosts, named.lines, logs, inheritedEnv({ PATH: "/bin", ...process.env })]);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("not-declared");

    r.dispose!();
    reg = undefined;
    expect(hostsFor(flow(["needs-hosts.mjs"])).hosts).toEqual(base);
    expect(hostsFor(flow(["needs-hosts.mjs"])).lines).toContain("network: plugin needs-hosts.mjs is not loaded, so its hosts are not added");
  });

  it("gives the same list as before for a flow without `plugins`", async () => {
    const before = hostsFor(flow());
    await start();
    expect(hostsFor(flow())).toEqual(before);
  });
});
