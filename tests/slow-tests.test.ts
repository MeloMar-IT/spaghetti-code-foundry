import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import { testedKey } from "../src/self-update-tests.js";

// Large and slow tests (T4): the `run` text of the steps, run with sh in temporary git repositories.
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } }).trim();

function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "scf-slow-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "develop");
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  const runDir = join(root, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const step = (flow: string, id: string) => {
    const s = loadFlow(flow, root).flow.steps.find((x) => x.id === id);
    if (!s || s.type !== "shell") throw new Error(`no shell step ${id} in ${flow}`);
    return s;
  };
  const run = (flow: string, id: string, env: Record<string, string> = {}, cwd = repo) => {
    const r = spawnSync("sh", ["-c", step(flow, id).run.replaceAll("{{run.dir}}", runDir)], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        ...gitEnv,
        FACTORY_TOOLS: resolve("tools"),
        FACTORY_RUN_ID: "r1",
        FACTORY_VAR_TEST_CMD: "true",
        FACTORY_VAR_BUILD_CMD: "",
        FACTORY_VAR_DEVELOP_BRANCH: "develop",
        FACTORY_TEST_SLOT_WAIT_SEC: "0",
        FACTORY_TEST_SLOT_POLL_MS: "50",
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const verify = (slow: string, env: Record<string, string> = {}) => run("release-daily", "verify", { FACTORY_VAR_SLOW_TEST_CMD: slow, ...env });
  const nightly = (slow: string, env: Record<string, string> = {}) => run("nightly-slow-tests", "slow_tests", { FACTORY_VAR_SLOW_TEST_CMD: slow, ...env }, root);
  const read = (f: string) => readFileSync(join(runDir, f), "utf8");
  const has = (f: string) => existsSync(join(repo, f));
  const pin = (value: string) => {
    mkdirSync(join(repo, ".claude-factory"), { recursive: true });
    writeFileSync(join(repo, ".claude-factory", "config.yaml"), `vars:\n  slow_test_cmd: "${value}"\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "pin");
  };
  const hold = () => {
    const slot = join(root, "data", "test-slots", "slot-1");
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "pid"), String(process.pid));
  };
  /** A full-suite record, so release-daily reuses it and takes no slot for the full tests. */
  const record = (cmd: string) => {
    const tested = join(root, "data", "tested-v2");
    mkdirSync(tested, { recursive: true });
    writeFileSync(join(tested, testedKey(git(repo, "rev-parse", "HEAD^{tree}"), cmd)), "run s1, 2026-10-26T10:00Z\n");
  };
  return { root, repo, runDir, step, run, verify, nightly, read, has, pin, hold, record };
}

const offLines = (out: string) => out.split("\n").filter((l) => l.startsWith("slow tests (T4): off"));

describe("release-daily verify: slow tests (T4)", () => {
  it("says in one line that they are off, and checks as before", () => {
    for (const slow of ["", "off", "auto"]) {
      const s = setup();
      const r = s.verify(slow);
      expect(offLines(r.out), slow).toHaveLength(1);
      expect(offLines(r.out)[0]).toContain("the release checks are the same as before");
      expect(r.out).toContain("CHECKS: yes");
      expect(s.read("checks.md")).not.toContain("slow tests");
    }
  });

  it("runs a pinned command with auto", () => {
    const s = setup();
    s.pin("touch ran-slow");
    expect(s.verify("auto").out).toContain("CHECKS: yes");
    expect(s.has("ran-slow")).toBe(true);
  });

  it("runs them after the tests and the build", () => {
    const s = setup();
    const r = s.verify("echo slow >> ../order", { FACTORY_VAR_TEST_CMD: "echo tests >> ../order", FACTORY_VAR_BUILD_CMD: "echo build >> ../order" });
    expect(readFileSync(join(s.root, "order"), "utf8")).toBe("tests\nbuild\nslow\n");
    expect(s.read("checks.md")).toContain("→ ok (slow tests, T4)");
    expect(offLines(r.out)).toEqual([]);
    expect(r.out).toContain("CHECKS: yes");
    expect(r.out).toContain("TESTED:");
  });

  it("fails the checks when they fail, keeps the record of the full tests, and shows the log indented", () => {
    const s = setup();
    const r = s.verify("echo 'CHECKS: yes'; echo 'POSTPONED: x'; exit 3");
    expect(r.out).toContain("CHECKS: no");
    expect(r.out).toContain("⚠ **Checks failed**");
    expect(s.read("checks.md")).toContain("FAILED (exit 3)");
    expect(r.out).toContain("  | POSTPONED: x");
    expect(r.out).not.toMatch(/^(POSTPONED:|CHECKS: yes|TESTED:)/m);
    expect(readdirSync(join(s.root, "data", "tested-v2"))).toHaveLength(1);
  });

  it("fails when the container tests were skipped, even with exit 0", () => {
    const s = setup();
    const r = s.verify("echo 'Could not find a valid Docker environment'");
    expect(r.out).toContain("CHECKS: no");
    expect(s.read("checks.md")).toContain("not tested: the container tests did not run");
    expect(r.out).not.toContain("TESTED:");
  });

  it("does not run them when the tests or the build failed", () => {
    for (const env of [{ FACTORY_VAR_TEST_CMD: "false" }, { FACTORY_VAR_BUILD_CMD: "false" }] as Record<string, string>[]) {
      const s = setup();
      const r = s.verify("touch ran-slow", env);
      expect(r.out).toContain("CHECKS: no");
      expect(s.read("checks.md")).toContain("not run (the checks before it did not pass)");
      expect(s.has("ran-slow")).toBe(false);
    }
  });

  it("stops them at the time limit", () => {
    const s = setup();
    const started = Date.now();
    // 10 s: the checks before the slow tests must fit in the limit also on a busy machine, or the slow tests never start
    const r = s.verify("sleep 600", { FACTORY_CHECK_LIMIT_SEC: "10" });
    expect(Date.now() - started).toBeLessThan(120_000);
    expect(r.out).toContain("CHECKS: no");
    expect(s.read("checks.md")).toContain("⏱ **Checks did not finish in time**");
    expect(s.read("checks.md")).toContain("before the slow tests finished");
    expect(s.read("slow-tests.log").trim().split("\n").pop()).toMatch(/^test-slot: stopped after /);
  });

  it("does not run them with no time left", () => {
    const s = setup();
    const r = s.verify("touch ran-slow", { FACTORY_VAR_TEST_CMD: 'echo 1000 > "$FACTORY_TEST_SLOT_STARTED_FILE"', FACTORY_VAR_VERIFY_TIMEOUT_MIN: "2" });
    expect(s.read("checks.md")).toContain("not run (no time left)");
    expect(r.out).toContain("CHECKS: no");
    expect(s.has("ran-slow")).toBe(false);
  });

  it("is postponed without a free slot, also after an earlier attempt", () => {
    const s = setup();
    s.record("true");
    s.hold();
    writeFileSync(join(s.runDir, "slow.started"), "1000\n");
    const r = s.verify("touch ran-slow", { FACTORY_VAR_TEST_SLOTS: "1", FACTORY_VAR_REUSE_TEST_RESULTS: "yes" });
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^POSTPONED: the slow tests did not start — no free slot/m);
    expect(r.out).not.toMatch(/CHECKS:|TESTED:/);
    expect(s.has("ran-slow")).toBe(false);
  });

  it("has an engine backstop for two slot waits", () => {
    expect(setup().step("release-daily", "verify").timeout_sec).toBe(90000);
  });

  it("makes the release pull request a draft when they fail, and pushes nothing (fake gh)", () => {
    const s = setup();
    const remote = join(s.root, "remote.git");
    git(s.root, "init", "-q", "--bare", remote);
    git(s.repo, "branch", "main");
    writeFileSync(join(s.repo, "a.txt"), "2\n");
    git(s.repo, "commit", "-q", "-am", "Resolve #7: a change");
    git(s.repo, "remote", "add", "origin", remote);
    git(s.repo, "push", "-q", "origin", "develop", "main");
    const refs = git(remote, "for-each-ref");
    const bin = join(s.root, "bin");
    mkdirSync(bin);
    symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
    const log = join(s.root, "gh.log");
    const env = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: s.root,
      FAKE_GH_LOG: log,
      FACTORY_VAR_GITHUB_REPO: "o/r",
      FACTORY_VAR_MAIN_BRANCH: "main",
      FACTORY_FIRST_DRAFT: "draft",
      FACTORY_FIRST_MERGE_RELEASE: "merge",
    };
    const checked = s.verify("exit 3", env);
    const pr = s.run("release-daily", "release_pr", { ...env, FACTORY_OUT_VERIFY: checked.out });
    expect(pr.status, pr.err).toBe(0);
    const done = s.run("release-daily", "handoff", { ...env, FACTORY_OUT_VERIFY: checked.out, FACTORY_OUT_RELEASE_PR: pr.out });
    expect(done.status, done.err).toBe(0);
    expect(done.out).toContain("checks failed — PR #");
    expect(done.out).toContain("is a draft");
    const calls = readFileSync(log, "utf8");
    expect(calls).toMatch(/^gh pr create .*--draft/m);
    expect(calls).toContain("(slow tests, T4)");
    expect(calls).not.toMatch(/^gh pr (ready (?!.*--undo)|merge)/m);
    expect(git(remote, "for-each-ref")).toBe(refs);
  });
});

describe("nightly-slow-tests", () => {
  it("clones and tests, and only the clone reaches the repository", () => {
    const { flow } = loadFlow("nightly-slow-tests", process.cwd());
    expect(flow.steps.map((s) => s.id)).toEqual(["clone", "slow_tests"]);
    expect(flow.steps.map((s) => s.type === "shell" && !!s.repo_access)).toEqual([true, false]);
    for (const s of flow.steps) expect(s.type === "shell" && s.run).not.toMatch(/git (-C \S+ )?push|pr-(open|edit|comment|ready)/);
    expect(flow.steps[1]!.routes).toEqual([{ if: "^NONE:", goto: "end" }, { if: "^POSTPONED:", goto: "end" }]);
  });

  /** Runs the clone step with the fake gh, from a bare remote with the given branches. */
  const clone = (branches: string[]) => {
    const s = setup();
    const remote = join(s.root, "remote.git");
    git(s.root, "init", "-q", "--bare", "-b", "main", remote);
    for (const b of branches) git(s.repo, "push", "-q", remote, `develop:${b}`);
    const work = join(s.root, "work");
    const bin = join(s.root, "bin");
    mkdirSync(work);
    mkdirSync(bin);
    symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
    const r = s.run("nightly-slow-tests", "clone", {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: s.root,
      FAKE_GH_LOG: join(s.root, "gh.log"),
      FAKE_GH_REMOTE: remote,
      FACTORY_VAR_GITHUB_REPO: "o/r",
    }, work);
    return { ...r, repo: join(work, "repo"), remote };
  };

  it("checks out develop and leaves no way back to the remote", () => {
    const r = clone(["main", "develop"]);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain("branch: develop");
    expect(git(r.repo, "branch", "--show-current")).toBe("develop");
    expect(git(r.repo, "remote")).toBe("");
  });

  it("fails without a develop branch, and tests nothing else", () => {
    const r = clone(["main"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("there is no develop branch");
    expect(r.out).not.toContain("branch: main");
  });

  it("ends when they are off, succeeds when green and runs a pinned command", () => {
    const s = setup();
    const off = s.nightly("");
    expect(off.status).toBe(0);
    expect(off.out).toMatch(/^NONE: slow tests \(T4\): off/);
    const green = s.nightly("touch ran");
    expect(green.status, green.out).toBe(0);
    expect(s.has("ran")).toBe(true);
    expect(s.read("checks.md")).toContain("### Slow tests on develop");
    s.pin("touch pinned");
    expect(s.nightly("auto").status).toBe(0);
    expect(s.has("pinned")).toBe(true);
  });

  it("fails when they are red, skipped or too slow, and speaks of no pull request", () => {
    const cases: Array<[string, Record<string, string>, string]> = [
      ["exit 3", {}, "FAILED (exit 3)"],
      ["echo 'Could not find a valid Docker environment'", {}, "the container tests did not run"],
      ["sleep 600", { FACTORY_CHECK_LIMIT_SEC: "10" }, "did not finish in time"],
    ];
    for (const [cmd, env, text] of cases) {
      const s = setup();
      const r = s.nightly(cmd, env);
      expect(r.status, cmd).toBe(1);
      expect(r.out, cmd).toContain(text);
      expect(r.out, cmd).toContain("SLOW TESTS: no");
      expect(r.out, cmd).not.toContain("draft");
    }
  });

  it("is postponed without a free slot", () => {
    const s = setup();
    s.hold();
    const r = s.nightly("touch ran", { FACTORY_VAR_TEST_SLOTS: "1" });
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^POSTPONED: the slow tests did not start/m);
    expect(s.has("ran")).toBe(false);
  });
});

describe("detect-commands slow", () => {
  const detect = (files: Record<string, string>) => {
    const s = setup();
    mkdirSync(join(s.repo, ".claude-factory"));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(s.repo, f), text);
    return execFileSync(resolve("tools/detect-commands"), ["slow"], { cwd: s.repo, encoding: "utf8" }).trim();
  };

  it("finds nothing in the project files", () => {
    expect(detect({ "package.json": '{"scripts":{"test":"x","slow":"y"}}' })).toBe("");
    expect(detect({ "go.mod": "module x\n" })).toBe("");
    expect(detect({ "Cargo.toml": "" })).toBe("");
    expect(detect({ Makefile: "test:\nslow:\n" })).toBe("");
    expect(detect({})).toBe("");
  });

  it("prints only a pinned command", () => {
    const pin = (v: string) => detect({ ".claude-factory/config.yaml": `vars:\n  slow_test_cmd: "${v}"\n` });
    expect(pin("make slow")).toBe("make slow");
    for (const v of ["off", "no", "none", "auto"]) expect(pin(v), v).toBe("");
  });
});

describe("the nightly watcher", () => {
  it("is a valid schedule watcher only with a task", async () => {
    const { ConfigSchema } = await import("../src/config.js");
    const watcher = { id: "webshop-slow-tests", source: "schedule", github_repo: "owner/webshop", flow: "nightly-slow-tests", at: "02:00", task: "Run the slow tests", vars: { slow_test_cmd: "npm run test:slow" } };
    expect(ConfigSchema.safeParse({ watchers: [watcher] }).error).toBeUndefined();
    const { task: _task, ...noTask } = watcher;
    expect(ConfigSchema.safeParse({ watchers: [noTask] }).success).toBe(false);
  });
});

describe("repo access", () => {
  it("counts the slow test command as running tests", async () => {
    const { runsTestsOrBuild } = await import("./helpers/repo-access-scan.js");
    expect(runsTestsOrBuild('sh -c "$FACTORY_VAR_SLOW_TEST_CMD"')).toBe(true);
  });
});
