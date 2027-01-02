import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Failed writes and reads of tools/area-lock (#2199): exit 2, the old record stays, nothing is decided on a partial picture.
// Whole-file writes and owner-record rules are unit-tested in tests/area-lock-mutex.test.ts; these are the CLI cases.
// The chmod cases assume a user that is not root (as tests/area-lock-queue.test.ts does).
const TOOL = resolve("tools/area-lock");
const PREVIOUS = resolve("tests/fixtures/area-lock-previous.mjs"); // the copy before #2199, for the rollout case

describe("area-lock: failed writes and reads", () => {
  let tmp: string, lockDir: string;
  const repoDir = () => join(lockDir, "acme_app");
  const env = () => ({ ...process.env, FACTORY_LOCK_DIR: lockDir, FACTORY_VAR_GITHUB_REPO: "acme/app", AREA_LOCK_POLL_MS: "50" });
  // Every call is bounded: a hung CLI is killed after 20 s and the test fails with that error.
  const spawnBounded = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: env() });
    if (r.error) throw r.error;
    return r;
  };
  const run = (...a: string[]) => spawnBounded(TOOL, a);
  const dirOf = (id: string) => join(tmp, id);
  const acquire = (id: string, ...areas: string[]) => run("acquire", id, dirOf(id), ...areas, "--wait-sec", "0");
  const recordOf = (id: string) => join(repoDir(), readdirSync(repoDir()).find((f) => f.startsWith(`${id}__`) && f.endsWith(".json"))!);

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-fail-"));
    lockDir = join(tmp, "locks");
    for (const id of ["r1", "r2", "r3"]) {
      mkdirSync(dirOf(id));
      writeFileSync(join(dirOf(id), "run.json"), JSON.stringify({ status: "running" }));
    }
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("a partial release that cannot be written exits 2, keeps every area, and still blocks others", () => {
    acquire("r1", "src/a", "src/b");
    const file = recordOf("r1");
    chmodSync(repoDir(), 0o555); // nothing in the lock folder can be written
    try {
      const r = run("release", "r1", "src/a");
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("released");
    } finally {
      chmodSync(repoDir(), 0o755);
    }
    expect(JSON.parse(readFileSync(file, "utf8")).areas).toEqual(["src/a", "src/b"]);
    expect(run("list").stdout).toContain("src/a, src/b");
    expect(acquire("r2", "src/b").stdout).toContain("TIMEOUT: waiting for run r1");
  });

  it("a partial release replaces the record whole and leaves no temporary file", () => {
    acquire("r1", "src/a", "src/b");
    expect(run("release", "r1", "src/a").stdout).toContain("released: src/a");
    expect(JSON.parse(readFileSync(recordOf("r1"), "utf8")).areas).toEqual(["src/b"]);
    expect(readdirSync(repoDir()).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("an unreadable record makes release exit 2 instead of reporting success, and the record stays", () => {
    acquire("r1", "src/a", "src/b");
    const file = recordOf("r1");
    chmodSync(file, 0o000);
    try {
      const r = run("release", "r1", "src/a");
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("released");
      expect(r.stderr).toContain("could not read");
    } finally {
      chmodSync(file, 0o644);
    }
    expect(JSON.parse(readFileSync(file, "utf8")).areas).toEqual(["src/a", "src/b"]);
  });

  it("an unreadable lock file makes another run's acquire and list exit 2, not LOCKED", () => {
    acquire("r1", "src/a");
    const file = recordOf("r1");
    chmodSync(file, 0o000);
    try {
      const r = acquire("r2", "src/a");
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("LOCKED");
      expect(run("list").status).toBe(2);
    } finally {
      chmodSync(file, 0o644);
    }
    expect(acquire("r2", "src/a").stdout).toContain("TIMEOUT: waiting for run r1");
  });

  it("an unreadable .waiting folder makes busy exit 2, not QUIET", () => {
    mkdirSync(join(repoDir(), ".waiting"), { recursive: true });
    const folder = join(repoDir(), ".waiting");
    chmodSync(folder, 0o000);
    try {
      const r = run("busy", "r2", "src/a");
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("QUIET");
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(run("busy", "r2", "src/a").stdout.trim()).toBe("QUIET");
  });

  it("an unreadable own place makes acquire exit 2 and keeps that place's since", () => {
    acquire("r1", "@develop");
    acquire("r2", "@develop");
    const place = join(repoDir(), ".queue", Buffer.from("@develop").toString("hex"), "r2.json");
    const before = readFileSync(place, "utf8");
    chmodSync(place, 0o000);
    try {
      const r = acquire("r2", "@develop");
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("TIMEOUT");
    } finally {
      chmodSync(place, 0o644);
    }
    expect(JSON.parse(readFileSync(place, "utf8")).since).toBe(JSON.parse(before).since);
  });

  it("a mutex that cannot be made fails fast with exit 2", () => {
    acquire("r1", "src/a");
    chmodSync(repoDir(), 0o555);
    try {
      const started = Date.now();
      const r = run("queue", "@develop");
      expect(r.status).toBe(2);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      chmodSync(repoDir(), 0o755);
    }
  });

  describe("an older copy on the same lock folder (the rollout in the user guide)", () => {
    // Both copies run against one lock folder. Before the drain, the older copy ignores the line, so order of arrival is not
    // checked there; the checks are that each copy sees the other's lock, and that after the drain the line holds.
    const previous = (...a: string[]) => spawnBounded(process.execPath, [PREVIOUS, ...a]);

    it("the older copy's lock blocks this copy, its cleanup leaves no mutex, and after the drain order of arrival holds", () => {
      expect(previous("acquire", "r1", dirOf("r1"), "@develop", "--wait-sec", "0").stdout).toContain("LOCKED: @develop");
      expect(acquire("r2", "@develop").stdout).toContain("TIMEOUT: waiting for run r1");
      expect(previous("release", "r1").stdout).toContain("released");
      expect(existsSync(join(repoDir(), ".mutex"))).toBe(false);
      // the drain is done: only this copy runs from here on
      expect(acquire("r2", "@develop").stdout).toContain("LOCKED: @develop");
      expect(acquire("r1", "@develop").stdout).toContain("TIMEOUT: waiting for run r2");
      expect(acquire("r3", "@develop").stdout).toContain("TIMEOUT: waiting for run r2");
      run("release", "r2");
      expect(acquire("r3", "@develop").stdout).toContain("TIMEOUT: waiting for run r1, which is ahead in line");
      expect(acquire("r1", "@develop").stdout).toContain("LOCKED: @develop");
    });

    it("a folder mutex left by an older copy that died is broken by this copy once it is a minute old", () => {
      mkdirSync(join(repoDir(), ".mutex"), { recursive: true });
      const old = new Date(Date.now() - 120_000);
      utimesSync(join(repoDir(), ".mutex"), old, old);
      expect(acquire("r2", "src/b").stdout).toContain("LOCKED: src/b");
      expect(existsSync(join(repoDir(), ".mutex"))).toBe(false);
    });
  });
});
