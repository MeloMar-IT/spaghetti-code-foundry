import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import type { ActiveRun, DetectorInput, DevelopLock } from "../src/monitor/detectors.js";
import { developTurnLong, developTurnOf } from "../src/monitor/develop-turn.js";

// #2189: one broken folder, workspace or holder no longer turns the merge-turn check off; a holder that cannot be read is reported
// without a name; in the grace after a wake-up a finding closes once the turn is released or nobody waits.

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;
const flowDef = { name: "issue-gitflow", defaults: {}, steps: [{ id: "wait_develop", type: "shell", run: "x" }] } as never;

const HID = "20261001-090000-hold";
const ANON = "20261001-080000-anon";

const run = (over: Partial<RunSummary> = {}): RunSummary =>
  ({ runId: HID, flow: "issue-gitflow", task: "t", status: "running", startedAt: ago(5 * HOUR), vars: { github_repo: "acme/app", issue: "7" }, history: [], totalCostUsd: 0, state: { next: "test_develop", steps: {}, visits: {} }, flowDef, ...over }) as unknown as RunSummary;
let w = 0;
const waiter = (over: Partial<RunSummary> = {}): ActiveRun => ({
  run: run({ runId: `20261001-100000-w${++w}`, startedAt: ago(HOUR), vars: { github_repo: "acme/app", issue: "3" }, state: { next: "wait_develop", steps: {}, visits: {} }, ...over }),
});
const hold = (): ActiveRun => ({ run: run(), lastWrite: ago(MIN) });
const lockAt = (at: string, over: Partial<DevelopLock> = {}): DevelopLock => ({ repo: "acme_app", runId: HID, at, workspace: "default", ...over });
const input = (over: Partial<DetectorInput> = {}): DetectorInput =>
  ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over }) as DetectorInput;
const long = (over: Partial<DetectorInput> = {}) => developTurnLong.run(input(over));
const lines = (f: { evidence: unknown }) => (f.evidence as { lines: string[] }).lines;
const FP = "develop-turn-long|acme/app";

const lk = (over: Partial<{ key: string; repo: string; runId: string; areas: string[]; at: string; marker: boolean }> = {}) =>
  ({ key: "acme_app/a.json", repo: "acme_app", runId: "r1", areas: ["@develop"], at: ago(200 * MIN), ...over });
const turnOf = (over: Partial<Parameters<typeof developTurnOf>[0]> = {}) =>
  developTurnOf({ locks: [lk()], max: 500, gaps: { all: 0, folders: [] }, loaded: [], activeIds: [], loadRun: () => undefined, lastWriteOf: () => undefined, ...over });

describe("develop-turn-long next to a folder or workspace that could not be read", () => {
  it("reports a healthy blocked repository next to a broken one, and closes only the healthy one when it is released", () => {
    const turn = turnOf({ locks: [lk({ runId: HID })], loaded: [hold()], activeIds: [HID], gaps: { all: 0, folders: ["default/acme_broken"] } });
    expect(turn.unsure).toEqual(["default/acme_broken"]);
    const busy = input({ developLocks: turn.locks, developUnsure: turn.unsure, active: [hold(), waiter()] });
    const found = developTurnLong.run(busy);
    expect(found.map((f) => f.fingerprint)).toEqual([FP]);
    expect(developTurnLong.clears?.(busy, "develop-turn-long|acme/broken")).toBe(false);
    const released = input({ developLocks: [], developUnsure: turn.unsure });
    expect(developTurnLong.clears?.(released, FP)).toBe(true);
    expect(developTurnLong.clears?.(released, "develop-turn-long|acme/broken")).toBe(false);
  });

  it("marks everything unsure, and keeps the healthy finding, when the list is cut, a whole list is gone or an active run without a lock cannot be loaded", () => {
    const cases = [
      turnOf({ locks: [lk({ runId: HID }), lk({ key: "acme_app/b.json" })], max: 2, loaded: [hold()], activeIds: [HID] }),
      turnOf({ locks: [lk({ runId: HID })], loaded: [hold()], activeIds: [HID], gaps: { all: 1, folders: [] } }),
      turnOf({ locks: [lk({ runId: HID })], loaded: [hold()], activeIds: [HID, "lost"] }),
    ];
    for (const turn of cases) {
      expect(turn.unsure).toContain("*");
      expect(turn.locks.length).toBeGreaterThan(0);
      const i = input({ developLocks: turn.locks, developUnsure: turn.unsure, active: [hold(), waiter()] });
      expect(developTurnLong.run(i)).toHaveLength(1);
      expect(developTurnLong.clears?.(i, FP)).toBe(false);
      expect(developTurnLong.clears?.(i, "develop-turn-long|any/other")).toBe(false);
    }
  });

  it("a whole workspace that is not read blocks closing while it is marked, and detection still runs", () => {
    const i = input({ developLocks: [lockAt(ago(200 * MIN))], developUnsure: ["team-a/*"], active: [hold(), waiter()] });
    expect(developTurnLong.run(i)).toHaveLength(1);
    expect(developTurnLong.clears?.(i, FP)).toBe(false);
    expect(developTurnLong.clears?.({ ...i, developUnsure: [] }, FP)).toBe(true);
  });
});

describe("external holders (the table of tools/area-lock)", () => {
  const ended = (id: string) => run({ runId: id, status: "succeeded" });
  const running = (id: string) => run({ runId: id, status: "running" });

  it("ignores a marker lock whose marker is gone, and leaves its folder sure", () => {
    const out = turnOf({ locks: [lk({ runId: "r7", marker: true })], isMarked: () => false, loadRun: () => running("r7") });
    expect(out).toMatchObject({ external: [], anonymous: [], unsure: [] });
  });

  it("names a marker lock when the stored run is the same and running", () => {
    const out = turnOf({ locks: [lk({ runId: "r7", marker: true })], isMarked: () => true, loadRun: () => running("r7") });
    expect(out.external.map((a) => a.run.runId)).toEqual(["r7"]);
    expect(out.anonymous).toEqual([]);
  });

  it.each([
    ["an ended run", () => ended("r7")],
    ["another run", () => running("r8")],
    ["no run", () => undefined],
    ["a read that throws", () => { throw new Error("unreadable"); }],
  ])("keeps a marker lock with its marker present as an anonymous holder when storage has %s", (_n, loadRun) => {
    const out = turnOf({ locks: [lk({ runId: "r7", marker: true })], isMarked: () => true, loadRun });
    expect(out.external).toEqual([]);
    expect(out.anonymous.map((l) => l.repo)).toEqual(["acme_app"]);
    expect(out.unsure).toEqual([]);
  });

  it("names a lock without a marker only when the stored run is the same and running", () => {
    expect(turnOf({ locks: [lk({ runId: "r7" })], loadRun: () => running("r7") }).external).toHaveLength(1);
    const over = turnOf({ locks: [lk({ runId: "r7" })], loadRun: () => ended("r7") });
    expect(over).toMatchObject({ external: [], anonymous: [], unsure: [] });
  });

  it("leaves the folder unsure for a lock without a marker when the run is not found or is another run, and counts a throw as running", () => {
    expect(turnOf({ locks: [lk({ runId: "r7" })], loadRun: () => undefined }).unsure).toEqual(["default/acme_app"]);
    expect(turnOf({ locks: [lk({ runId: "r7" })], loadRun: () => running("r8") }).unsure).toEqual(["default/acme_app"]);
    const thrown = turnOf({ locks: [lk({ runId: "r7" })], loadRun: () => { throw new Error("x"); } });
    expect(thrown.anonymous).toHaveLength(1);
    expect(thrown.unsure).toEqual([]);
  });

  describe("through the real run storage", () => {
    let runsDir: string;
    beforeEach(() => {
      runsDir = mkdtempSync(join(tmpdir(), "turn-scope-"));
    });
    afterEach(() => rmSync(runsDir, { recursive: true, force: true }));
    const store = (id: string, status: string) => {
      const runDir = join(runsDir, id);
      mkdirSync(runDir, { recursive: true });
      saveRun(run({ runId: id, status, runDir } as Partial<RunSummary>));
    };

    it("names a lock without a marker whose stored status is running, and not one that failed", () => {
      store("20261001-070000-ext1", "running");
      store("20261001-070000-ext2", "failed");
      const turn = (id: string) => turnOf({ locks: [lk({ runId: id })], loadRun: (runId) => loadRun(runsDir, runId) });
      expect(turn("20261001-070000-ext1").external.map((a) => a.run.runId)).toEqual(["20261001-070000-ext1"]);
      expect(turn("20261001-070000-ext2")).toMatchObject({ external: [], anonymous: [], unsure: [] });
      expect(turn("20261001-070000-none").unsure).toEqual(["default/acme_app"]);
    });
  });
});

describe("a holder that cannot be read", () => {
  const anon = (at: string) => [lockAt(at, { runId: ANON })];

  it("is reported with a line that says so, and no run id anywhere", () => {
    const f = long({ developLocks: [], developAnonymous: anon(ago(200 * MIN)), active: [waiter()] });
    expect(f).toHaveLength(1);
    expect(f[0]!.fingerprint).toBe(FP);
    expect(f[0]!.summary).toContain("cannot read");
    expect(lines(f[0]!).join(" ")).toContain("could not be read");
    expect(JSON.stringify(f)).not.toContain(ANON);
    expect(JSON.stringify(f)).not.toMatch(/20261001-/);
  });

  it("is not reported without a waiter, within two hours, or with a waiter of another folder", () => {
    expect(long({ developLocks: [], developAnonymous: anon(ago(200 * MIN)), active: [] })).toEqual([]);
    expect(long({ developLocks: [], developAnonymous: anon(ago(100 * MIN)), active: [waiter()] })).toEqual([]);
    expect(long({ developLocks: [], developAnonymous: anon(ago(200 * MIN)), active: [waiter({ vars: { github_repo: "acme/other", issue: "3" } })] })).toEqual([]);
  });

  it("counts the hold from the wake-up when that is later than the lock", () => {
    expect(long({ developLocks: [], developAnonymous: anon(ago(300 * MIN)), active: [waiter()], wokeAt: ago(30 * MIN) })).toEqual([]);
  });

  it("falls back to the lock folder for the fingerprint when the waiter has no repository", () => {
    const f = long({ developLocks: [], developAnonymous: [lockAt(ago(200 * MIN), { runId: ANON, repo: "local" })], active: [waiter({ vars: { issue: "3" } })] });
    expect(f.map((x) => x.fingerprint)).toEqual(["develop-turn-long|local"]);
    expect(f[0]).not.toHaveProperty("repo");
  });
});

describe("the grace after a wake-up", () => {
  const woke = { wokeAt: ago(30 * MIN) };
  const busy = (over: Partial<DetectorInput> = {}) => input({ ...woke, developLocks: [lockAt(ago(300 * MIN))], developUnsure: [], active: [hold(), waiter()], ...over });

  it("closes a finding when the lock is released", () => {
    expect(developTurnLong.clears?.(busy({ developLocks: [] }), FP)).toBe(true);
  });

  it("closes a finding when the holder remains but nobody waits", () => {
    expect(developTurnLong.clears?.(busy({ active: [hold()] }), FP)).toBe(true);
  });

  it("keeps a finding while the holder and a waiter remain, and while the folder is unsure", () => {
    expect(developTurnLong.clears?.(busy(), FP)).toBe(false);
    expect(developTurnLong.clears?.(busy({ developLocks: [] , developUnsure: ["default/acme_app"] }), FP)).toBe(false);
    expect(developTurnLong.clears?.(busy({ developLocks: [], developUnsure: ["*"] }), FP)).toBe(false);
  });

  it("keeps a finding for an anonymous holder while a waiter remains, and closes it when the waiter is gone", () => {
    const a = { developLocks: [], developAnonymous: [lockAt(ago(300 * MIN), { runId: ANON })] };
    expect(developTurnLong.clears?.(busy({ ...a, active: [waiter()] }), FP)).toBe(false);
    expect(developTurnLong.clears?.(busy({ ...a, active: [] }), FP)).toBe(true);
  });

  it("reports the hold again after the grace when the holder is still there more than two hours after the wake-up", () => {
    const i = busy({ wokeAt: ago(150 * MIN) });
    expect(developTurnLong.run(i)).toHaveLength(1);
    // outside the grace `clears` is the plain rule (as before): a finding still found stays open because the detector reports it
    expect(developTurnLong.clears?.(i, FP)).toBe(true);
    expect(developTurnLong.clears?.({ ...i, developUnsure: ["default/acme_app"] }, FP)).toBe(false);
  });

  it("does not report during the grace", () => {
    expect(developTurnLong.run(busy())).toEqual([]);
  });
});
