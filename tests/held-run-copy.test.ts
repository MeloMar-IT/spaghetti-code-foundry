// The recovery copy of a held run.json (#1653): temporary folders and the real file functions, with failures injected.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { heldRunCopyFile, holdRunFiles, pendingRunCopies, restoreHeldRunCopy, sweepHeldRun, writeHeldRun } from "../src/engine/held-run.js";
import { markRunInterrupted, recoverHeldRunCopies, recoverHeldRunCopy, recoveryLogLines, unrestoredText } from "../src/engine/running.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler } from "../src/queue/scheduler.js";

type Fault = "copy-write" | "copy-flush" | "folder-flush" | "run-write" | "run-flush" | "rundir-flush";
const disk = vi.hoisted(() => ({ fault: undefined as string | undefined, fds: new Map<number, string>(), log: [] as string[] }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  const full = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  const kind = (fd: number): "copy" | "folder" | "rundir" | "run" | undefined => {
    const path = disk.fds.get(fd) ?? "";
    if (/\.run\.json\.[0-9a-f]+\.tmp$/.test(path)) return "copy";
    if (path.endsWith("sandbox-guard")) return "folder";
    if (/\/runs\/[^/]+$/.test(path)) return "rundir";
    return path.endsWith("/run.json") ? "run" : undefined;
  };
  return {
    ...real,
    openSync: ((path: string, ...rest: [never]) => {
      const fd = real.openSync(path, ...rest);
      disk.fds.set(fd, String(path));
      return fd;
    }) as typeof real.openSync,
    writeFileSync: ((target: string | number, data: string, opts?: never) => {
      if (disk.fault === "copy-write" && typeof target === "number" && kind(target) === "copy") throw full();
      return real.writeFileSync(target, data, opts);
    }) as typeof real.writeFileSync,
    writeSync: ((fd: number, data: Buffer, offset: number, length: number, position: number) => {
      if (kind(fd) === "run") disk.log.push("write:run");
      if (disk.fault === "run-write" && kind(fd) === "run") {
        real.writeSync(fd, data, offset, Math.trunc(length / 2), position);
        throw full();
      }
      return real.writeSync(fd, data, offset, length, position);
    }) as typeof real.writeSync,
    rmSync: ((path: string, opts?: never) => {
      disk.log.push(`rm:${path}`);
      real.rmSync(path, opts);
    }) as typeof real.rmSync,
    fsyncSync: (fd: number) => {
      disk.log.push(`fsync:${disk.fds.get(fd) ?? ""}`);
      if (disk.fault === `${kind(fd)}-flush`) throw full();
      real.fsyncSync(fd);
    },
  };
});

let root: string;
let data: string;
let runDir: string;
let file: string;
let release: (() => void) | undefined;
beforeEach(() => {
  disk.fault = undefined;
  root = realpathSync(mkdtempSync(join(tmpdir(), "held-copy-")));
  data = join(root, "data");
  runDir = join(root, "runs", "r1");
  file = join(runDir, "run.json");
  mkdirSync(runDir, { recursive: true });
});
afterEach(() => {
  disk.fault = undefined;
  release?.();
  release = undefined;
  rmSync(root, { recursive: true, force: true });
});

const record = (over: Record<string, unknown> = {}) => JSON.stringify({ runId: "r1", status: "running", note: "a".repeat(1500), ...over });
const hold = () => {
  release = holdRunFiles(runDir, join(root, "locks"), data);
};
const copy = () => heldRunCopyFile(runDir, data);
const text = () => readFileSync(file, "utf8");
const inode = () => statSync(file).ino;
/** A pending copy as a killed process leaves it: the write of `next` over `old` was not confirmed. */
const pending = (old: string, next: string, dir = runDir, name = dir) => {
  mkdirSync(join(data, "sandbox-guard"), { recursive: true });
  writeFileSync(heldRunCopyFile(name, data), JSON.stringify({ version: 1, runDir: dir, old: Buffer.from(old).toString("base64"), next }));
};
const fail = (fault: Fault, next: string) => {
  disk.fault = fault;
  expect(() => writeHeldRun(file, next)).toThrow(/ENOSPC/);
  disk.fault = undefined;
};

describe("writing a held run.json", () => {
  it("stays the same file and leaves no pending copy", () => {
    writeFileSync(file, record());
    const before = inode();
    hold();
    saveRun({ runId: "r1", status: "running", runDir, history: [] } as unknown as RunSummary);
    expect(JSON.parse(text()).status).toBe("running");
    expect(inode()).toBe(before);
    expect(existsSync(copy())).toBe(false);
  });

  it.each(["copy-write", "copy-flush", "folder-flush"] as const)("does not touch run.json when the copy fails (%s)", (fault) => {
    writeFileSync(file, record());
    const before = inode();
    hold();
    fail(fault, record({ status: "failed" }));
    expect(text()).toBe(record());
    expect(inode()).toBe(before);
  });

  it("makes the copies durable in the data folder before run.json is written in place, also on the first write", () => {
    writeFileSync(file, record());
    disk.log.length = 0;
    // holdRunFiles makes the sandbox-guard folder itself, before the first copy is committed
    hold();
    saveRun({ runId: "r1", status: "running", runDir, history: [] } as unknown as RunSummary);
    const flushed = disk.log.indexOf(`fsync:${data}`);
    expect(flushed).toBeGreaterThanOrEqual(0);
    expect(disk.log.indexOf("write:run")).toBeGreaterThan(flushed);
  });

  it.each(["run-write", "run-flush"] as const)("keeps the copy when the write in place fails (%s), and recovery finishes it", (fault) => {
    writeFileSync(file, record());
    const before = inode();
    hold();
    const next = record({ status: "failed", reason: "x".repeat(700) });
    fail(fault, next);
    expect(existsSync(copy())).toBe(true);
    release!();
    expect(text()).toBe(next);
    expect(inode()).toBe(before);
    expect(existsSync(copy())).toBe(false);
  });
});

describe("restoring", () => {
  it("restores a torn record that still parses", () => {
    const old = JSON.stringify({ a: "1111", b: "2222" });
    const next = JSON.stringify({ a: "3333", b: "4444" });
    const torn = next.slice(0, 12) + old.slice(12);
    expect(JSON.parse(torn)).toEqual({ a: "3333", b: "2222" });
    writeFileSync(file, torn);
    pending(old, next);
    expect(restoreHeldRunCopy(runDir, data)).toBe("restored");
    expect(text()).toBe(next);
  });

  it("can be repeated after a restore that was cut off", () => {
    const old = record();
    const next = record({ note: "b".repeat(1500) });
    writeFileSync(file, next.slice(0, 700) + old.slice(700));
    pending(old, next);
    disk.fault = "run-write";
    expect(restoreHeldRunCopy(runDir, data)).toBe("failed");
    expect(existsSync(copy())).toBe(true);
    disk.fault = undefined;
    expect(restoreHeldRunCopy(runDir, data)).toBe("restored");
    expect(text()).toBe(next);
    expect(restoreHeldRunCopy(runDir, data)).toBe("none");
  });

  it("keeps the copy until a run.json that was made again is durable in its folder", () => {
    const next = record({ status: "failed" });
    pending(record(), next);
    disk.fault = "rundir-flush";
    expect(restoreHeldRunCopy(runDir, data)).toBe("failed");
    expect(existsSync(copy())).toBe(true);
    disk.fault = undefined;
    disk.log.length = 0;
    // the file is there now, but its entry was never flushed: the folder is flushed again before the copy goes
    expect(restoreHeldRunCopy(runDir, data)).toBe("dropped");
    expect(text()).toBe(next);
    const flushed = disk.log.indexOf(`fsync:${runDir}`);
    expect(flushed).toBeGreaterThanOrEqual(0);
    expect(disk.log.indexOf(`rm:${copy()}`)).toBeGreaterThan(flushed);
  });

  it("leaves a later whole record alone", () => {
    const later = record({ status: "succeeded", note: "c" });
    writeFileSync(file, later);
    pending(record(), record({ status: "failed" }));
    expect(restoreHeldRunCopy(runDir, data)).toBe("dropped");
    expect(text()).toBe(later);
    expect(existsSync(copy())).toBe(false);
  });

  it("never writes a damaged copy", () => {
    mkdirSync(join(data, "sandbox-guard"), { recursive: true });
    writeFileSync(copy(), "{ half");
    writeFileSync(file, "{ also half");
    expect(restoreHeldRunCopy(runDir, data)).toBe("failed");
    expect(text()).toBe("{ also half");
    writeFileSync(file, record());
    expect(restoreHeldRunCopy(runDir, data)).toBe("dropped");
    expect(text()).toBe(record());
  });

  it("keeps the copy when the sweep cannot restore, and a later recovery does", () => {
    writeFileSync(file, "{");
    pending(record(), record({ status: "failed" }));
    disk.fault = "run-write";
    sweepHeldRun(runDir, data);
    expect(recoverHeldRunCopies(data)).toEqual({ restored: [], failed: ["r1"], unreadable: [] });
    disk.fault = undefined;
    expect(recoverHeldRunCopies(data)).toEqual({ restored: ["r1"], failed: [], unreadable: [] });
  });

  it("is done before a run is marked interrupted", () => {
    const stored = JSON.stringify({ runId: "r1", status: "running", pid: 2_147_483_000 });
    writeFileSync(file, stored.slice(0, 10));
    const was = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = data;
    try {
      pending(stored, stored);
      expect(markRunInterrupted(runDir, { ownPidDead: true, bootMs: 0 })).toBe(true);
      expect(JSON.parse(text()).status).toBe("failed");
    } finally {
      process.env.FACTORY_HOME = was;
    }
  });

  it.each([
    ["driver.lock", () => JSON.stringify({ version: 1, pid: process.ppid, host: hostname(), startedAt: new Date().toISOString(), token: "t" })],
    [".state.lock", () => String(process.ppid)],
  ])("waits while another live process holds the run (%s)", (name, content) => {
    writeFileSync(file, "{");
    pending(record(), record());
    writeFileSync(join(runDir, name), content());
    expect(recoverHeldRunCopy(runDir, data)).toBe("busy");
    expect(text()).toBe("{");
    expect(existsSync(copy())).toBe(true);
  });

  it("finds the copies by themselves, ignores a misnamed one and drops that of a removed run", () => {
    pending(record(), record(), join(root, "runs", "other"), runDir);
    expect(pendingRunCopies(data)).toEqual({ runDirs: [], unreadable: [] });
    const gone = join(root, "runs", "gone");
    pending(record(), record(), gone);
    expect(pendingRunCopies(data).runDirs).toEqual([gone]);
    expect(recoverHeldRunCopy(gone, data)).toBe("dropped");
    expect(pendingRunCopies(data).runDirs).toEqual([]);
  });
});

describe("recovery copies that cannot be used (#1666)", () => {
  const named = (runId: string) => `sandbox-guard/${heldRunCopyFile(join(root, "runs", runId), data).split("/").at(-1)!}`;

  it("reports a damaged copy and one that is not a plain file, next to the good ones", () => {
    pending(record(), record());
    writeFileSync(join(data, named("damaged")), "{");
    mkdirSync(join(data, named("folder")));
    const got = pendingRunCopies(data);
    expect(got.runDirs).toEqual([runDir]);
    expect([...got.unreadable].sort((a, b) => a.localeCompare(b))).toEqual([named("damaged"), named("folder")].sort((a, b) => a.localeCompare(b)));
    expect(recoverHeldRunCopies(data).unreadable).toEqual(got.unreadable);
  });

  it("reports a folder of copies that cannot be listed, and nothing when there is none", () => {
    expect(pendingRunCopies(data)).toEqual({ runDirs: [], unreadable: [] });
    mkdirSync(data);
    writeFileSync(join(data, "sandbox-guard"), "not a folder");
    expect(pendingRunCopies(data)).toEqual({ runDirs: [], unreadable: ["sandbox-guard"] });
  });

  it("is named in the server log once, and again when the list changes", () => {
    const found = (unreadable: string[]) => ({ restored: [], failed: [], unreadable });
    const first = recoveryLogLines(found(["sandbox-guard/a"]), "");
    expect(first.lines).toEqual([expect.stringMatching(/^! .*sandbox-guard\/a/)]);
    expect(recoveryLogLines(found(["sandbox-guard/a"]), first.lastUnreadable).lines).toEqual([]);
    expect(recoveryLogLines(found(["sandbox-guard/a", "sandbox-guard/b"]), first.lastUnreadable).lines).toHaveLength(1);
    expect(recoveryLogLines(found([]), first.lastUnreadable)).toEqual({ lines: [], lastUnreadable: "" });
  });

  it("is part of why a backup stops", () => {
    expect(unrestoredText(["r1"])).toBe("the record of these runs was cut off while it was written and cannot be restored: r1");
    expect(unrestoredText(["r1"], ["sandbox-guard/a"])).toMatch(/cannot be restored: r1; .*cannot be read.*sandbox-guard\/a$/);
    expect(unrestoredText([], ["sandbox-guard"])).not.toContain("cannot be restored");
  });
});

describe("resume after a cut-off write", () => {
  it("is put back when a resume is queued, before the scheduler reads the run (#1657)", () => {
    const stored = JSON.stringify({ runId: "r1", repo: "/nowhere", workspace: "default", vars: {} });
    const runsDir = join(root, "runs");
    writeFileSync(file, stored.slice(0, 20));
    pending(stored, stored);
    vi.stubEnv("FACTORY_HOME", data);
    const scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({}) });
    try {
      scheduler.drain(); // nothing starts
      scheduler.submit({ kind: "resume", runId: "r1" });
      expect(text()).toBe(stored);
    } finally {
      scheduler.close();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["damaged", () => {}],
    ["missing", (f: string) => rmSync(f)],
  ])("restores a %s run.json and resumes the run", async (_name, spoil) => {
    const was = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = data;
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      const runsDir = join(root, "runs");
      const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
      const flow = parseFlow("name: t\nworkspace: inplace\nsteps:\n  - {id: x, type: shell, run: test -f ok}");
      const s = await runFlow(flow, { task: "t", repo, runsDir, config, vars: {} });
      const path = join(s.runDir, "run.json");
      const stop = holdRunFiles(s.runDir, join(root, "locks"), data);
      // the step ends while the disk is still full: the restore at its end fails too
      disk.fault = "run-write";
      expect(() => saveRun({ ...s, reason: "cut off" })).toThrow(/ENOSPC/);
      stop();
      disk.fault = undefined;
      spoil(path);
      writeFileSync(join(repo, "ok"), "");
      const done = await resumeRun({ runId: s.runId, runsDir, config });
      expect(done.status).toBe("succeeded");
      expect(existsSync(heldRunCopyFile(s.runDir, data))).toBe(false);
    } finally {
      process.env.FACTORY_HOME = was;
    }
  });
});
