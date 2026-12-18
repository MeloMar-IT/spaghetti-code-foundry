// test-budget: the tests take about 4 s; the rest of the wall time is vitest transforming the engine's modules after a source change (8 to 25 s).
// Docker's file sharing stopped (#1572): the "all at once" check, the message, the held-back retry, and the chain from the real relay
// through the follower to the engine. The container service is a scripted client; the relay of the engine test is a few lines of script.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { MOUNTS } from "../src/containers/args.js";
import { DOCKER_SHARING_STOPPED, forgetRunHeartbeat, holdShellRetry, sharingStopped, watchRunHeartbeat, watchedRuns, type HoldAsk } from "../src/containers/heartbeats.js";
import type { ContainerRequest, ContainerResponse } from "../src/containers/requests.js";
import { RELAY_FAILED, followContainerStep, type ContainerClient, type StepContainer } from "../src/containers/run-steps.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { isTransientError } from "../src/agents/targets.js";
import { parseFlow } from "../src/flow/load.js";
import { runClaude } from "../src/steps/claude.js";
import { runCodex } from "../src/steps/codex.js";
import { relayStep } from "../tools/containers/step-runner.mjs";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docker-sharing-"));
});
afterEach(() => {
  for (const id of watchedRuns().keys()) forgetRunHeartbeat(id);
  rmSync(dir, { recursive: true, force: true });
});

const running: ContainerResponse = { ok: true, state: "running" };
const answering = (r: ContainerResponse = running): ContainerClient => ({ request: async () => r });
const throwing: ContainerClient = {
  request: async () => {
    throw new Error("no answer");
  },
};

/** A result folder with a heartbeat, and a way to write the next one. */
function box(name: string, beat: string | undefined = "1"): { dir: string; beat: (text: string) => void } {
  const results = join(dir, name);
  mkdirSync(results, { recursive: true });
  const write = (text: string): void => writeFileSync(join(results, "heartbeat"), text);
  if (beat !== undefined) write(beat);
  return { dir: results, beat: write };
}

/** A pause that does not wait: it runs `each` instead, with the number of the pause. */
function steps(each: (n: number) => void = () => undefined) {
  let n = 0;
  return async (_ms: number, signal?: AbortSignal): Promise<boolean> => {
    each(++n);
    return !signal?.aborted;
  };
}

describe("the check of the other run containers", () => {
  const ask = (client: ContainerClient, over: Partial<Parameters<typeof sharingStopped>[0]> = {}) => sharingStopped({ client, runId: "me", sampleMs: 8000, pause: steps(), ...over });

  it("is true when no other heartbeat changes, without asking the service", async () => {
    watchRunHeartbeat("me", box("me").dir);
    watchRunHeartbeat("a", box("a").dir);
    watchRunHeartbeat("b", box("b", undefined).dir);
    let asked = 0;
    const client: ContainerClient = { request: async () => (asked++, running) };
    let pauses = 0;
    expect(await ask(client, { pause: steps(() => pauses++) })).toBe(true);
    expect(asked).toBe(0);
    expect(pauses).toBe(8); // the whole window, in pauses of a second
  });

  it("is false when one other heartbeat changes late in the window", async () => {
    const b = box("b");
    watchRunHeartbeat("a", box("a").dir);
    watchRunHeartbeat("b", b.dir);
    expect(await ask(answering(), { pause: steps((n) => n === 7 && b.beat("2")) })).toBe(false);
  });

  it("asks the service when there is no other run; the run itself is not another one", async () => {
    watchRunHeartbeat("me", box("me").dir);
    expect(await ask(throwing)).toBe(true);
    expect(await ask(answering({ ok: false, error: "down" }))).toBe(true);
    expect(await ask(answering())).toBe(false);
  });

  it("does not count a run that ended normally while it was looked at", async () => {
    watchRunHeartbeat("a", box("a").dir);
    expect(await ask(answering(), { pause: steps((n) => n === 1 && forgetRunHeartbeat("a")) })).toBe(false);
  });

  it("still counts a run that was found stopped with the others and ended meanwhile", async () => {
    watchRunHeartbeat("first", box("first").dir);
    watchRunHeartbeat("second", box("second").dir);
    expect(await ask(answering(), { runId: "first" })).toBe(true);
    expect(await ask(answering(), { runId: "second", pause: steps((n) => n === 1 && forgetRunHeartbeat("first")) })).toBe(true);
  });

  it("is false when it is cancelled", async () => {
    const c = new AbortController();
    watchRunHeartbeat("a", box("a").dir);
    expect(await ask(throwing, { signal: c.signal, pause: steps(() => c.abort()) })).toBe(false);
  });

  it("forgets a run", () => {
    watchRunHeartbeat("a", dir);
    forgetRunHeartbeat("a");
    expect(watchedRuns().has("a")).toBe(false);
  });
});

describe("the follower after a failed relay", () => {
  const ID = "a".repeat(32);
  const service = (state: "running" | "exited"): ContainerClient => ({
    request: async (req) => (req.op === "step" ? { ok: true, step: { state: "running" } } : { ok: true, state }),
  });
  const follower = (client: ContainerClient, pollMs: StepContainer["pollMs"] = {}) =>
    followContainerStep({ runId: "me", runDir: dir, requestsDir: dir, resultsDir: box("me").dir, roots: [], relayScript: "", client, commands: "keep", pollMs: { step: 5, status: 600_000, lost: 600_000, final: 5, stale: 0, sample: 20, ...pollMs } }, ID);

  it("says sharing when the others are stale too", async () => {
    watchRunHeartbeat("a", box("a").dir);
    expect(await follower(service("running")).result(RELAY_FAILED)).toEqual({ code: RELAY_FAILED, sharing: true });
  });

  it("keeps today's result when its own heartbeat is fresh", async () => {
    watchRunHeartbeat("a", box("a").dir);
    expect(await follower(service("running"), { stale: 600_000 }).result(RELAY_FAILED)).toEqual({ code: RELAY_FAILED });
  });

  it("keeps today's result when an end marker said why", async () => {
    watchRunHeartbeat("a", box("a").dir);
    const f = follower(service("exited"), { status: 0 });
    await f.done;
    expect(await f.result(RELAY_FAILED)).toEqual({ code: RELAY_FAILED });
  });

  it("keeps today's result for another relay code", async () => {
    watchRunHeartbeat("a", box("a").dir);
    expect(await follower(service("running")).result(1)).toEqual({ code: 1 });
  });
});

describe("the held-back retry", () => {
  let clock: number;
  let log: string[];
  const hold = (client: ContainerClient, resultsDir: string, over: Partial<HoldAsk> = {}) => {
    clock = 0;
    log = [];
    return holdShellRetry({ client, runId: "me", resultsDir, log: (l) => log.push(l), step: "test", retry: { attempt: 1, of: 2 }, waitMs: 100, everyMs: 10, now: () => clock, pause: steps(() => (clock += 10)), ...over });
  };

  it("retries once the service answers and the heartbeat goes on", async () => {
    const b = box("me");
    let n = 0;
    const client: ContainerClient = {
      request: async () => {
        if (++n <= 2) throw new Error("down");
        b.beat(String(n + 1));
        return running;
      },
    };
    expect(await hold(client, b.dir)).toBe("retry");
    expect(n).toBe(4);
    expect(log[0]).toContain("waiting for Docker to answer again before retry 1 of 2");
    expect(log[1]).toContain("trying again now");
  });

  it("does not retry for a heartbeat that changed once and then stopped", async () => {
    const b = box("me");
    let n = 0;
    const client: ContainerClient = {
      request: async () => {
        if (++n === 2) b.beat("2");
        return running;
      },
    };
    expect(await hold(client, b.dir)).toBe("fail");
    expect(log.at(-1)).toContain(DOCKER_SHARING_STOPPED);
  });

  it("does not retry when there is no heartbeat file", async () => {
    expect(await hold(answering(), box("me", undefined).dir)).toBe("fail");
  });

  it("gives up after the wait when the service never answers", async () => {
    let n = 0;
    const client: ContainerClient = {
      request: async () => {
        n++;
        throw new Error("down");
      },
    };
    expect(await hold(client, box("me").dir)).toBe("fail");
    expect(n).toBe(10);
  });

  it("gives up at once when the run container is gone", async () => {
    let n = 0;
    const client: ContainerClient = { request: async () => (n++, { ok: true, state: "absent" }) };
    expect(await hold(client, box("me").dir)).toBe("fail");
    expect(n).toBe(1);
    expect(log.at(-1)).toContain("the run container is gone");
  });

  it("is cancelled by the signal", async () => {
    const c = new AbortController();
    expect(await hold(throwing, box("me").dir, { signal: c.signal, pause: steps(() => c.abort()) })).toBe("cancelled");
  });
});

describe("the real relay and the follower", () => {
  it("says sharing when the relay gives up on a silent heartbeat after the step ended with no reason", async () => {
    // the relay's own forced failure: the cancel that the kill starts ends the step, the follower writes its end marker with no reason
    const ID = "b".repeat(32);
    const requests = box("chain-requests", undefined).dir;
    const results = box("chain-results").dir;
    writeFileSync(join(requests, `${ID}.json`), "{}");
    let cancelled = false;
    const client: ContainerClient = {
      request: async (req: ContainerRequest): Promise<ContainerResponse> => {
        if (req.op === "cancel") cancelled = true;
        if (req.op === "step") return { ok: true, step: cancelled ? { state: "finished", code: 137 } : { state: "running" } };
        if (req.op === "status") throw new Error("no answer");
        return { ok: true };
      },
    };
    const f = followContainerStep({ runId: "me", runDir: dir, requestsDir: requests, resultsDir: results, roots: [], relayScript: "", client, commands: "keep", pollMs: { step: 5, status: 600_000, lost: 600_000, final: 5, stale: 0, sample: 20 } }, ID);
    const relay = relayStep({ requestsDir: requests, resultsDir: results, id: ID, stdout: new PassThrough(), stderr: new PassThrough(), takeMs: 40, staleMs: 20, pollMs: 5, cancelWaitMs: 60_000 });
    f.stop();
    expect(await f.done).toEqual({ code: 137 });
    expect(await relay).toBe(RELAY_FAILED);
    expect(await f.result(RELAY_FAILED)).toEqual({ code: RELAY_FAILED, sharing: true });
  });
});

/** A relay that fails (125) for the first `fail` times it follows a marked step, and copies nothing. */
function fakeRelay(fail: number): string {
    const folder = join(dir, "tools", "containers");
    mkdirSync(folder, { recursive: true });
    const script = join(folder, "step-runner.mjs");
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const [, , , requests, , id] = process.argv;
if (readFileSync(requests + "/" + id + ".json", "utf8").includes("MARK")) {
  const count = new URL("./count", import.meta.url);
  appendFileSync(count, "x");
  if (readFileSync(count, "utf8").length <= ${fail}) process.exit(125);
}
`,
    );
    return script;
}

describe("an agent step", () => {
  const container = (): StepContainer => {
    const relayScript = fakeRelay(1);
    return { runId: "me", runDir: dir, requestsDir: box("requests").dir, resultsDir: box("me").dir, roots: [{ host: dir, target: MOUNTS.workspace.target }], relayScript, client: { request: async (req) => (req.op === "step" ? { ok: true, step: { state: "running" } } : req.op === "status" ? { ok: false, error: "down" } : { ok: true }) }, commands: "keep", pollMs: { step: 5, status: 600_000, stale: 0 } };
  };

  it("of Claude fails with the fixed message", async () => {
    const r = await runClaude({ claudeBin: "claude", prompt: "MARK", cwd: dir, logFile: join(dir, "c.log"), container: container() });
    expect(r).toMatchObject({ ok: false, error: DOCKER_SHARING_STOPPED });
    expect(readFileSync(join(dir, "c.log"), "utf8")).toContain(`! ${DOCKER_SHARING_STOPPED}`);
  });

  it("of Codex fails with the fixed message", async () => {
    const r = await runCodex({ codexBin: "codex", prompt: "MARK", cwd: dir, sandbox: "read-only", logFile: join(dir, "x.log"), container: container() });
    expect(r).toMatchObject({ ok: false, error: DOCKER_SHARING_STOPPED });
  });

  it("does not read the message as a brief outage", () => {
    expect(isTransientError(DOCKER_SHARING_STOPPED, "")).toBe(false);
  });
});

describe("a shell step of a run, through the engine", () => {
  const FLOW = `
name: sharing
workspace: empty
steps:
  - {id: work, type: shell, run: 'echo MARK'}
`;

  /**
   * The fake container service. `status` fails while `st.down` is above zero (once the step ran); each status is shown to `onStatus`.
   * `failing`: the first executions of the step whose relay fails (the relay script decides that) and whose step stays running.
   */
  function service(failing: number, onStatus?: (n: number) => void) {
    const seen = { work: 0, statuses: 0, downExecs: [] as number[], backExecs: [] as number[] };
    const st = { up: false, beat: 0, results: "", requests: "", down: Number.MAX_SAFE_INTEGER, resumed: false };
    const marked = new Map<string, number>();
    const client: ContainerClient = {
      request: async (req: ContainerRequest): Promise<ContainerResponse> => {
        if (req.op === "start") {
          st.up = true;
          const exchange = join(dir, "runs", req.runId, "container");
          st.results = join(exchange, "results");
          st.requests = join(exchange, "requests");
          writeFileSync(join(st.results, "ready"), JSON.stringify({ protocol: 3 }));
          writeFileSync(join(st.results, "heartbeat"), String(++st.beat));
          return { ok: true };
        }
        if (req.op === "stop") st.up = false;
        if (req.op === "exec" && readFileSync(join(st.requests, `${req.stepId}.json`), "utf8").includes("MARK")) marked.set(req.stepId, ++seen.work);
        if (req.op === "step") {
          const n = marked.get(req.stepId);
          return { ok: true, step: n !== undefined && n <= failing ? { state: "running" } : { state: "finished", code: 0 } };
        }
        if (req.op !== "status") return { ok: true };
        if (!st.up) return { ok: true, state: "absent" };
        if (seen.work === 0) return running;
        seen.statuses++;
        onStatus?.(seen.statuses);
        if (st.down > 0) {
          st.down--;
          if (st.resumed) seen.downExecs.push(seen.work);
          throw new Error("no answer");
        }
        if (st.resumed && seen.backExecs.length === 0) seen.backExecs.push(seen.work);
        writeFileSync(join(st.results, "heartbeat"), String(++st.beat));
        return running;
      },
    };
    return { client, seen, st };
  }

  const options = (client: ContainerClient, hold: number) => ({
    runsDir: join(dir, "runs"),
    config: ConfigSchema.parse({ containers: { runs: "on", image: "example.invalid/scf:1" }, protected_branches: ["main"] }),
    containerClient: client,
    containerStart: { readyMs: 5000, toolsDir: join(dir, "tools"), commands: "keep" as const, waits: { step: 5, status: 600_000, lost: 600_000, stale: 0, every: 5, hold } },
  });
  const go = (client: ContainerClient, hold: number, signal?: AbortSignal) => {
    mkdirSync(join(dir, "repo"), { recursive: true });
    return runFlow(parseFlow(FLOW), { task: "t", repo: join(dir, "repo"), runId: "sharing1", signal, ...options(client, hold) });
  };
  const liveLog = () => readFileSync(join(dir, "runs", "sharing1", "live.log"), "utf8");
  const runJson = () => JSON.parse(readFileSync(join(dir, "runs", "sharing1", "run.json"), "utf8"));

  beforeEach(() => {
    resetSandboxCache(false);
    vi.stubEnv("FACTORY_SHELL_FAILURE_RETRIES", "2"); // the tests' own default is no retry
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSandboxCache();
  });

  it("runs again only after Docker is back", async () => {
    fakeRelay(1);
    const { client, seen, st } = service(1);
    st.down = 3;
    const summary = await go(client, 60_000);
    expect(summary.status).toBe("succeeded");
    expect(seen.work).toBe(2);
    expect(liveLog()).toContain("before retry 1 of 2");
    expect(watchedRuns().size).toBe(0);
  });

  it("fails with the message and is not run again when Docker stays away", async () => {
    fakeRelay(9);
    const { client, seen } = service(9);
    const summary = await go(client, 30);
    expect(summary.status).toBe("failed");
    expect(summary.history.at(-1)?.error).toBe(DOCKER_SHARING_STOPPED);
    expect(seen.work).toBe(1);
    expect(runJson().shellRetry).toBeUndefined();
    expect(runJson().dockerHold).toBeUndefined();
  });

  it("a restart during the hold: the step does not run before Docker answers, then runs exactly once", async () => {
    fakeRelay(1);
    const stop = new AbortController();
    const { client, seen, st } = service(1, (n) => {
      if (!st.resumed && n === 2) stop.abort(); // the first hold is cut short
    });
    const first = await go(client, 60_000, stop.signal);
    expect(first.status).toBe("cancelled");
    expect(seen.work).toBe(1);
    expect(runJson().shellRetry).toEqual({ step: "work", tries: 1 });
    expect(runJson().dockerHold).toMatchObject({ step: "work" });

    // the resume: Docker is down for three more questions, then it answers
    st.resumed = true;
    st.down = 3;
    const second = await resumeRun({ runId: "sharing1", ...options(client, 60_000) });
    expect(second.status).toBe("succeeded");
    expect(seen.downExecs).toEqual([1, 1, 1]); // no run while Docker was down
    expect(seen.backExecs).toEqual([1]); // the first answer came before the one run
    expect(seen.work).toBe(2);
    expect(liveLog()).toContain("trying again now");
  });
});
