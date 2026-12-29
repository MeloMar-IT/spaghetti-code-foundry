// `scf clean --purge` on run folders it could not simply delete: read-only leftovers, half-removed folders, one failure among many.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanRuns } from "../src/clean.js";

/** The path whose removal fails, as a folder another user owns would (the tests may run as one user only). */
const stuck = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    rmSync: (p: string, o?: object) => {
      if (stuck.path && p === stuck.path) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      fs.rmSync(p, o);
    },
  };
});

let tmp: string;
const runsDir = () => join(tmp, "runs");
beforeEach(() => {
  stuck.path = "";
  tmp = mkdtempSync(join(tmpdir(), "factory-purge-"));
  mkdirSync(runsDir());
});
afterEach(() => {
  stuck.path = "";
  cleanRuns({ runsDir: runsDir(), olderThanDays: 0, purge: true });
  rmSync(tmp, { recursive: true, force: true });
});

const id = (n: number) => `20200101-00000${n}-abcd`;
const old = "2020-01-01T00:00:00.000Z";

/** A finished run folder; with `run: false` it has no run.json. */
function makeRun(runId: string, o: { run?: boolean } = {}): string {
  const dir = join(runsDir(), runId);
  mkdirSync(dir);
  if (o.run !== false) writeFileSync(join(dir, "run.json"), JSON.stringify({ runId, status: "succeeded", startedAt: old, finishedAt: old }));
  return dir;
}

/** What a killed step with `allow_commands` leaves: wrappers in a read-only folder. */
function leftImageBin(dir: string): string {
  const bin = join(dir, "image-bin", "story-1-Ab12Cd");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), "#!/bin/sh\n", { mode: 0o555 });
  chmodSync(bin, 0o555);
  return bin;
}

const purge = () => cleanRuns({ runsDir: runsDir(), olderThanDays: 7, purge: true });

describe("clean --purge", () => {
  it("removes a run folder with a read-only image-bin copy", () => {
    const dir = makeRun(id(1));
    leftImageBin(dir);
    const r = purge();
    expect(r.runs).toEqual([id(1)]);
    expect(r.failed).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it("does not change the mode of a folder a link points at", () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "x");
    chmodSync(outside, 0o555);
    const dir = makeRun(id(1));
    symlinkSync(outside, join(dir, "link"));
    purge();
    expect(existsSync(dir)).toBe(false);
    expect(() => writeFileSync(join(outside, "new"), "x")).toThrow();
    chmodSync(outside, 0o755);
    expect(existsSync(join(outside, "keep"))).toBe(true);
  });

  it("reports a folder it cannot remove, keeps its run.json and removes the others", () => {
    const dirs = [1, 2, 3].map((n) => makeRun(id(n)));
    mkdirSync(join(dirs[1]!, "logs"));
    stuck.path = join(dirs[1]!, "logs");
    const r = purge();
    expect(r.runs.sort()).toEqual([id(1), id(3)]);
    expect(r.failed).toEqual([{ runId: id(2), why: expect.stringContaining("EPERM") }]);
    expect(existsSync(dirs[0]!)).toBe(false);
    expect(existsSync(dirs[2]!)).toBe(false);
    expect(existsSync(join(dirs[1]!, "run.json"))).toBe(true);
    stuck.path = "";
    expect(purge().runs).toEqual([id(2)]);
  });

  it("removes what an earlier purge left half removed (no run.json)", () => {
    const dir = makeRun(id(1), { run: false });
    leftImageBin(dir);
    const other = join(runsDir(), "not-a-run-id");
    mkdirSync(other);
    const dry = cleanRuns({ runsDir: runsDir(), olderThanDays: 7, purge: true, dryRun: true });
    expect(dry.runs).toEqual([id(1)]);
    expect(existsSync(dir)).toBe(true);
    expect(purge().runs).toEqual([id(1)]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("goes on past a run.json that cannot be read", () => {
    const bad = makeRun(id(2), { run: false });
    writeFileSync(join(bad, "run.json"), "{ not json");
    const good = makeRun(id(1));
    const r = purge();
    expect(r.runs).toEqual([id(1)]);
    expect(r.failed.map((f) => f.runId)).toEqual([id(2)]);
    expect(existsSync(good)).toBe(false);
    rmSync(bad, { recursive: true });
  });
});

describe("clean without --purge", () => {
  it("removes a workspace with read-only folders", () => {
    const dir = join(runsDir(), id(1));
    const ws = join(dir, "workspace");
    mkdirSync(join(ws, "ro"), { recursive: true });
    writeFileSync(join(ws, "ro", "f"), "x");
    chmodSync(join(ws, "ro"), 0o555);
    writeFileSync(join(dir, "run.json"), JSON.stringify({ runId: id(1), status: "succeeded", startedAt: old, finishedAt: old, workdir: ws }));
    const r = cleanRuns({ runsDir: runsDir(), olderThanDays: 7 });
    expect(r.workspaces).toEqual([ws]);
    expect(existsSync(ws)).toBe(false);
  });
});
