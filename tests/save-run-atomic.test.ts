import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";

// saveRun writes beside run.json and renames: a full disk (simulated) leaves the old file whole (#1337).
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: ((path: string, data: string, opts?: unknown) => {
      if (disk.full && /run\.json\.[0-9a-f]+\.tmp$/.test(String(path))) {
        real.writeFileSync(path, String(data).slice(0, Math.floor(String(data).length / 2)), opts as never);
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return real.writeFileSync(path, data, opts as never);
    }) as typeof real.writeFileSync,
  };
});

let root: string;
let runDir: string;
beforeEach(() => {
  disk.full = false;
  root = mkdtempSync(join(tmpdir(), "save-run-"));
  runDir = join(root, "r1");
  mkdirSync(runDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const mk = (status: string): RunSummary =>
  ({ runId: "r1", flow: "f", task: "t", status, startedAt: "2026-10-01T10:00:00.000Z", totalCostUsd: 0, vars: {}, repo: "/r", runDir, history: [], state: { next: null, steps: {}, visits: {} } }) as unknown as RunSummary;
const file = () => join(runDir, "run.json");
const temps = () => readdirSync(runDir).filter((f) => f.endsWith(".tmp"));

describe("saveRun is atomic", () => {
  it("a first save creates run.json", () => {
    saveRun(mk("running"));
    expect(JSON.parse(readFileSync(file(), "utf8")).status).toBe("running");
    expect(temps()).toEqual([]);
  });

  it("a full disk keeps the old run.json whole and leaves no temporary file", () => {
    saveRun(mk("running"));
    const before = readFileSync(file(), "utf8");
    disk.full = true;
    expect(() => saveRun(mk("cancelled"))).toThrow(/ENOSPC/);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(JSON.parse(before).status).toBe("running");
    expect(temps()).toEqual([]);
  });

  it("a full disk on a first save leaves no run.json and no temporary file", () => {
    disk.full = true;
    expect(() => saveRun(mk("running"))).toThrow(/ENOSPC/);
    expect(readdirSync(runDir)).toEqual([]);
  });

  it("a normal save replaces the content and loadRun reads it", () => {
    saveRun(mk("running"));
    saveRun(mk("cancelled"));
    expect(temps()).toEqual([]);
    expect(loadRun(root, "r1")?.status).toBe("cancelled");
  });

  it("keeps the mode of the old file", () => {
    saveRun(mk("running"));
    chmodSync(file(), 0o600);
    saveRun(mk("cancelled"));
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });
});
