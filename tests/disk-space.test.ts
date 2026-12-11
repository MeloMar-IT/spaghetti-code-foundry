import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { diskIsLow, diskWatch, freePercent, GB, readFreeSpace, underGb, underPercent, type DiskSpace } from "../src/disk.js";
import { parseFlow } from "../src/flow/load.js";
import { runDetectors, type DetectorInput } from "../src/monitor/detectors.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";
import { nextStep } from "../src/next-step.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { statusHelp, statusName } from "../src/words.js";

const space = (freeGb: number, totalGb = 100): DiskSpace => ({ freeBytes: freeGb * GB, totalBytes: totalGb * GB });

describe("free space", () => {
  it("reads the real disk of a folder", () => {
    const d = readFreeSpace(tmpdir());
    expect(d && d.totalBytes > 0 && d.freeBytes >= 0 && d.freeBytes <= d.totalBytes).toBe(true);
    expect(readFreeSpace(join(tmpdir(), "no-such-folder-here", "x"))).toBeUndefined();
  });

  it("judges the limits; 0 turns a limit off", () => {
    expect(freePercent(space(5))).toBe(5);
    expect(underPercent(space(9), 10)).toBe(true);
    expect(underPercent(space(10), 10)).toBe(false);
    expect(underPercent(space(1), 0)).toBe(false);
    expect(underGb(space(2.9), 3)).toBe(true);
    expect(underGb(space(3), 3)).toBe(false);
    expect(underGb(space(0), 0)).toBe(false);
  });

  it("says a disk is low only when its free space is read and under the percent", () => {
    expect(diskIsLow(() => space(5), "/data", 10)).toBe(true);
    expect(diskIsLow(() => space(10), "/data", 10)).toBe(false);
    expect(diskIsLow(() => space(5), "/data", 0)).toBe(false);
    expect(diskIsLow(() => undefined, "/data", 10)).toBe(false);
    expect(diskIsLow(() => { throw new Error("no disk"); }, "/data", 10)).toBe(false);
  });
});

describe("diskWatch", () => {
  it("reads the sizes only while the disk is under the limit, and then once an hour", async () => {
    let free = space(50);
    let sizeCalls = 0;
    const clock = { t: 0 };
    const watch = diskWatch({
      dataDir: "/data", runsDir: "/data/runs", freeSpace: () => free, now: () => clock.t,
      sizes: async () => (sizeCalls++, { runsBytes: 40 * GB, biggest: [{ name: "runs/a", bytes: 2 * GB }] }),
    });
    expect(await watch(10)).toEqual(free);
    expect(sizeCalls).toBe(0);
    free = space(5);
    expect(await watch(10)).toMatchObject({ freeBytes: 5 * GB, runsBytes: 40 * GB, biggest: [{ name: "runs/a" }] });
    clock.t += 30 * 60_000;
    await watch(10);
    expect(sizeCalls).toBe(1);
    clock.t += 31 * 60_000;
    await watch(10);
    expect(sizeCalls).toBe(2);
  });

  it("gives nothing when the free space cannot be read, and survives sizes that fail", async () => {
    expect(await diskWatch({ dataDir: "/d", runsDir: "/d/runs", freeSpace: () => undefined })(10)).toBeUndefined();
    const r = await diskWatch({ dataDir: "/d", runsDir: "/d/runs", freeSpace: () => space(1), sizes: async () => { throw new Error("du"); } })(10);
    expect(r).toEqual(space(1));
  });
});

describe("the disk-low detector", () => {
  const config = ConfigSchema.parse({}).monitor;
  const input = (disk: DetectorInput["disk"], limit?: number): DetectorInput =>
    ({ now: new Date("2026-12-10T12:00:00Z"), asleep: false, config: limit === undefined ? config : { ...config, disk_low: { percent: limit } }, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "monitor", disk }) as unknown as DetectorInput;
  const run = (i: DetectorInput) => runDetectors(ALL_DETECTORS.filter((d) => d.name === "disk-low"), i);

  it("is quiet when the disk is not read, or has enough free space", () => {
    expect(run(input(undefined))).toEqual([]);
    expect(run(input(space(20)))).toEqual([]);
    expect(run(input(space(10)))).toEqual([]);
  });

  it("warns under the limit with the sizes of runs/ and the biggest folders", () => {
    const f = run(input({ ...space(5), runsBytes: 51 * GB, biggest: [{ name: "runs/20261201-120000-abcd", bytes: 0.2 * GB }, { name: "locks", bytes: GB }] }));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "disk-low", fingerprint: "disk-low", severity: "major", about: "foundry" });
    expect(f[0]!.summary).toContain("5.0%");
    expect(f[0]!.summary).toContain("5.0 GB");
    expect(f[0]!.evidence.lines).toEqual(["runs/: 51.0 GB", "runs/20261201-120000-abcd: 0.2 GB", "locks: 1.0 GB"]);
  });

  it("follows the limit of the setting; 0 turns it off", () => {
    expect(run(input(space(15), 20))).toHaveLength(1);
    expect(run(input(space(1), 0))).toEqual([]);
  });
});

describe("no new run starts under the free-space limit", () => {
  let tmp: string;
  let s: Scheduler | undefined;
  let low: string | undefined;
  let lines: string[];
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "disk-sched-"));
    mkdirSync(join(tmp, "runs"));
    low = undefined;
    lines = [];
  });
  afterEach(() => {
    s?.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const flow = parseFlow("name: quick\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: 'echo hi'}\n");
  const make = () =>
    (s = new Scheduler({
      runsDir: join(tmp, "runs"), config: () => ConfigSchema.parse({ bot: { name: "Bot", email: "bot@example.com" } }),
      lowDisk: () => low, diskRecheckMs: 20, onProblem: (l) => lines.push(l),
    }));

  it("holds a new run with a clear reason, says so once, and starts it when space is free again", async () => {
    low = "only 2.0 GB are free on the disk of the data folder, under the limit of 3 GB (limits.min_free_gb)";
    make();
    const id = s!.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "test" });
    const p = s!.queue().pending.find((x) => x.runId === id);
    expect(p?.limit).toBe("disk");
    expect(s!.queue().active).toEqual([]);
    s!.recheck();
    expect(lines.filter((l) => l.includes("no new run starts"))).toHaveLength(1);
    expect(lines[0]).toContain("2.0 GB");
    // the words a person reads
    const n = nextStep("user_limit", {}, { userLimit: "disk" });
    expect(n.text).toContain("disk");
    expect(statusName("user_limit", { disk: true })).toBe("waiting — the disk is nearly full");
    expect(statusHelp("user_limit", { disk: true })).toContain("Free some disk space");
    low = undefined; // the timer looks again by itself
    const done = await s!.wait(id);
    expect(done?.status).toBe("succeeded");
  });

  it("does not hold a resume: the run is already started", async () => {
    make();
    const id = s!.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "test" });
    expect((await s!.wait(id))?.status).toBe("succeeded");
    low = "only 1.0 GB are free";
    const id2 = s!.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "test" });
    expect(s!.queue().pending.find((x) => x.runId === id2)?.limit).toBe("disk");
    // a queued resume is not a new run: it has no limit
    s!.submit({ kind: "resume", runId: id, from: "a" }, { source: "test" });
    expect(s!.queue().pending.find((x) => x.runId === id)?.limit).not.toBe("disk");
  });
});
