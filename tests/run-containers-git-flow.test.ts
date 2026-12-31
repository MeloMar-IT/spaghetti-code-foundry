// test-budget: the file took 21 s to 41 s alone on this machine (20 s budget): the #1473 case runs seven real steps, a parallel pair and a
// sub-flow through the real step runner, about 15 s; the harness (service and runner in this process) is shared, so splitting it would copy it.
// Run containers 10a (#1469): a whole run in a run container starts no git on the server in its own folder. The container service is the
// real one (handleRequest) over an in-memory docker whose `run` starts the step runner in this process; a fake `git` first on the
// server's PATH records every call the server makes, and then runs the real git.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { toolPath } from "./helpers/tool-path.js";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { FINAL_CAPTURE } from "../src/containers/workspace-record.js";
import { readWorkspaceRecord, recordedCommitPatch, recordedRunDiff } from "../src/containers/workspace-record-read.js";
import { runDiff } from "../src/engine/diff.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { cancelStep, runStep, startStepRunner } from "../tools/containers/step-runner.mjs";
import { REAL_GIT_DIR } from "./containers-git-box.js";
import { INSTALL, memoryDocker, nameOfRef, type MemoryDocker } from "./containers-helpers.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const TEST_IMAGE = "example.invalid/scf:1";

let tmp: string;
let data: string;
let runsDir: string;
let repo: string;
let mem: MemoryDocker;
let runners: Map<string, { stop(): Promise<void> }>;
let boxes: Map<string, { opts: Record<string, unknown>; results: string; controllers: Set<AbortController>; running: Set<Promise<number>> }>;
let stepExecs: string[][];
let hostGitLog: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-run-git-flow-")));
  data = join(tmp, "data");
  runsDir = join(data, "runs");
  repo = join(tmp, "repo");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(repo);
  runners = new Map();
  boxes = new Map();
  stepExecs = [];
  mem = memoryDocker();
  // the fake git of the server: it writes `<folder>\t<arguments>` and goes on to the real git
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  hostGitLog = join(tmp, "host-git.log");
  writeFileSync(hostGitLog, "");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> '${hostGitLog}'\nexec '${join(REAL_GIT_DIR, "git")}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before ?? ""}`;
  onTestFinished(() => {
    process.env.PATH = before;
  });
});
afterEach(async () => {
  for (const r of runners.values()) await r.stop();
  resetSandboxCache();
  rmSync(tmp, { recursive: true, force: true });
});

const mountSource = (args: string[], target: string): string => {
  const spec = args.filter((_, i) => args[i - 1] === "--mount").find((m) => m.includes(`target=${target}`)) ?? "";
  return /source=([^,]+)/.exec(spec)?.[1] ?? "";
};

/** The in-memory docker, but a `run` also starts the step runner on the folders it mounts. */
function runnerDocker(): DockerExec {
  return async (args, timeoutMs, signal, input) => {
    // the service acts on ids (#1512): the name of the box is looked up before the command (`rm` takes it away)
    const name = args[0] === "run" ? args[args.indexOf("--name") + 1]! : args[0] === "rm" ? nameOfRef(mem, args[args.length - 1]!) : args[0] === "exec" ? nameOfRef(mem, args[args.indexOf("--user") + 2]!) : "";
    const res = await mem.exec(args, timeoutMs, signal, input);
    const mode = args[0] === "exec" ? args.find((a) => a === "step" || a === "cancel") : undefined;
    if (mode && res.code === 0) {
      const box = boxes.get(name);
      const id = args[args.length - 1]!;
      if (!box) return { code: 1, stdout: "", stderr: "No such container", timedOut: false };
      if (mode === "cancel") {
        await cancelStep(box.results, id, 500);
        return res;
      }
      const controller = new AbortController();
      box.controllers.add(controller);
      stepExecs.push(args);
      const done = runStep({ ...box.opts, id, signal: controller.signal }) as Promise<number>;
      box.running.add(done);
      const code = await done;
      box.controllers.delete(controller);
      return { code, stdout: "", stderr: "", timedOut: false };
    }
    if (args[0] === "run" && res.code === 0) {
      mkdirSync(join(tmp, `secrets-${name}`), { recursive: true });
      const maps: [string, string][] = ["/work", "/scf/tools", "/scf/hooks"].map((t) => [t, mountSource(args, t)]);
      const results = mountSource(args, "/scf/results");
      const hostPath = (p: string) => {
        const hit = maps.find(([t]) => p === t || p.startsWith(`${t}/`));
        return hit ? hit[1] + p.slice(hit[0].length) : p;
      };
      const requestsDir = mountSource(args, "/scf/requests");
      const r = startStepRunner({ requestsDir, resultsDir: results, heartbeatMs: 50 });
      // the programs of a step find the real git, not the server's fake
      const opts = { requestsDir, resultsDir: results, pollMs: 10, killGraceMs: 200, hostPath, secretsDir: join(tmp, `secrets-${name}`), hostEnv: (env: Record<string, string>) => ({ ...env, PATH: toolPath(`${REAL_GIT_DIR}:${env.PATH ?? ""}`) }) };
      const box = { opts, results, controllers: new Set<AbortController>(), running: new Set<Promise<number>>() };
      boxes.set(name, box);
      runners.set(name, {
        stop: async () => {
          for (const c of box.controllers) c.abort();
          await Promise.allSettled([...box.running]);
          await r.stop();
        },
      });
    }
    if (args[0] === "rm" && runners.has(name)) {
      await runners.get(name)!.stop();
      runners.delete(name);
    }
    return res;
  };
}

const conf = (runs: "on" | "off"): Config => ConfigSchema.parse({ containers: { runs, image: TEST_IMAGE }, protected_branches: ["main"] });

function startService(): ContainerClient {
  const o: ServiceOptions = {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: TEST_IMAGE, memory_mb: 2048, cpus: 2, max_minutes: 120, runs: "on", allowed_images: [] }),
    docker: runnerDocker(),
    log: () => undefined,
    uid: 501,
    gid: 20,
  };
  const st = newServiceState();
  return { request: async (req) => handleRequest(JSON.stringify(req), o, st) };
}

const FLOW = `
name: git-in-container
workspace: empty
steps:
  - {id: clone, type: shell, run: 'git init -q && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m one && git rev-parse HEAD'}
  - {id: change, type: shell, run: 'echo x > a.txt'}
`;
const start = { readyMs: 5000, pollMs: 10, commands: "keep" as const };
const go = (runs: "on" | "off") =>
  runFlow(parseFlow(FLOW), { task: "t", repo, runsDir, claudeBin, codexBin, runId: "rc1", config: conf(runs), ...(runs === "on" ? { containerClient: startService(), containerStart: start } : {}) });
const hostCalls = (): { folder: string; args: string }[] =>
  readFileSync(hostGitLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ folder: l.split("\t")[0]!, args: l.split("\t")[1] ?? "" }));
const insideRun = (c: { folder: string; args: string }, dir: string): boolean => {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(c.folder).startsWith(dir) || c.args.includes(dir);
};

describe("a run in a run container (#1469)", () => {
  it("starts no git of the server in the run's folder, and records the paths base from the container", async () => {
    resetSandboxCache(false);
    const scratchBefore = readdirSync("/tmp").filter((e) => e.startsWith("scf-git-"));
    const s = await go("on");
    expect(s.status).toBe("succeeded");
    const head = s.history[0]?.output.trim().split("\n").at(-1);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const run = JSON.parse(readFileSync(join(runsDir, "rc1", "run.json"), "utf8"));
    expect(run.pathsBaseSha).toBe(head);
    const runDir = realpathSync(join(runsDir, "rc1"));
    expect(hostCalls().filter((c) => insideRun(c, runDir)).map((c) => c.args)).toEqual([]);
    expect(stepExecs.length).toBeGreaterThan(2); // the two steps and the git of the paths fact
    expect(readdirSync("/tmp").filter((e) => e.startsWith("scf-git-"))).toEqual(scratchBefore);
    expect(existsSync(join(runsDir, "rc1", "container"))).toBe(false);
  });

  it("records the workspace after every step (also a nested one and the children of a parallel step) and once before the stop; the readers then need no git (#1473)", async () => {
    resetSandboxCache(false);
    mkdirSync(join(repo, ".claude-factory", "flows"), { recursive: true });
    writeFileSync(join(repo, ".claude-factory", "flows", "child.yaml"), "name: child\nworkspace: empty\nsteps:\n  - {id: inner, type: shell, run: 'echo inner > inner.txt'}\n");
    const commit = "git -c user.name=t -c user.email=t@example.invalid commit -q";
    const flow = `
name: records
workspace: empty
steps:
  - {id: clone, type: shell, run: 'git init -q && ${commit} --allow-empty -m one'}
  - {id: change, type: shell, run: 'echo x > a.txt'}
  - {id: both, type: parallel, steps: [pa, pb]}
  - {id: pa, type: shell, run: 'echo a > pa.txt', jump_only: true}
  - {id: pb, type: shell, run: 'echo b > pb.txt', jump_only: true}
  - {id: sub, type: flow, flow: child}
  - {id: done, type: shell, run: 'git add a.txt && ${commit} -m two && echo y > b.txt && git rev-parse HEAD'}
`;
    const s = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, codexBin, runId: "rc1", config: conf("on"), containerClient: startService(), containerStart: start });
    expect(s.status).toBe("succeeded");
    const runDir = realpathSync(join(runsDir, "rc1"));
    const head = s.history.find((h) => h.id === "done")?.output.trim().split("\n").at(-1);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const rec = readWorkspaceRecord(runDir);
    // the last capture, made before the container stopped, is the one left; its status is of the end of the run
    expect(rec).toMatchObject({ step: FINAL_CAPTURE, head, branch: expect.any(String) });
    expect(rec?.status?.untracked).toEqual(expect.arrayContaining(["b.txt", "inner.txt", "pa.txt", "pb.txt"]));
    expect(rec?.log?.map((c) => c.subject)).toEqual(["two", "one"]);
    // one capture for each of: clone, change, pa, pb, both, inner, sub, done, and the one before the stop
    expect(rec?.diff?.file).toBe("workspace-record-9.diff");
    expect(recordedRunDiff(runDir).patch).toContain("+x");
    expect(recordedRunDiff(runDir).patch).toContain("+inner");
    expect(recordedCommitPatch(runDir, rec?.diff?.base, head)).toContain("+x");
    // the run page and the evidence read the record, and the server's git is not asked once more
    const before = hostCalls().length;
    const loaded = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(runDiff({ ...loaded, workdir: join(tmp, "gone") }).patch).toBe(recordedRunDiff(runDir).patch);
    const manifest = JSON.parse(readFileSync(join(runDir, "evidence.json"), "utf8"));
    expect(manifest.git.final).toBe(head);
    // the base of a container run is the paths base the record was made from, and the stored diff is the recorded commit patch
    expect(manifest.git.base).toBe(loaded.pathsBaseSha);
    expect(manifest.diff).toMatchObject({ kind: "diff", path: "evidence.diff" });
    expect(readFileSync(join(runDir, "evidence.diff"), "utf8")).toContain("+x");
    expect(hostCalls().filter((c) => insideRun(c, runDir)).map((c) => c.args)).toEqual([]);
    expect(hostCalls().length).toBe(before);
  });

  it("with containers off the recorder sees the server's git in the workspace", async () => {
    resetSandboxCache(false);
    const s = await go("off");
    expect(s.status).toBe("succeeded");
    const runDir = realpathSync(join(runsDir, "rc1"));
    expect(hostCalls().some((c) => insideRun(c, runDir))).toBe(true);
  });
});
