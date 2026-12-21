import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allRunsDirs, allRunsDirsAsync, listRunsDirs, listRunsDirsAsync, type RunsDirsListing } from "../src/engine/state.js";

let data: string;
let runs: string;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "runs-dirs-"));
  runs = join(data, "runs");
  mkdirSync(runs, { recursive: true });
});
afterEach(() => {
  rmSync(data, { recursive: true, force: true });
});

const both: [string, (r: string) => Promise<RunsDirsListing>][] = [
  ["sync", (r) => Promise.resolve(listRunsDirs(r))],
  ["async", (r) => listRunsDirsAsync(r)],
];
const isRoot = process.getuid?.() === 0;

describe.each(both)("the listing of runs folders (%s, #1675)", (_name, list) => {
  it("is complete with only the main folder when there is no workspaces folder", async () => {
    expect(await list(runs)).toEqual({ dirs: [runs], complete: true });
  });

  it("lists real workspace folders in order and equals allRunsDirs", async () => {
    for (const id of ["b", "a", "default"]) mkdirSync(join(data, "workspaces", id, "runs"), { recursive: true });
    mkdirSync(join(data, "workspaces", "bad id!", "runs"), { recursive: true });
    mkdirSync(join(data, "workspaces", "noruns"), { recursive: true });
    writeFileSync(join(data, "workspaces", "file"), "x");
    const got = await list(runs);
    expect(got).toEqual({ dirs: [runs, join(data, "workspaces", "a", "runs"), join(data, "workspaces", "b", "runs")], complete: true });
    expect(allRunsDirs(runs)).toEqual(got.dirs);
    expect(await allRunsDirsAsync(runs)).toEqual(got.dirs);
  });

  it("skips a runs link and stays complete", async () => {
    mkdirSync(join(data, "workspaces", "t"), { recursive: true });
    mkdirSync(join(data, "elsewhere"));
    symlinkSync(join(data, "elsewhere"), join(data, "workspaces", "t", "runs"));
    expect(await list(runs)).toEqual({ dirs: [runs], complete: true });
  });

  it.skipIf(isRoot)("is incomplete when the workspaces folder cannot be read", async () => {
    const container = join(data, "workspaces");
    mkdirSync(join(container, "a", "runs"), { recursive: true });
    chmodSync(container, 0o000);
    try {
      expect(await list(runs)).toEqual({ dirs: [runs], complete: false });
    } finally {
      chmodSync(container, 0o755);
    }
  });

  it.skipIf(isRoot)("is incomplete when one workspace's runs cannot be looked at, and the others are listed", async () => {
    const a = join(data, "workspaces", "a");
    mkdirSync(join(a, "runs"), { recursive: true });
    mkdirSync(join(data, "workspaces", "b", "runs"), { recursive: true });
    chmodSync(a, 0o000);
    try {
      expect(await list(runs)).toEqual({ dirs: [runs, join(data, "workspaces", "b", "runs")], complete: false });
    } finally {
      chmodSync(a, 0o755);
    }
    expect((await list(runs)).complete).toBe(true);
  });
});
