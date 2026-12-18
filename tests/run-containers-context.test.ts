// The context files of an agent step in a run container (#1574), through the real engine, the real container service over an
// in-memory docker and the real step runner. Fake: the agent (tests/fixtures/fake-claude.mjs) and the docker. The details are unit
// tests (containers-context-files, context-index-step); this is the wiring, with the failure and the restart.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { serializeContextBundle } from "../src/context/bundle.js";
import { writeContextBundle } from "../src/context/store.js";
import { contextSourceId } from "../src/context/uri.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { RESTART_INTERRUPT } from "../src/engine/running.js";
import { sha256Hex } from "../src/evidence/identity.js";
import { parseFlow } from "../src/flow/load.js";
import { cancelStep, runStep, startStepRunner } from "../tools/containers/step-runner.mjs";
import { INSTALL, memoryDocker, nameOfRef, type MemoryDocker } from "./containers-helpers.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const FIXTURES = resolve("tests/fixtures");
const TEST_IMAGE = "example.invalid/scf:1";
const URI = "issue:12";
const ID = contextSourceId(URI);
const TEXT = "# #12: Add a button\nISSUE-BODY\n";

let tmp: string;
let data: string;
let runsDir: string;
let mem: MemoryDocker;
let runners: (() => Promise<void>)[];
let boxes: Map<string, { opts: Record<string, unknown>; inside: [string, string][]; results: string; controllers: Set<AbortController>; running: Set<Promise<number>> }>;
/** The step requests as the server wrote them, before the fake docker rewrites the paths. */
let requests: { args: string[]; stdin: string }[];
/** What happens to the source file after the bundle is written. */
let spoil: (file: string) => void;

beforeEach(() => {
  resetSandboxCache(false);
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-run-context-")));
  data = join(tmp, "data");
  runsDir = join(data, "runs");
  mkdirSync(runsDir, { recursive: true });
  runners = [];
  boxes = new Map();
  requests = [];
  spoil = () => undefined;
  mem = memoryDocker();
});
afterEach(async () => {
  for (const stop of runners) await stop();
  resetSandboxCache();
  rmSync(tmp, { recursive: true, force: true });
});

const runDir = () => join(runsDir, "rc1");
const source = () => join(runDir(), "context", ID);

/** The bundle that a `pull_ticket` step would have made. */
function makeBundle(): void {
  const bundle = {
    version: 1 as const,
    runId: "20260131-120000-abc",
    createdAt: "2026-01-31T12:00:00.000Z",
    repository: { repository: "acme/shop", commit: "a".repeat(40) },
    budget: { maxSources: 20, maxSourceBytes: 1000, maxTotalBytes: 10_000 },
    policies: [],
    sources: [
      {
        id: ID,
        kind: "issue" as const,
        uri: URI,
        revision: { version: "v1" },
        content: { path: `context/${ID}`, sha256: sha256Hex(TEXT), bytes: Buffer.byteLength(TEXT) },
        owners: [],
        classification: "internal" as const,
        retrievedAt: "2026-01-31T11:59:00.000Z",
        freshness: { maxAgeSeconds: null },
        selection: { reason: "task" as const },
        consumers: ["planner" as const, "coder" as const],
      },
    ],
    omitted: [],
  };
  serializeContextBundle(bundle); // fails here, not in the run, when the shape is wrong
  writeContextBundle(runDir(), bundle, new Map([[`context/${ID}`, Buffer.from(TEXT)]]));
  spoil(source());
}

const mountSource = (args: string[], target: string): string => {
  const spec = args.filter((_, i) => args[i - 1] === "--mount").find((m) => m.includes(`target=${target}`)) ?? "";
  return /source=([^,]+)/.exec(spec)?.[1] ?? "";
};

/** A real container sees /scf/... in the request; here those paths are replaced by the folders mounted there. */
function toHost(file: string, maps: [string, string][]): void {
  const req = JSON.parse(readFileSync(file, "utf8")) as { args: string[]; stdin: string; env: Record<string, string> };
  requests.push({ args: [...req.args], stdin: req.stdin });
  const one = (s: string): string => (s.startsWith(FIXTURES) ? s : maps.reduce((t, [inside, host]) => t.replaceAll(inside, host), s));
  req.args = req.args.map(one);
  req.stdin = one(req.stdin);
  req.env = Object.fromEntries(Object.entries(req.env).map(([k, v]) => [k, one(v)]));
  writeFileSync(file, JSON.stringify(req));
}

/** The in-memory docker, but a `run` also starts the step runner on the folders it mounts. */
function runnerDocker(): DockerExec {
  return async (args, timeoutMs, signal, input) => {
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
      toHost(join(String(box.opts.requestsDir), `${id}.json`), box.inside);
      const controller = new AbortController();
      box.controllers.add(controller);
      const done = runStep({ ...box.opts, id, signal: controller.signal }) as Promise<number>;
      box.running.add(done);
      const code = await done;
      return { code, stdout: "", stderr: "", timedOut: false };
    }
    if (args[0] === "run" && res.code === 0 && args.includes("--mount") && mountSource(args, "/scf/requests")) {
      makeBundle();
      mkdirSync(join(tmp, `secrets-${name}`), { recursive: true });
      const maps: [string, string][] = ["/work", "/scf/tools", "/scf/hooks"].map((t) => [t, mountSource(args, t)]);
      const results = mountSource(args, "/scf/results");
      const requestsDir = mountSource(args, "/scf/requests");
      const hostPath = (p: string) => {
        if (p.startsWith(`${FIXTURES}/`)) return p;
        const hit = maps.find(([t]) => p === t || p.startsWith(`${t}/`));
        return hit ? hit[1] + p.slice(hit[0].length) : p;
      };
      const r = startStepRunner({ requestsDir, resultsDir: results, heartbeatMs: 50 });
      const opts = {
        requestsDir,
        resultsDir: results,
        pollMs: 10,
        killGraceMs: 200,
        hostPath,
        secretsDir: join(tmp, `secrets-${name}`),
        hostEnv: (env: Record<string, string>) => ({ ...env, PATH: `${dirname(process.execPath)}:${env.PATH ?? ""}` }),
      };
      const inside: [string, string][] = [
        ["/scf/requests", requestsDir],
        ["/scf/files", mountSource(args, "/scf/files")],
        ["/scf/tools", mountSource(args, "/scf/tools")],
        ["/scf/hooks", mountSource(args, "/scf/hooks")],
      ];
      const box = { opts, inside, results, controllers: new Set<AbortController>(), running: new Set<Promise<number>>() };
      boxes.set(name, box);
      runners.push(async () => {
        for (const c of box.controllers) c.abort();
        await Promise.allSettled([...box.running]);
        await r.stop();
      });
    }
    return res;
  };
}

const conf = (): Config => ConfigSchema.parse({ containers: { runs: "on", image: TEST_IMAGE }, protected_branches: ["main"] });

function startService(): ContainerClient {
  const o: ServiceOptions = {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir,
    hooksDir: engineHooksDir(),
    installId: INSTALL,
    config: () => ({ image: TEST_IMAGE, memory_mb: 2048, cpus: 2, test_cpus: 4, max_minutes: 120, runs: "on", allowed_images: [] }),
    docker: runnerDocker(),
    log: () => undefined,
    uid: 501,
    gid: 20,
  };
  const st = newServiceState();
  return { request: async (req) => handleRequest(JSON.stringify(req), o, st) };
}

const flow = (hold = "") =>
  parseFlow(`
name: context-in-container
workspace: empty
steps:
  - id: code
    type: claude
    prompt: |
      {{context.index}}
      ${hold}
      READ ${source()}
`);
const options = (client: ContainerClient) => ({ runsDir, claudeBin, codexBin, config: conf(), containerClient: client, containerStart: { readyMs: 5000, pollMs: 10, commands: "keep" as const } });
const go = (client = startService(), more: { hold?: string; signal?: AbortSignal } = {}) =>
  runFlow(flow(more.hold), { task: "t", repo: tmp, runId: "rc1", ...options(client), ...(more.signal ? { signal: more.signal } : {}) });
const execs = () => mem.calls.filter((c) => c[0] === "exec" && c.includes("step"));

describe("the context files of an agent step in a run container (#1574)", () => {
  it("gives the agent a read-only copy, and names it in the prompt and the rules", async () => {
    const s = await go();
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.output).toContain(`read ok ${join(runDir(), "container", "requests", "context", ID)} ${Buffer.byteLength(TEXT)}`);
    expect(requests[0]!.stdin).toContain(`/scf/requests/context/${ID}`);
    expect(requests[0]!.stdin).not.toContain("/scf/files/context/");
    expect(requests[0]!.args.join(" ")).toContain("Read(//scf/requests/context/**)");
    const mounts = mem.calls.find((c) => c[0] === "run" && c.join(" ").includes("target=/scf/requests"))!;
    expect(mounts.find((a) => a.includes("target=/scf/requests"))).toMatch(/,readonly$/);
    expect(readFileSync(source(), "utf8")).toBe(TEXT);
  }, 30000);

  it.each([
    ["deleted", (f: string) => rmSync(f)],
    ["of another size", (f: string) => writeFileSync(f, "short")],
  ])("fails the step, without starting it, when the source is %s", async (_name, how) => {
    spoil = how;
    const s = await go();
    expect(s.status).toBe("failed");
    expect(s.history.at(-1)!.output).toBe(`CONTEXT_UNUSABLE container-copy: the context file ${ID} could not be given to the run container; the step did not start`);
    expect(execs()).toHaveLength(0);
    expect(mem.boxes.size).toBe(0);
  }, 30000);

  it("picks up a step after a restart without copying again", async () => {
    const gate = join(tmp, "go");
    const client = startService();
    const stop = new AbortController();
    const first = go(client, { hold: `HOLD ${gate}`, signal: stop.signal });
    await vi.waitFor(() => expect(existsSync(`${gate}.started`)).toBe(true), { timeout: 15_000, interval: 20 });
    stop.abort(RESTART_INTERRUPT);
    await first;
    const copy = join(runDir(), "container", "requests", "context", ID);
    expect(readFileSync(copy, "utf8")).toBe(TEXT);
    rmSync(source()); // a new copy would fail
    writeFileSync(gate, "");
    const s = await resumeRun({ runId: "rc1", ...options(client) });
    expect(s.status).toBe("succeeded");
    expect(execs()).toHaveLength(1);
  }, 30000);
});
