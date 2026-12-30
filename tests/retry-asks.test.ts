import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RETRY_ASKS_MAX, RetryAsks, retryAsksFile, retryLabelsSay } from "../src/queue/retry-asks.js";

const AT = "2026-12-29T10:00:00.000Z";

describe("retryLabelsSay (#2071)", () => {
  const T = "claude-factory";
  const status = ["factory:waiting", "factory:failed", "factory:done", "factory:working"];
  const say = (labels: string[], open = true) => retryLabelsSay({ open, labels, trigger: T, status, waiting: "factory:waiting", failed: "factory:failed" });
  it.each([
    [[T], "kept"],
    [[T, "factory:waiting"], "kept"],
    [[T, "factory:failed"], "failed-back"],
    [[T, "factory:failed", "factory:waiting"], "failed-back"],
    [[T, "factory:failed", "bug"], "failed-back"],
    [[T, "factory:done"], "withdrawn"],
    [[T, "factory:failed", "factory:done"], "withdrawn"],
    [["factory:failed"], "withdrawn"],
  ] as const)("%j → %s", (labels, want) => {
    expect(say([...labels])).toBe(want);
  });
  it("a closed issue is withdrawn", () => {
    expect(say([T, "factory:failed"], false)).toBe("withdrawn");
  });
});

describe("RetryAsks", () => {
  let tmp: string;
  let file: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "retry-asks-"));
    file = retryAsksFile(join(tmp, "runs"), "w/1");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("keeps a retry over a restart (a second instance on the same file)", () => {
    const a = new RetryAsks(file, "acme/app");
    expect(a.remember(4, "r1", AT)).toBe(true);
    const b = new RetryAsks(file, "acme/app");
    expect(b.get(4)).toBe("r1");
    expect(b.has(4, "r1")).toBe(true);
    expect(b.has(4, "r2")).toBe(false);
    b.forget(4);
    expect(new RetryAsks(file, "acme/app").get(4)).toBeUndefined();
  });

  it("askedAt gives the saved time over a restart, and undefined for an unknown issue", () => {
    expect(new RetryAsks(file, "acme/app").remember(4, "r1", AT)).toBe(true);
    const b = new RetryAsks(file, "acme/app");
    expect(b.askedAt(4)).toBe(AT);
    expect(b.askedAt(9)).toBeUndefined();
  });

  it("a missing file means nothing remembered, without a problem", () => {
    const a = new RetryAsks(file, "acme/app");
    expect(a.get(4)).toBeUndefined();
    expect(a.unavailable).toBe(false);
    expect(a.problem).toBeUndefined();
  });

  it("keeps a damaged file as it is: unavailable, nothing written over it, and taken up again once repaired", () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{not json");
    const a = new RetryAsks(file, "acme/app");
    expect(a.unavailable).toBe(true);
    expect(a.get(4)).toBeUndefined();
    expect(a.problem).toBeTruthy();
    expect(a.remember(4, "r1", AT)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{not json");
    expect(existsSync(`${file}.broken`)).toBe(false);
    writeFileSync(file, JSON.stringify({ version: 1, repo: "acme/app", asks: [{ issue: 4, runId: "r1", at: AT }] }));
    expect(a.unavailable).toBe(false);
    expect(a.get(4)).toBe("r1");
  });

  it("a damaged file with a wrong shape is also kept as it is", () => {
    mkdirSync(dirname(file), { recursive: true });
    const text = JSON.stringify({ version: 1, repo: "acme/app", asks: [{ issue: -1, runId: "../x", at: "nope" }] });
    writeFileSync(file, text);
    const a = new RetryAsks(file, "acme/app");
    expect(a.unavailable).toBe(true);
    expect(a.remember(4, "r1", AT)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("a file of a newer version is unavailable and its bytes stay", () => {
    mkdirSync(dirname(file), { recursive: true });
    const text = JSON.stringify({ version: 2, repo: "acme/app", asks: [] });
    writeFileSync(file, text);
    const a = new RetryAsks(file, "acme/app");
    expect(a.unavailable).toBe(true);
    expect(a.remember(4, "r1", AT)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("reads the file again after a read failure and then recovers", () => {
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(file); // a folder where the file should be: reading fails with EISDIR
    const a = new RetryAsks(file, "acme/app");
    expect(a.unavailable).toBe(true);
    expect(a.remember(4, "r1", AT)).toBe(false);
    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, repo: "acme/app", asks: [{ issue: 4, runId: "r1", at: AT }] }));
    expect(a.unavailable).toBe(false);
    expect(a.get(4)).toBe("r1");
  });

  it("starts empty for the file of another repository", () => {
    new RetryAsks(file, "acme/other").remember(4, "r1", AT);
    expect(new RetryAsks(file, "acme/app").get(4)).toBeUndefined();
  });

  it("a write that fails keeps nothing and says why", () => {
    mkdirSync(tmp, { recursive: true });
    writeFileSync(dirname(file), "a file where the folder should be");
    const a = new RetryAsks(file, "acme/app");
    expect(a.remember(4, "r1", AT)).toBe(false);
    expect(a.get(4)).toBeUndefined();
    expect(a.problem).toBeTruthy();
  });

  it("refuses an invalid run id without writing", () => {
    const a = new RetryAsks(file, "acme/app");
    expect(a.remember(4, "../x y", AT)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("is full at the cap: a new retry is refused and no outstanding one is evicted", () => {
    mkdirSync(dirname(file), { recursive: true });
    const asks = Array.from({ length: RETRY_ASKS_MAX }, (_, i) => ({ issue: i + 1, runId: `r${i + 1}`, at: AT }));
    writeFileSync(file, JSON.stringify({ version: 1, repo: "acme/app", asks }));
    const a = new RetryAsks(file, "acme/app");
    expect(a.remember(RETRY_ASKS_MAX + 1, "rx", AT)).toBe(false);
    expect(a.problem).toContain("full");
    expect(a.get(1)).toBe("r1");
    expect(a.remember(1, "r1b", AT)).toBe(true); // an issue that has an entry may change it
    expect(a.get(1)).toBe("r1b");
  });

  it("forget without an entry writes nothing", () => {
    const a = new RetryAsks(file, "acme/app");
    a.forget(4);
    expect(existsSync(file)).toBe(false);
  });
});
