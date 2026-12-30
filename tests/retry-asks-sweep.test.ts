import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RETRY_SWEEP_PER_CHECK, RETRY_SWEEP_RECHECK_MS, RetryAsks, retryAsksFile, sweepRetryAsks, type RetrySweep } from "../src/queue/retry-asks.js";

const AT = "2026-12-29T10:00:00.000Z";
const TRIGGER = "claude-factory";

describe("RetryAsks flush and issues", () => {
  let tmp: string;
  let file: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "retry-flush-"));
    file = retryAsksFile(join(tmp, "runs"), "w/1");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("a forgetting whose write failed is written by flush once the disk works", () => {
    const a = new RetryAsks(file, "acme/app");
    expect(a.remember(4, "r1", AT)).toBe(true);
    const blocker = `${file}.${process.pid}.tmp`;
    mkdirSync(blocker);
    a.forget(4);
    expect(a.get(4)).toBeUndefined();
    expect(a.problem).toBeDefined();
    expect(readFileSync(file, "utf8")).toContain('"issue":4');
    expect(a.flush()).toBe(false);
    rmSync(blocker, { recursive: true });
    expect(a.flush()).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain('"issue":4');
    expect(a.problem).toBeUndefined();
    expect(new RetryAsks(file, "acme/app").get(4)).toBeUndefined();
  });

  it("a later remember writes the pending forgetting too", () => {
    const a = new RetryAsks(file, "acme/app");
    a.remember(4, "r1", AT);
    const blocker = `${file}.${process.pid}.tmp`;
    mkdirSync(blocker);
    a.forget(4);
    rmSync(blocker, { recursive: true });
    expect(a.remember(5, "r2", AT)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain('"issue":5');
    expect(text).not.toContain('"issue":4');
    expect(a.flush()).toBe(true);
  });

  it("flush with nothing pending writes nothing", () => {
    const a = new RetryAsks(file, "acme/app");
    expect(a.flush()).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("issues lists the saved issues lowest first, and none for a damaged file", () => {
    const a = new RetryAsks(file, "acme/app");
    a.remember(9, "r1", AT);
    a.remember(3, "r2", AT);
    expect(a.issues()).toEqual([3, 9]);
    writeFileSync(file, "{ not json");
    const b = new RetryAsks(file, "acme/app");
    expect(b.issues()).toEqual([]);
    expect(b.flush()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});

describe("sweepRetryAsks", () => {
  let tmp: string;
  let asks: RetryAsks;
  let file: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "retry-sweep-"));
    file = retryAsksFile(join(tmp, "runs"), "w/1");
    asks = new RetryAsks(file, "acme/app");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const open = (...labels: string[]) => ({ state: "OPEN", labels: labels.map((name) => ({ name })) });
  const setup = (read: (n: number) => Promise<unknown>, extra: Partial<RetrySweep> = {}): RetrySweep => ({
    asks, listed: new Set(), trigger: TRIGGER, read, alive: () => undefined, stillThere: new Map(), tried: new Map(), now: 1000, ...extra,
  });

  it("forgets a closed issue", async () => {
    asks.remember(5, "r1", AT);
    const got = await sweepRetryAsks(setup(async () => ({ state: "CLOSED", labels: [{ name: TRIGGER }] })));
    expect(got).toEqual([{ issue: 5, why: "closed" }]);
    expect(asks.get(5)).toBeUndefined();
  });

  it("forgets an issue that lost the trigger label", async () => {
    asks.remember(5, "r1", AT);
    const got = await sweepRetryAsks(setup(async () => open("factory:waiting")));
    expect(got).toEqual([{ issue: 5, why: "untriggered" }]);
  });

  it("keeps an open triggered issue and does not read it again for 10 minutes", async () => {
    asks.remember(5, "r1", AT);
    let reads = 0;
    const o = setup(async () => { reads++; return open(TRIGGER); });
    expect(await sweepRetryAsks(o)).toEqual([]);
    expect(asks.get(5)).toBe("r1");
    await sweepRetryAsks(o);
    expect(reads).toBe(1);
    await sweepRetryAsks({ ...o, now: o.now + RETRY_SWEEP_RECHECK_MS + 1 });
    expect(reads).toBe(2);
  });

  it("keeps the retry when the read fails or the answer is malformed or unknown", async () => {
    asks.remember(5, "r1", AT);
    const answers: unknown[] = [new Error("boom"), null, { state: "MERGED", labels: [] }, { state: "OPEN", labels: [{ name: 3 }] }, { state: "OPEN" }, { state: 7, labels: [] }];
    for (const a of answers) {
      const o = setup(async () => { if (a instanceof Error) throw a; return a; });
      expect(await sweepRetryAsks(o)).toEqual([]);
      expect(o.stillThere.size).toBe(0);
    }
    expect(asks.get(5)).toBe("r1");
  });

  it("never reads listed issues", async () => {
    asks.remember(5, "r1", AT);
    let reads = 0;
    await sweepRetryAsks(setup(async () => { reads++; return open(); }, { listed: new Set([5]) }));
    expect(reads).toBe(0);
  });

  it("reads at most the cap per check", async () => {
    for (let n = 1; n <= 8; n++) asks.remember(n, "r1", AT);
    let reads = 0;
    await sweepRetryAsks(setup(async () => { reads++; return open(TRIGGER); }));
    expect(reads).toBe(RETRY_SWEEP_PER_CHECK);
    reads = 0;
    await sweepRetryAsks(setup(async () => { reads++; return open(TRIGGER); }, { max: 2 }));
    expect(reads).toBe(2);
  });

  it("failing reads do not starve later entries", async () => {
    for (let n = 1; n <= 7; n++) asks.remember(n, "r1", AT);
    const tried = new Map<number, number>();
    const o = setup(async (n) => { if (n === 7) return { state: "CLOSED", labels: [] }; throw new Error("down"); }, { tried, max: 3 });
    await sweepRetryAsks(o);
    expect(asks.get(7)).toBe("r1");
    await sweepRetryAsks(o);
    expect(asks.get(7)).toBe("r1");
    await sweepRetryAsks(o); // 1-3, then 4-6, then the one left: 7
    expect(asks.get(7)).toBeUndefined();
  });

  it("does nothing for an unavailable file", async () => {
    mkdirSync(join(tmp, "retry-asks"), { recursive: true });
    writeFileSync(file, "{ not json");
    const bad = new RetryAsks(file, "acme/app");
    let reads = 0;
    expect(await sweepRetryAsks(setup(async () => { reads++; return open(); }, { asks: bad }))).toEqual([]);
    expect(reads).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("an abandoned check keeps the ask, and earlier forgettings were reported as they happened", async () => {
    asks.remember(1, "r1", AT);
    asks.remember(2, "r2", AT);
    const seen: number[] = [];
    let calls = 0;
    const o = setup(async () => ({ state: "CLOSED", labels: [] }), {
      alive: () => { if (++calls > 3) throw new Error("given up"); },
      onForget: (n) => seen.push(n),
    });
    await expect(sweepRetryAsks(o)).rejects.toThrow("given up");
    expect(seen).toEqual([1]);
    expect(asks.get(1)).toBeUndefined();
    expect(asks.get(2)).toBe("r2");
  });
});
