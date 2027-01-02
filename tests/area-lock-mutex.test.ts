import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pidAlive, withMutex, writeWhole } from "../tools/area-lock-mutex.mjs";

// The mutex of tools/area-lock (#2199), in-process: owner record, breaking, who may remove it, and whole-file writes.
// No real process is started and no real time passes: a fake clock stands in for waiting, and isAlive for the process table.
const DEAD = 2147483000; // a pid that does not exist

describe("area-lock mutex", () => {
  let tmp: string, m: string;
  const isAlive = (pid: number) => pid !== DEAD;
  // A fake clock: sleeping moves the time on at once.
  const fakeClock = () => {
    let t = Date.now();
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };
  const base = () => ({ staleMs: 60_000, waitMs: 1_000, stepMs: 100, clock: fakeClock(), isAlive });
  const owner = (o: object, file = m) => writeFileSync(file, JSON.stringify({ pid: process.pid, host: hostname(), token: "other", at: "x", ...o }));
  const age = (sec: number, file = m) => utimesSync(file, new Date(Date.now() - sec * 1000), new Date(Date.now() - sec * 1000));
  const tokenOf = () => JSON.parse(readFileSync(m, "utf8")).token;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-mutex-"));
    m = join(tmp, ".mutex");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("two calls in a row both run, and nothing is left behind", async () => {
    expect(await withMutex(m, () => 1, base())).toBe(1);
    expect(await withMutex(m, async () => 2, base())).toBe(2);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("the mutex has its owner record while it is held", async () => {
    await withMutex(m, () => {
      const o = JSON.parse(readFileSync(m, "utf8"));
      expect(o).toMatchObject({ pid: process.pid, host: hostname() });
      expect(typeof o.token).toBe("string");
    }, base());
  });

  it("a live owner on this host is not broken, however old the mutex is", async () => {
    owner({});
    age(3600);
    const before = readFileSync(m, "utf8");
    const fn = vi.fn();
    await expect(withMutex(m, fn, base())).rejects.toThrow(/could not get the lock mutex/);
    expect(fn).not.toHaveBeenCalled();
    expect(readFileSync(m, "utf8")).toBe(before);
  });

  it("an owner on another host is never broken", async () => {
    owner({ host: "another-host.invalid", pid: DEAD });
    age(3600);
    const fn = vi.fn();
    await expect(withMutex(m, fn, base())).rejects.toThrow(/another-host\.invalid/);
    expect(fn).not.toHaveBeenCalled();
    expect(existsSync(m)).toBe(true);
  });

  it("an old mutex whose owner is dead is broken, and fn runs", async () => {
    owner({ pid: DEAD });
    age(120);
    expect(await withMutex(m, () => "ran", base())).toBe("ran");
    expect(existsSync(m)).toBe(false);
  });

  it("an old legacy folder (an older copy's mkdir) is broken; a young one is not", async () => {
    mkdirSync(m);
    age(120);
    expect(await withMutex(m, () => "ran", base())).toBe("ran");
    mkdirSync(m);
    await expect(withMutex(m, () => "ran", base())).rejects.toThrow(/older copy/);
    expect(existsSync(m)).toBe(true);
  });

  it("an old mutex whose owner record does not parse is never broken (fail closed)", async () => {
    writeFileSync(m, "{not json");
    age(3600);
    await expect(withMutex(m, () => "ran", base())).rejects.toThrow(/does not parse/);
    expect(readFileSync(m, "utf8")).toBe("{not json");
  });

  it("an old mutex whose owner record cannot be read is never broken (fail closed)", async () => {
    owner({ pid: DEAD });
    age(3600);
    const before = readFileSync(m, "utf8");
    chmodSync(m, 0o000);
    try {
      await expect(withMutex(m, () => "ran", base())).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(m, 0o644);
    }
    expect(readFileSync(m, "utf8")).toBe(before);
  });

  it("a mutex whose token changed while fn ran is left alone, with one line on stderr", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await withMutex(m, () => owner({ token: "someone-else" }), base());
    expect(tokenOf()).toBe("someone-else");
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("when fn throws, the error comes through and the mutex is removed", async () => {
    await expect(withMutex(m, () => {
      throw new Error("boom");
    }, base())).rejects.toThrow("boom");
    expect(existsSync(m)).toBe(false);
  });

  it("a breaker paused after judging: a second breaker cannot break the mutex meanwhile, and the first one finishes", async () => {
    owner({ pid: DEAD, token: "judged" });
    age(120);
    const second = vi.fn();
    let inside: Promise<unknown> | undefined;
    const afterJudge = async () => {
      // the first breaker holds <m>.break and is paused: a second breaker judges the same mutex as stale
      inside = withMutex(m, second, base());
      await expect(inside).rejects.toThrow(/could not get the lock mutex/);
      expect(tokenOf()).toBe("judged"); // still there: nothing was removed while the first breaker was paused
    };
    expect(await withMutex(m, () => "ran", { ...base(), afterJudge })).toBe("ran");
    expect(second).not.toHaveBeenCalled();
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("a breaker that died holding its lock does not block the next one", async () => {
    owner({ pid: DEAD, token: "judged" });
    age(120);
    writeFileSync(`${m}.break`, JSON.stringify({ pid: DEAD, host: hostname(), token: "dead-breaker", at: "x" }));
    age(120, `${m}.break`);
    expect(await withMutex(m, () => "ran", base())).toBe("ran");
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("a mutex that cannot be made fails at once, with the error of the file system", async () => {
    await expect(withMutex(join(tmp, "missing-folder", ".mutex"), () => 1, base())).rejects.toThrow(/ENOENT/);
  });

  it("pidAlive: true for this process; false for a pid that does not exist, 0, -1 and a fraction", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(DEAD)).toBe(false);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(1.5)).toBe(false);
  });

  describe("writeWhole", () => {
    it("replaces the file whole and leaves no temporary file", () => {
      const file = join(tmp, "rec.json");
      writeFileSync(file, "old");
      writeWhole(file, "new");
      expect(readFileSync(file, "utf8")).toBe("new");
      expect(readdirSync(tmp)).toEqual(["rec.json"]);
    });

    it("does not follow a link planted at the temporary name: it fails, and the victim stays", () => {
      const victim = join(tmp, "victim");
      writeFileSync(victim, "keep");
      const file = join(tmp, "rec.json");
      writeFileSync(file, "old");
      const planted = join(tmp, "planted.tmp");
      symlinkSync(victim, planted);
      expect(() => writeWhole(file, "new", planted)).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("keep");
      expect(readFileSync(file, "utf8")).toBe("old");
    });

    it("a write that fails keeps the old file and leaves no temporary file", () => {
      const folder = join(tmp, "ro");
      mkdirSync(folder);
      const file = join(folder, "rec.json");
      writeFileSync(file, "old");
      chmodSync(folder, 0o555);
      try {
        expect(() => writeWhole(file, "new")).toThrow();
      } finally {
        chmodSync(folder, 0o755);
      }
      expect(readFileSync(file, "utf8")).toBe("old");
      expect(readdirSync(folder)).toEqual(["rec.json"]);
    });
  });
});
