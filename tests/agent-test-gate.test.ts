import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync,mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { keychainGuardProblem, testGateEnv } from "../src/agents/run.js";
import { TOOLS_DIR } from "../src/engine/guards.js";
import { KEYCHAIN_SUBCOMMANDS } from "../src/steps/claude.js";
// @ts-expect-error a plain ES module of the tools folder, without types
import { gatedArgs, isNarrowTestRun, isTestCommand, KEYCHAIN_NEVER, keychainRefusal } from "../tools/agent-bin/_gate.mjs";

const BIN = resolve("tools/agent-bin");

/** A folder with fake commands that write their name, args, nice value and slot marker to `log`. */
function fakes(names: string[]) {
  const d = mkdtempSync(join(tmpdir(), "gate-"));
  const bin = join(d, "bin");
  mkdirSync(bin);
  const log = join(d, "log");
  for (const n of names) {
    const f = join(bin, n);
    writeFileSync(f, `#!/bin/sh\necho "${n} $* nice=$(ps -o nice= -p $$ | tr -d ' ') slot=\${FACTORY_IN_TEST_SLOT:-} agent=\${FACTORY_TEST_SLOT_AGENT:-}" >> "${log}"\nexit 7\n`);
    chmodSync(f, 0o755);
  }
  return { d, bin, log, slots: join(d, "slots") };
}
const run = (f: ReturnType<typeof fakes>, cmd: string, args: string[], extra: Record<string, string> = {}) =>
  spawnSync(join(BIN, cmd), args, {
    env: { ...process.env, PATH: [BIN, f.bin, process.env.PATH].join(delimiter), FACTORY_TEST_SLOTS_DIR: f.slots, FACTORY_TEST_SLOT_POLL_MS: "50", FACTORY_IN_TEST_SLOT: "", ...extra },
    encoding: "utf8",
    timeout: 20_000,
  });

describe("isTestCommand", () => {
  it.each([
    ["npm", ["test"]], ["npm", ["run", "test"]], ["npm", ["run", "test:unit"]], ["npm", ["exec", "vitest"]], ["npm", ["t"]],
    ["npx", ["vitest", "run", "tests/a.test.ts"]], ["npx", ["--yes", "jest"]], ["npx", ["playwright", "test"]],
    ["pnpm", ["test"]], ["yarn", ["test:e2e"]], ["pytest", ["-q"]], ["python3", ["-m", "pytest", "tests"]], ["python", ["-m", "unittest"]],
    ["gradle", ["test"]], ["gradle", [":app:check"]], ["mvn", ["-q", "verify"]], ["go", ["test", "./..."]], ["cargo", ["test"]],
  ])("%s %j is a test run", (name, args) => expect(isTestCommand(name, args)).toBe(true));

  it.each([
    ["npm", ["ci"]], ["npm", ["run", "build"]], ["npm", ["install", "vitest"]], ["npx", ["tsc", "--noEmit"]], ["npx", ["prettier", "--check", "."]],
    ["python3", ["-c", "print(1)"]], ["python3", ["script.py"]], ["gradle", ["assemble"]], ["go", ["build"]], ["go", ["vet"]], ["cargo", ["build"]],
    ["yarn", ["install"]], ["git", ["status"]],
  ])("%s %j is not", (name, args) => expect(isTestCommand(name, args)).toBe(false));
});

describe("isNarrowTestRun", () => {
  // Real files: the gate only exempts a file that exists.
  const REAL = ["tests/test-slot.test.ts", "tests/agent-test-gate.test.ts", "tests/agent-java-gate.test.ts", "tests/agents.test.ts", "tests/audit.test.ts", "tests/auth.test.ts"];
  const files = (n: number) => REAL.slice(0, n).join(" ");

  it.each([
    "npx vitest run tests/test-slot.test.ts", "npx vitest tests/test-slot.test.ts tests/agent-test-gate.test.ts", "npm test -- tests/test-slot.test.ts",
    "npm test tests/test-slot.test.ts", "npm test --silent -- tests/test-slot.test.ts", "npm run test -- tests/test-slot.test.ts", "pnpm test tests/test-slot.test.ts",
    "npm exec vitest -- run tests/test-slot.test.ts", "npm exec -- vitest run --changed",
    "npx vitest run --changed", "npx vitest run --changed main", "npm test -- --changed=main", "npx vitest related src/a.ts",
    "npx jest --onlyChanged", "npx jest -o", "npx jest --findRelatedTests src/a.js", "npx jest tests/agent-java-gate.test.ts",
    "npx vitest run --config vitest.config.ts tests/test-slot.test.ts", "npx vitest run --exclude tests/agent-test-gate.test.ts tests/test-slot.test.ts",
    "npx vitest run --coverage tests/test-slot.test.ts",
    "pytest tests/test-slot.test.ts", "pytest -xvs tests/test-slot.test.ts", "pytest tests/test-slot.test.ts::test_a", "pytest tests/test-slot.test.ts::test_a[1]",
    "pytest -o console_output_style=classic tests/test-slot.test.ts", "python3 -m pytest tests/test-slot.test.ts",
    "npx playwright test tests/agents.test.ts", `npx vitest run ${files(5)}`,
  ])("%s is narrow", (line) => {
    const [name, ...args] = line.split(" ");
    expect(isNarrowTestRun(name, args)).toBe(true);
  });

  it.each([
    "npm test", "npx vitest run", "npx vitest run tests/", "npx vitest run --config vitest.config.ts",
    "npx vitest run -c vitest.config.ts", `npx vitest run ${files(6)}`, "npm test -- --reporter verbose",
    "npx vitest run -t name", "npx vitest run --exclude tests/test-slot.test.ts", "npx vitest run --changed=false",
    // a folder, a glob, a pattern or a shared part of a name, alone or next to a file
    "pytest tests/ tests/test-slot.test.ts", "pytest -x tests tests/test-slot.test.ts", "npx vitest run tests tests/test-slot.test.ts",
    "npx vitest run tests/*.test.ts", "npx vitest run tests/**/*.ts", "npx jest .*\\.ts", "npx vitest run .test.ts", "npx vitest run test.ts",
    // a bare file name is a substring of many paths, and a missing path selects nothing the gate can check
    "npx vitest run test-slot.test.ts", "npx vitest run index.test.ts tests/test-slot.test.ts", "npx vitest run tests/missing.test.ts",
    // options of another runner, and values of options, select nothing
    "pytest -o console_output_style=classic", "pytest -o cache_dir=x.py", "pytest --changed", "pytest --ignore tests/test_x.py",
    "pytest -c conf.py", "pytest --pyargs pkg.py", "npm test -- -o", "npx vitest run -o", "npx jest --changed",
    "npx jest --onlyChanged --all", "npx jest --setupFiles a.js b.js", "npx vitest run --unknown tests/a.test.ts",
    // npm keeps these options for itself
    "npm test --changed", "npm test --userconfig x.js", "npm exec vitest --changed",
    "pytest", "pytest tests", "python -m unittest tests/test_x.py", "gradle test --tests Foo", "go test ./pkg", "cargo test", "mvn verify",
  ])("%s is full", (line) => {
    const [name, ...args] = line.split(" ");
    expect(isNarrowTestRun(name, args)).toBe(false);
  });

  it("a folder with the name of a test file is a full run", () => {
    const d = join(mkdtempSync(join(tmpdir(), "gate-dir-")), "chart.js");
    mkdirSync(d);
    expect(isNarrowTestRun("pytest", [d])).toBe(false);
  });
});

const GW = ["-Xmx64m", "-Dorg.gradle.appname=gradlew", "-classpath", "/p/gradle/wrapper/gradle-wrapper.jar", "org.gradle.wrapper.GradleWrapperMain"];
const MW = ["-classpath", "/p/.mvn/wrapper/maven-wrapper.jar", "org.apache.maven.wrapper.MavenWrapperMain"];
const CW = ["-Dmaven.home=/m", "-classpath", "/m/boot/plexus-classworlds.jar", "org.codehaus.plexus.classworlds.launcher.Launcher"];

describe("isTestCommand for java (wrappers)", () => {
  it.each([
    [[...GW, "test"]], [[...GW, ":app:test"]], [[...GW, "check"]], [[...GW, "build"]], [[...GW, "integrationTest"]], [[...GW, "install"]],
    [["-jar", "/p/gradle/wrapper/gradle-wrapper.jar", "test"]], [[...MW, "verify"]], [[...MW, "test"]], [[...CW, "-q", "test"]],
  ])("%j is a test run", (args) => expect(isTestCommand("java", args)).toBe(true));

  it.each([
    [[...GW, "assemble"]], [[...GW, "dependencies"]], [[...GW, "--version"]], [[...GW, "compileJava"]], [[...MW, "compile"]], [[...CW, "compile"]],
    [["-version"]], [["-jar", "app.jar", "test"]], [["-cp", "x", "com.acme.Main", "test"]],
    [["-jar", "other.jar", "org.gradle.wrapper.GradleWrapperMain", "test"]],
    [["-cp", "x", "com.acme.Main", "org.gradle.wrapper.GradleWrapperMain", "test"]],
    [["-cp", "org.gradle.wrapper.GradleWrapperMain", "com.acme.Main", "test"]],
    [["-m", "mod/org.gradle.wrapper.GradleWrapperMain", "test"]],
    [["@argfile", "org.gradle.wrapper.GradleWrapperMain", "test"]],
  ])("%j is not", (args) => expect(isTestCommand("java", args)).toBe(false));
});

describe("gatedArgs", () => {
  it("gives a Gradle run a low-priority daemon, in the right place", () => {
    expect(gatedArgs("gradle", ["test"])).toEqual(["-Dorg.gradle.priority=low", "test"]);
    expect(gatedArgs("java", [...GW, "test"])).toEqual([...GW, "-Dorg.gradle.priority=low", "test"]);
    expect(gatedArgs("java", ["-jar", "/p/gradle-wrapper.jar", "test"])).toEqual(["-jar", "/p/gradle-wrapper.jar", "-Dorg.gradle.priority=low", "test"]);
  });
  it("leaves a call that sets a priority, Maven and other programs alone", () => {
    expect(gatedArgs("gradle", ["test", "--priority=normal"])).toEqual(["test", "--priority=normal"]);
    expect(gatedArgs("gradle", ["-Dorg.gradle.priority=normal", "test"])).toEqual(["-Dorg.gradle.priority=normal", "test"]);
    expect(gatedArgs("mvn", ["verify"])).toEqual(["verify"]);
    expect(gatedArgs("java", [...MW, "verify"])).toEqual([...MW, "verify"]);
    const app = ["-cp", "x", "com.acme.Main", "org.gradle.wrapper.GradleWrapperMain", "test"];
    expect(gatedArgs("java", app)).toEqual(app);
  });
});

describe("tools/agent-bin", () => {
  it("runs a test command through a test slot, at low priority, and passes its output and exit code through", () => {
    const f = fakes(["npx"]);
    const r = run(f, "npx", ["vitest", "run"]);
    expect(r.status).toBe(7);
    const line = readFileSync(f.log, "utf8").trim();
    expect(line).toMatch(/^npx vitest run nice=\d+ slot=1 agent=$/);
    expect(Number(/nice=(\d+)/.exec(line)![1])).toBeGreaterThanOrEqual(10);
    // the slot is free again
    expect(readdirSync(f.slots)).toEqual([]);
  });

  it("runs any other command unchanged: same priority, no slot", () => {
    const f = fakes(["npm"]);
    const r = run(f, "npm", ["run", "build"]);
    expect(r.status).toBe(7);
    expect(readFileSync(f.log, "utf8").trim()).toMatch(/^npm run build nice=\d+ slot= agent=$/);
    expect(() => readdirSync(f.slots)).toThrow();
  });

  it("does not ask for a second slot inside a slot, so `npm test` calling `npx vitest` cannot wait for itself", () => {
    const f = fakes(["npx"]);
    const r = run(f, "npx", ["vitest"], { FACTORY_IN_TEST_SLOT: "1", FACTORY_VAR_TEST_SLOTS: "1" });
    expect(r.status).toBe(7);
    expect(readFileSync(f.log, "utf8")).toContain("npx vitest");
    expect(() => readdirSync(f.slots)).toThrow();
  });

  /** Makes `slot-1` under `parts` held by a live process (this one). */
  const hold = (f: ReturnType<typeof fakes>, ...parts: string[]) => {
    const slot = join(f.slots, ...parts, "slot-1");
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "pid"), String(process.pid));
    return slot;
  };

  it.each([
    ["pytest", ["-q"]],
    ["npm", ["test"]],
    ["pytest", ["tests/", "tests/test-slot.test.ts"]],
    ["pytest", ["-o", "console_output_style=classic"]],
    ["npx", ["vitest", "run", "tests/**/*.test.ts"]],
  ])("%s %j is a full run: when no slot comes free in the wait it does not start", (cmd, args) => {
    const f = fakes([cmd]);
    const slot = hold(f);
    const r = run(f, cmd, args, { FACTORY_VAR_TEST_SLOTS: "1", FACTORY_AGENT_TEST_WAIT_SEC: "1" });
    expect(r.status).toBe(75);
    expect(r.stdout).toContain("waiting for a free slot");
    expect(r.stdout).toContain("single test files do not wait");
    expect(r.stderr).toContain("the full test run did not start");
    expect(existsSync(f.log)).toBe(false);
    expect(readFileSync(join(slot, "pid"), "utf8")).toBe(String(process.pid));
    expect(readdirSync(f.slots)).toEqual(["slot-1"]);
  });

  it.each([
    ["npx", ["vitest", "run", "tests/test-slot.test.ts"]],
    ["npm", ["test", "--", "tests/test-slot.test.ts"]],
    ["npx", ["vitest", "run", "--changed"]],
    ["npm", ["test", "--", "--changed"]],
    ["pytest", ["tests/test-slot.test.ts::test_a"]],
  ])("%s %j is a narrow run: it does not wait and takes no slot, at low priority", (cmd, args) => {
    const f = fakes([cmd]);
    hold(f);
    const t = Date.now();
    const r = run(f, cmd, args, { FACTORY_VAR_TEST_SLOTS: "1", FACTORY_AGENT_TEST_WAIT_SEC: "30" });
    expect(r.status).toBe(7);
    expect(Date.now() - t).toBeLessThan(5000);
    expect(r.stdout).not.toContain("waiting");
    const line = readFileSync(f.log, "utf8").trim();
    expect(line).toMatch(/ nice=\d+ slot=1 agent=$/);
    expect(Number(/nice=(\d+)/.exec(line)![1])).toBeGreaterThanOrEqual(10);
    expect(readdirSync(f.slots)).toEqual(["slot-1"]);
  });

  it("a narrow run is not held back by a full workspace slot", () => {
    const f = fakes(["npx"]);
    hold(f, "workspaces", "team-a");
    const r = run(f, "npx", ["vitest", "run", "tests/test-slot.test.ts"], { FACTORY_WORKSPACE: "team-a", FACTORY_WORKSPACE_TEST_SLOTS: "1", FACTORY_AGENT_TEST_WAIT_SEC: "30" });
    expect(r.status).toBe(7);
    expect(r.stdout).not.toContain("waiting");
    expect(readdirSync(f.slots)).toEqual(["workspaces"]);
  });

  it("without a slots folder setting nothing is gated", () => {
    const f = fakes(["npx"]);
    const r = run(f, "npx", ["vitest"], { FACTORY_TEST_SLOTS_DIR: "" });
    expect(r.status).toBe(7);
    expect(readFileSync(f.log, "utf8").trim()).toMatch(/slot= agent=$/);
  });

  it("says so when the command does not exist", () => {
    const f = fakes([]);
    // only node (which the wrappers need) and an empty folder besides the gate
    const nodeOnly = join(f.d, "node-only");
    mkdirSync(nodeOnly);
    symlinkSync(process.execPath, join(nodeOnly, "node"));
    const r = spawnSync(join(BIN, "cargo"), ["test"], { env: { ...process.env, PATH: [BIN, f.bin, nodeOnly].join(delimiter) }, encoding: "utf8" });
    expect(r.status).toBe(127);
    expect(r.stderr).toContain("cargo: command not found");
  });
});

describe("testGateEnv", () => {
  it("puts the gate first on the PATH once, and names the slots folder next to runs/", () => {
    const gate = join(TOOLS_DIR, "agent-bin");
    const env = testGateEnv(["/usr/bin", gate, "/bin"].join(delimiter), "/data/runs/20261014-1");
    expect(env.PATH).toBe([gate, "/usr/bin", "/bin"].join(delimiter));
    expect(env.FACTORY_TEST_SLOTS_DIR).toBe(join("/data", "test-slots"));
    expect(testGateEnv(undefined, "/d/runs/x").PATH).toBe(gate);
  });
});

// No test here reaches a real Keychain: a fake `security` is before /usr/bin on the PATH, or only `node` is there.
describe("the Keychain guard", () => {
  it.each([
    "dump-keychain", "find-generic-password -s x -w", "find-internet-password -s h", "delete-generic-password", "delete-certificate",
    "-q dump-keychain", "-qv find-generic-password", "-- dump-keychain", "-i", "-qi", "-p x>", "-z list-keychains", "", "dump", "find-g",
    "DELETE-generic-password", "find-generic-password -a u -w -s Claude Code-credentials",
  ])("refuses `security %s`", (line) => {
    expect(keychainRefusal(line ? line.split(" ") : [])).toEqual(expect.any(String));
  });

  it.each(["list-keychains", "-h", "dump-trust-settings", "find-certificate -a", "-q list-keychains"])("allows `security %s`", (line) => {
    expect(keychainRefusal(line.split(" "))).toBeUndefined();
  });

  it("refuses every subcommand Claude denies", () => {
    expect(KEYCHAIN_NEVER).toEqual([...KEYCHAIN_SUBCOMMANDS]);
    for (const s of KEYCHAIN_SUBCOMMANDS) expect(keychainRefusal([s === "delete-" ? "delete-generic-password" : s]), s).toEqual(expect.any(String));
  });

  const onPath = (f: ReturnType<typeof fakes>) => {
    const path = [BIN, f.bin, process.env.PATH].join(delimiter);
    expect(path.split(delimiter).slice(0, 2)).toEqual([BIN, f.bin]);
  };

  it("exits 1 with a message and never calls `security`", () => {
    const f = fakes(["security"]);
    onPath(f);
    const r = run(f, "security", ["-q", "find-generic-password", "-s", "x"]);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refused in an agent step");
    expect(r.stderr).toContain("fake Keychain");
    expect(existsSync(f.log)).toBe(false);
  });

  it("passes another subcommand to the next `security` on the PATH", () => {
    const f = fakes(["security"]);
    onPath(f);
    const r = run(f, "security", ["list-keychains"]);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(7);
    expect(readFileSync(f.log, "utf8")).toContain("security list-keychains");
  });

  it("refuses even when there is no `security` to call", () => {
    const d = mkdtempSync(join(tmpdir(), "gate-node-"));
    const empty = join(d, "empty");
    const node = join(d, "node");
    mkdirSync(empty);
    mkdirSync(node);
    symlinkSync(process.execPath, join(node, "node"));
    const r = spawnSync(join(BIN, "security"), ["dump-keychain"], { env: { PATH: [BIN, empty, node].join(delimiter) }, encoding: "utf8", timeout: 20_000 });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refused in an agent step");
  });

  it("is executable as committed", () => {
    expect(statSync(join(BIN, "security")).mode & 0o111).toBe(0o111);
  });

  it("reports a missing or non-executable wrapper", () => {
    const d = mkdtempSync(join(tmpdir(), "gate-guard-"));
    expect(keychainGuardProblem(d)).toContain(join(d, "security"));
    writeFileSync(join(d, "security"), "#!/bin/sh\n");
    chmodSync(join(d, "security"), 0o644);
    expect(keychainGuardProblem(d)).toContain("missing or not executable");
    chmodSync(join(d, "security"), 0o755);
    expect(keychainGuardProblem(d)).toBeUndefined();
    expect(keychainGuardProblem(BIN)).toBeUndefined();
  });
});
