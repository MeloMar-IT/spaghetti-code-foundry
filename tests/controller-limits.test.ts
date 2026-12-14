import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ControllerSettings } from "../src/config.js";
import {
  LEDGER_MAX, controllerChangesPath, controllerOffPath, controllerOffWhy, limitProblem, readControllerOff, reserveControllerChange, reserveControllerRollback,
  setRepoController, stepProblem, type ControllerChangeEntry,
} from "../src/repos/controller-limits.js";

const S: ControllerSettings = { enabled: true, per_day: 3, same_setting_hours: 24, max_factor: 2 };
const NOW = new Date("2026-06-10T12:00:00.000Z");
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const entry = (o: Partial<ControllerChangeEntry> = {}): ControllerChangeEntry => ({ id: Math.random().toString(36).slice(2), at: ago(HOUR), repoId: "r1", watcherId: "w1", path: "every", kind: "change", ...o });
const want = { repoId: "r1", watcherId: "w1", path: "vars.test_slots" };
const ledger = () => (JSON.parse(readFileSync(controllerChangesPath(), "utf8")) as { changes: ControllerChangeEntry[] }).changes;

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "controller-limits-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("stepProblem", () => {
  it("allows up to double and half, and refuses more", () => {
    expect(stepProblem("vars.x", "2", "4", 2)).toBeUndefined();
    expect(stepProblem("vars.x", "2", "5", 2)).toBe("vars.x may change by at most a factor 2 at a time: from 2 to between 1 and 4");
    expect(stepProblem("vars.x", "4", "2", 2)).toBeUndefined();
    expect(stepProblem("vars.x", "4", "1", 2)).toContain("between 2 and 8");
  });
  it("takes numbers and strings, and rounds a fractional factor", () => {
    expect(stepProblem("x", 2, 4, 2)).toBeUndefined();
    expect(stepProblem("x", 2, "5", 2)).toBeDefined();
    expect(stepProblem("x", 5, 7, 1.5)).toBeUndefined();
    expect(stepProblem("x", 5, 8, 1.5)).toContain("between 4 and 7");
  });
  it("is skipped when there is nothing to compare against", () => {
    for (const cur of [undefined, "0", 0, "abc", "1.5", true, "30 60", null]) expect(stepProblem("x", cur, "100", 2), String(cur)).toBeUndefined();
    expect(stepProblem("x", "2", true, 2)).toBeUndefined();
    expect(stepProblem("x", "2", "30 60", 2)).toBeUndefined();
  });
});

describe("limitProblem", () => {
  it("refuses the 4th change in 24 hours, counts only this repository and only changes", () => {
    const three = [entry({ path: "a" }), entry({ path: "b" }), entry({ path: "c" })];
    expect(limitProblem(three, want, S, NOW)).toContain("made 3 changes in this repository in the last 24 hours (at most 3)");
    expect(limitProblem(three, { ...want, repoId: "r2" }, S, NOW)).toBeUndefined();
    expect(limitProblem([entry({ path: "a" }), entry({ path: "b" }), entry({ path: "c", kind: "rollback" })], want, S, NOW)).toBeUndefined();
  });
  it("lets an entry go after 24 hours", () => {
    const old = [1, 2, 3].map((i) => entry({ path: `p${i}`, at: ago(24 * HOUR + 1) }));
    expect(limitProblem(old, want, S, NOW)).toBeUndefined();
    expect(limitProblem([entry({ at: ago(24 * HOUR - 1), path: "a" }), ...old.slice(0, 2)], want, { ...S, per_day: 1 }, NOW)).toBeDefined();
  });
  it("waits for the same setting of the same watcher, also after a rollback", () => {
    const same = entry({ path: want.path, at: ago(2 * HOUR) });
    expect(limitProblem([same], want, S, NOW)).toBe("vars.test_slots of watcher w1 was changed by the controller less than 24 hours ago");
    expect(limitProblem([same], { ...want, path: "vars.other" }, S, NOW)).toBeUndefined();
    expect(limitProblem([same], { ...want, watcherId: "w2" }, S, NOW)).toBeUndefined();
    expect(limitProblem([{ ...same, kind: "rollback" }], want, S, NOW)).toContain("less than 24 hours");
    expect(limitProblem([{ ...same, at: ago(25 * HOUR) }], want, S, NOW)).toBeUndefined();
  });
  it("counts an unparsable or future time as now", () => {
    expect(limitProblem([entry({ path: want.path, at: "garbage" })], want, S, NOW)).toContain("less than 24 hours");
    expect(limitProblem([entry({ path: want.path, at: new Date(NOW.getTime() + HOUR).toISOString() })], want, S, NOW)).toContain("less than 24 hours");
  });
});

describe("the switch", () => {
  it("is a round trip per repository, without a file when nothing is off", () => {
    expect(setRepoController("r1", true)).toEqual({ on: true, changed: false });
    expect(existsSync(controllerOffPath())).toBe(false);
    expect(setRepoController("r2", false)).toEqual({ on: false, changed: true });
    expect(setRepoController("r1", false)).toEqual({ on: false, changed: true });
    expect(setRepoController("r1", false).changed).toBe(false);
    expect(JSON.parse(readFileSync(controllerOffPath(), "utf8"))).toEqual({ version: 1, off: ["r1", "r2"] });
    expect(setRepoController("r1", true).changed).toBe(true);
    expect([...readControllerOff()]).toEqual(["r2"]);
  });
  it("names which switch is off; the Foundry one wins", () => {
    setRepoController("r1", false);
    expect(controllerOffWhy(S, "r1")).toBe("the controller is off for this repository");
    expect(controllerOffWhy(S, "r2")).toBeUndefined();
    expect(controllerOffWhy({ ...S, enabled: false }, "r1")).toContain("whole Foundry");
  });
  it("fails closed on a broken file", () => {
    writeFileSync(controllerOffPath(), "{ not json");
    expect(() => readControllerOff()).toThrow();
    expect(controllerOffWhy(S, "r1")).toContain("could not be read");
  });
  it("ignores a field a later version adds", () => {
    writeFileSync(controllerOffPath(), JSON.stringify({ version: 1, off: ["r1"], later: true }));
    expect(controllerOffWhy(S, "r1")).toBe("the controller is off for this repository");
  });
});

describe("reserveControllerChange", () => {
  it("appends, and release removes it again", () => {
    const got = reserveControllerChange(want, S, NOW);
    if (!got.ok) throw new Error(got.why);
    expect(ledger()).toEqual([expect.objectContaining({ ...want, kind: "change", at: NOW.toISOString() })]);
    expect(got.release()).toBeUndefined();
    expect(ledger()).toEqual([]);
  });
  it("refuses over a limit and writes nothing", () => {
    expect(reserveControllerChange(want, S, NOW).ok).toBe(true);
    const again = reserveControllerChange(want, S, NOW);
    expect(again).toMatchObject({ ok: false, why: expect.stringContaining("less than 24 hours") });
    expect(ledger()).toHaveLength(1);
  });
  it("drops entries older than 8 days", () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: [entry({ at: ago(9 * 24 * HOUR), repoId: "r9" }), entry({ at: ago(7 * 24 * HOUR), repoId: "r8" })] }));
    expect(reserveControllerChange(want, S, NOW).ok).toBe(true);
    expect(ledger().map((e) => e.repoId)).toEqual(["r8", "r1"]);
  });
  it("refuses when the list is full of live entries, and never drops one of another repository", () => {
    const full = Array.from({ length: LEDGER_MAX }, (_, i) => entry({ repoId: "other", watcherId: `w${i}` }));
    writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: full }));
    expect(reserveControllerChange(want, S, NOW)).toMatchObject({ ok: false, why: expect.stringContaining("is full") });
    expect(ledger()).toHaveLength(LEDGER_MAX);
  });
  it("fails closed on a broken or unwritable file", () => {
    writeFileSync(controllerChangesPath(), "oops");
    expect(reserveControllerChange(want, S, NOW)).toMatchObject({ ok: false, why: expect.stringContaining("nothing is changed") });
    writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: [] }));
    chmodSync(home, 0o500); // nothing can be written in the folder
    try {
      expect(reserveControllerChange(want, S, NOW)).toMatchObject({ ok: false, why: expect.stringContaining("nothing is changed") });
    } finally {
      chmodSync(home, 0o700);
    }
    expect(ledger()).toEqual([]);
  });
  it("reports a release that cannot be done, and the entry stays", () => {
    const got = reserveControllerChange(want, S, NOW);
    if (!got.ok) throw new Error(got.why);
    chmodSync(home, 0o500);
    try {
      expect(got.release()).toContain("could not be removed");
    } finally {
      chmodSync(home, 0o700);
    }
    expect(ledger()).toHaveLength(1);
  });
});

describe("reserveControllerRollback", () => {
  it("is not refused by a full ledger, while a change is", () => {
    const full = Array.from({ length: LEDGER_MAX }, (_, i) => entry({ repoId: "other", watcherId: `w${i}` }));
    writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: full }));
    expect(reserveControllerChange(want, S, NOW)).toMatchObject({ ok: false, why: expect.stringContaining("is full") });
    const rolled = reserveControllerRollback({ repoId: "r1", watcherId: "w1", paths: ["vars.test_slots"] }, NOW);
    expect(rolled.ok).toBe(true);
    expect(ledger()).toHaveLength(LEDGER_MAX + 1);
  });

  it("writes one rollback entry per setting, is not blocked by a limit, and starts the cooldown", () => {
    for (const p of ["a", "b", "c"]) writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: [...(existsSync(controllerChangesPath()) ? ledger() : []), entry({ path: p, at: ago(HOUR) })] }));
    const got = reserveControllerRollback({ repoId: "r1", watcherId: "w1", paths: ["vars.test_slots", "vars.test_slots", "every"] }, NOW);
    expect(got.ok).toBe(true);
    expect(ledger().filter((e) => e.kind === "rollback").map((e) => e.path)).toEqual(["vars.test_slots", "every"]);
    expect(limitProblem(ledger(), { repoId: "r1", watcherId: "w1", path: "every" }, { ...S, per_day: 50 }, NOW)).toContain("less than 24 hours");
  });
});
