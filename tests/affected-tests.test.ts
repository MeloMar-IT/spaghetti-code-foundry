import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { chooseTests, globRegex, pyImports, readConfig, select } from "../tools/affected-tests.mjs";
import { record } from "../tools/failed-first.mjs";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// Which tests a change affects (tools/affected-tests.mjs). The rules are called directly; two cases run the real
// `run_tests` step in a small Python project with a fake `pytest`.

const ALL = ["tests/a.test.ts", "tests/b.test.ts", "tests/flow-run.test.ts", "tests/other.test.ts"];
type Opts = { total?: number; earlier?: string[]; related?: string[]; map?: unknown[]; coverage?: boolean; texts?: Record<string, string> };
function choose(changed: (string | [string])[], o: Opts = {}) {
  const asked: string[][] = [];
  const res = chooseTests({
    changed: changed.map((c) => (Array.isArray(c) ? { path: c[0], deleted: true } : { path: c, deleted: false })),
    total: o.total ?? 100,
    kind: "js",
    config: readConfig({ map: o.map ?? [] }),
    earlier: o.earlier,
    read: (f: string) => o.texts?.[f] ?? "",
    list: (sources: string[]) => {
      asked.push(sources);
      return { all: ALL, related: sources.length ? (o.related ?? []) : [], coverage: o.coverage };
    },
  }) as { full?: string; picked?: string[] };
  return { ...res, asked };
}

describe("the choice", () => {
  it("picks the tests of a changed module", () => {
    const r = choose(["src/a.ts", "README.md"], { related: ["tests/a.test.ts"] });
    expect(r.picked).toEqual(["tests/a.test.ts"]);
    expect(r.asked).toEqual([["src/a.ts"]]);
  });

  it.each([
    ["package-lock.json", "the lock file"],
    ["pnpm-lock.yaml", "the lock file"],
    ["package.json", "the project setup"],
    ["vitest.config.ts", "the test configuration"],
    ["web/jest.config.js", "the test configuration"],
    ["tsconfig.build.json", "the test configuration"],
    [".claude-factory/config.yaml", "the test configuration"],
    ["tests/setup.ts", "a test setup file"],
    ["src/setupTests.ts", "a test setup file"],
    ["src/global-setup.db_one.local.mts", "a test setup file"],
    ["tests/helpers/server.ts", "a test helper"],
    ["tests/fixtures/data.json", "a test helper"],
    ["assets/schema.json", "no rule says which tests read"],
  ])("runs everything after a change to %s", (file, why) => {
    expect(choose([file, "src/a.ts"], { related: ["tests/a.test.ts"] }).full).toContain(why);
  });

  it("runs everything after a change to more than 20% of the files, a removed code file, or with nothing to go on", () => {
    expect(choose(["src/a.ts", "src/b.ts", "src/c.ts"], { total: 10 }).full).toContain("more than 20%");
    expect(choose([["src/a.ts"]]).full).toContain("removed");
    expect(choose([]).full).toContain("no changed file");
    expect(choose(["src/a.ts"]).full).toContain("no test is linked");
    expect(choose(["README.md"]).full).toContain("no test is linked");
    expect(choose(["src/a.ts"], { related: ALL }).full).toContain("every test");
    expect(choose(["src/a.ts"], { related: ["tests/a.test.ts"], coverage: true }).full).toContain("coverage");
  });

  it("reads a long file name that is almost a setup file at once", () => {
    // the old pattern backtracked exponentially here: this name took about a minute
    expect(choose([`src/setup${"-a".repeat(40)}!.ts`], { related: ["tests/a.test.ts"] }).picked).toEqual(["tests/a.test.ts"]);
  }, 5000);

  it("always includes new and changed tests and the tests that failed earlier", () => {
    const r = choose(["src/a.ts", "tests/b.test.ts"], { related: ["tests/a.test.ts"], earlier: ["tests/other.test.ts"] });
    expect(r.picked).toEqual(["tests/a.test.ts", "tests/b.test.ts", "tests/other.test.ts"]);
    expect(choose(["src/a.ts"], { related: ["tests/a.test.ts"], earlier: ["com.example.ATest"] }).full).toContain("cannot be named");
    expect(choose(["src/a.ts"], { related: ["tests/a.test.ts"], earlier: ["tests/gone.test.ts"] }).full).toContain("not in the suite");
  });

  it("follows the map for files that are not code", () => {
    const map = [{ files: ["flows/*.yaml"], tests: ["tests/flow*.test.ts"] }, { files: ["tools/*"], tests: ["tests/{name}*.test.ts"], mentions: true }, { files: ["site/**"], tests: [] }];
    expect(choose(["flows/x.yaml", "site/a/b.css"], { map }).picked).toEqual(["tests/flow-run.test.ts"]);
    const tool = choose(["tools/a.mjs"], { map, texts: { "tests/other.test.ts": 'resolve("tools/a.mjs")' } });
    expect(tool.picked).toEqual(["tests/a.test.ts", "tests/other.test.ts"]);
    expect(tool.asked).toEqual([[]]);
    expect(choose(["tools/zzz"], { map }).full).toContain("names no test for tools/zzz");
  });

  it("reads the settings of the repository", () => {
    expect(readConfig(undefined)).toEqual({ enabled: true, map: [] });
    expect(readConfig(false).enabled).toBe(false);
    expect(readConfig({ enabled: "no" }).enabled).toBe(false);
    expect(readConfig({ map: [{ files: "x" }] }).error).toContain("affected_tests.map");
    expect(globRegex("tools/**/*").test("tools/a/b.mjs")).toBe(true);
    expect(globRegex("flows/*.yaml").test("flows/a/b.yaml")).toBe(false);
  });

  it("has a map for this repository that names tests which exist", () => {
    const section = parse(readFileSync(resolve(".claude-factory/config.yaml"), "utf8")).affected_tests;
    const config = readConfig(section) as { map: { tests: string[] }[] };
    expect(config.map.length).toBeGreaterThan(0);
    for (const glob of config.map.flatMap((e) => e.tests).filter((g) => !g.includes("{name}") && !g.includes("*"))) expect(existsSync(resolve(glob)), glob).toBe(true);
  });

  it("reads the imports of a Python file", () => {
    expect(pyImports("pkg/sub/m.py", "import os, a.b as c\nfrom . import x\nfrom ..y import (\n  z,  # why\n  w,\n)\n")).toEqual(
      expect.arrayContaining(["os", "a", "a.b", "pkg.sub.x", "pkg.y", "pkg.y.z", "pkg.y.w"]),
    );
  });
});

describe("the run_tests step with quick_test_cmd auto (pytest)", () => {
  const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
  let tmp = "";
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function project() {
    tmp = mkdtempSync(join(tmpdir(), "affected-"));
    const work = join(tmp, "work");
    const bin = join(tmp, "bin");
    const runDir = join(tmp, "runs", "r1");
    const calls = join(tmp, "calls.log");
    for (const d of [work, bin, runDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "pytest"), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    };
    const git = (...a: string[]) => spawnSync("git", a, { cwd: work });
    put("src/shop/cart.py", "X = 1\n");
    put("src/shop/user.py", "Y = 1\n");
    put("tests/test_cart.py", "from shop.cart import X\n");
    put("tests/test_user.py", "from shop import user\n");
    put("poetry.lock", "1\n");
    put("tests/test_untouched.py", "pass\n");
    for (let i = 0; i < 10; i++) put(`doc/${i}.md`, "x\n");
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
    git("add", ".");
    git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    const run = async () => {
      rmSync(calls, { force: true });
      const r = await runShellStepAlone({
        flow, stepId: "run_tests", workspace: work, runDir, runId: "r1", fakeTools: bin,
        vars: { test_cmd: "pytest", quick_test_cmd: "auto", static_check_cmd: "", test_slots: "0", develop_branch: "develop" },
      });
      return { status: r.exitCode, out: r.output, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
    };
    return { put, run, runDir };
  }

  it("runs only the tests of the changed module, then also one that failed earlier, and records the choice", async () => {
    const p = project();
    p.put("src/shop/cart.py", "X = 2\n");
    const r = await p.run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("affected tests: 1 of 3 test files picked (1 use changed code)");
    expect(r.calls).toEqual(["tests/test_cart.py"]);

    p.put("tests/test_extra.py", "pass\n");
    writeFileSync(join(p.runDir, "tests.log"), "FAILED tests/test_user.py::test_a - boom\n");
    expect(record("", p.runDir, 1, tmp)).toBe(0);
    record("", p.runDir, 0, tmp); // a later pass does not forget it
    const again = await p.run();
    expect(again.out).toContain("tests/test_user.py — failed earlier in this run");
    expect(again.calls.at(-1)).toContain("tests/test_user.py");
    const saved = JSON.parse(readFileSync(join(p.runDir, "affected-tests.json"), "utf8"));
    expect(saved.selections).toHaveLength(2);
    expect(saved.selections[0].picked).toEqual([{ file: "tests/test_cart.py", why: "imports src/shop/cart.py" }]);
  });

  it("runs the full suite after a lock file change and says why", async () => {
    const p = project();
    p.put("poetry.lock", "2\n");
    const r = await p.run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("affected tests: the full suite runs — the lock file changed (poetry.lock)");
    expect(r.calls).toEqual([""]);
  });
});

describe("select with jest", () => {
  const cwd = process.cwd();
  let tmp = "";
  afterEach(() => {
    process.chdir(cwd);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("limits the package test script to the related files, by path", async () => {
    tmp = mkdtempSync(join(tmpdir(), "affected-jest-"));
    process.chdir(tmp);
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a]);
    writeFileSync("package.json", JSON.stringify({ scripts: { test: "jest --ci" } }));
    for (const f of ["a.js", "a.test.js", "b.test.js", "1.md", "2.md", "3.md"]) writeFileSync(f, "x\n");
    git("init", "-q", "-b", "develop");
    git("add", ".");
    git("commit", "-qm", "start");
    writeFileSync("a.js", "y\n");
    const list = (runner: string, call: { kept: string[] }, sources: string[]) => {
      expect([runner, call.kept, sources]).toEqual(["jest", ["--ci"], ["a.js"]]);
      return { all: ["a.test.js", "b.test.js"], related: ["a.test.js"] };
    };
    const res = await select("npm ci && npm test", { base: "develop", runDir: tmp, list });
    expect(res).toMatchObject({ command: "npm ci && npm test -- --runTestsByPath a.test.js" });
    expect(await select("make check", { base: "develop", runDir: tmp, list })).toMatchObject({ full: expect.stringContaining("no test selection") });
    expect(await select("./gradlew test", { base: "develop", runDir: tmp, list })).toMatchObject({ full: expect.stringContaining("up-to-date") });
  });
});
