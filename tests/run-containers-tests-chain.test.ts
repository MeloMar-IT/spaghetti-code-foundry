// The chain behind "Runs failed in a row" (postmortem #1530, issue #1531): a story-like run in a run container goes through the real
// engine, the real container service (handleRequest) over an in-memory docker, the real step runner (runStep, started from the fake
// docker's `exec … step`) and the real file exchange, with the test command line of the built-in flows: test-lanes.mjs → test-env →
// test-slot. test-slot exited with "cannot record the test run in /scf/files/slot-waits/…" because that folder did not exist in the
// container (#1522, fixed with a unit test only). Fake: the agent (tests/fixtures/fake-claude.mjs), the docker, and the test command
// (written by the fake agent). The monitor half (failed runs → incident → postmortem → gap stories) is in failed-runs-chain.test.ts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import { type DockerExec, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";
import { engineHooksDir } from "../src/engine/guards.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { cancelStep, runStep, startStepRunner } from "../tools/containers/step-runner.mjs";
import { INSTALL, memoryDocker, nameOfRef, type MemoryDocker } from "./containers-helpers.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const FIXTURES = resolve("tests/fixtures");
const TEST_IMAGE = "example.invalid/scf:1";
/** The test command line of the built-in flows' test steps (scripts/build-flows.mjs, RUN_TESTS). */
const LANES_FRAGMENT = 'test-lanes.mjs" "{{run.dir}}" "{{run.dir}}/../../test-slots"';

let tmp: string;
let data: string;
let runsDir: string;
let repo: string;
let mem: MemoryDocker;
let runners: Map<string, { stop(): Promise<void> }>;
let boxes: Map<string, { opts: Record<string, unknown>; inside: [string, string][]; results: string; controllers: Set<AbortController>; running: Set<Promise<number>> }>;
let filesSource: string;
let blockWaits: boolean;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-run-tests-chain-")));
  data = join(tmp, "data");
  runsDir = join(data, "runs");
  repo = join(tmp, "repo");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(repo);
  runners = new Map();
  boxes = new Map();
  filesSource = "";
  blockWaits = false;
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

const escapeRe = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const isString = (v: unknown): v is string => typeof v === "string";
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

/**
 * The fake docker stands in for the container's mounts: a real container sees /scf/files, /scf/tools and /tmp/scf-test-slots in the
 * arguments and the environment of a step. Here they are replaced by the folders mounted there, so nothing is written to the real /scf.
 */
function toHost(file: string, maps: [string, string][]): void {
  const req: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof req !== "object" || req === null || !("args" in req) || !("env" in req)) throw new Error("the step request has no args and env");
  const args: unknown = req.args;
  const env: unknown = req.env;
  if (!isStrings(args)) throw new Error("the step request has no list of arguments");
  if (typeof env !== "object" || env === null || !Object.values(env).every(isString)) throw new Error("the step request has no environment of strings");
  const sorted = [...maps].sort((a, b) => b[0].length - a[0].length);
  const rewrite = new RegExp(`(${sorted.map(([t]) => escapeRe(t)).join("|")})(?![\\w-])`, "g");
  const one = (s: string): string => (s.startsWith(FIXTURES) ? s : s.replace(rewrite, (m) => sorted.find(([t]) => t === m)?.[1] ?? m));
  req.args = args.map((a) => one(a));
  req.env = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, one(v)]));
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
      box.controllers.delete(controller);
      return { code, stdout: "", stderr: "", timedOut: false };
    }
    if (args[0] === "run" && res.code === 0) {
      mkdirSync(join(tmp, `secrets-${name}`), { recursive: true });
      const maps: [string, string][] = ["/work", "/scf/tools", "/scf/hooks"].map((t) => [t, mountSource(args, t)]);
      const results = mountSource(args, "/scf/results");
      filesSource = mountSource(args, "/scf/files");
      // the broken case: a plain file where the folder `slot-waits` belongs, so the container cannot make slot-waits/<step>
      const blocker = join(filesSource, "slot-waits");
      if (blockWaits && blocker.startsWith(tmp) && !existsSync(blocker)) writeFileSync(blocker, "not a folder");
      const hostPath = (p: string) => {
        // the fake CLIs are files of this checkout, which may itself be at /work (tests inside a run container)
        if (p.startsWith(`${FIXTURES}/`)) return p;
        const hit = maps.find(([t]) => p === t || p.startsWith(`${t}/`));
        return hit ? hit[1] + p.slice(hit[0].length) : p;
      };
      const requestsDir = mountSource(args, "/scf/requests");
      const inside: [string, string][] = [
        ["/scf/files", filesSource],
        ["/scf/tools", mountSource(args, "/scf/tools")],
        ["/scf/hooks", mountSource(args, "/scf/hooks")],
        ["/tmp/scf-test-slots", join(tmp, "box-test-slots")],
        ["/tmp/scf-tested", join(tmp, "box-tested")],
      ];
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
      const box = { opts, inside, results, controllers: new Set<AbortController>(), running: new Set<Promise<number>>() };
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

const TESTS_RUN =
  'FACTORY_TEST_SLOT_KIND=full node "$FACTORY_TOOLS/test-lanes.mjs" "{{run.dir}}" "{{run.dir}}/../../test-slots" "$FACTORY_VAR_TEST_CMD" > "{{run.dir}}/tests.log" 2>&1; code=$?; cat "{{run.dir}}/tests.log"; echo "recorded: $(cat "$FACTORY_TEST_SLOT_WAIT_DIR/test-runs" 2>/dev/null)"; exit "$code"';
// the test command is the fake agent's file; the limits and the silence watchdog are off, so the case stays fast
const FLOW = `
name: tests-chain
workspace: empty
vars:
  test_cmd: "sh run-tests.sh"
  test_lanes: "no"
  test_silence_minutes: "0"
  test_limit_small_sec: "0"
  test_limit_medium_sec: "0"
  test_limit_large_sec: "0"
steps:
  - {id: code, type: claude, prompt: "WRITE run-tests.sh echo 3 passed; touch ran.marker"}
  - id: tests
    type: shell
    run: '${TESTS_RUN}'
  - {id: report, type: shell, run: 'grep -q "3 passed" "{{run.dir}}/tests.log" && echo "report: the tests passed"'}
`;

const go = () =>
  runFlow(parseFlow(FLOW), { task: "t", repo, runsDir, claudeBin, codexBin, runId: "rc1", config: conf(), containerClient: startService(), containerStart: { readyMs: 5000, pollMs: 10, commands: "keep" as const } });
const cpus = (): string[] => mem.calls.filter((c) => c[0] === "update").map((c) => c[c.indexOf("--cpus") + 1]!);
const ops = (): string[] => mem.calls.filter((c) => c[0] === "run" || c[0] === "rm").map((c) => c[0]!);

describe("a story's test step in a run container (#1531)", () => {
  it("runs the real test-lanes, test-env and test-slot; the run goes on to its last step", async () => {
    resetSandboxCache(false);
    const s = await go();
    expect(s.history.map((h) => h.id)).toEqual(["code", "tests", "report"]);
    const out = s.history[1]!.output;
    expect(out).toContain("3 passed");
    expect(out).toContain("test lanes: off");
    expect(out).toContain("recorded: full");
    expect(out).not.toContain("cannot record");
    expect(s.status).toBe("succeeded");
    expect(s.history[2]!.output).toContain("report: the tests passed");
    // the fake runner ran in the step's folder, and tests.log came back to the server through the file exchange
    expect(existsSync(join(runsDir, "rc1", "workspace", "ran.marker"))).toBe(true);
    expect(readFileSync(join(runsDir, "rc1", "tests.log"), "utf8")).toContain("3 passed");
    expect(cpus()).toEqual(["4", "2"]);
    expect([ops()[0], ops().at(-1), mem.boxes.size]).toEqual(["run", "rm", 0]); // the container (and its proxy) are removed
    expect(existsSync(join(runsDir, "rc1", "container"))).toBe(false);
  }, 30000);

  it("fails the run at the test step when the wait folder cannot be made in the container; the test command never runs", async () => {
    resetSandboxCache(false);
    blockWaits = true; // the fake docker puts a plain file where the folder `slot-waits` belongs, in the mounted files folder only
    const s = await go();
    expect(filesSource.startsWith(tmp)).toBe(true);
    expect(s.status).toBe("failed");
    const last = s.history.at(-1)!;
    expect(last.id).toBe("tests");
    expect(last.ok).toBe(false);
    expect(last.output).toContain("test-slot: cannot record the test run");
    expect(last.output).toContain("not running");
    expect(existsSync(join(runsDir, "rc1", "workspace", "ran.marker"))).toBe(false);
    expect(s.history.some((h) => h.id === "report")).toBe(false);
    expect(cpus()).toEqual(["4", "2"]);
    expect([ops()[0], ops().at(-1), mem.boxes.size]).toEqual(["run", "rm", 0]); // the container (and its proxy) are removed
  }, 30000);

  it("uses the test command line of the built-in flows", () => {
    expect(TESTS_RUN).toContain(LANES_FRAGMENT);
    expect(readFileSync("scripts/build-flows.mjs", "utf8")).toContain(LANES_FRAGMENT);
    expect(readFileSync("flows/issue-gitflow.yaml", "utf8")).toContain(LANES_FRAGMENT);
  });
});
