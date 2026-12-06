import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateStoryResult } from "../src/monitor/update-story.js";
import { addReport, DEFAULT_STEPS, loadUpdateState, runStep, saveUpdateState, type UpdateState } from "../src/self-update-state.js";
import { tmpdir } from "node:os";
import { fixture, removeFixtures, sha7, STEPS, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const MIN = 60_000;
const FAILING = 'echo " FAIL  tests/a.test.ts > adds numbers"\nexit 1\n';
const start = Date.parse("2026-01-01T00:00:00Z");
const building = (logs: string[]) => logs.filter((l) => l.includes("building and testing"));

describe("self-update: the tests are tried again", () => {
  it("fails once, waits, and passes on the second try", async () => {
    const f = fixture();
    let clock = start;
    // the marker lives outside the worktree: the tests pass once it exists
    const marker = join(f.root, "pass");
    const v2 = f.publish({ "test.sh": `[ -e "${marker}" ] && exit 0\n${FAILING}` });
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(f.state().retry).toEqual({ commit: v2, tries: 1, at: new Date(start).toISOString(), stage: "test", history: [{ stage: "test", tests: ["tests/a.test.ts > adds numbers"] }] });
    expect(f.state().failed).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(t.drained).toBe(0);
    expect(t.u.busy()).toBe(false);
    expect(t.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): its tests failed (try 1 of 3). They run again in about 20 minutes.`);

    clock += 19 * MIN;
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(1);
    expect(t.u.view().update?.text).toContain("They run again in about 1 minute.");

    clock += MIN;
    writeFileSync(marker, "");
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`);
    expect(f.state().tested?.commit).toBe(v2);
    expect(f.state().retry).toBeUndefined();
    expect(t.drained).toBe(1);
  });

  it("keeps the wait over a restart", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": FAILING });
    await updater(f, { now: () => clock }).u.tick(true);
    clock += 5 * MIN;
    const b = updater(f, { now: () => clock });
    await b.u.tick(true);
    expect(building(b.logs)).toHaveLength(0);
    expect(b.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): its tests failed (try 1 of 3). They run again in about 15 minutes.`);
    clock += 15 * MIN;
    await b.u.tick(true);
    expect(b.logs).toContain(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`);
  });

  it("counts a time that cannot be read as due now", async () => {
    const f = fixture();
    const v2 = f.publish({ "test.sh": "exit 0\n", "app.txt": "v2\n" });
    saveUpdateState({ retry: { commit: v2, tries: 1, at: "soon" } }, f.file);
    expect(loadUpdateState(f.file).broken).toBe(false);
    const t = updater(f);
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`);
    expect(f.state().tested?.commit).toBe(v2);
  });

  it("waits longer, not shorter, when the clock went back", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": "exit 0\n", "app.txt": "v2\n" });
    const retry = { commit: v2, tries: 1, at: new Date(clock + 5 * MIN).toISOString() };
    saveUpdateState({ retry }, f.file);
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(0);
    expect(f.state().retry).toEqual(retry);
    expect(t.u.view().update?.text).toContain("(try 1 of 3). They run again in about 25 minutes.");
    clock += 25 * MIN;
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`);
    expect(f.state().tested?.commit).toBe(v2);
  });

  it("fails after the third try and names the tests", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": FAILING });
    const t = updater(f, { now: () => clock });
    for (let i = 0; i < 3; i++) {
      await t.u.tick(true);
      clock += 20 * MIN;
    }
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "test", tries: 3, tests: ["tests/a.test.ts > adds numbers"] });
    expect(f.state().failed?.lines).toBeDefined();
    expect(f.state().retry).toBeUndefined();
    expect(t.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): its tests failed 3 times (tests/a.test.ts > adds numbers). The Foundry waits for a newer commit on main.`);
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(3);
  });

  it("leaves the bracket out when no names were found", async () => {
    const f = fixture();
    f.publish({ "test.sh": "echo nope\nexit 1\n" });
    const t = updater(f, { retryWaitMs: 0 });
    for (let i = 0; i < 3; i++) await t.u.tick(true);
    expect(f.state().failed?.tests).toBeUndefined();
    expect(t.u.view().update?.text).toContain("its tests failed 3 times. The Foundry waits");
  });

  it("stages a newer commit at once after three failures", async () => {
    const f = fixture();
    f.publish({ "test.sh": FAILING });
    const t = updater(f, { retryWaitMs: 0 });
    for (let i = 0; i < 3; i++) await t.u.tick(true);
    const good = f.publish({ "test.sh": "exit 0\n", "app.txt": "v3\n" });
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: building and testing ${sha7(good)}`);
    expect(f.state().tested?.commit).toBe(good);
    expect(f.state().failed).toBeUndefined();
  });

  it("stages a newer commit at once during the wait", async () => {
    const f = fixture();
    const clock = start;
    f.publish({ "test.sh": FAILING });
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(f.state().retry?.tries).toBe(1);
    const good = f.publish({ "test.sh": "exit 0\n", "app.txt": "v3\n" });
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: building and testing ${sha7(good)}`);
    expect(f.state().tested?.commit).toBe(good);
    expect(f.state().retry).toBeUndefined();
  });

  it("tries a failed build again, also for a commit that has an old retry", async () => {
    const f = fixture();
    const clock = start;
    const bad = f.publish({ "build.sh": 'echo "build broke"\nexit 1\n' });
    saveUpdateState({ retry: { commit: bad, tries: 1, at: new Date(clock - 21 * MIN).toISOString() } }, f.file);
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    expect(f.state().retry).toEqual({ commit: bad, tries: 2, at: new Date(clock).toISOString(), stage: "build", mixed: true });
    expect(f.state().failed).toBeUndefined();
    await t.u.tick(true);
    expect(building(t.logs)).toHaveLength(1);
  });

  it("reads an old record without tries", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    saveUpdateState({ failed: { commit: v2, stage: "test", at: "x" } }, f.file);
    const t = updater(f);
    await t.u.tick(true);
    expect(t.u.view().update?.text).toBe(`An update is waiting (${sha7(v2)}): its tests failed. The Foundry waits for a newer commit on main.`);
    expect(building(t.logs)).toHaveLength(0);
  });

  it("keeps hidden values out of the names, the record, the log and the text", async () => {
    const HIDDEN = ["hun", "ter"].join("") + "2-value";
    const PREFIX = "tests/a.test.ts > ";
    const LONG = PREFIX + "x".repeat(290 - PREFIX.length) + HIDDEN;
    const TOO_LONG = PREFIX + "y".repeat(300);
    const f = fixture();
    f.publish({ "test.sh": `printf '%s\\n' ' FAIL  ${LONG}' ' FAIL  ${TOO_LONG}' ' FAIL  ${PREFIX}short'\nexit 1\n` });
    const t = updater(f, { retryWaitMs: 0, redact: (s) => s.replaceAll(HIDDEN, "<hidden>") });
    for (let i = 0; i < 3; i++) await t.u.tick(true);
    const shown = LONG.replace(HIDDEN, "<hidden>");
    const failed = f.state().failed;
    expect(failed?.tests).toEqual([shown, `${PREFIX}short`]);
    expect(failed?.tests?.[0]).toHaveLength(298);
    const all = [readFileSync(f.file, "utf8"), t.logs.join("\n"), t.u.view().update?.text ?? ""].join("\n");
    expect(all).not.toContain(HIDDEN);
    expect(all).not.toContain("scf-tests-start-");
    expect(all).not.toContain(HIDDEN.slice(0, 6));
    expect(failed?.tests?.join("\n")).not.toContain("yyy"); // the over-long name is dropped from the names

    const g = fixture();
    g.publish({ "test.sh": FAILING });
    const u = updater(g, {
      retryWaitMs: 0,
      redact: () => {
        throw new Error("no");
      },
    });
    for (let i = 0; i < 3; i++) await u.u.tick(true);
    expect(g.state().failed?.tests).toBeUndefined();
    expect(g.state().failed?.lines).toEqual(["the output is not shown"]);
    expect(existsSync(g.stage)).toBe(false);
  });
});

describe("self-update: the tests run in a test slot", () => {
  it("holds a slot during the run and frees it afterwards", async () => {
    const f = fixture();
    const slots = join(f.root, "data", "test-slots");
    const v2 = f.publish({ "test.sh": `ls "${slots}" > "${join(f.root, "seen")}"\nexit 0\n` });
    const t = updater(f);
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(readFileSync(join(f.root, "seen"), "utf8")).toContain("slot-1");
    expect(existsSync(join(slots, "slot-1"))).toBe(false);
  });

  it("counts a command that exits 75 after it started as a failed try", async () => {
    const f = fixture();
    const v2 = f.publish({ "test.sh": "exit 75\n" });
    const t = updater(f);
    await t.u.tick(true);
    expect(f.state().retry).toMatchObject({ commit: v2, tries: 1 });
    expect(t.logs.some((l) => l.includes("postponed"))).toBe(false);
  });

  it("logs how long the tests waited for their slot", async () => {
    const f = fixture();
    f.publish({ "test.sh": "# v2\nexit 0\n" });
    const t = updater(f);
    await t.u.tick(true);
    // a loaded machine can take more than a second to start the slot tool
    expect(t.logs.filter((l) => /^self-update: (got a test slot at once|waited \d+ seconds? for a test slot)$/.test(l))).toHaveLength(1);
  });

  it("counts a test run that times out as a failed try", async () => {
    const f = fixture();
    f.publish({ "test.sh": "sleep 30\n" });
    const t = updater(f, { steps: STEPS.map((s) => (s.name === "test" ? { ...s, timeoutMs: 400 } : s)) });
    const t0 = Date.now();
    await t.u.tick(true);
    expect(existsSync(join(f.root, "data", "test-slots", "slot-1"))).toBe(false); // the killed run freed its slot
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(f.state().retry?.tries).toBe(1);
    expect(f.state().tested).toBeUndefined();
    expect(existsSync(f.stage)).toBe(false);
  });
});

describe("self-update: no test slot, so the tests are postponed", () => {
  const slotsOf = (f: Fx) => join(f.root, "data", "test-slots");
  /** Holds the slots as a live process (this one). */
  const hold = (f: Fx, ...numbers: number[]) => {
    for (const n of numbers) {
      mkdirSync(join(slotsOf(f), `slot-${n}`), { recursive: true });
      writeFileSync(join(slotsOf(f), `slot-${n}`, "pid"), String(process.pid));
    }
  };
  const free = (f: Fx) => rmSync(slotsOf(f), { recursive: true, force: true });
  /** A new version whose tests leave a marker (outside the stage folder) when they run. */
  const publish = (f: Fx, app = "v2") => {
    const marker = join(f.root, `ran-${app}`);
    const sha = f.publish({ "test.sh": `touch "${marker}"\nexit 0\n`, "app.txt": `${app}\n` });
    return { sha, ran: () => existsSync(marker) };
  };
  const postponed = (logs: string[]) => logs.filter((l) => l.includes("are postponed"));

  it("does not run the tests and counts no try; the same try runs when a slot is free", async () => {
    const f = fixture();
    const v2 = publish(f);
    hold(f, 1, 2);
    const t = updater(f);
    await t.u.tick(true);
    expect(v2.ran()).toBe(false);
    expect(f.state().retry).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(f.state().failed).toBeUndefined();
    expect(t.drained).toBe(0);
    expect(t.u.busy()).toBe(false);
    expect(existsSync(f.stage)).toBe(false);
    for (const n of [1, 2]) expect(readFileSync(join(slotsOf(f), `slot-${n}`, "pid"), "utf8")).toBe(String(process.pid));
    expect(t.u.view().update).toMatchObject({ waiting: true, commit: v2.sha });
    expect(t.u.view().update?.text).toMatch(new RegExp(`^An update is waiting \\(${sha7(v2.sha)}\\): its tests did not start, because no test slot came free \\(waited \\d+ seconds?\\)\\. The Foundry tries again at a later check; this is not a failed try\\.$`));
    expect(postponed(t.logs)).toHaveLength(1);
    expect(postponed(t.logs)[0]).toMatch(/are postponed after waiting \d+ seconds? for a test slot: test-slot: no free slot after 0 s .*not running; this is not a failed try$/);

    free(f);
    await t.u.tick(true);
    expect(v2.ran()).toBe(true);
    expect(f.state().tested?.commit).toBe(v2.sha);
    expect(building(t.logs)).toEqual(Array(2).fill(`self-update: building and testing ${sha7(v2.sha)}`));
  });

  it("starts the next build one check interval after the postponement ended, also after a long wait", async () => {
    const f = fixture();
    const v2 = publish(f);
    hold(f, 1, 2);
    let clock = start;
    let long = true;
    const t = updater(f, {
      now: () => clock,
      checkEveryMs: 5 * MIN,
      // the wait for the slot takes 90 minutes on the updater's clock (the slot count is asked right before the wait)
      testSlots: () => {
        if (long) clock += 90 * MIN;
        return 2;
      },
    });
    await t.u.tick();
    expect(postponed(t.logs)).toHaveLength(1);
    long = false;
    free(f);
    await t.u.tick();
    clock += 5 * MIN - 1000;
    await t.u.tick();
    expect(building(t.logs)).toHaveLength(1);
    expect(v2.ran()).toBe(false);
    clock += 1000;
    await t.u.tick();
    expect(building(t.logs)).toHaveLength(2);
    expect(f.state().tested?.commit).toBe(v2.sha);
  });

  it("keeps the try number after a failed try", async () => {
    const f = fixture();
    let clock = start;
    const v2 = f.publish({ "test.sh": FAILING });
    const t = updater(f, { now: () => clock });
    await t.u.tick(true);
    const retry = f.state().retry;
    expect(retry?.tries).toBe(1);
    clock += 20 * MIN;
    hold(f, 1, 2);
    await t.u.tick(true);
    expect(postponed(t.logs)).toHaveLength(1);
    expect(f.state().retry).toEqual(retry);
    expect(f.state().failed).toBeUndefined();
    free(f);
    await t.u.tick(true);
    expect(building(t.logs).slice(1)).toEqual(Array(2).fill(`self-update: building and testing ${sha7(v2)} (try 2 of 3)`));
    expect(f.state().retry?.tries).toBe(2);
  });

  it("uses the configured number of slots, and never 0", async () => {
    const f = fixture();
    const v2 = publish(f);
    hold(f, 1);
    const one = updater(f, { testSlots: () => 1 });
    await one.u.tick(true);
    expect(postponed(one.logs)).toHaveLength(1);
    hold(f, 2);
    const none = updater(f, { testSlots: () => 0 });
    await none.u.tick(true);
    expect(postponed(none.logs)).toHaveLength(1);
    expect(v2.ran()).toBe(false);
    rmSync(join(slotsOf(f), "slot-2"), { recursive: true });
    await updater(f, { testSlots: () => 2 }).u.tick(true);
    expect(v2.ran()).toBe(true);
  });

  it("postpones when the slots folder cannot be used, and says so", async () => {
    const f = fixture();
    const v2 = publish(f);
    writeFileSync(slotsOf(f), "a file, not a folder");
    // the real longest wait: the tool does not wait at all for a folder it cannot use
    const t = updater(f, { slot: { pollMs: 50 } });
    await t.u.tick(true);
    expect(v2.ran()).toBe(false);
    expect(f.state().retry).toBeUndefined();
    expect(f.state().failed).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    const text = t.u.view().update?.text ?? "";
    expect(text).toContain("because the test slots folder cannot be used (waited ");
    expect(postponed(t.logs)[0]).toContain("the slots folder cannot be used");
    for (const said of [text, ...t.logs]) expect(said).not.toContain("90 minutes");
    expect(postponed(t.logs)[0]).toMatch(/after waiting \d+ seconds? for/);
  });
});

describe("self-update: a test run that runs out of time", () => {
  it("gives the whole suite 2 hours, and can run one test file", () => {
    expect(DEFAULT_STEPS.find((s) => s.name === "test")).toMatchObject({ timeoutMs: 120 * MIN, alone: ["test", "--"] });
  });

  it("marks a step stopped at its limit, and only that one", async () => {
    expect((await runStep({ name: "test", cmd: "sh", args: ["-c", "echo ok; sleep 30"], timeoutMs: 300 }, tmpdir())).timedOut).toBe(true);
    expect((await runStep({ name: "test", cmd: "sh", args: ["-c", "exit 1"], timeoutMs: 5000 }, tmpdir())).timedOut).toBeUndefined();
  });

  it("says that the tests ran out of time, not only the last passing lines", async () => {
    const f = fixture();
    const v2 = f.publish({ "test.sh": 'echo " ✓ tests/a.test.ts (3 tests)"\nsleep 30\n' });
    const steps = STEPS.map((s) => (s.name === "test" ? { ...s, timeoutMs: 2000 } : s));
    const t = updater(f, { steps });
    await t.u.tick(true);
    expect(f.state().retry?.commit).toBe(v2);
    const line = t.logs.find((l) => l.includes("failed at test"));
    expect(line).toContain("the test step ran out of time after 2 seconds");
  });
});

describe("self-update: the bug story of tests that failed three times", () => {
  const HOUR = 60 * MIN;
  const A = "a".repeat(40);
  const failedA = { commit: A, stage: "test" as const, tries: 3, at: new Date(start).toISOString() };
  const filed = { ok: true as const, repo: "acme/foundry", issue: 7, url: "https://github.com/acme/foundry/issues/7", made: true };
  const down = { ok: false as const, code: "github" as const };
  /** A hook that answers `answer()` and notes the commits it was asked for. */
  const hook = (answer: () => UpdateStoryResult = () => filed) => {
    const calls: string[] = [];
    return {
      calls,
      fileStory: async (s: UpdateState) => {
        calls.push(s.failed!.commit);
        return answer();
      },
    };
  };
  const entry = (f: ReturnType<typeof fixture>, commit: string) => f.state().reports?.find((r) => r.commit === commit);

  it("is filed in the round of a third try that ran out of time", async () => {
    const f = fixture();
    const counter = join(f.root, "count");
    const v2 = f.publish({ "test.sh": `n=$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 ))\necho $n > "${counter}"\n[ $n -lt 3 ] && exit 1\nsleep 30\n` });
    const h = hook();
    const steps = STEPS.map((s) => (s.name === "test" ? { ...s, timeoutMs: 1000 } : s));
    const t = updater(f, { steps, slot: false, retryWaitMs: 0, fileStory: h.fileStory });
    await t.u.tick(true);
    await t.u.tick(true);
    expect(h.calls).toEqual([]);
    await t.u.tick(true);
    expect(f.state().failed).toMatchObject({ commit: v2, tries: 3 });
    expect(f.state().failed?.lines?.[0]).toContain("ran out of time");
    expect(h.calls).toEqual([v2]);
    expect(entry(f, v2)?.story).toMatchObject({ issue: 7, repo: "acme/foundry" });
    expect(t.logs).toContain(`self-update: bug story #7 filed for the failed tests of ${sha7(v2)} (acme/foundry)`);
    await t.u.tick(true);
    expect(h.calls).toHaveLength(1);
  });

  it("tries again with a growing wait, over a restart, until it works", async () => {
    const f = fixture();
    saveUpdateState({ failed: failedA }, f.file);
    let clock = start;
    let calls = 0;
    let works = false;
    const fileStory = async (): Promise<UpdateStoryResult> => {
      if (++calls === 2) throw new Error("boom");
      return works ? filed : down;
    };
    let t = updater(f, { now: () => clock, fileStory });
    await t.u.tick(true);
    const waits = [5, 10, 20, 40, 80, 160, 320, 360, 360];
    for (const [i, minutes] of waits.entries()) {
      expect(entry(f, A)).toMatchObject({ errors: i + 1, nextAt: new Date(clock + minutes * MIN).toISOString() });
      if (i === 3) t = updater(f, { now: () => clock, fileStory }); // a restart
      clock += minutes * MIN - 1;
      await t.u.tick(true);
      expect(calls).toBe(i + 1);
      works = i === waits.length - 1;
      clock += 1;
      await t.u.tick(true);
      expect(calls).toBe(i + 2);
    }
    expect(entry(f, A)?.story?.issue).toBe(7);
    expect(entry(f, A)?.errors).toBeUndefined();
    expect(entry(f, A)?.nextAt).toBeUndefined();
  });

  it("counts a time too far ahead, or one that cannot be read, as due", async () => {
    for (const nextAt of ["soon", new Date(start + 7 * HOUR).toISOString()]) {
      const f = fixture();
      saveUpdateState({ reports: [{ commit: A, at: failedA.at, tries: 3, nextAt }] }, f.file);
      const h = hook();
      await updater(f, { now: () => start, fileStory: h.fileStory }).u.tick(true);
      expect(h.calls).toEqual([A]);
    }
  });

  it.each(["off", "muted", "unreadable"] as const)("waits without counting errors when the answer is %s, and logs it once", async (code) => {
    const f = fixture();
    saveUpdateState({ failed: failedA }, f.file);
    let clock = start;
    let answer: UpdateStoryResult = { ok: false, code };
    const t = updater(f, { now: () => clock, fileStory: hook(() => answer).fileStory });
    for (let i = 0; i < 3; i++) {
      await t.u.tick(true);
      expect(entry(f, A)?.nextAt).toBe(new Date(clock + 5 * MIN).toISOString());
      clock += 5 * MIN;
    }
    expect(entry(f, A)?.errors).toBeUndefined();
    expect(t.logs.filter((l) => l.includes("bug story"))).toHaveLength(1);
    answer = filed;
    await t.u.tick(true);
    expect(entry(f, A)?.story?.issue).toBe(7);
  });

  it("does nothing while self-update is off", async () => {
    const f = fixture();
    saveUpdateState({ failed: failedA }, f.file);
    const h = hook();
    await updater(f, { config: () => ({ enabled: false }), fileStory: h.fileStory }).u.tick(true);
    expect(h.calls).toEqual([]);
  });

  it.each([
    ["passes", { "test.sh": "exit 0\n", "app.txt": "v3\n" }],
    ["fails at build", { "build.sh": "exit 1\n" }],
    ["fails its tests three times", { "test.sh": `# b\n${FAILING}` }],
  ] as [string, Record<string, string>][])("keeps the story that is owed when the next commit %s", async (kind, files) => {
    const f = fixture();
    let works = false;
    let clock = start;
    const h = hook(() => (works ? filed : down));
    const t = updater(f, { now: () => clock, retryWaitMs: 0, slot: false, fileStory: h.fileStory });
    const a = f.publish({ "test.sh": FAILING });
    for (let i = 0; i < 3; i++) await t.u.tick(true);
    expect(entry(f, a)).toBeDefined();
    const b = f.publish(files);
    const threeTimes = kind === "fails its tests three times";
    for (let i = 0; i < (threeTimes ? 3 : 1); i++) await t.u.tick(true);
    expect(entry(f, a)).toBeDefined();
    expect(entry(f, a)?.story).toBeUndefined();
    expect(!!entry(f, b)).toBe(threeTimes);
    works = true;
    clock += 6 * HOUR;
    await t.u.tick(true);
    expect(entry(f, a)?.story?.issue).toBe(7);
  });

  it("keeps the failed record when the first try of the next commit fails", async () => {
    const f = fixture();
    const t = updater(f, { retryWaitMs: 0, slot: false });
    const a = f.publish({ "test.sh": FAILING });
    for (let i = 0; i < 3; i++) await t.u.tick(true);
    const b = f.publish({ "app.txt": "v3\n" });
    await t.u.tick(true);
    expect(f.state().failed?.commit).toBe(a);
    expect(f.state().retry).toMatchObject({ commit: b, tries: 1 });
    // without a hook no story is owed
    expect(f.state().reports).toBeUndefined();
    expect(t.logs.join("\n")).not.toContain("bug story");
  });

  it("notes a story only for tests that failed for good, once per commit", () => {
    for (const no of [undefined, { ...failedA, stage: "build" as const }, { ...failedA, tries: 2 }, { ...failedA, backOk: false }]) {
      const s: UpdateState = {};
      addReport(s, no);
      expect(s.reports).toBeUndefined();
    }
    const s: UpdateState = {};
    addReport(s, failedA);
    const list = s.reports;
    addReport(s, failedA);
    expect(s.reports).toBe(list);
  });

  it("drops only reported entries above 20, and never an unreported one", () => {
    const commit = (i: number) => i.toString(16).padStart(40, "0");
    const s: UpdateState = {};
    for (let i = 0; i < 20; i++) addReport(s, { ...failedA, commit: commit(i) });
    s.reports![5]!.story = { repo: "acme/foundry", issue: 1, url: "u", at: failedA.at };
    addReport(s, { ...failedA, commit: commit(20) });
    expect(s.reports!.map((r) => r.commit)).not.toContain(commit(5)); // the reported one goes
    expect(s.reports).toHaveLength(20);
    // all unreported: nothing is dropped, however many commits fail while filing does not work
    for (let i = 21; i < 45; i++) addReport(s, { ...failedA, commit: commit(i) });
    expect(s.reports).toHaveLength(44);
    expect(s.reports!.map((r) => r.commit)).toContain(commit(0));
  });
});
