import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStep } from "../src/self-update-state.js";
import { UpdateStatusTracker } from "../src/self-update-status.js";
import { countTestFiles, testProgress } from "../src/self-update-tests.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "scf-status-"));
  dirs.push(d);
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("UpdateStatusTracker", () => {
  it("keeps since for the same kind and commit only", () => {
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const t = new UpdateStatusTracker(() => clock);
    t.stage({ kind: "building", commit: A });
    t.tests({ done: 1, total: 2 });
    clock += 60_000;
    t.stage({ kind: "building", commit: A });
    expect(t.view().stage).toEqual({ kind: "building", commit: A, since: "2026-01-01T00:00:00.000Z", tests: { done: 1, total: 2 } });
    t.stage({ kind: "building", commit: B });
    expect(t.view().stage).toEqual({ kind: "building", commit: B, since: "2026-01-01T00:01:00.000Z" });
    t.stage({ kind: "tested", commit: B, since: "then" });
    expect(t.view().stage).toEqual({ kind: "tested", commit: B, since: "then" });
    t.tests({ done: 5 }); // ignored: nothing is being built
    expect(t.view().stage).not.toHaveProperty("tests");
    t.stage(undefined);
    expect(t.view()).toEqual({});
  });

  it("drops the comparison when switched off and passes the last update through", () => {
    const t = new UpdateStatusTracker(() => 0);
    t.main({ commit: A, relation: "same" });
    expect(t.view()).toEqual({ checkedAt: "1970-01-01T00:00:00.000Z", main: { commit: A, relation: "same" } });
    t.off();
    expect(t.view({ from: A, to: B, at: "x" })).toEqual({ stage: { kind: "off" }, last: { from: A, to: B, at: "x" } });
  });

  it("names the reason when it is off because of the container", () => {
    const t = new UpdateStatusTracker(() => 0);
    t.off("container");
    expect(t.view()).toEqual({ stage: { kind: "off", reason: "container" } });
  });
});

describe("testProgress", () => {
  const count = (...pieces: string[]) => {
    const p = testProgress();
    for (const piece of pieces) p.push(piece);
    return p.done();
  };

  it("counts distinct finished files over split lines, colours and project labels", () => {
    const out = [
      " \x1b[32m✓\x1b[39m tests/a.test.ts (3 tests) 5ms",
      " ✓ |unit| tests/b.test.ts (1 test)",
      " ✓  unit  tests/c.test.ts (1 test)",
      " ❯ tests/d.test.ts (2 tests | 1 failed)",
      " × tests/d.test.ts > adds",
      " ↓ tests/e.spec.ts",
      " ❯ tests/f.test.ts:12:3",
      "   ✓ adds numbers",
      "Test Files 5 passed",
      "",
    ].join("\n");
    expect(count(out)).toBe(5);
    expect(count(...out.match(/[\s\S]{1,7}/g)!)).toBe(5);
    expect(count(" ✓ tests/a.test.ts")).toBe(0); // no end of line yet
  });

  it("skips a line or a name that is too long and counts what follows", () => {
    const huge = "x".repeat(5_000_000);
    expect(count(huge)).toBe(0);
    expect(count(...Array.from({ length: 100 }, () => "y".repeat(1000)), "\n ✓ tests/a.test.ts\n")).toBe(1);
    expect(count(` ✓ tests/long.test.ts ${huge}\n ✓ tests/a.test.ts\n`)).toBe(1);
    expect(count(` ✓ ${"n".repeat(300)}.test.ts\n ✓ tests/a.test.ts\n`)).toBe(1);
  });

  it("gives no count for good after more than 10,000 files", () => {
    const p = testProgress();
    p.push(Array.from({ length: 10_000 }, (_, i) => ` ✓ t/${i}.test.ts\n`).join(""));
    expect(p.done()).toBe(10_000);
    p.push(" ✓ t/one-more.test.ts\n");
    expect(p.done()).toBeUndefined();
    p.push(" ✓ t/again.test.ts\n");
    expect(p.done()).toBeUndefined();
  });
});

describe("countTestFiles", () => {
  it("counts nested test files; undefined without any", () => {
    const d = tmp();
    expect(countTestFiles(d)).toBeUndefined();
    mkdirSync(join(d, "tests", "deep"), { recursive: true });
    mkdirSync(join(d, "tests", "node_modules"));
    expect(countTestFiles(d)).toBeUndefined();
    for (const f of ["a.test.ts", "deep/b.test.ts", "helper.ts", "node_modules/c.test.ts"]) writeFileSync(join(d, "tests", f), "");
    expect(countTestFiles(d)).toBe(2);
  });
});

describe("runStep: onOutput", () => {
  it("gets stdout only, and one that throws changes nothing", async () => {
    const step = { name: "test" as const, cmd: "sh", args: ["-c", "echo out; echo err >&2; exit 0"] };
    const seen: string[] = [];
    const r = await runStep(step, tmp(), {
      onOutput: (t) => {
        seen.push(t);
        throw new Error("watcher");
      },
    });
    expect(seen.join("")).toBe("out\n");
    expect(r.ok).toBe(true);
    expect(r.output).toContain("out\n");
    expect(r.output).toContain("err\n");
  });
});
