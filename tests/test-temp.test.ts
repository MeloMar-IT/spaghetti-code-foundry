// The run folder of the test helpers and the clean-up of left-behind folders (tests/helpers/test-temp.ts).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeRunFolder, pidAlive, readOwner, removeLeftFolders, rootMayGo, testTempFolder, testTempRoot, useTestTempRoot } from "./helpers/test-temp.js";

const HOUR = 3_600_000;

/** Runs `body` with a fresh parent folder, which is removed afterwards. */
async function inParent(body: (parent: string) => Promise<void> | void): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), "test-temp-unit-"));
  try {
    await body(parent);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

function seedRun(parent: string, name: string, owner?: string): string {
  const dir = join(parent, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "data.txt"), "x");
  if (owner !== undefined) writeFileSync(join(dir, "owner.json"), owner);
  return dir;
}
const ownerOf = (pid: unknown) => JSON.stringify({ pid, started: "2026-01-01T00:00:00.000Z" });
const NONE = () => [] as string[];

describe("makeRunFolder and readOwner", () => {
  it("makes scf-t-XXXXXX with the owner file of this process", async () => {
    await inParent((parent) => {
      const dir = makeRunFolder(parent);
      expect(dirname(dir)).toBe(parent);
      expect(basename(dir)).toMatch(/^scf-t-[A-Za-z0-9]{6}$/);
      expect(readOwner(dir)).toBe(process.pid);
    });
  });

  it("accepts only a valid owner file", async () => {
    await inParent((parent) => {
      expect(readOwner(join(parent, "missing"))).toBeUndefined();
      expect(readOwner(seedRun(parent, "a", "{not json"))).toBeUndefined();
      expect(readOwner(seedRun(parent, "b", ownerOf(0)))).toBeUndefined();
      expect(readOwner(seedRun(parent, "c", ownerOf(1.5)))).toBeUndefined();
      expect(readOwner(seedRun(parent, "d", JSON.stringify({ pid: 5 })))).toBeUndefined();
      expect(readOwner(seedRun(parent, "e", "null"))).toBeUndefined();
      expect(readOwner(seedRun(parent, "f", ownerOf(4242)))).toBe(4242);
    });
  });
});

describe("removeLeftFolders: run folders", () => {
  it("removes a run folder with a dead owner, keeps one with a live owner or in keep", async () => {
    await inParent(async (parent) => {
      const dead = seedRun(parent, "scf-t-dead01", ownerOf(4242));
      const live = seedRun(parent, "scf-t-live01", ownerOf(4243));
      const kept = seedRun(parent, "scf-t-keep01", ownerOf(4244));
      const removed = await removeLeftFolders({ parent, keep: [kept], alive: (pid) => pid === 4243, commands: NONE });
      expect(removed).toEqual([dead]);
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(live)).toBe(true);
      expect(existsSync(kept)).toBe(true);
    });
  });

  it("keeps a run folder that a process names, even with a dead owner", async () => {
    await inParent(async (parent) => {
      const dir = seedRun(parent, "scf-t-used01", ownerOf(4242));
      const removed = await removeLeftFolders({ parent, alive: () => false, commands: () => [`sh -c sleep 60 ${dir}`] });
      expect(removed).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });
  });

  it("keeps a folder without a valid owner until it is a day old", async () => {
    await inParent(async (parent) => {
      const a = seedRun(parent, "scf-t-none01");
      const b = seedRun(parent, "scf-t-bad001", "{broken");
      expect(await removeLeftFolders({ parent, alive: () => false, commands: NONE })).toEqual([]);
      expect(existsSync(a) && existsSync(b)).toBe(true);
      const removed = await removeLeftFolders({ parent, alive: () => false, commands: NONE, now: Date.now() + 25 * HOUR });
      expect(removed.sort((x, y) => (x < y ? -1 : 1))).toEqual([a, b].sort((x, y) => (x < y ? -1 : 1)));
    });
  });

  it("removes nothing when the process table cannot be read", async () => {
    await inParent(async (parent) => {
      const dir = seedRun(parent, "scf-t-dead01", ownerOf(4242));
      const removed = await removeLeftFolders({ parent, alive: () => false, commands: () => undefined });
      expect(removed).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });
  });
});

describe("removeLeftFolders: old flat folders", () => {
  it("removes exact legacy names only when they are older than a day", async () => {
    await inParent(async (parent) => {
      const a = seedRun(parent, "factory-home-abc123");
      const b = seedRun(parent, "git-config-Zz9Yy8");
      expect(await removeLeftFolders({ parent, commands: NONE })).toEqual([]);
      const removed = await removeLeftFolders({ parent, commands: NONE, now: Date.now() + 25 * HOUR });
      expect(removed.length).toBe(2);
      expect(existsSync(a) || existsSync(b)).toBe(false);
    });
  });

  it("never touches other names, plain files or links", async () => {
    await inParent(async (parent) => {
      const keep = [
        seedRun(parent, "help-watch-home-abc123"),
        seedRun(parent, "factory-home-abc1234"),
        seedRun(parent, "scf-codex-home-abc123"),
      ];
      const file = join(parent, "codex-home-abc123");
      writeFileSync(file, "x");
      const target = seedRun(parent, "target");
      const link = join(parent, "watch-home-abcdef");
      symlinkSync(target, link);
      const removed = await removeLeftFolders({ parent, commands: NONE, now: Date.now() + 48 * HOUR });
      expect(removed).toEqual([]);
      for (const p of [...keep, file, link, join(target, "data.txt")]) expect(existsSync(p)).toBe(true);
    });
  });

  it("keeps an old legacy folder that a process names", async () => {
    await inParent(async (parent) => {
      const dir = seedRun(parent, "codex-home-abc123");
      const removed = await removeLeftFolders({ parent, commands: () => [`node ${dir}/x`], now: Date.now() + 48 * HOUR });
      expect(removed).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });
  });

  it("removes at most legacyLimit folders per run", async () => {
    await inParent(async (parent) => {
      for (const n of ["aaaaaa", "bbbbbb", "cccccc"]) seedRun(parent, `watch-home-${n}`);
      const removed = await removeLeftFolders({ parent, commands: NONE, legacyLimit: 2, now: Date.now() + 25 * HOUR });
      expect(removed.length).toBe(2);
      expect(readdirSync(parent).length).toBe(1);
    });
  });

  it("stops when its time budget is used up", async () => {
    await inParent(async (parent) => {
      const dir = seedRun(parent, "watch-home-abcdef");
      const removed = await removeLeftFolders({ parent, commands: NONE, budgetMs: -1, now: Date.now() + 48 * HOUR });
      expect(removed).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });
  });

  it("an old folder is removed by its mtime", async () => {
    await inParent(async (parent) => {
      const dir = seedRun(parent, "docker-secrets-abc123");
      const old = new Date(Date.now() - 2 * 24 * HOUR);
      utimesSync(dir, old, old);
      const removed = await removeLeftFolders({ parent, commands: NONE });
      expect(removed).toEqual([dir]);
    });
  });
});

describe("removeLeftFolders: failures", () => {
  it("rejects when the folder cannot be read, and a catch made at once turns it into an empty list", async () => {
    const missing = join(tmpdir(), "test-temp-unit-missing-folder");
    const swept = removeLeftFolders({ parent: missing, commands: NONE }).catch(() => [] as string[]);
    expect(await swept).toEqual([]);
    await expect(removeLeftFolders({ parent: missing, commands: NONE })).rejects.toThrow();
  });
});

describe("small helpers", () => {
  it("rootMayGo only after a finished check with no strays", () => {
    expect(rootMayGo(true, undefined)).toBe(true);
    expect(rootMayGo(false, undefined)).toBe(false);
    expect(rootMayGo(true, "1 process")).toBe(false);
  });

  it("pidAlive is false for pids that are not above 0", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(Number.NaN)).toBe(false);
  });

  it("testTempFolder lies directly in the run folder", async () => {
    const before = testTempRoot();
    await inParent((parent) => {
      try {
        useTestTempRoot(parent);
        const dir = testTempFolder("x-");
        expect(dirname(realpathSync(dir))).toBe(realpathSync(parent));
        expect(basename(dir)).toMatch(/^x-/);
      } finally {
        useTestTempRoot(before);
      }
    });
  });
});
