import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairsSince } from "../src/monitor/repair-log.js";
import { readLoadSensitive } from "../src/self-tests.js";
import { saveUpdateState } from "../src/self-update-state.js";
import { fixture, removeFixtures, STEPS, updater, type Fx } from "./helpers/self-update.js";

// A self-update whose test step can run one file alone: `sh test.sh <file>`.
vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const steps = STEPS.map((s) => (s.name === "test" ? { ...s, alone: ["test.sh"] } : s));
const A = "tests/a.test.ts";
const B = "tests/b.test.ts";
const report = (...files: string[]) => `${files.map((f) => `echo " FAIL  ${f} > adds numbers"`).join("\n")}\necho " Test Files  ${files.length} failed (${files.length})"\nexit 1\n`;

/** test.sh: with a file it logs it and runs `alone`; without, it counts the full run and runs `full`. Files outside the worktree keep what happened. */
const script = (f: Fx, full: string, alone = "exit 0") =>
  `if [ -n "$1" ]; then echo "$1" >> "${f.root}/alone"\n${alone}\nfi\necho x >> "${f.root}/full"\n${full}`;
const lines = (f: Fx, name: string) => (existsSync(join(f.root, name)) ? readFileSync(join(f.root, name), "utf8").trim().split("\n") : []);
const marks = (f: Fx) => readLoadSensitive(join(f.root, "data")).map((m) => m.file);
const repairs = (f: Fx) => repairsSince(0, { file: join(f.root, "data", "monitor-repairs.jsonl") }).map((e) => [e.repair, e.result]);
const make = (f: Fx, silenceSec?: number) => updater(f, { steps, slot: { waitSec: 0, pollMs: 50, ...(silenceSec ? { silenceSec } : {}) } });
const hangFirst = (f: Fx, then: string) => `if [ ! -f "${f.root}/again" ]; then touch "${f.root}/again"; ${report(B).replace("exit 1\n", "sleep 60")}; fi\n${then}`;

describe("self-update: load-sensitive tests", () => {
  it("counts a file that passes alone as tested, marks it, and runs it alone once the next time", async () => {
    const f = fixture();
    const v2 = f.publish({ "test.sh": script(f, report(A)) });
    const t = make(f);
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(lines(f, "alone")).toEqual([A, A]);
    expect(marks(f)).toEqual([A]);
    expect(t.logs.some((l) => l.includes("load-sensitive") && l.includes("count as passed"))).toBe(true);
    expect(repairs(f)).toEqual([["retry-load-sensitive-test", "done"]]);

    appendFileSync(join(f.root, "alone"), "-\n");
    // a tested commit is installed before a newer one is built: forget it, so that v3 is tested here
    saveUpdateState({}, f.file);
    const v3 = f.publish({ "app.txt": "v3\n" });
    await make(f).u.tick(true);
    expect(f.state().tested?.commit).toBe(v3);
    expect(lines(f, "alone")).toEqual([A, A, "-", A]);
    expect(readLoadSensitive(join(f.root, "data"))[0]?.times).toBe(2);
  });

  it("still fails when one file fails alone, and keeps the mark of the other", async () => {
    const f = fixture();
    f.publish({ "test.sh": script(f, report(A, B), `[ "$1" = "${A}" ] && exit 1\nexit 0`) });
    await make(f).u.tick(true);
    expect(f.state().tested).toBeUndefined();
    expect(f.state().retry?.tries).toBe(1);
    expect(marks(f)).toEqual([B]);
    expect(repairs(f)).toEqual([["retry-load-sensitive-test", "failed"]]);
  });

  it("is tested when the run after a hang passes", async () => {
    const f = fixture();
    const v2 = f.publish({ "test.sh": script(f, hangFirst(f, "exit 0\n")) });
    await make(f, 1).u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(lines(f, "full")).toHaveLength(2);
    expect(lines(f, "alone")).toEqual([]);
  });

  it("judges only the run after a hang", async () => {
    const f = fixture();
    f.publish({ "test.sh": script(f, hangFirst(f, report(A))) });
    await make(f, 1).u.tick(true);
    expect(lines(f, "alone")).toEqual([A, A]);
    expect(marks(f)).toEqual([A]);
    expect(f.state().tested).toBeDefined();
  });

  it("fails the try after two hangs, without a run of single files", async () => {
    const f = fixture();
    f.publish({ "test.sh": script(f, report(A).replace("exit 1\n", "sleep 60\n")) });
    const t = make(f, 1);
    await t.u.tick(true);
    expect(lines(f, "full")).toHaveLength(2);
    expect(lines(f, "alone")).toEqual([]);
    expect(f.state().retry?.tries).toBe(1);
    expect(existsSync(join(f.root, "data", "test-slots", "slot-1"))).toBe(false);
  });

  it("writes no mark and no result when it is stopped during an alone run", async () => {
    const f = fixture();
    f.publish({ "test.sh": script(f, report(A), `touch "${f.root}/in-alone"; sleep 60`) });
    const t = make(f);
    const round = t.u.tick(true);
    await vi.waitFor(() => expect(existsSync(join(f.root, "in-alone"))).toBe(true), { timeout: 30_000, interval: 20 });
    t.u.stop();
    await round;
    expect(f.state()).toEqual({});
    expect(marks(f)).toEqual([]);
    expect(lines(f, "alone")).toHaveLength(1);
  });

  it("never runs a file alone for a step that cannot", async () => {
    const f = fixture();
    f.publish({ "test.sh": script(f, report(A)) });
    await updater(f).u.tick(true);
    expect(lines(f, "alone")).toEqual([]);
    expect(f.state().retry?.tries).toBe(1);
  });
});
