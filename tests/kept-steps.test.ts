// A step of a run container that goes on through a restart of the server (#1467): the record, the keeper and the check on resume.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { keptPickup, keptStepEnded, keptStepGone, keptStepUncollected, keptStepWaitsLine, replayKeptOutput, runStepKeeper, validKeptStep } from "../src/containers/kept-steps.js";
import { ConfigSchema } from "../src/config.js";
import { makeRedactor } from "../src/credentials/redact.js";
import { takeKeptStep } from "../src/steps/process.js";
import type { ContainerClient } from "../src/containers/run-steps.js";
import type { ContainerRequest, ContainerResponse } from "../src/containers/requests.js";
import type { KeptContainerStep } from "../src/engine/state.js";
import { RESTART_INTERRUPT } from "../src/engine/running.js";

const REQUEST = "0123456789abcdef0123456789abcdef";
const good: KeptContainerStep = { requestId: REQUEST, stepId: "build", stdoutBytes: 12, stderrBytes: 0 };

describe("validKeptStep", () => {
  it("accepts a good record", () => {
    expect(validKeptStep(good)).toBe(true);
    expect(validKeptStep({ ...good, stdoutBytes: 0 })).toBe(true);
  });

  const long = `l${"x".repeat(99)}`;

  it.each(["ollama", "my_local-2", long])("accepts the provider name %s", (place) => {
    expect(validKeptStep({ ...good, place })).toBe(true);
  });

  it.each(["", "Ollama", "1abc", "a b", 5])("rejects the provider name %j", (place) => {
    expect(validKeptStep({ ...good, place })).toBe(false);
  });

  it("keeps a long provider name the config allows through a save and a load (#1657)", () => {
    const config = ConfigSchema.parse({ providers: { [long]: { kind: "ollama" } } });
    expect(Object.keys(config.providers)).toContain(long);
    const summary: { containerStep?: KeptContainerStep } = {};
    let saved = "";
    const keeper = runStepKeeper(summary, { current: () => "build", place: () => long, save: () => void (saved = JSON.stringify(summary)), restartReason: RESTART_INTERRUPT });
    expect(keeper.kept({ requestId: REQUEST, stdoutBytes: 1, stderrBytes: 0 })).toBe(true);
    const loaded = (JSON.parse(saved) as { containerStep: KeptContainerStep }).containerStep;
    expect(validKeptStep(loaded)).toBe(true);
    expect(loaded.place).toBe(long);
  });

  it.each([
    ["a request id that is not 32 hex characters", { ...good, requestId: "abc" }],
    ["an upper-case request id", { ...good, requestId: REQUEST.toUpperCase() }],
    ["an empty step id", { ...good, stepId: "" }],
    ["a step id that is too long", { ...good, stepId: "x".repeat(201) }],
    ["a negative byte count", { ...good, stdoutBytes: -1 }],
    ["a fractional byte count", { ...good, stderrBytes: 1.5 }],
    ["a byte count that is not safe", { ...good, stdoutBytes: 2 ** 60 }],
    ["a missing field", { requestId: REQUEST, stepId: "build", stdoutBytes: 1 }],
    ["a string for a byte count", { ...good, stdoutBytes: "1" }],
    ["null", null],
    ["a list", [good]],
  ])("rejects %s", (_what, value) => {
    expect(validKeptStep(value)).toBe(false);
  });
});

describe("keptStepEnded (#1657 review)", () => {
  /** A container service that answers `status` with `state` and `step` with `step`; `fail` makes the questions fail. */
  const service = (o: { state?: "running" | "absent"; step?: "running" | "finished"; fail?: boolean; stepRefused?: boolean }): ContainerClient => ({
    request: (req) => {
      if (o.fail) return Promise.reject(new Error("no answer"));
      if (req.op === "status") return Promise.resolve({ ok: true, state: o.state ?? "running" } as ContainerResponse);
      return Promise.resolve(o.stepRefused ? ({ ok: false, error: "unknown step" } as ContainerResponse) : ({ ok: true, step: { state: o.step ?? "running" } } as ContainerResponse));
    },
  });
  const ask = (client: ContainerClient) => keptStepEnded(client, "rc1", good);

  it("is true when the step finished in a container that runs", async () => {
    expect(await ask(service({ step: "finished" }))).toBe(true);
  });

  it("is true when the container is gone", async () => {
    expect(await ask(service({ state: "absent" }))).toBe(true);
  });

  it.each([
    ["the step still runs", service({ step: "running" })],
    ["the service does not know the step", service({ stepRefused: true, step: "finished" })],
    ["the question fails", service({ fail: true })],
  ])("is false while %s", async (_what, client) => {
    expect(await ask(client)).toBe(false);
  });
});

describe("runStepKeeper", () => {
  const make = (over: { current?: string | undefined; save?: () => void } = {}) => {
    const summary: { containerStep?: KeptContainerStep } = {};
    const state = { current: "current" in over ? over.current : "build" };
    const logs: string[] = [];
    const keeper = runStepKeeper(summary, { current: () => state.current, save: over.save ?? (() => undefined), restartReason: RESTART_INTERRUPT, log: (l) => logs.push(l) });
    return { summary, state, keeper, logs };
  };

  it("keeps a step only for the restart reason, and only while a top-level step runs", () => {
    const { keeper, state } = make();
    expect(keeper.keeps(RESTART_INTERRUPT)).toBe(true);
    expect(keeper.keeps("cancelled by user")).toBe(false);
    expect(keeper.keeps(undefined)).toBe(false);
    state.current = undefined;
    expect(keeper.keeps(RESTART_INTERRUPT)).toBe(false);
  });

  it("kept() records the step and saves; false when the save throws, with nothing left in the run", () => {
    const ok = make();
    expect(ok.keeper.kept({ requestId: REQUEST, stdoutBytes: 4, stderrBytes: 0 })).toBe(true);
    expect(ok.summary.containerStep).toEqual({ requestId: REQUEST, stepId: "build", stdoutBytes: 4, stderrBytes: 0 });
    const bad = make({
      save: () => {
        throw new Error("disk full");
      },
    });
    expect(bad.keeper.kept({ requestId: REQUEST, stdoutBytes: 4, stderrBytes: 0 })).toBe(false);
    expect(bad.summary.containerStep).toBeUndefined();
    expect(bad.logs.join("\n")).toContain("disk full");
    const none = make({ current: undefined });
    expect(none.keeper.kept({ requestId: REQUEST, stdoutBytes: 4, stderrBytes: 0 })).toBe(false);
  });

  it("take() gives the record once, and only for the step that runs now; it clears the field either way", () => {
    const hit = make();
    hit.summary.containerStep = good;
    expect(hit.keeper.take()).toEqual(good);
    expect(hit.summary.containerStep).toBeUndefined();
    expect(hit.keeper.take()).toBeUndefined();
    const other = make({ current: "other" });
    other.summary.containerStep = good;
    expect(other.keeper.take()).toBeUndefined();
    expect(other.summary.containerStep).toBeUndefined();
  });
});

describe("a kept step that was not picked up (#1618)", () => {
  const o = { top: true, inContainer: true, aborted: false };

  it("is uncollected only for the top-level step of a container run that the record names, without an abort", () => {
    const summary = { containerStep: good };
    expect(keptStepUncollected(summary, "build", o)).toBe(true);
    expect(keptStepUncollected(summary, "other", o)).toBe(false);
    expect(keptStepUncollected(summary, null, o)).toBe(false);
    expect(keptStepUncollected({}, "build", o)).toBe(false);
    expect(keptStepUncollected(summary, "build", { ...o, top: false })).toBe(false);
    expect(keptStepUncollected(summary, "build", { ...o, inContainer: false })).toBe(false);
    expect(keptStepUncollected(summary, "build", { ...o, aborted: true })).toBe(false);
  });

  it("is a pickup try only with a container, the current step and its record", () => {
    const engine = { container: {}, keptStepId: "build", summary: { containerStep: good } };
    expect(keptPickup(engine, "build")).toBe(true);
    expect(keptPickup({ ...engine, container: undefined }, "build")).toBe(false);
    expect(keptPickup({ ...engine, keptStepId: undefined }, "build")).toBe(false);
    expect(keptPickup({ ...engine, summary: {} }, "build")).toBe(false);
    expect(keptPickup(engine, "other")).toBe(false);
  });

  it("names the step and only the first line of the reason, cut to 200 characters", () => {
    const line = keptStepWaitsLine("build", `  ${"x".repeat(300)}\nsecond line`);
    expect(line).toContain('the step "build"');
    expect(line).toContain(`(${"x".repeat(200)});`);
    expect(line).not.toContain("second line");
  });

  const make = () => {
    const summary: { containerStep?: KeptContainerStep } = { containerStep: good };
    const restart = runStepKeeper(summary, { current: () => "build", save: () => undefined, restartReason: RESTART_INTERRUPT });
    return { summary, container: { restart } as never };
  };
  const broken = () => {
    throw new Error("cannot read the store");
  };

  it("leaves the record when the redaction read throws, and rethrows", () => {
    const { summary, container } = make();
    expect(() => takeKeptStep({ container }, broken)).toThrow("cannot read the store");
    expect(summary.containerStep).toEqual(good);
  });

  it("takes the record once the redaction is ready, or the caller brought its own redactor", () => {
    const ready = make();
    expect(takeKeptStep({ container: ready.container }, () => undefined)).toEqual(good);
    expect(ready.summary.containerStep).toBeUndefined();
    const own = make();
    expect(takeKeptStep({ container: own.container, redactor: makeRedactor([]) }, broken)).toEqual(good);
    expect(takeKeptStep({}, broken)).toBeUndefined();
  });
});

describe("keptStepGone", () => {
  const fast = { windowMs: 150, stepMs: 5 };
  /** A client that answers from a script: one entry per call of an op; the last entry repeats. */
  const scripted = (answers: { status?: (ContainerResponse | "throw")[]; step?: (ContainerResponse | "throw")[] }) => {
    const seen: ContainerRequest[] = [];
    const used = { status: 0, step: 0 };
    const client: ContainerClient = {
      request: (req) => {
        seen.push(req);
        const key = req.op === "status" ? "status" : "step";
        const list = answers[key] ?? [];
        const a = list[Math.min(used[key]++, list.length - 1)];
        return a === "throw" || a === undefined ? Promise.reject(new Error("no answer")) : Promise.resolve(a);
      },
    };
    return { client, seen };
  };
  const running: ContainerResponse = { ok: true, state: "running" };
  const knows: ContainerResponse = { ok: true, step: { state: "running" } };

  it("is reusable when the container runs and the service knows the step (running or finished)", async () => {
    const { client, seen } = scripted({ status: [running], step: [knows] });
    expect(await keptStepGone(client, "r1", good, "build", undefined, fast)).toBeUndefined();
    expect(seen.find((r) => r.op === "step")).toEqual({ op: "step", runId: "r1", stepId: REQUEST });
    const done = scripted({ status: [running], step: [{ ok: true, step: { state: "finished", code: 3 } }] });
    expect(await keptStepGone(done.client, "r1", good, "build", undefined, fast)).toBeUndefined();
  });

  it("says another step when the run resumes elsewhere, without asking the service", async () => {
    const { client, seen } = scripted({ status: [running], step: [knows] });
    expect(await keptStepGone(client, "r1", good, "other", undefined, fast)).toEqual({ why: "the run resumes at another step" });
    expect(seen).toEqual([]);
  });

  it("is gone when the container is absent or exited, and does not retry a confirmed answer", async () => {
    const absent = scripted({ status: [{ ok: true, state: "absent" }] });
    expect(await keptStepGone(absent.client, "r1", good, "build", undefined, { windowMs: 60_000, stepMs: 1 })).toEqual({ why: "the run container is gone" });
    expect(absent.seen).toHaveLength(1);
    const exited = scripted({ status: [{ ok: true, state: "exited", exitCode: 0 }] });
    expect(await keptStepGone(exited.client, "r1", good, "build", undefined, fast)).toEqual({ why: "the run container is gone" });
  });

  it("is gone when the service does not know the step", async () => {
    const { client } = scripted({ status: [running], step: [{ ok: false, error: "no such step" }] });
    expect(await keptStepGone(client, "r1", good, "build", undefined, { windowMs: 60_000, stepMs: 1 })).toEqual({ why: "the run container service does not know the step" });
  });

  it("asks again after a failed or refused question, and reuses the step when the next answer is good", async () => {
    const failedStatus = scripted({ status: ["throw", running], step: [knows] });
    expect(await keptStepGone(failedStatus.client, "r1", good, "build", undefined, fast)).toBeUndefined();
    const failedStep = scripted({ status: [running], step: ["throw", knows] });
    expect(await keptStepGone(failedStep.client, "r1", good, "build", undefined, fast)).toBeUndefined();
    const refusedStatus = scripted({ status: [{ ok: false, error: "docker failed" }, running], step: [knows] });
    expect(await keptStepGone(refusedStatus.client, "r1", good, "build", undefined, fast)).toBeUndefined();
  });

  it("is unknown, not gone, when the window is over and nothing was confirmed (#1467)", async () => {
    const { client, seen } = scripted({ status: ["throw"] });
    expect(await keptStepGone(client, "r1", good, "build", undefined, fast)).toEqual({ why: "the run container service did not answer", unknown: true });
    expect(seen.length).toBeGreaterThan(1);
    // the status answers, then the step question fails to the end of the window: still unknown
    const half = scripted({ status: [running], step: ["throw"] });
    expect((await keptStepGone(half.client, "r1", good, "build", undefined, fast))?.unknown).toBe(true);
    // a service that answers "running" for no step at all: the step is not confirmed either way
    const none = scripted({ status: [running], step: [{ ok: true }] });
    expect((await keptStepGone(none.client, "r1", good, "build", undefined, fast))?.unknown).toBe(true);
  });

  it("stops asking when the run is stopped meanwhile", async () => {
    const controller = new AbortController();
    const client: ContainerClient = {
      request: () => {
        controller.abort();
        return Promise.reject(new Error("no answer"));
      },
    };
    expect(await keptStepGone(client, "r1", good, "build", controller.signal, { windowMs: 60_000, stepMs: 1 })).toEqual({ why: "the run was stopped", unknown: true });
  });
});

describe("replayKeptOutput", () => {
  const withResults = (fn: (dir: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "kept-replay-"));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const read = (dir: string, bytes: number): { ok: boolean; text: string } => {
    const chunks: Buffer[] = [];
    const ok = replayKeptOutput(dir, REQUEST, "stdout", bytes, (c) => chunks.push(c));
    return { ok, text: Buffer.concat(chunks).toString("utf8") };
  };

  it("gives the first bytes of the file only, in chunks of at most 64 KB", () =>
    withResults((dir) => {
      mkdirSync(join(dir, REQUEST));
      writeFileSync(join(dir, REQUEST, "stdout"), "a".repeat(150_000) + "tail");
      const chunks: number[] = [];
      expect(replayKeptOutput(dir, REQUEST, "stdout", 150_000, (c) => chunks.push(c.length))).toBe(true);
      expect(chunks).toEqual([65_536, 65_536, 18_928]);
      expect(read(dir, 3)).toEqual({ ok: true, text: "aaa" });
      expect(read(dir, 0)).toEqual({ ok: true, text: "" });
    }));

  it("reads nothing, and says so, for a missing file, a short file or a link", () =>
    withResults((dir) => {
      expect(read(dir, 5).ok).toBe(false); // no folder
      mkdirSync(join(dir, REQUEST));
      expect(read(dir, 5).ok).toBe(false); // no file
      writeFileSync(join(dir, REQUEST, "stdout"), "abc");
      expect(read(dir, 5)).toEqual({ ok: false, text: "" }); // shorter than the record says
      writeFileSync(join(dir, "other"), "secret-free text");
      rmSync(join(dir, REQUEST, "stdout"));
      symlinkSync(join(dir, "other"), join(dir, REQUEST, "stdout"));
      expect(read(dir, 5)).toEqual({ ok: false, text: "" });
    }));
});
