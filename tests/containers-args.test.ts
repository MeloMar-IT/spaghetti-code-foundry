// The arguments of the container service (#1450): the builder, the check of the workspace mount, the settings and the catalogue.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DOCKER_BLOCK, DOCKER_DATA_IN_CONTAINER, DOCKER_PIDS_LIMIT, FORBIDDEN, MOUNTS, PIDS_LIMIT, RUNNER_IN_CONTAINER, checkCacheMounts, checkRunMounts, checkWorkspaceMount, credentialsArgs, startArgs, stopArgs, type CheckedMount } from "../src/containers/args.js";
import { runNames } from "../src/containers/names.js";
import { ConfigSchema } from "../src/config.js";
import { matchItem } from "../src/data/catalogue.js";
import { SETTING_TEXTS, describeSettings, isCovered } from "../src/settings/describe.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "containers-args-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const INSTALL = "0123456789abcdef0123456789abcdef";
const NAMES = runNames(INSTALL, "r1", { repo: "MeloMar-IT/claude-factory", issue: "1510", flow: "story" });
const NET = NAMES.container;
let n = 0;
/** A data folder with `runs/<id>/run.json` and, unless told otherwise, a workspace. */
function makeData(runId = "r1", workspace = true) {
  const data = join(root, `data${n++}`);
  const runsDir = join(data, "runs");
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.json"), "{}");
  if (workspace) mkdirSync(join(runDir, "workspace"));
  for (const sub of ["requests", "results"]) mkdirSync(join(runDir, "container", sub), { recursive: true });
  mkdirSync(join(runDir, "files"));
  const tools = join(root, `tools${n}`);
  mkdirSync(tools);
  const hooks = join(data, "hooks");
  mkdirSync(hooks);
  for (const sub of ["shared", join("runs", runId)]) mkdirSync(join(data, "containers", "package-cache", sub), { recursive: true });
  return { data, runsDir, runDir, runId, tools, hooks };
}
const checkRun = (d: ReturnType<typeof makeData>, over: Partial<Parameters<typeof checkRunMounts>[0]> = {}) =>
  checkRunMounts({ runDir: d.runDir, dataDir: d.data, runsDir: d.runsDir, runId: d.runId, toolsDir: d.tools, hooksDir: d.hooks, ...over });
/** The mounts of the run and the two of the package cache. */
const mountsOf = (d: ReturnType<typeof makeData>) => [...checkRun(d), ...checkCacheMounts({ dataDir: d.data, runId: d.runId })];
const check = (d:ReturnType<typeof makeData>, runDir = d.runDir, runId = d.runId) => checkWorkspaceMount({ runDir, dataDir: d.data, runsDir: d.runsDir, runId });
const limits = { memoryMb: 2048, cpus: 2, maxMinutes: 120 };
const build = (mounts: CheckedMount[], over: Record<string, unknown> = {}) =>
  startArgs({ installId: INSTALL, runId: "r1", names: NAMES, image: "node:22-slim", uid: 501, gid: 20, limits, deadline: 1_800_000_000_000, mounts, ...over });
const pairs = (a: string[], flag: string) => a.flatMap((x, i) => (x === flag ? [a[i + 1]] : []));

describe("startArgs", () => {
  const d = makeData();
  const ws = join(realpathSync(d.runDir), "workspace");
  const real = realpathSync(d.runDir);
  const app = realpathSync(join(import.meta.dirname, ".."));
  const args = build(mountsOf(d));

  it("builds the whole list from fixed rules", () => {
    expect(args).toEqual([
      "run", "-d", "--init", "--name", NET,
      "--label", `scf.install=${INSTALL}`, "--label", "scf.run=r1", "--label", "scf.role=run", "--label", "scf.deadline=1800000000000",
      "--user", "501:20", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=512m,mode=1777",
      "--tmpfs", "/home/scf:rw,exec,nosuid,nodev,size=256m,mode=0700,uid=501,gid=20",
      "--tmpfs", "/scf/secrets:rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=501,gid=20",
      "-e", "HOME=/home/scf",
      "--memory", "2048m", "--memory-swap", "2048m", "--cpus", "2", "--pids-limit", String(PIDS_LIMIT),
      "--network", NET,
      "--workdir", "/work",
      "--mount", `type=bind,source=${ws},target=/work`,
      "--mount", `type=bind,source=${real}/container/requests,target=/scf/requests,readonly`,
      "--mount", `type=bind,source=${real}/container/results,target=/scf/results`,
      "--mount", `type=bind,source=${realpathSync(d.tools)},target=/scf/tools,readonly`,
      "--mount", `type=bind,source=${realpathSync(d.hooks)},target=/scf/hooks,readonly`,
      "--mount", `type=bind,source=${real}/files,target=/scf/files`,
      "--mount", `type=bind,source=${app}/dist,target=/scf/dist,readonly`,
      "--mount", `type=bind,source=${app}/package.json,target=/scf/package.json,readonly`,
      "--mount", `type=bind,source=${app}/node_modules/yaml,target=/scf/node_modules/yaml,readonly`,
      "--mount", `type=bind,source=${app}/node_modules/zod,target=/scf/node_modules/zod,readonly`,
      "--mount", `type=bind,source=${realpathSync(d.data)}/containers/package-cache/shared,target=/scf/cache/shared,readonly`,
      "--mount", `type=bind,source=${realpathSync(d.data)}/containers/package-cache/runs/r1,target=/scf/cache/run`,
      "--entrypoint", "node",
      "node:22-slim", "/scf/tools/containers/step-runner.mjs", "serve", "7200",
    ]);
    expect(PIDS_LIMIT).toBe(512);
  });

  it("mounts the credentials folder as a tmpfs of the service's user, and sets no environment value but HOME (#1452)", () => {
    const secrets = pairs(args, "--tmpfs").find((t) => t?.startsWith("/scf/secrets:"));
    expect(secrets).toBe("/scf/secrets:rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=501,gid=20");
    expect(pairs(args, "-e")).toEqual(["HOME=/home/scf"]);
    expect(args.filter((a) => a === "--env-file" || a === "--env")).toEqual([]);
  });

  it("builds the call that writes the credentials from fixed parts, for a user that is not root", () => {
    const a = credentialsArgs(NET, 501, 20);
    expect(a).toEqual(["exec", "-i", "--user", "501:20", NET, "node", RUNNER_IN_CONTAINER, "credentials", "/scf/secrets"]);
    expect(a.filter((x) => x === "-e" || x === "--env")).toEqual([]);
    expect(() => credentialsArgs(NET, 0, 0)).toThrow(/root/);
    for (const ref of ["--privileged", "-x", "a b", "../x", ""]) expect(() => credentialsArgs(ref, 501, 20), ref).toThrow(/reference/);
    expect(credentialsArgs("a".repeat(64), 501, 20)[4]).toBe("a".repeat(64)); // a full id is a valid reference
  });

  it("labels the container as a run container, and takes its name and network from the names of the run", () => {
    expect(args).toContain("scf.role=run");
    expect(pairs(args, "--name")).toEqual([NET]);
    expect(NAMES.network).toBe(NAMES.container);
    expect(NAMES.proxy).toBe(`${NET}-proxy`);
    const other = { container: "scf-a-0a0a0a", network: "scf-b-0a0a0a", proxy: "scf-a-0a0a0a-proxy" };
    expect(() => build(mountsOf(d), { names: other })).toThrow(/belong together/);
    expect(() => build(mountsOf(d), { names: { container: "-x", network: "-x", proxy: "-x-proxy" } })).toThrow(/container name/);
    expect(() => build(mountsOf(d), { names: { container: "a".repeat(60), network: "a".repeat(60), proxy: `${"a".repeat(60)}-proxy` } })).toThrow(/container name/);
  });

  it("has exactly the twelve mounts (eight of them read-only), and no forbidden or reserving option", () => {
    expect(pairs(args, "--mount")).toHaveLength(12);
    expect(pairs(args, "--mount").filter((m) => m?.endsWith(",readonly")).map((m) => m?.split("target=")[1])).toEqual(["/scf/requests,readonly", "/scf/tools,readonly", "/scf/hooks,readonly", "/scf/dist,readonly", "/scf/package.json,readonly", "/scf/node_modules/yaml,readonly", "/scf/node_modules/zod,readonly", "/scf/cache/shared,readonly"]);
    expect(args.indexOf("--entrypoint")).toBeLessThan(args.indexOf("node:22-slim"));
    expect(RUNNER_IN_CONTAINER).toBe("/scf/tools/containers/step-runner.mjs");
    for (const f of FORBIDDEN) expect(args.some((a) => a.startsWith(f))).toBe(false);
    for (const f of ["--pid", "--ipc", "-v", "--volume", "--network-alias", "--add-host", "-p", "--publish", "--dns", "--ip"]) expect(args).not.toContain(f);
    expect(pairs(args, "--network")).toEqual([NET]);
    expect(Object.keys(MOUNTS)).toEqual(["workspace", "requests", "results", "tools", "hooks", "sharedCache", "runCache", "files", "app", "appPackage", "appYaml", "appZod"]);
  });

  it("puts a run id like --privileged into a name and a label, never alone", () => {
    const e = makeData("--privileged");
    const a = build(mountsOf(e), { runId: "--privileged", names: runNames(INSTALL, "--privileged") });
    expect(a).not.toContain("--privileged");
    expect(a).toContain("scf.run=--privileged");
  });

  it("refuses bad input", () => {
    const m = mountsOf(d);
    for (const runId of ["a/b", "a b", "..", "x".repeat(129), ""]) expect(() => build(m, { runId })).toThrow();
    expect(() => build(m, { uid: 0 })).toThrow(/root/);
    for (const image of ["--rm", "Image:Tag", "", "a b"]) expect(() => build(m, { image })).toThrow();
    expect(() => build(m, { limits: { ...limits, memoryMb: 0 } })).toThrow();
    expect(() => build([])).toThrow();
  });

  it("refuses a mount that checkWorkspaceMount did not make", () => {
    expect(() => build([{ name: "data", host: d.data } as unknown as CheckedMount])).toThrow(/not checked/);
    expect(() => build([{ name: "workspace", host: "/", __checked: true } as unknown as CheckedMount])).toThrow(/not checked/);
    expect(() => build(mountsOf(d).map((m) => ({ ...m })))).toThrow(/not checked/);
  });

  it("needs each named mount exactly once", () => {
    const all = mountsOf(d);
    expect(() => build(all.slice(1))).toThrow(/workspace.*once/);
    expect(() => build(all.filter((m) => m.name !== "sharedCache"))).toThrow(/sharedCache.*once/);
    expect(() => build([...all, all[1]!])).toThrow(/requests.*once/);
    expect(() => build(all.filter((m) => m.name !== "hooks"))).toThrow(/hooks.*once/);
  });

  it("refuses a mount path with a comma", () => {
    const e = makeData("r2");
    const odd = join(e.runDir, "..", "r2");
    expect(() => check({ ...e, data: e.data }, odd, "r2")).not.toThrow();
    const c = makeData("r3");
    const comma = join(c.data, "a,b");
    mkdirSync(join(comma, "runs", "r3", "workspace"), { recursive: true });
    writeFileSync(join(comma, "runs", "r3", "run.json"), "{}");
    expect(() => checkWorkspaceMount({ runDir: join(comma, "runs", "r3"), dataDir: comma, runsDir: join(comma, "runs"), runId: "r3" })).toThrow(/character/);
  });
});

describe("checkWorkspaceMount", () => {
  it("accepts a real workspace", () => {
    const d = makeData();
    const m = check(d);
    expect(m.name).toBe("workspace");
    expect(m.host).toBe(join(realpathSync(d.runDir), "workspace"));
  });

  it("refuses a missing workspace and makes nothing", () => {
    const d = makeData("r1", false);
    expect(() => check(d)).toThrow(/no workspace/);
    expect(() => realpathSync(join(d.runDir, "workspace"))).toThrow();
  });

  it("refuses a workspace that is a link", () => {
    for (const target of ["data", "/"]) {
      const d = makeData("r1", false);
      symlinkSync(target === "data" ? d.data : target, join(d.runDir, "workspace"));
      expect(() => check(d)).toThrow(/no workspace/);
    }
  });

  it("refuses an archived run", () => {
    const d = makeData("old");
    const archived = join(d.data, "runs-archive", "old");
    mkdirSync(join(archived, "workspace"), { recursive: true });
    expect(() => check(d, archived, "old")).toThrow(/archived/);
  });

  it("refuses a run folder that is a link: to another run, and out of the data folder", () => {
    const d = makeData("b");
    symlinkSync(d.runDir, join(d.runsDir, "a"));
    expect(() => check(d, join(d.runsDir, "a"), "a")).toThrow(/real folder/);
    const outside = join(root, `outside${n++}`);
    mkdirSync(join(outside, "workspace"), { recursive: true });
    symlinkSync(outside, join(d.runsDir, "c"));
    expect(() => check(d, join(d.runsDir, "c"), "c")).toThrow(/real folder/);
  });

  it("refuses a folder above the run folder that is a link elsewhere", () => {
    const d = makeData("r1", false);
    const elsewhere = join(root, `elsewhere${n++}`);
    mkdirSync(join(elsewhere, "r9", "workspace"), { recursive: true });
    writeFileSync(join(elsewhere, "r9", "run.json"), "{}");
    const runsLink = join(d.data, "workspaces", "w", "runs");
    mkdirSync(join(d.data, "workspaces", "w"), { recursive: true });
    symlinkSync(elsewhere, runsLink);
    expect(() => check(d, join(runsLink, "r9"), "r9")).toThrow(/link/);
  });

  it("refuses a run folder named differently from the run id, and an unknown id", () => {
    const d = makeData("r1");
    expect(() => check(d, d.runDir, "r2")).toThrow();
    expect(() => check(d, join(d.runsDir, "nope"), "nope")).toThrow();
  });

  it("gives a refusal text with no path", () => {
    const d = makeData("r1", false);
    try {
      check(d);
      expect.unreachable();
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(root);
    }
  });
});

describe("checkCacheMounts", () => {
  it("makes the shared (read-only) and the run's own mount from real folders", () => {
    const d = makeData("r20");
    const m = checkCacheMounts({ dataDir: d.data, runId: "r20" });
    expect(m.map((x) => x.name)).toEqual(["sharedCache", "runCache"]);
    expect(m[1]?.host).toBe(join(realpathSync(d.data), "containers", "package-cache", "runs", "r20"));
  });

  it("refuses a missing folder, a link, and a bad run id", () => {
    const a = makeData("r21");
    rmSync(join(a.data, "containers", "package-cache", "runs", "r21"), { recursive: true });
    expect(() => checkCacheMounts({ dataDir: a.data, runId: "r21" })).toThrow(/not a real folder/);
    const b = makeData("r22");
    const shared = join(b.data, "containers", "package-cache", "shared");
    rmSync(shared, { recursive: true });
    symlinkSync(b.runsDir, shared);
    expect(() => checkCacheMounts({ dataDir: b.data, runId: "r22" })).toThrow(/not a real folder/);
    const c = makeData("r23");
    expect(() => checkCacheMounts({ dataDir: c.data, runId: "../r23" })).toThrow(/run id/);
  });

  it("refuses a package-cache folder that is a link to another place", () => {
    const d = makeData("r24");
    const base = join(d.data, "containers", "package-cache");
    const other = join(d.data, "elsewhere");
    mkdirSync(join(other, "shared"), { recursive: true });
    mkdirSync(join(other, "runs", "r24"), { recursive: true });
    rmSync(base, { recursive: true });
    symlinkSync(other, base);
    expect(() => checkCacheMounts({ dataDir: d.data, runId: "r24" })).toThrow(/not a real folder/);
  });
});

describe("checkRunMounts", () => {
  it("makes the exchange folders and the tools and hooks mounts from real folders", () => {
    const d = makeData("r5");
    const m = checkRun(d);
    expect(m.map((x) => x.name)).toEqual(["workspace", "requests", "results", "tools", "hooks", "files", "app", "appPackage", "appYaml", "appZod"]);
    expect(m[1]?.host).toBe(join(realpathSync(d.runDir), "container", "requests"));
  });

  it("refuses a missing results folder, and requests or the container folder as a link", () => {
    const a = makeData("r6");
    rmSync(join(a.runDir, "container", "results"), { recursive: true });
    expect(() => checkRun(a)).toThrow(/results/);
    const b = makeData("r7");
    rmSync(join(b.runDir, "container", "requests"), { recursive: true });
    symlinkSync(b.data, join(b.runDir, "container", "requests"));
    expect(() => checkRun(b)).toThrow(/requests/);
    const c = makeData("r8");
    const moved = join(c.data, "elsewhere");
    mkdirSync(moved);
    rmSync(join(c.runDir, "container"), { recursive: true });
    symlinkSync(moved, join(c.runDir, "container"));
    expect(() => checkRun(c)).toThrow(/container folder/);
  });

  it("refuses tools or hooks that are the data folder, inside it (tools), or links", () => {
    const d = makeData("r9");
    mkdirSync(join(d.data, "tools"));
    expect(() => checkRun(d, { toolsDir: d.data })).toThrow(/tools folder/);
    expect(() => checkRun(d, { toolsDir: join(d.data, "tools") })).toThrow(/tools folder/);
    expect(() => checkRun(d, { hooksDir: d.data })).toThrow(/hooks folder/);
    expect(() => checkRun(d, { hooksDir: d.runsDir })).toThrow(/hooks folder/);
    const link = join(root, `link${n++}`);
    symlinkSync(d.hooks, link);
    expect(() => checkRun(d, { hooksDir: link })).toThrow(/hooks folder/);
    expect(() => checkRun(d, { hooksDir: join(d.data, "missing") })).toThrow(/hooks folder/);
  });
});

describe("the settings and the catalogue", () => {
  it("has low defaults", () => {
    expect(ConfigSchema.parse({}).containers).toEqual({ image: "node:22-slim", memory_mb: 2048, cpus: 2, test_cpus: 4, heavy_steps: 2, max_minutes: 120, runs: "off", allowed_images: [] });
  });

  it("takes on and off for containers.runs and nothing else", () => {
    const parse = (runs: unknown) => ConfigSchema.safeParse({ containers: { runs } }).success;
    expect(parse("on")).toBe(true);
    expect(parse("off")).toBe(true);
    for (const v of ["yes", true, "", "ON", 1]) expect(parse(v)).toBe(false);
  });

  it("refuses values outside the ranges and unknown keys", () => {
    const bad = (c: Record<string, unknown>) => ConfigSchema.safeParse({ containers: c }).success;
    for (const c of [{ memory_mb: 255 }, { memory_mb: 65_537 }, { memory_mb: 1.5 }, { cpus: 0.4 }, { cpus: 65 }, { heavy_steps: -1 }, { heavy_steps: 65 }, { heavy_steps: 1.5 }, { max_minutes: 4 }, { max_minutes: 1441 }, { image: "Bad Image" }, { privileged: true }, { mounts: ["/"] }]) {
      expect(bad(c)).toBe(false);
    }
    expect(bad({ memory_mb: 256, cpus: 0.5, max_minutes: 5, heavy_steps: 0 })).toBe(true);
  });

  it("describes the keys, drawn by a generated control", () => {
    const keys = ["containers.image", "containers.memory_mb", "containers.cpus", "containers.test_cpus", "containers.heavy_steps", "containers.max_minutes", "containers.runs", "containers.allowed_images"];
    for (const k of keys) {
      expect(isCovered(k)).toBe(true);
      expect(SETTING_TEXTS[k]?.control).toBeUndefined();
    }
    // #1464: the allow list is a list of texts, drawn as a list control with a label
    expect(describeSettings().find((l) => l.key === "containers.allowed_images")?.kind).toBe("list");
    const leaves = describeSettings().filter((l) => l.key.startsWith("containers."));
    expect(leaves.map((l) => l.key).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("classifies the folder of the service as machine-local", () => {
    for (const rel of ["containers", "containers/service.sock", "containers/service.lock"]) {
      const item = matchItem(rel, rel === "containers" ? "dir" : "file");
      expect(item?.kind).toBe("machine");
    }
  });
});

describe("startArgs with a Docker of the run's own (#1240)", () => {
  const d = makeData();
  const plain = build(mountsOf(d));
  const withDocker = build(mountsOf(d), { docker: true });

  it("gives the same list as before with docker false or absent", () => {
    expect(build(mountsOf(d), { docker: false })).toEqual(plain);
    expect(plain).toContain("no-new-privileges");
    expect(pairs(plain, "--pids-limit")).toEqual(["512"]);
  });

  it("puts the fixed block in place of no-new-privileges, and raises the process limit", () => {
    expect(withDocker).not.toContain("no-new-privileges");
    const at = withDocker.indexOf("--security-opt");
    expect(withDocker.slice(at, at + DOCKER_BLOCK.length)).toEqual([...DOCKER_BLOCK]);
    expect(pairs(withDocker, "--pids-limit")).toEqual([String(DOCKER_PIDS_LIMIT)]);
    expect(DOCKER_PIDS_LIMIT).toBe(4096);
    expect(withDocker.slice(0, at)).toEqual(plain.slice(0, at));
    expect(withDocker.at(-1)).toBe(plain.at(-1));
  });

  it("never passes the options that share the host, and no socket", () => {
    for (const a of withDocker) {
      expect(a, a).not.toMatch(/^--(privileged|net|pid|ipc|uts|userns|volumes-from|volume)(=|$)/);
      expect(a, a).not.toMatch(/^-v$/);
      expect(a, a).not.toContain("docker.sock");
    }
    expect(pairs(withDocker, "--network")).toEqual([NET]); // only the run's own network (#1468)
    expect(pairs(withDocker, "--cap-add")).toEqual(["SETUID", "SETGID"]);
    expect(pairs(withDocker, "--device")).toEqual(["/dev/net/tun"]);
    const volumes = pairs(withDocker, "--mount").filter((m) => m?.startsWith("type=volume"));
    expect(volumes).toEqual(["type=volume,target=/scf/docker"]);
    expect(DOCKER_DATA_IN_CONTAINER).toBe("/scf/docker");
  });

  it("holds a frozen block, and a stop that removes the volume", () => {
    expect(Object.isFrozen(DOCKER_BLOCK)).toBe(true);
    expect(stopArgs("x")).toEqual(["rm", "-f", "-v", "x"]);
  });
});

describe("startArgs with dependency folders (#1573)", () => {
  const d = makeData();
  const volumes = (a: string[]) => pairs(a, "--mount").filter((m) => m?.startsWith("type=volume"));
  const targets = (a: string[]) => pairs(a, "--mount").map((m) => /target=([^,]+)/.exec(m ?? "")?.[1]);

  it("adds one volume mount for each folder, and none without a list", () => {
    expect(volumes(build(mountsOf(d)))).toEqual([]);
    expect(build(mountsOf(d), { deps: [] })).toEqual(build(mountsOf(d)));
    expect(volumes(build(mountsOf(d), { deps: ["node_modules", "repo/node_modules"] }))).toEqual(["type=volume,target=/work/node_modules", "type=volume,target=/work/repo/node_modules"]);
  });

  it("refuses another folder, one given twice, and the GitHub container", () => {
    expect(() => build(mountsOf(d), { deps: ["x/node_modules"] })).toThrow(/dependency folder/);
    expect(() => build(mountsOf(d), { deps: ["node_modules", "node_modules"] })).toThrow(/dependency folder/);
    expect(() => build(checkRun(d), { deps: ["node_modules"], github: true })).toThrow(/no dependency volume/);
  });

  it("keeps the fixed Docker block and gives every mount a target of its own", () => {
    const a = build(mountsOf(d), { docker: true, deps: ["node_modules", "repo/node_modules"] });
    const at = a.indexOf("--security-opt");
    expect(a.slice(at, at + DOCKER_BLOCK.length)).toEqual([...DOCKER_BLOCK]);
    expect(new Set(targets(a)).size).toBe(targets(a).length);
    expect(volumes(a)).toHaveLength(3);
    expect(stopArgs("x")).toContain("-v");
  });
});
