// The base check (#1759): the decisions, the gate, the real scheduler queue, and the shipped flow.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import { nextStep } from "../src/next-step.js";
import { baseCheckGate, baseCheckLock, newestStopPerCommit, type BaseGate } from "../src/queue/base-check.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { advance, baseCheckNeed, checkRed, greenOf, readBaseStop, readRed, writeRed, type BaseStop, type RedCheck, type RedState } from "../src/red-base.js";
import { claudeBin } from "./helpers/fake-github.js";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T01:00:00.000Z";
const stop = (issue: number, over: Partial<BaseStop> = {}): BaseStop => ({ runId: `r${issue}`, issue, branch: "develop", commit: C1, clean: false, at: T0, failing: ["a.B.c"], assertions: [], ...over });
const state = (over: Partial<RedState> = {}): RedState => ({ branch: "develop", commit: C1, failing: ["a.B.c"], assertions: [], since: T0, held: true, ...over });
const need = (over: Partial<Parameters<typeof baseCheckNeed>[0]> = {}) => baseCheckNeed({ cur: undefined, head: C1, greens: [], stops: [], checks: [], now: T1, ...over });

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "base-check-")); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

describe("baseCheckNeed", () => {
  it("a green on the head is known", () => {
    expect(need({ greens: [{ branch: "develop", commit: C1, at: T0 }] })).toBe("green");
  });
  it("a state cleared by a green on the head is known green, but a state that only moved on is not", () => {
    expect(need({ cur: state({ cleared: T0 }) })).toBe("green");
    expect(need({ cur: state({ cleared: T0, moved: true }) })).toBe("start");
  });
  it("a live red state on the head is red", () => {
    expect(need({ cur: state() })).toBe("red");
  });
  it("one clean stop on the head, with no state yet, is red", () => {
    expect(need({ stops: [stop(0, { clean: true })] })).toBe("red");
  });
  it("two unclean stops of the same story are not red", () => {
    expect(need({ stops: [stop(4), stop(4, { runId: "r4b" })] })).toBe("start");
  });
  it("a stop that a green on the head is newer than does not count", () => {
    expect(need({ stops: [stop(0, { clean: true, at: T0 })], greens: [{ branch: "develop", commit: C1, at: T1 }] })).toBe("green");
  });
  it("a rollback to a red commit the state remembers holds the stories: red, not a check and not go", () => {
    const cur = state({ commit: C2, cleared: T0, moved: true, held: false, prior: [{ commit: C1, failing: ["a.B.c"] }] });
    expect(need({ cur, stops: [stop(0, { clean: true, at: T0 })] })).toBe("red");
    expect(need({ cur, stops: [stop(0, { clean: true, at: T0 })], checks: [{ commit: C1, ended: true }] })).toBe("red");
  });
  it("a check of the head that is not over is running; one that is over without a result is given up", () => {
    expect(need({ checks: [{ commit: C1, ended: false }] })).toBe("running");
    expect(need({ checks: [{ commit: C1, ended: true }] })).toBe("gave_up");
  });
  it("a check of another commit says nothing about the head", () => {
    expect(need({ checks: [{ commit: C2, ended: true }] })).toBe("start");
    expect(need({ checks: [{ commit: C2, ended: false }] })).toBe("start");
  });
});

describe("a base-check run", () => {
  const failedHistory = [{ id: "baseline_failed", ok: false, type: "shell", visit: 1, output: "" }];
  const run = (over: Record<string, unknown> = {}): RunSummary =>
    ({ runId: "chk", flow: "base-check", runDir: tmp, status: "failed", history: failedHistory, vars: { develop_branch: "develop", base_check_commit: C1 }, ...over }) as unknown as RunSummary;
  const stopFile = (clean: boolean) =>
    writeFileSync(join(tmp, "baseline-stop.json"), JSON.stringify({ version: 1, branch: "develop", commit: C1, clean, at: T0, failing: ["a.B.c"], assertions: [] }));

  it("has no story: its clean stop is a stop of issue 0, and one stop is red at once", () => {
    stopFile(true);
    const s = readBaseStop(run());
    expect(s).toMatchObject({ issue: 0, clean: true, commit: C1, branch: "develop" });
    const adv = advance(undefined, { stops: [s!], head: C1, greens: [], now: T1 });
    expect(adv.held).toBe(true);
    expect(adv.state?.commit).toBe(C1);
  });
  it("the same files on a story run without an issue are no stop", () => {
    stopFile(true);
    expect(readBaseStop(run({ flow: "issue-gitflow" }))).toBeUndefined();
  });
  it("a passing check prints BASE_GREEN last: the commit is green and nothing more is queued", () => {
    const output = `tests ran\nBASE_GREEN: develop ${C1} ${T0}\n`;
    const g = greenOf(run({ status: "succeeded", history: [{ id: "baseline_tests", ok: true, type: "shell", visit: 1, output }] }), "develop");
    expect(g).toEqual({ branch: "develop", commit: C1, at: T0 });
    expect(need({ greens: [g!], checks: [{ commit: C1, ended: true }] })).toBe("green");
  });
});

describe("failure evidence of base checks, per commit", () => {
  it("keeps the newest stop of each commit", () => {
    const newer = stop(0, { runId: "n", commit: C2, clean: true });
    const a1 = stop(0, { runId: "a1", clean: true });
    const a2 = stop(0, { runId: "a2", clean: true, at: T1 });
    expect(newestStopPerCommit([a2, newer, a1]).map((s) => s.runId)).toEqual(["a2", "n"]);
  });
  it("A red, B green, then the branch rolls back to A: A's stop from its run on disk holds the stories", () => {
    // the check of A failed with a clean stop; B was checked later and passed (no stop), so only A's run has evidence
    writeFileSync(join(tmp, "baseline-stop.json"), JSON.stringify({ version: 1, branch: "develop", commit: C1, clean: true, at: T0, failing: ["a.B.c"], assertions: [] }));
    const run = { runId: "chkA", flow: "base-check", runDir: tmp, status: "failed", history: [{ id: "baseline_failed", ok: false, type: "shell", visit: 1, output: "" }], vars: { develop_branch: "develop", base_check_commit: C1 } } as unknown as RunSummary;
    const stopA = readBaseStop(run)!;
    const stops = newestStopPerCommit([stopA]);
    const afterGreenOnB = state({ commit: C1, cleared: T1, moved: true, held: false });
    // head is B: green, nothing to do
    expect(need({ cur: afterGreenOnB, head: C2, stops, greens: [{ branch: "develop", commit: C2, at: T1 }] })).toBe("green");
    // head back on A: red again, never "gave_up", although A's check ended
    expect(need({ cur: afterGreenOnB, head: C1, stops, greens: [{ branch: "develop", commit: C2, at: T1 }], checks: [{ commit: C1, ended: true }, { commit: C2, ended: true }] })).toBe("red");
  });
});

describe("checkRed on a rollback to a remembered red commit", () => {
  const RED_NO_STORY = "test: no story is made";
  // the state of a branch that moved on from red C1 to C2 (cleared by a green on C2)
  let file = "";
  beforeEach(() => {
    file = join(tmp, "red-base.json");
    writeRed(file, "acme/app", "develop", state({ commit: C2, cleared: T0, moved: true, held: false, prior: [{ commit: C1, failing: ["a.B.c"] }] }));
  });
  const check = (over: Partial<RedCheck>): RedCheck => ({
    repo: "acme/app", branch: "develop", label: "go", file,
    stops: [stop(0, { clean: true, at: T0 })], listed: new Map(), greens: () => [],
    head: async () => C1, commits: async () => ({ lines: [], total: 0 }),
    store: { create: async () => { throw new Error("must not create"); }, get: async () => undefined, listAll: async () => ({ issues: [], cut: false }) },
    noStory: () => RED_NO_STORY, alive: () => {}, log: () => {}, now: () => T1, eligible: () => true,
    ...over,
  });

  it("without new evidence the check does not read the head, so a commit that comes back is not held yet", async () => {
    let reads = 0;
    const r = await checkRed(check({ head: async () => { reads++; return C1; } }));
    expect(reads).toBe(0);
    expect(r?.held).toBe(false);
  });
  it("urgent (the gate saw the commit) reads the head and holds the stories on the remembered red commit", async () => {
    const r = await checkRed(check({ urgent: true }));
    expect(r?.held).toBe(true);
    expect(r?.state.commit).toBe(C1);
    expect(readRed(file, "acme/app", "develop")?.commit).toBe(C1);
  });
});

describe("baseCheckGate", () => {
  const fake = (over: Partial<BaseGate> = {}) => {
    const calls = { head: 0, start: [] as string[], redSeen: 0, log: [] as string[] };
    const gate: BaseGate = {
      repo: "acme/app", branch: "develop",
      locked: () => false,
      head: async () => { calls.head++; return C1; },
      cur: () => undefined, greens: () => [], stops: () => [], checks: () => [],
      start: (h) => { calls.start.push(h); return "run-1"; },
      redSeen: () => { calls.redSeen++; },
      log: (m) => { calls.log.push(m); },
      ...over,
    };
    return { gate, calls };
  };

  it("a taken lock waits, without a read of the head", async () => {
    const { gate, calls } = fake({ locked: () => true });
    expect(await baseCheckGate(gate)).toBe("wait");
    expect(calls.head).toBe(0);
    expect(calls.start).toEqual([]);
  });
  it("a head that cannot be read lets the stories go on, and says why in one line", async () => {
    const { gate, calls } = fake({ head: async () => { throw new Error("GitHub timed out\nsecond line"); } });
    expect(await baseCheckGate(gate)).toBe("go");
    expect(calls.start).toEqual([]);
    expect(calls.log).toHaveLength(1);
    expect(calls.log[0]).toContain("cannot read the head of develop");
    expect(calls.log[0]).not.toContain("\n");
  });
  it("an answer that is no commit lets the stories go on", async () => {
    const { gate, calls } = fake({ head: async () => "not-a-commit" });
    expect(await baseCheckGate(gate)).toBe("go");
    expect(calls.start).toEqual([]);
  });
  it("an unknown commit queues one check with that commit, and waits", async () => {
    const { gate, calls } = fake();
    expect(await baseCheckGate(gate)).toBe("wait");
    expect(calls.start).toEqual([C1]);
    expect(calls.log.join("\n")).toContain("base check run run-1");
  });
  it("a queue that throws before it accepted the job lets the stories go on", async () => {
    const { gate, calls } = fake({ start: () => { throw new Error("queue is down"); } });
    expect(await baseCheckGate(gate)).toBe("go");
    expect(calls.log.join("\n")).toContain("could not be queued");
  });
  it("a queue that throws after it accepted the job (the lock is taken) waits for that job", async () => {
    let held = false;
    const { gate } = fake({ locked: () => held, start: () => { held = true; throw new Error("queue file cannot be written"); } });
    expect(await baseCheckGate(gate)).toBe("wait");
  });
  it("a known green does not start a check", async () => {
    const { gate, calls } = fake({ greens: () => [{ branch: "develop", commit: C1, at: T0 }] });
    expect(await baseCheckGate(gate)).toBe("go");
    expect(calls.start).toEqual([]);
  });
  it("a check that ended with no result lets the stories go on, and none is queued again", async () => {
    const { gate, calls } = fake({ checks: () => [{ commit: C1, ended: true }] });
    expect(await baseCheckGate(gate)).toBe("go");
    expect(calls.start).toEqual([]);
  });
  it("a check that is running waits", async () => {
    const { gate, calls } = fake({ checks: () => [{ commit: C1, ended: false }] });
    expect(await baseCheckGate(gate)).toBe("wait");
    expect(calls.start).toEqual([]);
  });
  it("a red result waits and asks for the red check", async () => {
    const { gate, calls } = fake({ stops: () => [stop(0, { clean: true })] });
    expect(await baseCheckGate(gate)).toBe("wait");
    expect(calls.redSeen).toBe(1);
    expect(calls.start).toEqual([]);
  });
  it("two watchers of one repository that look at the same time queue one check", async () => {
    let locked = false;
    const starts: string[] = [];
    const slow = (): Promise<string> => new Promise((r) => setTimeout(() => r(C1), 5));
    const mk = () => fake({ locked: () => locked, head: slow, start: (h) => { starts.push(h); locked = true; return "run-1"; } }).gate;
    const both = await Promise.all([baseCheckGate(mk()), baseCheckGate(mk())]);
    expect(both).toEqual(["wait", "wait"]);
    expect(starts).toEqual([C1]);
  });
});

describe("the gate with a real scheduler and queue file", () => {
  const config = ConfigSchema.parse({ protected_branches: [], concurrency: 2 });
  let queueFile: string;
  const make = () => {
    const s = new Scheduler({ runsDir: join(tmp, "runs"), config: () => config, claudeBin, queueFile });
    s.drain();
    return s;
  };
  const lock = baseCheckLock("acme/app", "develop");
  const gateOf = (s: Scheduler, extra: Partial<BaseGate> = {}): BaseGate => ({
    repo: "acme/app", branch: "develop",
    locked: () => s.isLocked(lock),
    head: async () => C1,
    cur: () => undefined, greens: () => [], stops: () => [],
    checks: () => s.list(100).filter((r) => r.flow === "base-check").map((r) => ({ commit: String(r.vars.base_check_commit), ended: !s.isActive(r.runId) && !s.isQueued(r.runId) })),
    start: (head) =>
      s.submit(
        { kind: "run", flow: loadFlow("base-check", tmp).flow, repo: tmp, task: "t", vars: { github_repo: "acme/app", develop_branch: "develop", base_check_commit: head } },
        { lockKey: lock, source: "watcher w base-check" },
      ),
    redSeen: () => {},
    log: () => {},
    ...extra,
  });
  beforeEach(() => {
    mkdirSync(join(tmp, "runs"), { recursive: true });
    queueFile = join(tmp, "queue.json");
  });

  it("two watchers look while the job still waits in the queue: one job; a restart finds it by its lock key", async () => {
    const s = make();
    const both = await Promise.all([baseCheckGate(gateOf(s)), baseCheckGate(gateOf(s))]);
    expect(both).toEqual(["wait", "wait"]);
    expect(s.queue().pending.filter((j) => j.lockKey === lock)).toHaveLength(1);
    const again = make();
    expect(await baseCheckGate(gateOf(again))).toBe("wait");
    expect(again.queue().pending.filter((j) => j.lockKey === lock)).toHaveLength(1);
  });
  it("a queue file that cannot be written after the job got in: the stories wait for that job, no second one", async () => {
    const s = make();
    mkdirSync(`${queueFile}.tmp`); // persist() fails after the job is in the queue
    expect(await baseCheckGate(gateOf(s))).toBe("wait");
    expect(s.queue().pending.filter((j) => j.lockKey === lock)).toHaveLength(1);
    expect(await baseCheckGate(gateOf(s))).toBe("wait");
    expect(s.queue().pending.filter((j) => j.lockKey === lock)).toHaveLength(1);
  });
});

describe("the base-check flow", () => {
  const read = (name: string) => parseFlow(readFileSync(`flows/${name}.yaml`, "utf8"), name);
  it("has the clone, the shared baseline step and its stop", () => {
    const flow = read("base-check");
    expect(flow.steps.map((s) => s.id)).toEqual(["clone", "baseline_tests", "baseline_failed"]);
    const tests = flow.steps.find((s) => s.id === "baseline_tests")!;
    expect(tests.on_failure).toBe("baseline_failed");
    const story = read("issue-gitflow").steps.find((s) => s.id === "baseline_tests")!;
    expect("run" in tests && "run" in story && tests.run).toBe("run" in story ? story.run : undefined);
    expect(flow.one_per_repo).toBeFalsy();
    expect(flow.var_info?.base_check_commit?.set_by_run).toBe(true);
  });
  it("pins the commit it was asked about, and tests the commit the baseline step names", () => {
    const clone = read("base-check").steps.find((s) => s.id === "clone")!;
    const run = "run" in clone ? String(clone.run) : "";
    expect(run).toContain('git checkout -q --detach "$full"');
    expect(run).toContain('git update-ref "refs/remotes/origin/$b" "$full"');
    expect(run).toContain('case "$c" in ""|*[!0-9a-fA-F]*)');
  });
  it("the gitflow flow has the switch, on by default", () => {
    expect(read("issue-gitflow").vars.base_check).toBe("yes");
  });
});

describe("the pinned checkout in a real clone (the flow's own clone step, a temporary repository, no GitHub)", () => {
  it("checks out the commit it was asked about, and names it as origin/<develop> for the baseline, though the branch moved on", () => {
    const seed = join(tmp, "seed");
    const work = join(tmp, "work");
    const run = join(tmp, "run");
    for (const d of [seed, work, run]) mkdirSync(d);
    // real git, one case: the repository has a main, a develop at commit A, and a newer commit B on develop
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "f.txt"), "a\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "A");
    const A = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "-q", "-b", "develop");
    writeFileSync(join(seed, "f.txt"), "b\n");
    git(seed, "commit", "-qam", "B");
    const B = git(seed, "rev-parse", "HEAD");
    expect(B).not.toBe(A);

    const flow = parseFlow(readFileSync("flows/base-check.yaml", "utf8"), "base-check");
    const clone = flow.steps.find((s) => s.id === "clone")!;
    const script = ("run" in clone ? String(clone.run) : "").replaceAll("{{run.dir}}", run);
    const env: Record<string, string> = { ...(process.env as Record<string, string>), FACTORY_LOCAL_REPO_DIR: seed, FACTORY_VAR_BASE_CHECK_COMMIT: A, FACTORY_VAR_DEVELOP_BRANCH: "develop" };
    delete env.FACTORY_REPO_URL;
    const r = spawnSync("sh", ["-c", script], { cwd: work, env, encoding: "utf8" });
    expect(r.status, r.stderr || r.stdout).toBe(0);
    // the tree is the requested commit, and origin/develop (what the baseline step reads) is that commit too, not B
    expect(git(work, "rev-parse", "HEAD")).toBe(A);
    expect(git(work, "rev-parse", "origin/develop")).toBe(A);
    expect(git(work, "rev-parse", "origin/develop")).not.toBe(B);
  });
});

describe("the wording of a story held for the base check", () => {
  it("names the base branch; without the fact it is the old text", () => {
    expect(nextStep("checking", { repo: "acme/app", issue: 3, title: "T", runId: "r1" }, { baseCheck: { branch: "develop" } }).why).toContain("develop");
    expect(nextStep("checking", { repo: "acme/app", issue: 3, title: "T", runId: "r1" }).why).toBe("It is being checked for open questions");
  });
});
