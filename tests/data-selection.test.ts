// What a move or backup takes along (#1040): the groups, the selection file, the drain check and the sizes. Unit tests.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CATALOGUE, matchItem, type EntryType } from "../src/data/catalogue.js";
import { DRAIN_FILE_BYTES, drainState } from "../src/data/drain.js";
import {
  dataChoices, DEFAULT_SELECTION, groupOf, HISTORY_TYPES, parseSelection, readSelection, RUN_WORKSPACE_IDS, selectedSize, SelectionError, writeSelection,
  type Selection,
} from "../src/data/selection.js";
import { DRAINED, daysAgo, entry, inventory, NOW } from "./helpers/data-selection.js";

const select = (over: Partial<Omit<Selection, "history">> & { history?: Partial<Selection["history"]> } = {}): Selection =>
  ({ ...DEFAULT_SELECTION, ...over, history: { ...DEFAULT_SELECTION.history, ...over.history } });
const groupAt = (path: string, type: EntryType = "file") => groupOf(matchItem(path, type)!);

describe("the groups of the catalogue", () => {
  it("puts every item in a group", () => {
    for (const i of CATALOGUE) expect(["essential", "state", "history", "rebuildable", "never"], i.id).toContain(groupOf(i));
  });

  it("has everything the owner always takes in the essentials", () => {
    for (const path of ["config.yaml", "users.json", "repos.json", "repo-watchers.json", "autonomy.json", "refinements.json", "skills.lock.json", "data-selection.json"]) {
      expect(groupAt(path), path).toBe("essential");
    }
    expect(groupAt("policies", "dir")).toBe("essential");
  });

  it("makes the run workspaces and the caches rebuildable", () => {
    for (const id of RUN_WORKSPACE_IDS) expect(groupOf(CATALOGUE.find((i) => i.id === id)!), id).toBe("rebuildable");
    expect(groupAt("workspaces/team/runs/r1/workspace", "dir")).toBe("rebuildable");
    expect(groupAt("cache", "dir")).toBe("rebuildable");
  });

  it("never takes sign-ins, items of this computer, locks or temporary files", () => {
    for (const [path, type] of [
      ["runs/r1/home", "dir"], ["runs/r1/sign-in", "dir"], ["runs-archive/r1/home", "dir"], ["cli-session.json", "file"], ["codex-logins/a.json", "file"],
      ["users.json.tmp", "file"], ["config.yaml.tmp-1", "file"], ["a/b.json.tmp", "file"], ["a/.DS_Store", "file"], ["hooks/allow", "dir"],
    ] as [string, EntryType][]) expect(groupAt(path, type), path).toBe("never");
    for (const i of CATALOGUE) {
      if (i.kind === "lock" || /\.tmp($|-)/.test(i.path)) expect(groupOf(i), i.id).toBe("never");
      if (i.sensitivity === "secret") expect(groupOf(i), i.id).not.toBe("rebuildable");
    }
  });
});

describe("the sizes of a selection", () => {
  const rows: Record<string, [number, number]> = {
    "config.yaml": [1, 1], "users.json": [1, 2], "queue.json": [1, 10], "runs/*/workspace": [2, 1000], "cache": [1, 500],
    "cli-session.json": [1, 7000], "auth.lock": [1, 70000], "**/*.tmp": [1, 700000], "runs/*/home": [1, 9000],
  };
  const entries = ["runs/*", "audit.jsonl", "usage/usage-*.jsonl", "telemetry/events-*.jsonl", "digest/*-*-*.md", "monitor-log*.jsonl"]
    .flatMap((id, n) => [3, 20, 60, 200].map((days) => entry(id, days, 10 ** n)));
  const inv = inventory(rows, entries, { unknown: [{ path: "stray", type: "file", bytes: 5_000_000 }] });
  const choices = dataChoices(inv, { now: NOW, drain: DRAINED });
  const optionsOf = (type: string) => choices.history.find((h) => h.type === type)!.options;

  it("has the defaults of the issue", () => {
    expect(DEFAULT_SELECTION).toEqual({ version: 1, history: { runs: "90d", audit: "all", usage: "all", telemetry: "none", digests: "30d", findings: "30d" }, state: true, rebuildable: false });
  });

  it("takes by default the essentials, state and each history window, no telemetry, workspaces or caches", () => {
    // runs 3 of 4, audit and usage all, no telemetry, digests and findings 2 of 4; essentials 3 B, state 10 B
    expect(selectedSize(choices, DEFAULT_SELECTION)).toEqual({ count: 2 + 1 + 3 + 4 + 4 + 0 + 2 + 2, bytes: 3 + 10 + 3 + 40 + 400 + 20_000 + 200_000, warnings: [], stateIncluded: true });
  });

  it("gives every history type a count and size for each option", () => {
    expect(choices.history.map((h) => h.type)).toEqual(HISTORY_TYPES);
    for (const [n, type] of HISTORY_TYPES.entries()) {
      const o = optionsOf(type);
      expect([o.none, o["7d"], o["30d"], o["90d"], o.all], type).toEqual([0, 1, 2, 3, 4].map((count) => ({ count, bytes: count * 10 ** n })));
    }
  });

  it("counts a file with records on both sides of the cut by time, and says about", () => {
    const spanning = { id: "audit.jsonl", bytes: 1000, oldest: daysAgo(10), newest: daysAgo(0) };
    const future = entry("audit.jsonl", -2, 5);
    const c = dataChoices(inventory({}, [spanning, future]), { now: NOW, drain: DRAINED });
    const audit = c.history.find((h) => h.type === "audit")!.options;
    expect(audit["7d"]).toEqual({ count: 2, bytes: 705, estimated: true });
    expect(audit["30d"]).toEqual({ count: 2, bytes: 1005 });
    expect(audit.all).toEqual({ count: 2, bytes: 1005 });
    expect(selectedSize(c, select({ history: { audit: "7d" } })).estimated).toBe(true);
  });

  it.each([
    [{ queued: 1, running: 0, unknown: false }, "State is left out until the Foundry is drained: 1 queued, 0 running."],
    [{ queued: 0, running: 1, unknown: false }, "State is left out until the Foundry is drained: 0 queued, 1 running."],
    [{ queued: 0, running: 0, unknown: true }, "State is left out: it could not be checked whether the Foundry is drained."],
  ])("leaves state out while not drained: %o", (drain, warning) => {
    const c = dataChoices(inv, { now: NOW, drain: { ...drain, drained: false } });
    const on = selectedSize(c, select());
    const off = selectedSize(c, select({ state: false }));
    expect(on).toMatchObject({ bytes: off.bytes, count: off.count, stateIncluded: false, warnings: [warning] });
    expect(off.warnings).toEqual([]);
    expect(selectedSize(choices, select()).bytes - on.bytes).toBe(10);
  });

  it("adds the workspaces and caches when asked, with a warning that has their size", () => {
    const on = selectedSize(choices, select({ rebuildable: true }));
    expect(on.bytes - selectedSize(choices, select()).bytes).toBe(1500);
    expect(on.warnings).toEqual(["Run workspaces and caches are rebuilt by the Foundry; taking them adds 1.5 KB."]);
  });

  it("never counts items of this computer, locks, temporary files or unknown paths", () => {
    const all = select({ rebuildable: true, history: Object.fromEntries(HISTORY_TYPES.map((t) => [t, "all"])) });
    expect(selectedSize(choices, all).bytes).toBe(3 + 10 + 1500 + 4 * 111_111);
    expect(choices.never).toEqual({ count: 4, bytes: 786_000 });
    expect(choices.unknown).toEqual({ count: 1, bytes: 5_000_000 });
    expect(choices.redo.length).toBeGreaterThan(3);
  });

  it("passes on that the inventory is partial", () => {
    expect(choices.complete).toBe(true);
    expect(dataChoices(inventory({}, [], { complete: false }), { now: NOW, drain: DRAINED }).complete).toBe(false);
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "data-selection-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

describe("the selection file", () => {
  it("accepts the default and fills what is missing", () => {
    expect(parseSelection(structuredClone(DEFAULT_SELECTION))).toEqual(DEFAULT_SELECTION);
    expect(parseSelection({ version: 1 })).toEqual(DEFAULT_SELECTION);
    expect(parseSelection({ version: 1, history: { telemetry: "7d" }, state: false })).toEqual(select({ state: false, history: { telemetry: "7d" } }));
  });

  it.each([
    [null, "a selection must be a JSON object"], [[], "a selection must be a JSON object"], [{}, '"version" must be 1'], [{ version: 2 }, '"version" must be 1'],
    [{ version: 1, machine: true }, 'unknown key "machine"'], [{ version: 1, essentials: false }, "essentials are always included"],
    [{ version: 1, other: 1 }, 'unknown key "other"'], [{ version: 1, history: [] }, '"history" must be'], [{ version: 1, history: { logs: "all" } }, 'unknown history type "logs"'],
    [{ version: 1, history: { runs: "14d" } }, "must be one of none, 7d, 30d, 90d, all"], [{ version: 1, state: "yes" }, '"state" must be true or false'],
    [{ version: 1, rebuildable: null }, '"rebuildable" must be true or false'], [JSON.parse('{"version":1,"__proto__":{}}'), 'unknown key "__proto__"'],
  ])("refuses %j", (value, message) => {
    expect(() => parseSelection(value)).toThrow(SelectionError);
    expect(() => parseSelection(value)).toThrow(message);
  });

  it("round-trips through a file and leaves no temporary file", () => {
    const file = join(dir, "sub", "s.json");
    writeSelection(file, select({ rebuildable: true }));
    expect(readSelection(file)).toEqual(select({ rebuildable: true }));
    expect(readdirSync(join(dir, "sub"))).toEqual(["s.json"]);
  });

  it("is undefined when missing, and refuses a large file, bad JSON and a folder without naming a path", () => {
    expect(readSelection(join(dir, "none.json"))).toBeUndefined();
    put("big.json", `{"version":1}${" ".repeat(64 * 1024)}`);
    put("bad.json", "{ not json");
    for (const [name, message] of [["big.json", "larger than 64 KB"], ["bad.json", "not valid JSON"], [".", "it is not a file"]] as const) {
      expect(() => readSelection(join(dir, name)), name).toThrow(message);
      try {
        readSelection(join(dir, name));
      } catch (e) {
        expect((e as Error).message).not.toContain(dir);
      }
    }
  });
});

describe("the drain check", () => {
  const run = (rel: string, record: object) => put(`${rel}/run.json`, JSON.stringify(record));
  /** A pid that no process has: above the largest pid of macOS and Linux. */
  const GONE = 2 ** 30;

  it("is drained for an empty folder, an empty queue and finished runs", async () => {
    expect(await drainState(join(dir, "missing"))).toEqual(DRAINED);
    put("queue.json", "[]");
    run("runs/r1", { status: "succeeded" });
    mkdirSync(join(dir, "runs", "no-record"));
    expect(await drainState(dir)).toEqual(DRAINED);
  });

  it("counts queued jobs, and running runs in every runs folder", async () => {
    put("queue.json", JSON.stringify([{ runId: "a" }, { runId: "b" }]));
    run("runs/r1", { status: "running", pid: process.pid });
    run("workspaces/x/runs/r2", { status: "running", pid: process.pid });
    run("runs/r3", { status: "running" }); // no pid recorded: it may be alive
    expect(await drainState(dir)).toEqual({ queued: 2, running: 3, drained: false, unknown: false });
  });

  it("checks the runs folder the server uses (--runs-dir), and the workspaces beside it", async () => {
    put("queue.json", "[]");
    run("elsewhere/runs/r1", { status: "running", pid: process.pid });
    run("elsewhere/workspaces/x/runs/r2", { status: "running", pid: process.pid });
    expect(await drainState(dir, { runsDir: join(dir, "elsewhere", "runs") })).toEqual({ queued: 0, running: 2, drained: false, unknown: false });
    // the default folder is not the one the server uses: its running run is not seen
    run("runs/r3", { status: "running", pid: process.pid });
    expect(await drainState(dir, { runsDir: join(dir, "elsewhere", "runs") })).toMatchObject({ running: 2 });
    expect(await drainState(dir)).toMatchObject({ running: 1 });
  });

  it("does not count a running record of a process that is gone", async () => {
    run("runs/r1", { status: "running", pid: GONE });
    expect(await drainState(dir)).toEqual(DRAINED);
  });

  it.each([
    ["a queue file that is not JSON", () => put("queue.json", "{")],
    ["a queue file that is not a list", () => put("queue.json", "{}")],
    ["a run record that is not JSON", () => put("runs/r1/run.json", "{")],
    ["a run record that is too large", () => put("runs/r1/run.json", `{}${" ".repeat(DRAIN_FILE_BYTES)}`)],
    ["a workspace that is a link", () => (mkdirSync(join(dir, "workspaces")), symlinkSync(tmpdir(), join(dir, "workspaces", "x")))],
    ["a workspace runs folder that is a file", () => put("workspaces/x/runs", "x")],
  ])("is unknown, so not drained, with %s", async (_name, make) => {
    make();
    expect(await drainState(dir)).toMatchObject({ drained: false, unknown: true });
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0).each(["runs", "workspaces", "workspaces/x"])("is unknown when %s cannot be read", async (rel) => {
    mkdirSync(join(dir, "workspaces", "x", "runs"), { recursive: true });
    mkdirSync(join(dir, "runs"));
    chmodSync(join(dir, rel), 0o000);
    try {
      expect(await drainState(dir)).toMatchObject({ drained: false, unknown: true });
    } finally {
      chmodSync(join(dir, rel), 0o700);
    }
  });
});
