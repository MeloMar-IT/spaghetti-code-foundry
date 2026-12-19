import { EventEmitter } from "node:events";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadUpdateState, rollBack, startGuard, updateState, type GitRun, type UpdateStep } from "../src/self-update-state.js";
import { supervise } from "../src/supervise.js";
import { STEPS, fixture, removeFixtures } from "./helpers/self-update.js";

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

  type Answer = { ok: boolean; out: string };
  const yes = (out: string): Answer => ({ ok: true, out });
  const no = (out: string): Answer => ({ ok: false, out });

  /** Git as a script: HEAD is `to` on main with a clean tree until `reset` moves it to `from`. A hook answers in place of the default. */
  function fakeGit(o: { head?: string; revParse?: (n: number) => Answer | undefined; status?: (wasReset: boolean) => Answer | undefined; branch?: (wasReset: boolean) => Answer | undefined } = {}) {
    const calls: string[] = [];
    let head = o.head ?? TO;
    let revs = 0;
    let wasReset = false;
    const run: GitRun = async (_dir, args) => {
      calls.push(args[0] ?? "");
      if (args[0] === "rev-parse") return o.revParse?.(++revs) ?? yes(head);
      if (args[0] === "symbolic-ref") return o.branch?.(wasReset) ?? yes("main");
      if (args[0] === "--no-optional-locks") return o.status?.(wasReset) ?? yes("");
      if (args[0] === "reset") {
        head = FROM;
        wasReset = true;
        return yes("");
      }
      if (args[0] === "diff") return yes("");
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    return { run, calls };
  }

  async function goBack(run: GitRun, o: { onLog?: (m: string) => void; stopped?: () => boolean; redact?: (text: string) => string } = {}) {
    const pending = { from: FROM, to: TO, phase: "apply" as const };
    updateState((s) => { s.pending = pending; }, file);
    const logs: string[] = [];
    const log = (m: string) => {
      logs.push(m);
      o.onLog?.(m);
    };
    const ok = await rollBack({ why: "apply", pending, log, dir, file, steps: [BUILD], stepRetryWaitMs: 0, run, stopped: o.stopped, redact: o.redact });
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
    const { run, calls } = fakeGit({ branch: () => no("") });
    const { ok, logs, state } = await goBack(run);
    expect(ok).toBe(false);
    expect(calls).not.toContain("reset");
    expect(logs).toContain("git could not reset the checkout: git symbolic-ref HEAD failed:");
    expect(state.pending).toBeUndefined();
    expect(state.failed).toMatchObject({ backOk: false, lines: ["git could not reset the checkout: git symbolic-ref HEAD failed:"] });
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
