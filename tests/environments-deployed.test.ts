import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slimRunOf, type RunSummary } from "../src/engine/state.js";
import {
  ANCESTRY_MS, AncestryChecks, DEPLOYED, NOTHING_DEPLOYED, NOT_TOLD, NOT_YET, NO_COMMIT, NO_MIRROR, OUT_OF_TIME, checkBudget, developCommitOf, gitIsAncestor, isAncestor,
  mirrorGitDir, whereDeployed, type AncestryRunner,
} from "../src/environments/deployed.js";
import type { EnvironmentsAnswer, EnvironmentState } from "../src/environments/read.js";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const step = (id: string, output: string, ok = true) => ({ id, ok, output }) as RunSummary["history"][number];
const run = (...history: RunSummary["history"]) => ({ history }) as unknown as RunSummary;

describe("developCommitOf", () => {
  const feature = run(step("push_develop", `done\nCOMMIT: ${C1}\n`));
  const hotfix = run(step("hotfix_done", `text\nMAIN: ${C2}\nmore`));

  it("reads the COMMIT of push_develop and the MAIN of hotfix_done", () => {
    expect(developCommitOf(feature)).toBe(C1);
    expect(developCommitOf(hotfix)).toBe(C2);
  });
  it("takes the newest success, skips a failed step and a sub-flow prefix works", () => {
    expect(developCommitOf(run(step("push_develop", `COMMIT: ${C1}`), step("a/push_develop", `COMMIT: ${C2}`)))).toBe(C2);
    expect(developCommitOf(run(step("push_develop", `COMMIT: ${C1}`), step("push_develop", `COMMIT: ${C2}`, false)))).toBe(C1);
    expect(developCommitOf(run(step("pull_ticket", "nothing")))).toBeUndefined();
  });
  it("gives the same answer on a slim run", () => {
    expect(developCommitOf(slimRunOf(feature))).toBe(C1);
    expect(developCommitOf(slimRunOf(hotfix))).toBe(C2);
  });
});

describe("isAncestor with a real repository", () => {
  let dir: string;
  let shas: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-anc-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    shas = [1, 2, 3].map((n) => { git("commit", "-q", "--allow-empty", "-m", `c${n}`); return git("rev-parse", "HEAD"); });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("tells an ancestor, a descendant and an unknown commit", async () => {
    const g = join(dir, ".git");
    expect(await isAncestor(g, shas[0]!, shas[2]!)).toBe(true);
    expect(await isAncestor(g, shas[2]!, shas[0]!)).toBe(false);
    expect(await isAncestor(g, "f".repeat(40), shas[2]!)).toBeNull();
  });
  it("gives null for a bad commit or a missing repository without a process", async () => {
    const spy = vi.fn<AncestryRunner>(async () => true);
    const c = new AncestryChecks(spy);
    expect(await c.check(join(dir, ".git"), "abc", C1)).toBeNull();
    expect(await c.check("", C1, C2)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(await gitIsAncestor(join(dir, "missing"), C1, C2, 5000)).toBeNull();
    const plain = join(dir, "plain");
    mkdirSync(plain);
    expect(await gitIsAncestor(plain, C1, C2, 5000)).toBeNull();
  });
});

/** A runner whose answers the test settles by hand. */
function manual() {
  const calls: { pair: string; ms: number; done: (v: boolean | null) => void }[] = [];
  const runner: AncestryRunner = (_d, a, b, ms) => new Promise((resolve) => { calls.push({ pair: `${a}${b}`, ms, done: resolve }); });
  return { calls, runner };
}
const sha = (n: number) => String(n % 10).repeat(39) + String(Math.floor(n / 10));
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe("AncestryChecks", () => {
  it("runs at most 4 at once and starts the 5th when one ends, with the 10 s limit", async () => {
    const { calls, runner } = manual();
    const c = new AncestryChecks(runner);
    const ps = [1, 2, 3, 4, 5, 6].map((n) => c.check("/g", sha(n), sha(n + 1)));
    await tick();
    expect(calls).toHaveLength(4);
    expect(calls.every((x) => x.ms === ANCESTRY_MS && x.ms === 10_000)).toBe(true);
    calls[0]!.done(true);
    await tick();
    expect(calls).toHaveLength(5);
    for (const x of calls.slice(1)) x.done(false);
    await tick();
    calls[5]?.done(true);
    expect(await Promise.all(ps)).toEqual([true, false, false, false, false, true]);
  });

  it("shares one pending check per pair and remembers true and false but not null", async () => {
    const { calls, runner } = manual();
    const c = new AncestryChecks(runner);
    const a = c.check("/g", C1, C2);
    const b = c.check("/g", C1, C2);
    await tick();
    expect(calls).toHaveLength(1);
    calls[0]!.done(true);
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(await c.check("/g", C1, C2)).toBe(true);
    expect(calls).toHaveLength(1);
    const n = c.check("/g", C2, C3);
    await tick();
    calls[1]!.done(null);
    expect(await n).toBeNull();
    const again = c.check("/g", C2, C3);
    await tick();
    expect(calls).toHaveLength(3);
    calls[2]!.done(false);
    expect(await again).toBe(false);
  });

  it("does not remember across mirrors, and clear() forgets", async () => {
    const r = vi.fn<AncestryRunner>(async () => true);
    const c = new AncestryChecks(r);
    await c.check("/g1", C1, C2);
    await c.check("/g2", C1, C2);
    expect(r).toHaveBeenCalledTimes(2);
    c.clear();
    await c.check("/g1", C1, C2);
    expect(r).toHaveBeenCalledTimes(3);
  });

  it("turns a rejecting runner into null and frees the slot", async () => {
    const c = new AncestryChecks(async () => { throw new Error("boom"); }, 1);
    expect(await c.check("/g", C1, C2)).toBeNull();
    expect(await c.check("/g", C2, C3)).toBeNull();
  });

  it("drops the oldest memo entry past the cap", async () => {
    const r = vi.fn<AncestryRunner>(async () => true);
    const c = new AncestryChecks(r, 4, 2);
    await c.check("/g", C1, C2);
    await c.check("/g", C2, C3);
    await c.check("/g", C1, C3);
    await c.check("/g", C1, C3);
    expect(r).toHaveBeenCalledTimes(3);
    await c.check("/g", C1, C2);
    expect(r).toHaveBeenCalledTimes(4);
  });

  it("answers null at once when the queue is full", async () => {
    const { calls, runner } = manual();
    const c = new AncestryChecks(runner, 1, 100, 10_000, 2);
    const running = c.check("/g", sha(1), sha(2));
    const w1 = c.check("/g", sha(3), sha(4));
    const w2 = c.check("/g", sha(5), sha(6));
    expect(await c.check("/g", sha(7), sha(8))).toBeNull();
    expect(calls).toHaveLength(1);
    calls[0]!.done(true);
    await tick();
    calls[1]!.done(true);
    await tick();
    calls[2]!.done(true);
    expect(await Promise.all([running, w1, w2])).toEqual([true, true, true]);
  });

  describe("with a fake clock", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("a waiter whose wait expires answers null and never runs; later checks run normally", async () => {
      const { calls, runner } = manual();
      const c = new AncestryChecks(runner, 1, 100, 1000, 50);
      const first = c.check("/g", sha(1), sha(2));
      const waiter = c.check("/g", sha(3), sha(4));
      await vi.advanceTimersByTimeAsync(1000);
      expect(await waiter).toBeNull();
      calls[0]!.done(true);
      expect(await first).toBe(true);
      expect(calls).toHaveLength(1); // the expired waiter never ran
      const next = c.check("/g", sha(5), sha(6));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(2);
      calls[1]!.done(false);
      expect(await next).toBe(false);
    });
  });
});

describe("whereDeployed", () => {
  const env = (name: string, deployed: EnvironmentState["deployed"]): EnvironmentState => ({ name, github_environment: name, production: name === "prod", deployed });
  const answer = (...environments: EnvironmentState[]): EnvironmentsAnswer => ({ environments, list: [], readAt: "2026-01-01T00:00:00Z", error: "late" });
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scf-where-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const checker = (v: boolean | null) => { const check = vi.fn(async () => v); return { check, clear: () => {} } as unknown as AncestryChecks; };

  it("passes unknown, none and an equal commit without git", async () => {
    const c = checker(true);
    const gitDir = vi.fn(() => dir);
    const r = await whereDeployed(C2, answer(env("a", { state: "unknown", reason: "why" }), env("b", { state: "none" }), env("c", { state: "deployed", sha: C2 })), gitDir, c);
    expect(r.environments.map((e) => [e.deployed, e.reason])).toEqual([[null, "why"], [false, NOTHING_DEPLOYED], [true, DEPLOYED]]);
    expect(c.check).not.toHaveBeenCalled();
    expect(gitDir).not.toHaveBeenCalled();
    expect(r).toMatchObject({ commit: C2, readAt: "2026-01-01T00:00:00Z", error: "late" });
  });
  it.each([[true, true, DEPLOYED], [false, false, NOT_YET], [null, null, NOT_TOLD]] as const)("checker %s gives %s", async (v, deployed, reason) => {
    const gitDir = vi.fn(() => dir);
    const r = await whereDeployed(C1, answer(env("a", { state: "deployed", sha: C3 }), env("b", { state: "deployed", sha: C2 })), gitDir, checker(v));
    expect(r.environments.map((e) => [e.deployed, e.reason, e.sha])).toEqual([[deployed, reason, C3], [deployed, reason, C2]]);
    expect(gitDir).toHaveBeenCalledTimes(1);
  });
  it("says there is no mirror when the folder is missing or unknown", async () => {
    const a = answer(env("a", { state: "deployed", sha: C3 }));
    for (const g of [() => undefined, () => join(dir, "nope")]) {
      expect((await whereDeployed(C1, a, g, checker(true))).environments[0]).toMatchObject({ deployed: null, reason: NO_MIRROR });
    }
  });
  it("gives OUT_OF_TIME at once, without asking the checker, when the budget has passed", async () => {
    const c = checker(true);
    vi.useFakeTimers();
    const budget = checkBudget(0);
    vi.advanceTimersByTime(0);
    await budget.late;
    vi.useRealTimers();
    expect(budget.passed()).toBe(true);
    const r = await whereDeployed(C1, answer(env("a", { state: "deployed", sha: C3 }), env("b", { state: "none" })), () => dir, c, budget);
    expect(r.environments.map((e) => [e.deployed, e.reason])).toEqual([[null, OUT_OF_TIME], [false, NOTHING_DEPLOYED]]);
    expect(c.check).not.toHaveBeenCalled();
  });
  it("gives OUT_OF_TIME to a check that is still running when the budget ends, and keeps the other answers", async () => {
    vi.useFakeTimers();
    try {
      let started: () => void = () => {};
      const hasStarted = new Promise<void>((r) => { started = r; });
      const hang = { check: vi.fn(() => { started(); return new Promise<boolean | null>(() => {}); }) } as unknown as AncestryChecks;
      const budget = checkBudget(5);
      const p = whereDeployed(C1, answer(env("a", { state: "deployed", sha: C3 }), env("same", { state: "deployed", sha: C1 })), () => dir, hang, budget);
      await hasStarted;
      await vi.advanceTimersByTimeAsync(5);
      const r = await p;
      budget.stop();
      expect(r.environments.map((e) => [e.deployed, e.reason])).toEqual([[null, OUT_OF_TIME], [true, DEPLOYED]]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("answers as before when the check ends inside the budget", async () => {
    const budget = checkBudget(60_000);
    const r = await whereDeployed(C1, answer(env("a", { state: "deployed", sha: C3 })), () => dir, checker(false), budget);
    budget.stop();
    expect(r.environments[0]).toMatchObject({ deployed: false, reason: NOT_YET });
  });
  it("gives every deployed environment null without a commit", async () => {
    const r = await whereDeployed(undefined, answer(env("a", { state: "deployed", sha: C3 })), () => dir, checker(true));
    expect(r.commit).toBeNull();
    expect(r.environments[0]).toMatchObject({ deployed: null, reason: NO_COMMIT });
  });
});

describe("mirrorGitDir", () => {
  it("is undefined without an owner or without a stored sign-in", () => {
    expect(mirrorGitDir(undefined, "acme/app")).toBeUndefined();
    expect(mirrorGitDir("nobody", "acme/app")).toBeUndefined();
  });
});
