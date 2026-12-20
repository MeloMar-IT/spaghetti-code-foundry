// Run containers 8 (#1467): a step in a run container goes on when the server restarts. The container service is the real one
// (handleRequest) over an in-memory docker whose `run` starts the step runner in this process; "the restart" is an abort with
// RESTART_INTERRUPT and a second run of resumeRun with the same service, the same container and the same run folder.
// test-budget: every case is a real run through the service, the step runner and a resume, with child processes; together they take about a minute.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { modelPlaces, releaseEndedReservations, releaseReservedPlace } from "../src/agents/model-places.js";
import { compareModels } from "../src/analyst/compare.js";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { heavySteps, heavyWaitLine, isPlaceWaiting, type HeavySlot } from "../src/containers/heavy-steps.js";
import { KEPT_SIGN_IN_LINE } from "../src/containers/kept-steps.js";
import { resetRedactCache } from "../src/credentials/redact.js";
import { addCredential } from "../src/credentials/store.js";
import { clearTokenCache } from "../src/github-app.js";
import { type FakeGithubApp, fakeGithubApp } from "./helpers/github-app.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { ConfigSchema, type Config } from "../src/config.js";
import type { ContainerRequest } from "../src/containers/requests.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { RunPolicy } from "../src/engine/policy-hooks.js";
import { RESTART_INTERRUPT, RESTART_INTERRUPTED, RESTART_PAUSE } from "../src/engine/running.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { cancelStep, runStep, startStepRunner, writeCredentials } from "../tools/containers/step-runner.mjs";
import { INSTALL, memoryDocker, nameOfRef, type MemoryDocker } from "./containers-helpers.js";

let tmp: string;
let data: string;
let runsDir: string;
let repo: string;
let mem: MemoryDocker;
let requests: ContainerRequest[];
let runners: Map<string, { stop(): Promise<void>; results: string }>;
let boxes: Map<string, { opts: Record<string, unknown>; results: string; controllers: Set<AbortController>; running: Set<Promise<number>> }>;
let stepExecs: string[][];
/** The `rm` calls (by id) that removed a proxy (#1512): a proxy's name ends with `-proxy`. */
let proxyRms: Set<string[]>;
let service: { o: ServiceOptions; st: ReturnType<typeof newServiceState> };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-run-restart-"));
  data = join(tmp, "data");
  runsDir = join(data, "runs");
  repo = join(tmp, "repo");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(repo);
  requests = [];
  runners = new Map();
  boxes = new Map();
  stepExecs = [];
  proxyRms = new Set();
  mem = memoryDocker();
  resetSandboxCache(false); // no OS sandbox here: the container holds the steps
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

/** The in-memory docker, but a `run` also starts the step runner on the folders it mounts, and `rm` ends it (as in run-containers.test.ts). */
function runnerDocker(): DockerExec {
  return async (args, timeoutMs, signal, input) => {
    // the service acts on ids (#1512): the name of the box is looked up before the command (`rm` takes it away)
    const name = args[0] === "run" ? args[args.indexOf("--name") + 1]! : args[0] === "rm" ? nameOfRef(mem, args[args.length - 1]!) : args[0] === "exec" ? nameOfRef(mem, args[args.indexOf("--user") + 2]!) : "";
    if (args[0] === "rm" && name.endsWith("-proxy")) proxyRms.add(args);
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
    if (args[0] === "exec" && args.includes("credentials") && res.code === 0) writeCredentials(input ?? "", join(tmp, `secrets-${name}`));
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
      // the Codex folder of the container (#1511): a folder of this test
      const opts = { requestsDir, resultsDir: results, pollMs: 10, killGraceMs: 200, hostPath, codexHomeDir: join(tmp, `codex-${name}`),secretsDir: join(tmp, `secrets-${name}`), hostEnv: (env: Record<string, string>) => ({ ...env, PATH: `${dirname(process.execPath)}:${env.PATH ?? ""}` }) };
      const box = { opts, results, controllers: new Set<AbortController>(), running: new Set<Promise<number>>() };
      boxes.set(name, box);
      runners.set(name, {
        stop: async () => {
          for (const c of box.controllers) c.abort(); // the container's processes end with it
          await Promise.allSettled([...box.running]);
          await r.stop();
        },
        results,
      });
    }
    if (args[0] === "rm" && runners.has(name)) {
      await runners.get(name)!.stop();
      runners.delete(name);
    }
    return res;
  };
}

const TEST_IMAGE = "example.invalid/scf:1";
const conf = (): Config => ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"] });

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
  service = { o, st: newServiceState() };
  return {
    request: async (req) => {
      requests.push(req);
      return handleRequest(JSON.stringify(req), service.o, service.st);
    },
  };
}

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const start = { readyMs: 5000, pollMs: 10, commands: "keep" as const, keptWait: { windowMs: 3000, stepMs: 10 } };
const common = (client: ContainerClient) => ({ runsDir, claudeBin, codexBin, config: conf(), containerClient: client, containerStart: start });
const go = (yaml: string, client: ContainerClient, over: Record<string, unknown> = {}) => runFlow(parseFlow(yaml), { task: "t", repo, runId: "rc1", ...common(client), ...over });
const resume = (client: ContainerClient, over: Record<string, unknown> = {}) => resumeRun({ runId: "rc1", ...common(client), ...over });
const runJson = () => JSON.parse(readFileSync(join(runsDir, "rc1", "run.json"), "utf8"));
const liveLog = () => readFileSync(join(runsDir, "rc1", "live.log"), "utf8");
// the egress container of the run (#1468) is a second `run` and `rm`; only the run container counts here
const dockerOps = () => mem.calls.filter((c) => c[0] === "run" || (c[0] === "rm" && !proxyRms.has(c))).map((c) => c[0]);
const runBoxes = () => [...mem.boxes.keys()].filter((n) => !n.endsWith("-proxy"));
const workspace = () => join(runsDir, "rc1", "workspace");
const release = () => writeFileSync(join(workspace(), "go"), "");

/** The text of every step log of the run, oldest first. */
const stepLogs = (): string[] => {
  const dir = join(runsDir, "rc1", "logs");
  return existsSync(dir)
    ? readdirSync(dir)
        .sort((a, b) => a.localeCompare(b))
        .map((f) => readFileSync(join(dir, f), "utf8"))
    : [];
};
const lines = (text: string): string[] => text.split("\n");

/** Waits for a condition by looking again and again (the events are in other processes' files); gives up after 10 s. */
async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 10_000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const WAIT = `
name: wait
workspace: empty
steps:
  - {id: wait, type: shell, run: 'echo one; i=0; while [ ! -f go ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; echo two; exit 3'}
`;
const PARTIAL = `
name: partial
workspace: empty
steps:
  - {id: wait, type: shell, run: 'echo one; printf partial; i=0; while [ ! -f go ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; echo " rest"; exit 3'}
`;
const TWO_STEPS = `
name: two
workspace: empty
steps:
  - {id: first, type: shell, run: 'echo first'}
  - {id: wait, type: shell, run: 'echo one; i=0; while [ ! -f go ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; echo two; exit 3'}
`;

/** Starts the run, waits until the step has printed `one`, and restarts the server (the abort). Returns the first result. */
async function restartDuringStep(yaml: string, client: ContainerClient, over: Record<string, unknown> = {}) {
  const controller = new AbortController();
  const first = go(yaml, client, { signal: controller.signal, ...over });
  await until("the first line", () => stepLogs().some((t) => lines(t).includes("one")));
  controller.abort(RESTART_INTERRUPT);
  return first;
}

describe("the wait for the merge turn and the places for heavy steps (#1590)", () => {
  let held: HeavySlot;
  let app: FakeGithubApp;
  let kc: FakeKeychain;
  let owner: string;
  const one = () => ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE, heavy_steps: 1 }, protected_branches: ["main"], github_app: app.config() });
  const step = (flow: string, id: string, extra = "") => `name: ${flow}\nworkspace: empty\nvars: { github_repo: acme/app }\nsteps:\n  - {id: ${id}, type: shell, run: 'echo waited'${extra}}\n`;

  beforeAll(async () => {
    owner = (await createUser({ name: "Admin", email: "admin-1590@example.invalid", password: TEST_PASSWORD, role: "admin" })).id;
    addRepo(owner, { url: "acme/app", method: "github-app" }, { installationId: "77" });
  });
  beforeEach(() => {
    kc = fakeKeychain();
    app = fakeGithubApp();
    app.installs.set("acme/app", 77);
    clearTokenCache();
    held = heavySteps.takeNow(); // another run holds the only place
  });
  afterEach(() => {
    held.release();
    clearTokenCache();
    app.restore();
    kc.remove();
  });

  it("the wait takes no place, so it runs while the only one is taken", async () => {
    const done = await go(step("issue-gitflow", "wait_develop"), startService(), { config: one() });
    expect(done.status, done.reason).toBe("succeeded");
    expect(heavySteps.waiting()).toBe(0);
  });

  it("a step with an App token waits for its place before the token is made, and the wait can be stopped", async () => {
    const controller = new AbortController();
    const visibility = { gh: async () => "false\n", env: {} };
    const run = go(step("sign", "merge", ", repo_access: true"), startService(), { config: one(), owner, vars: { github_repo: "acme/app" }, containerVisibility: visibility, signal: controller.signal });
    await until("the wait for a place", () => heavySteps.waiting() === 1);
    // the only token so far is the run container's own read-only one: none for the step
    const made = () => app.calls.filter((c) => c.method === "POST").map((c) => (c.body as { permissions?: object }).permissions);
    expect(made()).toEqual([{ contents: "read" }]);
    expect(isPlaceWaiting("rc1")).toBe(true); // a restart does not hold this run while it waits for the only place
    controller.abort();
    expect((await run).status).toBe("cancelled");
    expect(made()).toEqual([{ contents: "read" }]);
    expect(heavySteps.waiting()).toBe(0);
  });

  it("the GitHub-test helper of such a step runs before the step takes its place, so one place is enough", async () => {
    const controller = new AbortController();
    const visibility = { gh: async () => "false\n", env: {} };
    const run = go(step("sign", "merge", ", repo_access: true, github_tests: true"), startService(), { config: one(), owner, vars: { github_repo: "acme/app" }, containerVisibility: visibility, signal: controller.signal });
    await until("the wait for a place", () => heavySteps.waiting() === 1);
    // the helper is the one that waits: had the step taken the place first, the helper would wait for it for ever
    const logs = join(runsDir, "rc1", "logs");
    const waits = readdirSync(logs).filter((f) => readFileSync(join(logs, f), "utf8").includes(heavyWaitLine(1, 1)));
    expect(waits).toEqual([expect.stringMatching(/-github\.log$/)]);
    controller.abort(); // stopped while it waits: nothing of the helper runs, so GitHub is never asked
    expect((await run).status).toBe("cancelled");
    expect(heavySteps.waiting()).toBe(0);
  });
});

describe("a restart and a private repository without a GitHub token (#1508)", () => {
  let owner: string;
  beforeAll(async () => {
    owner = (await createUser({ name: "Admin", email: "admin-1508r@example.invalid", password: TEST_PASSWORD, role: "admin" })).id;
  });

  it("still picks up the kept step when the repository is now known to be private", async () => {
    const gh = vi.fn<() => Promise<string>>().mockResolvedValueOnce("false\n").mockResolvedValue("true\n");
    const containerVisibility = { gh, env: {} };
    const client = startService();
    await restartDuringStep(WAIT, client, { owner, vars: { github_repo: "acme/app" }, containerVisibility });
    expect(runJson().containerStep).toMatchObject({ stepId: "wait" });
    release();
    const done = await resume(client, { containerVisibility });
    expect(done.history.at(-1)?.error).toMatch(/3/);
    expect(stepExecs).toHaveLength(1);
    expect(gh).toHaveBeenCalledTimes(1);
  });
});

describe("a restart while a step runs on the else model of its routing rule (#1583)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("picks up the Codex try: one switch, its own parser and both costs", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fake-openai-key-value");
    vi.stubEnv("CODEX_API_KEY", "");
    const config = ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"], cost_limits: false, router: { rules: [{ step: "^review$", model: "haiku", else: "codex" }] } });
    const prompt = "Check it. End with one line VERDICT: OK\nSAY VERDICT: OK\nMODEL haiku SAY looks fine\nRUN touch started; i=0; while [ ! -f go ] && [ $i -lt 400 ]; do sleep 0.02; i=$((i+1)); done";
    const yaml = JSON.stringify({ name: "review", workspace: "empty", steps: [{ id: "review", type: "claude", permission_mode: "plan", prompt }] });
    const client = startService();
    const controller = new AbortController();
    const first = go(yaml, client, { config, signal: controller.signal });
    await until("the else try", () => existsSync(join(workspace(), "started")));
    expect(runJson().elseTry).toMatchObject({ step: "review", switched: { to: "codex:openai" } });
    controller.abort(RESTART_INTERRUPT);
    expect((await first).reason).toBe(RESTART_INTERRUPTED);
    release();
    const done = await resume(client, { config });

    expect(done.status).toBe("succeeded");
    expect(stepExecs).toHaveLength(2); // the first model and the else model, each once
    expect(liveLog().split("\n").filter((l) => l.includes("↪"))).toHaveLength(1);
    const [interrupted, resumed] = done.history;
    expect(interrupted?.earlierCostUsd).toBeCloseTo(0.01);
    expect(resumed?.agent).toMatch(/^codex:openai/);
    expect(resumed).toMatchObject({ ok: true, switched: { to: "codex:openai", why: "gave no verdict line" } });
    expect(resumed?.output).toMatch(/^VERDICT: OK/); // read by the Codex parser
    // two records, one switch: the comparison per model counts one visit (#1585)
    expect([interrupted?.continuesSwitch, resumed?.continuesSwitch]).toEqual([undefined, true]);
    expect(compareModels([done], { since: "2000-01-01T00:00:00.000Z", now: new Date() }).rows).toMatchObject([{ ran: 1, elseTookOver: { count: 1, of: 1 } }]);
    expect(resumed?.earlierCostUsd).toBeUndefined();
    expect(done.totalCostUsd).toBeCloseTo(0.01 + (interrupted?.costUsd ?? 0) + (resumed?.costUsd ?? 0));
    expect(runJson().elseTry).toBeUndefined();
  });

  it("goes on with the fallback that ran after the else model, and keeps its parser and the switch record", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fake-openai-key-value");
    vi.stubEnv("CODEX_API_KEY", "");
    const config = ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"], cost_limits: false, router: { rules: [{ step: "^review$", model: "haiku", else: "opus" }], fallback: ["codex"] } });
    // the first two models fail on their own lines; the Codex fallback waits for the release file
    const prompt = "MODEL haiku NO_RESULT\nMODEL opus CLAUDE_LIMIT\nRUN touch started; i=0; while [ ! -f go ] && [ $i -lt 400 ]; do sleep 0.02; i=$((i+1)); done\nSAY done";
    const yaml = JSON.stringify({ name: "review", workspace: "empty", steps: [{ id: "review", type: "claude", permission_mode: "plan", prompt }] });
    const client = startService();
    const controller = new AbortController();
    const first = go(yaml, client, { config, signal: controller.signal });
    await until("the fallback", () => existsSync(join(workspace(), "started")));
    expect(runJson().elseTry).toMatchObject({ step: "review", active: "codex:openai", switched: { to: "claude:anthropic:opus" } });
    controller.abort(RESTART_INTERRUPT);
    expect((await first).reason).toBe(RESTART_INTERRUPTED);
    release();
    const done = await resume(client, { config });

    expect(done.status).toBe("succeeded");
    expect(liveLog().split("\n").filter((l) => l.includes("↪"))).toHaveLength(2); // the switch, then the limit
    const last = done.history.at(-1)!;
    expect(last.agent).toMatch(/^codex:openai/);
    expect(last.switched).toEqual({ from: "claude:anthropic:haiku", to: "claude:anthropic:opus", why: "ended without a result", rule: 1 });
    expect(runJson().elseTry).toBeUndefined();
  });
});

/** A run of one step on a local model that a restart of the server interrupted while the step works. */
async function restartLocalStep(client: ContainerClient): Promise<Config> {
  const config = ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"] });
  // Codex: a local model needs no sign-in in a run container
  const prompt = "RUN touch started; i=0; while [ ! -f go ] && [ $i -lt 400 ]; do sleep 0.02; i=$((i+1)); done\nSAY done";
  const yaml = JSON.stringify({ name: "local", workspace: "empty", steps: [{ id: "code", type: "claude", model: "codex:ollama:qwen3-coder", prompt }] });
  const controller = new AbortController();
  const first = go(yaml, client, { config, signal: controller.signal });
  await until("the agent", () => existsSync(join(workspace(), "started")));
  controller.abort(RESTART_INTERRUPT);
  expect((await first).reason).toBe(RESTART_INTERRUPTED);
  expect(runJson().containerStep).toMatchObject({ stepId: "code", place: "ollama" });
  return config;
}

describe("a restart while a step holds a place of a local model (#1584)", () => {
  // a test that failed halfway must not leave the place of its run taken for the next one
  afterEach(() => releaseReservedPlace("rc1"));

  it("keeps the place of a step that could not be looked up, until a resume picks it up (#1657)", async () => {
    const client = startService();
    const config = await restartLocalStep(client);
    const silent: ContainerClient = { request: () => Promise.reject(new Error("no answer")) };
    const quiet = () => resume(silent, { config, containerStart: { ...start, keptWait: { windowMs: 60, stepMs: 5 } } });
    expect((await quiet()).reason).toBe(RESTART_INTERRUPTED);
    expect(modelPlaces.tryTake("ollama", 1)).toBeUndefined();
    // another step waits in line: a second resume without an answer must not let it in
    const stop = new AbortController();
    const competitor = modelPlaces.wait("ollama", 1, { signal: stop.signal });
    expect((await quiet()).reason).toBe(RESTART_INTERRUPTED);
    expect(modelPlaces.waiting("ollama")).toBe(1);
    expect(modelPlaces.inUse("ollama")).toBe(1);
    release();
    expect((await resume(client, { config })).status).toBe("succeeded");
    expect(stepExecs).toHaveLength(1);
    const got = await competitor;
    expect(got).toHaveProperty("place");
    if ("place" in got) got.place.release();
    expect(modelPlaces.inUse("ollama")).toBe(0);
  });

  it("takes the place of the surviving step at the resume, so no other run gets it", async () => {
    const client = startService();
    const config = await restartLocalStep(client);
    const done = resume(client, { config });
    expect(modelPlaces.tryTake("ollama", 1)).toBeUndefined();
    release();
    expect((await done).status).toBe("succeeded");
    expect(stepExecs).toHaveLength(1);
    expect(modelPlaces.inUse("ollama")).toBe(0);
  });

  it("keeps the place of the step that runs again when the sweep's answer about the old one comes late (#1669)", async () => {
    const client = startService();
    const config = await restartLocalStep(client);
    const oldStep = runJson().containerStep.requestId;
    await client.request({ op: "stop", runId: "rc1" });
    // the sweep gets the service's real answer ("gone") now, but sees it only after the run has resumed
    let answered = false;
    let deliver: () => void = () => {
      throw new Error("the service was not asked");
    };
    const delivery = new Promise<void>((done) => {
      deliver = done;
    });
    const late: ContainerClient = {
      request: async (req) => {
        const res = await client.request(req);
        answered = true;
        await delivery;
        return res;
      },
    };
    const sweep = releaseEndedReservations({ client: () => late, load: () => runJson(), isActive: () => false });
    await until("the answer", () => answered);
    rmSync(join(workspace(), "started"));
    const controller = new AbortController();
    const again = resume(client, { config, signal: controller.signal });
    await until("the agent again", () => existsSync(join(workspace(), "started")));
    controller.abort(RESTART_INTERRUPT);
    expect((await again).reason).toBe(RESTART_INTERRUPTED);
    expect(runJson().containerStep.requestId).not.toBe(oldStep);
    deliver();
    expect(await sweep).toEqual([]);
    expect(modelPlaces.inUse("ollama")).toBe(1);
    release();
  });

  it("does not wait behind its own reservation when the container is gone and the step runs again", async () => {
    const client = startService();
    const config = await restartLocalStep(client);
    await client.request({ op: "stop", runId: "rc1" });
    release();
    const stop = new AbortController();
    // a step that waits behind itself would never end: cancel it then, so the test fails on the status
    const onUpdate = (s: { modelWait?: unknown }) => {
      if (s.modelWait) stop.abort();
    };
    const done = await resume(client, { config, signal: stop.signal, onUpdate });
    expect(done.status).toBe("succeeded");
    expect(stepExecs).toHaveLength(2);
    expect(modelPlaces.inUse("ollama")).toBe(0);
  });
});

describe("a restart of the server (#1467)", () => {
  it("leaves the step running, records where its output stopped, and picks it up on resume without repeating anything", async () => {
    const client = startService();
    const first = await restartDuringStep(WAIT, client);
    expect(first.status).toBe("cancelled");
    expect(first.reason).toBe(RESTART_INTERRUPTED);
    // no cancel, no cancel file, no removal: the step and the container go on
    expect(requests.some((q) => q.op === "cancel")).toBe(false);
    expect(readdirSync(join(runsDir, "rc1", "container", "requests")).filter((f) => f.endsWith(".cancel"))).toEqual([]);
    expect(dockerOps()).toEqual(["run"]);
    expect(runBoxes()).toHaveLength(1);
    const kept = runJson().containerStep;
    expect(kept).toMatchObject({ stepId: "wait", stdoutBytes: "one\n".length, stderrBytes: 0 });
    expect(kept.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(stepLogs().join("")).not.toContain("two");
    expect(liveLog()).toMatch(/run container keeps running: step "wait"/);

    const before = requests.length;
    release();
    const done = await resume(client);
    expect(done.status).toBe("failed");
    expect(done.history.at(-1)?.error).toMatch(/3/); // Docker's exit code, from the step that the restart did not stop
    expect(stepExecs).toHaveLength(1); // no second `exec`
    expect(requests.slice(before).filter((q) => q.op === "exec")).toEqual([]);
    const [old, resumed] = stepLogs();
    expect(lines(old ?? "")).toContain("one");
    expect(lines(resumed ?? "")).toContain("two");
    expect(lines(resumed ?? "")).not.toContain("one"); // nothing before the restart is repeated
    expect(liveLog()).toMatch(/run container kept from before the restart: step "wait" went on in it/);
    expect(dockerOps()).toEqual(["run", "rm"]); // removed at the end, as for any run
    expect(runJson().containerStep).toBeUndefined();
  });

  it("drops the unfinished line at the restart and reads it whole after the resume", async () => {
    const client = startService();
    const controller = new AbortController();
    const first = go(PARTIAL, client, { signal: controller.signal });
    await until("the first line", () => stepLogs().some((t) => lines(t).includes("one")));
    // the step has written `partial`, which has no end of line yet (the relay copies it within a moment)
    const stdout = (): string => {
      const dir = [...runners.values()][0]!.results;
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "stdout")))
        .map((e) => readFileSync(join(dir, e.name, "stdout"), "utf8"))
        .join("");
    };
    await until("the partial line", () => stdout().includes("partial"));
    controller.abort(RESTART_INTERRUPT);
    const r = await first;
    expect(r.reason).toBe(RESTART_INTERRUPTED);
    expect(runJson().containerStep.stdoutBytes).toBe("one\n".length); // at the end of the last whole line
    expect(stepLogs().join("")).not.toContain("partial");
    release();
    await resume(client);
    const [, resumed] = stepLogs();
    expect(lines(resumed ?? "")).toContain("partial rest");
    expect(stepExecs).toHaveLength(1);
  });

  it("stops the step as before, and logs it, when the run cannot be saved at the restart", async () => {
    const client = startService();
    const first = await restartDuringStep(WAIT, client, {
      onUpdate: (s: { containerStep?: unknown }) => {
        if (s.containerStep) throw new Error("disk full");
      },
    });
    expect(first.status).toBe("cancelled");
    expect(first.reason).toBe(RESTART_INTERRUPTED);
    expect(liveLog()).toContain("disk full");
    expect(requests.some((q) => q.op === "cancel")).toBe(true);
    expect(mem.boxes.size).toBe(0); // the container is removed as for any other end
    expect(runJson().containerStep).toBeUndefined();
  });

  it("stops the step and removes the container when a person cancels (an abort without the restart reason)", async () => {
    const client = startService();
    const controller = new AbortController();
    const first = go(WAIT, client, { signal: controller.signal });
    await until("the first line", () => stepLogs().some((t) => lines(t).includes("one")));
    controller.abort();
    const r = await first;
    expect(r.status).toBe("cancelled");
    expect(requests.some((q) => q.op === "cancel")).toBe(true);
    expect(mem.boxes.size).toBe(0);
    expect(runJson().containerStep).toBeUndefined();
  });

  it("uses the exit code and the last output of a step that ended while the server was down", async () => {
    const client = startService();
    const first = await restartDuringStep(WAIT, client);
    const requestId = runJson().containerStep.requestId as string;
    release();
    await until("the step to finish", async () => {
      const r = await client.request({ op: "step", runId: "rc1", stepId: requestId });
      return r.ok && r.step?.state === "finished";
    });
    expect(first.status).toBe("cancelled");
    const done = await resume(client);
    expect(done.history.at(-1)?.error).toMatch(/3/);
    expect(stepExecs).toHaveLength(1);
    const [, resumed] = stepLogs();
    expect(lines(resumed ?? "")).toContain("two");
    expect(lines(resumed ?? "")).not.toContain("one");
  });

  it("runs the step again from its start in a new container when the container is gone, and says why", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    await client.request({ op: "stop", runId: "rc1" }); // someone removed the container
    release();
    const done = await resume(client);
    expect(liveLog()).toContain('the step "wait" runs again: the run container is gone');
    expect(stepExecs).toHaveLength(2);
    expect(done.history.at(-1)?.error).toMatch(/3/);
    const resumed = stepLogs().at(-1) ?? "";
    expect(lines(resumed)).toEqual(expect.arrayContaining(["one", "two"])); // all of it again, in the new attempt
    expect(runJson().containerStep).toBeUndefined();
  });

  it("runs the step again when the service does not know it", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    service.st.steps.clear();
    rmSync(join(data, "containers", "steps"), { recursive: true, force: true }); // a service that has no record of the step
    release();
    await resume(client);
    expect(liveLog()).toContain('the step "wait" runs again: the run container service does not know the step');
    expect(stepExecs).toHaveLength(2);
  });

  it("replaces the container when the run resumes at another step", async () => {
    const client = startService();
    await restartDuringStep(TWO_STEPS, client);
    release();
    await resume(client, { from: "first" });
    expect(liveLog()).toContain('the step "wait" runs again: the run resumes at another step');
    expect(dockerOps().slice(0, 4)).toEqual(["run", "rm", "run", "rm"]);
    expect(stepExecs).toHaveLength(4); // `first` and `wait` in the first container; both again in the second
  });

  it("reuses the step when one question to the service fails and the next is answered", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    let failed = false;
    const flaky: ContainerClient = {
      request: (req, o) => {
        if (req.op === "status" && !failed) {
          failed = true;
          return Promise.reject(new Error("no answer"));
        }
        return client.request(req, o);
      },
    };
    release();
    const done = await resume(flaky);
    expect(failed).toBe(true);
    expect(stepExecs).toHaveLength(1);
    expect(liveLog()).not.toMatch(/runs again/);
    expect(done.history.at(-1)?.error).toMatch(/3/);
  });

  it("leaves the container and the record alone when the service stays silent for the whole window, and picks the step up at the next resume", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    const silent: ContainerClient = { request: () => Promise.reject(new Error("no answer")) };
    const before = dockerOps().length;
    const failed = await resume(silent, { containerStart: { ...start, keptWait: { windowMs: 60, stepMs: 5 } } });
    // the run is interrupted as by a restart, so resume and the sweep still find the step
    expect(failed.status).toBe("failed");
    expect(failed.reason).toBe(RESTART_INTERRUPTED);
    expect(liveLog()).toMatch(/could not be looked up/);
    expect(dockerOps()).toHaveLength(before); // nothing was removed or started
    expect(runJson().containerStep).toMatchObject({ stepId: "wait" });
    expect(stepExecs).toHaveLength(1);
    // the service is back: the step that kept running is taken over, not run again
    release();
    const done = await resume(client);
    expect(stepExecs).toHaveLength(1);
    expect(liveLog()).not.toMatch(/runs again/);
    expect(done.history.at(-1)?.error).toMatch(/3/); // Docker's code of the one execution
    expect(runJson().containerStep).toBeUndefined();
  });

  it("resumes as before when run.json has no containerStep, or a malformed one", async () => {
    for (const bad of [undefined, { requestId: "nope", stepId: "wait", stdoutBytes: -1, stderrBytes: 0 }]) {
      const client = startService();
      const first = await restartDuringStep(WAIT, client);
      expect(first.reason).toBe(RESTART_INTERRUPTED);
      const file = join(runsDir, "rc1", "run.json");
      const json = JSON.parse(readFileSync(file, "utf8"));
      if (bad === undefined) delete json.containerStep;
      else json.containerStep = bad;
      writeFileSync(file, JSON.stringify(json));
      release();
      stepExecs.length = 0;
      const done = await resume(client);
      expect(done.history.at(-1)?.error).toMatch(/3/);
      expect(stepExecs).toHaveLength(1); // the old step was stopped with its container, and the step ran again once
      expect(runJson().containerStep).toBeUndefined();
      rmSync(join(runsDir, "rc1"), { recursive: true, force: true });
      for (const r of runners.values()) await r.stop();
      runners.clear();
      mem = memoryDocker();
      boxes.clear();
      rmSync(join(workspace(), "go"), { force: true });
    }
  });
});

describe("a resume that cannot pick up the kept step (#1618)", () => {
  let kc: FakeKeychain;
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(tmp, "home");
    kc = fakeKeychain();
    addCredential({ userId: "11111111-1111-4111-8111-111111111111", type: "token", name: "gh", secret: "fake-restart-token-0001" }, { ownerOk: () => true });
  });
  afterEach(() => {
    kc.remove();
    resetRedactCache();
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
  });

  const breakStore = (): void => {
    resetRedactCache();
    kc.fail("find");
  };
  const mendStore = (): void => {
    kc.fail();
    resetRedactCache();
  };
  /** What a resume that could not pick up the step leaves: an interrupted run with its container and record. */
  const expectKept = (failed: { status: string; reason?: string }): void => {
    expect(failed.status).toBe("failed");
    expect(failed.reason).toBe(RESTART_INTERRUPTED);
    expect(runJson().containerStep).toMatchObject({ stepId: "wait" });
    expect(dockerOps()).toEqual(["run"]);
    expect(requests.some((q) => q.op === "cancel")).toBe(false);
  };
  const expectPickedUp = async (client: ContainerClient): Promise<void> => {
    release();
    const done = await resume(client);
    // the interrupted attempt and the pickup: a resume that could not pick the step up records nothing
    expect(done.history.map((h) => h.id)).toEqual(["wait", "wait"]);
    expect(done.history.at(-1)?.error).toMatch(/3/);
    expect(stepExecs).toHaveLength(1);
    expect(dockerOps()).toEqual(["run", "rm"]);
    expect(runJson().containerStep).toBeUndefined();
  };

  it("keeps the local-model place of a step whose pickup failed after it claimed the place (#1657)", async () => {
    const client = startService();
    const config = await restartLocalStep(client);
    try {
      // the store fails inside the loop: the try has taken its place, and the step is not collected
      const failed = await resume(client, { config, stopBefore: () => (breakStore(), undefined) });
      expect(failed.reason).toBe(RESTART_INTERRUPTED);
      expect(runJson().containerStep).toMatchObject({ stepId: "code", place: "ollama" });
      expect(modelPlaces.tryTake("ollama", 1)).toBeUndefined();
      expect(modelPlaces.inUse("ollama")).toBe(1);
      mendStore();
      release();
      expect((await resume(client, { config })).status).toBe("succeeded");
      expect(modelPlaces.inUse("ollama")).toBe(0);
    } finally {
      releaseReservedPlace("rc1");
    }
  });

  it("keeps the step and its container when the stored credentials cannot be read at the resume", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    const kept = runJson().containerStep.requestId;
    breakStore();
    expectKept(await resume(client));
    expect(runJson().containerStep.requestId).toBe(kept); // the same step and output: nothing is started again
    mendStore();
    await expectPickedUp(client);
  });

  it("keeps them when a stop before the step ends the resume before the pickup (a gate, not a failure)", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    const failed = await resume(client, { stopBefore: (id: string) => (id === "wait" ? "stopped for the test" : undefined) });
    expect(failed.reason).toBe(RESTART_INTERRUPTED);
    expect(runJson().containerStep).toMatchObject({ stepId: "wait" });
    expect(dockerOps()).toEqual(["run"]);
    expect(liveLog()).toContain('could not be picked up (stopped for the test)');
    expect(stepExecs).toHaveLength(1);
    await expectPickedUp(client);
  });

  it("does not pause before the kept step for a waiting restart: it is picked up first (#1588)", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    release();
    const done = await resume(client, { stopBefore: () => RESTART_PAUSE });
    expect(done.history.map((h) => h.id)).toEqual(["wait", "wait"]);
    expect(done.pausedForUpdate).toBeUndefined();
    expect(stepExecs).toHaveLength(1);
    expect(liveLog()).not.toContain('paused before "wait"');
  });

  it("keeps the else switch of a step whose pickup failed, and does not count the switch again on the next pickup", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fake-openai-key-value");
    vi.stubEnv("CODEX_API_KEY", "");
    try {
      const config = ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"], cost_limits: false, router: { rules: [{ step: "^review$", model: "haiku", else: "codex" }] } });
      const prompt = "Check it. End with one line VERDICT: OK\nSAY VERDICT: OK\nMODEL haiku SAY looks fine\nRUN touch started; i=0; while [ ! -f go ] && [ $i -lt 400 ]; do sleep 0.02; i=$((i+1)); done";
      const yaml = JSON.stringify({ name: "review", workspace: "empty", steps: [{ id: "review", type: "claude", permission_mode: "plan", prompt }] });
      const client = startService();
      const controller = new AbortController();
      const first = go(yaml, client, { config, signal: controller.signal });
      await until("the else try", () => existsSync(join(workspace(), "started")));
      controller.abort(RESTART_INTERRUPT);
      expect((await first).reason).toBe(RESTART_INTERRUPTED);
      // the store fails inside the loop, after the try has saved its switch and before the kept step is collected
      const failed = await resume(client, { config, stopBefore: () => (breakStore(), undefined) });
      expect(failed.reason).toBe(RESTART_INTERRUPTED);
      expect(runJson().containerStep).toMatchObject({ stepId: "review" });
      expect(runJson().elseTry).toMatchObject({ step: "review", recorded: true }); // the switch was already counted
      mendStore();
      release();
      const done = await resume(client, { config });
      expect(done.status).toBe("succeeded");
      expect(done.history.at(-1)).toMatchObject({ ok: true, continuesSwitch: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps them when the store fails only after the run has reused its container", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    const failing: ContainerClient = {
      request: (req, o) => {
        if (req.op === "step") breakStore(); // asked after the run-start check, before the step
        return client.request(req, o);
      },
    };
    const failed = await resume(failing);
    expectKept(failed);
    expect(failed.history).toHaveLength(1); // only the interrupted attempt: the step is not recorded again
    mendStore();
    release();
    const done = await resume(client);
    expect(done.history.at(-1)?.error).toMatch(/3/);
    expect(stepExecs).toHaveLength(1);
    expect(dockerOps()).toEqual(["run", "rm"]);
  });

  it("keeps them when the policy refuses the step at step.before", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    // no rule of a shipped or own pack can deny a contained shell step here, so the policy's answer is replaced
    const at = RunPolicy.prototype.at;
    const spy = vi.spyOn(RunPolicy.prototype, "at").mockImplementation(function (this: RunPolicy, boundary, facts, step) {
      return boundary === "step.before" ? { decisions: [], denied: { reason: "denied by the test policy" } } : at.call(this, boundary, facts, step);
    });
    try {
      expectKept(await resume(client));
    } finally {
      spy.mockRestore();
    }
    expect(liveLog()).toContain("could not be picked up (denied by the test policy)");
    release();
    const done = await resume(client);
    expect(done.history.at(-1)?.error).toMatch(/3/);
    expect(stepExecs).toHaveLength(1);
  });

  it("keeps them when the bot token cannot be had at the start of the run", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    const config = ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"], bot: { gh_token_env: "SCF_TEST_UNSET_BOT_VAR" } });
    expectKept(await resume(client, { config }));
    expect(liveLog()).toContain("SCF_TEST_UNSET_BOT_VAR");
    release();
    const done = await resume(client);
    expect(done.history.at(-1)?.error).toMatch(/3/);
    expect(stepExecs).toHaveLength(1);
  });

  it("runs the step again when the container is gone by the next resume, and says why", async () => {
    const client = startService();
    await restartDuringStep(WAIT, client);
    breakStore();
    expectKept(await resume(client));
    await client.request({ op: "stop", runId: "rc1" }); // what the deadline of the container does
    mendStore();
    release();
    await resume(client);
    expect(liveLog()).toContain('the step "wait" runs again: the run container is gone');
    expect(stepExecs).toHaveLength(2);
  });

  it("records no timing for a claude step picked up after a restart: its output is read again, not as it happened (#1681)", async () => {
    const prompt = "TIMED\nWRITE a.txt x\nHOLD go\nSAY done";
    const yaml = JSON.stringify({ name: "look", workspace: "empty", steps: [{ id: "look", type: "claude", prompt }] });
    const client = startService();
    const controller = new AbortController();
    const first = go(yaml, client, { signal: controller.signal });
    await until("the step", () => existsSync(join(workspace(), "go.started")));
    controller.abort(RESTART_INTERRUPT);
    expect((await first).reason).toBe(RESTART_INTERRUPTED);
    release();
    const done = await resume(client);
    expect(done.status, done.reason).toBe("succeeded");
    expect(stepExecs).toHaveLength(1);
    // the replayed session did make its call: only the timing is left out
    expect(done.history.at(-1)!.tools?.calls).toBe(1);
    expect(done.history.at(-1)!.agentTime).toBeUndefined();
  });

  it("picks up a kept claude step when its AI account cannot be read", async () => {
    const prompt = "HOLD go\nSAY done";
    const yaml = JSON.stringify({ name: "look", workspace: "empty", steps: [{ id: "look", type: "claude", permission_mode: "plan", prompt }] });
    const client = startService();
    const controller = new AbortController();
    const first = go(yaml, client, { signal: controller.signal });
    await until("the step", () => existsSync(join(workspace(), "go.started")));
    controller.abort(RESTART_INTERRUPT);
    expect((await first).reason).toBe(RESTART_INTERRUPTED);
    writeFileSync(join(runsDir, "rc1", "run.json"), JSON.stringify({ ...runJson(), aiAccounts: { unreadable: true } }));
    release();
    const done = await resume(client);
    expect(done.status, done.reason).toBe("succeeded");
    expect(stepExecs).toHaveLength(1);
    expect(liveLog()).toContain(KEPT_SIGN_IN_LINE);
  });
});
