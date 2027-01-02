import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { workMs } from "../src/estimate.js";
import { addGithubWait, githubHelperStep, githubTestsBefore, recordStep, timeGithubHelper, type Engine, type Scope } from "../src/engine/execute.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import type { Step } from "../src/flow/schema.js";
// @ts-expect-error a tool without types
import { BUDGET_SEC, CLEANUP_SEC, HELPER_LIFE_SEC } from "../tools/github-ci.mjs";

// Before a test step with github_tests, the engine asks GitHub through a trusted helper step, only when that step can sign in.
// Without a sign-in (and for github_tests: no, or a quick test command) nothing is asked, nothing fails, and the tests run here.
const step = (github_tests: boolean | "unless_quick") => ({ id: "run_tests", type: "shell", run: "true", github_tests }) as Step;
const scope = (vars: Record<string, string>) => ({ depth: 0, flow: { name: "issue-gitflow" }, ctx: { vars }, visits: {}, prefix: "" }) as unknown as Scope;
const engine = () => {
  const lines: string[] = [];
  return { e: { log: (l: string) => lines.push(l), summary: { owner: undefined, source: "watcher", runDir: "/x" }, accessFailed: false } as unknown as Engine, lines };
};

describe("githubHelperStep", () => {
  it.each([
    ["release-daily", "verify", true],
    ["issue-gitflow", "baseline_tests", false],
  ])("%s %s: --handoff is %s", (flow, id, handoff) => {
    const s = loadFlow(flow, process.cwd()).flow.steps.find((x) => x.id === id)!;
    const helper = githubHelperStep(s);
    expect(helper).toMatchObject({ id: `${id}__github`, repo_access: true });
    expect(helper.type === "shell" && helper.run.endsWith(" --handoff")).toBe(handoff);
  });

  it("waits for the whole budget of the tool and its clean-up, and ends inside the life of the App token", () => {
    const timeout = githubHelperStep(step(true)).timeout_sec as number;
    expect(timeout).toBeGreaterThanOrEqual(BUDGET_SEC + CLEANUP_SEC + 120);
    expect(timeout).toBeLessThan(3600);
    // the engine stops the step at this time, so no record older than it belongs to a running helper
    expect(timeout).toBe(HELPER_LIFE_SEC);
  });
});

describe("addGithubWait (#2177)", () => {
  it("adds over calls for one log file, keeps files apart, and ignores unusable values", () => {
    const e: Pick<Engine, "githubWaits"> = {};
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) addGithubWait(e, "a.log", bad);
    expect(e.githubWaits).toBeUndefined();
    addGithubWait(e, "a.log", 30_000);
    addGithubWait(e, "a.log", 20_000);
    addGithubWait(e, "b.log", 5_000);
    expect(e.githubWaits?.get("a.log")).toBe(50_000);
    expect(e.githubWaits?.get("b.log")).toBe(5_000);
  });
});

describe("timeGithubHelper (#2177)", () => {
  // A fake clock: the helper's run moves it forward, as a real helper would take time.
  const clock = () => {
    let t = 1_000_000;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  };

  it("adds the helper's time when it completes", async () => {
    const c = clock();
    const e: Pick<Engine, "githubWaits"> = {};
    const out = await timeGithubHelper(e, "a.log", async () => { c.advance(30 * 60_000); return "done"; }, c.now);
    expect(out).toBe("done");
    expect(e.githubWaits?.get("a.log")).toBe(30 * 60_000);
  });

  it("adds the helper's time when it fails, and the error still reaches the caller", async () => {
    const c = clock();
    const e: Pick<Engine, "githubWaits"> = {};
    await expect(timeGithubHelper(e, "a.log", async () => { c.advance(7 * 60_000); throw new Error("no answer"); }, c.now)).rejects.toThrow("no answer");
    expect(e.githubWaits?.get("a.log")).toBe(7 * 60_000);
  });

  it("chains into the recorded step and the working time the monitor uses", async () => {
    const c = clock();
    const dir = mkdtempSync(join(tmpdir(), "github-chain-"));
    try {
      const logFile = join(dir, "001-run_tests.log");
      const engine = { summary: { runDir: dir, history: [], totalCostUsd: 0, outputs: {}, flow: "t", runId: "r" }, config: ConfigSchema.parse({}), log: () => {}, save: () => {}, accessFailed: false } as unknown as Engine;
      // the helper takes 50 min; the test step itself (the visit's duration) takes 110 min
      await timeGithubHelper(engine, logFile, async () => { c.advance(50 * 60_000); }, c.now);
      const sc = { flow: parseFlow(`name: t\nsteps:\n  - { id: a, type: shell, run: "echo" }\n`, "t.yaml"), ctx: { vars: {}, steps: {}, run: {} }, visits: {}, prefix: "", depth: 0 } as unknown as Scope;
      const rec = recordStep({ id: "a", type: "shell", run: "echo" } as Step, sc, engine, { ok: true, output: "x" }, new Date(Date.now() - 110 * 60_000), logFile, 1);
      expect(rec.githubWaitMs).toBe(50 * 60_000);
      expect(workMs({ durationMs: 110 * 60_000, githubWaitMs: rec.githubWaitMs })).toBe(60 * 60_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recordStep with a wait for the tests on GitHub (#2177)", () => {
  const record = (waitMs: number | undefined, ago: number) => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "github-wait-"));
    try {
      const logFile = join(dir, "l.log");
      const githubWaits = waitMs === undefined ? undefined : new Map([[logFile, waitMs]]);
      const engine = { summary: { runDir: dir, history: [], totalCostUsd: 0, outputs: {}, flow: "t", runId: "r" }, config: ConfigSchema.parse({}), log: (l: string) => lines.push(l), save: () => {}, accessFailed: false, githubWaits } as unknown as Engine;
      const stepDef = { id: "a", type: "shell", run: "echo" } as Step;
      const sc = { flow: parseFlow(`name: t\nsteps:\n  - { id: a, type: shell, run: "echo" }\n`, "t.yaml"), ctx: { vars: {}, steps: {}, run: {} }, visits: {}, prefix: "", depth: 0 } as unknown as Scope;
      const rec = recordStep(stepDef, sc, engine, { ok: true, output: "x" }, new Date(Date.now() - ago), logFile, 1);
      return { rec, lines, left: githubWaits?.size };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("saves the wait, removes the entry and says so in the run log", () => {
    const { rec, lines, left } = record(30 * 60_000, 60 * 60_000);
    expect(rec.githubWaitMs).toBe(30 * 60_000);
    expect(workMs(rec)).toBeLessThan(rec.durationMs);
    expect(left).toBe(0);
    expect(lines.join("\n")).toContain("waited 30 min for the tests on GitHub");
  });

  it("caps the wait at the duration", () => {
    const { rec } = record(10 * 60 * 60_000, 60_000);
    expect(rec.githubWaitMs).toBe(rec.durationMs);
    expect(workMs(rec)).toBe(0);
  });

  it("writes no field and no line without an entry", () => {
    const { rec, lines } = record(undefined, 60_000);
    expect(rec.githubWaitMs).toBeUndefined();
    expect(lines.join("\n")).not.toContain("tests on GitHub");
  });
});

describe("githubTestsBefore", () => {
  it("does not ask GitHub for a run without a sign-in for the repository, and does not fail the run", async () => {
    const { e, lines } = engine();
    await githubTestsBefore(step(true), scope({ github_repo: "acme/app" }), e, "/x/001-run_tests.log");
    expect(lines.join("\n")).toContain("no sign-in for the repository");
    expect(e.accessFailed).toBe(false);
    expect(e.githubWaits).toBeUndefined();
  });

  it.each([
    ["github_tests: no", step(true), { github_repo: "acme/app", github_tests: "no" }],
    ["no repository", step(true), {}],
    ["a quick test command", step("unless_quick"), { github_repo: "acme/app", quick_test_cmd: "auto" }],
  ])("asks nothing for %s", async (_n, s, vars) => {
    const { e, lines } = engine();
    await githubTestsBefore(s, scope(vars), e, "/x/001-run_tests.log");
    expect(lines).toEqual([]);
  });

  it("asks (and finds no sign-in here) for unless_quick when no quick command is set", async () => {
    const { e, lines } = engine();
    await githubTestsBefore(step("unless_quick"), scope({ github_repo: "acme/app", quick_test_cmd: "off" }), e, "/x/001-run_tests.log");
    expect(lines.join("\n")).toContain("no sign-in");
  });
});
