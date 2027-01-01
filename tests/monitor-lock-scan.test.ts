import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LockGaps } from "../src/monitor/detectors.js";
import { AreaLockScanner, lockReadComplete, lockScanRoots, MAX_LOCK_BYTES, readAreaLocks, type LockRoot, type LockScanFs } from "../src/monitor/lock-scan.js";

// The bounded, asynchronous read of the lock folders (finding 1 of #2189): real folders where a real file system shows the case,
// and a fake file system with fake timers for a read that stalls.

const lockText = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ runId: "20261001-120000-aaaa", runDir: "/tmp/run-a", areas: ["@develop"], at: "2026-10-01T10:00:00Z", ...over });
const enoent = () => Object.assign(new Error("gone"), { code: "ENOENT" });
const eacces = () => Object.assign(new Error("denied"), { code: "EACCES" });

describe("AreaLockScanner with real folders", () => {
  let dir: string;
  const roots = (): LockRoot[] => [{ workspace: "default", dir }];
  const scan = (s = new AreaLockScanner({ timeoutMs: 5_000 }), r: LockRoot[] = roots()) => s.scan(() => Promise.resolve(r));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lock-scan-"));
    mkdirSync(join(dir, "acme_app"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads a valid lock, and a marker only when it is true", async () => {
    writeFileSync(join(dir, "acme_app", "a.json"), lockText({ marker: true }));
    writeFileSync(join(dir, "acme_app", "b.json"), lockText({ runId: "20261001-120000-bbbb", marker: "yes" }));
    const out = await scan();
    expect(out.gaps).toEqual({ all: 0, folders: [] });
    expect(out.cut).toBe(false);
    const byKey = Object.fromEntries(out.locks.map((l) => [l.key, l]));
    expect(byKey["acme_app/a.json"]?.marker).toBe(true);
    expect(byKey["acme_app/b.json"]).toBeDefined();
    expect(byKey["acme_app/b.json"]).not.toHaveProperty("marker");
  });

  it("refuses a directory named x.json: its folder is unsure, and nothing throws or stalls", async () => {
    mkdirSync(join(dir, "acme_app", "stray.json"));
    writeFileSync(join(dir, "acme_app", "a.json"), lockText());
    const out = await scan();
    expect(out.locks.map((l) => l.key)).toEqual(["acme_app/a.json"]);
    expect(out.gaps.folders).toEqual(["default/acme_app"]);
    expect(out.gaps.all).toBe(0);
  });

  it("does not parse a file over MAX_LOCK_BYTES and marks its folder unsure", async () => {
    writeFileSync(join(dir, "acme_app", "big.json"), lockText({ pad: "x".repeat(MAX_LOCK_BYTES) }));
    const out = await scan();
    expect(out.locks).toEqual([]);
    expect(out.gaps.folders).toEqual(["default/acme_app"]);
  });

  it("marks a broken file unsure, and keeps the prefix of a workspace's keys", async () => {
    const ws = mkdtempSync(join(tmpdir(), "lock-scan-ws-"));
    try {
      mkdirSync(join(ws, "acme_app"));
      writeFileSync(join(ws, "acme_app", "a.json"), lockText());
      writeFileSync(join(ws, "acme_app", "b.json"), "{ half");
      const out = await scan(undefined, [{ workspace: "team-a", dir: ws }]);
      expect(out.locks.map((l) => l.key)).toEqual(["workspaces/team-a/acme_app/a.json"]);
      expect(out.gaps.folders).toEqual(["team-a/acme_app"]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("does not count a missing root, or a file in the place of a repository folder, as a gap", async () => {
    writeFileSync(join(dir, "stray.txt"), "a file, not a folder");
    const out = await scan(undefined, [{ workspace: "default", dir }, { workspace: "none", dir: join(dir, "nowhere") }]);
    expect(out.gaps).toEqual({ all: 0, folders: [] });
    expect(out.locks).toEqual([]);
  });

  it("stops at 500 locks and says the list is cut", async () => {
    for (let i = 0; i < 510; i++) writeFileSync(join(dir, "acme_app", `l${i}.json`), lockText());
    const out = await scan(new AreaLockScanner({ timeoutMs: 5_000, maxFiles: 5_000 }));
    expect(out.locks).toHaveLength(500);
    expect(out.cut).toBe(true);
    expect(lockReadComplete(out.locks, out.gaps)).toBe(false);
  });
});

describe("discovery of the lock folders with a real data folder (#2189 review)", () => {
  it("a workspace whose lock folder cannot be looked at is unsure alone: the default folder and the other workspace are still read", async () => {
    const home = mkdtempSync(join(tmpdir(), "lock-disc-"));
    const broken = join(home, "workspaces", "team-a");
    const saved = { home: process.env.FACTORY_HOME, lock: process.env.FACTORY_LOCK_DIR, scf: process.env.SCF_LOCK_DIR };
    try {
      process.env.FACTORY_HOME = home;
      delete process.env.SCF_LOCK_DIR;
      process.env.FACTORY_LOCK_DIR = join(home, "locks");
      mkdirSync(join(home, "locks", "acme_app"), { recursive: true });
      writeFileSync(join(home, "locks", "acme_app", "a.json"), lockText());
      mkdirSync(join(broken, "locks", "acme_app"), { recursive: true });
      writeFileSync(join(broken, "locks", "acme_app", "x.json"), lockText({ runId: "20261001-120000-cccc" }));
      mkdirSync(join(home, "workspaces", "team-b", "locks", "acme_b"), { recursive: true });
      writeFileSync(join(home, "workspaces", "team-b", "locks", "acme_b", "b.json"), lockText({ runId: "20261001-120000-bbbb" }));
      chmodSync(broken, 0o000); // no search permission: the folder inside cannot be looked at
      const out = await new AreaLockScanner({ timeoutMs: 5_000 }).scan(lockScanRoots);
      expect(out.locks.map((l) => l.key).sort()).toEqual(["acme_app/a.json", "workspaces/team-b/acme_b/b.json"]);
      expect(out.gaps).toEqual({ all: 0, folders: ["team-a/*"] });
      expect(out.roots.map((r) => r.workspace).sort()).toEqual(["default", "team-a", "team-b"]);
    } finally {
      try {
        chmodSync(broken, 0o755);
      } catch {
        // the folder was not made: nothing to restore
      }
      if (saved.home === undefined) delete process.env.FACTORY_HOME;
      else process.env.FACTORY_HOME = saved.home;
      if (saved.lock === undefined) delete process.env.FACTORY_LOCK_DIR;
      else process.env.FACTORY_LOCK_DIR = saved.lock;
      if (saved.scf === undefined) delete process.env.SCF_LOCK_DIR;
      else process.env.SCF_LOCK_DIR = saved.scf;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("readAreaLocks (the synchronous reader of the workspace cleaner)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lock-sync-"));
    mkdirSync(join(dir, "acme_app"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses a directory named x.json and a file over MAX_LOCK_BYTES, each as a gap of its folder", () => {
    writeFileSync(join(dir, "acme_app", "a.json"), lockText());
    mkdirSync(join(dir, "acme_app", "stray.json"));
    writeFileSync(join(dir, "acme_app", "big.json"), lockText({ pad: "x".repeat(MAX_LOCK_BYTES) }));
    const gaps: LockGaps = { all: 0, folders: [] };
    expect(readAreaLocks(dir, gaps).map((l) => l.key)).toEqual(["acme_app/a.json"]);
    expect(gaps.folders).toEqual(["acme_app", "acme_app"]);
    expect(lockReadComplete([], gaps)).toBe(false);
  });

  it("reads the marker of a lock only when it is true", () => {
    writeFileSync(join(dir, "acme_app", "a.json"), lockText({ marker: true }));
    expect(readAreaLocks(dir)[0]?.marker).toBe(true);
  });
});

/** A file system in memory: folders list names, files have text, a size and whether they are regular files. */
interface FakeFile { text: string; regular?: boolean; size?: number; gate?: Promise<void> }
function fakeFs(folders: Record<string, string[]>, files: Record<string, FakeFile>) {
  const opened: string[] = [];
  const closed: string[] = [];
  const dirsClosed: string[] = [];
  const fs: LockScanFs = {
    async opendir(path) {
      const names = folders[path];
      if (!names) throw path.includes("denied") ? eacces() : enoent();
      return {
        async *[Symbol.asyncIterator]() {
          for (const name of names) yield { name };
        },
        close: async () => void dirsClosed.push(path),
      };
    },
    async open(path) {
      const f = files[path];
      opened.push(path);
      await f?.gate;
      if (!f) throw enoent();
      return {
        stat: async () => ({ isFile: () => f.regular !== false, size: f.size ?? f.text.length, ino: 1, mtimeMs: 0, ctimeMs: 0 }),
        read: async (buf: Buffer, offset: number, length: number, position: number) => {
          const chunk = Buffer.from(f.text).subarray(position, position + length);
          chunk.copy(buf, offset);
          return { bytesRead: chunk.length };
        },
        close: async () => void closed.push(path),
      };
    },
  };
  return { fs, opened, closed, dirsClosed };
}
const ROOT: LockRoot = { workspace: "default", dir: "/r" };
const discover = (roots: LockRoot[] = [ROOT]) => () => Promise.resolve(roots);

describe("AreaLockScanner with a fake file system", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("gives up on an open that never settles after timeoutMs, keeps what it read, and frees itself when the open ends", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = fakeFs(
      { "/r": ["a", "b"], "/r/a": ["1.json"], "/r/b": ["2.json"] },
      { "/r/a/1.json": { text: lockText() }, "/r/b/2.json": { text: lockText({ runId: "20261001-120000-bbbb" }), gate } },
    );
    const s = new AreaLockScanner({ timeoutMs: 1_000, fs: fake.fs });
    const first = s.scan(discover());
    await vi.advanceTimersByTimeAsync(1_000);
    const out = await first;
    expect(out.locks.map((l) => l.key)).toEqual(["a/1.json"]);
    expect(out.gaps.folders).toEqual(["default/*"]);
    expect(s.busy).toBe(true);
    // a second scan does not start another read: everything is unsure, at once
    const second = await s.scan(discover());
    expect(second).toEqual({ locks: [], gaps: { all: 1, folders: [] }, cut: false, roots: [] });
    expect(fake.opened).toEqual(["/r/a/1.json", "/r/b/2.json"]);
    // the stalled open ends: its handle is closed, the scanner is free, the next scan reads normally
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.closed).toContain("/r/b/2.json");
    expect(s.busy).toBe(false);
    const third = await s.scan(discover());
    expect(third.locks.map((l) => l.key)).toEqual(["a/1.json", "b/2.json"]);
    expect(third.gaps).toEqual({ all: 0, folders: [] });
  });

  it("marks everything unsure when the listing of the workspaces fails, and when it never settles", async () => {
    const s = new AreaLockScanner({ timeoutMs: 1_000, fs: fakeFs({}, {}).fs });
    const failed = await s.scan(() => Promise.reject(new Error("no listing")));
    expect(failed.gaps.all).toBe(1);
    expect(failed.locks).toEqual([]);
    const stuck = s.scan(() => new Promise<LockRoot[]>(() => undefined));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await stuck).gaps.all).toBe(1);
    expect(s.busy).toBe(true); // the discovery is part of the job: it keeps the scanner busy until it settles
  });

  it("marks a root that cannot be listed as unsure, and goes on with the next root", async () => {
    const fake = fakeFs({ "/ok": ["a"], "/ok/a": ["1.json"] }, { "/ok/a/1.json": { text: lockText() } });
    const out = await new AreaLockScanner({ fs: fake.fs }).scan(discover([{ workspace: "team-a", dir: "/denied" }, { workspace: "default", dir: "/ok" }]));
    expect(out.gaps.folders).toEqual(["team-a/*"]);
    expect(out.locks.map((l) => l.key)).toEqual(["a/1.json"]);
  });

  it("refuses a handle that is not a regular file, and closes it", async () => {
    const fake = fakeFs({ "/r": ["a"], "/r/a": ["pipe.json", "ok.json"] }, { "/r/a/pipe.json": { text: "", regular: false }, "/r/a/ok.json": { text: lockText() } });
    const out = await new AreaLockScanner({ fs: fake.fs }).scan(discover());
    expect(out.locks.map((l) => l.key)).toEqual(["a/ok.json"]);
    expect(out.gaps.folders).toEqual(["default/a"]);
    expect(fake.closed).toContain("/r/a/pipe.json");
  });

  it("refuses a file whose size is over the limit without reading it", async () => {
    const fake = fakeFs({ "/r": ["a"], "/r/a": ["big.json"] }, { "/r/a/big.json": { text: lockText(), size: MAX_LOCK_BYTES + 1 } });
    const out = await new AreaLockScanner({ fs: fake.fs }).scan(discover());
    expect(out.locks).toEqual([]);
    expect(out.gaps.folders).toEqual(["default/a"]);
    expect(fake.closed).toEqual(["/r/a/big.json"]);
  });

  it.each([
    ["entries", { maxEntries: 2 }],
    ["files", { maxFiles: 1 }],
    ["bytes", { maxBytes: 10 }],
  ])("stops at the limit of %s, keeps what it read, and marks the unfinished root", async (_name, limit) => {
    const fake = fakeFs(
      { "/r": ["a"], "/r/a": ["1.json", "2.json", "3.json"], "/w": ["a"], "/w/a": ["1.json"] },
      { "/r/a/1.json": { text: lockText() }, "/r/a/2.json": { text: lockText() }, "/r/a/3.json": { text: lockText() }, "/w/a/1.json": { text: lockText() } },
    );
    const out = await new AreaLockScanner({ fs: fake.fs, ...limit }).scan(discover([ROOT, { workspace: "team-a", dir: "/w" }]));
    expect(out.gaps.folders).toEqual(expect.arrayContaining(["default/*", "team-a/*"]));
    expect(out.gaps.all).toBe(0);
    expect(fake.dirsClosed.length).toBeGreaterThan(0);
  });

  it("closes the handle of a read that fails, and the scanner is free after a normal end", async () => {
    const s = new AreaLockScanner({ fs: fakeFs({ "/r": ["a"], "/r/a": ["gone.json"] }, {}).fs });
    const out = await s.scan(discover());
    expect(out.gaps).toEqual({ all: 0, folders: [] });
    expect(s.busy).toBe(false);
  });
});
