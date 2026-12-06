import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LATER_FOR_MS } from "../src/self-update-later.js";
import { rollBack, saveUpdateState } from "../src/self-update-state.js";
import { fakeChannelGh, fixture, removeFixtures, sha7, STEPS, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const H = 3_600_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const building = (logs: string[]) => logs.filter((l) => l.includes("building and testing"));
const iso = (ms: number) => new Date(ms).toISOString();

/** A test run that fails with another test name each time it runs (the counter lives outside the worktree). */
const differing = (f: Fx) => {
  const counter = join(f.root, "counter");
  return `n=$(cat '${counter}' 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > '${counter}'\necho " FAIL  tests/a.test.ts > case $n"\nexit 1\n`;
};
const SAME = 'echo " FAIL  tests/a.test.ts > adds numbers"\nexit 1\n';

/** Three tries, each failing at once (`retryWaitMs: 0`). */
async function failThrice(t: ReturnType<typeof updater>) {
  for (let i = 0; i < 3; i++) await t.u.tick(true);
}

describe("a failed update on what looks like a busy machine is tried again by itself", () => {
  it("schedules, waits, waits for a calm machine, and builds again", async () => {
    const f = fixture();
    let clock = start;
    let calm = false;
    const v2 = f.publish({ "test.sh": differing(f) });
    const t = updater(f, { now: () => clock, calm: () => calm, retryWaitMs: 0 });
    await failThrice(t);
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "test", tries: 3, load: true });
    expect(f.state().later).toEqual({ commit: v2, since: iso(start), rounds: 0, nextAt: iso(start + H) });
    expect(t.u.view().update?.text).toContain("It looked like a busy machine, so the Foundry tries it again by itself in about 1 hour.");
    // at once, without another check
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "later_wait", commit: v2, nextAt: iso(start + H), failed: { commit: v2, stage: "test", tries: 3 } });
    expect(building(t.logs)).toHaveLength(3);

    clock = start + H - 60_000;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);

    clock = start + H;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "later_calm", nextAt: iso(start + H) });
    expect(t.u.view().update?.text).toContain("tried again once the machine is calm");
    expect(f.state().failed?.commit).toBe(v2);
    expect(f.state().later?.rounds).toBe(0);

    calm = true;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(4);
    expect(t.logs.some((l) => l.includes("failed on what looked like a busy machine"))).toBe(true);
    // three new tries: the failure is final again, with the next wait of 3 hours
    await t.u.tick(true);
    await t.u.tick(true);
    expect(f.state().later).toEqual({ commit: v2, since: iso(start), rounds: 1, nextAt: iso(start + H + 3 * H) });
    expect(f.state().failed).toMatchObject({ load: true });
  });

  it("does not start a try after 3 days, however late the machine gets calm", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": differing(f) });
    const t = updater(f, { now: () => clock, retryWaitMs: 0 });
    await failThrice(t);
    clock = start + LATER_FOR_MS + 1;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "failed_before", commit: v2 });
  });

  it("does not retry the same failing tests, even two days later", async () => {
    const f = fixture();
    let clock = start;
    f.publish({ "test.sh": SAME });
    const t = updater(f, { now: () => clock, retryWaitMs: 0 });
    await failThrice(t);
    expect(f.state().failed?.load).toBeUndefined();
    expect(f.state().later).toBeUndefined();
    clock += 48 * H;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "failed_before" });
  });

  it("does not retry a build that fails", async () => {
    const f = fixture();
    f.publish({ "build.sh": 'echo "build broke"\nexit 1\n' });
    const t = updater(f, { retryWaitMs: 0 });
    await failThrice(t);
    expect(f.state().failed).toMatchObject({ stage: "build", tries: 3 });
    expect(f.state().later).toBeUndefined();
    expect(f.state().failed?.load).toBeUndefined();
  });

  it("does not retry when the tries before are not known, whatever the last try says", async () => {
    const f = fixture();
    const v2 = f.publish({ "test.sh": SAME });
    // an old record: two tries counted, no history
    saveUpdateState({ retry: { commit: v2, tries: 2, at: iso(start), stage: "build", mixed: true } }, f.file);
    const t = updater(f, { now: () => start + H, retryWaitMs: 0 });
    await t.u.tick(true);
    expect(f.state().failed).toMatchObject({ commit: v2, tries: 3 });
    expect(f.state().failed?.load).toBeUndefined();
    expect(f.state().later).toBeUndefined();
  });

  it("drops the schedule when a round that follows fails the same tests every time", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": differing(f) });
    const t = updater(f, { now: () => clock, retryWaitMs: 0 });
    await failThrice(t);
    expect(f.state().later).toBeDefined();
    f.publish({ "test.sh": SAME }, { replace: true });
    clock = start + H;
    // main moved: the old commit is not retried, the new one is built and fails the same way
    await failThrice(t);
    expect(f.state().later).toBeUndefined();
    expect(f.state().failed?.commit).not.toBe(v2);
  });

  it("leaves the record alone when a restart waits after the calm check, and counts the round once", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": differing(f) });
    const t = updater(f, { now: () => clock, retryWaitMs: 0 });
    await failThrice(t);
    const before = f.state();
    clock = start + H;
    t.u.restartDue("health");
    await t.u.tick(true);
    expect(f.state()).toEqual(before);
    expect(building(t.logs)).toHaveLength(3);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "restart_wait" });

    const next = updater(f, { now: () => clock, retryWaitMs: 0 });
    await next.u.tick(true);
    expect(building(next.logs)).toHaveLength(1);
    expect(f.state().later?.rounds).toBe(1);
    expect(f.state().failed?.commit === v2 || f.state().failed === undefined).toBe(true);
  });

  it("does not retry the old commit when main has moved on, on the stable channel", async () => {
    const f = fixture();
    const clock = start;
    const v2 = f.publish({ "test.sh": differing(f) });
    const gh = fakeChannelGh({ canPush: async () => false, noteNames: async () => [`update-ok-${v2}`] });
    const t = updater(f, { now: () => clock, retryWaitMs: 0, channelGh: gh });
    saveUpdateState({ failed: { commit: v2, stage: "test", tries: 3, at: iso(start), load: true }, later: { commit: v2, since: iso(start), rounds: 0, nextAt: iso(start) } }, f.file);
    f.publish({ "app.txt": "v3\n" });
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(0);
    expect(f.state().failed?.commit).toBe(v2);
    expect(f.state().later?.rounds).toBe(0);
  });

  it("builds a newer commit normally and drops the old schedule", async () => {
    const f = fixture();
    const clock = start;
    f.publish({ "test.sh": differing(f) });
    const t = updater(f, { now: () => clock, retryWaitMs: 0 });
    await failThrice(t);
    expect(f.state().later).toBeDefined();
    const v3 = f.publish({ "app.txt": "v3\n", "test.sh": "exit 0\n" });
    t.idle = false;
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v3);
    expect(f.state().later).toBeUndefined();
  });
});

describe("a start that timed out twice is tried again by itself", () => {
  async function installAndFail(f: Fx, why: "timeout" | "exit") {
    const t = updater(f, { startRetry: true, calm: () => true });
    t.idle = false;
    await t.u.tick(true);
    t.idle = true;
    await t.u.tick(true);
    const p = f.state().pending!;
    expect(await rollBack({ why, pending: p, log: () => {}, dir: f.install, file: f.file, steps: STEPS })).toBe(true);
    return t;
  }

  it("is rebuilt and installed once the time has come and the machine is calm", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    await installAndFail(f, "timeout");
    await installAndFail(f, "timeout");
    const later = f.state().later!;
    expect(later).toMatchObject({ commit: v2, rounds: 0 });
    expect(f.state().failed).toMatchObject({ stage: "start", startTries: 2, load: true });

    let clock = Date.parse(later.nextAt!) - 60_000;
    let calm = false;
    const t = updater(f, { startRetry: true, calm: () => calm, now: () => clock });
    t.idle = false;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(0);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "later_wait" });
    expect(t.u.view().update?.text).toContain("it did not start in time and the Foundry went back to");

    clock = Date.parse(later.nextAt!);
    await t.u.tick(true);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "later_calm" });
    expect(building(t.logs)).toHaveLength(0);

    calm = true;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(1);
    expect(f.state().tested?.commit).toBe(v2);
    expect(f.state().later?.rounds).toBe(1);
    t.idle = true;
    await t.u.tick(true);
    expect(f.state().pending).toMatchObject({ to: v2, phase: "installed" });
  });

  it("schedules after a first start that exited and then a timeout, not the other way round", async () => {
    const a = fixture();
    a.publish({ "app.txt": "v2\n" });
    await installAndFail(a, "exit");
    await installAndFail(a, "timeout");
    expect(a.state().later).toBeDefined();

    const b = fixture();
    b.publish({ "app.txt": "v2\n" });
    await installAndFail(b, "timeout");
    await installAndFail(b, "exit");
    expect(b.state().later).toBeUndefined();
    expect(b.state().failed?.load).toBeUndefined();
  });

  it("is not retried when the supervisor does not guard a second start", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    await installAndFail(f, "timeout");
    await installAndFail(f, "timeout");
    const t = updater(f, { startRetry: false, now: () => Date.parse(f.state().later!.nextAt!) + 1 });
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(0);
    expect(t.u.view().update?.text).toContain(sha7(v2));
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "failed_before" });
  });
});
