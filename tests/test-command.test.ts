// test-budget: 30 s alone under a load average of 43, where vitest's module transform takes ~85% of the time; the tests call only pure functions and start no process.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript tool, no types
import { commandReading, exceptCommand, onlyCommand, testRunner } from "../tools/test-command.mjs";

const files = new Set(["tests/a.test.ts", "tests/big.test.ts", "tests/b.test.ts", "tests/test_a.py", "tests/test_big.py"]);
const exists = (f: string) => files.has(f);
const all = () => true;
const init = fileURLToPath(new URL("../tools/gradle-exclude-tests.gradle", import.meta.url));
const only = (cmd: string, t: string[], o: object = {}): string => onlyCommand(cmd, t, { exists, ...o });
const except = (cmd: string, t: string[], o: object = {}): string => exceptCommand(cmd, t, { exists, ...o });

describe("onlyCommand", () => {
  it.each([
    ["vitest", "vitest run tests/ --coverage", ["tests/a.test.ts"], "vitest run --coverage 'tests/a.test.ts'"],
    ["jest", "jest -c jest.config.js src", ["tests/a.test.ts"], "jest -c jest.config.js 'tests/a.test.ts'"],
    ["pytest", "pytest -q tests/", ["tests/test_a.py"], "pytest -q 'tests/test_a.py'"],
    ["go", "go test -count=1 ./...", ["example.com/m/pkg"], "go test -count=1 'example.com/m/pkg'"],
    ["gradle", "./gradlew test", ["com.acme.A", "B"], "./gradlew test --tests 'com.acme.A' --tests 'B'"],
    ["maven", "mvn -q test", ["com.acme.A", "B"], "mvn -q test -Dtest='com.acme.A,B' -Dsurefire.failIfNoSpecifiedTests=false"],
  ])("%s: path selectors are replaced", (_n, cmd, t, want) => {
    expect(only(cmd, t)).toBe(want);
  });

  it.each([
    "vitest run --unknown tests/",
    "vitest run --unknown=1 tests/",
    "vitest run --unknown --coverage tests/",
    "vitest run --no-thing",
    "jest --unknown src",
    "jest --unknown=1",
    "pytest --cov src",
    "pytest --cov=src",
    "go test -tags x ./...",
    "go test -foo=1 ./...",
    "./gradlew --foo bar test",
    "./gradlew --foo=1 test",
    "mvn --foo bar test",
    "mvn --foo=1 test",
  ])("unknown flag is refused: %s", (cmd) => {
    const t = cmd.startsWith("go") ? ["example.com/m/pkg"] : cmd.startsWith("mvn") || cmd.startsWith("./g") ? ["A"] : cmd.startsWith("pytest") ? ["tests/test_a.py"] : ["tests/a.test.ts"];
    expect(only(cmd, t)).toBe("");
  });

  it("keeps the older loose flag reading with skipBad", () => {
    expect(only("vitest run --unknown --coverage tests/", ["tests/a.test.ts"], { skipBad: true })).toBe("vitest run --unknown --coverage 'tests/a.test.ts'");
  });

  it.each([
    ["vitest", "vitest run", "a'b.test.ts"],
    ["jest", "jest", "a;b.test.ts"],
    ["pytest", "pytest", "$(x).py"],
    ["go", "go test ./...", "a b"],
    ["maven", "mvn test", "a;b"],
    ["gradle", "./gradlew test", "a;b"],
  ])("%s: a target with shell characters gives no command", (_n, cmd, bad) => {
    const good = { vitest: "tests/a.test.ts", jest: "tests/a.test.ts", pytest: "tests/test_a.py", go: "example.com/m/pkg", maven: "A", gradle: "A" }[_n as string] as string;
    expect(only(cmd, [good, bad])).toBe("");
  });

  it("skipBad drops the bad targets", () => {
    expect(only("vitest run", ["tests/a.test.ts", "a'b.test.ts"], { skipBad: true })).toBe("vitest run 'tests/a.test.ts'");
  });

  it("leaves out missing files, and gives nothing when none is left", () => {
    expect(only("vitest run", ["tests/gone.test.ts", "tests/a.test.ts"])).toBe("vitest run 'tests/a.test.ts'");
    expect(only("vitest run", ["tests/gone.test.ts"])).toBe("");
  });

  it.each([
    ["vitest", "vitest run", (i: number) => `t${i}.test.ts`],
    ["jest", "jest", (i: number) => `t${i}.test.ts`],
    ["pytest", "pytest", (i: number) => `t${i}.py`],
    ["go", "go test ./...", (i: number) => `example.com/m/p${i}`],
    ["gradle", "./gradlew test", (i: number) => `C${i}`],
    ["maven", "mvn test", (i: number) => `C${i}`],
  ])("%s: 500 targets are fine, 501 are not, and the length is limited", (_n, cmd, name) => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => name(i));
    expect(onlyCommand(cmd, list(500), { exists: all })).toContain(name(499));
    expect(onlyCommand(cmd, list(501), { exists: all })).toBe("");
    expect(onlyCommand(cmd, list(20), { exists: all, maxChars: 50 })).toBe("");
  });

  it("refuses a package script that names paths", () => {
    expect(only("npm test", ["tests/a.test.ts"], { packageJson: { scripts: { test: "vitest run tests/" } } })).toBe("");
    expect(only("npm test", ["tests/a.test.ts"], { packageJson: { scripts: { test: "vitest run" } } })).toBe("npm test -- 'tests/a.test.ts'");
  });

  it("refuses an existing -Dtest and --tests", () => {
    expect(only("mvn test -Dtest=Foo", ["A"])).toBe("");
    expect(only("./gradlew test --tests Foo", ["A"])).toBe("");
  });
});

describe("exceptCommand", () => {
  it("vitest keeps its path selector and adds --exclude", () => {
    expect(except("vitest run tests/ --coverage", ["tests/big.test.ts", "tests/b.test.ts"])).toBe("vitest run tests/ --coverage --exclude 'tests/big.test.ts' --exclude 'tests/b.test.ts'");
    expect(except("npm test", ["tests/big.test.ts"], { packageJson: { scripts: { test: "vitest run tests/" } } })).toBe("npm test -- --exclude 'tests/big.test.ts'");
    expect(except("vitest run -r app", ["tests/big.test.ts"])).toBe("");
  });

  it("jest ignores the files, anchored at the root", () => {
    expect(except("jest --ci src", ["tests/big.test.ts"])).toBe("jest --ci src --testPathIgnorePatterns '/node_modules/' '<rootDir>/tests/big\\.test\\.ts$'");
  });

  it.each([
    ["package.json jest key", "jest --ci src", { packageJson: { jest: { testPathIgnorePatterns: ["/x/"] } } }],
    ["a config file", "jest --ci src", { configFiles: ["jest.config.js"] }],
    ["--rootDir", "jest --rootDir app", {}],
    ["--config", "jest -c jest.config.js", {}],
  ])("jest refuses with %s", (_n, cmd, o) => {
    expect(except(cmd, ["tests/big.test.ts"], o)).toBe("");
  });

  it("pytest ignores the files, after an install part", () => {
    expect(except("npm ci && pytest -q tests/", ["tests/test_big.py"])).toBe("npm ci && pytest -q tests/ --ignore='tests/test_big.py'");
  });

  it("pytest refuses when the command names a file or a node id", () => {
    expect(except("pytest tests/test_big.py", ["tests/test_big.py"])).toBe("");
    expect(except("pytest tests/test_a.py::test_x", ["tests/test_big.py"])).toBe("");
    expect(except("pytest tests/test_big.py tests/test_a.py", ["tests/test_big.py", "tests/test_a.py"])).toBe("");
  });

  it.each([
    ["plain", "mvn -q test"],
    ["with a -Dtest", "mvn test -Dtest=Foo"],
    ["with a path-like option", "mvn -q test -pl core"],
  ])("maven has no all-but command (%s)", (_n, cmd) => {
    // `-Dtest='!A'` would replace Surefire's default includes and run classes `mvn test` skips.
    expect(except(cmd, ["com.acme.Big", "Slow"])).toBe("");
  });

  it("jest normalises leading ./ and repeated separators before matching", () => {
    const want = "jest --ci src --testPathIgnorePatterns '/node_modules/' '<rootDir>/tests/big\\.test\\.ts$'";
    expect(except("jest --ci src", ["./tests/big.test.ts"], { exists: all })).toBe(want);
    expect(except("jest --ci src", ["tests//big.test.ts"], { exists: all })).toBe(want);
    expect(except("jest --ci src", ["./tests//big.test.ts"], { exists: all })).toBe(want);
  });

  it("vitest keeps the leading ./ as given (it does not match on it)", () => {
    expect(except("vitest run", ["./tests/big.test.ts"], { exists: all })).toBe("vitest run --exclude './tests/big.test.ts'");
  });

  it("gradle uses the init script", () => {
    expect(except("./gradlew test", ["com.acme.Big", "Slow"])).toBe(`./gradlew test -I '${init}' -Dfactory.excludeTests='com.acme.Big,Slow'`);
    expect(except("./gradlew test", ["Big"], { initScript: "/tmp/a b/x.gradle" })).toBe("");
    expect(except("./gradlew test", ["Big"], { initScript: "/tmp/../x.gradle" })).toBe("");
    expect(except("./gradlew test --tests Foo", ["Big"])).toBe("");
  });

  it("go has no exclusion", () => {
    expect(except("go test ./...", ["example.com/m/pkg"])).toBe("");
  });

  it.each(["make check", "cargo test", "vitest run | tee x", "pytest; true"])("refuses %s", (cmd) => {
    expect(except(cmd, ["tests/a.test.ts"])).toBe("");
    expect(only(cmd, ["tests/a.test.ts"])).toBe("");
  });

  it.each([
    ["vitest", "vitest run --unknown tests/"],
    ["vitest", "vitest run --unknown=1"],
    ["jest", "jest --unknown src"],
    ["pytest", "pytest --cov src"],
    ["gradle", "./gradlew --foo bar test"],
    ["maven", "mvn --foo bar test"],
  ])("%s: unknown flag is refused: %s", (_n, cmd) => {
    expect(except(cmd, ["Big"], { exists: all })).toBe("");
  });

  it.each([
    ["vitest", "vitest run", "a'b.test.ts", "tests/big.test.ts", {}],
    ["jest", "jest", "a;b.test.ts", "tests/big.test.ts", {}],
    ["pytest", "pytest -q", "../x.py", "tests/test_big.py", {}],
    ["pytest", "pytest -q", "/etc/x.py", "tests/test_big.py", {}],
    ["gradle", "./gradlew test", "a;b", "Big", {}],
  ])("%s: a target with shell characters gives no command (%s)", (_n, cmd, bad, good, o) => {
    expect(except(cmd, [good, bad], o)).toBe("");
  });

  it("leaves out missing files, and gives nothing when none is left", () => {
    expect(except("vitest run", ["tests/gone.test.ts", "tests/big.test.ts"])).toBe("vitest run --exclude 'tests/big.test.ts'");
    expect(except("vitest run", ["tests/gone.test.ts"])).toBe("");
  });

  it.each([
    ["vitest", "vitest run", (i: number) => `t${i}.test.ts`, {}],
    ["jest", "jest", (i: number) => `t${i}.test.ts`, {}],
    ["pytest", "pytest", (i: number) => `t${i}.py`, {}],
    ["gradle", "./gradlew test", (i: number) => `C${i}`, {}],
  ])("%s: 500 targets are fine, 501 are not, and the length is limited", (_n, cmd, name, o) => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => name(i));
    expect(exceptCommand(cmd, list(500), { exists: all, maxChars: Infinity, ...o })).toContain("499");
    expect(exceptCommand(cmd, list(501), { exists: all, ...o })).toBe("");
    expect(exceptCommand(cmd, list(20), { exists: all, maxChars: 50, ...o })).toBe("");
  });

});

describe("testRunner", () => {
  it("names the runner of the last part", () => {
    expect(testRunner("npm ci && pytest -q")).toEqual({ name: "pytest", kind: "python" });
    expect(testRunner("npm test", { packageJson: { scripts: { test: "jest --ci" } } })).toEqual({ name: "jest", kind: "file" });
    expect(testRunner("make check")).toBeNull();
  });
});

describe("commandReading", () => {

  it.each(["npx vitest run", "vitest run --coverage", "jest --ci", "pytest -q tests/", "python3 -m pytest -q", "go test ./...", "./gradlew test", "mvn -q test", "npm ci && npx vitest run"])("readable: %s", (cmd) => {
    expect(commandReading(cmd).reading).toBe("readable");
  });

  it.each(["npm test", "pnpm run test", "yarn test", "cd app && npm test", "npm run test:unit", "make test", "cargo test", "bundle exec rspec", "", "auto"])("unknown: %s", (cmd) => {
    expect(commandReading(cmd)).toEqual({ reading: "unknown" });
  });

  it.each([
    ["npx vitest --watch", "vitest", false],
    ["jest --watchAll", "jest", false],
    ["pytest --cov=src", "pytest", false],
    ["npm test -- --coverage", "package script", false],
    ["npm test | tee log", "package script", true],
    ["vitest run > out.txt", "vitest", true],
    ["pytest; true", "pytest", true],
    ["./gradlew test --tests Foo", "gradle", false],
  ])("unreadable: %s", (cmd, runner, shellSigns) => {
    expect(commandReading(cmd)).toEqual({ reading: "unreadable", runner, shellSigns });
  });
});
