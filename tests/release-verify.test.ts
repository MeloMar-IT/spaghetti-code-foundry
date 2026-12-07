import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import { passedBefore, testedKey } from "../src/self-update-tests.js";

// Runs the `run` text of the release check's verify step with sh in a temporary git repository.
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } }).trim();
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "scf-rv-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "develop");
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  writeFileSync(join(repo, "a.txt"), "2\n");
  git(repo, "commit", "-q", "-am", "two");
  const runDir = join(root, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const tested = join(root, "data", "tested-v2");
  /** A fake git first on PATH: `body` is shell text that sees "$@" and "$count" (calls so far, this one included) and can `exec` the real git. */
  const fakeGit = (body: string) => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const counter = join(root, "count");
    const file = join(bin, "git");
    writeFileSync(file, `#!/bin/sh\nreal="${realGit}"\nn=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counter}"\n${body}\nexec "$real" "$@"\n`);
    chmodSync(file, 0o755);
    return bin;
  };
  const script = (flow: string, id: string) => {
    const step = loadFlow(flow, repo).flow.steps.find((s) => s.id === id);
    if (!step || step.type !== "shell") throw new Error(`no shell step ${id} in ${flow}`);
    return step.run.replaceAll("{{run.dir}}", runDir);
  };
  const run = (text: string, vars: { test?: string; build?: string; bin?: string }, env: Record<string, string> = {}) => {
    const r = spawnSync("sh", ["-c", text], {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: `${vars.bin ? `${vars.bin}:` : ""}${process.env.PATH ?? ""}`,
        ...gitEnv,
        FACTORY_TOOLS: resolve("tools"),
        FACTORY_RUN_ID: "r1",
        FACTORY_VAR_TEST_CMD: vars.test ?? "true",
        FACTORY_VAR_BUILD_CMD: vars.build ?? "",
        FACTORY_VAR_DEVELOP_BRANCH: "develop",
        FACTORY_TEST_SLOT_WAIT_SEC: "0",
        FACTORY_TEST_SLOT_POLL_MS: "50",
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, files: existsSync(tested) && statSync(tested).isDirectory() ? readdirSync(tested) : [] };
  };
  const verify = (vars: Parameters<typeof run>[1], env: Record<string, string> = {}) => run(script("release-daily", "verify"), vars, env);
  return { root, repo, runDir, tested, git: (...a: string[]) => git(repo, ...a), fakeGit, verify, run, script };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("release-daily verify: the time limit", () => {
  const read = (s: ReturnType<typeof setup>, f: string) => readFileSync(join(s.runDir, f), "utf8");

  it("stops the tests at the limit, runs no build and writes no record", () => {
    const s = setup();
    const test = `sleep 60 & echo $! > "${s.root}/child"; echo $$ > "${s.root}/pid"; wait`;
    const started = Date.now();
    const r = s.verify({ test, build: "touch built" }, { FACTORY_CHECK_LIMIT_SEC: "2" });
    expect(Date.now() - started).toBeLessThan(15000);
    expect(r.status).toBe(0);
    expect(r.out).toContain("CHECKS: no");
    const checks = read(s, "checks.md");
    expect(checks).toContain("⏱ **Checks did not finish in time**");
    expect(checks).toContain("the tests");
    expect(checks).not.toContain("⚠ **Checks failed**");
    expect(checks).toContain("not run (no time left)");
    expect(read(s, "tests.log").trim().split("\n").pop()).toMatch(/^test-slot: stopped after /);
    for (const f of ["child", "pid"]) expect(alive(Number(readFileSync(join(s.root, f), "utf8").trim())), f).toBe(false);
    expect(existsSync(join(s.repo, "built"))).toBe(false);
    expect(r.files).toEqual([]);
  });

  it("stops the build at the limit and writes no record", () => {
    const s = setup();
    const started = Date.now();
    const r = s.verify({ test: "true", build: "sleep 60" }, { FACTORY_CHECK_LIMIT_SEC: "2" });
    expect(Date.now() - started).toBeLessThan(15000);
    expect(r.out).toContain("CHECKS: no");
    const checks = read(s, "checks.md");
    expect(checks).toContain("⏱ **Checks did not finish in time**");
    expect(checks).toContain("the build");
    expect(read(s, "build.log").trim().split("\n").pop()).toMatch(/^test-slot: stopped after /);
    expect(r.files).toEqual([]);
  });

  it("does not run the build when the tests used all the time", () => {
    const s = setup();
    const r = s.verify({ test: 'echo 1000 > "$FACTORY_TEST_SLOT_STARTED_FILE"', build: "touch built" }, { FACTORY_VAR_VERIFY_TIMEOUT_MIN: "2" });
    expect(r.out).toContain("not run (no time left)");
    expect(r.out).toContain("⏱ **Checks did not finish in time**");
    expect(r.out).toContain("the build");
    expect(r.out).toContain("CHECKS: no");
    expect(existsSync(join(s.repo, "built"))).toBe(false);
    expect(r.files).toEqual([]);
  });

  it("takes the limit from verify_timeout_min", () => {
    const s = setup();
    const r = s.verify({ test: 'echo "limit=$FACTORY_TEST_SLOT_LIMIT_SEC"' }, { FACTORY_VAR_VERIFY_TIMEOUT_MIN: "2" });
    expect(read(s, "tests.log")).toContain("limit=120");
    expect(r.out).not.toContain("using 180");
    expect(r.out).toContain("CHECKS: yes");
  });

  it("uses 180 minutes for a missing or invalid value and says so", () => {
    for (const v of ["abc", "0", "721", "010", "-1", "1.5", ""]) {
      const s = setup();
      const r = s.verify({ test: 'echo "limit=$FACTORY_TEST_SLOT_LIMIT_SEC"' }, { FACTORY_VAR_VERIFY_TIMEOUT_MIN: v });
      expect(read(s, "tests.log"), v).toContain("limit=10800");
      const warning = `verify_timeout_min "${v}" is not a whole number from 1 to 720 — using 180`;
      if (v === "") expect(r.out).not.toContain("using 180");
      else expect(r.out, v).toContain(warning);
    }
  });

  it("lets FACTORY_CHECK_LIMIT_SEC replace the limit, and ignores a bad one", () => {
    let s = setup();
    s.verify({ test: 'echo "limit=$FACTORY_TEST_SLOT_LIMIT_SEC"' }, { FACTORY_VAR_VERIFY_TIMEOUT_MIN: "2", FACTORY_CHECK_LIMIT_SEC: "5" });
    expect(read(s, "tests.log")).toContain("limit=5");
    for (const v of ["0", "43201", "x"]) {
      s = setup();
      const r = s.verify({ test: 'echo "limit=$FACTORY_TEST_SLOT_LIMIT_SEC"' }, { FACTORY_VAR_VERIFY_TIMEOUT_MIN: "2", FACTORY_CHECK_LIMIT_SEC: v });
      expect(r.out, v).toContain(`FACTORY_CHECK_LIMIT_SEC "${v}" is not a whole number from 1 to 43200 — ignored`);
      expect(read(s, "tests.log"), v).toContain("limit=120");
    }
  });

  it("caps the wait for a test slot at 6 hours, and waits strictly for 90 minutes without a setting", () => {
    const test = 'echo "wait=$FACTORY_TEST_SLOT_WAIT_SEC strict=$FACTORY_TEST_SLOT_STRICT"';
    let s = setup();
    let r = s.verify({ test }, { FACTORY_TEST_SLOT_WAIT_SEC: "99999" });
    expect(read(s, "tests.log")).toContain("wait=21600");
    expect(r.out).toContain("capped at 21600");
    s = setup();
    r = s.verify({ test }, { FACTORY_TEST_SLOT_WAIT_SEC: "21600" });
    expect(read(s, "tests.log")).toContain("wait=21600");
    expect(r.out).not.toContain("capped");
    s = setup();
    s.verify({ test }, { FACTORY_TEST_SLOT_WAIT_SEC: "" });
    expect(read(s, "tests.log")).toContain("wait=5400 strict=1");
  });

  it("does not call a failure a time-out", () => {
    for (const test of ["exit 124", 'echo "test-slot: stopped after 1 s"; exit 1']) {
      const s = setup();
      const r = s.verify({ test });
      expect(r.out, test).toContain("⚠ **Checks failed**");
      expect(r.out, test).not.toContain("⏱");
      expect(r.out, test).toContain("CHECKS: no");
    }
  });
});

describe("release-daily verify: never without a test slot", () => {
  /** Holds the machine slots as a live process (this one). */
  const hold = (s: ReturnType<typeof setup>, ...numbers: number[]) => {
    for (const n of numbers) {
      const slot = join(s.root, "data", "test-slots", `slot-${n}`);
      mkdirSync(slot, { recursive: true });
      writeFileSync(join(slot, "pid"), String(process.pid));
    }
  };
  const ran = (s: ReturnType<typeof setup>) => existsSync(join(s.repo, "ran-tests"));
  const expectPostponed = (s: ReturnType<typeof setup>, r: ReturnType<ReturnType<typeof setup>["verify"]>) => {
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^POSTPONED: the checks did not start — .+\. No pull request is changed and nothing is recorded; the next daily check tries again\.$/m);
    expect(r.out).not.toMatch(/CHECKS:|TESTED:|FACTORY_TEST_SLOT_STRICT|not running/);
    expect(ran(s)).toBe(false);
    expect(existsSync(join(s.runDir, "tests.started"))).toBe(false);
    expect(r.files).toEqual([]);
  };

  it("postpones the checks when no slot comes free", () => {
    const s = setup();
    hold(s, 1);
    const r = s.verify({ test: "touch ran-tests", build: "touch built" }, { FACTORY_VAR_TEST_SLOTS: "1" });
    expectPostponed(s, r);
    expect(r.out).toContain("waited 0 s for a test slot\n");
    expect(r.out).toContain("POSTPONED: the checks did not start — no free slot after 0 s.");
    expect(existsSync(join(s.repo, "built"))).toBe(false);
  });

  it("says how long it waited", () => {
    const s = setup();
    hold(s, 1);
    const r = s.verify({ test: "touch ran-tests" }, { FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "1" });
    expectPostponed(s, r);
    expect(r.out).toContain("waited 1 s for a test slot\n");
  });

  it("still takes a slot with test_slots 0", () => {
    for (const v of ["0", "00"]) {
      const s = setup();
      hold(s, 1, 2);
      const r = s.verify({ test: "touch ran-tests" }, { FACTORY_VAR_TEST_SLOTS: v });
      expectPostponed(s, r);
      expect(r.out, v).toContain("test_slots 0: the release tests still take a test slot — using 2");
    }
  });

  it("postpones at once when the slots folder cannot be used", () => {
    const s = setup();
    writeFileSync(join(s.root, "data", "test-slots"), "a file, not a folder");
    const started = Date.now();
    const r = s.verify({ test: "touch ran-tests" }, { FACTORY_TEST_SLOT_WAIT_SEC: "" });
    expect(Date.now() - started).toBeLessThan(20_000);
    expectPostponed(s, r);
    expect(r.out).toContain("waited 0 s for a test slot\n");
    expect(r.out).toMatch(/^POSTPONED: .*the slots folder cannot be used/m);
  });

  it("says that it did not wait when a slot is free", () => {
    const s = setup();
    const r = s.verify({ test: "touch ran-tests" });
    expect(ran(s)).toBe(true);
    expect(r.out).toContain("waited 0 s for a test slot\n");
    expect(r.out).toContain("CHECKS: yes");
    expect(r.out).not.toContain("POSTPONED:");
    expect(r.out).not.toContain("test_slots 0");
  });

  it("counts tests that exit 75 themselves as failed checks", () => {
    for (const test of ["exit 75", 'echo "test-slot: no free slot after 1 s — not running"; exit 75']) {
      const s = setup();
      const r = s.verify({ test });
      expect(r.out, test).toContain("CHECKS: no");
      expect(r.out, test).not.toContain("POSTPONED:");
    }
  });

  it("says nothing about a wait when the result is reused", () => {
    const s = setup();
    mkdirSync(s.tested, { recursive: true });
    writeFileSync(join(s.tested, testedKey(s.git("rev-parse", "HEAD^{tree}"), "touch ran-tests")), "run s1, 2026-10-26T10:00Z\n");
    hold(s, 1, 2);
    const r = s.verify({ test: "touch ran-tests" }, { FACTORY_VAR_REUSE_TEST_RESULTS: "yes" });
    expect(r.out).toContain("CHECKS: yes");
    expect(r.out).not.toContain("for a test slot");
  });

  it("goes to the end of the flow when postponed, and leaves daily-pr as it was", () => {
    const s = setup();
    const step = (flow: string) => loadFlow(flow, s.repo).flow.steps.find((x) => x.id === "verify")!;
    expect(step("release-daily").routes).toEqual([{ if: "^POSTPONED:", goto: "end" }]);
    expect(s.script("daily-pr", "verify")).not.toMatch(/POSTPONED|FACTORY_TEST_SLOT_STRICT|for a test slot"/);
  });
});

describe("release-daily verify: the record of a pass", () => {
  it("writes the checked record after a clean pass", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    const r = s.verify({ test: "true" });
    expect(r.status).toBe(0);
    expect(r.out).toContain("CHECKS: yes");
    expect(r.files).toEqual([testedKey(tree, "true")]);
    expect(readFileSync(join(s.tested, testedKey(tree, "true")), "utf8")).toMatch(new RegExp(`^run r1, \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ, tree ${tree}\\n$`));
    expect(passedBefore(s.tested, tree, "true")).toMatch(/^run r1, /);
  });

  it("writes nothing when the tests fail", () => {
    const s = setup();
    const r = s.verify({ test: "false" });
    expect(r.out).toContain("CHECKS: no");
    expect(r.files).toEqual([]);
  });

  it("writes nothing when the tree was not clean before the tests", () => {
    const s = setup();
    writeFileSync(join(s.repo, "untracked.txt"), "x");
    const r = s.verify({ test: "true" });
    expect(r.out).toContain("CHECKS: yes");
    expect(r.files).toEqual([]);
  });

  it("writes nothing when the tests leave a file or move HEAD", () => {
    for (const test of ["touch x", "git checkout -q HEAD~1"]) {
      const s = setup();
      const r = s.verify({ test });
      expect(r.status, test).toBe(0);
      expect(r.files, test).toEqual([]);
    }
  });

  it("writes nothing when the build restores what the tests changed", () => {
    for (const [test, build] of [["touch x", "rm -f x"], ["git checkout -q HEAD~1", "git checkout -q -"]] as const) {
      const s = setup();
      const r = s.verify({ test, build });
      expect(r.out, test).toContain("CHECKS: yes");
      expect(r.files, test).toEqual([]);
    }
  });

  it("writes nothing when a git call fails", () => {
    const status = setup();
    let r = status.verify({ bin: status.fakeGit('[ "$1" = status ] && exit 1') });
    expect(r.out).toContain("CHECKS: yes");
    expect(r.files).toEqual([]);

    // the right tree, then a failure on the second look at it
    const second = setup();
    const tree = second.git("rev-parse", "HEAD^{tree}");
    r = second.verify({ bin: second.fakeGit(`if [ "$1" = rev-parse ] && [ "$2" = "HEAD^{tree}" ]; then c=$(cat "${second.root}/rp" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${second.root}/rp"; if [ $c -ge 2 ]; then echo ${tree}; exit 1; fi; fi`) });
    expect(r.status).toBe(0);
    expect(r.files).toEqual([]);

    const always = setup();
    r = always.verify({ bin: always.fakeGit("exit 1") });
    expect(r.status).toBe(0);
    expect(r.out).toContain("CHECKS: yes");
    expect(r.files).toEqual([]);
  });

  it("keeps the record when the build fails, even when it dirties the checkout", () => {
    for (const build of ["false", "touch y; false"]) {
      const s = setup();
      const r = s.verify({ test: "true", build });
      expect(r.out, build).toContain("CHECKS: no");
      expect(r.files, build).toHaveLength(1);
    }
  });

  it("does not fail when the record cannot be written", () => {
    const s = setup();
    mkdirSync(join(s.root, "data"), { recursive: true });
    writeFileSync(s.tested, "a file, not a folder");
    const r = s.verify({ test: "true" });
    expect(r.status).toBe(0);
    expect(r.out).toContain("CHECKS: yes");
  });

  it("replaces a link at the record's path, leaves its target alone and leaves no other file", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    const target = join(s.root, "target");
    writeFileSync(target, "keep\n");
    mkdirSync(s.tested, { recursive: true });
    symlinkSync(target, join(s.tested, testedKey(tree, "true")));
    const r = s.verify({ test: "true" });
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(r.files).toEqual([testedKey(tree, "true")]);
    expect(passedBefore(s.tested, tree, "true")).toMatch(/^run r1, /);
  });

  it("writes to FACTORY_TESTED_DIR when it is set", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    const shared = join(s.root, "shared", "tested-v2");
    const r = s.verify({ test: "true" }, { FACTORY_TESTED_DIR: shared });
    expect(r.files).toEqual([]);
    expect(readdirSync(shared)).toEqual([testedKey(tree, "true")]);
    expect(passedBefore(shared, tree, "true")).toMatch(/^run r1, /);
  });

  it("is not accepted from the story form of baseline_tests", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    const r = s.run(s.script("issue-gitflow", "baseline_tests"), { test: "true" });
    expect(r.files).toEqual([testedKey(tree, "true")]);
    expect(readFileSync(join(s.tested, testedKey(tree, "true")), "utf8")).toMatch(new RegExp(`^run r1, \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ, checked ${tree}\\n$`));
    expect(passedBefore(s.tested, tree, "true")).toBeUndefined();
  });
});

describe("story test step: the record of a pass", () => {
  /** A fake git that fails the `nth` call whose arguments are `args`. */
  const failing = (s: ReturnType<typeof setup>, args: string, nth: number) =>
    s.fakeGit(`if [ "$*" = '${args}' ]; then c=$(cat "${s.root}/nth" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${s.root}/nth"; [ $c -eq ${nth} ] && exit 1; fi`);
  const story = (s: ReturnType<typeof setup>, vars: { test: string; bin?: string }) => s.run(s.script("issue-gitflow", "baseline_tests"), vars);

  it("writes nothing when the tests move HEAD to another clean tree or leave a change", () => {
    for (const test of ["git checkout -q HEAD~1", "touch x", "echo 3 > a.txt"]) {
      const s = setup();
      const r = story(s, { test });
      expect(r.status, test).toBe(0);
      expect(r.files, test).toEqual([]);
    }
  });

  it("writes nothing when git status or git rev-parse fails, before or after the tests", () => {
    for (const args of ["status --porcelain", "rev-parse HEAD^{tree}"]) {
      for (const nth of [1, 2]) {
        const s = setup();
        const r = story(s, { test: "true", bin: failing(s, args, nth) });
        expect(r.status, `${args} ${nth}`).toBe(0);
        expect(r.files, `${args} ${nth}`).toEqual([]);
      }
    }
  });
});

describe("release-daily verify: reuse of a test record", () => {
  const REUSE = { FACTORY_VAR_REUSE_TEST_RESULTS: "yes" };
  const snapshot = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]) : []);
  const put = (s: ReturnType<typeof setup>, cmd: string, content: string) => {
    mkdirSync(s.tested, { recursive: true });
    const tree = s.git("rev-parse", "HEAD^{tree}");
    writeFileSync(join(s.tested, testedKey(tree, cmd)), content);
    return tree;
  };
  const ran = (s: ReturnType<typeof setup>) => existsSync(join(s.repo, "ran-tests"));

  it("skips the tests on a story record", () => {
    const s = setup();
    put(s, "touch ran-tests", "run s1, 2026-10-26T10:00Z\n");
    const before = snapshot(s.tested);
    const r = s.verify({ test: "touch ran-tests" }, REUSE);
    expect(r.out).toContain("CHECKS: yes");
    expect(r.out).toContain("not run again");
    expect(r.out).toContain("(run s1, 2026-10-26T10:00Z)");
    expect(readFileSync(join(s.runDir, "checks.md"), "utf8")).toContain("(run s1, 2026-10-26T10:00Z)");
    expect(ran(s)).toBe(false);
    expect(snapshot(s.tested)).toEqual(before);
    // no tests ran, so nothing was looked at
    expect(r.out).not.toContain("home-watch:");
    expect(existsSync(join(s.runDir, "home-changes.json"))).toBe(false);
  });

  it.each(["release-daily", "daily-pr"])("%s verify says what the tests changed, after the tests and before the build", (flow) => {
    const s = setup();
    const home = join(s.root, "home");
    mkdirSync(home);
    const r = s.run(
      s.script(flow, "verify"),
      { test: 'touch "$FACTORY_WATCH_HOME/.made-by-tests"', build: 'touch "$FACTORY_WATCH_HOME/.made-by-build"' },
      { FACTORY_WATCH_HOME: home, FACTORY_WATCH_SECURITY: process.env.SCF_SECURITY_BIN!, FACTORY_OUT_FIND_BRANCH: "develop" },
    );
    expect(r.out).toContain("home-watch: new in the home folder: ~/.made-by-tests");
    expect(r.out).not.toMatch(/^home-watch: .*made-by-build/m);
    expect(r.out.trimEnd().split("\n").at(-1)).toMatch(/^CHECKS: /);
    expect(existsSync(join(s.runDir, "home-changes.json"))).toBe(true);
  });

  it("skips the tests on a release record of this tree and shows no tree", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    put(s, "touch ran-tests", `run s1, 2026-10-26T10:00Z, tree ${tree}\n`);
    const r = s.verify({ test: "touch ran-tests" }, REUSE);
    expect(r.out).toContain("(run s1, 2026-10-26T10:00Z)");
    expect(readFileSync(join(s.runDir, "checks.md"), "utf8")).not.toContain("tree ");
    expect(ran(s)).toBe(false);
  });

  it("runs the tests on a miss", () => {
    const other = "a".repeat(40);
    const good = "run s1, 2026-10-26T10:00Z\n";
    const cases: Array<[string, (s: ReturnType<typeof setup>) => Record<string, string>]> = [
      ["another command", (s) => (put(s, "true", good), REUSE)],
      ["reuse off", (s) => (put(s, "touch ran-tests", good), { FACTORY_VAR_REUSE_TEST_RESULTS: "no" })],
      ["dirty tree", (s) => (put(s, "touch ran-tests", good), writeFileSync(join(s.repo, "untracked.txt"), "x"), REUSE)],
      [
        "symlink",
        (s) => {
          const tree = s.git("rev-parse", "HEAD^{tree}");
          mkdirSync(s.tested, { recursive: true });
          const real = join(s.root, "real-record");
          writeFileSync(real, good);
          symlinkSync(real, join(s.tested, testedKey(tree, "touch ran-tests")));
          return REUSE;
        },
      ],
      ["text", (s) => (put(s, "touch ran-tests", "hello\n"), REUSE)],
      ["bad time", (s) => (put(s, "touch ran-tests", "run s1, yesterday\n"), REUSE)],
      ["other tree", (s) => (put(s, "touch ran-tests", `run s1, 2026-10-26T10:00Z, tree ${other}\n`), REUSE)],
    ];
    for (const [name, prep] of cases) {
      const s = setup();
      const env = prep(s);
      const r = s.verify({ test: "touch ran-tests" }, env);
      expect(r.out, name).toContain("CHECKS: yes");
      expect(r.out, name).not.toContain("not run again");
      expect(ran(s), name).toBe(true);
    }
  });

  it("does not trust a cached pass from before skipped container tests were checked", () => {
    const s = setup();
    const old = join(s.root, "data", "tested");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, testedKey(s.git("rev-parse", "HEAD^{tree}"), "touch ran-tests")), "run s1, 2026-10-26T10:00Z\n");
    const r = s.verify({ test: "touch ran-tests" }, REUSE);
    expect(r.out).not.toContain("not run again");
    expect(ran(s)).toBe(true);
  });

  it("gives CHECKS: no and no record when the container tests did not run, without telling the engine to stop", () => {
    const s = setup();
    const stopFile = join(s.root, "engine-stop.txt");
    const r = s.verify({ test: "echo 'Could not find a valid Docker environment'" }, { FACTORY_ENV_STOP_FILE: stopFile });
    expect(r.status).toBe(0);
    expect(r.out).toContain("CHECKS: no");
    expect(readFileSync(join(s.runDir, "checks.md"), "utf8")).toContain("not tested: the container tests did not run");
    expect(r.files).toEqual([]);
    expect(existsSync(stopFile)).toBe(false);
  });

  it("still runs the build, and a failing build gives CHECKS: no", () => {
    const s = setup();
    put(s, "touch ran-tests", "run s1, 2026-10-26T10:00Z\n");
    const before = snapshot(s.tested);
    const r = s.verify({ test: "touch ran-tests", build: "false" }, REUSE);
    expect(r.out).toContain("CHECKS: no");
    expect(r.out).toContain("⚠ **Checks failed**");
    expect(ran(s)).toBe(false);
    expect(snapshot(s.tested)).toEqual(before);
  });

  const TIME = "run s1, 2026-10-26T10:00Z";
  const CMD = "touch ran-tests";

  it("passes a checked story result and a release record on to FACTORY_TESTED_DIR", () => {
    for (const form of ["checked", "tree"]) {
      const s = setup();
      const tree = s.git("rev-parse", "HEAD^{tree}");
      put(s, CMD, `${TIME}, ${form} ${tree}\n`);
      const shared = join(s.root, "shared", "tested-v2");
      const r = s.verify({ test: CMD }, { ...REUSE, FACTORY_TESTED_DIR: shared });
      expect(r.out, form).toContain(`(${TIME})`);
      expect(ran(s), form).toBe(false);
      expect(snapshot(shared), form).toEqual([[testedKey(tree, CMD), `${TIME}, tree ${tree}\n`]]);
      expect(passedBefore(shared, tree, CMD), form).toBe(TIME);
    }
  });

  it("makes the release record from a checked result in the same folder, also when the build fails", () => {
    for (const build of ["", "false", "touch y; false"]) {
      const s = setup();
      const tree = s.git("rev-parse", "HEAD^{tree}");
      put(s, CMD, `${TIME}, checked ${tree}\n`);
      const r = s.verify({ test: CMD, build }, REUSE);
      expect(r.out, build).toContain(build ? "CHECKS: no" : "CHECKS: yes");
      expect(snapshot(s.tested), build).toEqual([[testedKey(tree, CMD), `${TIME}, tree ${tree}\n`]]);
    }
  });

  it("reuses a release record in FACTORY_TESTED_DIR", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    const shared = join(s.root, "shared");
    mkdirSync(shared);
    writeFileSync(join(shared, testedKey(tree, CMD)), `${TIME}, tree ${tree}\n`);
    const r = s.verify({ test: CMD }, { ...REUSE, FACTORY_TESTED_DIR: shared });
    expect(r.out).toContain(`(${TIME})`);
    expect(ran(s)).toBe(false);
    expect(readdirSync(shared)).toEqual([testedKey(tree, CMD)]);
  });

  it("does not pass an old story result on", () => {
    const s = setup();
    put(s, CMD, `${TIME}\n`);
    const shared = join(s.root, "shared");
    const r = s.verify({ test: CMD }, { ...REUSE, FACTORY_TESTED_DIR: shared });
    expect(r.out).toContain("not run again");
    expect(r.out).toContain("CHECKS: yes");
    expect(existsSync(shared)).toBe(false);
  });

  it("writes no record after a reused result when git fails, the tree is dirty or the build times out", () => {
    // the 2nd call is the look after the reuse
    const second = (s: ReturnType<typeof setup>, args: string, then: string) =>
      s.fakeGit(`if [ "$*" = '${args}' ]; then c=$(cat "${s.root}/nth" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${s.root}/nth"; if [ $c -eq 2 ]; then ${then}; fi; fi`);
    const cases: Array<[string, (s: ReturnType<typeof setup>) => Parameters<ReturnType<typeof setup>["verify"]>]> = [
      ["status fails", (s) => [{ test: CMD, bin: second(s, "status --porcelain", "exit 1") }, REUSE]],
      ["dirty", (s) => [{ test: CMD, bin: second(s, "status --porcelain", "echo ' M a.txt'; exit 0") }, REUSE]],
      ["rev-parse fails", (s) => [{ test: CMD, bin: second(s, "rev-parse HEAD^{tree}", "exit 1") }, REUSE]],
      ["time-out", () => [{ test: CMD, build: "sleep 60" }, { ...REUSE, FACTORY_CHECK_LIMIT_SEC: "2" }]],
    ];
    for (const [name, args] of cases) {
      const s = setup();
      const tree = s.git("rev-parse", "HEAD^{tree}");
      put(s, CMD, `${TIME}, checked ${tree}\n`);
      const shared = join(s.root, "shared");
      const [vars, env] = args(s);
      const r = s.verify(vars, { ...env, FACTORY_TESTED_DIR: shared });
      expect(r.out, name).toContain("not run again");
      expect(existsSync(shared), name).toBe(false);
    }
  });

  it("runs the tests and passes nothing on when the file is not exactly one record of this tree", () => {
    const cmd = "touch ran-tests; false"; // fails, so no new record can hide a wrong copy
    const other = "a".repeat(40);
    const cases: Array<[string, (tree: string) => string]> = [
      ["over 200 bytes", (t) => `${TIME}, tree ${t}\n${"x".repeat(200)}\n`],
      ["a long line", () => `${TIME}${"x".repeat(200)}\n`],
      ["a second line", (t) => `${TIME}, tree ${t}\nmore\n`],
      ["text after the line without a newline", (t) => `${TIME}, tree ${t}\nmore`],
      ["an extra blank line", (t) => `${TIME}, tree ${t}\n\n`],
      ["a NUL byte", (t) => `${TIME}, tree ${t}\0\n`],
      ["no final newline", (t) => `${TIME}, tree ${t}`],
      ["a checked result of another tree", () => `${TIME}, checked ${other}\n`],
      ["a release record of another tree", () => `${TIME}, tree ${other}\n`],
      ["an unknown form", (t) => `${TIME}, seen ${t}\n`],
    ];
    for (const [name, content] of [...cases, ["a link", (t: string) => `${TIME}, tree ${t}\n`] as const]) {
      const s = setup();
      const tree = s.git("rev-parse", "HEAD^{tree}");
      if (name === "a link") {
        const real = join(s.root, "real-record");
        writeFileSync(real, content(tree));
        mkdirSync(s.tested, { recursive: true });
        symlinkSync(real, join(s.tested, testedKey(tree, cmd)));
      } else put(s, cmd, content(tree));
      const shared = join(s.root, "shared");
      const r = s.verify({ test: cmd }, { ...REUSE, FACTORY_TESTED_DIR: shared });
      expect(r.out, name).not.toContain("not run again");
      expect(ran(s), name).toBe(true);
      expect(existsSync(shared), name).toBe(false);
    }
  });

  it("is only in release-daily", () => {
    const s = setup();
    expect(loadFlow("daily-pr", s.repo).flow.vars).not.toHaveProperty("reuse_test_results");
    expect(s.script("daily-pr", "verify")).not.toMatch(/REUSE_TEST_RESULTS|not run again/);
    expect(loadFlow("release-daily", s.repo).flow.vars?.reuse_test_results).toBe("yes");
  });
});

describe("release-daily verify: the TESTED line (safe points, #863)", () => {
  it("prints the tested commit right before CHECKS: yes", () => {
    const s = setup();
    const lines = s.verify({ test: "true" }).out.trimEnd().split("\n");
    expect(lines.at(-1)).toBe("CHECKS: yes");
    expect(lines.at(-2)).toBe(`TESTED: ${s.git("rev-parse", "HEAD")}`);
  });

  it("prints none when the tests fail, time out or leave the tree changed", () => {
    for (const [test, build] of [["false", ""], ["touch x", ""], ["touch x", "rm -f x"], ["git checkout -q HEAD~1", "git checkout -q -"]] as const) {
      const s = setup();
      expect(s.verify({ test, build }).out, test).not.toContain("TESTED:");
    }
    const slow = setup();
    expect(slow.verify({ test: "sleep 60" }, { FACTORY_CHECK_LIMIT_SEC: "2" }).out).not.toContain("TESTED:");
  });

  it("prints none when a git call fails", () => {
    const status = setup();
    expect(status.verify({ bin: status.fakeGit('[ "$1" = status ] && exit 1') }).out).not.toContain("TESTED:");
    const always = setup();
    expect(always.verify({ bin: always.fakeGit("exit 1") }).out).not.toContain("TESTED:");
  });

  it("prints it for a reuse hit too", () => {
    const s = setup();
    const tree = s.git("rev-parse", "HEAD^{tree}");
    mkdirSync(s.tested, { recursive: true });
    writeFileSync(join(s.tested, testedKey(tree, "touch ran-tests")), "run s1, 2026-10-26T10:00Z\n");
    const r = s.verify({ test: "touch ran-tests" }, { FACTORY_VAR_REUSE_TEST_RESULTS: "yes" });
    expect(r.out).toContain("not run again");
    expect(r.out).toContain(`TESTED: ${s.git("rev-parse", "HEAD")}\nCHECKS: yes`);
  });
});
