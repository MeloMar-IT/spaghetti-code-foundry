import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readTestRuns } from "../src/steps/slot-waits.js";
import { cleanup, project } from "./helpers/risky.js";

afterAll(cleanup);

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
});
