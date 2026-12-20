import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { analystCommand } from "../src/analyst/cli.js";
import { compareModels, comparisonLines, median, parseSince, percentile } from "../src/analyst/compare.js";
import type { RunSummary } from "../src/engine/state.js";

const NOW = new Date("2026-10-12T12:00:00Z");
const SINCE = "2026-10-01T00:00:00.000Z";
const CLOUD = "claude:anthropic:claude-sonnet-5-5";
const LOCAL = "codex:lmstudio:qwen3-coder";
const SWITCH = { from: LOCAL, to: CLOUD, why: "ran out of time", rule: 1 };

type Shape = Record<string, unknown>;

function run(steps: Shape[], o: { elseRecording?: 1; daysAgo?: number } = { elseRecording: 1 }): RunSummary {
  const at = new Date(NOW.getTime() - (o.daysAgo ?? 1) * 86_400_000).toISOString();
  const history = steps.map((s) => ({ type: "claude", visit: 1, ok: true, output: "", startedAt: at, durationMs: 60_000, logFile: "", agent: CLOUD, ...s }));
  return { runId: "r", flow: "issue-gitflow", history, ...(o.elseRecording ? { elseRecording: 1 } : {}) } as unknown as RunSummary;
}

const compare = (runs: RunSummary[]) => compareModels(runs, { since: SINCE, now: NOW });
const rowOf = (runs: RunSummary[], step = "implement") => compare(runs).rows.find((r) => r.step === step)!;

describe("compareModels", () => {
  it("counts per flow, step and model, with median and 90th percentile", () => {
    const runs = Array.from({ length: 10 }, (_, i) => run([{ id: "implement", durationMs: (10 - i) * 60_000, ok: i !== 0 }]));
    const c = compare([...runs, run([{ id: "implement", agent: LOCAL, ok: false }])]);
    expect([c.since, c.to, c.runs, c.unreadable]).toEqual([SINCE, NOW.toISOString(), 11, 0]);
    expect(c.rows.map((r) => r.model)).toEqual([CLOUD, LOCAL]);
    expect(c.rows[0]).toEqual({
      flow: "issue-gitflow", step: "implement", model: CLOUD, ran: 10, stopped: 0,
      failed: { count: 1, of: 10, share: 0.1 }, repaired: { count: 0, of: 9, share: 0 },
      medianMs: 330_000, p90Ms: 540_000, elseTookOver: { count: 0, of: 10, share: 0 }, elseModels: [],
    });
    expect(c.rows[1]!.failed).toEqual({ count: 1, of: 1, share: 1 });
  });

  it("counts a fix step as the next agent step as a repair, for successful visits only", () => {
    const runs = [
      run([{ id: "implement" }, { id: "test", type: "shell" }, { id: "fix_tests" }]),
      run([{ id: "implement" }, { id: "review_1" }]),
      run([{ id: "implement", ok: false }, { id: "fix_tests" }]),
    ];
    expect(rowOf(runs).repaired).toEqual({ count: 1, of: 2, share: 0.5 });
  });

  it("leaves stopped visits out of the failure share", () => {
    const r = rowOf([run([{ id: "implement", ok: false, limited: true }]), run([{ id: "implement", ok: false, accessFailed: true }]), run([{ id: "implement" }])]);
    expect([r.ran, r.stopped, r.failed]).toEqual([3, 2, { count: 0, of: 1, share: 0 }]);
  });

  it("counts a visit where else took over for the model it started on, marked run or not", () => {
    for (const marked of [1, undefined] as const) {
      const c = compare([run([{ id: "implement", switched: SWITCH }], { elseRecording: marked })]);
      expect(c.rows).toHaveLength(1);
      expect(c.rows[0]).toMatchObject({ model: LOCAL, ran: 1, elseTookOver: { count: 1, of: 1, share: 1 }, elseModels: [CLOUD] });
    }
  });

  it("counts a visit that a restart cut in two once", () => {
    const r = rowOf([run([{ id: "implement", ok: false, switched: SWITCH }, { id: "implement", switched: SWITCH, continuesSwitch: true }])]);
    expect([r.ran, r.failed.count, r.elseTookOver, r.medianMs]).toEqual([1, 0, { count: 1, of: 1, share: 1 }, 120_000]);
  });

  it("shows what was not recorded as unknown, not as zero", () => {
    const old = run([{ id: "implement", agent: undefined, durationMs: undefined }], {});
    expect(rowOf([old])).toMatchObject({ model: null, medianMs: null, p90Ms: null, elseTookOver: { count: null, of: 0, share: null } });
    const mixed = rowOf([run([{ id: "implement" }], {}), run([{ id: "implement" }])]);
    expect(mixed.elseTookOver).toEqual({ count: 0, of: 1, share: 0 });
  });

  it("reads old or damaged records without errors and makes up no figures", () => {
    const broken = { flow: "issue-gitflow" } as unknown as RunSummary;
    const nulls = { flow: "issue-gitflow", history: [null, 3, "x"] } as unknown as RunSummary;
    const damaged = run([{ id: "implement", ok: undefined, durationMs: "x", switched: "yes" }, { id: 7 }, { id: "implement", startedAt: undefined }]);
    const c = compare([broken, nulls, damaged]);
    expect([c.runs, c.rows.length]).toEqual([1, 1]);
    expect(c.rows[0]).toMatchObject({ ran: 1, medianMs: null, failed: { count: null, of: 0 }, repaired: { of: 0 }, elseTookOver: { count: null, of: 0 } });
    expect(rowOf([run([{ id: "implement" }, { id: undefined }])]).repaired).toEqual({ count: null, of: 0, share: null });
  });

  it("leaves out old records, other step types and held steps", () => {
    const c = compare([
      run([{ id: "plan" }], { daysAgo: 30 }),
      run([{ id: "a", type: "shell" }, { id: "b", type: "approval" }, { id: "c", type: "flow" }, { id: "d", held: ["x"] }]),
      run([{ id: "implement" }]),
    ]);
    expect([c.runs, c.rows.map((r) => r.step)]).toEqual([1, ["implement"]]);
  });

  it("holds no task, output or error text", () => {
    const r = { ...run([{ id: "implement", ok: false, output: "SECRET-OUT", error: "SECRET-ERR" }]), task: "SECRET-TASK" };
    const c = compare([r]);
    expect(c.rows).toHaveLength(1);
    expect(JSON.stringify(c) + comparisonLines(c).join("\n")).not.toMatch(/SECRET/);
  });
});

describe("parseSince and percentile", () => {
  it("reads a date as UTC midnight and defaults to 14 days ago", () => {
    expect(parseSince("2026-12-01", NOW)).toBe("2026-12-01T00:00:00.000Z");
    expect(parseSince(undefined, NOW)).toBe("2026-09-28T12:00:00.000Z");
  });

  it.each(["2026-02-30", "2026-13-01", "yesterday", "2026-1-1", ""])("refuses %j", (v) => {
    expect(() => parseSince(v, NOW)).toThrow(/YYYY-MM-DD/);
  });

  it("takes the nearest rank", () => {
    expect([percentile([], 0.5), percentile([5], 0.5), percentile([5], 0.9)]).toEqual([null, 5, 5]);
  });

  it("takes the mean of the two middle values for an even count", () => {
    expect([median([]), median([5]), median([1, 2, 9]), median([1, 2, 3, 10])]).toEqual([null, 5, 2, 2.5]);
  });
});

describe("comparisonLines", () => {
  it("writes shares, times and unknown values", () => {
    const runs = [
      ...Array.from({ length: 9 }, (_, i) => run([{ id: "implement", ok: i > 1, durationMs: 45_000 }])),
      run([{ id: "plan", durationMs: 246_000 }]),
      run([{ id: "docs", agent: "a|b\nc", durationMs: undefined }], {}),
    ];
    const lines = comparisonLines(compare(runs));
    expect(lines[0]).toBe("Steps per model since 2026-10-01: 11 runs");
    expect(lines.find((l) => l.includes("/ implement"))).toContain("2 of 9 (22%) | 0 of 7 (0%) | 45 s | 45 s");
    expect(lines.find((l) => l.includes("/ plan"))).toContain("4.1 min");
    expect(lines.find((l) => l.includes("/ docs"))).toBe("issue-gitflow / docs | a\\|b c | 1 | 0 of 1 (0%) | 0 of 1 (0%) | unknown | unknown | unknown");
  });

  it("says when there is nothing, and how many run files could not be read", () => {
    expect(comparisonLines(compareModels([], { since: SINCE, now: NOW, unreadable: 1 }))).toEqual(["no agent steps since 2026-10-01", "1 run files could not be read"]);
  });
});

describe("scf analyst compare", () => {
  let tmp = "";
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });
  const save = (dir: string, id: string, content: string) => {
    mkdirSync(join(dir, id), { recursive: true });
    writeFileSync(join(dir, id, "run.json"), content);
  };
  const stored = (step: string) => JSON.stringify(run([{ id: step }]));

  it("reads main, workspace and archived runs, each id once, and counts broken files", async () => {
    tmp = mkdtempSync(join(tmpdir(), "scf-compare-"));
    vi.stubEnv("FACTORY_HOME", tmp);
    save(join(tmp, "runs"), "r1", stored("main"));
    save(join(tmp, "runs"), "r2", "{");
    const json = async () => {
      const out: string[] = [];
      expect(await analystCommand(["compare"], { cliPath: "x", since: "2000-01-01", json: true }, (l) => out.push(l))).toBe(0);
      return JSON.parse(out.join("\n")) as { unreadable: number; rows: { step: string; ran: number }[] };
    };
    // no archive folder yet
    expect(await json()).toMatchObject({ unreadable: 1, rows: [{ step: "main", ran: 1 }] });
    save(join(tmp, "workspaces", "team", "runs"), "r3", stored("team"));
    save(join(tmp, "runs-archive"), "r4", stored("archived"));
    save(join(tmp, "runs-archive"), "r1", stored("duplicate"));
    expect((await json()).rows.map((r) => [r.step, r.ran])).toEqual([["archived", 1], ["main", 1], ["team", 1]]);
  });

  it("refuses a bad date, and its options on another subcommand", async () => {
    await expect(analystCommand(["compare"], { cliPath: "x", since: "2026-13-01" }, () => {})).rejects.toThrow(/usage: scf analyst/);
    await expect(analystCommand(["report"], { cliPath: "x", json: true }, () => {})).rejects.toThrow(/usage: scf analyst/);
  });

  // one real process: only it shows that the start of the command line moves no data folder
  it("reads an old data folder without moving or writing it", () => {
    tmp = mkdtempSync(join(tmpdir(), "scf-compare-home-"));
    const old = join(tmp, ".claude-factory");
    save(join(old, "runs"), "r1", stored("implement"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
    const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "analyst", "compare", "--since", "2000-01-01", "--json"], {
      encoding: "utf8", timeout: 15_000, cwd: tmp, env: { ...env, HOME: tmp },
    });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(JSON.parse(r.stdout)).toMatchObject({ rows: [{ step: "implement", ran: 1 }] });
    expect(existsSync(join(tmp, ".spaghetti-code-foundry"))).toBe(false);
    expect(readdirSync(old, { recursive: true }).map(String).sort((a, b) => a.localeCompare(b))).toEqual(["runs", join("runs", "r1"), join("runs", "r1", "run.json")]);
  });
});
