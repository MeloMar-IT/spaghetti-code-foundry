// test-budget: about 50 s alone, but the cases are pure checks (no process, no git). The time is the transform of the imported config and
// watcher modules on a cold cache, which the import of every case shares; the file has no slow case of its own.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript tool, no types
import { commandReading } from "../tools/test-command.mjs";
import { WatcherSchema } from "../src/config.js";
import type { VarInfo } from "../src/flow/schema.js";
import { intervalProblem, parseInterval } from "../src/queue/interval.js";
import { loadWatcherFlow } from "../src/queue/watcher.js";
import { RepoWatcherError } from "../src/repos/watchers.js";
import { changedWatcherProblems, problemText, problemsSummary, validateWatcherSettings } from "../src/repos/watcher-settings.js";
import { guardedWatchers } from "../src/server/api-repos.js";
import { HttpError } from "../src/server/http.js";

const file = (w: unknown, opts = {}) => validateWatcherSettings(w, "file", opts);
const repo = (w: unknown, opts = {}) => validateWatcherSettings(w, "repo", opts);
const problems = (r: { ok: boolean; problems?: { path: string; message: string }[] }) => (r.ok ? [] : r.problems!);
const base = { id: "w", github_repo: "acme/app" };

describe("validateWatcherSettings", () => {
  it("accepts good settings and gives the parsed watcher", () => {
    const r = file(base);
    expect(r.ok && r.watcher.every).toBe("5m");
    const q = repo({ id: "w" });
    expect(q.ok && q.watcher.max_per_tick).toBe(1);
  });

  it("says a wrong type in plain words for every option, never in the words of the schema", () => {
    const keys = ["id", "enabled", "source", "flow", "label", "every", "max_per_tick", "priority_labels", "vars", "task", "branch", "exclude_labels", "status_labels", "wait_for_dependencies",
      "dependency_done_labels", "precheck_flow", "auto_defaults", "remove_on_done", "comment_on_failure", "restart_on_environment_failure", "status_comment", "pause_while_pr_open", "one_at_a_time",
      "at", "timezone", "release_build", "reference_repos", "reference_private_ok", "connectors"];
    for (const key of keys) {
      const ps = problems(repo({ id: "w", [key]: [[]] }));
      expect(ps.length, key).toBeGreaterThan(0);
      expect(ps.some((p) => p.path.startsWith(key)), key).toBe(true);
      for (const p of ps) expect(p.message, key).not.toMatch(/Invalid|expected|received/);
    }
    const f = problems(file({ id: "w", github_repo: [[]], owner: [[]], label: [[]] }));
    expect(f.map((p) => p.path)).toEqual(expect.arrayContaining(["github_repo", "owner", "label"]));
  });

  const long = (n: number) => "x".repeat(n);
  const cases: [string, Record<string, unknown>, string, RegExp][] = [
    ["every", { every: "5x" }, "every", /invalid interval "5x".*30s/],
    ["every too short", { every: "5s" }, "every", /at least 10s/],
    ["every too long", { every: "24d" }, "every", /at most 23 days/],
    ["max zero", { max_per_tick: 0 }, "max_per_tick", /more than 0.*whole number of 1 or more/],
    ["max fraction", { max_per_tick: 1.5 }, "max_per_tick", /whole number/],
    ["max text", { max_per_tick: "abc" }, "max_per_tick", /must be a number.*1 or more/],
    ["task too long", { source: "schedule", task: long(5001) }, "task", /at most 5000 characters/],
    ["time", { at: "25:00" }, "at", /HH:MM/],
    ["branch", { branch: "a b" }, "branch", /letters/],
    ["time zone", { timezone: "Mars/Base" }, "timezone", /Europe\/Berlin/],
    ["too many references", { reference_repos: Array.from({ length: 11 }, (_, i) => `a/b${i}`) }, "reference_repos", /at most 10 entries/],
    ["reference name", { reference_repos: ["x"] }, "reference_repos.0", /owner\/name/],
    ["status label twice", { status_labels: { queued: "factory:done" } }, "status_labels.queued", /differ/],
    ["unknown status", { status_labels: { nope: "x" } }, "", /unknown option: nope/],
    ["schedule without task", { source: "schedule" }, "task", /needs a task/],
    ["release build on issues", { release_build: true }, "release_build", /schedule/],
    ["id", { id: "bad id" }, "id", /letters, digits/],
    ["unknown key", { nope: 1 }, "", /^unknown option: nope$/],
    ["repository name", { github_repo: "x" }, "github_repo", /owner\/name/],
    ["a source", { source: "other" }, "source", /one of: .*issues/],
  ];
  it.each(cases)("%s", (_name, patch, path, message) => {
    const ps = problems(file({ ...base, ...patch }));
    const p = ps.find((x) => x.path === path);
    expect(p, JSON.stringify(ps)).toBeDefined();
    expect(p!.message).toMatch(message);
  });

  it("tells a missing value from a wrong one", () => {
    expect(problems(file({ github_repo: "a/b" }))).toEqual([{ path: "id", message: "is missing" }]);
    expect(problems(file({ id: 5, github_repo: "a/b" }))[0]!.message).toBe("must be text");
  });

  it("is strict about the input", () => {
    for (const x of ["x", [], null, 3]) expect(problems(file(x))).toEqual([{ path: "", message: "the watcher must be an object" }]);
    expect(problems(repo({ id: "w", github_repo: "a/b" }))[0]).toMatchObject({ path: "github_repo", message: expect.stringMatching(/does not set github_repo/) });
    expect(problems(file({ id: "m", source: "monitor", github_repo: "a/b" })).map((p) => p.message)).toContain("a monitor does not use this");
  });

  it("gives every problem, also when a schema problem comes with a wrong interval", () => {
    const ps = problems(repo({ id: "w", every: "5x", max_per_tick: 0 }));
    expect(ps.map((p) => p.path)).toEqual(["max_per_tick", "every"]);
    expect(problemsSummary(ps)).toBe(`${problemText(ps[0]!)} (and 1 more)`);
    expect(problemsSummary([ps[1]!])).toBe(problemText(ps[1]!));
  });

  const info: Record<string, VarInfo> = {
    risk: { kind: "number", min: 0, max: 100 },
    approve: { kind: "yes_no" },
    mode: { kind: "choice", choices: ["fast", "safe"] },
    run_id: { kind: "text", set_by_run: true },
  };
  const describe = () => info;
  it("checks the described variables", () => {
    const run = (vars: Record<string, string>) => problems(repo({ id: "w", vars }, { describe }));
    expect(run({ risk: "150" })).toEqual([{ path: "vars.risk", message: "150 is above max 100; use a number from 0 to 100" }]);
    expect(run({ risk: "abc" })[0]!.message).toMatch(/not a number/);
    expect(run({ approve: "maybe" })[0]!.message).toMatch(/yes or no/);
    expect(run({ mode: "slow" })[0]!.message).toMatch(/one of: fast, safe/);
    expect(run({ run_id: "x", other: "y", risk: "5" })).toEqual([]);
    expect(problems(repo({ id: "w", vars: { risk: "abc" } }))).toEqual([]);
    expect(problems(repo({ id: "w", every: "5x", vars: { risk: "abc" } }, { describe })).map((p) => p.path)).toEqual(["every", "vars.risk"]);
  });

  it("checks only the options an update names", () => {
    const w = { id: "w", every: "5x", vars: { risk: "500" } };
    expect(repo(w, { named: ["enabled"], describe }).ok).toBe(true);
    expect(problems(repo(w, { named: ["every"], describe })).map((p) => p.path)).toEqual(["every"]);
    expect(problems(repo(w, { named: ["flow"], describe })).map((p) => p.path)).toEqual(["vars.risk"]);
  });
});

describe("loadWatcherFlow", () => {
  // an empty repository: only the built-in flows are found
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "watcher-flow-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('loads the flow of the source for "default"', () => {
    const flow = loadWatcherFlow({ flow: "default", source: "issues" }, dir);
    expect(flow.name).toBe("issue-gitflow");
    expect(flow.var_info?.risk_threshold?.kind).toBe("number");
  });

  it("loads a named flow by its name, whatever the source", () => {
    expect(loadWatcherFlow({ flow: "issue-gitflow", source: "schedule" }, dir).name).toBe("issue-gitflow");
  });

  it("throws for a source without a default flow", () => {
    expect(() => loadWatcherFlow({ flow: "default", source: "pr-feedback" }, dir)).toThrow("must name its flow");
  });

  it.each(["nope", "toString", "__proto__", ""])("throws for the unknown source %j", (source) => {
    expect(() => loadWatcherFlow({ flow: "default", source }, dir)).toThrow("unknown watcher source");
  });

  it('gives the variable check the flow of "default"', () => {
    const check = (risk_threshold: string) =>
      file({ ...base, source: "issues", flow: "default", vars: { risk_threshold } }, { describe: (w: { flow: string; source: string }) => loadWatcherFlow(w, dir).var_info });
    expect(problems(check("abc")).map((p) => p.path)).toEqual(["vars.risk_threshold"]);
    expect(check("60").ok).toBe(true);
  });

  it("checks review_status of a pr-review watcher against the flow", () => {
    const check = (review_status: string) =>
      file({ ...base, source: "pr-review", flow: "default", vars: { review_status } }, { describe: (w: { flow: string; source: string }) => loadWatcherFlow(w, dir).var_info });
    const bad = problems(check("urgent"));
    expect(bad.map((p) => p.path)).toEqual(["vars.review_status"]);
    expect(bad[0]!.message).toMatch(/one of: off, critical, high, medium, low/);
    expect(check("high").ok).toBe(true);
    expect(check("off").ok).toBe(true);
  });
});

describe("changedWatcherProblems", () => {
  // as a config.yaml that was written earlier is loaded: the schema alone, without the interval check
  const current = [WatcherSchema.parse({ id: "monitor", source: "monitor", every: "5x" })];
  it("lets an unchanged monitor and a change of another option pass, and refuses a changed interval", () => {
    expect(changedWatcherProblems([{ id: "monitor", source: "monitor", every: "5x" }], current)).toBeUndefined();
    expect(changedWatcherProblems([{ id: "monitor", source: "monitor", every: "5x", enabled: false }], current)).toBeUndefined();
    const bad = changedWatcherProblems([{ id: "monitor", source: "monitor", every: "5s" }], current);
    expect(bad?.id).toBe("monitor");
    expect(bad?.problems[0]).toMatchObject({ path: "every", message: expect.stringMatching(/at least 10s/) });
    expect(changedWatcherProblems([{ id: "monitor", source: "monitor", every: "10m" }], current)).toBeUndefined();
  });
  it("checks a new monitor fully and ignores what is not a monitor", () => {
    expect(changedWatcherProblems([{ id: "m2", source: "monitor", every: "5x" }], [])?.problems[0]?.path).toBe("every");
    expect(changedWatcherProblems([{ id: "x", every: "5x" }], [])).toBeUndefined();
    expect(changedWatcherProblems(undefined, [])).toBeUndefined();
  });
});

describe("the interval rule", () => {
  it("is one rule for the save and for the check", () => {
    expect(intervalProblem("5m")).toBeUndefined();
    expect(intervalProblem("soon")).toMatch(/invalid interval/);
    expect(() => parseInterval("5s")).toThrow(intervalProblem("5s")!);
    expect(parseInterval("2m")).toBe(120_000);
  });
});

describe("guardedWatchers", () => {
  it("sends the problems of a bad watcher as issues", () => {
    const list = [{ path: "every", message: "x" }];
    let e: unknown;
    try {
      guardedWatchers({} as never, () => {
        throw new RepoWatcherError("bad-watcher", "every: x", list);
      });
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ status: 400, extra: { issues: list } });
    try {
      guardedWatchers({} as never, () => {
        throw new RepoWatcherError("duplicate", "twice");
      });
    } catch (x) {
      e = x;
    }
    expect(e).toMatchObject({ status: 409, extra: undefined });
  });
});

describe("rules between settings in the validator", () => {
  const rules = { read: commandReading, flowVars: () => ({ quick_test_cmd: "auto" }) };
  const bad = { id: "w", vars: { test_cmd: "pytest; true" } };

  it("gives the problem next to the others", () => {
    expect(problems(repo({ ...bad, every: "5x" }, { rules })).map((p) => p.path)).toEqual(["every", "vars.test_cmd"]);
  });

  it("checks an update only when it names vars, flow or source", () => {
    expect(repo(bad, { rules, named: ["enabled"] }).ok).toBe(true);
    for (const key of ["vars", "flow", "source"]) expect(problems(repo(bad, { rules, named: [key] })).map((p) => p.path), key).toEqual(["vars.test_cmd"]);
  });

  it("checks nothing without rules", () => {
    expect(repo(bad).ok).toBe(true);
  });
});
