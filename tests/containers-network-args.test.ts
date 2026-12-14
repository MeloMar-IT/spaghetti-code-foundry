// The network arguments of the container service (#1468): names, creation, inspection check, the proxy's list, the final check, and the host rules.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  EGRESS_IN_CONTAINER, checkDockerArgs, checkNetworkInspect, checkRunMounts, egressArgs, egressName, egressNetworkCreateArgs, egressNetworkName, networkCreateArgs, networkInspectArgs,
  networkListArgs, runNetworkName, startArgs, type CheckedMount,
} from "../src/containers/args.js";
import { ContainerRequestSchema, MAX_EGRESS_HOSTS, isEgressHost } from "../src/containers/requests.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "containers-net-args-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const INSTALL = "0123456789abcdef0123456789abcdef";
const I12 = INSTALL.slice(0, 12);
const NET = `scf-${I12}-r1`;

function mounts(): CheckedMount[] {
  const data = join(root, "data");
  const runDir = join(data, "runs", "r1");
  for (const sub of ["workspace", "container/requests", "container/results"]) mkdirSync(join(runDir, sub), { recursive: true });
  writeFileSync(join(runDir, "run.json"), "{}");
  mkdirSync(join(root, "tools"), { recursive: true });
  mkdirSync(join(data, "hooks"), { recursive: true });
  return checkRunMounts({ runDir, dataDir: data, runsDir: join(data, "runs"), runId: "r1", toolsDir: join(root, "tools"), hooksDir: join(data, "hooks") });
}
const tools = (): CheckedMount => mounts().find((m) => m.name === "tools")!;
const proxy = (over: Record<string, unknown> = {}): string[] => egressArgs({ installId: INSTALL, runId: "r1", image: "node:22-slim", uid: 501, gid: 20, tools: tools(), hosts: ["github.com", "api.anthropic.com:443"], ...over });

describe("names", () => {
  it("names the run network like the container, the proxy with a dot, and the shared network of the install", () => {
    expect(runNetworkName(INSTALL, "r1")).toBe(NET);
    expect(egressName(INSTALL, "r1")).toBe(`${NET}.egress`);
    expect(egressNetworkName(INSTALL)).toBe(`scf-${I12}.egress`);
    expect(() => egressNetworkName("bad install!")).toThrow(/install/);
    expect(() => runNetworkName(INSTALL, "a/b")).toThrow(/run id/);
  });
});

describe("the network calls", () => {
  it("makes the run network internal, on the bridge driver, without a host gateway address, and labelled", () => {
    expect(networkCreateArgs(INSTALL, "r1")).toEqual([
      "network", "create", "--internal", "--driver", "bridge", "--opt", "com.docker.network.bridge.inhibit_ipv4=true",
      "--label", `scf.install=${INSTALL}`, "--label", "scf.run=r1", "--label", "scf.role=run", NET,
    ]);
  });

  it("makes the egress network not internal, with no traffic between the proxies", () => {
    const a = egressNetworkCreateArgs(INSTALL);
    expect(a).toEqual(["network", "create", "--driver", "bridge", "--opt", "com.docker.network.bridge.enable_icc=false", "--label", `scf.install=${INSTALL}`, "--label", "scf.role=egress", `scf-${I12}.egress`]);
    expect(a).not.toContain("--internal");
  });

  it("lists the run networks of this install by label, and inspects with a fixed format", () => {
    expect(networkListArgs(INSTALL)).toEqual(["network", "ls", "--filter", `label=scf.install=${INSTALL}`, "--filter", "label=scf.role=run", "--format", "{{.Name}}"]);
    expect(networkInspectArgs(NET).slice(0, 3)).toEqual(["network", "inspect", "--format"]);
    expect(networkInspectArgs(NET).at(-1)).toBe(NET);
  });
});

describe("checkNetworkInspect", () => {
  const run = { installId: INSTALL, runId: "r1", internal: true };
  const egress = { installId: INSTALL, internal: false };
  it("accepts the run network and the egress network as the helper makes them", () => {
    expect(checkNetworkInspect(`true bridge ${INSTALL} r1 true \n`, run)).toBe(true);
    expect(checkNetworkInspect(`false bridge ${INSTALL}   false\n`, egress)).toBe(true);
  });

  it("refuses a network that is not internal, of another install or run, without inhibit_ipv4, or on another driver", () => {
    for (const out of [`false bridge ${INSTALL} r1 true `, `true bridge ${"f".repeat(32)} r1 true `, `true bridge ${INSTALL} r2 true `, `true bridge ${INSTALL} r1  `, `true overlay ${INSTALL} r1 true `, "", "true bridge"]) {
      expect(checkNetworkInspect(out, run)).toBe(false);
    }
  });

  it("refuses an egress network that is internal, has another label or lets the proxies talk", () => {
    for (const out of [`true bridge ${INSTALL}   false`, `false bridge ${INSTALL}   true`, `false bridge ${INSTALL}    `, `false bridge ${INSTALL} r1  false`, `false bridge ${"f".repeat(32)}   false`]) {
      expect(checkNetworkInspect(out, egress)).toBe(false);
    }
  });
});

describe("egressArgs", () => {
  it("builds the proxy's list from fixed rules, with the tools mount read-only", () => {
    const a = proxy();
    const real = realpathSync(join(root, "tools"));
    expect(a).toEqual([
      "create", "--init", "--name", `${NET}.egress`,
      "--label", `scf.install=${INSTALL}`, "--label", "scf.run=r1", "--label", "scf.role=egress",
      "--user", "501:20", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m,mode=1777",
      "--memory", "256m", "--memory-swap", "256m", "--cpus", "0.5", "--pids-limit", "64",
      "--network", NET, "--network-alias", "scf-egress",
      "--mount", `type=bind,source=${real},target=/scf/tools,readonly`,
      "--entrypoint", "node", "node:22-slim", EGRESS_IN_CONTAINER, "serve", "3128", "github.com", "api.anthropic.com:443",
    ]);
  });

  it("refuses root, a mount that was not checked, a mount of another name, a bad image and a bad run id", () => {
    expect(() => proxy({ uid: 0 })).toThrow(/root/);
    expect(() => proxy({ tools: { name: "tools", host: root } })).toThrow(/not checked/);
    expect(() => proxy({ tools: mounts().find((m) => m.name === "hooks") })).toThrow(/not checked/);
    expect(() => proxy({ image: "--rm" })).toThrow(/image/);
    expect(() => proxy({ runId: "a/b" })).toThrow(/run id/);
  });

  it("refuses a host that is not valid, and more than the most", () => {
    for (const h of ["Evil.com", "a b", "x;y", "--network=host", "h:0", "h:70000", "-a.com", "a..com", "", "x".repeat(261)]) expect(() => proxy({ hosts: [h] })).toThrow(/host/);
    expect(() => proxy({ hosts: Array.from({ length: MAX_EGRESS_HOSTS + 1 }, (_, i) => `h${i}.com`) })).toThrow(/too many/);
    expect(() => proxy({ hosts: Array.from({ length: MAX_EGRESS_HOSTS }, (_, i) => `h${i}.com`) })).not.toThrow();
  });

  it("collapses a duplicate host, and puts a run id like --privileged into names and labels only", () => {
    expect(proxy({ hosts: ["a.com", "a.com"] }).filter((x) => x === "a.com")).toHaveLength(1);
    const a = proxy({ runId: "--privileged" });
    expect(a).not.toContain("--privileged");
    expect(a).toContain("scf-0123456789ab---privileged.egress");
  });
});

describe("checkDockerArgs", () => {
  const base = ["run", "--user", "1:1"];
  const ok = (extra: string[], allowed: { network: string; alias?: string } = { network: NET }) => checkDockerArgs([...base, "--network", allowed.network, ...extra], allowed);

  it("lets the one --network of the run through, and nothing without it", () => {
    expect(() => ok([])).not.toThrow();
    expect(() => checkDockerArgs(base, { network: NET })).toThrow(/forbidden/);
    expect(() => ok(["--network", NET])).toThrow(/forbidden/); // twice
    expect(() => checkDockerArgs([...base, "--network", "other"], { network: NET })).toThrow(/forbidden/);
  });

  const bad: string[][] = [
    ["--network=x"], ["--network=host"], ["--net", "x"], ["--net=x"], ["--network-alias", "x"], ["--add-host", "a:1.2.3.4"], ["--link", "a"], ["--link=a"], ["-p", "80:80"], ["-p8080:80"],
    ["--publish", "80"], ["--publish=1"], ["-P"], ["--publish-all"], ["--dns", "8.8.8.8"], ["--ip", "1.2.3.4"], ["--ip=1.2.3.4"], ["--ip6=::1"], ["--mac-address=aa"], ["--mac-address", "aa"],
    ["--expose", "80"], ["--privileged"], ["--pid=host"], ["--ipc=host"], ["--cap-add", "ALL"], ["--device=/dev/x"], ["-v", "/:/x"], ["--volume=/:/x"],
  ];
  it.each(bad)("refuses %s", (...extra) => {
    expect(() => ok(extra)).toThrow(/forbidden/);
  });

  it("lets the proxy's alias through only when it is the allowed one", () => {
    expect(() => ok(["--network-alias", "scf-egress"], { network: NET, alias: "scf-egress" })).not.toThrow();
    expect(() => ok(["--network-alias", "scf-egress"])).toThrow(/forbidden/);
    expect(() => ok(["--network-alias", "other"], { network: NET, alias: "scf-egress" })).toThrow(/forbidden/);
  });

  it("refuses a run container list that carries another network, and a network that is not the run's", () => {
    const m = mounts();
    const args = (network: string) => startArgs({ installId: INSTALL, runId: "r1", network, image: "node:22-slim", uid: 501, gid: 20, limits: { memoryMb: 512, cpus: 1, maxMinutes: 5 }, deadline: 1_800_000_000_000, mounts: m });
    expect(() => args("scf-ffffffffffff-r1")).toThrow(/network/);
    expect(() => args("host")).toThrow(/network/);
  });
});

describe("isEgressHost and the hosts of a start request", () => {
  const good = ["github.com", "api.github.com:443", "*.example.org", "*.example.org:8443", "a-b.c1.io", "localhost", "x".repeat(63), "h:65535", "h:1"];
  const wrong = ["", "a b", "a;b", "A.com", "-a.com", "a-.com", "a.com:0", "a.com:65536", "a.com:", "a.com:x", ":443", "*.", "*", "a..com", "a/b", "a.com:1:2", `${"a".repeat(64)}.com`, `${"a.".repeat(130)}com`];
  it.each(good)("accepts %s", (h) => expect(isEgressHost(h)).toBe(true));
  it.each(wrong)("refuses %j", (h) => expect(isEgressHost(h)).toBe(false));

  const parse = (hosts: unknown) => ContainerRequestSchema.safeParse({ op: "start", runId: "r1", hosts }).success;
  it("takes a list of valid hosts, an empty list and none", () => {
    expect(parse(["github.com", "*.d.org:443"])).toBe(true);
    expect(parse([])).toBe(true);
    expect(ContainerRequestSchema.safeParse({ op: "start", runId: "r1" }).success).toBe(true);
  });

  it("refuses a bad entry, more than 64 entries, an entry over 260 characters and a list that is not a list", () => {
    for (const h of [["a b"], ["x;y"], ["Upper.com"], ["-a.com"], ["h:0"], ["h:65536"], ["x".repeat(261)], "github.com", [1]]) expect(parse(h)).toBe(false);
    expect(parse(Array.from({ length: 65 }, (_, i) => `h${i}.com`))).toBe(false);
    expect(parse(Array.from({ length: 64 }, (_, i) => `h${i}.com`))).toBe(true);
  });
});
