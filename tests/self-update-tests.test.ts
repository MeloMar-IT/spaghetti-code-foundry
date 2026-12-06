import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runStep, type UpdateStep } from "../src/self-update-state.js";
import { configuredTestSlots, failingTests, markFinder, slotPostponed, slotStep } from "../src/self-update-tests.js";

describe("failingTests", () => {
  it("reads FAIL lines with the file and the whole name", () => {
    expect(failingTests(" FAIL  tests/a.test.ts > suite > adds numbers\n FAIL  tests/b.test.ts > works\n")).toEqual(["tests/a.test.ts > suite > adds numbers", "tests/b.test.ts > works"]);
  });

  it("strips colours and de-duplicates", () => {
    const line = "\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m tests/a.test.ts > adds";
    expect(failingTests(`${line}\n${line}\n`)).toEqual(["tests/a.test.ts > adds"]);
    expect(failingTests(" FAIL  tests/a.test.ts > adds\n FAIL  tests/a.test.ts > adds\n")).toEqual(["tests/a.test.ts > adds"]);
  });

  it("reads × lines without the time and the retry note", () => {
    expect(failingTests("   × alone 12ms\n   × again (retry x2)\n   × plain\n")).toEqual(["alone", "again", "plain"]);
  });

  it("reads FAIL and × lines with a project label", () => {
    for (const label of ["|main| ", "main  "]) {
      const out = ` FAIL  ${label}tests/a.test.ts > adds\n × ${label}tests/a.test.ts > adds 3ms\n × ${label}tests/b.test.ts > other 2ms (retry x1)\n`;
      expect(failingTests(out)).toEqual(["tests/a.test.ts > adds", "tests/b.test.ts > other"]);
    }
    expect(failingTests("\x1b[41m FAIL \x1b[49m \x1b[46m main \x1b[49m tests/a.test.ts > adds\n")).toEqual(["tests/a.test.ts > adds"]);
  });

  it("keeps a bare × name with two spaces as it was", () => {
    expect(failingTests("   × adds  numbers 2ms\n")).toEqual(["adds  numbers"]);
  });

  it("does not add a × name that a FAIL name already has", () => {
    const out = " FAIL  tests/a.test.ts > suite > adds\n   × adds 3ms\n   × alone 2ms\n";
    expect(failingTests(out)).toEqual(["tests/a.test.ts > suite > adds", "alone"]);
  });

  it("returns at most 20 names", () => {
    const out = Array.from({ length: 25 }, (_, i) => ` FAIL  tests/a.test.ts > case ${i}`).join("\n");
    expect(failingTests(out)).toHaveLength(20);
  });

  it("returns [] when there is nothing", () => {
    expect(failingTests("")).toEqual([]);
    expect(failingTests("all good\n ✓ fine 1ms\n")).toEqual([]);
  });

  it("never cuts a name", () => {
    const name = `tests/a.test.ts > ${"x".repeat(400)}`;
    expect(failingTests(` FAIL  ${name}\n`)).toEqual([name]);
  });

  it("ignores FAIL in the middle of a line and passing lines", () => {
    expect(failingTests("the word FAIL  tests/a.test.ts > x\n ✓ tests/a.test.ts > y 1ms\n")).toEqual([]);
  });
});

describe("markFinder", () => {
  it("removes the mark from a burst with other output", () => {
    const m = markFinder("MARK");
    expect(m.push("MARK\n" + "x".repeat(30_000))).toBe("x".repeat(30_000));
    expect(m.found()).toBe(true);
    expect(m.rest()).toBe("");
  });

  it("finds a mark that comes in pieces", () => {
    const m = markFinder("MARK");
    expect(m.push("a\nMA")).toBe("a\n");
    expect(m.push("R")).toBe("");
    expect(m.push("K\nb")).toBe("b");
    expect(m.found()).toBe(true);
  });

  it("does not take another line for the mark", () => {
    const m = markFinder("MARK");
    expect(m.push("MAX\n")).toBe("MAX\n");
    expect(m.found()).toBe(false);
    expect(m.push("xMARK\n")).toBe("xMARK\n");
    expect(m.found()).toBe(false);
  });

  it("holds back a possible start of the mark until rest()", () => {
    const m = markFinder("MARK");
    expect(m.push("out\nMA")).toBe("out\n");
    expect(m.found()).toBe(false);
    expect(m.rest()).toBe("MA");
    expect(m.rest()).toBe("");
  });

  it("passes everything after the mark, also a second mark", () => {
    const m = markFinder("MARK");
    expect(m.push("MARK\n")).toBe("");
    expect(m.push("MARK\n")).toBe("MARK\n");
    expect(m.push("MA")).toBe("MA");
  });
});

describe("slotStep", () => {
  const step: UpdateStep = { name: "test", cmd: "npm", args: ["test", "a b; rm"], timeoutMs: 5 };

  it("runs the command through the watchdog and the slot tool, with arguments as arguments", () => {
    const s = slotStep(step, { tool: "/t/test-slot", envTool: "/t/test-env", slotsDir: "/d/test-slots" });
    expect(s.cmd).toBe("node");
    expect(s.startMark).toMatch(/^scf-tests-start-[0-9a-f]{16}$/);
    expect(s.args).toEqual(["/t/test-env", "silence", "node", "/t/test-slot", "/d/test-slots", "sh", "-c", `echo ${s.startMark}; exec "$@"`, "sh", "npm", "test", "a b; rm"]);
    expect(s.env).toEqual({ FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_SLOT_WAIT_SEC: "5400", FACTORY_TEST_SLOT_POLL_MS: "2000", FACTORY_TEST_SLOT_STRICT: "1", FACTORY_SELF_TEST_DIAGNOSE: "no" });
    expect(s.waitMs).toBe(5_400_000);
    expect(s.timeoutMs).toBe(5);
    expect(s.name).toBe("test");
  });

  it("takes the slot settings", () => {
    const s = slotStep(step, { tool: "t", envTool: "e", slotsDir: "d", slots: 1, waitSec: 0, pollMs: 50, silenceSec: 3 });
    expect(s.env).toEqual({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_POLL_MS: "50", FACTORY_TEST_SLOT_STRICT: "1", FACTORY_SELF_TEST_DIAGNOSE: "no", FACTORY_TEST_SILENCE_SEC: "3" });
    expect(s.waitMs).toBe(0);
  });

  it("never passes a slot count that would skip the slot", () => {
    for (const slots of [0, -1, 1.5, Number.NaN]) expect(slotStep(step, { tool: "t", envTool: "e", slotsDir: "d", slots }).env?.FACTORY_VAR_TEST_SLOTS, String(slots)).toBe("2");
  });

  it("makes a new mark each time", () => {
    const o = { tool: "t", envTool: "e", slotsDir: "d" };
    expect(slotStep(step, o).startMark).not.toBe(slotStep(step, o).startMark);
  });
});

describe("configuredTestSlots", () => {
  const watcher = (test_slots?: string, enabled = true) => ({ enabled, vars: test_slots === undefined ? {} : { test_slots } });

  it("takes the smallest count of the enabled watchers, before the server's setting", () => {
    expect(configuredTestSlots([watcher("3"), watcher("1"), watcher()], { FACTORY_VAR_TEST_SLOTS: "4" })).toBe(1);
  });

  it("ignores disabled watchers, 0 and what is not a whole number", () => {
    const ignored = [watcher("1", false), watcher("0"), watcher("x"), watcher("1e3"), watcher("-1"), watcher("1.5"), {}];
    expect(configuredTestSlots(ignored, { FACTORY_VAR_TEST_SLOTS: "4" })).toBe(4);
    expect(configuredTestSlots([...ignored, watcher("5")], { FACTORY_VAR_TEST_SLOTS: "4" })).toBe(5);
  });

  it("is 2 without a usable setting, never 0", () => {
    for (const v of ["0", "00", "x", ""]) expect(configuredTestSlots([watcher("0")], { FACTORY_VAR_TEST_SLOTS: v }), v).toBe(2);
    expect(configuredTestSlots([], {})).toBe(2);
  });
});

describe("slotPostponed", () => {
  const r = { ok: false, code: 75, started: false };

  it("is true when test-slot ended with 75 before the command started", () => {
    expect(slotPostponed(r)).toBe(true);
  });

  it("is false for every other end", () => {
    for (const other of [{ started: true }, { started: undefined }, { code: 1 }, { code: null }, { killed: true }, { timedOut: true }, { ok: true }]) {
      expect(slotPostponed({ ...r, ...other }), JSON.stringify(other)).toBe(false);
    }
  });
});

describe("runStep with a start mark", () => {
  afterEach(() => vi.unstubAllEnvs());
  const run = async (script: string, o: Partial<UpdateStep> = {}) => {
    const t0 = Date.now();
    const r = await runStep({ name: "test", cmd: "sh", args: ["-c", script], startMark: "MARK", ...o }, tmpdir());
    return { ...r, ms: Date.now() - t0 };
  };

  it("says how a step ended that never printed the mark", async () => {
    const r = await run("exit 75", { timeoutMs: 5000, waitMs: 5000 });
    expect(r).toMatchObject({ ok: false, code: 75, started: false });
    expect(r.waitedMs).toBeGreaterThanOrEqual(0);
    expect(slotPostponed(r)).toBe(true);
  });

  it("counts the time up to the mark as the wait", async () => {
    const r = await run("sleep 0.3; echo MARK; exit 75", { timeoutMs: 5000, waitMs: 5000 });
    expect(r).toMatchObject({ ok: false, code: 75, started: true });
    expect(r.waitedMs).toBeGreaterThanOrEqual(250);
    expect(slotPostponed(r)).toBe(false);
  });

  it("says nothing about a mark without one", async () => {
    const r = await run("exit 0", { startMark: undefined });
    expect(r.code).toBe(0);
    expect(r).not.toHaveProperty("started");
    expect(r).not.toHaveProperty("waitedMs");
  });

  it("ends a hanging test run after its own limit", async () => {
    const r = await run("echo MARK; sleep 30", { timeoutMs: 300, waitMs: 20_000 });
    expect(r.ok).toBe(false);
    expect(r.ms).toBeLessThan(5000);
    expect(r.output).toBe("");
  });

  it("keeps the output after the mark of a burst", async () => {
    const r = await run("echo MARK; head -c 30000 /dev/zero | tr '\\0' x");
    expect(r.ok).toBe(true);
    expect(r.output).toBe("x".repeat(20_000));
  });

  it("finds a mark in pieces with stderr in between", async () => {
    const r = await run("printf MA; sleep 0.1; echo err >&2; sleep 0.1; printf 'RK\\nout\\n'");
    expect(r.ok).toBe(true);
    expect(r.output).toBe("err\nout\n");
  });

  it("starts the limit late when the start is late", async () => {
    const r = await run("sleep 0.6; echo MARK; echo done", { timeoutMs: 300, waitMs: 5000 });
    expect(r.ok).toBe(true);
    expect(r.output).toBe("done\n");
  });

  it("stops after wait + own limit when the mark never comes", async () => {
    const r = await run("printf MA; sleep 30", { timeoutMs: 1000, waitMs: 1000 });
    expect(r.ok).toBe(false);
    expect(r.ms).toBeGreaterThanOrEqual(1900);
    expect(r.ms).toBeLessThan(5000);
    expect(r.output).toBe("MA");
  });

  it("keeps one timer and the output without a mark", async () => {
    const a = await run("echo MARK; sleep 30", { timeoutMs: 1000, startMark: undefined });
    expect(a.ok).toBe(false);
    expect(a.output).toBe("MARK\n");
    const b = await run("echo hi; echo e >&2", { startMark: undefined });
    expect(b.ok).toBe(true);
    expect(b.output).toContain("hi");
    expect(b.output).toContain("e");
  });

  it("adds only the given variables to the environment", async () => {
    vi.stubEnv("GH_TOKEN", "t");
    const env = { FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_POLL_MS: "50" };
    const r = await run("env", { env, startMark: undefined });
    for (const [k, v] of Object.entries(env)) expect(r.output).toContain(`${k}=${v}`);
    expect(r.output).toContain("CI=1");
    expect(r.output).not.toMatch(/^FACTORY_HOME=/m);
    expect(r.output).not.toMatch(/^GH_TOKEN=/m);
    expect(r.output.split("\n").filter((l) => l.startsWith("FACTORY_"))).toHaveLength(3);
  });
});

describe("runStep and the pauses of test-slot", () => {
  // The command writes a pause record into the run's folder the way test-slot does (touched while paused, renamed to .done
  // at the end), holds it for `ms`, then runs `then`.
  const pausedFor = (ms: number, then: string) =>
    `f="$FACTORY_TEST_SLOT_WAIT_DIR/$(date +%s)000-$$-pause.wait"; : > "$f"; n=0; while [ $n -lt ${Math.round(ms / 100)} ]; do touch "$f"; sleep 0.1; n=$((n+1)); done; mv "$f" "\${f%.wait}.done"; ${then}`;
  const folder = () => mkdtempSync(join(tmpdir(), "su-waits-"));

  it("a pause of the step does not count against its time limit; the run's folder is removed at the end", async () => {
    const waits = folder();
    const t0 = Date.now();
    // the limit is 1.2 s of working time; the step pauses for 2 s and then works 0.3 s
    const r = await runStep({ name: "test", cmd: "sh", args: ["-c", pausedFor(2000, "sleep 0.3; echo ok")], timeoutMs: 1200, waitDir: waits }, tmpdir());
    expect(r.ok).toBe(true);
    expect(r.output).toContain("ok");
    expect(Date.now() - t0).toBeGreaterThan(2300);
    expect(readdirSync(waits)).toEqual([]);
    rmSync(waits, { recursive: true, force: true });
  });

  it("the time after a pause still counts: the step is stopped at its limit plus the pause", async () => {
    const waits = folder();
    const t0 = Date.now();
    // 0.3 s paused, then the work goes on: the step is stopped at about 1.2 s + 0.3 s
    const r = await runStep({ name: "test", cmd: "sh", args: ["-c", pausedFor(300, "sleep 30")], timeoutMs: 1200, waitDir: waits }, tmpdir());
    const ms = Date.now() - t0;
    expect(r.ok).toBe(false);
    expect(ms).toBeGreaterThan(1300);
    expect(ms).toBeLessThan(8000);
    expect(readdirSync(waits)).toEqual([]);
    rmSync(waits, { recursive: true, force: true });
  });
});
