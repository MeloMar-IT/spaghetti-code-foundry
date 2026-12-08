import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairsSince } from "../src/monitor/repair-log.js";
import { readLoadSensitive } from "../src/self-tests.js";
import type { UpdateStep } from "../src/self-update-state.js";
import { fixture, removeFixtures, STEPS, updater, type Fx } from "./helpers/self-update.js";

// The wiring of the run alone in a self-update: a fake `npm`, so `npm test -- --no-file-parallelism <files>` can be built and
// run. The rules themselves are in tests/self-update-rerun.test.ts.
vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";
const summary = (files: string[], total = 1000) =>
  `${files.map((f) => `echo " FAIL  ${f} > adds numbers"\necho "AssertionError: expected 1 to be 2"`).join("\n")}\necho " Test Files  ${files.length} failed (${files.length})"\necho "      Tests  ${files.length} failed | ${total - files.length} passed (${total})"\nexit 1\n`;
const passes = (...files: string[]) => `${files.map((f) => `echo " ✓ ${f} (1 test) 5ms"`).join("\n")}\nexit 0\n`;

/** Publishes a commit whose full run does `full` and whose run alone does `alone`; files outside the worktree keep what happened. */
function publish(f: Fx, full: string, alone: string) {
  return f.publish({
    "package.json": '{ "scripts": { "test": "vitest run" } }\n',
    [A]: "", [B]: "",
    "test.sh": `if [ "$#" -gt 1 ]; then echo "$*" >> "${f.root}/alone"\n${alone}\nfi\necho x >> "${f.root}/full"\n${full}`,
  });
}

function make(f: Fx, silenceSec?: number) {
  const bin = join(f.root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "npm"), '#!/bin/sh\nexec sh test.sh "$@"\n');
  chmodSync(join(bin, "npm"), 0o755);
  const test: UpdateStep = { name: "test", cmd: "npm", args: ["test"], env: { PATH: `${bin}:${process.env.PATH}` } };
  return updater(f, { steps: STEPS.map((s) => (s.name === "test" ? test : s)), slot: { waitSec: 0, pollMs: 50, ...(silenceSec ? { silenceSec } : {}) } });
}
const lines = (f: Fx, name: string) => (existsSync(join(f.root, name)) ? readFileSync(join(f.root, name), "utf8").trim().split("\n") : []);
const marks = (f: Fx) => readLoadSensitive(join(f.root, "data")).map((m) => m.file);
const repairs = (f: Fx) => repairsSince(0, { file: join(f.root, "data", "monitor-repairs.jsonl") }).map((e) => [e.repair, e.result]);
const hangFirst = (f: Fx, then: string) => `if [ ! -f "${f.root}/again" ]; then touch "${f.root}/again"; ${summary([B]).replace("exit 1\n", "sleep 60")}; fi\n${then}`;

describe("self-update: failing tests run again alone", () => {
  it("passes the try when they pass alone, and names them in the log and the record", async () => {
    const f = fixture();
    const v2 = publish(f, summary([A, B]), `ls "${f.root}/data/test-slots" | grep -c '^slot-' > "${f.root}/held"\n${passes(A, B)}`);
    const t = make(f);
    await t.u.tick(true);
    expect(f.state().tested?.commit).toBe(v2);
    expect(f.state().underLoad).toMatchObject({ commit: v2, tests: [`${A} > adds numbers`, `${B} > adds numbers`] });
    expect(lines(f, "alone")).toEqual([`test -- --no-file-parallelism ${A} ${B}`]);
    // no other suite at the same time: it holds both slots
    expect(lines(f, "held")).toEqual(["2"]);
    expect(t.logs.some((l) => l.includes("count as passed") && l.includes(`${B} > adds numbers`))).toBe(true);
    expect(marks(f)).toEqual([A, B]);
    expect(repairs(f)).toEqual([["retry-load-sensitive-test", "done"]]);
    expect(existsSync(join(f.root, "data", "self-update-tests"))).toBe(false);
  });

  it("fails the try after two runs alone, names what failed again and keeps the mark of the other", async () => {
    const f = fixture();
    publish(f, summary([A, B]), `echo " ✓ ${B} (1 test) 5ms"\n${summary([A])}`);
    const t = make(f);
    await t.u.tick(true);
    expect(lines(f, "alone")).toHaveLength(2);
    expect(f.state().tested).toBeUndefined();
    expect(f.state().underLoad).toBeUndefined();
    expect(f.state().retry).toMatchObject({ tries: 1, history: [{ stage: "test", tests: [`${A} > adds numbers`] }] });
    expect(t.logs.some((l) => l.includes(`failed again alone: ${A} > adds numbers`))).toBe(true);
    expect(marks(f)).toEqual([B]);
    expect(repairs(f)).toEqual([["retry-load-sensitive-test", "failed"]]);
  });

  it("runs nothing again over the cap, and says why", async () => {
    const f = fixture();
    publish(f, summary([A, B], 100), passes(A, B));
    const t = make(f);
    await t.u.tick(true);
    expect(lines(f, "alone")).toEqual([]);
    expect(f.state().retry?.tries).toBe(1);
    expect(t.logs.some((l) => l.includes("not run again alone: 2 of 100 tests failed"))).toBe(true);
  });

  it("judges only the run after a hang", async () => {
    const f = fixture();
    publish(f, hangFirst(f, summary([A])), passes(A));
    await make(f, 2).u.tick(true);
    expect(lines(f, "alone")).toEqual([`test -- --no-file-parallelism ${A}`]);
    expect(f.state().tested).toBeDefined();
  });

  it("fails the try after two hangs, without a run alone", async () => {
    const f = fixture();
    publish(f, summary([A]).replace("exit 1\n", "sleep 60\n"), passes(A));
    await make(f, 2).u.tick(true);
    expect(lines(f, "full")).toHaveLength(2);
    expect(lines(f, "alone")).toEqual([]);
    expect(f.state().retry?.tries).toBe(1);
    expect(existsSync(join(f.root, "data", "test-slots", "slot-1"))).toBe(false);
  });

  it("writes no mark and no result when it is stopped during a run alone", async () => {
    const f = fixture();
    publish(f, summary([A]), `touch "${f.root}/in-alone"; sleep 60`);
    const t = make(f);
    const round = t.u.tick(true);
    await vi.waitFor(() => expect(existsSync(join(f.root, "in-alone"))).toBe(true), { timeout: 30_000, interval: 20 });
    t.u.stop();
    await round;
    expect(f.state()).toEqual({});
    expect(marks(f)).toEqual([]);
    expect(lines(f, "alone")).toHaveLength(1);
  });
});
