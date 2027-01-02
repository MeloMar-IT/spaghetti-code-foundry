import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The line for "@" areas in tools/area-lock (#2171): the run that has waited longest gets the area first.
const TOOL = resolve("tools/area-lock");

describe("area-lock: the line for @ areas", () => {
  let tmp: string, lockDir: string;
  const queueRoot = () => join(lockDir, "acme_app", ".queue");
  // Every call is bounded: a hung CLI is killed after 20 s and the test fails with that error, instead of blocking the runner.
  const run = (...a: string[]) => {
    const r = spawnSync(TOOL, a, {
      encoding: "utf8",
      timeout: 20_000,
      killSignal: "SIGKILL",
      env: { ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app", AREA_LOCK_POLL_MS: "50" },
    });
    if (r.error) throw r.error;
    return r;
  };
  const dirOf = (id: string) => join(tmp, id);
  const acquire = (id: string, ...areas: string[]) => run("acquire", id, dirOf(id), ...areas, "--wait-sec", "0");
  const queue = (area = "@develop") => run("queue", area).stdout.trim().split("\n").filter(Boolean);
  const placeFiles = () => readdirSync(queueRoot(), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".json"));
  const placeOf = (id: string) => join(queueRoot(), Buffer.from("@develop").toString("hex"), `${id}.json`);

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-queue-"));
    lockDir = join(tmp, "locks");
    for (const id of ["r1", "r2", "r3"]) {
      mkdirSync(dirOf(id));
      writeFileSync(join(dirOf(id), "run.json"), JSON.stringify({ status: "running" }));
    }
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("the run that waited longest gets the turn, and its place is kept across calls", () => {
    expect(acquire("r1", "@develop").stdout).toContain("LOCKED");
    expect(acquire("r3", "@develop").stdout).toContain("TIMEOUT: waiting for run r1");
    expect(acquire("r2", "@develop").stdout).toContain("TIMEOUT: waiting for run r1");
    expect(queue()).toEqual(["r3", "r2"]);
    const since = JSON.parse(readFileSync(placeOf("r2"), "utf8")).since;
    run("release", "r1");
    expect(acquire("r2", "@develop").stdout).toContain("TIMEOUT: waiting for run r3, which is ahead in line (@develop)");
    expect(queue()).toEqual(["r3", "r2"]);
    expect(JSON.parse(readFileSync(placeOf("r2"), "utf8")).since).toBe(since);
    expect(acquire("r3", "@develop").stdout).toContain("LOCKED: @develop");
    expect(queue()).toEqual(["r2"]); // r3's place is gone
    run("release", "r3");
    expect(acquire("r2", "@develop").stdout).toContain("LOCKED: @develop");
    expect(queue()).toEqual([]);
  });

  it("a run that holds the area is never held back by the line", () => {
    acquire("r1", "@develop");
    acquire("r2", "@develop");
    expect(acquire("r1", "@develop").stdout).toContain("LOCKED: @develop");
  });

  it("a place of a run that ended does not block, and its file is removed", () => {
    acquire("r1", "@develop");
    acquire("r2", "@develop");
    run("release", "r1");
    writeFileSync(join(dirOf("r2"), "run.json"), JSON.stringify({ status: "failed" }));
    expect(acquire("r3", "@develop").stdout).toContain("LOCKED: @develop");
    expect(existsSync(placeOf("r2"))).toBe(false);
  });

  it("a stale place does not block, and its file is removed", () => {
    mkdirSync(join(queueRoot(), Buffer.from("@develop").toString("hex")), { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    writeFileSync(placeOf("r2"), JSON.stringify({ runId: "r2", runDir: dirOf("r2"), area: "@develop", since: old, at: old }));
    expect(queue()).toEqual([]);
    expect(existsSync(placeOf("r2"))).toBe(false);
    writeFileSync(placeOf("r2"), JSON.stringify({ runId: "r2", runDir: dirOf("r2"), area: "@develop", since: old, at: old }));
    expect(acquire("r3", "@develop").stdout).toContain("LOCKED: @develop");
  });

  it("keep-place blocks others, counts in waiting and busy, and an expired one blocks nothing", () => {
    const kept = run("keep-place", "r2", dirOf("r2"), "@develop", "600");
    expect(kept.stdout).toMatch(/^KEPT: @develop until /);
    expect(acquire("r3", "@develop").stdout).toContain("TIMEOUT: waiting for run r2, which is ahead in line");
    expect(run("waiting", "r3", "@develop").stdout.trim().split("\n")).toContain("r2");
    expect(run("busy", "r3", "@develop").stdout.trim()).toBe("BUSY: run r2 waits for @develop");
    const rec = JSON.parse(readFileSync(placeOf("r2"), "utf8"));
    writeFileSync(placeOf("r2"), JSON.stringify({ ...rec, until: new Date(Date.now() - 1000).toISOString() }));
    expect(run("busy", "r3", "@develop").stdout.trim()).toBe("QUIET");
    expect(acquire("r3", "@develop").stdout).toContain("LOCKED: @develop");
  });

  it("keep-place keeps a place for at most one hour, and a hand-written longer one blocks nothing", () => {
    const kept = run("keep-place", "r2", dirOf("r2"), "@develop", "999999");
    expect(kept.stdout).toContain("(at most 3600 s)");
    const rec = JSON.parse(readFileSync(placeOf("r2"), "utf8"));
    expect(Date.parse(rec.until) - Date.now()).toBeLessThanOrEqual(3_600_000);
    writeFileSync(placeOf("r2"), JSON.stringify({ ...rec, until: new Date(Date.now() + 10 * 3_600_000).toISOString() }));
    expect(queue()).toEqual([]);
    expect(acquire("r3", "@develop").stdout).toContain("LOCKED");
  });

  it.each([["src/a", "60"], ["@run:x", "60"], ["@develop", "0"], ["@develop", "-5"], ["@develop", "abc"]])("keep-place %s %s is refused", (area, secs) => {
    const r = run("keep-place", "r2", dirOf("r2"), area, secs);
    expect(r.status).toBe(2);
    expect(existsSync(queueRoot())).toBe(false);
  });

  it("keep-place by the holder keeps no place", () => {
    acquire("r1", "@develop");
    expect(run("keep-place", "r1", dirOf("r1"), "@develop", "60").stdout).toContain("HELD: @develop");
    expect(existsSync(queueRoot())).toBe(false);
  });

  it("path areas have no line: a newer run may take one before an older one that bounced", () => {
    acquire("r1", "src/a");
    expect(acquire("r2", "src/a").stdout).toContain("TIMEOUT: waiting for run r1 (src/a)");
    run("release", "r1");
    expect(acquire("r3", "src/a").stdout).toContain("LOCKED: src/a");
    expect(existsSync(queueRoot())).toBe(false);
  });

  it("two areas whose names look alike have separate lines", () => {
    run("keep-place", "r2", dirOf("r2"), "@a/b", "600");
    run("keep-place", "r3", dirOf("r3"), "@a:b", "600");
    expect(queue("@a/b")).toEqual(["r2"]);
    expect(queue("@a:b")).toEqual(["r3"]);
    expect(queue("@a/b")).toEqual(["r2"]); // reading one line did not delete the other
    expect(placeFiles()).toHaveLength(2);
  });

  it("a request for two @ areas is refused before anything is locked", () => {
    const r = acquire("r1", "@a", "@b");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("one \"@\" area per request");
    expect(run("list").stdout).toBe("");
  });

  it("a run that holds a path area is not held back by the line, so no cycle of waits forms", () => {
    expect(acquire("r1", "src/a").stdout).toContain("LOCKED: src/a");
    // r2 asks for the path (held by r1) and for develop: it takes its place in the develop line, but is blocked by r1
    expect(acquire("r2", "src/a", "@develop").stdout).toContain("TIMEOUT: waiting for run r1 (src/a)");
    expect(queue()).toEqual(["r2"]);
    // r1 now asks for develop: r2 is ahead in line, but r1 holds a lock, so it is not in the line and gets develop
    expect(acquire("r1", "@develop").stdout).toContain("LOCKED: @develop");
  });

  it("a place that cannot be written stops acquire with exit 2, keeps the record, and is no timeout", () => {
    acquire("r1", "@develop");
    expect(acquire("r2", "@develop").stdout).toContain("TIMEOUT: waiting for run r1");
    const before = JSON.parse(readFileSync(placeOf("r2"), "utf8")).since;
    const folder = join(queueRoot(), Buffer.from("@develop").toString("hex"));
    chmodSync(folder, 0o555);
    try {
      const r = acquire("r2", "@develop");
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("TIMEOUT");
      expect(r.stderr).toContain("could not read or keep the line");
      expect(JSON.parse(readFileSync(placeOf("r2"), "utf8")).since).toBe(before);
      expect(queue()).toEqual(["r2"]);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it("a place left behind by a run that got the lock does not line anyone up", () => {
    acquire("r1", "@develop");
    acquire("r2", "@develop");
    run("release", "r1");
    const folder = join(queueRoot(), Buffer.from("@develop").toString("hex"));
    chmodSync(folder, 0o555); // the place of r2 cannot be removed after r2 takes the lock
    try {
      expect(acquire("r2", "@develop").stdout).toContain("LOCKED: @develop");
      expect(existsSync(placeOf("r2"))).toBe(true);
      expect(queue()).toEqual([]); // r2 holds the lock, so its leftover place is not in line
    } finally {
      chmodSync(folder, 0o755);
    }
  });
});
