import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { contractsEnv, contractsState, parseContractsSection } from "../src/contracts/config.js";
import { detectRunner, filesOfTool, groupFiles, outcomeOf, resultLine, runnerCommand, runnerEnv, selectFiles, unsupportedLine } from "../src/contracts/command.js";
import { describeSettings, isCovered } from "../src/settings/describe.js";

const ok = (t: string) => {
  const s = parseContractsSection(t);
  if (s.kind !== "ok") throw new Error(JSON.stringify(s));
  return s.contracts;
};
const bad = (t: string) => {
  const s = parseContractsSection(t);
  if (s.kind !== "bad") throw new Error(JSON.stringify(s));
  return s.reason;
};

describe("the contracts section", () => {
  it("is none without text or key", () => {
    expect(parseContractsSection(undefined)).toEqual({ kind: "none" });
    expect(parseContractsSection("vars:\n  test_cmd: make\n")).toEqual({ kind: "none" });
  });
  it("fills in the defaults of a good section", () => {
    expect(ok("contracts:\n  paths: [tests/contracts/**/*.test.ts]\n")).toEqual({ enabled: true, paths: ["tests/contracts/**/*.test.ts"], switch_env: "FOUNDRY_CONTRACT", tools: {} });
    expect(ok("contracts:\n  paths: [a]\n  switch_env: MY_SIDE\n  tools: { gh: nightly, git: release }\n")).toMatchObject({ switch_env: "MY_SIDE", tools: { gh: "nightly", git: "release" } });
  });
  it("is bad with one safe line", () => {
    for (const t of ["contracts: [", "contracts: 5", "contracts: {}", "contracts:\n  paths: [a]\n  extra: 1", "contracts:\n  paths: [/etc/x]", "contracts:\n  paths: [a/../b]", "contracts:\n  paths: ['*/*/*/*/*/*/x']", "contracts:\n  paths: [a]\n  tools: { Gh: nightly }", "contracts:\n  paths: [a]\n  tools: { gh: weekly }", "contracts:\n  paths: [a]\n  switch_env: PATH", "contracts:\n  paths: [a]\n  switch_env: LD_PRELOAD", "contracts:\n  paths: [a]\n  switch_env: lower"]) {
      const r = bad(t);
      expect(r).not.toMatch(/\n/);
      expect(r.length).toBeLessThan(201);
    }
  });
  it("never shows a hostile key", () => {
    const r = bad(`contracts:\n  paths: [a]\n  "evil\\u001b[31m\\nkey${"x".repeat(500)}": 1\n`);
    expect(r).not.toMatch(/evil|xxxx|\u001b/);
    expect(bad(`contracts:\n  "bad\\nname${"y".repeat(100)}": 1\n`)).not.toMatch(/yyyy|bad/);
  });
  it("gives one line for each state", () => {
    const good = parseContractsSection("contracts:\n  paths: [a]\n");
    expect(contractsState(true, good)).toBe("on");
    expect(contractsState(false, good)).toMatch(/Foundry settings/);
    expect(contractsState(true, { kind: "none" })).toMatch(/no contracts section/);
    expect(contractsState(true, { kind: "bad", reason: "x" })).toMatch(/ignored: x/);
    expect(contractsState(true, parseContractsSection("contracts:\n  enabled: false\n  paths: [a]\n"))).toMatch(/contracts.enabled: false/);
  });
  it("adds the env of runs", () => {
    expect(contractsEnv(true)).toEqual({ FACTORY_CONTRACTS: "on" });
    expect(contractsEnv(false)).toEqual({ FACTORY_CONTRACTS: "off" });
  });
});

describe("the global setting", () => {
  it("is on by default and described", () => {
    expect(ConfigSchema.parse({}).contracts.enabled).toBe(true);
    expect(isCovered("contracts.enabled")).toBe(true);
    expect(describeSettings().find((d) => d.key === "contracts.enabled")).toMatchObject({ kind: "yes-no", effect: "new-runs", control: "generated", default: true });
  });
});

describe("the runner", () => {
  const pkg = (s: string) => JSON.stringify({ scripts: { test: s } });
  it("is detected", () => {
    expect(detectRunner("npm test", pkg("vitest run"))).toEqual({ runner: "vitest" });
    expect(detectRunner("pnpm test", pkg("jest --ci"))).toEqual({ runner: "jest" });
    expect(detectRunner("npm test", JSON.stringify({ devDependencies: { vitest: "1" } }))).toEqual({ runner: "vitest" });
    expect(detectRunner("python3 -m pytest -q")).toEqual({ runner: "pytest" });
    expect(detectRunner("./gradlew test")).toEqual({ runner: "gradle" });
    expect(detectRunner("mvn -q test")).toEqual({ runner: "maven" });
  });
  it("says why it is not supported", () => {
    for (const c of ["go test ./...", "make check", "", "poetry run pytest", "uv run pytest"]) {
      const r = detectRunner(c);
      expect(r).toHaveProperty("reason");
    }
    expect(unsupportedLine("x")).toBe("contracts: x; the tests run as today");
  });
});

describe("files and commands", () => {
  const files = ["tests/contracts/gh.contract.test.ts", "archived/tests/contracts/gh.contract.test.ts", "tests/other.test.ts", "tests/contracts/git-cli.test.ts"];
  it("selects with the globs and finds the tool by whole word", () => {
    const sel = selectFiles(files, ["tests/contracts/**/*.test.ts"]);
    expect(sel).toEqual(["tests/contracts/gh.contract.test.ts", "tests/contracts/git-cli.test.ts"]);
    expect(filesOfTool(sel, "gh")).toEqual(["tests/contracts/gh.contract.test.ts"]);
    expect(filesOfTool(["src/test/java/GhCliContractTest.java"], "gh")).toHaveLength(1);
    expect(selectFiles(["a".repeat(501)], ["**"])).toEqual([]);
    expect(groupFiles(sel, ["gh", "git", "none"], ["gh", "none"])).toEqual([{ tool: "gh", files: [sel[0]] }, { tool: "none", files: [] }]);
    expect(groupFiles(sel, [])).toEqual([{ tool: "contracts", files: sel }]);
  });
  it("builds the command of each runner", () => {
    const o = { root: "/r" };
    expect(runnerCommand("vitest", ["tests/c/gh.test.ts"], o)).toEqual({ bin: "npx", args: ["vitest", "run", "/r/tests/c/gh.test.ts"] });
    expect(runnerCommand("jest", ["a.test.js"], o)).toEqual({ bin: "npx", args: ["jest", "--runTestsByPath", "a.test.js"] });
    expect(runnerCommand("pytest", ["t/test_gh.py"], o)).toEqual({ bin: "python3", args: ["-m", "pytest", "-q", "t/test_gh.py"] });
    expect(runnerCommand("gradle", ["a/b/src/test/java/x/GhTest.java", "src/test/kotlin/KTest.kt"], { ...o, gradlew: true })).toEqual({
      bin: "/r/gradlew",
      args: [":a:b:cleanTest", ":a:b:test", "--tests", "x.GhTest", "cleanTest", "test", "--tests", "KTest"],
    });
    expect(runnerCommand("gradle", ["src/test/java/GhTest.java"], o)).toMatchObject({ bin: "gradle" });
    expect(runnerCommand("maven", ["m/src/test/java/x/GhTest.java"], { ...o, mvnw: true })).toEqual({
      bin: "/r/mvnw",
      args: ["-q", "-pl", "m", "test", "-Dtest=GhTest", "-Dsurefire.failIfNoSpecifiedTests=false", "-DfailIfNoTests=false"],
    });
  });
  it("skips the whole tool when a JVM file cannot be selected", () => {
    expect(runnerCommand("gradle", ["src/test/java/GhTest.java", "docs/x.txt"], { root: "/r" })).toHaveProperty("skip");
    expect(runnerCommand("maven", [], { root: "/r" })).toEqual({ skip: "no contract file" });
  });
  it("adds only the switch to the env", () => {
    expect(runnerEnv({ A: "1" }, "FOUNDRY_CONTRACT", "real")).toEqual({ A: "1", FOUNDRY_CONTRACT: "real" });
  });
});

describe("result lines", () => {
  it("is match, differs or skipped", () => {
    expect(resultLine("gh", outcomeOf({ status: 0 }))).toBe("gh: match");
    expect(resultLine("gh", outcomeOf({ status: 1 }))).toBe("gh: differs");
    expect(resultLine("gh", outcomeOf({ status: null, error: { code: "ETIMEDOUT" } }))).toBe("gh: skipped: the run timed out");
    expect(resultLine("gh", outcomeOf({ status: null, error: { code: "ENOENT" } }))).toMatch(/^gh: skipped: /);
    expect(resultLine("gh", outcomeOf({ status: null, signal: "SIGKILL" }))).toMatch(/skipped: the runner was stopped/);
  });
});
