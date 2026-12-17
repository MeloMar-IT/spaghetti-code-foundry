// The processor limit of a run container during a test step: the `limits` request, `docker update --cpus`, and the step wrapper.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { ContainerRefusal, cpusUpdateArgs } from "../src/containers/args.js";
import { ContainerRequestSchema } from "../src/containers/requests.js";
import { runsTests, withTestLimits } from "../src/containers/run-steps.js";
import { ConfigSchema } from "../src/config.js";
import { NAME, harness, makeRoot } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "a".repeat(64);

describe("the setting", () => {
  it("defaults to 4 processors for tests and 2 for the rest, and is limited to 0.5 to 64", () => {
    const c = ConfigSchema.parse({}).containers;
    expect([c.cpus, c.test_cpus]).toEqual([2, 4]);
    expect(ConfigSchema.safeParse({ containers: { test_cpus: 0.4 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ containers: { test_cpus: 65 } }).success).toBe(false);
  });
});

describe("cpusUpdateArgs", () => {
  it("is `docker update --cpus N <id>` and nothing else", () => {
    expect(cpusUpdateArgs(ID, 4)).toEqual(["update", "--cpus", "4", ID]);
    expect(cpusUpdateArgs(ID, 0.5)).toEqual(["update", "--cpus", "0.5", ID]);
  });
  it("refuses a name that is not an id and a limit that is not valid", () => {
    for (const bad of ["scf-run", "--privileged", `${ID};rm`, ""]) expect(() => cpusUpdateArgs(bad, 2), bad).toThrow(ContainerRefusal);
    for (const n of [0, 0.4, 65, NaN, Infinity]) expect(() => cpusUpdateArgs(ID, n), String(n)).toThrow(ContainerRefusal);
  });
});

describe("the limits request", () => {
  it("accepts only a run id and base or test, never a number", () => {
    expect(ContainerRequestSchema.safeParse({ op: "limits", runId: "r1", mode: "test" }).success).toBe(true);
    for (const bad of [{ mode: "test" }, { runId: "r1" }, { runId: "r1", mode: "8" }, { runId: "r1", mode: "test", cpus: 8 }, { runId: "r1", mode: "base", extra: 1 }]) {
      expect(ContainerRequestSchema.safeParse({ op: "limits", ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("sets the test limit, then the base limit, from the settings of the service", async () => {
    const h = harness(root, {}, { cpus: 2, test_cpus: 6 });
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: true });
    const box = (): { cpus?: string } => h.mem.boxes.get(NAME)!;
    expect(await h.req({ op: "limits", runId: "r1", mode: "test" })).toEqual({ ok: true });
    expect(box().cpus).toBe("6");
    expect(await h.req({ op: "limits", runId: "r1", mode: "base" })).toEqual({ ok: true });
    expect(box().cpus).toBe("2");
  });

  it("never goes below the base limit: a test limit under it changes nothing", async () => {
    const h = harness(root, {}, { cpus: 4, test_cpus: 1 });
    await h.req({ op: "start", runId: "r1" });
    expect(await h.req({ op: "limits", runId: "r1", mode: "test" })).toEqual({ ok: true });
    expect(h.mem.boxes.get(NAME)?.cpus).toBe("4");
  });

  it("answers an error when the run has no container, and calls docker update only with an id", async () => {
    const h = harness(root);
    expect(await h.req({ op: "limits", runId: "nobody", mode: "test" })).toMatchObject({ ok: false });
    expect(h.mem.calls.filter((c) => c[0] === "update")).toEqual([]);
  });
});

describe("runsTests and withTestLimits", () => {
  it("a shell step through the test slot runs tests; other steps do not", () => {
    expect(runsTests({ type: "shell", run: '"$FACTORY_TOOLS/test-slot" npm test' })).toBe(true);
    expect(runsTests({ type: "shell", run: "git status" })).toBe(false);
    expect(runsTests({ type: "claude", run: "test-slot" })).toBe(false);
    expect(runsTests({ type: "shell" })).toBe(false);
  });

  const client = (modes: string[], fail?: "answer" | "throw") => ({
    request: async (r: { op: string; mode?: string }) => {
      modes.push(r.mode ?? r.op);
      if (fail === "throw") throw new Error("no service");
      return fail === "answer" ? { ok: false as const, error: "docker said no" } : { ok: true as const };
    },
  });

  it("raises before the step and lowers after it, also when the step throws", async () => {
    const modes: string[] = [];
    const c = { runId: "r1", client: client(modes) };
    expect(await withTestLimits(c, true, () => undefined, async () => (modes.push("step"), 7))).toBe(7);
    await expect(withTestLimits(c, true, () => undefined, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(modes).toEqual(["test", "step", "base", "test", "base"]);
  });

  it("does nothing for a step that does not run tests, or without a container", async () => {
    const modes: string[] = [];
    await withTestLimits({ runId: "r1", client: client(modes) }, false, () => undefined, async () => 1);
    await withTestLimits(undefined, true, () => undefined, async () => 1);
    expect(modes).toEqual([]);
  });

  it("a limit that cannot be changed is logged and never fails the step", async () => {
    for (const fail of ["answer", "throw"] as const) {
      const log: string[] = [];
      expect(await withTestLimits({ runId: "r1", client: client([], fail) }, true, (l) => log.push(l), async () => "done")).toBe("done");
      expect(log).toHaveLength(2);
      expect(log[0]).toMatch(/processor limit of the run container was not changed \(test\)/);
    }
  });
});
