import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agentQuickTests, quickTestEnv, stepQuickTests } from "../src/agents/quick-tests.js";
import { gateChecksScratch, testGateEnv } from "../src/agents/run.js";
import type { Scope } from "../src/engine/execute.js";
// @ts-expect-error a plain ES module of the tools folder, without types
import { javaOptionsProblem, quickScriptProblem, quickSwap, wholeSuite } from "../tools/agent-bin/_quick.mjs";
// @ts-expect-error a plain ES module of the tools folder, without types
import { javaLaunch } from "../tools/agent-bin/_gate.mjs";

const BIN = resolve("tools/agent-bin");
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "quick-")));
const split = (line: string) => line.split(" ") as [string, ...string[]];

describe("agentQuickTests", () => {
  const base = { stepId: "implement", flowStepIds: ["implement", "test_develop"], ranSteps: [] as string[], vars: { quick_test_cmd: " vitest quick " } as Record<string, string>, hotfix: false, workdir: "/w" };
  const note = (o: Partial<typeof base>) => (agentQuickTests({ ...base, ...o }) as { note?: string }).note;

  it("swaps before test_develop, also when the setting is missing", () => {
    expect(agentQuickTests(base)).toEqual({ cmd: "vitest quick", dir: "/w" });
  });
  it.each(["fix_develop", "fix_develop_extra", "resolve_back", "fix_back"])("keeps full runs in %s", (stepId) => expect(note({ stepId })).toContain("after test_develop"));
  it("keeps full runs once test_develop has run", () => expect(note({ stepId: "fix_tests", ranSteps: ["test_develop"] })).toContain("after test_develop"));
  it("says nothing in a flow without test_develop", () => expect(agentQuickTests({ ...base, flowStepIds: ["implement"] })).toBeUndefined());
  it.each(["no", " NO "])("is off with agent_quick_tests %j", (v) => expect(note({ vars: { quick_test_cmd: "x", agent_quick_tests: v } })).toContain("agent_quick_tests is off"));
  it.each(["", " off ", "no", "none"])("needs a quick command, not %j", (v) => expect(note({ vars: { quick_test_cmd: v } })).toContain("no quick test command"));
  it("auto lets the gate pick the affected tests, when it can see what changed", () => {
    const vars = { quick_test_cmd: "auto", develop_branch: "develop", test_cmd: "auto" };
    expect(agentQuickTests({ ...base, vars, runDir: "/r" })).toEqual({ cmd: "auto", dir: "/w", pick: { base: "develop", suite: "auto", runDir: "/r" } });
    expect(note({ vars: { quick_test_cmd: "auto" } })).toContain("no develop branch");
  });
  it("keeps full runs in a hotfix", () => expect(note({ hotfix: true })).toContain("hotfix"));

  it("reads the scope and the hotfix file", () => {
    const d = temp();
    // only these fields of the scope are read
    const scope = { flow: { steps: [{ id: "implement" }, { id: "test_develop" }] }, ctx: { vars: { quick_test_cmd: "q" }, steps: {} } } as unknown as Scope;
    expect(stepQuickTests(scope, "implement", d, "/w")).toEqual({ cmd: "q", dir: "/w" });
    writeFileSync(join(d, "hotfix"), "");
    expect(stepQuickTests(scope, "implement", d, "/w")).toHaveProperty("note");
  });
});

describe("the quick test environment", () => {
  const empty = { FACTORY_AGENT_QUICK_TEST_BASE: "", FACTORY_AGENT_QUICK_TEST_SUITE: "", FACTORY_AGENT_QUICK_TEST_RUN_DIR: "", FACTORY_AGENT_QUICK_TEST_CMD: "", FACTORY_AGENT_QUICK_TEST_DIR: "", FACTORY_AGENT_QUICK_TEST_NOTE: "" };
  it("always has all the names", () => {
    expect(quickTestEnv(undefined)).toEqual(empty);
    expect(quickTestEnv({ note: "n" })).toEqual({ ...empty, FACTORY_AGENT_QUICK_TEST_NOTE: "n" });
    expect(quickTestEnv({ cmd: "c", dir: "/w" })).toEqual({ ...empty, FACTORY_AGENT_QUICK_TEST_CMD: "c", FACTORY_AGENT_QUICK_TEST_DIR: "/w" });
  });
  it("is part of testGateEnv", () => {
    const plain = testGateEnv("/usr/bin", "/data/runs/x", "/no-jdk");
    expect(plain).toMatchObject({ ...empty, FACTORY_TEST_SLOTS_DIR: join("/data", "test-slots"), FACTORY_GATE_CHECKS_FILE: join("/data", "runs", "x", "gate-checks.json"), PATH: [BIN, "/usr/bin"].join(delimiter) });
    const quick = testGateEnv("/usr/bin", "/data/runs/x", "/no-jdk", undefined, { cmd: "c", dir: "/w" });
    expect(quick).toMatchObject({ FACTORY_AGENT_QUICK_TEST_CMD: "c", FACTORY_AGENT_QUICK_TEST_DIR: "/w" });
  });
});

describe("the scratch folder of factory-check", () => {
  it("is made and granted to a sandboxed session only once gate_checks wrote its settings, and never throws", () => {
    const run = mkdtempSync(join(tmpdir(), "gate-scratch-"));
    expect(gateChecksScratch(run)).toEqual([]);
    writeFileSync(join(run, "gate-checks.json"), "{}");
    expect(gateChecksScratch(run)).toEqual([join(run, "gate-checks")]);
    expect(readdirSync(run)).toContain("gate-checks");
    const blocked = mkdtempSync(join(tmpdir(), "gate-scratch-"));
    writeFileSync(join(blocked, "gate-checks.json"), "{}");
    writeFileSync(join(blocked, "gate-checks"), "a file in the way");
    expect(gateChecksScratch(blocked)).toEqual([]);
  });
});

describe("wholeSuite", () => {
  it.each([
    "npm test", "npm run test", "npm run-script test", "npm test --silent", "npm --loglevel warn t", "npm test -- --run", "pnpm test", "yarn test", "bun test",
    "npx vitest run", "npx -y jest --ci", "bunx mocha --reporter=dot",
    "pytest -q", "py.test", "python -m pytest", "python3 -m pytest -x --tb=short", "python -u -m unittest discover -v",
    "gradle test", "gradle clean test --no-daemon", "gradle check -Dorg.gradle.priority=low",
    "mvn -q test", "mvn -B verify", "mvn -T 4 clean test", "mvn -T4 test",
    "go test ./...", "go test -count=1 ./...", "cargo test", "cargo test -q --locked",
  ])("%s asks for the whole suite", (line) => {
    const [tool, ...args] = split(line);
    expect(wholeSuite(tool, args)).toBeUndefined();
  });

  it.each<[string, string]>([
    ["npm --prefix=./other test", "--prefix=./other"], ["npm test -- -t foo", "-t"], ["npm test -- tests/x", "tests/x"], ["npm run test:e2e", "test:e2e"],
    ["pnpm --filter a test", "--filter"], ["pnpm -C sub test", "-C"], ["yarn --cwd sub test", "--cwd"], ["yarn test:unit", "test:unit"], ["bun test --grep x", "--grep"],
    ["npx playwright test", "playwright"], ["npx vitest run -t foo", "-t"], ["npx vitest run --exclude=tests/a.test.ts", "--exclude"], ["npx vitest --root sub", "--root"],
    ["pytest -k foo", "-k"], ["pytest tests/sub", "tests/sub"], ["pytest --rootdir=x", "--rootdir"], ["python -X dev -m pytest", "-X"],
    ["gradle build", "build"], ["gradle :app:test", ":app:test"], ["gradle test --tests Foo", "--tests"], ["gradle -p sub test", "-p"], ["gradle test -x lint", "-x"],
    ["mvn install", "install"], ["mvn -Dtest=Foo test", "-Dtest=Foo"], ["mvn -pl core test", "-pl"], ["mvn -f other/pom.xml test", "-f"],
    ["go test", "test"], ["go test ./pkg/x", "./pkg/x"], ["go test -run=TestX ./...", "-run=TestX"], ["go -C sub test ./...", "-C"],
    ["cargo test name", "name"], ["cargo test --lib", "--lib"], ["cargo test --manifest-path x/Cargo.toml", "--manifest-path"], ["cargo test -- --ignored", "--ignored"],
  ])("%s is kept", (line, word) => {
    const [tool, ...args] = split(line);
    expect(wholeSuite(tool, args)).toContain(word);
  });
});

/** A project folder with one package script, and the environment that names a quick command. */
function project(cmd: string) {
  const d = temp();
  writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { "test:quick": "x" } }));
  return { d, env: { FACTORY_AGENT_QUICK_TEST_CMD: cmd, FACTORY_AGENT_QUICK_TEST_DIR: d, FACTORY_AGENT_QUICK_TEST_NOTE: "" } };
}

describe("quickScriptProblem", () => {
  const { d } = project("");
  it.each(["npm run test:quick", "npm run-script test:quick", 'npm run "test:quick"', "pnpm run 'test:quick' -- --silent", "npm run test:quick --silent", "vitest related"])(
    "%s is fine", (cmd) => expect(quickScriptProblem(cmd, d)).toBeUndefined(),
  );
  it.each(["npm run test:slow", "npm run-script test:slow", "npm test"])("%s names a missing script", (cmd) => expect(quickScriptProblem(cmd, d)).toContain("does not have"));
  it.each([
    "npm --silent run test:quick", "yarn test:quick", "npm exec vitest", 'npm run "a b"', "npm run test:quick --prefix ./other", "pnpm run test:quick --filter a",
    "yarn run test:quick --cwd=sub", "npm run test:quick -w app", "npm run test:quick && npm run other", "npm run $X",
  ])("%s cannot be checked", (cmd) => expect(quickScriptProblem(cmd, d)).toContain("cannot check"));
  it("treats bun test as Bun's own runner, with no package script behind it", () => {
    // the project folder has no `test` script: a script check would wrongly keep this quick command
    expect(quickScriptProblem("bun test tests/quick", d)).toBeUndefined();
    expect(quickScriptProblem("bun test", d)).toBeUndefined();
    expect(quickScriptProblem("bun run test", d)).toContain("does not have");
    const { env } = project("bun test tests/quick");
    expect(quickSwap("bun", ["test"], { ...env, FACTORY_AGENT_QUICK_TEST_DIR: d }, d)).toEqual({ run: "bun test tests/quick" });
  });
  it("needs a readable package.json", () => {
    const empty = temp();
    expect(quickScriptProblem("npm run test:quick", empty)).toContain("cannot be read");
    writeFileSync(join(empty, "package.json"), "{");
    expect(quickScriptProblem("npm run test:quick", empty)).toContain("cannot be read");
  });
});

describe("quickSwap", () => {
  it("swaps in the project folder only", () => {
    const { d, env } = project("vitest related");
    expect(quickSwap("npm", ["test"], env, d)).toEqual({ run: "vitest related" });
    mkdirSync(join(d, "sub"));
    expect(quickSwap("npm", ["test"], env, join(d, "sub")).keep).toContain("project folder");
    expect(quickSwap("npm", ["test"], { ...env, FACTORY_AGENT_QUICK_TEST_DIR: join(d, "missing") }, d).keep).toContain("project folder");
  });
  it("with auto keeps the full run when the affected tests cannot be picked", () => {
    const { d, env } = project("auto");
    expect(quickSwap("npm", ["test"], { ...env, FACTORY_AGENT_QUICK_TEST_DIR: d, FACTORY_AGENT_QUICK_TEST_SUITE: "make check", FACTORY_AGENT_QUICK_TEST_RUN_DIR: d }, d)).toEqual({ keep: "the affected tests could not be picked here" });
  });
  it("keeps with the note, and says nothing without tiers", () => {
    expect(quickSwap("npm", ["test"], { FACTORY_AGENT_QUICK_TEST_NOTE: "why" }, "/")).toEqual({ keep: "why" });
    expect(quickSwap("npm", ["test"], {}, "/")).toBeUndefined();
  });

  const GW = ["-Xmx64m", "-Xms64m", "-Dorg.gradle.appname=gradlew", "-classpath", "gradle/wrapper/gradle-wrapper.jar", "org.gradle.wrapper.GradleWrapperMain"];
  const MW = ["-classpath", ".mvn/wrapper/maven-wrapper.jar", "-Dmaven.multiModuleProjectDirectory=/p", "org.apache.maven.wrapper.MavenWrapperMain"];
  const java = (args: string[]) => {
    const l = javaLaunch(args) as { tool: string; at: number };
    const { d, env } = project("q");
    return quickSwap(l.tool, args.slice(l.at), env, d, args.slice(0, l.at - 1));
  };
  it("looks at a java start as Gradle or Maven, with its options", () => {
    expect(java([...GW, "test"])).toEqual({ run: "q" });
    expect(java([...GW, "build"]).keep).toContain("build");
    expect(java([...MW, "verify"])).toEqual({ run: "q" });
    expect(java([...MW, "install"]).keep).toContain("install");
    expect(java(["-Dtest=Foo", ...MW, "test"]).keep).toContain("-Dtest=Foo");
    expect(javaOptionsProblem(["-Dsurefire.excludes=x"])).toContain("surefire");
  });
});

/** Fake commands that log their name, args, slot marker and the held slots, and exit with the given code. */
function fakes(codes: Record<string, number>) {
  const d = temp();
  const bin = join(d, "bin");
  mkdirSync(bin);
  const log = join(d, "log");
  const slots = join(d, "slots");
  for (const [n, code] of Object.entries(codes)) {
    writeFileSync(join(bin, n), `#!/bin/sh\necho "${n} $* slot=\${FACTORY_IN_TEST_SLOT:-} held=$(ls "${slots}" 2>/dev/null)" >> "${log}"\nexit ${code}\n`);
    chmodSync(join(bin, n), 0o755);
  }
  const run = (cmd: string, args: string[], extra: Record<string, string>) =>
    spawnSync(join(BIN, cmd), args, {
      cwd: d,
      env: {
        ...process.env, PATH: [BIN, bin, process.env.PATH].join(delimiter), FACTORY_TEST_SLOTS_DIR: slots, FACTORY_TEST_SLOT_POLL_MS: "50",
        FACTORY_IN_TEST_SLOT: "", FACTORY_VAR_TEST_SLOTS: "1", FACTORY_AGENT_TEST_WAIT_SEC: "1", FACTORY_AGENT_QUICK_TEST_DIR: d, ...extra,
      },
      encoding: "utf8",
    });
  const hold = () => {
    mkdirSync(join(slots, "slot-1"), { recursive: true });
    writeFileSync(join(slots, "slot-1", "pid"), String(process.pid));
  };
  const lines = () => readFileSync(log, "utf8").trim().split("\n");
  return { d, slots, run, hold, lines };
}

describe("the gate with a quick command", () => {
  it("runs the quick tests instead of a full run, without waiting for a slot, with its exit code", () => {
    const f = fakes({ npm: 0, quickfake: 3 });
    f.hold();
    const r = f.run("npm", ["test"], { FACTORY_AGENT_QUICK_TEST_CMD: "quickfake" });
    expect(r.status).toBe(3);
    expect(f.lines()).toEqual([expect.stringMatching(/^quickfake {2}slot=1 /)]);
    expect(r.stderr).toContain("test gate: running the quick tests instead of this full run: quickfake (quick_test_cmd) — the full suite runs once on the merged develop (test_develop)");
    expect(r.stdout).not.toContain("waiting");
  });

  it("leaves a call inside a slot and a narrow run alone", () => {
    const f = fakes({ npm: 7, npx: 7, quickfake: 0 });
    const quick = { FACTORY_AGENT_QUICK_TEST_CMD: "quickfake" };
    const inside = f.run("npm", ["test"], { ...quick, FACTORY_IN_TEST_SLOT: "1" });
    mkdirSync(join(f.d, "tests"));
    writeFileSync(join(f.d, "tests", "a.test.ts"), "");
    const narrow = f.run("npx", ["vitest", "run", "tests/a.test.ts"], quick);
    for (const r of [inside, narrow]) {
      expect(r.status).toBe(7);
      expect(r.stderr).not.toContain("test gate:");
    }
    expect(f.lines().map((l) => l.split(" ")[0])).toEqual(["npm", "npx"]);
  });

  it.each([126, 127])("runs the full command once through a slot when the quick one exits %i", (code) => {
    const f = fakes({ npm: 7, quickfake: code });
    const r = f.run("npm", ["test"], { FACTORY_AGENT_QUICK_TEST_CMD: "quickfake" });
    expect(r.status).toBe(7);
    expect(r.stderr).toContain(`test gate: the quick test command could not run (exit ${code}) — running the full suite`);
    expect(f.lines()).toHaveLength(2);
    expect(f.lines()[1]).toBe("npm test slot=1 held=slot-1");
    expect(readdirSync(f.slots)).toEqual([]);
  });

  it("says why it keeps a full run", () => {
    const f = fakes({ npm: 7 });
    const r = f.run("npm", ["test"], { FACTORY_AGENT_QUICK_TEST_NOTE: "a hotfix is tested in full on main" });
    expect(r.status).toBe(7);
    expect(r.stderr).toContain("test gate: full test run through a test slot — a hotfix is tested in full on main");
    expect(f.lines()).toEqual(["npm test slot=1 held=slot-1"]);
  });
});
