import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { saveRun, type RunSummary } from "../src/engine/state.js";

// The real `scf size` command line (dist/cli.js) against a real config.yaml and saved runs: the wiring of arguments, config and exit codes (#2090).
// test-budget: about 14 real processes (about 1 s each, the CLI loads many modules); only a spawned process shows the wiring and exit codes.

const CONFIG = "concurrency: 3\nsize:\n  small_files: 10\n  small_lines: 500\n";

function plant(home: string, runId: string, startedAt: string, plan: string | undefined, vars: Record<string, string> = {}): void {
  const runDir = join(home, "runs", runId);
  mkdirSync(runDir, { recursive: true });
  const history = plan === undefined ? [] : [{ id: "plan", type: "claude", visit: 1, ok: true, output: plan }];
  saveRun({
    runId, flow: "issue-gitflow", task: "t", vars: { github_repo: "acme/app", ...vars }, repo: "/x", status: "succeeded", source: "ui",
    runDir, startedAt, totalCostUsd: 0, flowDef: { name: "issue-gitflow", steps: [] }, state: { next: null, steps: {}, visits: {} }, history,
  } as RunSummary);
}

function withHome(config: string | undefined, body: (home: string, scf: (...args: string[]) => ReturnType<typeof spawnSync<string>>) => void): void {
  const home = mkdtempSync(join(tmpdir(), "scf-size-cli-"));
  try {
    if (config !== undefined) writeFileSync(join(home, "config.yaml"), config);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
    const scf = (...args: string[]) =>
      spawnSync(process.execPath, [resolve("dist/cli.js"), "size", ...args], {
        encoding: "utf8", timeout: 20_000, cwd: home, env: { ...env, HOME: home, FACTORY_HOME: home, SCF_HOME: home },
      });
    body(home, scf);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const runs = (home: string) => ["--runs-dir", join(home, "runs")];

describe("scf size (the built command line)", () => {
  it("reads saved runs by issue number and run id, with the limits of config.yaml", () => {
    withHome(CONFIG, (home, scf) => {
      plant(home, "r-old", "2026-12-01T10:00:00.000Z", "SIZE: 1 files, 10 lines", { issue: "7" });
      plant(home, "r-new", "2026-12-02T10:00:00.000Z", "SIZE: 9 files, 300 lines", { issue: "7" });
      plant(home, "r-own", "2026-12-03T10:00:00.000Z", "SIZE: 6 files, 10 lines", { issue: "8", max_files: "5" });
      const byIssue = scf("7", ...runs(home));
      expect(byIssue.status).toBe(0);
      expect(byIssue.stdout).toMatch(/^small — 9 files, 300 lines \(limits: small 10\/500,/);
      const byId = scf("r-new", "--json", ...runs(home));
      expect(byId.status).toBe(0);
      const j = JSON.parse(byId.stdout) as { size: string; source: string; limits: { small: { files: number; lines: number } } };
      expect([j.size, j.source, j.limits.small]).toEqual(["small", "run r-new", { files: 10, lines: 500 }]);
      const own = scf("r-own", ...runs(home));
      expect([own.status, own.stdout.split(" ")[0]]).toEqual([0, "split"]);
    });
  });

  it("exits 2 for a run without a plan", () => {
    withHome(CONFIG, (home, scf) => {
      plant(home, "r-empty", "2026-12-01T10:00:00.000Z", undefined);
      const r = scf("r-empty", ...runs(home));
      expect([r.status, r.stdout.trim()]).toEqual([2, "unknown — no plan yet"]);
    });
  });

  it("exits 1 with an error for a damaged run, a plan file over 1 MB and an invalid size setting", () => {
    withHome(CONFIG, (home, scf) => {
      mkdirSync(join(home, "runs", "r-bad"), { recursive: true });
      writeFileSync(join(home, "runs", "r-bad", "run.json"), "{ not json");
      const bad = scf("7", ...runs(home));
      expect([bad.status, bad.stderr.startsWith("error:"), bad.stdout]).toEqual([1, true, ""]);
      writeFileSync(join(home, "big.md"), "x".repeat(1_000_001));
      const big = scf(join(home, "big.md"), ...runs(home));
      expect([big.status, big.stderr.startsWith("error:"), big.stdout]).toEqual([1, true, ""]);
    });
    withHome("size: {small_files: 0}\n", (home, scf) => {
      writeFileSync(join(home, "plan.md"), "SIZE: 1 files, 1 lines");
      const r = scf(join(home, "plan.md"), ...runs(home));
      expect([r.status, r.stderr.startsWith("error:"), r.stderr.includes("invalid config"), r.stdout]).toEqual([1, true, true, ""]);
    });
  });

  it("exits 1 for a usage error, and for options or words that scf size downgrade does not take", () => {
    withHome(CONFIG, (home, scf) => {
      const none = scf();
      expect([none.status, none.stderr.includes("usage: scf size")]).toEqual([1, true]);
      for (const args of [["downgrade", "extra"], ["downgrade", "--json"], ["downgrade", ...runs(home)]]) {
        const r = scf(...args);
        expect([args.join(" "), r.status, r.stderr.includes("usage: scf size downgrade")]).toEqual([args.join(" "), 1, true]);
        expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(CONFIG);
      }
    });
  });

  it("scf size downgrade takes size out of config.yaml and is a no-op the second time", () => {
    withHome(CONFIG, (home, scf) => {
      writeFileSync(join(home, "plan.md"), "SIZE: 9 files, 300 lines");
      const first = scf("downgrade");
      expect([first.status, first.stderr]).toEqual([0, ""]);
      expect(first.stdout).toContain('{"small_files":10,"small_lines":500}');
      const after = readFileSync(join(home, "config.yaml"), "utf8");
      expect(after).not.toMatch(/^size:/m);
      expect(after).toContain("concurrency: 3");
      expect(after.trimEnd().split("\n").at(-1)).toBe('# size: {"small_files":10,"small_lines":500}');
      const view = scf(join(home, "plan.md"));
      expect(view.stdout).toContain("limits: small 3/150");
      const second = scf("downgrade");
      expect([second.status, second.stdout.includes("nothing was changed")]).toEqual([0, true]);
      expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(after);
    });
  });
});
