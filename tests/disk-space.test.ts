import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { archiveReading, diskIsLow, diskSizesWith, diskWatch, duArgs, duFailure, type DuReading, duReading, freePercent, GB, parseDu, readDiskSizes, readFreeSpace, sizesOf, underGb, underPercent, type DiskSpace } from "../src/disk.js";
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
    expect(r).toEqual({ ...space(1), sizesUnknown: true, unknownWhy: "the sizes could not be read" });
  });

  it("logs why the sizes are unknown once, without a path, and keeps the residual from the time of the reading", async () => {
    const lines: string[] = [];
    let free = space(5);
    const clock = { t: 0 };
    const watch = diskWatch({
      dataDir: "/d", runsDir: "/d/runs", freeSpace: () => free, now: () => clock.t, log: (l) => lines.push(l),
      sizes: async () => { throw new Error("du"); },
    });
    await watch(10);
    clock.t += 60_000;
    await watch(10);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("/d");

    const watch2 = diskWatch({ dataDir: "/d", runsDir: "/d/runs", freeSpace: () => free, now: () => clock.t, sizes: async () => ({ dataBytes: 40 * GB }) });
    expect((await watch2(10))?.otherBytes).toBe(55 * GB);
    free = space(1);
    expect((await watch2(10))?.otherBytes).toBe(55 * GB);
  });
});

describe("reading du", () => {
  const out = "100\t/d/runs/a/workspace\n10\t/d/runs/a/home\n5\t/d/runs/b/tmp\n20\t/d/runs/b\n150\t/d/runs/a\n170\t/d/runs\n9\t/other\n";

  it("parses totals and entries, ignores other paths", () => {
    const r = parseDu("/d/runs", out);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(170 * 1024);
    expect(r.entries).toContainEqual({ rel: ["a", "workspace"], bytes: 100 * 1024 });
    expect(r.entries).toHaveLength(5);
  });

  it("gives an unknown reading on a failure or with no total", () => {
    expect(parseDu("/d/runs", out, "it took too long")).toEqual({ ok: false, entries: [], why: "it took too long" });
    expect(parseDu("/d/runs", "5\t/d/runs/a\n").ok).toBe(false);
  });

  it("names the reason of a du failure", () => {
    expect(duFailure(null)).toBeUndefined();
    expect(duFailure(Object.assign(new Error("x"), { killed: true }))).toBe("it took too long");
    expect(duFailure(Object.assign(new Error("x"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))).toBe("its output was too large");
    expect(duFailure(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe("du is not installed");
    expect(duFailure(Object.assign(new Error("x"), { code: 1 }))).toBe("du exited with code 1");
  });

  it("sums the parts of the run folders", () => {
    const runs = parseDu("/d/runs", "100\t/d/runs/a/workspace\n7\t/d/runs/a/workspace.removing\n10\t/d/runs/b/home\n4\t/d/runs/b/home.removing\n5\t/d/runs/b/tmp\n122\t/d/runs\n");
    const data = parseDu("/d", "122\t/d/runs\n2\t/d/locks\n160\t/d\n");
    const s = sizesOf(runs, data, "runs", parseDu("/d/runs-archive", "30\t/d/runs-archive\n"));
    expect(s.runParts).toEqual({ workspaceBytes: 107 * 1024, homeBytes: 14 * 1024, tmpBytes: 5 * 1024, workspaces: 1 });
    expect(s.archiveBytes).toBe(30 * 1024);
    expect(s.dataBytes).toBe(160 * 1024);
    expect(s.runsBytes).toBe(122 * 1024);
    expect(s.sizesUnknown).toBeUndefined();
    expect(s.biggest?.map((b) => b.name)).not.toContain("runs");
    expect(s.biggest?.length).toBeLessThanOrEqual(5);
  });

  it("drops what a failed reading would give", () => {
    const ok = parseDu("/d", "122\t/d/runs\n160\t/d\n");
    const arch = parseDu("/d/runs-archive", "30\t/d/runs-archive\n");
    const bad = parseDu("/d/runs", "", "it took too long");
    const a = sizesOf(bad, ok, "runs", arch);
    expect(a.runParts).toBeUndefined();
    expect(a.runsBytes).toBeUndefined(); // the data reading stays on its own disk, so it is no fallback
    expect(a.sizesUnknown).toBe(true);
    expect(a.unknownWhy?.startsWith("runs/")).toBe(true);
    const b = sizesOf(parseDu("/d/runs", "1\t/d/runs\n"), parseDu("/d", "", "du exited with code 1"), "runs", arch);
    expect(b.dataBytes).toBeUndefined();
    expect(b.archiveBytes).toBe(30 * 1024);
    expect(b.sizesUnknown).toBe(true);
    const c = sizesOf(bad, parseDu("/d", "", "x"), "runs", arch);
    expect(c.biggest).toEqual([]);
    const d = sizesOf(ok, ok, "runs", parseDu("/d/runs-archive", "", "du exited with code 1"));
    expect(d.archiveBytes).toBeUndefined();
    expect(d.sizesUnknown).toBe(true);
    expect(d.unknownWhy).toContain("runs-archive/");
  });

  it("fails through the real du wrapper: missing program, bad folder", async () => {
    const missing = await duReading("/d/runs", 1, 1024, 1000, "no-such-du-program");
    expect(missing).toMatchObject({ ok: false, why: "du is not installed" });
    const tmp = mkdtempSync(join(tmpdir(), "du-fail-"));
    try {
      const gone = await duReading(join(tmp, "nope"), 1, 1024 * 1024, 5000);
      expect(gone.ok).toBe(false);
      mkdirSync(join(tmp, "a"));
      writeFileSync(join(tmp, "a", "f"), "x");
      const small = await duReading(tmp, 2, 10, 5000);
      expect(small).toMatchObject({ ok: false, why: "its output was too large" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads real sizes of a temporary folder", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "du-real-"));
    try {
      mkdirSync(join(tmp, "runs", "r1", "workspace"), { recursive: true });
      mkdirSync(join(tmp, "runs", "r1", "home"), { recursive: true });
      mkdirSync(join(tmp, "runs-archive", "x"), { recursive: true });
      writeFileSync(join(tmp, "runs", "r1", "workspace", "f"), "x".repeat(8192));
      writeFileSync(join(tmp, "runs", "r1", "home", "g"), "x".repeat(8192));
      writeFileSync(join(tmp, "runs-archive", "x", "h"), "x".repeat(8192));
      const s = await readDiskSizes(tmp, join(tmp, "runs"));
      expect(s.sizesUnknown).toBeUndefined();
      expect(s.runParts?.workspaces).toBe(1);
      expect(s.runParts!.workspaceBytes).toBeGreaterThan(0);
      expect(s.archiveBytes).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("measures runs-archive/ beside the runs folder when the runs folder is outside the data folder", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "du-split-"));
    try {
      mkdirSync(join(tmp, "data", "locks"), { recursive: true });
      mkdirSync(join(tmp, "runs", "r1", "workspace"), { recursive: true });
      mkdirSync(join(tmp, "runs-archive", "x"), { recursive: true });
      writeFileSync(join(tmp, "data", "locks", "l"), "x".repeat(4096));
      writeFileSync(join(tmp, "runs", "r1", "workspace", "f"), "x".repeat(4096));
      writeFileSync(join(tmp, "runs-archive", "x", "h"), "x".repeat(16384));
      const s = await readDiskSizes(join(tmp, "data"), join(tmp, "runs"));
      expect(s.sizesUnknown).toBeUndefined();
      expect(s.archiveBytes).toBeGreaterThanOrEqual(16 * 1024);
      expect(s.dataBytes).toBeLessThan(16 * 1024);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds du arguments, with -x only on request", () => {
    expect(duArgs("/d", 1)).toEqual(["-k", "-d", "1", "/d"]);
    expect(duArgs("/d", 1, true)).toEqual(["-k", "-x", "-d", "1", "/d"]);
  });

  it("accepts -x in the real du", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "du-x-"));
    try {
      writeFileSync(join(tmp, "f"), "x".repeat(4096));
      const r = await duReading(tmp, 1, 1024 * 1024, 5000, "du", true);
      expect(r.ok).toBe(true);
      expect(r.total).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  const okRead = (total: number): DuReading => ({ ok: true, total, entries: [] });
  const err = (code: string | undefined) => Object.assign(new Error("failed /secret/path"), code ? { code } : {});

  it("archiveReading: a missing archive is empty and is not read", async () => {
    let reads = 0;
    const r = await archiveReading("/d/a", () => Promise.reject(err("ENOENT")), async () => (reads++, okRead(1)));
    expect(r).toEqual({ ok: true, total: 0, entries: [] });
    expect(reads).toBe(0);
  });

  it("archiveReading: other failures are unknown, with the code and no path", async () => {
    let reads = 0;
    const read = async () => (reads++, okRead(1));
    const a = await archiveReading("/secret/path", () => Promise.reject(err("EACCES")), read);
    expect(a).toEqual({ ok: false, entries: [], why: "it could not be looked at (EACCES)" });
    expect((await archiveReading("/d", () => Promise.reject(err(undefined)), read)).why).toBe("it could not be looked at (unknown)");
    expect((await archiveReading("/d", () => Promise.reject(null), read)).why).toBe("it could not be looked at (unknown)");
    expect((await archiveReading("/d", () => Promise.reject(undefined), read)).ok).toBe(false);
    expect(reads).toBe(0);
  });

  it("archiveReading: reads when the look works, and does not reject when the reader does", async () => {
    expect(await archiveReading("/d/a", async () => ({}), async (d) => okRead(d.length))).toEqual(okRead(4));
    const r = await archiveReading("/d/a", async () => ({}), () => Promise.reject(err("EIO")));
    expect(r).toMatchObject({ ok: false, why: "it could not be read (EIO)" });
  });

  it("an archive that cannot be looked at gives unknown sizes, through diskWatch, with no path in the log or the evidence", async () => {
    const sizes = diskSizesWith(async (dir) => okRead(dir.length), (p) => (p.endsWith("runs-archive") ? Promise.reject(err("EACCES")) : Promise.resolve({})));
    const s = await sizes("/d", "/d/runs");
    expect(s.archiveBytes).toBeUndefined();
    expect(s.sizesUnknown).toBe(true);
    expect(s.unknownWhy).toContain("runs-archive/");
    expect(s.unknownWhy).toContain("EACCES");
    expect(s.unknownWhy).not.toContain("/d");
    const lines: string[] = [];
    const v = await diskWatch({ dataDir: "/d", runsDir: "/d/runs", freeSpace: () => space(5), sizes, log: (l) => lines.push(l) })(10);
    expect(v?.archiveBytes).toBeUndefined();
    expect(lines.join("\n")).toContain("EACCES");
    expect(lines.join("\n")).not.toContain("/secret");
    expect(lines.join("\n")).not.toContain("/d/");
  });

  it("keeps the outside use when the data folder has another disk mounted inside it", async () => {
    const calls: { dir: string; sameDisk: boolean }[] = [];
    const sizes = diskSizesWith(async (dir, _depth, _max, sameDisk) => {
      calls.push({ dir, sameDisk });
      if (dir === "/data") return okRead(sameDisk ? 40 * GB : 500 * GB);
      return okRead(GB);
    }, async () => ({}));
    const v = await diskWatch({ dataDir: "/data", runsDir: "/data/runs", freeSpace: () => space(5), sizes })(10);
    expect(calls.find((c) => c.dir === "/data")?.sameDisk).toBe(true);
    expect(calls.filter((c) => c.dir !== "/data").every((c) => !c.sameDisk)).toBe(true);
    expect(v?.dataBytes).toBe(40 * GB);
    expect(v?.otherBytes).toBe(55 * GB);
  });

  it("keeps the runs size unknown when the runs reading fails, even with mounted content", async () => {
    const sizes = diskSizesWith(async (dir) => (dir === "/data/runs" ? { ok: false, entries: [], why: "it took too long" } : { ok: true, total: 40 * GB, entries: [{ rel: ["runs"], bytes: GB }] }), async () => ({}));
    const s = await sizes("/data", "/data/runs");
    expect(s.runsBytes).toBeUndefined();
    expect(s.sizesUnknown).toBe(true);
  });

  it("reports an unreadable archive as unknown with the real stat", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "du-perm-"));
    try {
      mkdirSync(join(tmp, "data"), { recursive: true });
      mkdirSync(join(tmp, "locked", "runs"), { recursive: true });
      chmodSync(join(tmp, "locked"), 0o000);
      const s = await readDiskSizes(join(tmp, "data"), join(tmp, "locked", "runs"));
      expect(s.archiveBytes).toBeUndefined();
      expect(s.unknownWhy).toContain("runs-archive/");
      expect(s.unknownWhy).toContain("EACCES");
    } finally {
      chmodSync(join(tmp, "locked"), 0o700);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports no archive as empty, not unknown", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "du-noarch-"));
    try {
      mkdirSync(join(tmp, "data"), { recursive: true });
      const s = await readDiskSizes(join(tmp, "data"), join(tmp, "runs"));
      expect(s.archiveBytes).toBe(0);
      expect(s.sizesUnknown).toBe(true);
      expect(s.unknownWhy).toContain("runs/");
      expect(s.unknownWhy).not.toContain("runs-archive/");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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

  it("gives the size counts in a fixed order, and marks unknown sizes", () => {
    const full = run(input({
      ...space(5), dataBytes: 30 * GB, otherBytes: 65 * GB, runsBytes: 20 * GB, archiveBytes: GB,
      runParts: { workspaceBytes: 10 * GB, homeBytes: 2 * GB, tmpBytes: GB, workspaces: 4 },
    }));
    const counts = full[0]!.evidence.counts as Record<string, number>;
    expect(Object.keys(counts)).toEqual(["free_mb", "total_mb", "limit_percent", "data_mb", "other_used_mb", "runs_mb", "runs_workspace_mb", "runs_home_mb", "runs_tmp_mb", "run_workspaces", "runs_archive_mb"]);
    expect(counts.other_used_mb).toBe(65 * 1024);
    expect(counts.run_workspaces).toBe(4);
    const unknown = run(input({ ...space(5), runsBytes: GB, sizesUnknown: true }));
    expect(Object.keys(unknown[0]!.evidence.counts as object)).toEqual(["free_mb", "total_mb", "limit_percent", "runs_mb", "sizes_unknown"]);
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
