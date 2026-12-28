import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error a tool without types
import { ignoreClosedPipe, watchParent } from "../tools/test-silence.mjs";
import { stoppedTestRun } from "../src/monitor/slo-input.js";
import { readTestRuns } from "../src/steps/slot-waits.js";
import { Watched } from "./helpers/stray-procs.js";
import { stubbornShell } from "./helpers/stray-tag.js";

// test-budget: over 20 s alone (about 30 s): each case waits for the real 1 s silence limit, the grace period and the kill of
// real processes, which is what the file checks. It passes alone, so it is the timing, not the load; it predates the activity change.
// tools/test-env silence around tools/test-slot, as the test steps run it. The silence limit is 1 s here.
const TOOL = resolve("tools/test-env");
const SLOT = resolve("tools/test-slot");

/** What one case uses: its own folder and the processes it started. The cases run at the same time, so nothing is shared. */
interface Ctx {
  tmp: string;
  watched: Watched;
  /** The wrappers and callers a test spawned; whatever of them still runs afterwards is killed. */
  spawned: ChildProcess[];
}
function setup(onTestFinished: (fn: () => void) => void): Ctx {
  const c: Ctx = { tmp: mkdtempSync(join(tmpdir(), "test-silence-t-")), watched: new Watched(), spawned: [] };
  for (const name of ["first.pid", "stubborn.pid", "wrapper.pid"]) c.watched.file(join(c.tmp, name));
  onTestFinished(() => {
    c.watched.kill(); // before the folder goes: it reads the pid files
    for (const p of c.spawned) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    rmSync(c.tmp, { recursive: true, force: true });
  });
  return c;
}

const envOf = (extra: Record<string, string>): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  TMPDIR: tmpdir(),
  FACTORY_VAR_TEST_SLOTS: "0",
  FACTORY_TEST_NICE: "0",
  FACTORY_TEST_SILENCE_SEC: "1",
  FACTORY_TEST_SILENCE_GRACE_MS: "300",
  FACTORY_TEST_SLOT_TRACK_MS: "100",
  ...extra,
});
const args = (c: Ctx, cmd: string) => [TOOL, "silence", SLOT, join(c.tmp, "slots"), "sh", "-c", cmd];

/** Runs a command and waits for it to end, with a deadline; a spawn error rejects. */
function finish(child: ChildProcess, ms = 30_000): Promise<number | null> {
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
}

/** Like the flows: stdout and stderr go to one file. */
async function toFile(c: Ctx, cmd: string, extra: Record<string, string> = {}) {
  const log = join(c.tmp, "tests.log");
  const fd = openSync(log, "w");
  try {
    const child = spawn(process.execPath, args(c, cmd), { cwd: c.tmp, env: envOf(extra), stdio: ["ignore", fd, fd] });
    c.spawned.push(child);
    const status = await finish(child);
    return { status, out: readFileSync(log, "utf8") };
  } finally {
    closeSync(fd);
  }
}
const runs = (c: Ctx) => readFileSync(join(c.tmp, "runs"), "utf8").trim().split("\n").length;
const lastLine = (out: string) => out.trimEnd().split("\n").at(-1);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Waits until `ready()` holds, with a deadline. */
const until = async (ready: () => boolean, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const pidIn = async (c: Ctx, name: string) => {
  const file = join(c.tmp, name);
  await until(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"), name);
  return Number(readFileSync(file, "utf8"));
};

describe.concurrent("test-env silence", () => {
  // A test of a batch search (#1867): the rerun is counted in batch.json before it starts, and the limits hold for it too.
  const batch = (c: Ctx, here: number) => {
    const file = join(c.tmp, "batch.json");
    writeFileSync(file, JSON.stringify({ id: "r1", items: [], started: Date.now(), ledgerBase: 0, runs: { github: 0, here, reused: 0 }, tests: here }));
    return { env: { FACTORY_BATCH_RUN_DIR: c.tmp, FACTORY_RUN_ID: "r1" }, here: () => JSON.parse(readFileSync(file, "utf8")).runs.here as number };
  };

  it("counts the rerun of a batch search before it starts, so a rerun that is cut off is still counted", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const b = batch(c, 1); // the first run is counted already
    const child = spawn(process.execPath, args(c, "echo run >> runs; sleep 60"), { cwd: c.tmp, env: envOf(b.env), stdio: "ignore" });
    c.spawned.push(child);
    await until(() => existsSync(join(c.tmp, "runs")) && runs(c) === 2, "the second run");
    child.kill("SIGTERM"); // the step is cancelled while the second run goes on
    await finish(child);
    expect(b.here()).toBe(2);
    // The resumed step counts its first run on top of the cut-off one.
    const resumed = spawnSync(process.execPath, [resolve("tools/develop-batch.mjs"), "ran", c.tmp], {
      env: { ...process.env, ...b.env, FACTORY_TOOLS: resolve("tools") },
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    expect(resumed.status).toBe(0);
    expect(b.here()).toBe(3);
  });

  it("does not run the tests of a batch search once more when the search is at its limit", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const b = batch(c, 12);
    const r = await toFile(c, "echo run >> runs; sleep 60", b.env);
    expect(r.status).toBe(125);
    expect(lastLine(r.out)).toMatch(/^test-silence: stopped — .*the batch search allows no other test run$/);
    expect(r.out).toContain("the search needed 12 test runs");
    expect(runs(c)).toBe(1);
    expect(b.here()).toBe(12);
  });

  it("stops a silent command, runs it once more, and counts the activity of the second run only", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    // Each run records one activity line; the stopped run's line must not be counted again.
    const activity = join(c.tmp, "activity.jsonl");
    const r = await toFile(
      c,
      'echo x >> runs; echo x >> "$FACTORY_TEST_ACTIVITY_FILE"; echo start; if [ ! -f again ]; then touch again; sleep 60; fi; echo done',
      { FACTORY_TEST_ACTIVITY_FILE: activity },
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain("run once more");
    expect(lastLine(r.out)).toBe("done");
    expect(runs(c)).toBe(2);
    expect(readFileSync(activity, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("records a stopped attempt in the test-runs record, so a noisy failed rerun still shows it (#1858)", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const waits = join(c.tmp, "waits");
    mkdirSync(waits);
    // the first attempt hangs; the rerun prints more than the 150 lines a flow keeps and fails
    const r = await toFile(c, 'if [ ! -f again ]; then touch again; echo start; sleep 60; fi; i=0; while [ $i -lt 200 ]; do echo "line $i"; i=$((i+1)); done; exit 1', { FACTORY_TEST_SLOT_WAIT_DIR: waits });
    expect(r.status).toBe(1);
    const kept = r.out.trimEnd().split("\n").slice(-150).join("\n");
    expect(kept).not.toContain("run once more"); // the marker line is cut, as in the flow's `tail -150`
    expect(readTestRuns(waits)?.stopped).toBe(1);
    expect(stoppedTestRun({ exitCode: 1, output: kept, testRuns: readTestRuns(waits) })).toBe(true);
  });

  it("does not rerun when the stop cannot be recorded, and ends with exit 124 (#1858)", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const waits = join(c.tmp, "waits");
    mkdirSync(join(waits, "test-runs"), { recursive: true }); // a folder where the record file belongs: no line can be added
    const r = await toFile(c, "echo x >> runs; sleep 60", { FACTORY_TEST_SLOT_WAIT_DIR: waits });
    expect(r.status).toBe(124);
    expect(lastLine(r.out)).toContain("could not be recorded");
    expect(runs(c)).toBe(1);
  });

  it("fails after a second hang, with a last line that says so", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const r = await toFile(c, "echo x >> runs; sleep 60");
    expect(r.status).toBe(125);
    expect(lastLine(r.out)).toBe("test-silence: stopped — no output for 20 min, twice");
    expect(runs(c)).toBe(2);
  });

  it("ends every process of the first run, also one that ignores SIGTERM, before the second starts", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    // the second run notes whether the first one's stubborn child is still there
    const r = await toFile(
      c,
      `if [ ! -f first.pid ]; then ${stubbornShell(join(c.tmp, "first.pid"))} & wait; ` +
        'else if kill -0 "$(cat first.pid)" 2>/dev/null; then echo STILL-ALIVE; else echo GONE; fi; fi',
    );
    expect(r.out).toContain("GONE");
    expect(r.out).not.toContain("STILL-ALIVE");
    expect(r.status).toBe(0);
    expect(alive(Number(readFileSync(join(c.tmp, "first.pid"), "utf8")))).toBe(false);
  });

  it("does not retry again when the second run fails after a hang", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const r = await toFile(c, "echo x >> runs; if [ ! -f again ]; then touch again; sleep 60; fi; exit 3");
    expect(r.status).toBe(3);
    expect(r.out).toContain("test-silence: no output");
    expect(runs(c)).toBe(2);
  });

  it("does not stop a command with steady output, and passes the exit code through", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const r = await toFile(c, "echo x >> runs; for i in 1 2 3 4 5 6; do echo $i; sleep 0.3; done; exit 3");
    expect(r.status).toBe(3);
    expect(r.out).not.toContain("test-silence");
    expect(runs(c)).toBe(1);
  });

  it("works when the output is a pipe", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const child = spawn(process.execPath, args(c, "echo out; echo err >&2"), { cwd: c.tmp, env: envOf({}), stdio: ["ignore", "pipe", "pipe"] });
    c.spawned.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout += String(d)));
    child.stderr!.on("data", (d) => (stderr += String(d)));
    expect(await finish(child)).toBe(0);
    expect(stdout).toContain("out");
    expect(stderr).toContain("err");
  });

  it("does not count a wait for a test slot as silence", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    mkdirSync(join(c.tmp, "waits"));
    const r = await toFile(c, 'touch waits/1-1.wait; sleep 2; mv waits/1-1.wait waits/1-1.done; echo done', { FACTORY_TEST_SLOT_WAIT_DIR: join(c.tmp, "waits") });
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("test-silence");
  });

  it("is off with 0 minutes, and hides the engine's stop file from the tests", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const r = await toFile(c, 'sleep 1.5; echo "stop=[$FACTORY_ENV_STOP_FILE] pgid=[$FACTORY_TEST_SLOT_PGID_FILE]"', { FACTORY_VAR_TEST_SILENCE_MINUTES: "0", FACTORY_ENV_STOP_FILE: join(c.tmp, "x") });
    expect(r.status).toBe(0);
    expect(r.out).toContain("stop=[] pgid=[]");
    expect(r.out).not.toContain("test-silence");
  });

  it("uses 20 minutes for a value out of range, and says so", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    expect((await toFile(c, "true", { FACTORY_VAR_TEST_SILENCE_MINUTES: "9999" })).out).toContain("using 20");
  });

  it("a cancel ends every process and starts no second run", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const child = spawn(process.execPath, args(c, `echo x >> runs; ${stubbornShell(join(c.tmp, "stubborn.pid"))} & wait`), {
      cwd: c.tmp,
      env: envOf({ FACTORY_TEST_SILENCE_SEC: "600" }),
      stdio: "ignore",
    });
    c.spawned.push(child);
    const ended = new Promise((done) => child.on("exit", done));
    const pid = await pidIn(c, "stubborn.pid");
    child.kill("SIGTERM");
    await ended;
    expect(alive(pid)).toBe(false);
    expect(runs(c)).toBe(1);
  }, 20_000);

  /** A caller (a shell) that starts the wrapper around `cmd`, notes its pid and waits. `to` is the wrapper's redirect. */
  function caller(c: Ctx, cmd: string, to: string, stdio: "ignore" | "pipe") {
    const sh = spawn("sh", ["-c", `"$NODE" "$TOOL" silence "$SLOT" "$SLOTS" sh -c "$CMD" ${to} & echo $! > wrapper.pid; wait`], {
      cwd: c.tmp,
      env: envOf({ FACTORY_TEST_SILENCE_SEC: "600", NODE: process.execPath, TOOL, SLOT, SLOTS: join(c.tmp, "slots"), CMD: cmd }),
      stdio: ["ignore", stdio, stdio],
      detached: true,
    });
    c.spawned.push(sh);
    c.watched.group(sh.pid!);
    return sh;
  }
  /** SIGKILLs the caller once the command is up, then waits for the wrapper and the stubborn child to be gone. */
  async function killCaller(c: Ctx, sh: ChildProcess) {
    const stubborn = await pidIn(c, "stubborn.pid");
    const wrapper = await pidIn(c, "wrapper.pid");
    const ended = new Promise((done) => sh.on("exit", done));
    sh.kill("SIGKILL");
    await ended;
    sh.stdout?.destroy();
    sh.stderr?.destroy();
    await until(() => !alive(stubborn) && !alive(wrapper), "the wrapper and its command to end");
    expect(runs(c)).toBe(1);
  }

  it("a wrapper whose caller is killed with SIGKILL ends its command and exits", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const sh = caller(c, `echo x >> runs; ${stubbornShell(join(c.tmp, "stubborn.pid"))} & wait`, "> tests.log 2>&1", "ignore");
    await killCaller(c, sh);
    expect(readFileSync(join(c.tmp, "tests.log"), "utf8")).not.toContain("run once more");
  }, 30_000);

  it("does so too when its output was a pipe that is now closed", async ({ onTestFinished }) => {
    const c = setup(onTestFinished);
    const ticks = 'end=$(( $(date +%s) + 120 )); while [ "$(date +%s)" -lt "$end" ]; do echo tick; echo tock >&2; sleep 0.1; done';
    // the ticks ignore SIGTERM too: they go on writing into the closed pipe until the SIGKILL
    const sh = caller(c, `echo x >> runs; (trap "" TERM; ${ticks}) & ${stubbornShell(join(c.tmp, "stubborn.pid"))} & wait`, "", "pipe");
    let out = "";
    sh.stdout!.on("data", (d) => (out += String(d)));
    sh.stderr!.resume();
    await until(() => out.includes("tick"), "output through the pipe");
    await killCaller(c, sh);
  }, 30_000);
});

describe("watchParent", () => {
  afterEach(() => vi.useRealTimers());

  it("calls gone once when the parent pid changes", () => {
    vi.useFakeTimers();
    let parent = process.ppid;
    const gone = vi.fn();
    watchParent(gone, 10, () => parent);
    vi.advanceTimersByTime(50);
    expect(gone).not.toHaveBeenCalled();
    parent = 1;
    vi.advanceTimersByTime(50);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("calls gone when the first parent is no more, also while the parent pid reads the same", () => {
    vi.useFakeTimers();
    const ended = spawnSync("true").pid!;
    const gone = vi.fn();
    watchParent(gone, 10, () => ended);
    vi.advanceTimersByTime(50);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("a process under pid 1 from the start has lost its parent: gone is called at once, with no timer", () => {
    vi.useFakeTimers();
    const gone = vi.fn();
    watchParent(gone, 10, () => 1);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("calls nothing after it is stopped", () => {
    vi.useFakeTimers();
    let parent = process.ppid;
    const gone = vi.fn();
    watchParent(gone, 10, () => parent)();
    parent = 1;
    vi.advanceTimersByTime(50);
    expect(gone).not.toHaveBeenCalled();
  });

  it("only a closed pipe is ignored on the outputs; any other error is thrown", () => {
    for (const code of ["EPIPE", "ERR_STREAM_DESTROYED"]) expect(() => ignoreClosedPipe(Object.assign(new Error("x"), { code }))).not.toThrow();
    expect(() => ignoreClosedPipe(Object.assign(new Error("disk full"), { code: "ENOSPC" }))).toThrow("disk full");
  });
});
