// What the engine does with the dependency folders of a run container (#1573). Unit tests: no Docker, git or npm process.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { DependencyFolder } from "../src/containers/deps-volume.js";
import { HeavySlots } from "../src/containers/heavy-steps.js";
import type { StepContainer } from "../src/containers/run-steps.js";
import { RESTORE_TRIES, collectDeps, depsBeforeStep, noteContainerDeps, type DepsEngine, type DepsIo } from "../src/engine/run-deps.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scf-run-deps-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

interface World {
  engine: DepsEngine;
  io: DepsIo;
  ws: string;
  replaced: DependencyFolder[][];
  installs: string[];
  logs: string[];
  /** The exit code of each install; 0 when the list is empty. */
  codes: number[];
  /** The record as it was at every save. */
  saved: string[];
}

/** A run folder with a checkout that qualifies, and an engine with fake git, npm and container. */
function world(record: DepsEngine["summary"]["containerDeps"] = { supported: true, mounted: [], filled: [] }): World {
  const runDir = join(root, `r${n++}`);
  const ws = join(runDir, "workspace");
  mkdirSync(join(ws, ".git"), { recursive: true });
  mkdirSync(join(runDir, "container", "results"), { recursive: true });
  for (const f of ["package.json", "package-lock.json"]) writeFileSync(join(ws, f), "{}");
  const w: World = { ws, replaced: [], installs: [], logs: [], codes: [], saved: [] } as unknown as World;
  w.engine = {
    summary: { runDir, ...(record ? { containerDeps: record } : {}) },
    config: { containers: { heavy_steps: 1 } },
    container: {} as StepContainer,
    log: (l) => w.logs.push(l),
    save: () => w.saved.push(JSON.stringify(w.engine.summary.containerDeps)),
    replaceContainer: async (folders) => {
      w.replaced.push(folders);
      noteContainerDeps(w.engine.summary, folders, folders);
    },
  };
  w.io = {
    // ls-files says nothing, check-ignore says "ignored"
    git: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: "", timedOut: false, tooLarge: false }),
    command: async (_c, program, args) => {
      w.installs.push([program, ...args].join(" "));
      return { code: w.codes.shift() ?? 0, stderr: "", timedOut: false };
    },
    slots: new HeavySlots(),
    limitMs: 10_000,
  };
  return w;
}
const shell = { type: "shell" as const };
const agent = { type: "claude" as const };
const run = (w: World, step = shell) => depsBeforeStep(w.engine, step, w.io);
/** A record of a new container that still has to install the workspace. */
const pending = () => ({ supported: true, mounted: ["node_modules" as const], filled: ["node_modules" as const], pending: ["node_modules" as const] });

describe("the replacement of the container", () => {
  it("replaces it once when a checkout qualifies", async () => {
    const w = world();
    expect(await run(w)).toBeUndefined();
    expect(await run(w)).toBeUndefined();
    expect(w.replaced).toEqual([["node_modules"]]);
    expect(existsSync(join(w.ws, "node_modules"))).toBe(true);
    expect(w.installs).toEqual([]);
  });

  it.each([
    ["the image has no volumes", (w: World) => (w.engine.summary.containerDeps!.supported = false)],
    ["a parallel step runs", (w: World) => (w.engine.parallel = 1)],
    ["a step kept through a restart waits", (w: World) => (w.engine.summary.containerStep = { requestId: "a".repeat(32), stepId: "s", stdoutBytes: 0, stderrBytes: 0 })],
    ["git tracks files there", (w: World) => (w.io.git = async () => ({ code: 0, stdout: Buffer.from("node_modules/a\0"), stderr: "", timedOut: false, tooLarge: false }))],
  ])("does not replace it when %s", async (_what, change) => {
    const w = world();
    change(w);
    expect(await run(w)).toBeUndefined();
    expect(w.replaced).toEqual([]);
  });

  it("says once why a checkout stays on the shared folder", async () => {
    const w = world();
    rmSync(join(w.ws, "package-lock.json"));
    await run(w);
    await run(w);
    expect(w.logs.filter((l) => l.includes("no lockfile"))).toHaveLength(1);
    writeFileSync(join(w.ws, "package-lock.json"), "{}");
    await run(w);
    expect(w.replaced).toHaveLength(1);
  });

  it("fails the run when the replacement fails, also before an agent step", async () => {
    const w = world();
    w.engine.replaceContainer = async () => {
      throw new Error("could not be replaced");
    };
    expect(await run(w, agent as never)).toBe("could not be replaced");
  });
});

describe("the install in a new container", () => {
  it("installs a pending folder and clears it only after a success", async () => {
    const w = world(pending());
    w.codes = [1, 0];
    expect(await run(w)).toBeUndefined();
    expect(w.installs).toEqual(["npm ci", "npm ci"]);
    expect(w.engine.summary.containerDeps?.pending).toBeUndefined();
    expect(w.io.slots.inUse()).toBe(0);
  });

  it("fails before a shell or parallel step after all tries, keeps it pending, and lets an agent step run", async () => {
    const w = world(pending());
    w.codes = Array<number>(RESTORE_TRIES * 3).fill(1);
    expect(await run(w)).toMatch(/could not be installed again.*exit code 1.*resume/);
    expect(w.installs).toHaveLength(RESTORE_TRIES);
    expect(await run(w, agent as never)).toBeUndefined();
    expect(await run(w, { type: "parallel" } as never)).toBeDefined();
    expect(w.engine.summary.containerDeps?.pending).toEqual(["node_modules"]);
  });

  it("fails closed when the image lost its volumes while a folder still owes its install, and keeps the folder owed", async () => {
    const w = world(pending());
    noteContainerDeps(w.engine.summary, ["node_modules"], undefined);
    expect(w.engine.summary.containerDeps).toMatchObject({ supported: false, pending: ["node_modules"] });
    expect(await run(w)).toMatch(/no dependency volumes any more/);
    expect(w.engine.summary.containerDeps?.pending).toEqual(["node_modules"]);
    expect(w.installs).toEqual([]);
  });

  it("says once that the lockfile is gone, and drops the record so a resume goes on", async () => {
    const w = world(pending());
    rmSync(join(w.ws, "package-lock.json"));
    expect(await run(w)).toMatch(/lockfile is gone/);
    expect(w.engine.summary.containerDeps).toEqual({ supported: true, mounted: [], filled: [] });
    expect(await run(w)).toBeUndefined();
    expect(w.installs).toEqual([]);
  });

  it("counts the wait for a heavy-step place in the time limit, and leaves the place alone", async () => {
    const w = world(pending());
    const held = w.io.slots.takeNow();
    w.engine.config.containers.heavy_steps = 1;
    w.io.limitMs = 30;
    expect(await run(w)).toMatch(/no place for heavy steps/);
    expect(w.installs).toEqual([]);
    expect(w.io.slots.waiting()).toBe(0);
    held.release();
    expect(w.io.slots.inUse()).toBe(0);
  });
});

describe("the record of a run", () => {
  const report = (w: World) => join(w.engine.summary.runDir, "container", "results", `deps-${"a".repeat(32)}.json`);

  it("takes a report that was left behind, saves, then removes it", () => {
    const w = world({ supported: true, mounted: ["node_modules"], filled: [] });
    writeFileSync(report(w), JSON.stringify({ filled: ["node_modules", "repo/node_modules"] }));
    let thereAtSave = false;
    w.engine.save = () => (thereAtSave = existsSync(report(w)));
    collectDeps(w.engine);
    expect(thereAtSave).toBe(true);
    expect(existsSync(report(w))).toBe(false);
    // only a folder that is a volume is installed again later
    expect(w.engine.summary.containerDeps?.filled).toEqual(["node_modules"]);
    noteContainerDeps(w.engine.summary, ["node_modules"], ["node_modules"]);
    expect(w.engine.summary.containerDeps?.pending).toEqual(["node_modules"]);
  });

  it("keeps the report when the record cannot be saved", () => {
    const w = world({ supported: true, mounted: ["node_modules"], filled: [] });
    writeFileSync(report(w), JSON.stringify({ filled: ["node_modules"] }));
    w.engine.save = () => {
      throw new Error("disk full");
    };
    expect(() => collectDeps(w.engine)).toThrow("disk full");
    expect(existsSync(report(w))).toBe(true);
  });

  it("records an image without volumes", () => {
    const w = world();
    noteContainerDeps(w.engine.summary, [], undefined);
    expect(w.engine.summary.containerDeps).toEqual({ supported: false, mounted: [], filled: [] });
  });
});
