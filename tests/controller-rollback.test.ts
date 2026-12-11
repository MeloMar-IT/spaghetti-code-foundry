import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerSettings } from "../src/config.js";
import { LEDGER_MAX, controllerChangesPath, controllerOffPath, setRepoController } from "../src/repos/controller-limits.js";
import { auditPath } from "../src/auth/audit.js";
import { emptyRedactor, makeRedactor } from "../src/credentials/redact.js";
import { REASON_MAX, listSettingBackups } from "../src/repos/setting-backups.js";
import { judgeChange, reviewControllerChange, type MeasureQuery, type OutcomeMeasure, type RollbackDeps } from "../src/repos/controller-rollback.js";
import { applyControllerChange, type ControllerChecks } from "../src/repos/watcher-controller.js";
import { addRepoWatcher, listRepoWatchers, repoWatchersPath, storedEntryOf, undoWatcherChange, updateRepoWatcher } from "../src/repos/watchers.js";
import { backupByName } from "../src/server/api-setting-backups.js";

const DAY = 86_400_000;
const repo = randomUUID();
let home: string;
let saved: string | undefined;

const checks: ControllerChecks = { describe: () => ({}), rules: { read: undefined, flowVars: () => ({}) }, flowError: () => undefined, local: false, references: () => undefined };
const backups = () => listSettingBackups({}, storedEntryOf());
const m = (counted: number, failures: number, waitMs: number): OutcomeMeasure => ({ counted, failures, waitMs });
let settings: ControllerSettings;
const audit = vi.fn<(by: string, repoId: string, lines: string[]) => void>();
const onSaved = vi.fn<() => void>();

async function applyChange(): Promise<{ id: string; at: number }> {
  const out = await applyControllerChange(
    { repoId: repo, watcherId: "w1", path: "vars.test_slots", value: "3", reason: "tests were slow" },
    { checksFor: async () => checks, audit: () => undefined, redactor: emptyRedactor, settings: () => settings },
  );
  if (out.status !== "applied" || !out.backupId) throw new Error(`not applied: ${JSON.stringify(out)}`);
  return { id: out.backupId, at: Date.parse(backups()[0]!.at) };
}

/** Measures by window: the before window ends at or before the change. */
const fake = (at: number, before: OutcomeMeasure, after: OutcomeMeasure) =>
  vi.fn(async (q: MeasureQuery) => (q.to.getTime() <= at ? before : after));
const run = (id: string, at: number, measure: RollbackDeps["measure"], o: Partial<RollbackDeps> = {}, days = 2) =>
  reviewControllerChange(id, { measure, now: () => new Date(at + days * DAY), audit, onSaved, redactor: emptyRedactor, settings: () => settings, ...o });

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "controller-rollback-"));
  process.env.FACTORY_HOME = home;
  settings = { enabled: true, per_day: 1000, same_setting_hours: 1, max_factor: 1000 };
  audit.mockReset();
  onSaved.mockReset();
  addRepoWatcher(repo, { id: "w1", vars: { keep: "1" } });
});
afterEach(() => {
  vi.useRealTimers();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("judgeChange", () => {
  it("is worse when failures rose by 10 points", () => {
    const v = judgeChange(m(20, 2, 0), m(10, 4, 0));
    expect(v.worse).toBe(true);
    expect(v.why).toContain("failures");
    expect(judgeChange(m(100, 10, 0), m(100, 20, 0)).worse).toBe(true);
    expect(judgeChange(m(100, 10, 0), m(100, 19, 0)).worse).toBe(false);
  });
  it("is worse on the wait only when 1.25x and 60 s more", () => {
    expect(judgeChange(m(10, 0, 60_000), m(10, 0, 180_000))).toMatchObject({ worse: true });
    expect(judgeChange(m(10, 0, 60_000), m(10, 0, 70_000)).worse).toBe(false);
    expect(judgeChange(m(10, 0, 10_000), m(10, 0, 40_000)).worse).toBe(false);
  });
  it("names both parts, and better numbers are fine", () => {
    const v = judgeChange(m(10, 1, 60_000), m(10, 5, 180_000));
    expect(v.why).toMatch(/failures.*; .*wait/);
    expect(judgeChange(m(10, 5, 180_000), m(10, 1, 60_000)).worse).toBe(false);
  });
});

describe("reviewControllerChange", () => {
  it("rolls back when failures rose", async () => {
    const { id, at } = await applyChange();
    const measure = fake(at, m(20, 2, 1000), m(10, 4, 1000));
    const out = await run(id, at, measure);
    expect(out.status).toBe("rolled-back");
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1" });
    expect(backups()[0]).toMatchObject({ action: "undo", undoOf: id, by: "monitor", actor: "controller" });
    expect(backups()[0]!.reason).toMatch(/rolled back vars\.test_slots: failures/);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]![0]).toBe("monitor");
    expect(audit.mock.calls[0]![2][0]).toContain("rolled back");
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(backupByName("monitor", new Map())).toBe("the Foundry");
  });

  it("rolls back when only the wait rose, and names the wait", async () => {
    const { id, at } = await applyChange();
    const out = await run(id, at, fake(at, m(10, 0, 60_000), m(10, 0, 180_000)));
    expect(out.status).toBe("rolled-back");
    expect(backups()[0]!.reason).toMatch(/wait/);
  });

  it("uses equal, non-overlapping windows of at most 7 days", async () => {
    const { id, at } = await applyChange();
    for (const [days, span] of [[2, 2 * DAY], [30, 7 * DAY]] as const) {
      const measure = fake(at, m(10, 0, 0), m(10, 0, 0));
      await run(id, at, measure, {}, days);
      const qs = measure.mock.calls.map((c) => [c[0].from.getTime(), c[0].to.getTime()]);
      expect(qs).toContainEqual([at - span, at]);
      expect(qs).toContainEqual([at, at + span]);
    }
  });

  it("keeps a change that is not worse, and writes nothing", async () => {
    const { id, at } = await applyChange();
    const file = readFileSync(repoWatchersPath(), "utf8");
    const n = backups().length;
    const out = await run(id, at, fake(at, m(10, 1, 1000), m(10, 1, 1000)));
    expect(out).toMatchObject({ status: "kept" });
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(file);
    expect(backups()).toHaveLength(n);
    expect(audit).not.toHaveBeenCalled();
  });

  it("waits with too few runs before 7 days, keeps after", async () => {
    const { id, at } = await applyChange();
    expect((await run(id, at, fake(at, m(10, 0, 0), m(3, 3, 0)))).status).toBe("waiting");
    const late = await run(id, at, fake(at, m(10, 0, 0), m(3, 3, 0)), {}, 8);
    expect(late).toMatchObject({ status: "kept", why: expect.stringContaining("too few runs") });
    expect(backups()).toHaveLength(1);
  });

  it("refuses an unknown id, a person's change and an undo", async () => {
    const { id, at } = await applyChange();
    const measure = vi.fn(async () => m(10, 9, 0));
    expect((await run("nope", at, measure)).status).toBe("refused");
    updateRepoWatcher(repo, "w1", { vars: { keep: "2", test_slots: "3" } }, { ...{ describe: () => ({}), rules: { read: undefined, flowVars: () => ({}) }, flowError: () => undefined, local: false, references: () => undefined }, backup: { by: "u1" } });
    const person = backups()[0]!.id;
    expect((await run(person, at, measure)).status).toBe("refused");
    const undo = undoWatcherChange(person, { by: "u1" }).undo.id;
    expect((await run(undo, at, measure)).status).toBe("refused");
    expect(id).not.toBe(person);
    expect(measure).not.toHaveBeenCalled();
  });

  it("refuses a stale or undone change without measuring", async () => {
    const { id, at } = await applyChange();
    updateRepoWatcher(repo, "w1", { vars: { keep: "9", test_slots: "3" } }, checks);
    const measure = vi.fn(async () => m(10, 9, 0));
    const out = await run(id, at, measure);
    expect(out).toMatchObject({ status: "refused" });
    expect(measure).not.toHaveBeenCalled();
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "9", test_slots: "3" });
  });

  it("refuses an undone change", async () => {
    const { id, at } = await applyChange();
    undoWatcherChange(id, { by: "u1" });
    const measure = vi.fn(async () => m(10, 9, 0));
    const out = await run(id, at, measure);
    expect(out).toMatchObject({ status: "refused", why: expect.stringContaining("undone") });
    expect(measure).not.toHaveBeenCalled();
  });

  it("refuses a time in the future", async () => {
    const { id, at } = await applyChange();
    const measure = vi.fn(async () => m(10, 9, 0));
    const out = await reviewControllerChange(id, { measure, now: () => new Date(at - DAY), audit, redactor: emptyRedactor, settings: () => settings });
    expect(out.status).toBe("refused");
    expect(measure).not.toHaveBeenCalled();
  });

  it("fails and writes nothing when the measure throws or gives bad numbers", async () => {
    const { id, at } = await applyChange();
    const file = readFileSync(repoWatchersPath(), "utf8");
    const bad: RollbackDeps["measure"][] = [
      async () => { throw new Error("boom"); },
      async () => undefined,
      async () => m(5, 6, 0),
      async () => m(5, -1, 0),
      async () => m(5, 1, Number.NaN),
    ];
    for (const measure of bad) expect((await run(id, at, measure)).status).toBe("failed");
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(file);
    expect(audit).not.toHaveBeenCalled();
  });

  it("fails on a timeout and aborts both measurements", async () => {
    const { id, at } = await applyChange();
    const signals: AbortSignal[] = [];
    const measure: RollbackDeps["measure"] = (_q, signal) => {
      signals.push(signal);
      return new Promise(() => undefined);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = run(id, at, measure, { measureTimeoutMs: 20 });
    // the deadline is set synchronously; advancing the fake clock past it fires the timeout
    await vi.advanceTimersByTimeAsync(20);
    const out = await pending;
    expect(out.status).toBe("failed");
    expect(out).toMatchObject({ why: "the measure did not answer in time" });
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the rollback when audit or onSaved fail", async () => {
    const { id, at } = await applyChange();
    const out = await run(id, at, fake(at, m(10, 0, 0), m(10, 5, 0)), { audit: () => { throw new Error("disk"); } });
    expect(out).toMatchObject({ status: "rolled-back", warning: expect.stringContaining("audit") });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1" });
  });

  it("writes the audit lines when onSaved throws", async () => {
    const { id, at } = await applyChange();
    const out = await run(id, at, fake(at, m(10, 0, 0), m(10, 5, 0)), { onSaved: () => { throw new Error("x"); } });
    expect(out).toMatchObject({ status: "rolled-back", warning: expect.stringContaining("follow-up") });
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it("the default writer writes to the audit file, and warns when it cannot", async () => {
    const { id, at } = await applyChange();
    const measure = fake(at, m(10, 0, 0), m(10, 5, 0));
    const ok = await reviewControllerChange(id, { measure, now: () => new Date(at + 2 * DAY), redactor: emptyRedactor, settings: () => settings });
    expect(ok.status).toBe("rolled-back");
    expect(readFileSync(auditPath(), "utf8")).toContain("rolled back");
  });

  it("warns when the audit file is a folder", async () => {
    const { id, at } = await applyChange();
    mkdirSync(auditPath(), { recursive: true });
    const out = await reviewControllerChange(id, { measure: fake(at, m(10, 0, 0), m(10, 5, 0)), now: () => new Date(at + 2 * DAY), redactor: emptyRedactor, settings: () => settings });
    rmSync(auditPath(), { recursive: true, force: true });
    expect(out).toMatchObject({ status: "rolled-back", warning: expect.stringContaining("audit") });
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1" });
  });

  it("has no secret in the outcome or the audit file", async () => {
    const secret = "fake-placeholder-secret-1234";
    // the old value is only known as a secret after the original backup was made
    updateRepoWatcher(repo, "w1", { vars: { keep: "1", test_slots: secret } }, checks);
    const { id, at } = await applyChange();
    const redactor = makeRedactor([secret]);
    const out = await reviewControllerChange(id, { measure: fake(at, m(10, 0, 0), m(10, 5, 0)), now: () => new Date(at + 2 * DAY), redactor, settings: () => settings });
    expect(out.status, JSON.stringify(out)).toBe("rolled-back");
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(readFileSync(auditPath(), "utf8")).not.toContain(secret);
  });

  const ledger = () => (JSON.parse(readFileSync(controllerChangesPath(), "utf8")) as { changes: { kind: string; path: string; watcherId: string }[] }).changes;

  it("writes a cooldown entry for each rolled-back setting before it undoes the change", async () => {
    const { id, at } = await applyChange();
    const out = await run(id, at, fake(at, m(10, 0, 0), m(10, 5, 0)));
    expect(out.status).toBe("rolled-back");
    expect(ledger().filter((e) => e.kind === "rollback")).toEqual([expect.objectContaining({ path: "vars.test_slots", watcherId: "w1" })]);
  });

  it("refuses and changes nothing when the cooldown cannot be written (fails closed)", async () => {
    const { id, at } = await applyChange();
    writeFileSync(controllerChangesPath(), "not json");
    const out = await run(id, at, fake(at, m(10, 0, 0), m(10, 5, 0)));
    expect(out).toMatchObject({ status: "refused", why: expect.stringContaining("nothing is changed") });
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1", test_slots: "3" });
  });

  it("rolls back while the limits ledger is full", async () => {
    const { id, at } = await applyChange();
    const full = Array.from({ length: LEDGER_MAX }, (_, i) => ({ id: `e${i}`, at: new Date(at).toISOString(), repoId: "other", watcherId: `w${i}`, path: "every", kind: "change" }));
    writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: full }));
    const out = await run(id, at, fake(at, m(10, 0, 0), m(10, 5, 0)));
    expect(out.status).toBe("rolled-back");
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1" });
  });

  it("is refused with the repository off: nothing is measured or rolled back", async () => {
    const { id, at } = await applyChange();
    setRepoController(repo, false);
    const measure = fake(at, m(10, 0, 0), m(10, 5, 0));
    const out = await run(id, at, measure);
    expect(out).toMatchObject({ status: "refused", why: "the controller is off for this repository" });
    expect(measure).not.toHaveBeenCalled();
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1", test_slots: "3" });
    expect(existsSync(controllerOffPath())).toBe(true);
  });

  it("is refused when the Foundry switch goes off while the measure runs", async () => {
    const { id, at } = await applyChange();
    const measure = vi.fn(async (q: MeasureQuery) => {
      settings = { ...settings, enabled: false };
      return q.to.getTime() <= at ? m(10, 0, 0) : m(10, 5, 0);
    });
    const out = await run(id, at, measure);
    expect(out).toMatchObject({ status: "refused", why: expect.stringContaining("whole Foundry") });
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1", test_slots: "3" });
  });

  it("cleans the reason to one short line", async () => {
    const { id, at } = await applyChange();
    await run(id, at, fake(at, m(10, 0, 0), m(10, 5, 0)));
    const reason = backups()[0]!.reason!;
    expect(reason.length).toBeLessThanOrEqual(REASON_MAX);
    expect(reason).not.toMatch(/\p{Cc}/u);
  });
});
