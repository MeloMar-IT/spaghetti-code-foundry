import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { UpdateStep } from "../src/self-update-state.js";
import { testedKey } from "../src/self-update-tests.js";
import { fixture, git, removeFixtures, STEPS, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const NPM_STEPS: UpdateStep[] = STEPS.map((s) => (s.name === "test" ? { name: "test", cmd: "npm", args: ["test"] } : s));
const FULL = "npm ci && npm test";
const SKIPPED = "is not tested again";

// the tests touch a marker outside the worktree, so a test run can be seen
const publish = (f: Fx, extra: Record<string, string> = {}) =>
  f.publish({ "package.json": '{"scripts":{"test":"sh test.sh"}}', "test.sh": `touch "${join(f.root, "ran")}"\n`, "app.txt": "v2\n", ...extra });
const ran = (f: Fx) => existsSync(join(f.root, "ran"));
const record = (f: Fx, commit: string, cmd: string, content = "run r1, 2026-01-01T00:00Z, tree TREE\n") => {
  const tree = git(f.seed, "rev-parse", `${commit}^{tree}`);
  mkdirSync(join(f.root, "data", "tested-v2"), { recursive: true });
  const p = join(f.root, "data", "tested-v2", testedKey(tree, cmd));
  writeFileSync(p, content.replace("TREE", tree));
  return p;
};

describe("self-update: tests the release check already passed", () => {
  it("skips the tests on a matching record, but installs and builds", async () => {
    const f = fixture();
    const v2 = publish(f);
    record(f, v2, FULL);
    const t = updater(f, { steps: NPM_STEPS });
    await t.u.tick(true);
    expect(t.logs.filter((l) => l.includes(SKIPPED))).toEqual([`self-update: ${v2.slice(0, 7)} is not tested again: the release check passed these tests on this code (run r1, 2026-01-01T00:00Z)`]);
    expect(ran(f)).toBe(false);
    expect(f.state().tested?.commit).toBe(v2);
    expect(t.drained).toBe(1);
  });

  const LONG = "npm ci && npm run build && npm test";
  const pinned = (cmd: string) => ({ ".claude-factory/config.yaml": `vars:\n  test_cmd: "${cmd}"\n` });
  type Over = Partial<Parameters<typeof updater>[1]>;
  const skips: Array<[string, string, Record<string, string>, Over]> = [
    ["the bare step, with a detection that adds npm ci", "npm test", {}, {}],
    ["a pin equal to the detected command", FULL, pinned(FULL), {}],
    ["a pin equal to the bare step", "npm test", pinned("npm test"), {}],
    ["a longer pinned command", LONG, pinned(LONG), {}],
    ["a watcher's command", LONG, {}, { projectTestCmds: () => [LONG] }],
  ];
  for (const [name, cmd, files, over] of skips) {
    it(`skips on a record of ${name}`, async () => {
      const f = fixture();
      const v2 = publish(f, files);
      record(f, v2, cmd);
      const t = updater(f, { steps: NPM_STEPS, ...over });
      await t.u.tick(true);
      expect(t.logs.filter((l) => l.includes(SKIPPED))).toHaveLength(1);
      expect(t.logs.some((l) => l.includes("runs its tests"))).toBe(false);
      expect(ran(f)).toBe(false);
      expect(f.state().tested?.commit).toBe(v2);
    });
  }

  const NONE = "no record for this tree";
  const NO_CMD = "no test command is known for this code";
  // [reason in the log, set up (returns options for the updater), files of the commit]
  const cases: Record<string, [string, (f: Fx, v2: string) => Over | void, Record<string, string>?]> = {
    "a story record": [NONE, (f, v2) => void record(f, v2, FULL, "run r1, 2026-01-01T00:00Z\n")],
    "a checked story record": [NONE, (f, v2) => void record(f, v2, FULL, "run r1, 2026-01-01T00:00Z, checked TREE\n")],
    "another tree": [NONE, (f, v2) => void record(f, v2, FULL, `run r1, 2026-01-01T00:00Z, tree ${"a".repeat(40)}\n`)],
    "a pin of true": ["record made with another command: true (it does not run the full test suite)", (f, v2) => void record(f, v2, "true"), pinned("true")],
    "a watcher's command that is not the full suite": [
      "record made with another command: npm test -- a.test.ts (it does not run the full test suite)",
      (f, v2) => { record(f, v2, "npm test -- a.test.ts"); return { projectTestCmds: () => ["npm test -- a.test.ts"] }; },
    ],
    "a repository config that is not valid": ["the repository's .claude-factory/config.yaml could not be read", (f, v2) => void record(f, v2, FULL), { ".claude-factory/config.yaml": "vars: [1]\n" }],
    "configured commands that cannot be read": ["the configured test commands could not be read", (f, v2) => { record(f, v2, FULL); return { projectTestCmds: () => { throw new Error("x"); } }; }],
    "no detected command": [NO_CMD, (f, v2) => { record(f, v2, FULL); return { testCmd: () => undefined }; }],
    "a detection that throws": [NO_CMD, (f, v2) => { record(f, v2, FULL); return { testCmd: () => { throw new Error("x"); } }; }],
    "a detection that rejects": [NO_CMD, (f, v2) => { record(f, v2, FULL); return { testCmd: () => Promise.reject(new Error("x")) }; }],
    "a folder at the path": [NONE, (f, v2) => {
      const tree = git(f.seed, "rev-parse", `${v2}^{tree}`);
      mkdirSync(join(f.root, "data", "tested-v2", testedKey(tree, FULL)), { recursive: true });
    }],
    "a record from before skipped container tests were checked": [NONE, (f, v2) => {
      const tree = git(f.seed, "rev-parse", `${v2}^{tree}`);
      mkdirSync(join(f.root, "data", "tested"), { recursive: true });
      writeFileSync(join(f.root, "data", "tested", testedKey(tree, FULL)), `run r1, 2026-01-01T00:00Z, tree ${tree}\n`);
    }],
    "no file": [NONE, () => undefined],
    "other content": [NONE, (f, v2) => void record(f, v2, FULL, "garbage $(secret)\n")],
  };
  for (const [name, [why, setup, files]] of Object.entries(cases)) {
    it(`runs the tests with ${name}`, async () => {
      const f = fixture();
      const v2 = publish(f, files);
      const over = setup(f, v2) ?? {};
      const t = updater(f, { steps: NPM_STEPS, ...over });
      await t.u.tick(true);
      expect(ran(f)).toBe(true);
      expect(t.logs.filter((l) => l.includes("runs its tests"))).toEqual([`self-update: ${v2.slice(0, 7)} runs its tests: ${why}`]);
      expect(t.logs.some((l) => l.includes(SKIPPED))).toBe(false);
      expect(t.logs.some((l) => l.includes("secret"))).toBe(false);
      expect(f.state().tested?.commit).toBe(v2);
    });
  }

  it("redacts and shortens the reason", async () => {
    const f = fixture();
    const v2 = publish(f);
    const cmd = `echo hidden-word ${"x".repeat(600)}`;
    record(f, v2, cmd);
    const t = updater(f, { steps: NPM_STEPS, projectTestCmds: () => [cmd], redact: (s) => s.replaceAll("hidden-word", "***") });
    await t.u.tick(true);
    const line = t.logs.find((l) => l.includes("runs its tests"))!;
    expect(line).toContain("record made with another command: echo *** x");
    expect(line.split("runs its tests: ")[1]!.length).toBeLessThanOrEqual(300);
  });

  it("a skip does not hide a broken build", async () => {
    const f = fixture();
    const v2 = publish(f, { "build.sh": "echo build broke\nexit 1\n" });
    record(f, v2, FULL);
    const t = updater(f, { steps: NPM_STEPS });
    await t.u.tick(true);
    expect(f.state().retry?.stage).toBe("build");
    expect(f.state().failed).toBeUndefined();
    expect(f.state().tested).toBeUndefined();
    expect(ran(f)).toBe(false);
  });

  for (const [name, value, withRecord] of [["with a record", FULL, true], ["without a record", undefined, false]] as const) {
    it(`a stop while the check is prepared ends the update (${name})`, async () => {
      const f = fixture();
      const v2 = publish(f);
      if (withRecord) record(f, v2, FULL);
      let stop = () => {};
      const t = updater(f, { steps: NPM_STEPS, testCmd: () => { stop(); return value; } });
      stop = () => t.u.stop();
      await t.u.tick(true);
      expect(ran(f)).toBe(false);
      expect(f.state().tested).toBeUndefined();
      expect(f.state().failed).toBeUndefined();
      expect(t.drained).toBe(0);
      expect(t.logs.some((l) => l.includes(SKIPPED))).toBe(false);
      expect(existsSync(f.stage)).toBe(false);
    });
  }
});

describe("self-update: from a story's tests, through the release check, to the skip", () => {
  // the generated shell steps, run with sh in a workspace whose runs are not next to the data folder's tested-v2
  function chain(before = "") {
    const f = fixture();
    const v2 = publish(f, { "test.sh": `${before}touch "${join(f.root, "ran")}"\n` });
    const ws = join(f.root, "data", "workspaces", "w1");
    const repo = join(ws, "repo");
    mkdirSync(ws, { recursive: true });
    git(f.root, "clone", "-q", f.remote, repo);
    const step = (flow: string, id: string, runId: string, env: Record<string, string> = {}) => {
      const s = loadFlow(flow, repo).flow.steps.find((x) => x.id === id);
      if (s?.type !== "shell") throw new Error(`no shell step ${id} in ${flow}`);
      const runDir = join(ws, "runs", runId);
      mkdirSync(runDir, { recursive: true });
      const r = spawnSync("sh", ["-c", s.run.replaceAll("{{run.dir}}", runDir)], {
        cwd: repo,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "", HOME: f.root, npm_config_update_notifier: "false",
          FACTORY_TOOLS: resolve("tools"), FACTORY_RUN_ID: runId, FACTORY_VAR_TEST_CMD: "npm test", FACTORY_VAR_BUILD_CMD: "",
          FACTORY_VAR_DEVELOP_BRANCH: "main", FACTORY_VAR_REUSE_TEST_RESULTS: "yes", FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_POLL_MS: "50",
          ...env,
        },
      });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      return r.stdout;
    };
    return { f, v2, repo, ws, step };
  }
  const records = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

  it("skips the update's tests for code that a story tested and the release check took over", async () => {
    const { f, v2, ws, step } = chain();
    step("issue-gitflow", "baseline_tests", "s1");
    expect(ran(f)).toBe(true);
    rmSync(join(f.root, "ran"));
    const out = step("release-daily", "verify", "r2", { FACTORY_TESTED_DIR: join(f.root, "data", "tested-v2") });
    expect(out).toContain("not run again");
    expect(records(join(ws, "tested-v2"))).toHaveLength(1);
    expect(records(join(f.root, "data", "tested-v2"))).toHaveLength(1);
    const t = updater(f, { steps: NPM_STEPS });
    await t.u.tick(true);
    expect(t.logs.filter((l) => l.includes(SKIPPED))).toEqual([expect.stringMatching(new RegExp(`^self-update: ${v2.slice(0, 7)} is not tested again: .*\\(run s1, [0-9TZ:-]+\\)$`))]);
    expect(ran(f)).toBe(false);
    expect(f.state().tested?.commit).toBe(v2);
  });

  it("runs the update's tests when the story's tests moved HEAD", async () => {
    const { f, repo, ws, step } = chain('[ -z "$MOVE_HEAD" ] || git checkout -q HEAD~1\n');
    step("issue-gitflow", "baseline_tests", "s1", { MOVE_HEAD: "1" });
    expect(ran(f)).toBe(true);
    expect(records(join(ws, "tested-v2"))).toEqual([]);
    expect(records(join(f.root, "data", "tested-v2"))).toEqual([]);
    git(repo, "checkout", "-q", "main");
    rmSync(join(f.root, "ran"));
    const t = updater(f, { steps: NPM_STEPS });
    await t.u.tick(true);
    expect(ran(f)).toBe(true);
    expect(t.logs.some((l) => l.includes("runs its tests: no record for this tree"))).toBe(true);
    expect(t.logs.some((l) => l.includes(SKIPPED))).toBe(false);
  });
});
