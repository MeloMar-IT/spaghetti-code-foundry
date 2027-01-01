import { describe, expect, it } from "vitest";
import { detectAll, type BlindOptions } from "../src/monitor/blind.js";
import { DETECTORS, type DetectorInput, type DetectorLike } from "../src/monitor/detectors.js";
import { detectorInfo, WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { CHECK_EVERY, config, FAULTS, MIN, T0, type Fault } from "./helpers/replay-faults.js";

// Every fault of the Foundry's work, replayed through the real detectors and the blind check at 5-minute check times.

const REAL: DetectorLike[] = [...DETECTORS, ...WORK_DETECTORS];
const input = (f: Fault, t: number): DetectorInput => ({
  now: new Date(T0.getTime() + t * MIN), asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...f.at(t),
});
const opts = (f: Fault, off = false): BlindOptions => ({ everyMs: CHECK_EVERY * MIN, logKnown: false, ...f.blind, off });

/** The first check time (minutes after the fault began) at which the fault's finding appears, and the findings seen at the healthy check before it. */
function replay(f: Fault, o: { without?: string; blindOff?: boolean } = {}) {
  const detectors = REAL.filter((d) => d.name !== o.without);
  /** The fingerprints of one check: the detectors' findings and the blind measures. */
  const seen = (t: number, list: DetectorLike[] = detectors, off = o.blindOff): string[] => {
    const r = detectAll(list, input(f, t), opts(f, off));
    return [...r.found.map((x) => x.fingerprint), ...r.blind.map((b) => `monitor-blind|${b.measure}`)];
  };
  let foundAt: number | undefined;
  for (let t = 0; t <= f.limitMinutes + 2 * CHECK_EVERY && foundAt === undefined; t += CHECK_EVERY) if (seen(t).some((x) => x.startsWith(f.fingerprint))) foundAt = t;
  const healthy = [-2 * CHECK_EVERY, -CHECK_EVERY].flatMap((t) => seen(t, REAL, false));
  return { foundAt, healthy };
}

describe("every fault is found within its limit, with the right class", () => {
  for (const f of FAULTS) {
    describe(f.id, () => {
      it("finds its fault within the limit, with the class of its detector", () => {
        const { foundAt } = replay(f);
        expect(foundAt, "found at").toBeDefined();
        expect(foundAt!).toBeLessThanOrEqual(f.limitMinutes);
        expect(detectorInfo().find((d) => d.name === f.detector)?.repair).toMatch(/^(auto|ask)$/);
      });

      it("finds nothing at the healthy checks before the fault", () => {
        expect(replay(f).healthy).toEqual([]);
      });

      it("does not find it without its detector", () => {
        const { foundAt } = replay(f, f.detector === "monitor-blind" ? { blindOff: true } : { without: f.detector });
        // Another detector must not make the same finding: the fault belongs to the one in the table.
        expect(foundAt).toBeUndefined();
      });
    });
  }

  it("the classes of the table: bot-prs, branch-red, ci-main-red, dead-chain, red-fix-blocked, red-fix-failed, red-fix-waiting, self-update and test-leftovers ask, the others fix alone", () => {
    const info = detectorInfo();
    for (const f of FAULTS) expect(info.find((d) => d.name === f.detector)!.repair, f.id).toBe(["bot-prs", "branch-red", "ci-main-red","dead-chain", "develop-turn-held", "develop-turn-long", "red-fix-blocked", "red-fix-failed", "red-fix-waiting", "self-update", "test-leftovers"].includes(f.detector) ? "ask" : "auto");
  });

  it("a detector of the work that has no replay fails this guard", () => {
    const covered = new Set(FAULTS.map((f) => f.detector));
    for (const d of [...DETECTORS, ...WORK_DETECTORS, { name: "monitor-blind" }]) expect(covered.has(d.name), `${d.name} has no replay`).toBe(true);
  });
});

describe("the 2026-11-22 stall", () => {
  const stall = FAULTS.find((f) => f.id === "2026-11-22 stall")!;

  it("is found by restart-overdue at 60 minutes, with default settings, so the blind check stays quiet", () => {
    const at60 = detectAll(REAL, input(stall, 60), opts(stall));
    expect(at60.found.find((x) => x.detector === "restart-overdue")!.evidence.counts).toMatchObject({ stalled_minutes: 60 });
    expect(at60.found.map((x) => x.detector)).not.toContain("queue-stalled");
    expect(at60.blind).toEqual([]);
    const at55 = detectAll(REAL, input(stall, 55), opts(stall));
    expect(at55.found.map((x) => x.detector)).not.toContain("restart-overdue");
    expect(at55.blind).toEqual([]);
  });

  it("is still found by monitor-blind at 60 minutes without restart-overdue", () => {
    const rest = REAL.filter((d) => d.name !== "restart-overdue");
    expect(detectAll(rest, input(stall, 60), opts(stall)).blind.map((b) => b.measure)).toEqual(["runs-started"]);
  });
});

describe("the 2026-12-21 drain that freed a slot", () => {
  const f = FAULTS.find((x) => x.id === "2026-12-21 a slot frees during a drain")!;

  it("counts the stand-still from the start of the drain", () => {
    const at55 = detectAll(REAL, input(f, 55), opts(f));
    expect(at55.found.map((x) => x.detector)).not.toContain("restart-overdue");
    expect(at55.blind).toEqual([]);
    const at60 = detectAll(REAL, input(f, 60), opts(f));
    expect(at60.found.find((x) => x.detector === "restart-overdue")!.evidence.counts).toMatchObject({ stalled_minutes: 60, waited_minutes: 60, free_slots: 1 });
    expect(at60.blind).toEqual([]);
  });
});

describe("a drain that holds work", () => {
  it("names the flow and step of the run it waits for", () => {
    const f = FAULTS.find((x) => x.id === "a drain holds work")!;
    const found = detectAll(REAL, input(f, 125), opts(f)).found.find((x) => x.detector === "restart-overdue")!;
    expect(found.evidence).toMatchObject({ flows: ["issue-gitflow"], steps: ["push_main"], repos: ["acme/app"], counts: { held_jobs: 1, runs: 1 } });
    expect(JSON.stringify(found)).not.toMatch(/20261122-/);
    expect(detectAll(REAL, input(f, 115), opts(f)).found.map((x) => x.detector)).not.toContain("restart-overdue");
  });
});

describe("a stall beside architect and chore runs", () => {
  it("is a stall: those runs use no slot", () => {
    const f = FAULTS.find((x) => x.id === "the queue stalls beside architect and chore runs")!;
    expect(detectAll(REAL, input(f, 20), opts(f)).found.map((x) => x.detector)).toContain("queue-stalled");
  });
});
