import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveRun, readRunForLock, type RunSummary } from "../src/engine/state.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import type { Finding } from "../src/monitor/findings.js";
import { clearedFingerprints, unjudgedFingerprints } from "../src/monitor/detectors.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";

// The owner of a lock is read from trusted storage by its run id (#2189 review): an inaccessible record is "unreadable", which
// keeps the lock's holder and its orphan clock; only a run that is confirmed absent is "missing".

const RUN = "20261001-120000-aaaa";
let data: string;
let runsDir: string;

const runFolderOf = (id: string) => join(runsDir, id);

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "lock-owner-"));
  runsDir = join(data, "runs");
  mkdirSync(runsDir, { recursive: true });
});
afterEach(() => {
  // restore what a case may have made unreadable, so the folder can be removed
  for (const p of [join(data, "workspaces"), join(runsDir, RUN, "run.json")]) {
    try {
      chmodSync(p, 0o755);
    } catch {
      // not made, or already readable
    }
  }
  rmSync(data, { recursive: true, force: true });
});

function storeRun(id: string, status: string): void {
  const dir = runFolderOf(id);
  mkdirSync(dir, { recursive: true });
  saveRun({ runId: id, runDir: dir, workdir: join(dir, "workspace"), flow: "f", task: "t", status, vars: {}, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} }, startedAt: new Date().toISOString(), flowDef: { name: "f", steps: [] } } as unknown as RunSummary);
}

describe("readRunForLock (trusted storage by run id)", () => {
  it("returns the stored run by its id, and missing only when every runs folder could be listed", async () => {
    storeRun(RUN, "running");
    const found = await readRunForLock(runsDir, RUN);
    expect(found).toMatchObject({ run: { runId: RUN, status: "running" } });
    expect(await readRunForLock(runsDir, "20261001-120000-zzzz")).toEqual({ missing: true });
  });

  it("is unreadable, not missing, when the run.json exists but cannot be read", async () => {
    storeRun(RUN, "running");
    chmodSync(join(runFolderOf(RUN), "run.json"), 0o000);
    expect(await readRunForLock(runsDir, RUN)).toEqual({ unreadable: true });
  });

  it("is unreadable, not missing, when a workspace folder cannot be listed and the run is not in the default runs folder", async () => {
    mkdirSync(join(data, "workspaces", "team-a"), { recursive: true });
    chmodSync(join(data, "workspaces"), 0o000); // the container cannot be listed
    expect(await readRunForLock(runsDir, "20261001-120000-zzzz")).toEqual({ unreadable: true });
  });

  it("refuses an id that cannot be a run id without reading anything", async () => {
    expect(await readRunForLock(runsDir, "../etc")).toEqual({ missing: true });
  });
});

describe("orphan-lock with an incomplete read (#2189 review)", () => {
  const orphanDetector = ALL_DETECTORS.find((d) => d.name === "orphan-lock");
  const area = "orphan-lock|area|acme_app";
  const stored = (fingerprint: string): Finding => ({ detector: "orphan-lock", fingerprint, severity: "major", summary: "s", evidence: {}, about: "foundry", firstSeen: "2026-10-01T00:00:00Z", lastSeen: "2026-10-01T00:00:00Z", count: 1, gone: false } as unknown as Finding);
  const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: new Date("2026-10-03T00:00:00Z"), asleep: false, areaLocks: [], ...over }) as unknown as DetectorInput;

  it("keeps an area finding that an unsure read does not list, and leaves a complete read to the 24-hour rule as before", () => {
    expect(orphanDetector).toBeDefined();
    const detectors = [orphanDetector!];
    expect(clearedFingerprints(detectors, [stored(area)], [], input({ areaLocksUnsure: false }))).toEqual([]);
    expect(unjudgedFingerprints(detectors, [stored(area)], [], input({ areaLocksUnsure: false }))).toEqual([]);
    expect(clearedFingerprints(detectors, [stored(area)], [], input({ areaLocksUnsure: true }))).toEqual([]);
    expect(unjudgedFingerprints(detectors, [stored(area)], [], input({ areaLocksUnsure: true }))).toEqual([area]);
  });

  it("keeps an area finding through a prolonged failed scan, however old it is (no 24-hour expiry while unsure)", () => {
    const old = { ...stored(area), firstSeen: "2026-09-01T00:00:00Z", lastSeen: "2026-09-01T00:00:00Z" } as Finding;
    expect(unjudgedFingerprints([orphanDetector!], [old], [], input({ areaLocksUnsure: true, now: new Date("2026-10-10T00:00:00Z") }))).toEqual([area]);
  });

  it("does not keep an area finding through an unsure read while the detector is asleep (the 24-hour rule applies)", () => {
    expect(unjudgedFingerprints([orphanDetector!], [stored(area)], [], input({ areaLocksUnsure: true, asleep: true }))).toEqual([]);
  });

  it("keeps the 24-hour rule for a run-lock finding, as before", () => {
    const run = "orphan-lock|run|some-flow";
    expect(clearedFingerprints([orphanDetector!], [stored(run)], [], input({ areaLocksUnsure: true }))).toEqual([]);
    expect(unjudgedFingerprints([orphanDetector!], [stored(run)], [], input({ areaLocksUnsure: true }))).toEqual([]);
  });
});
