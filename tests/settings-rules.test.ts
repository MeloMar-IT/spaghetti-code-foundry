import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript tool, no types
import { commandReading } from "../tools/test-command.mjs";
import { loadSettingsRules, settingsRuleProblems, type SettingsRules } from "../src/repos/settings-rules.js";

const flowDefaults = { test_cmd: "auto", quick_test_cmd: "auto", test_lanes: "yes", test_sizes: "yes" };
const check = (vars: Record<string, string>, flow: Record<string, string> = flowDefaults) =>
  settingsRuleProblems({ vars }, { read: commandReading, flowVars: () => flow });
const quickOnly = { test_lanes: "no" };
const lanesOnly = { quick_test_cmd: "off" };

describe("rule: the test command can be read", () => {
  it.each(["npx vitest --watch", "jest --watchAll", "pytest --cov=src", "pytest; true", "npm test -- --coverage"])("refuses %s with quick_test_cmd auto", (test_cmd) => {
    const found = check({ test_cmd, ...quickOnly });
    expect(found.map((p) => p.path)).toEqual(["vars.test_cmd"]);
    expect(found[0]!.message).toContain("quick_test_cmd auto");
    expect(found[0]!.message).not.toContain("test_lanes");
  });

  it("names the runner and the reason", () => {
    expect(check({ test_cmd: "npx vitest --watch" })[0]!.message).toMatch(/^the Foundry cannot read this vitest command \(it has a flag or word/);
    expect(check({ test_cmd: "npm test | tee log", ...lanesOnly })[0]!.message).toMatch(/package script command \(it has shell signs.*test_lanes yes/);
  });

  it("names every setting that depends on it, and following the whole hint lets the save pass", () => {
    const message = check({ test_cmd: "npx vitest --watch" })[0]!.message;
    expect(message).toContain("with quick_test_cmd auto and test_lanes yes");
    expect(message).toContain("set quick_test_cmd to a command or off and set test_lanes to no");
    expect(check({ test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: "no" })).toEqual([]);
  });

  it.each([
    ["test_sizes no switches the lanes off", { test_cmd: "npx vitest --watch", test_sizes: "no", ...lanesOnly }],
    ["pytest has no lanes", { test_cmd: "pytest --cov=src", ...lanesOnly }],
    ["auto", { test_cmd: "auto" }],
    ["empty", { test_cmd: "" }],
    ["a package script", { test_cmd: "npm test" }],
    ["a runner without a reader", { test_cmd: "make test" }],
    ["gradle", { test_cmd: "./gradlew test --tests Foo" }],
    ["a readable command", { test_cmd: "npm ci && npx vitest run" }],
    ["a quick command of its own", { test_cmd: "npx vitest --watch", quick_test_cmd: "npm run quick", test_lanes: "no" }],
  ] as [string, Record<string, string>][])("no problem: %s", (_name, vars) => {
    expect(check(vars)).toEqual([]);
  });

  it("takes the watcher's vars over the flow's, in both directions", () => {
    const flow = { test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: "no" };
    expect(check({}, flow)).toEqual([]);
    expect(check({ quick_test_cmd: "auto" }, flow)).toHaveLength(1);
    expect(check({ quick_test_cmd: "auto", test_cmd: "vitest run" }, flow)).toEqual([]);
  });

  it("counts a missing test_lanes or test_sizes as yes, as the runtime does", () => {
    // a custom flow that does not set test_lanes: the lanes run, so the unreadable command is refused
    expect(check({ test_cmd: "npx vitest --watch", quick_test_cmd: "off" }, {})).toHaveLength(1);
    expect(check({ test_cmd: "npx vitest --watch", quick_test_cmd: "off" }, { test_lanes: "" })).toHaveLength(1);
    expect(check({ test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_sizes: "no" }, {})).toEqual([]);
    expect(check({ test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: " No " }, {})).toEqual([]);
  });

  it("refuses an unreadable command with no flow, because the lanes default to yes", () => {
    const found = settingsRuleProblems({ vars: { test_cmd: "npx vitest --watch" } }, { read: commandReading });
    expect(found.map((p) => p.path)).toEqual(["vars.test_cmd"]);
    expect(found[0]!.message).toContain("test_lanes yes");
  });

  it("follows the reader: unknown is never a problem", () => {
    const rules: SettingsRules = { read: () => ({ reading: "unknown" }), flowVars: () => flowDefaults };
    expect(settingsRuleProblems({ vars: { test_cmd: "npx vitest --watch" } }, rules)).toEqual([]);
  });
});

describe("the reader of the rules", () => {
  it("loads tools/test-command.mjs", async () => {
    const rules = await loadSettingsRules();
    expect(rules.read?.("npx vitest --watch")).toMatchObject({ reading: "unreadable", runner: "vitest" });
  });

  it.each([
    ["the import fails", () => Promise.reject(new Error("gone"))],
    ["the export is missing", () => Promise.resolve({})],
  ])("says that it cannot check, only for a save that needs it, when %s", async (_name, load) => {
    const logs: string[] = [];
    const rules = await loadSettingsRules(() => flowDefaults, (m) => void logs.push(m), load);
    expect(logs).toEqual(["settings rules: the test command reader did not load (Error)"]);
    expect(settingsRuleProblems({ vars: { test_cmd: "vitest run" } }, rules)[0]!.message).toMatch(/could not check this command/);
    expect(settingsRuleProblems({ vars: { test_cmd: "auto" } }, rules)).toEqual([]);
    expect(settingsRuleProblems({ vars: { test_cmd: "vitest run", quick_test_cmd: "off", test_lanes: "no" } }, rules)).toEqual([]);
    // a later save loads the reader again
    expect((await loadSettingsRules()).read).toBeTypeOf("function");
  });
});
