import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { BASE_CHECK_FLOW, baseStopIssue, parseBaseStop, readBaseStop, type BaseStop, type LiveRed } from "../src/red-base.js";
import { BaseStopReader, redStopRuns, type RunStop, type StopFileHandle } from "../src/monitor/red-stops.js";

const C = "a".repeat(40);
const D = "b".repeat(40);
let n = 0;
const stop = (over: Partial<BaseStop> = {}, repo = "acme/app"): RunStop => ({
  repo,
  stop: { runId: `r${++n}`, issue: n, branch: "develop", commit: C, clean: true, at: "2026-10-01T10:00:00Z", failing: ["a.B.c"], assertions: [], ...over },
});
const red = (over: Partial<LiveRed> = {}): LiveRed => ({ repo: "acme/app", branch: "develop", commit: C, since: "2026-10-01T10:00:00Z", failing: ["a.B.c"], ...over });
const ids = (s: RunStop[], reds: LiveRed[] | undefined) => [...redStopRuns(s, reds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

describe("redStopRuns", () => {
  it("covers a stop that the live red state of its commit lists in full (#2107)", () => {
    const s = stop();
    expect(ids([s], [red()])).toEqual([s.stop.runId]);
  });

  it("covers a stop whose failing tests are a subset of the state's list", () => {
    const s = stop({ failing: ["a.B.c"] });
    expect(ids([s], [red({ failing: ["a.B.c", "x.Y.z"] })])).toEqual([s.stop.runId]);
  });

  it("does not cover a stop with a failing test outside the state's list", () => {
    const s = stop({ clean: false, failing: ["a.B.c", "x.Y.z"] });
    expect(ids([s], [red()])).toEqual([]);
  });

  it("does not cover without a recorded state: none, or an unreadable file (undefined)", () => {
    expect(ids([stop()], [])).toEqual([]);
    expect(ids([stop()], undefined)).toEqual([]);
  });

  it("does not cover when the state names another commit, branch or repository", () => {
    expect(ids([stop()], [red({ commit: D })])).toEqual([]);
    expect(ids([stop()], [red({ branch: "main" })])).toEqual([]);
    expect(ids([stop()], [red({ repo: "acme/other" })])).toEqual([]);
    expect(ids([stop({}, "acme/other")], [red()])).toEqual([]);
  });

  it("does not cover a state that lists no failing tests", () => {
    expect(ids([stop()], [red({ failing: undefined })])).toEqual([]);
  });

  it("never covers a clean gate stop, even with a state", () => {
    expect(ids([stop({ gate: true })], [red()])).toEqual([]);
  });

  it("covers the stops of two issues with the same list at the recorded commit", () => {
    const a = stop({ clean: false });
    const b = stop({ clean: false });
    expect(ids([a, b], [red()])).toHaveLength(2);
  });
});

describe("BaseStopReader", () => {
  const FILE = { version: 1, branch: "develop", commit: C, clean: true, at: "2026-10-01T10:00:00Z", failing: ["a.B.c"], assertions: [] };
  const hist = [{ id: "baseline_failed", type: "shell", visit: 1, ok: false, error: "x", output: "BASELINE: stopped — the issue names no failing tests to fix\n" } as unknown as StepRecord];
  /** A fake open stop file: `size` is what stat reports; reads serve `bytes` from the position on. */
  const handleOf = (bytes: Buffer, o: { size?: number; failStat?: boolean } = {}) => {
    const h = { closed: false, served: 0, requests: [] as number[] };
    const handle: StopFileHandle = {
      stat: async () => {
        if (o.failStat) throw new Error("EIO in this test");
        return { isFile: () => true, size: o.size ?? bytes.length, ino: 1, mtimeMs: 1, ctimeMs: 1 };
      },
      read: async (buf, offset, length, position) => {
        const n = Math.max(0, Math.min(length, bytes.length - position));
        bytes.copy(buf, offset, position, position + n);
        h.served += n;
        h.requests.push(length);
        return { bytesRead: n };
      },
      close: async () => {
        h.closed = true;
      },
    };
    return { handle, h };
  };
  const roots: string[] = [];
  afterEach(() => {
    for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "red-stops-"));
    roots.push(d);
    return d;
  };
  const mkRun = (name: string, file: string | undefined, over: Partial<RunSummary> = {}): RunSummary => {
    const runDir = join(tmp(), name);
    mkdirSync(runDir);
    if (file !== undefined) writeFileSync(join(runDir, "baseline-stop.json"), file);
    return { runId: `r-${name}`, flow: "issue-gitflow", status: "failed", vars: { github_repo: "acme/app", issue: "5" }, history: hist, runDir, ...over } as unknown as RunSummary;
  };
  const read = async (file: string | undefined, over: Partial<RunSummary> = {}): Promise<RunStop[]> => new BaseStopReader().read([mkRun("x", file, over)]);

  it("reads a valid stop record with its repository", async () => {
    const got = await read(JSON.stringify(FILE));
    expect(got).toHaveLength(1);
    expect(got[0]!.repo).toBe("acme/app");
    expect(got[0]!.stop.runId).toBe("r-x");
  });

  it("gives the same stop as readBaseStop", async () => {
    const run = mkRun("x", JSON.stringify(FILE));
    const got = await new BaseStopReader().read([run]);
    expect(got[0]!.stop).toEqual(readBaseStop(run));
  });

  it("gives nothing for a missing, broken, wrong-version or empty record", async () => {
    expect(await read(undefined)).toEqual([]);
    expect(await read("{ nope")).toEqual([]);
    expect(await read(JSON.stringify({ ...FILE, version: 2 }))).toEqual([]);
    expect(await read(JSON.stringify({ ...FILE, failing: [] }))).toEqual([]);
  });

  it("gives nothing for a succeeded run or a run without a repository, and does not open the file", async () => {
    const r = new BaseStopReader();
    expect(await r.read([mkRun("a", JSON.stringify(FILE), { status: "succeeded" }), mkRun("b", JSON.stringify(FILE), { vars: { issue: "5" } })])).toEqual([]);
    expect(r.reads).toBe(0);
    expect(r.cached).toBe(0);
  });

  it("does not read or parse an unchanged record again", async () => {
    const run = mkRun("x", JSON.stringify(FILE));
    const r = new BaseStopReader();
    const first = await r.read([run]);
    const reads = r.reads;
    const second = await r.read([run]);
    expect(r.parsed).toBe(1);
    expect(r.reads).toBe(reads);
    expect(second).toEqual(first);
  });

  it("reads a record again that was replaced by a rename, and one that changed in size", async () => {
    const run = mkRun("x", JSON.stringify(FILE));
    const r = new BaseStopReader();
    await r.read([run]);
    const file = join(run.runDir, "baseline-stop.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...FILE, commit: D }));
    renameSync(`${file}.tmp`, file);
    expect((await r.read([run]))[0]!.stop.commit).toBe(D);
    expect(r.parsed).toBe(2);
    writeFileSync(file, JSON.stringify({ ...FILE, commit: C, failing: ["a.B.c", "a.B.d"] }));
    const third = await r.read([run]);
    expect(third[0]!.stop.failing).toEqual(["a.B.c", "a.B.d"]);
    expect(r.parsed).toBe(3);
  });

  it("caches an invalid record while it is unchanged", async () => {
    const run = mkRun("x", "{ nope");
    const r = new BaseStopReader();
    expect(await r.read([run])).toEqual([]);
    expect(await r.read([run])).toEqual([]);
    expect(r.parsed).toBe(1);
    expect(r.cached).toBe(1);
  });

  it("gives no stop for a record over the limit, and does not read it", async () => {
    const run = mkRun("x", JSON.stringify(FILE));
    const r = new BaseStopReader({ maxBytes: 50 });
    expect(await r.read([run])).toEqual([]);
    expect(r.reads).toBe(0);
    expect(r.cached).toBe(1);
  });

  it("never reads more than the limit plus one byte, even when the file grows after the size check", async () => {
    const bytes = Buffer.from(JSON.stringify(FILE) + " ".repeat(100));
    const { handle, h } = handleOf(bytes, { size: 40 });
    const run = mkRun("x", undefined);
    const r = new BaseStopReader({ maxBytes: 40, openFile: async () => handle });
    expect(await r.read([run])).toEqual([]);
    expect(h.served).toBe(41);
    expect(Math.max(...h.requests)).toBeLessThanOrEqual(41);
    expect(r.parsed).toBe(0);
    expect(h.closed).toBe(true);
  });

  it("accepts a record of exactly the limit", async () => {
    const bytes = Buffer.from(JSON.stringify(FILE));
    const { handle, h } = handleOf(bytes, { size: bytes.length });
    const run = mkRun("x", undefined);
    const r = new BaseStopReader({ maxBytes: bytes.length, openFile: async () => handle });
    expect(await r.read([run])).toHaveLength(1);
    expect(h.served).toBe(bytes.length);
  });

  it("closes the handle and tries again on the next check after an I/O failure", async () => {
    const bytes = Buffer.from(JSON.stringify(FILE));
    const first = handleOf(bytes, { failStat: true });
    const second = handleOf(bytes);
    const handles = [first.handle, second.handle];
    const run = mkRun("x", undefined);
    const r = new BaseStopReader({ openFile: async () => {
      const next = handles.shift();
      if (!next) throw new Error("no more handles in this test");
      return next;
    } });
    expect(await r.read([run])).toEqual([]);
    expect(first.h.closed).toBe(true);
    expect(r.cached).toBe(0);
    expect(await r.read([run])).toHaveLength(1);
    expect(second.h.closed).toBe(true);
  });

  it("leaves a run out of the check while its read is stuck, and starts no second read of it", async () => {
    const run = mkRun("x", JSON.stringify(FILE));
    let opens = 0;
    const r = new BaseStopReader({ opTimeoutMs: 10, openFile: () => {
      opens++;
      return new Promise<StopFileHandle>(() => undefined);
    } });
    expect(await r.read([run])).toEqual([]);
    expect(r.skipped).toBe(1);
    expect(await r.read([run])).toEqual([]);
    expect(r.skipped).toBe(1);
    expect(opens).toBe(1);
  });

  it("caps the unsettled reads across runs and checks, and frees a slot only when its read settles", async () => {
    const runs = Array.from({ length: 5 }, (_, i) => mkRun(`s${i}`, JSON.stringify(FILE)));
    const bytes = Buffer.from(JSON.stringify(FILE));
    const settle: ((h: StopFileHandle) => void)[] = [];
    let stalled = true;
    let opens = 0;
    const r = new BaseStopReader({ opTimeoutMs: 10, maxPending: 2, openFile: () => {
      opens++;
      if (!stalled) return Promise.resolve(handleOf(bytes).handle);
      return new Promise<StopFileHandle>((resolve) => settle.push(resolve));
    } });
    // first check: two reads start and time out, the other three runs get no read
    expect(await r.read(runs)).toEqual([]);
    expect(opens).toBe(2);
    expect(r.skipped).toBe(5);
    // a later check starts no read while both slots are unsettled
    expect(await r.read(runs)).toEqual([]);
    expect(opens).toBe(2);
    expect(r.skipped).toBe(5);
    // the stuck reads finally settle (here with an I/O error); the slots are then free on the same reader
    stalled = false;
    for (const resolve of settle.splice(0)) resolve(handleOf(bytes, { failStat: true }).handle);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await r.read(runs)).toHaveLength(5);
    expect(r.skipped).toBe(0);
    expect(opens).toBe(7);
  });

  it("leaves the runs out once the check's time is up, and opens none of them", async () => {
    const runs = [mkRun("a", JSON.stringify(FILE)), mkRun("b", JSON.stringify(FILE))];
    let opens = 0;
    const r = new BaseStopReader({ totalTimeoutMs: 0, openFile: async () => {
      opens++;
      throw new Error("not expected");
    } });
    expect(await r.read(runs)).toEqual([]);
    expect(r.skipped).toBe(2);
    expect(opens).toBe(0);
  });

  it("gives no stop for a folder in its place and does not cache it", async () => {
    const run = mkRun("x", undefined);
    mkdirSync(join(run.runDir, "baseline-stop.json"));
    const r = new BaseStopReader();
    expect(await r.read([run])).toEqual([]);
    expect(r.cached).toBe(0);
  });

  it("does not open a pipe without a writer for ever", async () => {
    const run = mkRun("x", undefined);
    const fifo = join(run.runDir, "baseline-stop.json");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      return; // no mkfifo on this system
    }
    const r = new BaseStopReader();
    expect(await r.read([run])).toEqual([]);
    expect(r.cached).toBe(0);
  });

  it("tries again after an error and gives the stop once the file is readable", async () => {
    const run = mkRun("x", undefined);
    const r = new BaseStopReader();
    expect(await r.read([run])).toEqual([]);
    writeFileSync(join(run.runDir, "baseline-stop.json"), JSON.stringify(FILE));
    expect(await r.read([run])).toHaveLength(1);
  });

  it("drops the runs that are no longer passed in", async () => {
    const a = mkRun("a", JSON.stringify(FILE));
    const b = mkRun("b", JSON.stringify(FILE));
    const c = mkRun("c", JSON.stringify(FILE));
    const r = new BaseStopReader();
    await r.read([a, b]);
    expect(r.cached).toBe(2);
    await r.read([a]);
    expect(r.cached).toBe(1);
    await r.read([c]);
    expect(r.cached).toBe(1);
  });

  it("yields to the event loop between records, and after every 25 candidate runs", async () => {
    const bytes = Buffer.from(JSON.stringify(FILE));
    const runs = Array.from({ length: 30 }, (_, i) => mkRun(`n${i}`, undefined));
    const MAX_TICKS = 100_000;
    let ticks = 0;
    let running = true;
    // a callback that reschedules itself: each yield of the reader lets it run once more.
    // It also stops by itself after MAX_TICKS, so it never outlives a timed-out test.
    const spin = (): void => {
      ticks++;
      if (running && ticks < MAX_TICKS) setImmediate(spin);
    };
    const ticksAtOpen: number[] = [];
    const r = new BaseStopReader({ openFile: async () => {
      ticksAtOpen.push(ticks);
      return handleOf(bytes).handle;
    } });
    setImmediate(spin);
    try {
      expect(await r.read(runs)).toHaveLength(30);
      // the first read parses each record, so the reader yields after each of them
      expect(ticksAtOpen).toHaveLength(30);
      for (let i = 1; i < ticksAtOpen.length; i++) {
        expect(ticksAtOpen[i] ?? -1).toBeGreaterThan(ticksAtOpen[i - 1] ?? Number.POSITIVE_INFINITY);
      }
      // the second read parses nothing: only the yield after every 25 candidates remains
      ticksAtOpen.length = 0;
      expect(await r.read(runs)).toHaveLength(30);
      expect(r.parsed).toBe(30);
      expect(ticksAtOpen).toHaveLength(30);
      // control: no yield between the first 25 candidates, so the probe does not rise by itself
      expect(ticksAtOpen[24]).toBe(ticksAtOpen[0]);
      expect(ticksAtOpen[25] ?? -1).toBeGreaterThan(ticksAtOpen[24] ?? Number.POSITIVE_INFINITY);
      // the probe was never capped, so the comparisons above are meaningful
      expect(ticks).toBeLessThan(MAX_TICKS);
    } finally {
      running = false;
    }
  });
});

describe("baseStopIssue and parseBaseStop", () => {
  const hist = [{ id: "baseline_failed", type: "shell", visit: 1, ok: false, error: "x", output: "BASELINE: stopped — the issue names no failing tests to fix\n" } as unknown as StepRecord];
  const run = (over: Partial<RunSummary>): RunSummary => ({ runId: "r", flow: "issue-gitflow", status: "failed", vars: { issue: "7" }, history: hist, runDir: "/x", ...over }) as unknown as RunSummary;

  it("gives the issue of a story, 0 for a base-check run, and nothing otherwise", () => {
    expect(baseStopIssue(run({}))).toBe(7);
    expect(baseStopIssue(run({ flow: BASE_CHECK_FLOW, vars: {} }))).toBe(0);
    expect(baseStopIssue(run({ status: "succeeded" }))).toBeUndefined();
    expect(baseStopIssue(run({ vars: { issue: "x" } }))).toBeUndefined();
    expect(baseStopIssue(run({ vars: { issue: "0" } }))).toBeUndefined();
  });

  it("gives nothing for broken text and the stop for a valid one", () => {
    expect(parseBaseStop("r", 7, "{ nope")).toBeUndefined();
    const text = JSON.stringify({ version: 1, branch: "develop", commit: C, clean: true, at: "2026-10-01T10:00:00Z", failing: ["a"] });
    expect(parseBaseStop("r", 7, text)).toMatchObject({ runId: "r", issue: 7, branch: "develop", failing: ["a"], assertions: [] });
  });
});
