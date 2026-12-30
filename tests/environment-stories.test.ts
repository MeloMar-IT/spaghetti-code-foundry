import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { OUT_OF_TIME, AncestryChecks, DEPLOYED, NOTHING_DEPLOYED, type AncestryRunner } from "../src/environments/deployed.js";
import type { EnvironmentsAnswer, EnvironmentState } from "../src/environments/read.js";
import type { RunBrief } from "../src/engine/state.js";
import { MAX_SAFE_RUNS } from "../src/server/api-safe-points.js";
import { issuesParam, storyEnvironments, type StoryRunSource } from "../src/server/environment-stories.js";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const C4 = "4".repeat(40);
const rec = { id: "r1", url: "https://github.com/acme/app", method: "github-token" as const };

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "scf-stories-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const q = (...values: string[]) => new URLSearchParams(values.map((v) => ["issues", v]));
const env = (name: string, deployed: EnvironmentState["deployed"]): EnvironmentState => ({ name, github_environment: name, production: false, deployed });
const answerOf = (...environments: EnvironmentState[]): EnvironmentsAnswer => ({ environments, list: [] });
const LIST = [{ name: "a", github_environment: "a", production: false }];
const never = <T>(): Promise<T> => new Promise<T>(() => {});

interface BriefOver extends Partial<RunBrief> { out?: string; stepId?: string }
let seq = 0;
/** A fake run source: the briefs, and the history `slimOf` gives for each folder. */
function fake(list: BriefOver[]) {
  const outputs = new Map<string, { id: string; ok: boolean; output: string }[]>();
  const briefs: RunBrief[] = list.map((o) => {
    const dirName = `d${seq++}`;
    const { out, stepId, ...rest } = o;
    outputs.set(dirName, out ? [{ id: stepId ?? "push_develop", ok: true, output: out }] : []);
    return {
      runId: dirName, flow: "f", status: "succeeded", startedAt: "2026-11-01T10:00:00.000Z", runDir: "/x", dirName, updatedAt: "2026-11-01T10:00:00.000Z",
      githubRepo: "acme/app", issue: "7", source: "ui", ...rest,
    } as RunBrief;
  });
  const slimOf = vi.fn((d: string) => ({ history: outputs.get(d) ?? [] }));
  const runs: StoryRunSource = { whenIndexReady: async () => {}, briefs: () => briefs, slimOf };
  return { runs, slimOf };
}
const run = (runs: StoryRunSource, issues: number[], over: Record<string, unknown> = {}) =>
  storyEnvironments({
    runs, rec, workspaces: undefined, issues, list: LIST,
    read: async () => answerOf(env("a", { state: "deployed", sha: C1 })), gitDir: () => dir, checker: { check: async () => true }, ...over,
  });

describe("issuesParam", () => {
  it("is undefined without issues, drops duplicates and keeps the order", () => {
    expect(issuesParam(new URLSearchParams())).toBeUndefined();
    expect(issuesParam(q("3,1,3"))).toEqual([3, 1]);
    expect(issuesParam(q("1,2", "3"))).toEqual([1, 2, 3]);
  });
  it("takes 50 numbers", () => {
    expect(issuesParam(q(Array.from({ length: 50 }, (_, i) => i + 1).join(",")))).toHaveLength(50);
  });
  it.each([
    ["51 numbers", q(Array.from({ length: 51 }, (_, i) => i + 1).join(","))],
    ["51 copies of one number", q(Array.from({ length: 51 }, () => "1").join(","))],
    ["51 numbers over several parameters", q(Array.from({ length: 30 }, () => "1").join(","), Array.from({ length: 21 }, () => "2").join(","))],
    ["a word", q("1,x")],
    ["an empty token", q("1,,2")],
    ["an empty value", q("")],
    ["zero", q("0")],
    ["a minus", q("-1")],
    ["a space", q(" 1")],
    ["ten digits", q("1234567890")],
  ])("gives 400 for %s, with a fixed message", (_name, params) => {
    let err: unknown;
    try {
      issuesParam(params);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ status: 400 });
    expect((err as Error).message).toMatch(/^issues: /);
    expect((err as Error).message).not.toMatch(/x|1234/);
  });
});

describe("storyEnvironments: previews (#1791)", () => {
  it("adds the preview of an issue with and without a commit, and none when the option is not given", async () => {
    const { runs } = fake([{ issue: "7", out: `COMMIT: ${C2}` }]);
    const view = { environment: "preview", state: "queued", branch: "feature/3", startedAt: "2030-01-01T00:00:00.000Z", runId: "r1" } as const;
    const a = await run(runs, [3, 7], { previewOf: (n: number) => (n === 3 ? view : undefined) });
    expect(a.stories[0]).toMatchObject({ issue: 3, commit: null, preview: view });
    expect(a.stories[1]).toMatchObject({ issue: 7, commit: C2 });
    expect(a.stories[1]).not.toHaveProperty("preview");
    expect((await run(runs, [3])).stories[0]).not.toHaveProperty("preview");
  });
});

describe("storyEnvironments: which commit", () => {
  it("uses the feature COMMIT, the hotfix MAIN and a null commit for a story without a merged run", async () => {
    const { runs } = fake([{ issue: "7", out: `COMMIT: ${C2}` }, { issue: "8", out: `MAIN: ${C3}`, stepId: "hotfix_done" }]);
    const a = await run(runs, [7, 8, 9]);
    expect(a.storiesComplete).toBe(true);
    expect(a.stories.map((s) => [s.issue, s.commit])).toEqual([[7, C2], [8, C3], [9, null]]);
    expect(a.stories[2]!.environments).toEqual([]);
    expect(a.stories[0]!.environments[0]).toMatchObject({ name: "a", deployed: true });
  });
  it("takes the newer of two merged runs, by finish time", async () => {
    const { runs } = fake([
      { out: `COMMIT: ${C1}`, finishedAt: "2026-11-02T10:00:00.000Z" },
      { out: `COMMIT: ${C2}`, finishedAt: "2026-11-03T10:00:00.000Z" },
    ]);
    expect((await run(runs, [7])).stories[0]!.commit).toBe(C2);
  });
  it("skips a newer run without a commit for an older merged one", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}`, finishedAt: "2026-11-02T10:00:00.000Z" }, { finishedAt: "2026-11-03T10:00:00.000Z" }]);
    expect((await run(runs, [7])).stories[0]!.commit).toBe(C1);
  });
  it("ignores runs that are failed, local, eval, refinement, of another repository, of another workspace or of another issue", async () => {
    const { runs } = fake([
      { status: "failed", out: `COMMIT: ${C1}` },
      { localTest: true, out: `COMMIT: ${C1}` },
      { source: "eval x", out: `COMMIT: ${C1}` },
      { source: "refinement x", out: `COMMIT: ${C1}` },
      { githubRepo: "acme/other", out: `COMMIT: ${C1}` },
      { workspace: "other", out: `COMMIT: ${C1}` },
      { issue: "99", out: `COMMIT: ${C1}` },
      { issue: "7", out: `COMMIT: ${C4}`, workspace: "mine" },
    ]);
    const a = await run(runs, [7], { workspaces: new Set(["mine"]) });
    expect(a.stories[0]!.commit).toBe(C4);
    const b = await run(runs, [7], { workspaces: new Set(["nothing"]) });
    expect(b.stories[0]!.commit).toBeNull();
  });
});

describe("storyEnvironments: the scan", () => {
  it("stops when every story has its run", async () => {
    const list: BriefOver[] = Array.from({ length: 300 }, (_, i) => ({ issue: String(1 + (i % 3)), out: `COMMIT: ${C1}`, finishedAt: `2026-11-${String(30 - Math.trunc(i / 12)).padStart(2, "0")}T10:00:00.000Z`, runId: `x${String(i).padStart(3, "0")}` }));
    const { runs, slimOf } = fake(list);
    const a = await run(runs, [1, 2, 3]);
    expect(slimOf).toHaveBeenCalledTimes(3);
    expect(a.storiesComplete).toBe(true);
  });
  it("reads at most MAX_SAFE_RUNS runs and says it is not complete", async () => {
    const { runs, slimOf } = fake(Array.from({ length: MAX_SAFE_RUNS + 1 }, () => ({})));
    const a = await run(runs, [7]);
    expect(slimOf).toHaveBeenCalledTimes(MAX_SAFE_RUNS);
    expect(a.storiesComplete).toBe(false);
  });
  it("is complete when exactly MAX_SAFE_RUNS runs exist and all are read without a commit", async () => {
    const { runs, slimOf } = fake(Array.from({ length: MAX_SAFE_RUNS }, () => ({})));
    const a = await run(runs, [7]);
    expect(slimOf).toHaveBeenCalledTimes(MAX_SAFE_RUNS);
    expect(a.storiesComplete).toBe(true);
  });
  it("gives the event loop a turn while it reads", async () => {
    const { runs } = fake(Array.from({ length: 120 }, () => ({})));
    let turned = false;
    setImmediate(() => { turned = true; });
    const a = await run(runs, [7]);
    expect(a.storiesComplete).toBe(true);
    expect(turned).toBe(true);
  });
  it("treats a run that cannot be read as one without a commit", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}` }]);
    runs.slimOf = () => { throw new Error("broken"); };
    expect((await run(runs, [7])).stories[0]!.commit).toBeNull();
  });
});

describe("storyEnvironments: checks (#1934)", () => {
  const view = { source: "deploy", environment: "same", commit: C1, state: "failed", checkedAt: "2030-01-01T00:00:00.000Z", paths: [], skipped: 0, failing: "/health" } as const;
  const read = async () => answerOf(env("same", { state: "deployed", sha: C1 }), env("none", { state: "none" }), env("unk", { state: "unknown", reason: "why" }));

  it("joins a check to the deployed environment only, and asks only for it", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}` }]);
    const checkOf = vi.fn(() => view);
    const a = await run(runs, [7], { read, checkOf });
    const byName = Object.fromEntries(a.stories[0]!.environments.map((e) => [e.name, e]));
    expect(byName.same).toMatchObject({ deployed: true, check: view });
    expect(byName.none).not.toHaveProperty("check");
    expect(byName.unk).not.toHaveProperty("check");
    expect(checkOf).toHaveBeenCalledTimes(1);
    expect(checkOf).toHaveBeenCalledWith("same", C1);
  });

  it("adds no key without the options, or when nothing is found", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}` }]);
    const a = await run(runs, [7], { read });
    expect(a.stories[0]!.environments[0]).not.toHaveProperty("check");
    const b = await run(runs, [7], { read, checkOf: () => undefined, previewOf: () => undefined, previewCheckOf: () => view });
    expect(b.stories[0]).not.toHaveProperty("previewCheck");
    expect(b.stories[0]!.environments[0]).not.toHaveProperty("check");
  });

  it("adds the check of a preview with or without a commit, and asks only for a story with a preview", async () => {
    const { runs } = fake([{ issue: "7", out: `COMMIT: ${C1}` }]);
    const prev = { environment: "preview", state: "queued", branch: "feature/3", startedAt: "2030-01-01T00:00:00.000Z", runId: "r1" } as const;
    const previewCheckOf = vi.fn(() => view);
    const a = await run(runs, [3, 7, 9], { read, previewOf: (n: number) => (n === 9 ? undefined : prev), previewCheckOf });
    expect(a.stories[0]).toMatchObject({ issue: 3, commit: null, previewCheck: view });
    expect(a.stories[1]).toMatchObject({ issue: 7, previewCheck: view });
    expect(a.stories[2]).not.toHaveProperty("previewCheck");
    expect(previewCheckOf.mock.calls.map((c: unknown[]) => c[0])).toEqual([3, 7]);
  });

  it("gives a story without a commit no check on an environment", async () => {
    const { runs } = fake([]);
    const checkOf = vi.fn(() => view);
    const a = await run(runs, [3], { read, checkOf });
    expect(a.stories[0]!.environments).toEqual([]);
    expect(checkOf).not.toHaveBeenCalled();
  });
});

describe("storyEnvironments: the time limit", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const read = async () => answerOf(env("same", { state: "deployed", sha: C1 }), env("none", { state: "none" }), env("unk", { state: "unknown", reason: "why" }), env("e3", { state: "deployed", sha: C3 }));

  it("gives OUT_OF_TIME to a check still running when the limit ends, and keeps the answers that need no git", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}` }]);
    let started: () => void = () => {};
    const hasStarted = new Promise<void>((r) => { started = r; });
    const hang: AncestryRunner = () => { started(); return never<boolean | null>(); };
    const p = run(runs, [7], { read, checker: new AncestryChecks(hang), budgetMs: 5 });
    await hasStarted;
    await vi.advanceTimersByTimeAsync(5);
    const a = await p;
    expect(a.stories[0]!.environments.map((e) => [e.name, e.deployed, e.reason])).toEqual([
      ["same", true, DEPLOYED], ["none", false, NOTHING_DEPLOYED], ["unk", null, "why"], ["e3", null, OUT_OF_TIME],
    ]);
  });

  it("settles when the environments read never finishes, with every environment unknown and no story complete", async () => {
    const { runs, slimOf } = fake([{ out: `COMMIT: ${C1}` }]);
    const p = run(runs, [7], { read: never, budgetMs: 5 });
    await vi.advanceTimersByTimeAsync(5);
    const a = await p;
    expect(a.answer.environments).toEqual([{ name: "a", github_environment: "a", production: false, deployed: { state: "unknown", reason: OUT_OF_TIME } }]);
    expect(a.storiesComplete).toBe(false);
    expect(slimOf).not.toHaveBeenCalled();
  });

  it("settles when the run index never becomes ready", async () => {
    const { runs, slimOf } = fake([{ out: `COMMIT: ${C1}` }]);
    runs.whenIndexReady = never;
    const p = run(runs, [7], { budgetMs: 5 });
    await vi.advanceTimersByTimeAsync(5);
    const a = await p;
    expect(a.stories).toEqual([{ issue: 7, commit: null, environments: [] }]);
    expect(a.storiesComplete).toBe(false);
    expect(slimOf).not.toHaveBeenCalled();
  });

  it("stops the scan when the limit has ended, without reading more runs", async () => {
    const { runs, slimOf } = fake(Array.from({ length: 120 }, () => ({})));
    const slow = async () => { vi.advanceTimersByTime(5); return read(); };
    const a = await run(runs, [7], { read: slow, budgetMs: 5 });
    expect(slimOf).not.toHaveBeenCalled();
    expect(a.storiesComplete).toBe(false);
  });

  it("answers two simultaneous requests and asks git once per pair", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}` }]);
    const calls: string[] = [];
    let started: () => void = () => {};
    const hasStarted = new Promise<void>((r) => { started = r; });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const checker = new AncestryChecks(async (_d, a, b) => { calls.push(`${a}>${b}`); started(); await gate; return true; });
    const p1 = run(runs, [7], { read, checker });
    const p2 = run(runs, [7], { read, checker });
    await hasStarted;
    release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.stories[0]!.environments.at(-1)).toMatchObject({ deployed: true });
    expect(b.stories).toEqual(a.stories);
    expect(calls).toEqual([`${C1}>${C3}`]);
  });

  it("lets one request run out without spoiling the check for the next", async () => {
    const { runs } = fake([{ out: `COMMIT: ${C1}` }]);
    let started: () => void = () => {};
    const hasStarted = new Promise<void>((r) => { started = r; });
    let release: (v: boolean) => void = () => {};
    const checker = new AncestryChecks(() => { started(); return new Promise<boolean>((r) => { release = r; }); });
    const p1 = run(runs, [7], { read, checker, budgetMs: 5 });
    await hasStarted;
    await vi.advanceTimersByTimeAsync(5);
    const first = await p1;
    expect(first.stories[0]!.environments.at(-1)).toMatchObject({ reason: OUT_OF_TIME });
    const second = run(runs, [7], { read, checker });
    release(false);
    expect((await second).stories[0]!.environments.at(-1)).toMatchObject({ deployed: false });
  });
});
