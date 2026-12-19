// test-budget: about 24 s alone on a busy machine, most of it loading the sources (the tests take about 8 s, mostly real git).
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync,renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git as runGit, loadUpdateState, rollBack, startGuard, updateState, type GitRun, type RollBackOptions, type UpdateState, type UpdateStep } from "../src/self-update-state.js";
import { supervise } from "../src/supervise.js";
import { STEPS, fixture, git, removeFixtures } from "./helpers/self-update.js";

// While `fake.on` is set, `spawn` returns a child that exits 0 at once: the unit cases run no build process. Other spawns are real.
const fake = vi.hoisted(() => ({ on: false }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    if (!fake.on) return actual.spawn(...args);
    // only what runStep uses: the two output streams, `close` and `error`
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: undefined });
    process.nextTick(() => child.emit("close", 0));
    return child;
  };
  return { ...actual, spawn };
});

afterAll(() => {
  removeFixtures();
});

describe("going back when a check of the checkout fails (fake git)", () => {
  beforeEach(() => {
    fake.on = true;
  });
  afterEach(() => {
    fake.on = false;
  });
  const FROM = "a".repeat(40);
  const TO = "b".repeat(40);
  const OTHER = "c".repeat(40);
  const BUILD: UpdateStep = { name: "build", cmd: process.execPath, args: ["-e", ""] };
  const UNREADABLE = "the checkout could not be read, so going back is left for the next start: ";
  const CHANGED = "the checkout changed, so it was left as it is";
  let dir = "";
  let file = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-rollback-probe-"));
    file = join(dir, "self-update.json");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  type Answer = { ok: boolean; out: string; code?: number };
  const yes = (out: string): Answer => ({ ok: true, out });
  const no = (out: string): Answer => ({ ok: false, out });

  /** Git as a script: HEAD is `to` on main with a clean tree until `reset` moves it to `from`. A hook answers in place of the default. */
  function fakeGit(o: { head?: string; revParse?: (n: number) => Answer | undefined; status?: (wasReset: boolean) => Answer | undefined; branch?: (wasReset: boolean) => Answer | undefined; reset?: (n: number) => (Answer & { stays?: boolean }) | undefined } = {}) {
    const calls: string[] = [];
    let head = o.head ?? TO;
    let revs = 0;
    let resets = 0;
    let wasReset = false;
    const run: GitRun = async (_dir, args) => {
      calls.push(args[0] ?? "");
      if (args[0] === "rev-parse") return o.revParse?.(++revs) ?? yes(head);
      if (args[0] === "symbolic-ref") return o.branch?.(wasReset) ?? yes("main");
      if (args[0] === "--no-optional-locks") return o.status?.(wasReset) ?? yes("");
      if (args[0] === "reset") {
        const answer = o.reset?.(++resets);
        if (!answer?.stays) {
          head = FROM;
          wasReset = true;
        }
        return answer ?? yes("");
      }
      if (args[0] === "diff") return yes("");
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    return { run, calls };
  }

  type GoBack = { onLog?: (m: string) => void; stopped?: () => boolean; redact?: (text: string) => string; why?: RollBackOptions["why"]; lines?: string[]; seed?: UpdateState };
  /** `seed`: written to the record before the call (default: a cut-off install). `pending` is read from it, as the supervisor does. */
  async function goBack(run: GitRun, o: GoBack = {}) {
    updateState((s) => { Object.assign(s, o.seed ?? { pending: { from: FROM, to: TO, phase: "apply" } }); }, file);
    const pending = loadUpdateState(file).state.pending;
    const logs: string[] = [];
    const log = (m: string) => {
      logs.push(m);
      o.onLog?.(m);
    };
    const ok = await rollBack({ why: o.why ?? "apply", lines: o.lines, pending, log, dir, file, steps: [BUILD], stepRetryWaitMs: 0, run, stopped: o.stopped, redact: o.redact });
    return { ok, logs: logs.join("\n"), state: loadUpdateState(file).state };
  }

  it("tries the first HEAD read again and then resets", async () => {
    const { run, calls } = fakeGit({ revParse: (n) => (n === 1 ? no("fatal: busy") : undefined) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(true);
    expect(calls).toContain("reset");
    expect(state.failed).toMatchObject({ backOk: true });
    expect(state.pending).toBeUndefined();
    expect(logs).toContain("the check of the checkout failed (try 1 of 3)");
    expect(logs).not.toContain("the checkout changed");
  });

  it("keeps the recovery and logs git's cleaned error when HEAD cannot be read", async () => {
    const token = `ghp_${"x".repeat(12)}`; // clearly fake
    const { run, calls } = fakeGit({ revParse: () => no(`fatal: ${dir}/.git/HEAD ${token} hidden-part`) });
    const { ok, logs, state } = await goBack(run, { redact: (t) => t.replaceAll("hidden-part", "***") });
    expect(ok).toBe(false);
    expect(calls).not.toContain("reset");
    expect(state.pending).toMatchObject({ from: FROM, to: TO, phase: "apply" });
    expect(state.failed).toBeUndefined();
    expect(logs).toContain("the check of the checkout failed (try 3 of 3); no more tries");
    expect(logs).toContain(`${UNREADABLE}git rev-parse HEAD failed: fatal: …/.git/HEAD <token> ***`);
    expect(logs).not.toContain(dir);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain("hidden-part");
    expect(logs).not.toContain("the checkout changed");
  });

  it("keeps the recovery when the checks before the reset cannot read the checkout", async () => {
    // HEAD reads `to` at once; the three tries of the checks before the reset then fail (rev-parse calls 2, 3 and 4)
    const { run, calls } = fakeGit({ revParse: (n) => (n === 1 ? undefined : no(`fatal: busy ${n}`)) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(calls).not.toContain("reset");
    expect(logs).toContain(`${UNREADABLE}git rev-parse HEAD failed: fatal: busy 4`);
    expect(logs).not.toContain(CHANGED);
    expect(state.pending).toMatchObject({ from: FROM, to: TO, phase: "apply" });
    expect(state.failed).toBeUndefined();
  });

  it("a detached HEAD at `to` keeps today's reset message and clears the record", async () => {
    // no branch at `to`: the checks before the reset fail on symbolic-ref every try, which is a failed reset, not an unreadable checkout
    const { run, calls } = fakeGit({ branch: () => ({ ok: false, out: "", code: 1 }) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(calls).not.toContain("reset");
    expect(logs).toContain("git could not reset the checkout: git symbolic-ref HEAD failed:");
    expect(state.pending).toBeUndefined();
    expect(state.failed).toMatchObject({ backOk: false, lines: ["git could not reset the checkout: git symbolic-ref HEAD failed:"] });
  });

  it.each([
    ["timed out", no("timed out")],
    ["fatal: unable to read HEAD", { ok: false, out: "fatal: unable to read HEAD", code: 128 }],
  ])("keeps the recovery when git cannot answer the branch check: %s", async (out, answer) => {
    const { run, calls } = fakeGit({ branch: () => answer });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(calls).not.toContain("reset");
    expect(logs).toContain(`${UNREADABLE}git symbolic-ref HEAD failed: ${out}`);
    expect(state.pending).toMatchObject({ from: FROM, to: TO, phase: "apply" });
    expect(state.failed).toBeUndefined();
  });

  it("resets after a branch check that failed once", async () => {
    let checks = 0;
    const { run } = fakeGit({ branch: () => (++checks === 1 ? no("timed out") : undefined) });
    const { ok, state } = await goBack(run);
    expect(ok).toBe(true);
    expect(state.failed).toMatchObject({ backOk: true });
  });

  /** HEAD is read once; every check after that fails. */
  const unreadableGit = () => fakeGit({ revParse: (n) => (n === 1 ? undefined : no("fatal: busy")) });
  const TESTED = { commit: TO, at: "2026-01-01T00:00:00.000Z" };

  it("a timed-out start whose checks cannot read the checkout keeps its cause for the second start", async () => {
    const seed: UpdateState = { pending: { from: FROM, to: TO, phase: "installed", stamp: 1 }, tested: TESTED };
    const a = await goBack(unreadableGit().run, { why: "timeout", seed });
    expect(a.ok).toBe(false);
    expect(a.state.pending).toMatchObject({ phase: "apply", why: "timeout" });
    expect(a.state.tested?.commit).toBe(TO);
    expect(a.state.failed).toBeUndefined();

    const b = await goBack(fakeGit().run, { why: "interrupted", seed: {} });
    expect(b.ok).toBe(true);
    expect(b.state.failed).toMatchObject({ commit: TO, stage: "start", startTries: 1, load: true, backOk: true });
    expect(b.state.tested?.commit).toBe(TO);
    expect(b.state.later).toBeUndefined();
    expect(b.state.pending).toBeUndefined();
    expect(a.logs).toContain("the server did not answer in time");
    expect(b.logs).toContain("the server did not answer in time");
  });

  it("stores the output lines cut to the record's limits and brings them back", async () => {
    const a = await goBack(unreadableGit().run, { lines: ["x".repeat(400), "b"] });
    const stored = ["x".repeat(300), "b"];
    expect(loadUpdateState(file).broken).toBe(false);
    expect(a.state.pending?.lines).toEqual(stored);

    const b = await goBack(fakeGit().run, { why: "interrupted", seed: {} });
    expect(b.state.failed).toMatchObject({ stage: "apply", lines: stored });
  });

  it("resumes an older record without a cause as a cut-off install", async () => {
    const seed: UpdateState = { pending: { from: FROM, to: TO, phase: "apply" }, tested: TESTED };
    const { state, logs } = await goBack(fakeGit().run, { why: "interrupted", seed });
    expect(logs).toContain("the install was cut off");
    expect(state.failed).toMatchObject({ stage: "apply" });
    expect(state.tested).toBeUndefined();
  });

  it("an explicit cause wins over the stored one", async () => {
    const seed: UpdateState = { pending: { from: FROM, to: TO, phase: "apply", why: "timeout", lines: ["old"] } };
    const { state } = await goBack(fakeGit().run, { why: "apply", seed });
    expect(state.failed).toMatchObject({ stage: "apply" });
    expect(state.failed?.lines).toBeUndefined();
  });

  it("tries the check after the reset again", async () => {
    // rev-parse 1: the first read; 2: before the reset; 3: the first check after it
    const { run } = fakeGit({ revParse: (n) => (n === 3 ? no("fatal: busy") : undefined) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(true);
    expect(logs).toContain(`the check of ${FROM.slice(0, 7)} failed (try 1 of 3)`);
    expect(state.failed).toMatchObject({ backOk: true });
  });

  it("finishes going back on a second call after the check after the reset could not read", async () => {
    const first = fakeGit({ status: (wasReset) => (wasReset ? no("fatal: locked") : undefined) });
    const a = await goBack(first.run);
    expect(a.ok).toBe(false);
    expect(a.logs).toContain(`${UNREADABLE}git status --porcelain failed: fatal: locked`);
    expect(a.state.pending).toMatchObject({ phase: "apply" });
    expect(a.state.failed).toBeUndefined();
    const second = fakeGit({ head: FROM });
    const b = await goBack(second.run);
    expect(b.ok).toBe(true);
    expect(second.calls).not.toContain("reset");
    expect(b.state.failed).toMatchObject({ commit: TO, back: FROM, backOk: true });
  });

  it("goes back with a detached HEAD after the reset", async () => {
    const { run } = fakeGit({ branch: (wasReset) => (wasReset ? no("") : undefined) });
    expect((await goBack(run)).ok).toBe(true);
  });

  it("leaves a checkout at another commit as it is", async () => {
    const { run, calls } = fakeGit({ head: OTHER });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(calls).not.toContain("reset");
    expect(logs).toContain(CHANGED);
    expect(state.pending).toBeUndefined();
    expect(state.failed).toMatchObject({ backOk: false });
  });

  it("leaves a dirty tree after the reset as it is, without another try", async () => {
    const { run } = fakeGit({ status: (wasReset) => (wasReset ? yes(" M app.txt") : undefined) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(logs).toContain(CHANGED);
    expect(logs).not.toContain("try 1 of 3");
    expect(state.pending).toBeUndefined();
    expect(state.failed).toMatchObject({ backOk: false });
  });

  const LANDED = "reported a failure, but the checkout is at";
  const resetsIn = (calls: string[]) => calls.filter((c) => c === "reset").length;

  it("goes on when the reset moved HEAD but reported a failure", async () => {
    const { run, calls } = fakeGit({ reset: () => no("timed out") });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(true);
    expect(resetsIn(calls)).toBe(1);
    expect(logs).toContain(`${LANDED} ${FROM.slice(0, 7)}, so going back goes on: git reset --hard failed: timed out`);
    expect(logs).toContain(`went back to ${FROM.slice(0, 7)}`);
    expect(logs).not.toContain(CHANGED);
    expect(state.failed).toMatchObject({ backOk: true });
    expect(state.failed?.lines).toBeUndefined();
    expect(state.pending).toBeUndefined();
  });

  it("sees a moved checkout on a later try when the reads after the reset failed twice", async () => {
    let reads = 0;
    const { run, calls } = fakeGit({ reset: () => no("timed out"), status: (wasReset) => (wasReset && ++reads <= 2 ? no("fatal: locked") : undefined) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(true);
    expect(resetsIn(calls)).toBe(1);
    expect(logs).not.toContain(CHANGED);
    expect(state.failed).toMatchObject({ backOk: true });
  });

  it("keeps the recovery when the checkout cannot be read after a failed reset", async () => {
    const first = fakeGit({ reset: () => no("timed out"), status: (wasReset) => (wasReset ? no("fatal: locked") : undefined) });
    const a = await goBack(first.run);
    expect(a.ok).toBe(false);
    expect(resetsIn(first.calls)).toBe(1);
    expect(a.logs).toContain(`${UNREADABLE}git status --porcelain failed: fatal: locked`);
    expect(a.logs).not.toContain(CHANGED);
    expect(a.state.pending).toMatchObject({ phase: "apply" });
    expect(a.state.failed).toBeUndefined();

    const second = fakeGit({ head: FROM });
    const b = await goBack(second.run, { why: "interrupted", seed: {} });
    expect(b.ok).toBe(true);
    expect(second.calls).not.toContain("reset");
    expect(b.state.failed).toMatchObject({ backOk: true });
  });

  it("keeps the recovery when only the last reset took effect and the reads then fail", async () => {
    const { run, calls } = fakeGit({
      reset: (n) => ({ ...no("timed out"), stays: n < 3 }),
      status: (wasReset) => (wasReset ? no("fatal: locked") : undefined),
    });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(resetsIn(calls)).toBe(3);
    expect(logs).toContain(UNREADABLE);
    expect(logs).not.toContain(CHANGED);
    expect(state.pending).toMatchObject({ phase: "apply" });
    expect(state.failed).toBeUndefined();
  });

  it("leaves a dirty tree after a failed reset that moved HEAD", async () => {
    const { run, calls } = fakeGit({ reset: () => no("timed out"), status: (wasReset) => (wasReset ? yes(" M app.txt") : undefined) });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(resetsIn(calls)).toBe(1);
    expect(logs).toContain(CHANGED);
    expect(logs).not.toContain(LANDED);
    expect(state.pending).toBeUndefined();
    expect(state.failed).toMatchObject({ backOk: false });
  });

  it("stops during the tries of the first HEAD read", async () => {
    let stop = false;
    const { run } = fakeGit({ revParse: () => no("fatal: busy") });
    const { ok, logs, state } = await goBack(run, { onLog: (m) => { if (m.includes("try 1 of 3")) stop = true; }, stopped: () => stop });
    expect(ok).toBe(false);
    expect(logs).not.toContain("try 2 of 3");
    expect(logs).not.toContain(UNREADABLE);
    expect(state.pending).toMatchObject({ phase: "apply" });
    expect(state.failed).toBeUndefined();
  });
});

describe("going back across two starts (real git)", () => {
  it("git exits with code 1 for the branch check of a detached HEAD", async () => {
    const f = fixture();
    const branch = () => runGit(f.install, ["symbolic-ref", "--short", "-q", "HEAD"]);
    expect(await branch()).toEqual({ ok: true, out: "main" });
    git(f.install, "checkout", "--detach");
    expect(await branch()).toMatchObject({ ok: false, code: 1 });
  });

  it("finishes at the second start after git could not read the checkout", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n" });
    f.takeIn(v2);
    updateState((s) => { s.pending = { from: v1, to: v2, phase: "apply" }; }, f.file);
    const logs: string[] = [];
    const log = (m: string) => { logs.push(m); };
    const start = () => supervise(join(f.install, "server.mjs"), [], log, startGuard(log, { dir: f.install, file: f.file, steps: STEPS, stepRetryWaitMs: 0 }));

    const head = join(f.install, ".git", "HEAD");
    renameSync(head, `${head}.away`);
    try {
      await start();
    } finally {
      renameSync(`${head}.away`, head);
    }
    expect(f.state().pending).toMatchObject({ phase: "apply" });
    expect(f.state().failed).toBeUndefined();
    expect(logs.join("\n")).toContain("could not be read");
    expect(f.head()).toBe(v2);

    await start();
    expect(f.head()).toBe(v1);
    expect(f.state().pending).toBeUndefined();
    expect(f.state().failed).toMatchObject({ commit: v2, back: v1, backOk: true });
  });
});

describe("going back when the reset reports a failure after it moved the checkout (real git)", () => {
  it("installs and builds the previous version", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish({ "app.txt": "v2\n", "package.json": "{}\n" });
    f.takeIn(v2);
    execFileSync("sh", ["build.sh"], { cwd: f.install });
    expect(f.dist()).toBe("v2");
    updateState((s) => { s.pending = { from: v1, to: v2, phase: "apply" }; }, f.file);
    let resets = 0;
    const run: GitRun = async (dir, args) => {
      const answer = await runGit(dir, args);
      if (args[0] !== "reset") return answer;
      resets++;
      return { ok: false, out: "timed out" };
    };
    // the marker is an ignored file, so the checkout stays clean
    const install: UpdateStep = { name: "install", cmd: "sh", args: ["-c", "echo ran >> break-installed"] };
    const steps = [install, ...STEPS.filter((s) => s.name === "build")];

    const ok = await rollBack({ why: "apply", log: () => {}, dir: f.install, file: f.file, steps, stepRetryWaitMs: 0, run });

    expect(ok).toBe(true);
    expect(resets).toBe(1);
    expect(f.head()).toBe(v1);
    expect(existsSync(join(f.install, "break-installed"))).toBe(true);
    expect(f.dist()).toBe("v1");
    expect(f.state().failed).toMatchObject({ commit: v2, back: v1, backOk: true });
    expect(f.state().pending).toBeUndefined();
  });
});
