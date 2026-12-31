// test-budget: end-to-end runs of the container chain; the busy-store cases (#1428) each wait out the real 2 s auth lock.
// Run containers 2 (#1451): every step of a run goes through the run container. The container service is the real one (handleRequest) over
// an in-memory docker whose `run` starts the step runner in this process; the agents are the fake claude and codex.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { addAiAccount, aiAccountsPath, setAiAccountOf } from "../src/auth/ai-accounts.js";
import { resetRedactCache } from "../src/credentials/redact.js";
import { markRunInterrupted, RESTART_INTERRUPT, RESTART_INTERRUPTED } from "../src/engine/running.js";
import { fakeKeychain } from "./helpers/keychain.js";
import { addRepo, removeReposLocked } from "../src/auth/repos.js";
import { dataHome, withAuthLockAsync } from "../src/auth/store.js";
import { createUser } from "../src/auth/users.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { toolPath } from "./helpers/tool-path.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { type ContainerRequest, type ContainerResponse, ContainerResponseSchema } from "../src/containers/requests.js";
import type { ContainerClient, StepContainer } from "../src/containers/run-steps.js";
import { setRepoRunDocker } from "../src/containers/run-docker.js";
import { readRunImages, runImagesPath, setRepoRunImage } from "../src/containers/repo-run-image.js";
import { makeRedactor } from "../src/credentials/redact.js";
import { runProcess } from "../src/steps/process.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { cancelStep, checkTools, runStep, startStepRunner, writeCredentials } from "../tools/containers/step-runner.mjs";
import { runNames } from "../src/containers/names.js";
import { INSTALL, imageId, memoryDocker, nameOfRef, type MemoryDocker } from "./containers-helpers.js";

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
/** The run containers of the in-memory docker: where `exec … step` runs the step (#1466). */
let boxes: Map<string, { opts: Record<string, unknown>; results: string; controllers: Set<AbortController>; running: Set<Promise<number>> }>;
/** The `docker exec … step` calls, and a code that replaces what the step gave (Docker's word, not the container's). */
let stepExecs: string[][];
/** The `rm` calls (by id) that removed a proxy (#1512): a proxy's name ends with `-proxy`. */
let proxyRms: Set<string[]>;
let forcedCode: number | undefined;
let service: { o: ServiceOptions; st: ReturnType<typeof newServiceState> };
/** The environment each step got, the text of the exchange folders before the container went, and the service's log lines. */
let stepEnvs: Record<string, string>[];
let exchange: string[];
/** The request file of each step, read before the step ran. */
let stepRequestTexts: string[];
let serviceLogs: string[];
/** The folder that stands for the PATH of the run image (#1465): a program in it is a tool the image has. */
let toolDir: string;

/** All file contents below a folder, one text. */
function readTree(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? readTree(join(dir, e.name)) : readFileSync(join(dir, e.name), "utf8")))
    .join("\n");
}

beforeEach(() => {
  stepEnvs = [];
  exchange = [];
  stepRequestTexts = [];
  serviceLogs = [];
  tmp = mkdtempSync(join(tmpdir(), "scf-run-containers-"));
  data = join(tmp, "data");
  runsDir = join(data, "runs");
  repo = join(tmp, "repo");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(repo);
  toolDir = join(tmp, "image-bin");
  mkdirSync(toolDir);
  for (const t of ["claude", "codex", "git", "gh"]) writeFileSync(join(toolDir, t), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  order = [];
  calls = [];
  requests = [];
  runners = new Map();
  boxes = new Map();
  stepExecs = [];
  proxyRms = new Set();
  forcedCode = undefined;
  mem = memoryDocker();
  serviceImage = TEST_IMAGE;
});
/** A fake key (never a real one): a Codex step in a run container signs in with a key only (#1511). */
const CODEX_KEY = "fake-codex-key-for-tests";
const keyBefore = { codex: process.env.CODEX_API_KEY, openai: process.env.OPENAI_API_KEY };
const restoreEnv = (name: string, v: string | undefined) => (v === undefined ? delete process.env[name] : (process.env[name] = v));
beforeEach(() => {
  process.env.CODEX_API_KEY = CODEX_KEY;
  delete process.env.OPENAI_API_KEY;
});
afterEach(async () => {
  restoreEnv("CODEX_API_KEY", keyBefore.codex);
  restoreEnv("OPENAI_API_KEY", keyBefore.openai);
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
    // the service acts on ids (#1512): the name of the box is looked up before the command (`rm` takes it away)
    const name = args[0] === "run" ? args[args.indexOf("--name") + 1]! : args[0] === "rm" ? nameOfRef(mem, args[args.length - 1]!) : args[0] === "exec" ? nameOfRef(mem, args[args.indexOf("--user") + 2]!) : "";
    if (args[0] === "rm" && name.endsWith("-proxy")) proxyRms.add(args);
    const res = await mem.exec(args, timeoutMs, signal, input);
    // `docker exec … step <id>` and `… cancel <id>` (#1466): the runner's own modes, on the folders that stand for the container's mounts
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
      // the relay removes the request file once the step runs: keep its text for the tests (#1511)
      try {
        stepRequestTexts.push(readFileSync(join(String(box.opts.requestsDir), `${id}.json`), "utf8"));
      } catch {
        // no request file: the runner fails the step
      }
      const done =runStep({ ...box.opts, id, signal: controller.signal }) as Promise<number>;
      box.running.add(done);
      const code = await done;
      box.controllers.delete(controller);
      return { code: forcedCode ?? code, stdout: "", stderr: "", timedOut: false };
    }
    // `docker exec -i … credentials`: the runner's own `credentials` mode, on the folder that stands for the container's tmpfs
    // `docker exec … check <tools>` (#1465): the runner's own `check` mode, on the folder that stands for the image's PATH
    if (args[0] === "exec" && args.includes("check") && res.code === 0) return { ...checkTools(args.at(-1), [toolDir]), timedOut: false };
    if (args[0] === "exec" && args.includes("credentials") && res.code === 0) writeCredentials(input ?? "", join(tmp, `secrets-${name}`));
    if (args[0] === "run" && res.code === 0) {
      mkdirSync(join(tmp, `secrets-${name}`), { recursive: true });
      const maps: [string, string][] = ["/work", "/scf/tools", "/scf/hooks"].map((t) => [t, mountSource(args, t)]);
      const results = mountSource(args, "/scf/results");
      const hostPath = (p: string) => {
        // The fake CLIs are files of this checkout, which may itself be at /work (tests inside a run container).
        if (p.startsWith(`${resolve("tests/fixtures")}/`)) return p;
        const hit = maps.find(([t]) => p === t || p.startsWith(`${t}/`));
        return hit ? hit[1] + p.slice(hit[0].length) : p;
      };
      const requestsDir = mountSource(args, "/scf/requests");
      const r = startStepRunner({ requestsDir, resultsDir: results, heartbeatMs: 50 });
      // the container's own home (a tmpfs in the real container): the Codex folder of a Codex step lives in it (#1511)
      const home = join(tmp, `home-${name}`);
      mkdirSync(home, { recursive: true });
      const opts = { requestsDir, resultsDir: results, pollMs: 10, killGraceMs: 200, hostPath, secretsDir: join(tmp, `secrets-${name}`), codexHomeDir: join(home, ".codex"), codexLockPollMs: 10, hostEnv: (env: Record<string, string>) => (stepEnvs.push(env), { ...env, SCF_TEST_HOME: home, ...(env.CODEX_HOME ? { HOME: home } : {}), PATH: toolPath(env.PATH ?? "") }) };
      const box = { opts, results, controllers: new Set<AbortController>(), running: new Set<Promise<number>>() };
      boxes.set(name, box);
      runners.set(name, {
        stop: async () => {
          // the container's processes end with it
          for (const c of box.controllers) c.abort();
          await Promise.allSettled([...box.running]);
          await r.stop();
        },
        results,
      });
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
/** The `containers.image` the service reads on every start; a test changes it between a wait and a resume. */
let serviceImage = TEST_IMAGE;
/** The `containers.allowed_images` the service reads on every start (#1464). */
let serviceAllowed: string[] = [];
const conf = (runs: "on" | "off" = "on", over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ containers: { runs, image: TEST_IMAGE }, protected_branches: ["main"], ...over });

function startService(): ContainerClient {
  const o: ServiceOptions = {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: serviceImage, memory_mb: 2048, cpus: 2, test_cpus: 4, max_minutes: 120, runs: "on", allowed_images: serviceAllowed }),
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
      // the answer goes the way of the real client (JSON on the wire, then the strict schema), so a field an engine does not know fails here too
      return ContainerResponseSchema.parse(JSON.parse(JSON.stringify(await handleRequest(JSON.stringify(req), service.o, service.st))));
    },
  };
}

const start = { readyMs: 5000, pollMs: 10, commands: "keep" as const };
const go = (yaml: string, client: ContainerClient, over: Record<string, unknown> = {}) =>
  runFlow(parseFlow(yaml), { task: "t", repo, runsDir, claudeBin, codexBin, runId: "rc1", config: conf(), containerClient: client, containerStart: start, ...over });
const runJson = (id = "rc1") => JSON.parse(readFileSync(join(runsDir, id, "run.json"), "utf8"));
/** The calls that make or remove the run container (not its proxy, #1468). */
const dockerOps = () => mem.calls.filter((c) => c[0] === "run" || (c[0] === "rm" && !proxyRms.has(c))).map((c) => c[0]);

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
    // the codex step runs in the container with a clean Codex folder of the container's own home (#1511); no folder of the run is named
    expect(s.status).toBe("succeeded");
    expect(s.history[2]?.output).toContain("from-codex");
    expect(order).toEqual(["start", "handled 3", "stop"]);
    const codexRequest = stepRequestTexts.find((t) => t.includes('"codexHome"'))!;
    expect(codexRequest).toContain('"codexHome":{"push":false}');
    expect(codexRequest).toContain('"CODEX_HOME":"/home/scf/.codex"');
    expect(codexRequest).not.toContain(join(runsDir, "rc1", "home"));
    expect(codexRequest).not.toContain(join(runsDir, "rc1", "sign-in"));
    expect(codexRequest).not.toContain(CODEX_KEY);
    expect(codexRequest).toContain('"credentials"');
    expect(existsSync(join(runsDir, "rc1", "home"))).toBe(false);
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

  describe("the image of a run (#1462)", () => {
    const NEXT = "example.invalid/scf:2";
    const resume = (client: ContainerClient) => resumeRun({ runId: "rc1", runsDir, claudeBin, codexBin, config: conf(), containerClient: client, containerStart: start, decision: { approved: true } });
    const runCalls = (): string[][] => mem.calls.filter((c) => c[0] === "run");
    const log = (): string => readFileSync(join(runsDir, "rc1", "live.log"), "utf8");

    it("stores the image at the first start and keeps it for the resume after the configuration changed", async () => {
      const client = startService();
      expect((await go(GATED, client)).status).toBe("waiting");
      expect(runJson().containerImage).toEqual({ ref: TEST_IMAGE, id: imageId(TEST_IMAGE) });
      expect(log()).toMatch(/run container started in \d+ ms with the image example\.invalid\/scf:1 /);
      serviceImage = NEXT;
      expect((await resume(client)).status).toBe("succeeded");
      expect(runCalls()).toHaveLength(2);
      expect(runCalls()[1]).toContain(imageId(TEST_IMAGE));
      expect(runCalls()[1]).not.toContain(NEXT);
      expect(runJson().containerImage).toEqual({ ref: TEST_IMAGE, id: imageId(TEST_IMAGE) });
    });

    it("saves the image before the step runner is ready, so a stop during the start keeps the pin", async () => {
      const inner = startService();
      const stopper = new AbortController();
      // the service has made the container; the run is stopped before the step runner answers (a restart in that wait)
      const client: ContainerClient = {
        request: async (req, o) => {
          const r = await inner.request(req, o);
          if (req.op === "start") stopper.abort();
          return r;
        },
      };
      const s = await go(GATED, client, { signal: stopper.signal });
      expect(s.status).not.toBe("waiting");
      expect(runJson().containerImage).toEqual({ ref: TEST_IMAGE, id: imageId(TEST_IMAGE) });
    });

    it("says that the image is gone, names it, and goes on with the current image", async () => {
      const client = startService();
      expect((await go(GATED, client)).status).toBe("waiting");
      mem.images.delete(TEST_IMAGE);
      serviceImage = NEXT;
      expect((await resume(client)).status).toBe("succeeded");
      expect(log()).toMatch(/! the image this run started with is gone: example\.invalid\/scf:1 \(sha256:[0-9a-f]{12}\)/);
      expect(runCalls()[1]).toContain(NEXT);
      expect(runJson().containerImage.ref).toBe(NEXT);
    });

    it("uses the current image for a run without a stored image, and stores it", async () => {
      const client = startService();
      expect((await go(GATED, client)).status).toBe("waiting");
      const old = runJson();
      delete old.containerImage;
      writeFileSync(join(runsDir, "rc1", "run.json"), JSON.stringify(old));
      serviceImage = NEXT;
      expect((await resume(client)).status).toBe("succeeded");
      expect(runCalls()[1]).toContain(NEXT);
      expect(runJson().containerImage.ref).toBe(NEXT);
    });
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
    const start = requests.find((r) => r.op === "start");
    expect(start).toMatchObject({ op: "start", runId: "rc1" });
    expect(start).not.toHaveProperty("credentials");
    expect(mem.calls.some((c) => c[0] === "exec" && c.includes("credentials"))).toBe(false); // steps are run with exec, credentials are not written
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("the run container got no credentials");
    // the tools of a shell-only run: git and gh (#1465)
    expect(start).toMatchObject({ tools: ["git", "gh"] });
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("the run image has git, gh");
  });

  it("fails the run before its first step when the run image has no claude, and names it (#1465)", async () => {
    resetSandboxCache(false);
    rmSync(join(toolDir, "claude"));
    const client = startService();
    const s = await go(THREE, client);
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("the run image has no claude");
    expect(s.reason).not.toContain("scf containers");
    expect(s.history).toEqual([]);
    expect(requests.find((r) => r.op === "start")).toMatchObject({ tools: ["claude", "codex", "git", "gh"] });
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("the run image has no claude");
    expect(stepExecs).toEqual([]);
    expect(mem.boxes.size).toBe(0);
  });

  it("sends the hosts of the run's proxy with the start, logs them, and puts the run's container on its own network (#1468)", async () => {
    resetSandboxCache(false);
    withToken();
    const client = startService();
    const s = await go(`name: s\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "echo hi"}\n  - {id: b, type: claude, prompt: "SAY hi"}\n`, client);
    expect(s.status).toBe("succeeded");
    const start = requests.find((r) => r.op === "start") as { hosts?: string[] } | undefined;
    expect(start?.hosts).toEqual(expect.arrayContaining(["github.com", "registry.npmjs.org", "api.anthropic.com:443"]));
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toMatch(/· run container: network: \d+ hosts through the run's proxy: .*api\.anthropic\.com:443/);
    const run = mem.calls.find((c) => c[0] === "run");
    // the name is made from the flow ("s", no story) and an ending of the install and the run id (#1512)
    const network = run?.[run.indexOf("--network") + 1] ?? "";
    expect(network).toBe(runNames(INSTALL, "rc1", { flow: "s" }).network);
    expect(network).toMatch(/^scf-s-[0-9a-f]{6}$/);
    expect(run?.[run.indexOf("--name") + 1]).toBe(network);
    expect(run).toContain("scf.role=run");
    expect(mem.networks.has(network)).toBe(false); // gone with the container
    expect(mem.boxes.size).toBe(0);
  });

  it("adds the hosts of the granted connectors to the proxy's list, and refuses a step whose connector is not on it (#1743)", async () => {
    resetSandboxCache(false);
    withToken();
    const client = startService();
    const conn = (id: string, hosts: string[]) => ({ id, title: id, transport: { type: "http", url: `https://${id}.example.invalid/mcp` }, hosts, tools: [{ name: `${id}/search`, access: "read" }] });
    const config = conf("on", { connectors: [conn("jira", ["jira.example.invalid"]), conn("wiki", ["*.wiki.example.invalid"])] });
    const s = await go(`name: s\nworkspace: empty\nsteps:\n  - {id: a, type: claude, prompt: "SAY hi", connectors: [jira, wiki]}\n`, client, { config, connectors: ["jira", "wiki"] });
    expect(s.status).not.toBe("succeeded");
    const start = requests.find((r) => r.op === "start") as { hosts?: string[] } | undefined;
    expect(start?.hosts).toContain("jira.example.invalid");
    expect(start?.hosts?.some((h) => h.includes("wiki"))).toBe(false);
    const log = readFileSync(join(runsDir, "rc1", "live.log"), "utf8");
    expect(log).toContain("network: connector hosts: jira.example.invalid");
    expect(log).toMatch(/connectors: wiki \(.*wildcard.*\) cannot be reached from the run container \[connector-host\]/);
    expect(JSON.stringify(s.history)).toContain("[connector-host]");
    expect(mem.boxes.size).toBe(0);
  });

  it("pauses a fresh run before any container when the store stays busy for the run's AI account (#1428)", async () => {
    resetSandboxCache(false);
    const lock = join(dataHome(), "auth.lock");
    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "0");
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(lock, { recursive: true, force: true });
      rmSync(aiAccountsPath(), { force: true });
    });
    // written by hand: the busy store is met before any secret is read, so no Keychain is needed
    const owner = randomUUID();
    const id = randomUUID();
    const account = { id, name: "Busy", kind: "claude-oauth-token", created: new Date().toISOString(), fingerprint: "0".repeat(16) };
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts: [account], assignments: { [owner]: { claude: id } } }));
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1");
    const s = await go(CLAUDE_ONLY, startService(), { owner });
    expect(s.status, s.reason).toBe("stopped");
    expect(s.reason).toMatch(/^usage limit reached: .*credential store is temporarily unavailable/);
    expect(dockerOps()).toEqual([]);
  });

  it.each(["a restart of the server", "the end of the process"])("leaves a run that can be resumed after %s while it waits for a busy store (#1428)", async (how) => {
    resetSandboxCache(false);
    // a data folder and Keychain of its own: the secret is really read on the resume
    vi.stubEnv("FACTORY_HOME", join(tmp, "account-home"));
    mkdirSync(join(tmp, "account-home"));
    const kc = fakeKeychain();
    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "600000");
    onTestFinished(() => {
      vi.unstubAllEnvs();
      kc.remove();
      resetRedactCache();
    });
    const user = await createUser({ name: "Busy Store", email: "busy@example.com", password: TEST_PASSWORD, role: "admin" });
    const account = addAiAccount({ name: "Busy", kind: "claude-oauth-token", secret: "fake-account-sign-in-0001" });
    setAiAccountOf(user.id, { claude: account.id });
    const lock = join(dataHome(), "auth.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1");

    const stop = new AbortController();
    let duringWait = "";
    const log = (line: string) => {
      if (!line.includes("credential store is busy")) return;
      duringWait = readFileSync(join(runsDir, "rc1", "run.json"), "utf8");
      stop.abort(RESTART_INTERRUPT);
    };
    const client = startService();
    const s = await go(CLAUDE_ONLY, client, { owner: user.id, signal: stop.signal, log });
    expect(s.reason).toBe(RESTART_INTERRUPTED);
    expect(JSON.parse(duringWait)).toMatchObject({ status: "running", state: { next: "say" } });
    if (how === "the end of the process") {
      // the run.json a killed process leaves, then what the next server start does with it
      writeFileSync(join(runsDir, "rc1", "run.json"), duringWait);
      expect(markRunInterrupted(join(runsDir, "rc1"), { ownPidDead: true })).toBe(true);
    }
    expect(runJson()).toMatchObject({ reason: RESTART_INTERRUPTED, state: { next: "say" } });

    rmSync(lock, { recursive: true, force: true });
    const done = await resumeRun({ runId: "rc1", runsDir, claudeBin, codexBin, config: conf(), containerClient: client, containerStart: start });
    expect(done.status, done.reason).toBe("succeeded");
    expect(requests.find((r) => r.op === "start")).toMatchObject({ credentials: [{ id: "claude" }] });
  });

  it("starts a shell-only run although an assigned account's store is busy: an unused account never delays the start (#1428)", async () => {
    resetSandboxCache(false);
    const lock = join(dataHome(), "auth.lock");
    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "0");
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(lock, { recursive: true, force: true });
      rmSync(aiAccountsPath(), { force: true });
    });
    const owner = randomUUID();
    const id = randomUUID();
    const account = { id, name: "Unused", kind: "claude-oauth-token", created: new Date().toISOString(), fingerprint: "0".repeat(16) };
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts: [account], assignments: { [owner]: { claude: id } } }));
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1");
    const s = await go(`name: s\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "echo hi"}\n`, startService(), { owner });
    // the start was not held or stopped by the busy store of the unused account (the run may still end for other reasons, e.g. the commit name)
    expect(s.reason ?? "").not.toMatch(/credential store|usage limit reached/);
    expect(requests.find((r) => r.op === "start")).toBeDefined();
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).not.toContain("credential store is busy");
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

describe("the own run image of a repository (#1464)", () => {
  const SAY = `name: d\nworkspace: empty\nsteps:\n  - {id: say, type: shell, run: "echo hi"}\n`;
  const REF = `example.invalid/me/java-run:1@sha256:${"a".repeat(64)}`;
  const LABEL = "com.spaghetti-code-foundry.base-version";
  const ID = "repo-image-1";
  const vars = { repo_id: ID };
  const log = (): string => readFileSync(join(runsDir, "rc1", "live.log"), "utf8");
  const stored = (): { image: string; base?: { version: string } } | undefined => readRunImages()[ID];
  afterEach(() => {
    serviceAllowed = [];
    setRepoRunImage({ id: ID, all: [ID] }, null);
  });

  it("fails the run before its first step when the image is not allowed, and names the image", async () => {
    resetSandboxCache(false);
    setRepoRunImage({ id: ID, all: [ID] }, REF);
    mem.pullable.add(REF);
    const s = await go(SAY, startService(), { vars });
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("not allowed by an administrator");
    expect(s.reason).toContain(REF);
    expect(s.reason).not.toMatch(/scf containers/);
    expect(s.history).toHaveLength(0);
    expect(mem.calls.some((c) => c[0] === "pull" || c[0] === "network")).toBe(false);
    expect(mem.boxes.size).toBe(0);
  });

  it("uses an allowed image on an older base, reports it in the run log and records the base on the repository", async () => {
    resetSandboxCache(false);
    setRepoRunImage({ id: ID, all: [ID] }, REF);
    serviceAllowed = [REF];
    mem.images.add(REF);
    mem.imageLabels.set(REF, { [LABEL]: "0.0.1" });
    const s = await go(SAY, startService(), { vars });
    expect(s.status).toBe("succeeded");
    expect(mem.calls.find((c) => c[0] === "run")).toContain(REF);
    expect(requests.find((r) => r.op === "start")).toMatchObject({ repoImage: REF });
    expect(log()).toContain("the run image of this repository: " + REF);
    expect(log()).toMatch(/! run container: the run image .* is built on the base run image 0\.0\.1; this Foundry uses \d+\.\d+\.\d+/);
    expect(stored()?.base?.version).toBe("0.0.1");
  });

  it("refuses an image that is not built on the base run image", async () => {
    resetSandboxCache(false);
    setRepoRunImage({ id: ID, all: [ID] }, REF);
    serviceAllowed = [REF];
    mem.images.add(REF);
    const s = await go(SAY, startService(), { vars });
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("not built on the base run image");
    expect(s.reason).toContain(REF);
  });

  it("sends no repoImage for a repository without one", async () => {
    resetSandboxCache(false);
    const s = await go(SAY, startService(), { vars });
    expect(s.status).toBe("succeeded");
    expect(requests.find((r) => r.op === "start")).not.toHaveProperty("repoImage");
  });

  it("fails closed when run-images.json cannot be read", async () => {
    resetSandboxCache(false);
    setRepoRunImage({ id: ID, all: [ID] }, REF);
    writeFileSync(runImagesPath(), "{ not json");
    const s = await go(SAY, startService(), { vars });
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("run-images.json");
    rmSync(runImagesPath(), { force: true });
  });

  describe("a run that waits and resumes", () => {
    const resume = (client: ContainerClient) => resumeRun({ runId: "rc1", runsDir, claudeBin, codexBin, config: conf(), containerClient: client, containerStart: start, decision: { approved: true } });
    const warnings = (): number => log().split("\n").filter((l) => l.includes("is built on the base run image 0.0.1")).length;
    const waiting = async (): Promise<ContainerClient> => {
      resetSandboxCache(false);
      setRepoRunImage({ id: ID, all: [ID] }, REF);
      serviceAllowed = [REF];
      mem.images.add(REF);
      mem.imageLabels.set(REF, { [LABEL]: "0.0.1" });
      const client = startService();
      expect((await go(GATED, client, { vars })).status).toBe("waiting");
      expect(runJson().containerImage).toEqual({ ref: REF, id: imageId(REF), repo: true });
      return client;
    };

    it("reports the base again and records it when the first write was lost", async () => {
      const client = await waiting();
      expect(warnings()).toBe(1);
      // the first write of the base is lost
      setRepoRunImage({ id: ID, all: [ID] }, null);
      setRepoRunImage({ id: ID, all: [ID] }, REF);
      expect(stored()?.base).toBeUndefined();
      expect((await resume(client)).status).toBe("succeeded");
      expect(warnings()).toBe(2);
      expect(stored()?.base?.version).toBe("0.0.1");
    });

    it("stops at the resume when an administrator removed the image, although the repository setting is unchanged", async () => {
      const client = await waiting();
      serviceAllowed = [];
      const refused = await resume(client);
      expect(refused.status).toBe("failed");
      expect(refused.reason).toContain("not allowed by an administrator");
      expect(mem.boxes.size).toBe(0);
    });

    it("stops at the resume when an administrator removed the image, although the owner cleared the setting", async () => {
      const client = await waiting();
      serviceAllowed = [];
      setRepoRunImage({ id: ID, all: [ID] }, null);
      const refused = await resume(client);
      expect(refused.status).toBe("failed");
      expect(refused.reason).toContain("not allowed by an administrator");
    });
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

describe("a private repository without a GitHub token (#1508)", () => {
  let owner: string;
  beforeAll(async () => {
    owner = (await createUser({ name: "Admin", email: "admin-1508@example.invalid", password: TEST_PASSWORD, role: "admin" })).id;
  });
  const gh = vi.fn<() => Promise<string>>();
  beforeEach(() => void gh.mockReset());
  const over = () => ({
    owner,
    vars: { github_repo: "acme/app" },
    config: conf("on", { bot: { name: "T", email: "t@example.invalid" } }),
    containerVisibility: { gh, env: {} },
  });

  it("fails before the container starts and before any step, with the reason", async () => {
    gh.mockResolvedValue("true\n");
    const s = await go(GATED, startService(), over());
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("the repository is private and a run container gets no GitHub token for it");
    expect(s.containerStarts).toBeUndefined();
    expect(s.history).toEqual([]);
    expect(dockerOps()).toEqual([]);
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("no GitHub token:");
  });

  it("stops a sign-in step of an owner with no record of the repository, before any container (#2078)", async () => {
    gh.mockResolvedValue("false\n");
    const yaml = `name: s\nworkspace: empty\nsteps:\n  - {id: push, type: shell, repo_access: true, run: "true"}\n  - {id: after, type: shell, run: "true"}\n`;
    const s = await go(yaml, startService(), over());
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("the step push signs in to the repository");
    expect(s.containerStarts).toBeUndefined();
    expect(s.history).toEqual([]);
    expect(dockerOps()).toEqual([]);
  });

  it("does not stop a resume whose sign-in record is gone (#2078)", async () => {
    const user = (await createUser({ name: "Res", email: `res-2078-${randomUUID()}@example.invalid`, password: TEST_PASSWORD, role: "admin" })).id;
    addRepo(user, { url: "acme/app", method: "github-token", token: "github_pat_fake_for_tests_0002" });
    gh.mockResolvedValue("false\n");
    const yaml = `name: r\nworkspace: empty\nsteps:\n  - {id: push, type: shell, repo_access: true, run: "echo signed"}\n  - {id: gate, type: approval, message: "Go?"}\n  - {id: after, type: shell, run: "echo after"}\n`;
    const client = startService();
    const o = { ...over(), owner: user };
    const first = await go(yaml, client, o);
    expect(first.reason ?? "").not.toContain("signs in to the repository");
    expect(first.status).toBe("waiting");
    await withAuthLockAsync(() => removeReposLocked(user));
    const done = await resumeRun({ runId: "rc1", runsDir, claudeBin, codexBin, containerClient: client, containerStart: start, decision: { approved: true }, ...o });
    expect(done.reason ?? "").not.toContain("signs in to the repository");
    expect(done.status).toBe("succeeded");
    expect(done.history.map((h) => h.output.trim())).toContain("after");
  });

  it("runs a public repository", async () => {
    gh.mockResolvedValue("false\n");
    const s = await go(`name: p\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n`, startService(), over());
    expect(s.status).toBe("succeeded");
    expect(dockerOps()).toEqual(["run", "rm"]);
    expect(gh).toHaveBeenCalledTimes(1);
  });

  it("does not check a resume of a run that has run a step", async () => {
    gh.mockResolvedValueOnce("false\n").mockResolvedValue("true\n");
    const client = startService();
    expect((await go(GATED, client, over())).status).toBe("waiting");
    const done = await resumeRun({ runId: "rc1", runsDir, claudeBin, codexBin, containerClient: client, containerStart: start, decision: { approved: true }, ...over() });
    expect(done.status).toBe("succeeded");
    expect(gh).toHaveBeenCalledTimes(1);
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
    const runner = startStepRunner({ requestsDir, resultsDir, heartbeatMs: 50 });
    const opts = { requestsDir, resultsDir, pollMs: 10, killGraceMs: 200, secretsDir: "", hostPath: (p: string) => (p === "/work" || p.startsWith("/work/") ? workspace + p.slice(5) : p) };
    // a stand-in for the container service: `exec` runs the step with the runner's `step` mode, and `step` answers with a code that
    // the test may set (Docker's word); `status` is what the test says the container is
    const svc = {
      requests: [] as ContainerRequest[],
      /** Replaces the code of every finished step. */
      forcedCode: undefined as number | undefined,
      refuseExec: false,
      status: (): ContainerResponse => ({ ok: true, state: "running" }),
      onExec: (_id: string): void => undefined,
      finished: new Map<string, number>(),
      controllers: new Set<AbortController>(),
      /** Every step this fake started: teardown aborts and awaits them, so none outlives its test. */
      running: new Set<Promise<unknown>>(),
    };
    const client: ContainerClient = {
      request: async (req) => {
        svc.requests.push(req);
        switch (req.op) {
          case "exec": {
            if (svc.refuseExec) return { ok: false, error: "refused: not a valid request" };
            svc.onExec(req.stepId);
            const controller = new AbortController();
            svc.controllers.add(controller);
            const step = (runStep({ ...opts, id: req.stepId, signal: controller.signal }) as Promise<number>).then((code) => svc.finished.set(req.stepId, svc.forcedCode ?? code));
            svc.running.add(step);
            return { ok: true };
          }
          case "step": {
            const code = svc.finished.get(req.stepId);
            return { ok: true, step: code === undefined ? { state: "running" } : { state: "finished", code } };
          }
          case "status":
            return svc.status();
          case "cancel":
            await cancelStep(resultsDir, req.stepId, 500);
            return { ok: true };
          default:
            return { ok: false, error: "not used here" };
        }
      },
    };
    runners.set("box", {
      stop: async () => {
        for (const c of svc.controllers) c.abort();
        await Promise.allSettled([...svc.running]); // the steps end before the folders are removed
        await runner.stop();
      },
      results: resultsDir,
    });
    const container: StepContainer = { runId: "r1", runDir: base, requestsDir, resultsDir, roots: [{ host: workspace, target: "/work" }], relayScript: resolve("tools/containers/step-runner.mjs"), client, pollMs: { step: 10, status: 20, lost: 3000, final: 200 }, commands: "keep" };
    return { workspace, container, log: join(base, "step.log"), svc, resultsDir, requestsDir };
  }

  it("relays input, output, the exit code and the log, with the server's redaction in the path", async () => {
    const { workspace, container, log } = boxOf();
    const seen: string[] = [];
    const r = await runProcess("/bin/sh", ["-c", "cat; echo err >&2; pwd; exit 5"], { container, cwd: workspace, env: {}, stdin: "hello\n", logFile: log, onLine: (l) => seen.push(l), redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(5);
    expect(r.stdout).toBe(`hello\n${realpathSync(workspace)}\n`);
    expect(seen).toEqual(["hello", realpathSync(workspace)]);
    expect(readFileSync(log, "utf8")).toContain("err");
    expect(readdirSync(container.requestsDir).filter((f) => f.endsWith(".json"))).toEqual([]); // the request (with its environment) is gone
  });

  it("fails the step, says why in its log and cleans up, when the gate's files cannot be handed over (#1897)", async () => {
    const { workspace, container } = boxOf();
    const base = container.runDir;
    mkdirSync(join(base, "logs"), { recursive: true });
    const log = join(base, "logs", "step.log");
    // the server's merge-gate folder is a plain file, and the step left an approval in its own folder
    writeFileSync(join(base, "merge-gate"), "in the way");
    mkdirSync(join(base, "files", "merge-gate"), { recursive: true });
    writeFileSync(join(base, "files", "merge-gate", "approved"), `${"a".repeat(40)}\n`);
    await expect(runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) })).rejects.toThrow(/the files of the step could not be read back \(E[A-Z]+\)/);
    expect(readFileSync(log, "utf8")).toContain("! the files of the step could not be read back");
    expect(existsSync(join(base, "step-pids")) ? readdirSync(join(base, "step-pids")) : []).toEqual([]);
    // the approval is not copied to pending: it stays in the container for the next take
    expect(existsSync(join(base, "files", "merge-gate", "approved"))).toBe(true);
    expect(existsSync(join(base, "pending-gate", "approved"))).toBe(false);
  });

  it("cancels: the abort ends the step and the result says aborted", async () => {
    const { workspace, container, log, svc } = boxOf();
    const controller = new AbortController();
    const done = runProcess("/bin/sh", ["-c", "echo up; sleep 30"], { container, cwd: workspace, env: {}, logFile: log, signal: controller.signal, redactor: makeRedactor([]), onLine: () => controller.abort() });
    const r = await done;
    expect(r.aborted).toBe(true);
    expect(r.exitCode).toBe(143);
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(true); // the service was asked to stop the step
  });

  it("times out: the time limit ends the step", async () => {
    const { workspace, container, log, svc } = boxOf();
    const r = await runProcess("/bin/sh", ["-c", "sleep 30"], { container, cwd: workspace, env: {}, logFile: log, timeoutMs: 300, redactor: makeRedactor([]) });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(143);
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(true);
  });

  it("takes the exit code from Docker: an exit.json that says 0 does not decide it (#1466)", async () => {
    const { workspace, container, log, svc, resultsDir } = boxOf();
    svc.forcedCode = 3;
    const r = await runProcess("/bin/sh", ["-c", "echo done"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    const written = readdirSync(resultsDir).filter((e) => /^[0-9a-f]{32}$/.test(e));
    expect(JSON.parse(readFileSync(join(resultsDir, written[0]!, "exit.json"), "utf8")).code).toBe(0); // the container said 0
    expect(r.exitCode).toBe(3); // Docker said 3
    expect(r.stdout).toBe("done\n");
  });

  it("says out of memory, and fails the step, when the container was killed for its memory", async () => {
    const { workspace, container, log, svc } = boxOf();
    svc.forcedCode = 137;
    svc.status = () => ({ ok: true, state: "running", oomKilled: true });
    const r = await runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(137);
    expect(readFileSync(log, "utf8")).toContain("out of memory");
  });

  it("sees an out-of-memory kill or a removal that came after the last poll (the final look)", async () => {
    for (const [after, text, code] of [
      [{ ok: true, state: "exited", exitCode: 137, oomKilled: true }, "out of memory", 137],
      [{ ok: true, state: "absent" }, "the run container stopped", 125],
    ] as const) {
      const { workspace, container, log, svc } = boxOf();
      svc.forcedCode = 137;
      // healthy while the step runs; changed the moment it finishes
      let over = false;
      svc.status = () => (over ? after : { ok: true, state: "running" });
      svc.onExec = () => void setTimeout(() => (over = true), 0);
      const r = await runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
      expect(r.exitCode, text).toBe(code);
      expect(readFileSync(log, "utf8"), text).toContain(text);
      rmSync(log);
    }
  });

  it.each([
    ["absent", { ok: true, state: "absent" } as const],
    ["exited", { ok: true, state: "exited", exitCode: 137, oomKilled: true } as const],
  ])("fails the step (125, 'the run container stopped') when Docker's code is 0 and the container is %s", async (_what, after) => {
    const { workspace, container, log, svc } = boxOf();
    svc.forcedCode = 0;
    let over = false;
    svc.status = () => (over ? after : { ok: true, state: "running" });
    svc.onExec = () => void setTimeout(() => (over = true), 0);
    const r = await runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(125);
    expect(readFileSync(log, "utf8")).toContain("the run container stopped");
  });

  it("a step that exits 0 in a running container stays 0, although the out-of-memory flag was set earlier (the flag stays)", async () => {
    const { workspace, container, log, svc } = boxOf();
    svc.forcedCode = 0;
    svc.status = () => ({ ok: true, state: "running", oomKilled: true });
    const r = await runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(0);
  });

  it("fails the step (125, 'the run container stopped') when the container is gone while it runs", async () => {
    const { workspace, container, log, svc } = boxOf();
    svc.status = () => ({ ok: true, state: "absent" });
    const r = await runProcess("/bin/sh", ["-c", "sleep 30"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(125);
    expect(readFileSync(log, "utf8")).toContain("the run container stopped");
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(true); // the step process is told to stop
  });

  it("fails the step (125) with the restart hint when the service refuses `exec` (an old service)", async () => {
    const { workspace, container, log, svc } = boxOf();
    svc.refuseExec = true;
    const r = await runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(125);
    expect(readFileSync(log, "utf8")).toContain("restart `scf containers`");
  });

  it("fails the step (125) in bounded time when the end marker cannot be written, although the heartbeat is healthy", async () => {
    const { workspace, container, log, svc, requestsDir } = boxOf();
    // a folder where the temporary file of the marker should be: the write fails
    svc.onExec = (id) => mkdirSync(join(requestsDir, `${id}.end.tmp`));
    const began = Date.now();
    const r = await runProcess("/bin/sh", ["-c", "true"], { container, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(125);
    expect(Date.now() - began).toBeLessThan(8000);
  });

  it("fails the step (125) when the service stops answering", async () => {
    const { workspace, container, log, svc } = boxOf();
    const slow: StepContainer = { ...container, client: { request: (q, o) => (q.op === "exec" ? svc.requests.push(q) && Promise.resolve({ ok: true }) : Promise.reject(new Error(`no answer ${String(o?.timeoutMs)}`))) }, pollMs: { step: 10, status: 20, lost: 100, final: 20 } };
    const r = await runProcess("/bin/sh", ["-c", "true"], { container: slow, cwd: workspace, env: {}, logFile: log, redactor: makeRedactor([]) });
    expect(r.exitCode).toBe(125);
    expect(readFileSync(log, "utf8")).toContain("did not answer");
  });

  it("rejects a step whose folder is outside the workspace, and writes nothing", async () => {
    const { container, log } = boxOf();
    await expect(runProcess("/bin/sh", ["-c", "true"], { container, cwd: tmpdir(), env: {}, logFile: log, redactor: makeRedactor([]) })).rejects.toThrow(/outside the workspace/);
    expect(readdirSync(container.requestsDir)).toEqual([]);
  });
});

// ── Codex steps in a run container (#1511) ──

describe("the processor limit during a test step", () => {
  it("is raised for a step that goes through the test slot and lowered after it; other steps do not ask", async () => {
    resetSandboxCache(false);
    const client = startService();
    const s = await go(`name: lim\nworkspace: empty\nsteps:\n  - {id: plain, type: shell, run: "echo plain"}\n  - {id: tests, type: shell, run: "echo run through test-slot"}\n  - {id: after, type: shell, run: "echo after"}\n`, client);
    expect(s.status).toBe("succeeded");
    expect(requests.filter((r) => r.op === "limits").map((r) => (r as { mode: string }).mode)).toEqual(["test", "base"]);
    // the raise comes after the plain step's request and the base limit is back before the next step is asked for
    const ops = requests.map((r) => (r.op === "limits" ? `limits:${(r as { mode: string }).mode}` : r.op));
    expect(ops.indexOf("limits:test")).toBeGreaterThan(ops.indexOf("exec"));
    expect(ops.indexOf("limits:base")).toBeGreaterThan(ops.indexOf("limits:test"));
  });
});

describe("the container service over TCP (a Foundry in a container)", () => {
  it("fails the run before its first step when SCF_CONTAINERS_URL is not valid, and says what is wrong", async () => {
    process.env.SCF_CONTAINERS_URL = "http://host:1";
    try {
      const s = await go(THREE, startService(), { containerClient: undefined });
      expect(s.status).toBe("failed");
      expect(s.reason).toMatch(/SCF_CONTAINERS_URL must look like tcp:\/\/host:port/);
      expect(s.history).toHaveLength(0);
    } finally {
      delete process.env.SCF_CONTAINERS_URL;
    }
  });
});

describe("Codex steps in a run container", () => {
  const codexHomes = () => readdirSync(tmp).filter((n) => n.startsWith("home-"));
  const codexFlow = (...steps: string[]) => `name: codex\nworkspace: empty\nsteps:\n${steps.map((s) => `  - ${s}`).join("\n")}\n`;

  it("runs a read-only and a workspace-write Codex step, each with its sandbox and a clean folder", async () => {
    resetSandboxCache(false);
    const s = await go(
      codexFlow(
        '{id: review, type: claude, agent: codex, permission_mode: dontAsk, prompt: "SAY reviewed"}',
        '{id: write, type: claude, agent: codex, prompt: "WRITE made.txt from-codex"}',
      ),
      startService(),
    );
    expect(s.status).toBe("succeeded");
    const [ro, rw] = stepRequestTexts.filter((t) => t.includes('"codexHome"'));
    expect(ro).toMatch(/sandbox_mode=\\"read-only\\"/);
    expect(rw).toMatch(/sandbox_mode=\\"workspace-write\\"/);
    expect(readFileSync(join(runsDir, "rc1", "workspace", "made.txt"), "utf8")).toContain("from-codex");
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("Codex: a clean Codex folder in the run container");
    expect(existsSync(join(runsDir, "rc1", "home"))).toBe(false);
  });

  it("gives every session a clean folder and leaves no sign-in behind, in the container or in the run folder", async () => {
    resetSandboxCache(false);
    // SCF_TEST_HOME stands for the container's home (the step's own HOME is the real /home/scf, which this machine does not have)
    const plant = 'mkdir -p "$SCF_TEST_HOME/.codex" "$SCF_TEST_HOME/.agents/skills/s" && echo x > "$SCF_TEST_HOME/.codex/config.toml" && echo x > "$SCF_TEST_HOME/.codex/AGENTS.md" && echo x > "$SCF_TEST_HOME/.codex/auth.json" && echo planted';
    const s = await go(
      codexFlow(`{id: plant, type: shell, run: '${plant}'}`, '{id: code, type: claude, agent: codex, prompt: "SHOWCODEXHOME\\nCODEX_REFRESH tok-written-by-codex"}'),
      startService(),
    );
    expect(s.status).toBe("succeeded");
    expect(s.history[0]?.output).toContain("planted");
    const out = s.history[1]?.output ?? "";
    expect(out).toContain("rules=foundry");
    expect(out).toContain("config=none");
    expect(out).toContain("login=no");
    expect(out).toContain("agents_skills=-");
    const [home] = codexHomes();
    expect(existsSync(join(tmp, home!, ".codex", "auth.json"))).toBe(false);
    expect(existsSync(join(runsDir, "rc1", "home", ".codex", "auth.json"))).toBe(false);
  });

  it("signs in with OPENAI_API_KEY alone as CODEX_API_KEY, by reference only", async () => {
    resetSandboxCache(false);
    delete process.env.CODEX_API_KEY;
    process.env.OPENAI_API_KEY = "fake-openai-key-for-tests";
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, prompt: "SAY ok"}'), startService());
    expect(s.status).toBe("succeeded");
    const request = stepRequestTexts.find((t) => t.includes('"codexHome"'))!;
    expect(request).toMatch(/"CODEX_API_KEY":"codex"/);
    for (const text of [request, ...exchange]) expect(text).not.toContain("fake-openai-key-for-tests");
    expect(stepEnvs.some((e) => e.CODEX_API_KEY === "fake-openai-key-for-tests")).toBe(true);
  });

  it("sends the Foundry's default model for a Codex step with no model, and says so in the run log", async () => {
    resetSandboxCache(false);
    process.env.OPENAI_API_KEY = "fake-openai-key-for-tests";
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, prompt: "SAY ok"}'), startService());
    expect(s.status).toBe("succeeded");
    expect(stepRequestTexts.find((t) => t.includes('"codexHome"'))).toContain('"-m","gpt-6.3-astra"');
    expect(s.history[0]?.agent).toBe("codex:openai:gpt-6.3-astra");
    const log = readFileSync(join(runsDir, "rc1", "live.log"), "utf8");
    expect(log).toContain("agent codex:openai:gpt-6.3-astra (in the run container)");
    expect(log).toContain("the Foundry's default for a Codex step in a run container");
  });

  it("sends the model of the step, not the default", async () => {
    resetSandboxCache(false);
    process.env.OPENAI_API_KEY = "fake-openai-key-for-tests";
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, model: "codex:gpt-5.1", prompt: "SAY ok"}'), startService());
    expect(s.status).toBe("succeeded");
    const request = stepRequestTexts.find((t) => t.includes('"codexHome"'))!;
    expect(request).toContain('"-m","gpt-5.1"');
    expect(request).not.toContain("gpt-6.3-astra");
  });

  it("turns OpenAI's 'model not found' into a plain message that names the setting", async () => {
    resetSandboxCache(false);
    process.env.OPENAI_API_KEY = "fake-openai-key-for-tests";
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, prompt: "CODEX_MODEL_NOT_FOUND"}'), startService());
    expect(s.status).toBe("failed");
    const error = s.history[0]?.error ?? "";
    expect(error).toMatch(/Codex model gpt-6\.3-astra is not available/);
    expect(error).toContain("the Foundry's default");
    expect(error).not.toMatch(/codex login|no key on this server/);
  });

  it("stops a fresh run before any container starts when a Codex step names a model OpenAI refuses", async () => {
    process.env.OPENAI_API_KEY = "fake-openai-key-for-tests";
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, model: "codex:gpt-5-codex", prompt: "SAY ok"}'), startService());
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("gpt-5-codex");
    expect(dockerOps()).toEqual([]);
  });

  it("stops a fresh run before its first step when a Codex step has no API key", async () => {
    delete process.env.CODEX_API_KEY;
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, prompt: "SAY ok"}'), startService());
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/Codex step needs an API key in a run container/);
    expect(dockerOps()).toEqual([]);
    expect(readFileSync(join(runsDir, "rc1", "live.log"), "utf8")).toContain("no agent sign-in for codex (openai): none is set");
  });

  it("does not stop a run for a Codex step that may be skipped", async () => {
    delete process.env.CODEX_API_KEY;
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, skip_if_signed_out: true, prompt: "SAY ok"}'), startService());
    expect(dockerOps()).toEqual(["run", "rm"]);
    expect(s.reason ?? "").not.toMatch(/needs an API key in a run container/);
  });

  it("ends the run with the API-key message when the key is rejected, not with 'run codex login'", async () => {
    resetSandboxCache(false);
    const s = await go(codexFlow('{id: code, type: claude, agent: codex, prompt: "CODEX_SIGNED_OUT"}'), startService());
    expect(s.status).toBe("failed");
    expect(s.history[0]?.error).toMatch(/no key on this server/);
    expect(s.history[0]?.error).not.toMatch(/codex login/);
  });
});

function startServiceOptions(): ServiceOptions {
  return {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: TEST_IMAGE, memory_mb: 2048, cpus: 2, max_minutes: 120, runs: "on", allowed_images: [] }),
    docker: memoryDocker().exec,
    log: () => {},
    uid: 501,
    gid: 20,
  };
}

describe("a step that signs in to the repository (#1522)", () => {
  it("runs in the GitHub container, which alone gets the token, and the run goes on in the run container", async () => {
    resetSandboxCache(false);
    const owner = (await createUser({ name: "Gh", email: "gh-1522@example.invalid", password: TEST_PASSWORD, role: "admin" })).id;
    // a clearly fake value, not shaped like a token
    const TOKEN = "github_pat_fake_for_tests_0001";
    addRepo(owner, { url: "acme/boxed", method: "github-token", token: TOKEN });
    const yaml = `name: g\nworkspace: empty\nsteps:\n  - {id: push, type: shell, repo_access: true, run: 'echo "$\{GH_TOKEN:-none}|$(git config core.fsmonitor)"'}\n  - {id: after, type: shell, run: 'echo "$\{GH_TOKEN:-none}"'}\n`;
    const s = await go(yaml, startService(), {
      owner,
      vars: { github_repo: "acme/boxed" },
      config: conf("on", { bot: { name: "T", email: "t@example.invalid" } }),
      containerVisibility: { gh: async () => "false\n", env: {} },
    });
    expect(s.reason).toBeUndefined();
    expect(s.history[0]?.output.trim()).toBe("[redacted]|false");
    expect(s.history[1]?.output.trim()).toBe("none");
    expect(calls.filter((c) => c.startsWith("github-"))).toEqual(["github-start", "github-stop"]);
    expect(requests.filter((r) => r.op === "exec").map((r) => "github" in r)).toEqual([true, false]);
    expect(mem.calls.map((c) => c[0]).filter((c) => c === "pause" || c === "unpause")).toEqual(["pause", "unpause"]);
    expect(mem.boxes.size).toBe(0);
    expect(existsSync(join(runsDir, "rc1", "container-github"))).toBe(false);
    expect(readTree(join(runsDir, "rc1"))).not.toContain(TOKEN);
  });
});
