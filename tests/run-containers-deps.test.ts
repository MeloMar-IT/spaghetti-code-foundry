// The dependency volumes of a run, end to end (#1573): the real engine and container service over an in-memory docker whose `run`
// starts the step runner in this process. git is real, npm is a stand-in. A "volume" is emptied when its container goes.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolPath } from "./helpers/tool-path.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { DEPS_VOLUME_LABEL } from "../src/containers/deps-volume.js";
import { ContainerResponseSchema } from "../src/containers/requests.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { cancelStep, runStep, startStepRunner } from "../tools/containers/step-runner.mjs";
import { INSTALL, memoryDocker, nameOfRef, type MemoryDocker } from "./containers-helpers.js";

const IMAGE = "example.invalid/scf:1";

let tmp: string;
let runsDir: string;
let repo: string;
let bin: string;
let mem: MemoryDocker;
let client: ContainerClient;
const runners = new Map<string, { stop(): Promise<void>; opts: Record<string, unknown>; volumes: string[] }>();

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-run-deps-e2e-"));
  runsDir = join(tmp, "data", "runs");
  repo = join(tmp, "repo");
  bin = join(tmp, "image-bin");
  for (const d of [runsDir, repo, bin]) mkdirSync(d, { recursive: true });
  // the fake npm: `ci` writes what only an install writes; it fails while the file `broken` is there
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> "${tmp}/npm.log"\n[ -e "${tmp}/broken" ] && { echo "npm error: broken" >&2; exit 1; }\nmkdir -p node_modules && echo ok > node_modules/installed\n`);
  chmodSync(join(bin, "npm"), 0o755);
  mem = memoryDocker();
  mem.images.add(IMAGE);
  mem.imageLabels.set(IMAGE, { [DEPS_VOLUME_LABEL]: "1" });
  client = service();
});
afterEach(async () => {
  for (const r of runners.values()) await r.stop();
  runners.clear();
  rmSync(tmp, { recursive: true, force: true });
});

const mounts = (args: string[]): string[] => args.filter((_, i) => args[i - 1] === "--mount");
const source = (args: string[], target: string): string => /source=([^,]+)/.exec(mounts(args).find((m) => m.includes(`target=${target}`)) ?? "")?.[1] ?? "";
const empty = (folder: string): void => {
  if (existsSync(folder)) for (const f of readdirSync(folder)) rmSync(join(folder, f), { recursive: true, force: true });
};

function docker(): DockerExec {
  return async (args, timeoutMs, signal, input) => {
    const name = args[0] === "run" ? args[args.indexOf("--name") + 1]! : args[0] === "rm" ? nameOfRef(mem, args.at(-1)!) : args[0] === "exec" ? nameOfRef(mem, args[args.indexOf("--user") + 2]!) : "";
    const res = await mem.exec(args, timeoutMs, signal, input);
    const box = runners.get(name);
    const mode = args[0] === "exec" ? args.find((a) => a === "step" || a === "cancel") : undefined;
    if (mode && res.code === 0) {
      if (!box) return { code: 1, stdout: "", stderr: "No such container", timedOut: false };
      if (mode === "cancel") {
        await cancelStep(String(box.opts.resultsDir), args.at(-1)!, 500);
        return res;
      }
      return { code: (await runStep({ ...box.opts, id: args.at(-1)! })) as number, stdout: "", stderr: "", timedOut: false };
    }
    if (args[0] === "run" && res.code === 0) {
      const maps: [string, string][] = ["/work", "/scf/tools", "/scf/hooks"].map((t) => [t, source(args, t)]);
      const hostPath = (p: string): string => {
        const hit = maps.find(([t]) => p === t || p.startsWith(`${t}/`));
        return hit ? hit[1] + p.slice(hit[0].length) : p;
      };
      const volumes = mounts(args).filter((m) => m.startsWith("type=volume,target=/work/")).map((m) => hostPath(m.split("target=")[1]!));
      volumes.forEach(empty); // a new volume
      const requestsDir = source(args, "/scf/requests");
      const resultsDir = source(args, "/scf/results");
      const r = startStepRunner({ requestsDir, resultsDir, heartbeatMs: 50 });
      const hostEnv = (env: Record<string, string>) => ({ ...env, PATH: toolPath(env.PATH ?? "", bin) });
      runners.set(name, { stop: () => r.stop(), volumes, opts: { requestsDir, resultsDir, pollMs: 10, killGraceMs: 200, hostPath, hostEnv, secretsDir: "" } });
    }
    if (args[0] === "rm" && box) {
      await box.stop();
      box.volumes.forEach(empty); // the volume goes with its container
      runners.delete(name);
    }
    return res;
  };
}

function service(): ContainerClient {
  const o: ServiceOptions = {
    socketPath: join(tmp, "data", "containers", "service.sock"),
    dataDir: join(tmp, "data"),
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: IMAGE, memory_mb: 2048, cpus: 2, test_cpus: 4, max_minutes: 120, runs: "on", allowed_images: [] }),
    docker: docker(),
    log: () => {},
    uid: 501,
    gid: 20,
  };
  const st = newServiceState();
  return { request: async (req) => ContainerResponseSchema.parse(JSON.parse(JSON.stringify(await handleRequest(JSON.stringify(req), o, st)))) };
}

const config = () => ConfigSchema.parse({ containers: { runs: "on", image: IMAGE }, protected_branches: ["main"] });
const start = { readyMs: 5000, pollMs: 10, commands: "keep" as const };
const go = (yaml: string) => runFlow(parseFlow(yaml), { task: "t", repo, runsDir, runId: "rc1", config: config(), containerClient: client, containerStart: start });
const resume = () => resumeRun({ runId: "rc1", runsDir, config: config(), containerClient: client, containerStart: start, decision: { approved: true } });
const npmCalls = (): string[] => (existsSync(join(tmp, "npm.log")) ? readFileSync(join(tmp, "npm.log"), "utf8").trim().split("\n") : []);
const liveLog = (): string => readFileSync(join(runsDir, "rc1", "live.log"), "utf8");
const containers = (): string[][] => mem.calls.filter((c) => c[0] === "run" && c.includes("scf.role=run"));

const CHECKOUT = `git init -q . && echo {} > package.json && echo {} > package-lock.json && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm init`;
const FLOW = `
name: deps
workspace: empty
vars:
  test_cmd: "test -f node_modules/installed && echo tested"
  build_cmd: "test -f node_modules/installed && echo built"
steps:
  - {id: clone, type: shell, run: '${CHECKOUT}'}
  - {id: install, type: shell, run: 'npm ci && git add -A && git status --porcelain'}
  - {id: gate, type: approval, message: "Go?"}
  - {id: test, type: shell, run: 'sh -c "$FACTORY_VAR_TEST_CMD"'}
  - {id: build, type: shell, run: 'sh -c "$FACTORY_VAR_BUILD_CMD"'}
`;

describe("the dependencies of a run in a container", () => {
  it("replaces the container after the clone, and installs again before the pinned commands after a wait", async () => {
    const first = await go(FLOW);
    expect(first.status).toBe("waiting");
    expect(containers()).toHaveLength(2);
    expect(mounts(containers()[0]!).join()).not.toContain("/work/node_modules");
    expect(mounts(containers()[1]!)).toContain("type=volume,target=/work/node_modules");
    expect(liveLog()).toContain("replaced, so that node_modules is on a volume");
    expect(first.history[1]?.output).not.toContain("node_modules");
    expect(first.containerDeps).toEqual({ supported: true, mounted: ["node_modules"], filled: ["node_modules"] });
    // nothing of the install stays on the shared folder
    expect(readdirSync(join(runsDir, "rc1", "workspace", "node_modules"))).toEqual([]);

    // after the wait, the new container installs again before the pinned commands run
    const done = await resume();
    expect(done.reason).toBeUndefined();
    expect(done.status).toBe("succeeded");
    expect(done.history.slice(-2).map((h) => h.output.trim())).toEqual(["tested", "built"]);
    expect(npmCalls()).toEqual(["npm ci", "npm ci"]);
    expect(containers()).toHaveLength(3);
  });

  it("replaces the container inside a sub-flow too", async () => {
    mkdirSync(join(repo, ".claude-factory", "flows"), { recursive: true });
    writeFileSync(join(repo, ".claude-factory", "flows", "inner.yaml"), `name: inner\nworkspace: empty\nsteps:\n  - {id: clone, type: shell, run: '${CHECKOUT}'}\n  - {id: install, type: shell, run: 'npm ci'}\n`);
    const s = await go(`name: outer\nworkspace: empty\nsteps:\n  - {id: sub, type: flow, flow: inner}\n`);
    expect(s.reason).toBeUndefined();
    expect(s.status).toBe("succeeded");
    expect(containers()).toHaveLength(2);
    expect(s.containerDeps?.filled).toEqual(["node_modules"]);
  });
});
