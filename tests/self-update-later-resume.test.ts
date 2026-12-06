import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LATER_FOR_MS } from "../src/self-update-later.js";
import { fixture, removeFixtures, updater, type Fx } from "./helpers/self-update.js";

// An admitted automatic try (#1015) is checked again when it is resumed: a stop or a slot postponement after the admission must
// not let the try skip the calm gate or the 72-hour limit.
vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const H = 3_600_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const building = (logs: string[]) => logs.filter((l) => l.includes("building and testing"));

/** A test run that fails with another test name each time it runs (the counter lives outside the worktree). */
const differing = (f: Fx) => {
  const counter = join(f.root, "counter");
  return `n=$(cat '${counter}' 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > '${counter}'\necho " FAIL  tests/a.test.ts > case $n"\nexit 1\n`;
};

/** Three tries, each failing at once; the schedule is due at start + 1 h. */
async function dueAfterThreeFailures(f: Fx) {
  const v2 = f.publish({ "test.sh": differing(f) });
  const t = updater(f, { now: () => start, calm: () => true, retryWaitMs: 0 });
  for (let i = 0; i < 3; i++) await t.u.tick(true);
  return v2;
}

describe("an admitted automatic try is checked again when it is resumed (#1015)", () => {
  it("keeps the gates after a stop that follows the admission: busy waits, the limit holds, calm counts the round once", async () => {
    const f = fixture();
    let clock = start;
    let calm = true;
    const v2 = await dueAfterThreeFailures(f);
    let first: ReturnType<typeof updater> | undefined;
    first = updater(f, {
      now: () => clock, calm: () => calm, retryWaitMs: 0,
      // the process stops right after the try is admitted, before it builds
      log: (m) => {
        first?.logs.push(m);
        if (m.includes("automatic try")) first?.u.stop();
      },
    });
    clock = start + H;
    await first.u.tick(true);
    expect(f.state().later).toMatchObject({ commit: v2, rounds: 1, trying: true });
    expect(f.state().later?.nextAt).toBeUndefined();
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "test", load: true });

    // the restart finds a busy machine: nothing is built, and the reason says so
    calm = false;
    const busy = updater(f, { now: () => clock, calm: () => calm, retryWaitMs: 0 });
    await busy.u.tick(true);
    expect(building(busy.logs)).toHaveLength(0);
    expect(busy.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "later_calm", commit: v2 });
    expect(busy.u.view().update?.text).toContain("tried again once the machine is calm");
    expect(f.state().later).toMatchObject({ rounds: 1, trying: true });

    // past the limit, even a calm machine builds nothing
    calm = true;
    clock = start + LATER_FOR_MS + 1;
    await busy.u.tick(true);
    expect(building(busy.logs)).toHaveLength(0);
    expect(busy.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "failed_before" });

    // within the limit and calm: the try runs once, and the round is counted once
    clock = start + H + 1;
    const calmRun = updater(f, { now: () => clock, calm: () => true, retryWaitMs: 0 });
    await calmRun.u.tick(true);
    expect(building(calmRun.logs)).toHaveLength(1);
    expect(calmRun.logs.some((l) => l.includes("automatic try"))).toBe(true);
    expect(f.state().retry).toMatchObject({ commit: v2, tries: 1 });
    expect(f.state().later).toMatchObject({ rounds: 1, trying: true });
  });

  it("keeps the gates after a slot postponement: the try waits, then runs only on a calm machine", async () => {
    const f = fixture();
    let clock = start;
    const v2 = await dueAfterThreeFailures(f);
    const slots = join(f.root, "data", "test-slots");
    const held = [join(slots, "slot-1"), join(slots, "slot-2")];
    for (const dir of held) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pid"), String(process.pid));
    }
    clock = start + H;
    const t = updater(f, { now: () => clock, calm: () => true, retryWaitMs: 0, slot: { waitSec: 0, pollMs: 50 } });
    await t.u.tick(true);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "slot_wait" });
    expect(f.state().later).toMatchObject({ commit: v2, rounds: 1, trying: true });
    expect(f.state().failed).toMatchObject({ commit: v2, load: true });

    for (const dir of held) rmSync(dir, { recursive: true, force: true });
    const busy = updater(f, { now: () => clock, calm: () => false, retryWaitMs: 0 });
    await busy.u.tick(true);
    expect(building(busy.logs)).toHaveLength(0);
    expect(busy.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "later_calm" });

    const calmRun = updater(f, { now: () => clock, calm: () => true, retryWaitMs: 0 });
    await calmRun.u.tick(true);
    expect(building(calmRun.logs)).toHaveLength(1);
    expect(f.state().later).toMatchObject({ rounds: 1, trying: true });
  });
});
