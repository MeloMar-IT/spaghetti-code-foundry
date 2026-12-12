// Run containers 2 (#1451): every step of a run goes through the run container. The container service is the real one (handleRequest) over
// an in-memory docker whose `run` starts the step runner in this process; the agents are the fake claude and codex.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { ContainerRequest } from "../src/containers/requests.js";
import type { ContainerClient, StepContainer } from "../src/containers/run-steps.js";
import { setRepoRunDocker } from "../src/containers/run-docker.js";
import { makeRedactor } from "../src/credentials/redact.js";
import { runProcess } from "../src/steps/process.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { startStepRunner, writeCredentials } from "../tools/containers/step-runner.mjs";
import { INSTALL, memoryDocker, type MemoryDocker } from "./containers-helpers.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const codexBin = resolve("tests/fixtures/fake-codex.mjs");

let tmp: string;
let data: string;
let runsDir: string;
let repo: string;
let mem: MemoryDocker;
let order: string[];
let calls: string[];
let requests: ContainerRequest[];
let runners: Map<string, { stop(): Promise<void>; results: string }>;
let service: { o: ServiceOptions; st: ReturnType<typeof newServiceState> };
/** The environment each step got, the text of the exchange folders before the container went, and the service's log lines. */
let stepEnvs: Record<string, string>[];
let exchange: string[];
let serviceLogs: string[];

/** All file contents below a folder, one text. */
function readTree(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? readTree(join(dir, e.name)) : readFileSync(join(dir, e.name), "utf8")))
    .join("\n");
}

beforeEach(() => {
  stepEnvs = [];
  exchange = [];
  serviceLogs = [];
  tmp = mkdtempSync(join(tmpdir(), "scf-run-containers-"));
  data = join(tmp, "data");
  runsDir = join(data, "runs");
  repo = join(tmp, "repo");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(repo);
  order = [];
  calls = [];
  requests = [];
  runners = new Map();
  mem = memoryDocker();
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

/** The in-memory docker, but a `run` also starts the step runner on the folders it mounts, and `rm` ends it. */
function runnerDocker(): DockerExec {
  return async (args, timeoutMs, signal, input) => {
    const res = await mem.exec(args, timeoutMs, signal, input);
    const name = args[0] === "run" ? args[args.indexOf("--name") + 1]! : args[0] === "rm" ? args[args.length - 1]! : args[0] === "exec" ? args[args.indexOf("--user") + 2]! : "";
    // `docker exec -i … credentials`: the runner's own `credentials` mode, on the folder that stands for the container's tmpfs
    if (args[0] === "exec" && res.code === 0) writeCredentials(input ?? "", join(tmp, `secrets-${name}`));
    if (args[0] === "run" && res.code === 0) {
      mkdirSync(join(tmp, `secrets-${name}`), { recursive: true });
      const maps: [string, string][] = ["/work", "/scf/tools", "/scf/hooks"].map((t) => [t, mountSource(args, t)]);
      const results = mountSource(args, "/scf/results");
      const hostPath = (p: string) => {
        const hit = maps.find(([t]) => p === t || p.startsWith(`${t}/`));
        return hit ? hit[1] + p.slice(hit[0].length) : p;
      };
      const r = startStepRunner({ requestsDir: mountSource(args, "/scf/requests"), resultsDir: results, pollMs: 10, heartbeatMs: 50, killGraceMs: 200, hostPath, secretsDir: join(tmp, `secrets-${name}`), hostEnv: (env: Record<string, string>) => (stepEnvs.push(env), { ...env, PATH: `${dirname(process.execPath)}:${env.PATH ?? ""}` }) });
      runners.set(name, { stop: () => r.stop(), results });
      order.push("start");
    }
    if (args[0] === "rm" && runners.has(name)) {
      const r = runners.get(name)!;
      exchange.push(readTree(dirname(r.results))); // the request and result files, before the container folder goes
      order.push(`handled ${readdirSync(r.results, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(r.results, e.name, "exit.json"))).length}`);
      await r.stop();
      runners.delete(name);
      order.push("stop");
    }
    return res;
  };
}

/** A real image name that is not the default (which has no Foundry tools): runs refuse the default. */
const TEST_IMAGE = "example.invalid/scf:1";
const conf = (runs: "on" | "off" = "on", over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ containers: { runs, image: TEST_IMAGE }, protected_branches: ["main"], ...over });

function startService(): ContainerClient {
  const o: ServiceOptions = {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: "node:22-slim", memory_mb: 2048, cpus: 2, max_minutes: 120, runs: "on" }),
    docker: runnerDocker(),
    log: (l) => serviceLogs.push(l),
    uid: 501,
    gid: 20,
  };
  service = { o, st: newServiceState() };
  return {
    request: async (req) => {
      calls.push(req.op);
      requests.push(req);
      return handleRequest(JSON.stringify(req), service.o, service.st);
    },
  };
}

const start = { readyMs: 5000, pollMs: 10, commands: "keep" as const };
const go = (yaml: string, client: ContainerClient, over: Record<string, unknown> = {}) =>
  runFlow(parseFlow(yaml), { task: "t", repo, runsDir, claudeBin, codexBin, runId: "rc1", config: conf(), containerClient: client, containerStart: start, ...over });
const runJson = (id = "rc1") => JSON.parse(readFileSync(join(runsDir, id, "run.json"), "utf8"));
const dockerOps = () => mem.calls.map((c) => c[0]).filter((c) => c === "run" || c === "rm");

const THREE = `
name: three
workspace: empty
steps:
  - {id: say, type: shell, run: 'echo "$HOME|$FACTORY_TOOLS|$GIT_CONFIG_VALUE_0|$FACTORY_WORKDIR|$(pwd)"'}
  - {id: write, type: claude, prompt: "WRITE a.txt from-claude"}
  - {id: code, type: claude, agent: codex, prompt: "SAY from-codex"}
`;
const GATED = `
name: gated
workspace: empty
steps:
  - {id: before, type: shell, run: "echo before"}
  - {id: gate, type: approval, message: "Go?"}
  - {id: after, type: shell, run: "echo after"}
`;

describe("containers.runs: off", () => {
  it("makes no container request and leaves no container folder", async () => {
    let asked = 0;
    const s = await go(THREE, { request: () => Promise.reject(new Error(`asked ${++asked}`)) }, { config: conf("off") });
    expect(s.status).toBe("succeeded");
    expect(asked).toBe(0);
    expect(existsSync(join(runsDir, "rc1", "container"))).toBe(false);
    expect(s.containerStarts).toBeUndefined();
    expect(s.history[0]?.output).not.toContain("/scf/tools");
  });
});

describe("containers.runs: on", () => {
  it("runs a shell, a claude and a codex step through one container: start, three requests, stop", async () => {
    resetSandboxCache(false); // no OS sandbox here: the container holds the steps
    const client = startService();
    const s = await go(THREE, client);
    // the codex step names its own home folder (<run>/home), which the container does not have yet: it is refused, not run without it
    expect(s.history[2]?.error).toMatch(/folder of the run/);
    expect(s.status).toBe("failed");
    expect(order).toEqual(["start", "handled 2", "stop"]);
    expect(dockerOps()).toEqual(["run", "rm"]);
    expect(calls[0]).toBe("status");
    expect(calls.at(-1)).toBe("stop");
    // the shell step saw the container's folders, and the hooks of the push protection point to the read-only mount
    expect(s.history[0]?.output).toContain("/home/scf|/scf/tools|/scf/hooks|/work|");
    expect(readFileSync(join(runsDir, "rc1", "workspace", "a.txt"), "utf8")).toContain("from-claude");
    // the start time is recorded, whole milliseconds, and saved in run.json
    expect(s.containerStarts).toHaveLength(1);
    expect(Number.isInteger(runJson().containerStarts[0].ms)).toBe(true);
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toMatch(/run container started in \d+ ms/);
    expect(existsSync(join(runsDir, "rc1", "container"))).toBe(false);
  });

  it("runs a user's run without the OS sandbox refusal where the sandbox is not supported", async () => {
    resetSandboxCache(false);
    const before = process.env.SCF_USER_SANDBOX; // the test environment turns the user sandbox off
    delete process.env.SCF_USER_SANDBOX;
    onTestFinished(() => {
      if (before !== undefined) process.env.SCF_USER_SANDBOX = before;
    });
    const client = startService();
    const bot = { bot: { name: "T", email: "t@example.invalid" } }; // gives the owner's commits a name
    const off = await go(`name: u\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n`, { request: () => Promise.reject(new Error("no")) }, { owner: "user-without-account", config: conf("off", bot), runId: "rc0" });
    expect(off.status).toBe("failed");
    expect(off.reason).toMatch(/cannot hold a user's run in a sandbox/); // the refusal that the container makes unnecessary
    const on = await go(`name: u\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n`, client, { owner: "user-without-account", config: conf("on", bot) });
    expect(on.reason).toBeUndefined();
    expect(on.status).toBe("succeeded");
  });

  it("removes the container when the run waits for approval, and starts a new one on resume", async () => {
    const client = startService();
    const first = await go(GATED, client);
    expect(first.status).toBe("waiting");
    expect(dockerOps()).toEqual(["run", "rm"]);
    const firstId = [...mem.calls].find((c) => c[0] === "run");
    expect(firstId).toBeDefined();
    const ids = mem.calls.length;
    const done = await resumeRun({ runId: "rc1", runsDir, claudeBin, codexBin, config: conf(), containerClient: client, containerStart: start, decision: { approved: true } });
    expect(done.status).toBe("succeeded");
    expect(dockerOps()).toEqual(["run", "rm", "run", "rm"]);
    expect(mem.calls.length).toBeGreaterThan(ids);
    expect(order).toEqual(["start", "handled 1", "stop", "start", "handled 1", "stop"]);
    expect(done.containerStarts).toHaveLength(2);
    expect(done.containerStarts?.every((x) => Number.isInteger(x.ms))).toBe(true);
    expect(existsSync(join(runsDir, "rc1", "container"))).toBe(false);
  });

  it("removes the container when a step fails", async () => {
    const client = startService();
    const s = await go(`name: f\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "echo oops; exit 3"}\n`, client);
    expect(s.status).toBe("failed");
    expect(s.history[0]?.output).toContain("oops");
    expect(dockerOps()).toEqual(["run", "rm"]);
    expect(mem.boxes.size).toBe(0);
  });

});

describe("the credentials of a run container (#1452)", () => {
  // a clearly fake value, not shaped like a token
  const TOKEN = "fake-server-claude-sign-in-0001";
  const CLAUDE_ONLY = `name: c\nworkspace: empty\nsteps:\n  - {id: say, type: claude, prompt: "SHOWVARS CLAUDE_CODE_OAUTH_TOKEN"}\n  - {id: hash, type: claude, prompt: "SHOWHASH CLAUDE_CODE_OAUTH_TOKEN"}\n`;
  const withToken = () => {
    const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
    onTestFinished(() => {
      if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = before;
    });
  };
  /** Every file below a folder, as one text. */
  const wholeRun = () => readTree(join(runsDir, "rc1"));

  it("gives the Claude step the token through the container, and leaves it in no file, log or docker argument", async () => {
    resetSandboxCache(false);
    withToken();
    const client = startService();
    const s = await go(CLAUDE_ONLY, client);
    expect(s.status).toBe("succeeded");
    // the start carried the sign-in, and the service wrote it with one exec whose arguments hold no value
    const startRequest = requests.find((r) => r.op === "start");
    expect(startRequest).toMatchObject({ op: "start", credentials: [{ id: "claude", value: TOKEN }] });
    expect(mem.calls.map((c) => c[0])).toContain("exec");
    expect(mem.inputs).toHaveLength(1);
    // the step got the value (filled in by the runner), the same one the server holds
    expect(stepEnvs.some((e) => e.CLAUDE_CODE_OAUTH_TOKEN === TOKEN)).toBe(true);
    expect(s.history[1]?.output).toContain(`hash of CLAUDE_CODE_OAUTH_TOKEN: ${createHash("sha256").update(TOKEN).digest("hex")}`);
    // nowhere else
    expect(JSON.stringify(mem.calls)).not.toContain(TOKEN);
    expect(serviceLogs.join("\n")).not.toContain(TOKEN);
    expect(serviceLogs.join("\n")).toContain("with the credentials claude");
    expect(exchange.length).toBeGreaterThan(0);
    for (const text of exchange) expect(text).not.toContain(TOKEN);
    // the first step printed the value on purpose (SHOWVARS): the runner hid it before the file was written
    expect(exchange.join("\n")).toContain("CLAUDE_CODE_OAUTH_TOKEN=***");
    expect(wholeRun()).not.toContain(TOKEN);
    expect(s.history[0]?.output).not.toContain(TOKEN);
    // the run log names the kind, never the value
    const log = readFileSync(join(runsDir, "rc1", "live.log"), "utf8");
    expect(log).toContain("agent sign-in for claude (anthropic)");
    expect(log).toContain("no GitHub token: the run has no repository");
  });

  it("gives a shell-only run no credentials and calls no exec", async () => {
    resetSandboxCache(false);
    withToken();
    const client = startService();
    const s = await go(`name: s\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "echo hi"}\n`, client);
    expect(s.status).toBe("succeeded");
    expect(requests.find((r) => r.op === "start")).toEqual({ op: "start", runId: "rc1" });
    expect(mem.calls.some((c) => c[0] === "exec")).toBe(false);
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("the run container got no credentials");
  });

  it("still starts when the credentials cannot be written, and fails the run with a fixed text and no value", async () => {
    resetSandboxCache(false);
    withToken();
    mem.fail.add("exec");
    const client = startService();
    const s = await go(CLAUDE_ONLY, client);
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("the credentials could not be given to the run container");
    expect(s.reason).not.toContain(TOKEN);
    expect(wholeRun()).not.toContain(TOKEN);
    expect(mem.boxes.size).toBe(0);
  });
});

describe("Docker for tests in a run container (#1240)", () => {
  const SAY = `name: d\nworkspace: empty\nsteps:\n  - {id: say, type: shell, run: 'echo "$FACTORY_RUN_DOCKER|$DOCKER_HOST"'}\n`;
  const startOf = () => requests.find((r) => r.op === "start");
  // the data folder of a test run is shared by its tests: leave the switch off
  afterEach(() => void setRepoRunDocker({ id: "repo-docker-1", all: ["repo-docker-1", "other-repo"] }, false));

  it("sends docker: true and gives the steps the run's own Docker when the repository is allowed", async () => {
    resetSandboxCache(false);
    setRepoRunDocker({ id: "repo-docker-1", all: ["repo-docker-1"] }, true);
    const s = await go(SAY, startService(), { vars: { repo_id: "repo-docker-1" } });
    expect(s.status).toBe("succeeded");
    expect(startOf()).toMatchObject({ op: "start", docker: true });
    expect(mem.calls.find((c) => c[0] === "run")).toContain("seccomp=unconfined");
    expect(s.history[0]?.output).toContain("on|unix:///tmp/scf-docker/docker.sock");
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("Docker for tests is on for this repository");
  });

  it("sends no docker field, and steps get FACTORY_RUN_DOCKER=off and no DOCKER_HOST, when the repository is not allowed", async () => {
    resetSandboxCache(false);
    setRepoRunDocker({ id: "other-repo", all: ["other-repo"] }, true);
    const s = await go(SAY, startService(), { vars: { repo_id: "repo-docker-1" } });
    expect(s.status).toBe("succeeded");
    expect(startOf()).not.toHaveProperty("docker");
    expect(mem.calls.find((c) => c[0] === "run")).toContain("no-new-privileges");
    expect(s.history[0]?.output).toContain("off|");
    expect(s.history[0]?.output).not.toContain("docker.sock");
  });
});

describe("the container is never left behind", () => {
  it("fails the run, and removes the container, when the service refuses the start", async () => {
    mem.fail.add("run");
    const client = startService();
    const s = await go(THREE, client);
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/run container could not be started/);
    expect(s.reason).toMatch(/scf containers/);
    expect(mem.boxes.size).toBe(0);
    expect(order).toEqual([]);
  });

  it("fails the run with the hint when the service cannot be reached (no step ran)", async () => {
    const s = await go(THREE, { request: () => Promise.reject(new Error("Cannot reach the container service: ENOENT")) });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/did not answer/);
    expect(s.reason).toMatch(/scf containers/);
    expect(s.history).toEqual([]);
  });

  it("is cancelled during the start without a container left", async () => {
    const controller = new AbortController();
    const client = startService();
    const slow: ContainerClient = {
      request: async (req, o) => {
        if (req.op === "start") controller.abort();
        return client.request(req, o);
      },
    };
    const s = await go(THREE, slow, { signal: controller.signal });
    expect(s.status).toBe("cancelled");
    expect(mem.boxes.size).toBe(0);
  });

  it("removes the container when saving fails after the start", async () => {
    const client = startService();
    let saves = 0;
    const s = await go(THREE, client, {
      onUpdate: () => {
        // the first save after the start throws; the run ends as failed and the container is still removed
        if (order.includes("start") && saves++ === 0) throw new Error("disk full");
      },
    });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/disk full/);
    expect(mem.boxes.size).toBe(0);
    expect(dockerOps()).toEqual(["run", "rm"]);
  });

  it("keeps going, and logs the leftover, when the service refuses the stop at the end", async () => {
    const client = startService();
    mem.fail.add("rm");
    const s = await go(`name: s\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "echo hi"}\n`, client);
    expect(s.status).toBe("succeeded");
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toMatch(/run container could not be removed/);
    expect(existsSync(join(runsDir, "rc1", "container", "requests"))).toBe(true);
  });

  it("fails the run with the restart hint when the container has no step runner", async () => {
    // an old service: the container starts, but nothing writes the ready file
    const o: ServiceOptions = { ...(startServiceOptions()) };
    const plain = memoryDocker();
    o.docker = plain.exec;
    const client: ContainerClient = { request: async (req) => handleRequest(JSON.stringify(req), o, newServiceState()) };
    const s = await go(THREE, client, { containerStart: { ...start, readyMs: 100 } });
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/step runner/);
    expect(s.reason).toMatch(/scf containers/);
    expect(plain.boxes.size).toBe(0);
  });
});

describe("runProcess with a container (the shared path of claude, codex and shell steps)", () => {
  /** The folders of a container by hand and a runner on them, as the container would run it. */
  function boxOf() {
    const base = join(tmp, "box");
    const workspace = join(base, "workspace");
    const requestsDir = join(base, "container", "requests");
    const resultsDir = join(base, "container", "results");
    for (const d of [workspace, requestsDir, resultsDir]) mkdirSync(d, { recursive: true });
    const runner = startStepRunner({ requestsDir, resultsDir, pollMs: 10, heartbeatMs: 50, killGraceMs: 200, hostPath: (p: string) => (p === "/work" || p.startsWith("/work/") ? workspace + p.slice(5) : p) });
    runners.set("box", { stop: () => runner.stop(), results: resultsDir });
    const container: StepContainer = { runId: "r1", runDir: base, requestsDir, resultsDir, roots: [{ host: workspace, target: "/work" }], relayScript: resolve("tools/containers/step-runner.mjs"), commands: "keep" };
    return { workspace, container, log: join(base, "step.log") };
  }

  it("relays input, output, the exit code and the log, with the server's redaction in the path", async () => {
    const { workspace, container, log } = boxOf();
    const seen: string[] = [];
    const r = await runProcess("/bin/sh", ["-c", "cat; echo err >&2; pwd; exit 5"], { container, cwd: workspace, env: {}, stdin: "hello\n", logFile: log, onLine: (l) => seen.push(l), redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(5);
    expect(r.stdout).toBe(`hello\n${realpathSync(workspace)}\n`);
    expect(seen).toEqual(["hello", realpathSync(workspace)]);
    expect(readFileSync(log, "utf8")).toContain("err");
    expect(readdirSync(container.requestsDir)).toEqual([]); // the request (with its environment) is gone
  });

  it("cancels: the abort ends the step and the result says aborted", async () => {
    const { workspace, container, log } = boxOf();
    const controller = new AbortController();
    const done = runProcess("/bin/sh", ["-c", "echo up; sleep 30"], { container, cwd: workspace, env: {}, logFile: log, signal: controller.signal, redactor: makeRedactor([]), onLine: () => controller.abort() });
    const r = await done;
    expect(r.aborted).toBe(true);
    expect(r.exitCode).not.toBe(0);
  });

  it("times out: the time limit ends the step", async () => {
    const { workspace, container, log } = boxOf();
    const r = await runProcess("/bin/sh", ["-c", "sleep 30"], { container, cwd: workspace, env: {}, logFile: log, timeoutMs: 300, redactor: makeRedactor([]) });
    expect(r.timedOut).toBe(true);
  });

  it("rejects a step whose folder is outside the workspace, and writes nothing", async () => {
    const { container, log } = boxOf();
    await expect(runProcess("/bin/sh", ["-c", "true"], { container, cwd: tmpdir(), env: {}, logFile: log, redactor: makeRedactor([]) })).rejects.toThrow(/outside the workspace/);
    expect(readdirSync(container.requestsDir)).toEqual([]);
  });
});

function startServiceOptions(): ServiceOptions {
  return {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: "node:22-slim", memory_mb: 2048, cpus: 2, max_minutes: 120, runs: "on" }),
    docker: memoryDocker().exec,
    log: () => {},
    uid: 501,
    gid: 20,
  };
}
