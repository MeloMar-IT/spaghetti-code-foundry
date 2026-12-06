import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claimStart, clearClaims } from "../src/self-update-claim.js";
import { confirmStart, loadUpdateState, saveUpdateState, startAwaitsConfirm, startGuard, type ConfirmOptions } from "../src/self-update-state.js";
import { supervise, type PendingUpdate, type StartGuard } from "../src/supervise.js";

vi.setConfig({ testTimeout: 30_000 });

// A git repository with one commit stands for the checkout; the record lives next to it.
let root: string;
let dir: string;
let head: string;
let data: string;
let file: string;
let n = 0;

beforeAll(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "scf-confirm-"));
  dir = join(root, "checkout");
  mkdirSync(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  head = git("rev-parse", "HEAD");
});
beforeEach(() => {
  data = join(root, `data-${++n}`);
  mkdirSync(data);
  file = join(data, "self-update.json");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FROM = "a".repeat(40);
const install = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({ from: FROM, to: head, phase: "installed", stamp: 7, ...over });
const save = (p: PendingUpdate = install()) => saveUpdateState({ pending: p }, file);
const state = () => loadUpdateState(file).state;
const claims = () => readdirSync(data).filter((f) => f.includes(".claim-"));
const BROKEN = "{not json";

/** A confirmStart with short windows; `answers` are the probe results in turn (the last one repeats). */
function confirm(answers: boolean[], over: Partial<ConfirmOptions> = {}) {
  const logs: string[] = [];
  let probes = 0;
  const done = confirmStart("http://127.0.0.1:1", {
    stamp: 7, dir, file, everyMs: 5, untilMs: 20_000, graceMs: 5_000, log: (m) => logs.push(m),
    fetch: async () => answers[Math.min(probes++, answers.length - 1)]!,
    ...over,
  });
  return { done, logs, probes: () => probes };
}

/** A promise that resolves when a line holding `text` is logged. */
function lineWaiter() {
  const lines: string[] = [];
  const waits: [string, () => void][] = [];
  return {
    lines,
    log: (m: string) => {
      lines.push(m);
      for (const [text, done] of waits) if (m.includes(text)) done();
    },
    seen: (text: string) => new Promise<void>((r) => { if (lines.some((l) => l.includes(text))) r(); else waits.push([text, r]); }),
  };
}

describe("confirmStart: retries", () => {
  it("confirms after two failed probes, and says once that it tries again", async () => {
    save();
    const c = confirm([false, false, true]);
    expect(await c.done).toBe(true);
    expect(c.probes()).toBe(3);
    expect(state().pending).toBeUndefined();
    expect(state().updated).toMatchObject({ from: FROM, to: head });
    expect(c.logs.filter((l) => l.includes("asking again"))).toHaveLength(1);
  });

  it("clears the schedule of an automatic retry (#1015)", async () => {
    saveUpdateState({ pending: install(), later: { commit: head, since: "2026-01-01T00:00:00.000Z", rounds: 1 } }, file);
    expect(await confirm([true]).done).toBe(true);
    expect(state().later).toBeUndefined();
  });

  it("gives up after the window and leaves the install unconfirmed", async () => {
    save();
    const c = confirm([false], { untilMs: 1_000 });
    expect(await c.done).toBe(false);
    expect(c.probes()).toBeGreaterThan(1);
    expect(state().pending).toBeDefined();
    expect(c.logs.filter((l) => l.includes("did not answer; the start is not confirmed"))).toHaveLength(1);
    expect(claims()).toEqual([]);
  });

  it("refuses another build, another commit and an unfinished install without a probe", async () => {
    for (const p of [install({ stamp: 8 }), install({ to: "c".repeat(40) }), install({ phase: "apply" })]) {
      save(p);
      const c = confirm([true]);
      expect(await c.done).toBe(false);
      expect(c.probes()).toBe(0);
      expect(state().pending).toEqual(p);
    }
  });

  it("does not overwrite a record that changed to an unfinished install during the retries", async () => {
    save();
    let probes = 0;
    const c = confirm([], { fetch: async () => { if (++probes === 2) save(install({ phase: "apply" })); return probes >= 2; } });
    expect(await c.done).toBe(false);
    expect(state().pending?.phase).toBe("apply");
    expect(state().updated).toBeUndefined();
    expect(claims()).toEqual([]);
  });
});

describe("confirmStart: a record that cannot be read", () => {
  it("under a guard waits past the window, then holds before it probes and confirms", async () => {
    writeFileSync(file, BROKEN);
    const w = lineWaiter();
    const order: string[] = [];
    const done = confirmStart("http://127.0.0.1:1", {
      stamp: 7, dir, file, everyMs: 5, untilMs: 0, graceMs: 20_000, log: w.log, waitForRecord: true,
      onPending: () => order.push("pending"),
      fetch: async () => { order.push("probe"); return true; },
    });
    await w.seen("could not be read");
    expect(readFileSync(file, "utf8")).toBe(BROKEN);
    save();
    expect(await done).toBe(true);
    expect(order).toEqual(["pending", "probe"]);
    expect(w.lines.filter((l) => l.includes("could not be read"))).toHaveLength(1);
  });

  it("without a guard ends at once and leaves the file", async () => {
    writeFileSync(file, BROKEN);
    const c = confirm([true]);
    expect(await c.done).toBe(false);
    expect(c.probes()).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(BROKEN);
  });

  it("says that nothing is left to confirm when the repaired record has no pending install", async () => {
    writeFileSync(file, BROKEN);
    const w = lineWaiter();
    const onCleared = vi.fn();
    const c = confirm([true], { log: w.log, waitForRecord: true, onCleared });
    await w.seen("could not be read");
    saveUpdateState({}, file);
    expect(await c.done).toBe(false);
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(c.probes()).toBe(0);
  });

  it("takes no claim when the record breaks between the answer and the write, and tries again", async () => {
    save();
    const w = lineWaiter();
    let probes = 0;
    const done = confirmStart("http://127.0.0.1:1", {
      stamp: 7, dir, file, everyMs: 5, untilMs: 0, graceMs: 20_000, log: w.log, waitForRecord: true,
      fetch: async () => { if (++probes === 1) writeFileSync(file, BROKEN); return true; },
    });
    await w.seen("could not be read");
    expect(claims()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(BROKEN);
    save();
    expect(await done).toBe(true);
    expect(probes).toBe(2);
  });
});

describe("the claim", () => {
  it("goes to the first caller, again to the same one, and counts for one install", () => {
    expect(claimStart(file, install(), "confirm")).toBe(true);
    expect(claimStart(file, install(), "confirm")).toBe(true);
    expect(claimStart(file, install(), "timeout")).toBe(false);
    expect(claimStart(file, install({ stamp: 8 }), "timeout")).toBe(true);
    clearClaims(file);
    expect(claims()).toEqual([]);
    expect(claimStart(file, install(), "timeout")).toBe(true);
  });

  it("keeps the server held and lets the supervisor go on when it cannot be made", () => {
    const gone = join(data, "missing", "self-update.json");
    expect(claimStart(gone, install(), "confirm")).toBe(false);
    expect(claimStart(gone, install(), "timeout")).toBe(true);
    expect(() => clearClaims(gone)).not.toThrow();
  });

  it("does not confirm when the timeout was claimed first", async () => {
    save();
    const guard = startGuard(() => {}, { dir, file });
    expect(guard.claimTimeout!(install())).toBe(true);
    const c = confirm([true]);
    expect(await c.done).toBe(false);
    expect(state().pending).toBeDefined();
    expect(c.logs.join("\n")).toContain("the time to confirm has passed");
    guard.reset!();
    expect(claims()).toEqual([]);
  });

  it("gives no timeout claim after the server confirmed", async () => {
    save();
    expect(await confirm([true]).done).toBe(true);
    expect(startGuard(() => {}, { file }).claimTimeout!(install())).toBe(false);
  });

  it("is given back when the record cannot be written", async () => {
    save();
    // the record is written through this temporary name: a folder in its place makes the write fail
    const tmp = `${file}.${process.pid}.tmp`;
    mkdirSync(tmp);
    const w = lineWaiter();
    const c = confirm([true], { log: w.log });
    await w.seen("could not be written");
    expect(state().pending).toBeDefined();
    rmSync(tmp, { recursive: true });
    expect(await c.done).toBe(true);

    save(install({ stamp: 9 }));
    mkdirSync(tmp);
    expect(await confirm([true], { stamp: 9, untilMs: 0 }).done).toBe(false);
    expect(claimStart(file, install({ stamp: 9 }), "timeout")).toBe(true);
    expect(state().pending).toBeDefined();
  });
});

describe("what the server and the guard read", () => {
  it("holds only for an install that waits for confirmation", () => {
    expect(startAwaitsConfirm(file)).toBe(false);
    save();
    expect(startAwaitsConfirm(file)).toBe(true);
    save(install({ phase: "apply" }));
    expect(startAwaitsConfirm(file)).toBe(false);
    saveUpdateState({}, file);
    expect(startAwaitsConfirm(file)).toBe(false);
    writeFileSync(file, BROKEN);
    expect(startAwaitsConfirm(file)).toBe(false);
    expect(startGuard(() => {}, { file }).pending()).toBe("unknown");
  });
});

describe("supervise: a record that cannot be read", () => {
  type Seen = PendingUpdate | "unknown" | "throw" | undefined;

  /** A child that runs until the file `end` appears; on SIGTERM it waits for `end` too when `slowStop`. */
  function child(slowStop = false) {
    const end = join(data, "end");
    const starts = join(data, "starts");
    const script = join(data, "child.mjs");
    writeFileSync(script, `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(starts)}, "x");
// the second start (after going back) ends at once
if (process.env.FACTORY_NO_OPEN) process.exit(0);
${slowStop ? `process.on("SIGTERM", () => {});` : ""}
setInterval(() => { if (existsSync(${JSON.stringify(end)})) process.exit(0); }, 10);
`);
    return { script, end: () => writeFileSync(end, ""), started: () => existsSync(starts) };
  }

  /** Runs supervise() with a pending() that is driven by `read(call)`. */
  function run(script: string, read: (call: number) => Seen, over: Partial<StartGuard> = {}) {
    let calls = 0;
    const rolled: string[] = [];
    const logs: string[] = [];
    const waits: [number, () => void][] = [];
    const guard: StartGuard = {
      pending: () => {
        const r = read(++calls);
        for (const [at, done] of waits) if (calls >= at) done();
        if (r === "throw") throw new Error("boom");
        return r;
      },
      rollBack: async (why) => { rolled.push(why); return true; },
      healthMs: 30, pollMs: 5, graceMs: 30,
      ...over,
    };
    return {
      done: supervise(script, [], (m) => logs.push(m), guard),
      rolled, logs,
      calls: () => calls,
      reached: (at: number) => new Promise<void>((r) => { if (calls >= at) r(); else waits.push([at, r]); }),
    };
  }

  const watching = (logs: string[]) => logs.filter((l) => l.includes("still watching the start"));

  it("adopts an install that was unknown before the start, and goes back on the timeout", async () => {
    const c = child();
    const t = run(c.script, (call) => (call === 1 ? "unknown" : install()));
    expect(await t.done).toBe(0);
    expect(t.rolled).toEqual(["timeout"]);
    expect(watching(t.logs)).toHaveLength(1);
  });

  it("leaves the server alone when an unknown record is cleared, or shows a cut-off install", async () => {
    for (const later of [undefined, install({ phase: "apply" })]) {
      rmSync(join(data, "end"), { force: true });
      const c = child();
      const t = run(c.script, (call) => (call === 1 ? "unknown" : later));
      await t.reached(2);
      expect(t.calls()).toBe(2);
      c.end();
      expect(await t.done).toBe(0);
      expect(t.calls()).toBe(2); // healthy: it stopped reading
      expect(t.rolled).toEqual([]);
    }
  });

  it("does not go back when the server stops while the record was never read", async () => {
    const c = child();
    const t = run(c.script, () => "unknown");
    await t.reached(3);
    c.end();
    expect(await t.done).toBe(0);
    expect(t.rolled).toEqual([]);
  });

  it("stops nothing while the record is unknown past the deadline, and gives the grace time after it", async () => {
    for (const how of ["unknown", "throw"] as const) {
      rmSync(join(data, "end"), { force: true });
      const c = child();
      let readable = false;
      let readableAt = 0;
      let rolledAt = 0;
      let rolled = 0;
      // readable at first (it is watched), then unknown for much longer than the deadline
      const t = run(c.script, (call) => (call === 1 || readable ? install() : how), {
        graceMs: 100,
        rollBack: async (why) => { rolledAt = Date.now(); rolled++; expect(why).toBe("timeout"); return true; },
      });
      await t.reached(20); // at least 19 polls of 5 ms: past the deadline of 30 ms
      expect(rolled).toBe(0);
      readableAt = Date.now();
      readable = true;
      expect(await t.done).toBe(0);
      expect(rolled).toBe(1);
      expect(rolledAt - readableAt).toBeGreaterThanOrEqual(95);
      expect(watching(t.logs)).toHaveLength(1);
    }
  });

  it("counts a start as healthy when the record is cleared after the deadline", async () => {
    const c = child();
    let cleared = false;
    const t = run(c.script, (call) => (call === 1 ? install() : cleared ? undefined : "unknown"));
    await t.reached(20);
    cleared = true;
    await t.reached(t.calls() + 1);
    c.end();
    expect(await t.done).toBe(0);
    expect(t.rolled).toEqual([]);
  });

  it("goes on when the server claimed the install first", async () => {
    const c = child();
    let claimed = 0;
    let cleared = false;
    const t = run(c.script, () => (cleared ? undefined : install()), { claimTimeout: () => { if (++claimed === 3) cleared = true; return false; } });
    await vi.waitFor(() => expect(cleared).toBe(true), { interval: 5, timeout: 10_000 });
    await t.reached(t.calls() + 1);
    c.end();
    expect(await t.done).toBe(0);
    expect(t.rolled).toEqual([]);
    expect(claimed).toBe(3);
  });

  it("does not let a late confirmation win after the timeout was decided", async () => {
    save();
    const c = child(true); // it does not stop on SIGTERM until it is told
    const real = startGuard(() => {}, { dir, file, healthMs: 30, pollMs: 5 });
    let decided!: () => void;
    const timeout = new Promise<void>((r) => (decided = r));
    const rolled: string[] = [];
    const done = supervise(c.script, [], () => {}, {
      ...real,
      // the decision is taken only once the child runs, so it is there to ignore the signal
      claimTimeout: (p) => {
        if (!c.started()) return false;
        const won = real.claimTimeout!(p);
        decided();
        return won;
      },
      rollBack: async (why) => { rolled.push(why); return true; },
    });
    await timeout;
    expect(await confirm([true]).done).toBe(false);
    expect(state().pending).toBeDefined();
    expect(state().updated).toBeUndefined();
    c.end();
    expect(await done).toBe(0);
    expect(rolled).toEqual(["timeout"]);
  });

  it("removes old claims before each start", async () => {
    claimStart(file, install(), "confirm");
    const c = child();
    c.end();
    expect(await supervise(c.script, [], () => {}, startGuard(() => {}, { dir, file }))).toBe(0);
    expect(claims()).toEqual([]);
  });
});
