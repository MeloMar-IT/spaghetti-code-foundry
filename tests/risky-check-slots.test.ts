import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readTestRuns } from "../src/steps/slot-waits.js";
import { waitForFile, waitUntil } from "./helpers/gate-wait.js";
import { cleanup, project } from "./helpers/risky.js";

afterAll(cleanup);

/** A fake test run that writes a passing report for one file. */
const report = (file: string) =>
  `printf '%s' '{"testResults":[{"name":"${file}","status":"passed","assertionResults":[{"status":"passed"}]}]}' > "$FACTORY_TEST_REPORT_DIR/test-report.json"`;

/** The pause records (`<pausedAt>-<pid>-pause.wait` or `.done`) in a waits folder. */
const pauseRecords = (waits: string, end: "wait" | "done"): string[] => {
  try {
    return readdirSync(waits).filter((n) => new RegExp(String.raw`^\d+-\d+-pause\.${end}$`).test(n));
  } catch {
    return [];
  }
};

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

/** Slot 1 held by a live process (this one). */
const hold = (slots: string) => {
  mkdirSync(join(slots, "slot-1"), { recursive: true });
  writeFileSync(join(slots, "slot-1", "pid"), String(process.pid));
};
const env = (seconds: string) => ({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_RISKY_CHECK_SEC: seconds });

describe.concurrent("risky-check: slots and the deadline", () => {
  const two = { tests: ["a.test.js", "b.test.js"], files: { "b.test.js": "" } };

  it("waits for a slot and reports that none came free, apart from a failed test", async () => {
    const p = project({ ...two, runner: ["vitest", 'touch "$CALLED"'] });
    hold(p.slots);
    const waits = join(p.root, "waits");
    mkdirSync(waits);
    const r = await p.run("npx vitest run", { env: { ...env("30"), FACTORY_RISKY_CHECK_WAIT_SEC: "2", FACTORY_TEST_SLOT_WAIT_DIR: waits } });
    // neither test started, so nothing is recorded (known zero runs, not missing evidence)
    expect(readTestRuns(waits)).toEqual({});
    expect(readFileSync(join(p.runDir, "risky-check", "0", "output.log"), "utf8")).toContain("waiting for a free slot");
    expect(r.out).toContain("NO SLOT  a.test.js");
    // The first test found no slot: the second is not started and stays pending, and the wait is announced (#2133).
    expect(r.out).not.toContain("b.test.js");
    expect(r.lines.at(-3)).toMatch(/^risky: cannot check — /);
    expect(r.lines.at(-2)).toMatch(/^RISKY_WAIT: /);
    expect(r.lines.at(-1)).toBe("RISKY: cannot-check");
    expect(r.status).toBe(3);
    expect(p.report().tests.map((t: { result: string }) => t.result)).toEqual(["no-slot", "pending"]);
    expect(existsSync(p.called)).toBe(false);
  });

  it("stops a test that ignores the signal at the one deadline, and starts no other", async () => {
    const p = project({ ...two, runner: ["vitest", `trap '' TERM; echo $$ >> "$CALLED"; i=0; while [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done`] });
    const r = await p.run("npx vitest run", { env: env("3") });
    expect(r.out).toContain("TIMEOUT  a.test.js");
    expect(r.out).toContain("TIMEOUT  b.test.js");
    expect(r.lines.at(-2)).toContain("ran out of working time");
    expect(r.lines.at(-1)).toBe("RISKY: cannot-check");
    expect(r.status).toBe(3);
    const pids = readFileSync(p.called, "utf8").trim().split("\n").map(Number);
    expect(pids).toHaveLength(1);
    expect(gone(pids[0]!)).toBe(true);
  });

  it("a wait for a slot does not use up the working time", async () => {
    const p = project({ runner: ["vitest", 'touch "$CALLED"; exec sleep 30'] });
    hold(p.slots);
    const running = p.run("npx vitest run", { env: { ...env("3"), FACTORY_RISKY_CHECK_WAIT_SEC: "60" } });
    const log = join(p.runDir, "risky-check", "0", "output.log");
    let free: NodeJS.Timeout | undefined;
    const watch = setInterval(() => {
      if (!existsSync(log) || !readFileSync(log, "utf8").includes("waiting")) return;
      clearInterval(watch);
      // The holder is gone after part of the time is used up.
      free = setTimeout(() => writeFileSync(join(p.slots, "slot-1", "pid"), "999999"), 2000);
    }, 20);
    try {
      const r = await running;
      expect(existsSync(p.called)).toBe(true);
      expect(r.out).toContain("TIMEOUT  a.test.js");
      // test-slot stopped it after its full working time, not after what was left of a combined deadline
      expect(readFileSync(log, "utf8")).toContain("test-slot: stopped after 3 s");
      expect(r.status).toBe(3);
    } finally {
      clearInterval(watch);
      clearTimeout(free);
    }
  });

  // The real chain of #2192: risky-check -> test-slot, with a real pause file. The unit tests of the backstop use fake readers.
  it("a pause of the load governor counts for no budget, and the next test keeps its working time", async () => {
    const p = project({
      ...two,
      runner: [
        "vitest",
        `case "$*" in *a.test.js*) touch "$CALLED"; ${waitForFile('$(dirname "$CALLED")', "go")}; ${report("a.test.js")};; *) printf '%s' "$FACTORY_TEST_SLOT_LIMIT_SEC" > "$LIMIT_FILE"; ${report("b.test.js")};; esac`,
      ],
    });
    hold(p.slots);
    const limitFile = join(p.root, "b-limit");
    const waits = join(p.runDir, "risky-check", "0", "waits");
    const startedMs = join(p.runDir, "risky-check", "0", "started.ms");
    const pauseFile = join(p.slots, "pause");
    const go = join(p.root, "go");
    // Slot 1 is held by this process, so test-slot runs the first test in slot 2 and may pause it.
    // A short slot wait keeps the cleanup bounded when no slot ever comes.
    const running = p.run("npx vitest run", { env: { ...env("3"), FACTORY_VAR_TEST_SLOTS: "2", FACTORY_RISKY_CHECK_WAIT_SEC: "15", LIMIT_FILE: limitFile } });
    let pausedAt = 0;
    let startAtResume = 0;
    let r: Awaited<typeof running> | undefined;
    try {
      await waitUntil(() => existsSync(p.called), "the first chain test to run", 20_000);
      writeFileSync(pauseFile, "");
      await waitUntil(() => pauseRecords(waits, "wait").length === 1, "the pause record", 20_000);
      pausedAt = Number((pauseRecords(waits, "wait")[0] ?? "").split("-")[0]);
      // The one timed step: the pause lasts the whole working budget.
      await new Promise((done) => setTimeout(done, Math.max(0, pausedAt + 3000 - Date.now())));
      writeFileSync(go, "");
      rmSync(pauseFile, { force: true });
      await waitUntil(() => pauseRecords(waits, "done").length === 1, "the end of the pause", 20_000);
      startAtResume = Number(readFileSync(startedMs, "utf8").trim());
    } finally {
      rmSync(pauseFile, { force: true });
      writeFileSync(go, "");
      r = await running;
    }
    expect(startAtResume).toBeGreaterThan(pausedAt);
    expect(r.out).toContain("passed  a.test.js");
    expect(r.out).toContain("passed  b.test.js");
    expect(r.lines.at(-1)).toBe("RISKY: ok");
    expect(r.status).toBe(0);
    const log = readFileSync(join(p.runDir, "risky-check", "0", "output.log"), "utf8");
    expect(log).toContain("test-slot: paused — the machine is overloaded");
    expect(log).toMatch(/test-slot: going on after \d+ s paused/);
    expect(log).not.toContain("test-slot: stopped after");
    const limit = Number(readFileSync(limitFile, "utf8"));
    expect(Number.isInteger(limit)).toBe(true);
    expect(limit).toBeGreaterThanOrEqual(1);
    expect(limit).toBeLessThanOrEqual(3);
    const ms = Number(readFileSync(startedMs, "utf8").trim());
    expect(ms).toBeGreaterThan(pausedAt);
    expect(Number(readFileSync(join(p.runDir, "risky-check", "0", "started"), "utf8").trim())).toBe(Math.floor(ms / 1000));
    expect(pauseRecords(waits, "wait")).toEqual([]);
    expect(pauseRecords(waits, "done")).toHaveLength(1);
  });
});
