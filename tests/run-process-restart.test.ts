// runProcess with a container, at a restart of the server (#1467): the detach (what is flushed and recorded) and the attach (no new
// request, no `exec`). The container service is a stand-in; the step runner and the relay are the real ones.
// test-budget: each case starts the real step runner and relay and waits on real timers (the heavy-wait case holds a place for 2.2 s on purpose, so the wait is not counted against the 2 s step limit); the file runs about 17 s alone, and longer on a busy machine.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeavySlots } from "../src/containers/heavy-steps.js";
import type { ContainerRequest, ContainerResponse } from "../src/containers/requests.js";
import type { StepKeeper } from "../src/containers/kept-steps.js";
import type { ContainerClient, StepContainer } from "../src/containers/run-steps.js";
import { makeRedactor } from "../src/credentials/redact.js";
import type { KeptContainerStep } from "../src/engine/state.js";
import { runProcess, type ProcessMeter } from "../src/steps/process.js";
import { cancelStep, runStep, startStepRunner } from "../tools/containers/step-runner.mjs";

let tmp: string;
let stop: (() => Promise<void>) | undefined;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-process-restart-"));
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

const REASON = "restart";

function boxOf() {
  const workspace = join(tmp, "workspace");
  const requestsDir = join(tmp, "container", "requests");
  const resultsDir = join(tmp, "container", "results");
  for (const d of [workspace, requestsDir, resultsDir]) mkdirSync(d, { recursive: true });
  const runner = startStepRunner({ requestsDir, resultsDir, heartbeatMs: 50 });
  const opts = { requestsDir, resultsDir, pollMs: 10, killGraceMs: 200, secretsDir: "", hostPath: (p: string) => (p === "/work" || p.startsWith("/work/") ? workspace + p.slice(5) : p) };
  const svc = { requests: [] as ContainerRequest[], finished: new Map<string, number>(), controllers: new Set<AbortController>(), running: new Set<Promise<unknown>>() };
  const client: ContainerClient = {
    request: async (req): Promise<ContainerResponse> => {
      svc.requests.push(req);
      switch (req.op) {
        case "exec": {
          const controller = new AbortController();
          svc.controllers.add(controller);
          const step = (runStep({ ...opts, id: req.stepId, signal: controller.signal }) as Promise<number>).then((code) => svc.finished.set(req.stepId, code));
          svc.running.add(step);
          return { ok: true };
        }
        case "step": {
          const code = svc.finished.get(req.stepId);
          return { ok: true, step: code === undefined ? { state: "running" } : { state: "finished", code } };
        }
        case "status":
          return { ok: true, state: "running" };
        case "cancel":
          await cancelStep(resultsDir, req.stepId, 500);
          return { ok: true };
        default:
          return { ok: false, error: "not used here" };
      }
    },
  };
  stop = async () => {
    for (const c of svc.controllers) c.abort();
    await Promise.allSettled([...svc.running]);
    await runner.stop();
  };
  const keeper = (over: Partial<StepKeeper> = {}) => {
    const kept: Omit<KeptContainerStep, "stepId">[] = [];
    const k: StepKeeper = { current: () => "s", keeps: (r) => r === REASON, take: () => undefined, kept: (rec) => (kept.push(rec), true), ...over };
    return { k, kept };
  };
  const container = (restart: StepKeeper): StepContainer => ({
    runId: "r1",
    runDir: tmp,
    requestsDir,
    resultsDir,
    roots: [{ host: workspace, target: "/work" }],
    relayScript: resolve("tools/containers/step-runner.mjs"),
    client,
    pollMs: { step: 10, status: 20, lost: 3000, final: 200 },
    commands: "keep",
    restart,
  });
  return { workspace, requestsDir, svc, keeper, container, log: join(tmp, "step.log") };
}

const SCRIPT = 'echo up; printf partial; i=0; while [ ! -f go ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; echo " rest"; exit 4';

describe("a container step at a restart of the server (#1467)", () => {
  it("detaches: flushes the log to the last line, records those bytes, stops nothing, and drops the held line", async () => {
    const { workspace, requestsDir, svc, keeper, container, log } = boxOf();
    const { k, kept } = keeper();
    const controller = new AbortController();
    const r = await runProcess("/bin/sh", ["-c", SCRIPT], {
      container: container(k),
      cwd: workspace,
      env: {},
      logFile: log,
      signal: controller.signal,
      redactor: makeRedactor([]),
      onLine: () => controller.abort(REASON),
    });
    expect(r.aborted).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ stdoutBytes: "up\n".length, stderrBytes: 0 });
    expect(kept[0]?.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(readFileSync(log, "utf8")).toBe("up\n"); // the held `partial` is neither written nor saved
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(false);
    expect(readdirSync(requestsDir).filter((f) => f.endsWith(".cancel"))).toEqual([]);
    expect(svc.finished.size).toBe(0); // the step goes on
  });

  it("attaches: no new request, no `exec`, only the output after the offsets, and Docker's code", async () => {
    const { workspace, requestsDir, svc, keeper, container, log } = boxOf();
    const first = keeper();
    const controller = new AbortController();
    await runProcess("/bin/sh", ["-c", SCRIPT], { container: container(first.k), cwd: workspace, env: {}, logFile: log, signal: controller.signal, redactor: makeRedactor([]), onLine: () => controller.abort(REASON) });
    const rec = first.kept[0]!;
    const execs = svc.requests.filter((q) => q.op === "exec").length;
    expect(execs).toBe(1);
    writeFileSync(join(workspace, "go"), "");
    const before = readdirSync(requestsDir).filter((f) => f.endsWith(".json"));
    const second = keeper({ take: () => ({ ...rec, stepId: "s" }) });
    const logAgain = join(tmp, "step2.log");
    const lines: string[] = [];
    const texts: string[] = [];
    const r = await runProcess("/bin/sh", ["-c", "this is not run"], { container: container(second.k), cwd: workspace, env: {}, logFile: logAgain, redactor: makeRedactor([]), onLine: (l) => lines.push(l), onText: (s, t) => texts.push(`${s}:${t}`) });
    expect(r.exitCode).toBe(4); // Docker's code from the step that the restart did not stop
    // the parsers and collectors see the earlier output again (it is not in the new log), so the result is the whole step's
    expect(lines).toEqual(["up", "partial rest"]);
    expect(texts[0]).toBe("stdout:up\n");
    expect(svc.requests.filter((q) => q.op === "exec")).toHaveLength(execs); // no second exec
    expect(readdirSync(requestsDir).filter((f) => f.endsWith(".json"))).toEqual(before); // no new request file
    const text = readFileSync(logAgain, "utf8");
    expect(text.split("\n")).toContain("partial rest"); // read whole after the restart
    expect(text.split("\n")).not.toContain("up");
    expect(text.startsWith("↻")).toBe(true);
    expect(r.stdout).toBe("up\npartial rest\n");
  });

  it("says in the log when the earlier output cannot be read again, and still takes Docker's code", async () => {
    const { workspace, keeper, container, log } = boxOf();
    const first = keeper();
    const controller = new AbortController();
    await runProcess("/bin/sh", ["-c", SCRIPT], { container: container(first.k), cwd: workspace, env: {}, logFile: log, signal: controller.signal, redactor: makeRedactor([]), onLine: () => controller.abort(REASON) });
    const rec = first.kept[0]!;
    rmSync(join(tmp, "container", "results", rec.requestId, "stdout")); // the earlier output is gone
    writeFileSync(join(workspace, "go"), "");
    const second = keeper({ take: () => ({ ...rec, stepId: "s" }) });
    const logAgain = join(tmp, "step3.log");
    const r = await runProcess("/bin/sh", ["-c", "not run"], { container: container(second.k), cwd: workspace, env: {}, logFile: logAgain, redactor: makeRedactor([]) });
    expect(readFileSync(logAgain, "utf8")).toContain("! the earlier stdout of this step could not be read again");
    expect(r.exitCode).not.toBeNull(); // the relay cannot copy a file that is gone either: the step fails, it does not hang
  });

  it("stops the step as before when the run cannot be saved (kept says false)", async () => {
    const { workspace, svc, keeper, container, log } = boxOf();
    const { k } = keeper({ kept: () => false });
    const controller = new AbortController();
    const r = await runProcess("/bin/sh", ["-c", SCRIPT], { container: container(k), cwd: workspace, env: {}, logFile: log, signal: controller.signal, redactor: makeRedactor([]), onLine: () => controller.abort(REASON) });
    expect(r.aborted).toBe(true);
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(true);
    expect(r.exitCode).toBe(143);
  });

  it("does not sample the memory of a container step and marks the meter (#1433)", async () => {
    const { workspace, keeper, container, log } = boxOf();
    const { k } = keeper({ kept: () => false });
    const meter: ProcessMeter = {};
    let called = false;
    await runProcess("/bin/sh", ["-c", "echo hi"], {
      container: container(k),
      cwd: workspace,
      env: {},
      logFile: log,
      redactor: makeRedactor([]),
      meter,
      timeoutMs: 30_000,
      memory: { firstMs: 1, everyMs: 1, table: async () => { called = true; return []; } },
    });
    expect(called).toBe(false);
    expect(meter.memoryUnmeasured).toBe(true);
    expect(meter.peakRssKb).toBeUndefined();
    expect(meter.ms).toBeDefined();
  });

  it("does not sample the docker client of a step either (memoryUnavailable), and keeps sampling other steps", async () => {
    const d = mkdtempSync(join(tmpdir(), "mem-na-"));
    try {
      // the host process is sampled: its first reading ends the child (no fixed wait; the table call is the event)
      const stop = new AbortController();
      let sampled = false;
      const on: ProcessMeter = {};
      await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        cwd: d,
        logFile: join(d, "b.log"),
        meter: on,
        timeoutMs: 30_000,
        signal: stop.signal,
        memory: { firstMs: 1, everyMs: 1, table: async () => { sampled = true; stop.abort(); return []; } },
      });
      expect(sampled).toBe(true);
      expect(on.memoryUnmeasured).toBeUndefined();
      // the docker client is not sampled
      let called = false;
      const off: ProcessMeter = {};
      await runProcess("/bin/sh", ["-c", "echo hi"], { cwd: d, logFile: join(d, "a.log"), meter: off, memoryUnavailable: true, timeoutMs: 30_000, memory: { firstMs: 1, everyMs: 1, table: async () => { called = true; return []; } } });
      expect(off.memoryUnmeasured).toBe(true);
      expect(called).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("stops the step as before for an abort that is not the restart", async () => {
    const { workspace, svc, keeper, container, log } = boxOf();
    const { k, kept } = keeper();
    const controller = new AbortController();
    const r = await runProcess("/bin/sh", ["-c", SCRIPT], { container: container(k), cwd: workspace, env: {}, logFile: log, signal: controller.signal, redactor: makeRedactor([]), onLine: () => controller.abort("cancelled by user") });
    expect(r.exitCode).toBe(143);
    expect(kept).toEqual([]);
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(true);
    expect(existsSync(log)).toBe(true);
  });

  it("counts only what is in the log when the filter holds a very long line (the flush at 70,000 characters)", async () => {
    const { workspace, svc, keeper, container, log } = boxOf();
    const { k, kept } = keeper();
    const controller = new AbortController();
    let seen = 0;
    // the wait is bounded (about 6 s): a failing test ends the step instead of waiting for a release that never comes
    await runProcess("/bin/sh", ["-c", "head -c 90000 /dev/zero | tr '\\0' a; i=0; while [ ! -f go ] && [ $i -lt 300 ]; do sleep 0.02; i=$((i+1)); done"], {
      container: container(k),
      cwd: workspace,
      env: {},
      logFile: log,
      signal: controller.signal,
      redactor: makeRedactor([]),
      onText: (_stream, text) => {
        seen += text.length;
        // the filter releases its first 53,617 characters when it holds 70,000: the abort comes right after that flush, the line has not ended
        if (seen >= 50_000) controller.abort(REASON);
      },
    });
    const inLog = statSync(log).size; // no secret here: the log holds the raw bytes
    expect(inLog).toBeGreaterThan(0);
    expect(kept[0]?.stdoutBytes).toBe(inLog); // what the log has, and no more: the held text is read again after the restart
    expect(kept[0]?.stdoutBytes).toBeLessThan(90_000);
    expect(svc.requests.some((q) => q.op === "cancel")).toBe(false);
  });

  it("does not count half of a character that is split across chunks while the other stream's line arrives", async () => {
    const { workspace, keeper, container, log } = boxOf();
    const { k, kept } = keeper();
    const controller = new AbortController();
    // the euro sign comes as two chunks of stdout, with a line of stderr between them; then an "ok" line of stdout
    await runProcess("/bin/sh", ["-c", "printf '\\342'; sleep 0.1; echo err >&2; sleep 0.1; printf '\\202\\254'; echo ok; i=0; while [ ! -f go ] && [ $i -lt 300 ]; do sleep 0.02; i=$((i+1)); done"], {
      container: container(k),
      cwd: workspace,
      env: {},
      logFile: log,
      signal: controller.signal,
      redactor: makeRedactor([]),
      onText: (() => {
        let out = "";
        let err = "";
        return (stream: string, text: string) => {
          if (stream === "stdout") out += text;
          else err += text;
          if (out.includes("ok") && err.includes("err")) controller.abort(REASON);
        };
      })(),
    });
    expect(kept[0]).toMatchObject({ stdoutBytes: Buffer.byteLength("€ok\n"), stderrBytes: Buffer.byteLength("err\n") });
    expect(readFileSync(log, "utf8").split("\n")).toEqual(expect.arrayContaining(["€ok", "err"]));
  });

  it("counts bytes per stream: only complete lines, from the offsets of an earlier attempt", async () => {
    const { workspace, keeper, container, log } = boxOf();
    const { k, kept } = keeper();
    const controller = new AbortController();
    await runProcess("/bin/sh", ["-c", "echo out1; echo err1 >&2; echo out2; i=0; while [ ! -f go ] && [ $i -lt 300 ]; do sleep 0.02; i=$((i+1)); done"], {
      container: container(k),
      cwd: workspace,
      env: {},
      logFile: log,
      signal: controller.signal,
      redactor: makeRedactor([]),
      // the lines of the two streams arrive apart: wait for both
      onText: (() => {
        let seen = "";
        return (_s: string, t: string) => {
          seen += t;
          if (seen.includes("out2") && seen.includes("err1")) controller.abort(REASON);
        };
      })(),
    });
    expect(kept[0]).toMatchObject({ stdoutBytes: "out1\nout2\n".length, stderrBytes: "err1\n".length });
    expect(readFileSync(log, "utf8").split("\n").sort((a, b) => a.localeCompare(b))).toEqual(["", "err1", "out1", "out2"]);
  });
});

describe("a heavy container step waits for a place (#1571)", () => {
  const jsons = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".json"));
  const base = (b: ReturnType<typeof boxOf>, over: Partial<Parameters<typeof runProcess>[2]> = {}) => ({ container: b.container(b.keeper().k), cwd: b.workspace, env: {}, logFile: b.log, redactor: makeRedactor([]), ...over });
  const logHas = (file: string, text: string) => existsSync(file) && readFileSync(file, "utf8").includes(text);

  it("writes no request until a place is free, does not count the wait against the time limit, and gives the place back", async () => {
    const b = boxOf();
    const slots = new HeavySlots();
    const held = slots.takeNow();
    const run = runProcess("/bin/sh", ["-c", "echo hi"], { ...base(b, { timeoutMs: 2_000 }), heavy: { slots, limit: 1 } });
    await vi.waitFor(() => expect(logHas(b.log, "waiting for a place")).toBe(true));
    expect(jsons(b.requestsDir)).toEqual([]);
    await new Promise((r) => setTimeout(r, 2_200)); // longer than the step's time limit (which leaves room for the relay to run "echo hi" on a busy machine)
    held.release();
    const r = await run;
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(b.log, "utf8")).toContain("▶ a place is free");
    expect(slots.inUse()).toBe(0);
  });

  it("ends the wait on cancel without a request", async () => {
    const b = boxOf();
    const slots = new HeavySlots();
    const held = slots.takeNow();
    const c = new AbortController();
    const run = runProcess("/bin/sh", ["-c", "echo hi"], { ...base(b, { signal: c.signal }), heavy: { slots, limit: 1 } });
    await vi.waitFor(() => expect(logHas(b.log, "waiting for a place")).toBe(true));
    c.abort();
    const r = await run;
    expect(r.aborted).toBe(true);
    expect(jsons(b.requestsDir)).toEqual([]);
    expect(slots.inUse()).toBe(1);
    held.release();
  });

  it("gives the place back at the time limit, and the step queued behind it goes on", async () => {
    const b = boxOf();
    const slots = new HeavySlots();
    const first = runProcess("/bin/sh", ["-c", "sleep 30"], { ...base(b, { timeoutMs: 300 }), heavy: { slots, limit: 1 } });
    await vi.waitFor(() => expect(slots.inUse()).toBe(1));
    const second = runProcess("/bin/sh", ["-c", "exit 0"], { ...base(b, { logFile: join(tmp, "second.log") }), heavy: { slots, limit: 1 } });
    expect((await first).timedOut).toBe(true);
    expect((await second).exitCode).toBe(0);
    expect(slots.inUse()).toBe(0);
  });

  it("gives the place back when the step is cancelled while it runs", async () => {
    const b = boxOf();
    const slots = new HeavySlots();
    const c = new AbortController();
    const run = runProcess("/bin/sh", ["-c", "sleep 30"], { ...base(b, { signal: c.signal }), heavy: { slots, limit: 1 } });
    await vi.waitFor(() => expect(jsons(b.requestsDir).length).toBe(1));
    c.abort();
    expect((await run).aborted).toBe(true);
    expect(slots.inUse()).toBe(0);
  });

  it("a detached step gives its place back, and a kept step takes one without waiting", async () => {
    const b = boxOf();
    const slots = new HeavySlots();
    const first = b.keeper();
    const controller = new AbortController();
    await runProcess("/bin/sh", ["-c", SCRIPT], { ...base(b, { container: b.container(first.k), signal: controller.signal, onLine: () => controller.abort(REASON) }), heavy: { slots, limit: 1 } });
    expect(first.kept).toHaveLength(1);
    expect(slots.inUse()).toBe(0);
    writeFileSync(join(b.workspace, "go"), "");
    const block = slots.takeNow(); // every place is taken
    const second = b.keeper({ take: () => ({ ...first.kept[0]!, stepId: "s" }) });
    const again = join(tmp, "again.log");
    const r = await runProcess("/bin/sh", ["-c", "not run"], { ...base(b, { container: b.container(second.k), logFile: again }), heavy: { slots, limit: 1 } });
    expect(r.exitCode).toBe(4);
    expect(logHas(again, "waiting for a place")).toBe(false);
    expect(slots.inUse()).toBe(1);
    block.release();
  });
});
