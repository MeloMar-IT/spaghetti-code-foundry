import { describe, expect, it } from "vitest";
import { envSummary, guardEnvOptions, selfUpdateEnv, updaterEnvOptions } from "../src/self-update-env.js";
import { DEFAULT_STEPS } from "../src/self-update-state.js";

const CHECK = "FACTORY_SELF_UPDATE_CHECK_MS";
const HEALTH = "FACTORY_SELF_UPDATE_HEALTH_MS";
const MAX = "FACTORY_SELF_UPDATE_MAX_HEALTH_MS";
const STEPS = "FACTORY_SELF_UPDATE_STEPS";
const ORIGIN = "FACTORY_SELF_UPDATE_ORIGIN";
const RETRY = "FACTORY_SELF_UPDATE_RETRY_MS";
const STORY_TO = "FACTORY_SELF_UPDATE_STORY_TO";
const repo = () => "acme/foundry";

describe("self-update settings from the environment", () => {
  it("changes nothing when nothing is set (or set to nothing)", () => {
    for (const env of [{}, { [CHECK]: "", [HEALTH]: "", [MAX]: "", [STEPS]: "", [ORIGIN]: "" }, { [STEPS]: "{}" }]) {
      const e = selfUpdateEnv(env);
      expect(e).toEqual({ problems: [] });
      expect(updaterEnvOptions(e, repo)).toEqual({});
      expect(guardEnvOptions(e)).toEqual({});
      expect(envSummary(e)).toBeUndefined();
    }
  });

  it("reads the check interval and the health wait", () => {
    const quick = selfUpdateEnv({ [CHECK]: "1000", [HEALTH]: "5000" });
    expect(updaterEnvOptions(quick, repo)).toEqual({ checkEveryMs: 1000, everyMs: 1000 });
    // a set health wait is fixed: the load stretch cannot raise it above the same value
    expect(guardEnvOptions(quick)).toEqual({ healthMs: 5000, loadStepMs: 0, maxHealthMs: 5000 });
    expect(updaterEnvOptions(selfUpdateEnv({ [CHECK]: "600000" }), repo)).toEqual({ checkEveryMs: 600_000, everyMs: 15_000 });
    expect(selfUpdateEnv({ [CHECK]: "86400000", [HEALTH]: "600000" })).toEqual({ checkMs: 86_400_000, healthMs: 600_000, problems: [] });
  });

  it("reads the longest wait for a new version that reports progress", () => {
    const both = selfUpdateEnv({ [HEALTH]: "20000", [MAX]: "180000" });
    expect(both.problems).toEqual([]);
    expect(guardEnvOptions(both)).toEqual({ healthMs: 20_000, loadStepMs: 0, maxHealthMs: 180_000 });
    expect(guardEnvOptions(selfUpdateEnv({ [MAX]: "300000" }))).toEqual({ maxHealthMs: 300_000 });

    const low = selfUpdateEnv({ [MAX]: "100000" }); // below the 180000 default
    expect(low.problems).toHaveLength(1);
    expect(low.problems[0]).toContain(MAX);
    expect(low.problems[0]).toContain("180000");
    expect(guardEnvOptions(low)).toEqual({});

    const below = selfUpdateEnv({ [HEALTH]: "20000", [MAX]: "10000" });
    expect(below.problems).toHaveLength(1);
    expect(below.problems[0]).toContain("(20000)");
    expect(guardEnvOptions(below)).toEqual({ healthMs: 20_000, loadStepMs: 0, maxHealthMs: 20_000 });
  });

  it("does not use a bad number and says which setting", () => {
    const bad: [string, string][] = [
      [CHECK, "abc"], [CHECK, "0"], [CHECK, "-5"], [CHECK, "1.5"], [CHECK, "999"], [CHECK, "86400001"],
      [HEALTH, "abc"], [HEALTH, "4999"], [HEALTH, "600001"], [HEALTH, "1e4"],
      [MAX, "abc"], [MAX, "4999"], [MAX, "600001"], [MAX, "1e4"],
    ];
    for (const [name, value] of bad) {
      const e = selfUpdateEnv({ [name]: value });
      expect(e.problems, value).toHaveLength(1);
      expect(e.problems[0]).toContain(`${name} is not used`);
      expect(updaterEnvOptions(e, repo)).toEqual({});
      expect(guardEnvOptions(e)).toEqual({});
    }
  });

  it("replaces only the named steps, in the same order", () => {
    const [install, build, test] = DEFAULT_STEPS;
    const e = selfUpdateEnv({ [STEPS]: JSON.stringify({ test: { cmd: "cp", args: ["a", "b"] } }) });
    expect(e.steps).toEqual([install, build, { name: "test", cmd: "cp", args: ["a", "b"], timeoutMs: test!.timeoutMs }]);
    expect(e.steps![2]).not.toHaveProperty("alone");
    expect(guardEnvOptions(e).steps).toBe(e.steps);
    expect(updaterEnvOptions(e, repo).steps).toBe(e.steps);

    const two = selfUpdateEnv({ [STEPS]: JSON.stringify({ build: { cmd: "make", timeoutMs: 2000 }, install: { cmd: "true" } }) });
    expect(two.steps).toEqual([
      { name: "install", cmd: "true", args: [], timeoutMs: install!.timeoutMs },
      { name: "build", cmd: "make", args: [], timeoutMs: 2000 },
      test,
    ]);
  });

  it("drops all steps when anything in them is wrong", () => {
    const good = { cmd: "true" };
    const bad = [
      "not json", "[]", "null",
      JSON.stringify({ deploy: good }),
      JSON.stringify({ test: good, build: { cmd: "" } }),
      JSON.stringify({ test: { cmd: "x", args: [1] } }),
      JSON.stringify({ test: { cmd: "x", env: {} } }),
      JSON.stringify({ test: { cmd: "x", timeoutMs: 999 } }),
      JSON.stringify({ test: { cmd: "x", timeoutMs: 7_200_001 } }),
    ];
    for (const value of bad) {
      const e = selfUpdateEnv({ [STEPS]: value });
      expect(e.steps, value).toBeUndefined();
      expect(e.problems, value).toHaveLength(1);
      expect(e.problems[0]).toContain(`${STEPS} is not used`);
    }
  });

  it("maps only the exact origin to the configured repository", () => {
    const e = selfUpdateEnv({ [ORIGIN]: "/tmp/x/origin.git" });
    let configured: string | undefined = "acme/foundry";
    const { originRepo } = updaterEnvOptions(e, () => configured);
    expect(originRepo!("/tmp/x/origin.git")).toBe("acme/foundry");
    expect(originRepo!("https://github.com/other/thing.git")).toBe("other/thing");
    expect(originRepo!("/tmp/x/other.git")).toBeUndefined();
    configured = undefined;
    expect(originRepo!("/tmp/x/origin.git")).toBeUndefined();
    for (const value of ["a\nb", "x".repeat(501)]) {
      const refused = selfUpdateEnv({ [ORIGIN]: value });
      expect(refused.origin).toBeUndefined();
      expect(refused.problems).toHaveLength(1);
    }
  });

  it("reads the retry wait and passes it on; a bad value is not used", () => {
    const e = selfUpdateEnv({ [RETRY]: "2000" });
    expect(e.retryMs).toBe(2000);
    expect(updaterEnvOptions(e, repo)).toEqual({ retryWaitMs: 2000 });
    expect(updaterEnvOptions(selfUpdateEnv({}), repo)).not.toHaveProperty("retryWaitMs");
    for (const value of ["999", "abc", "86400001"]) {
      const bad = selfUpdateEnv({ [RETRY]: value });
      expect(bad.retryMs, value).toBeUndefined();
      expect(bad.problems, value).toHaveLength(1);
      expect(bad.problems[0]).toContain(`${RETRY} is not used`);
      expect(updaterEnvOptions(bad, repo)).toEqual({});
    }
  });

  it("takes only a local project name for the bug story", () => {
    expect(selfUpdateEnv({ [STORY_TO]: "local:app-0123abcd" })).toEqual({ storyTo: "local:app-0123abcd", problems: [] });
    for (const value of ["acme/foundry", "local:Bad"]) {
      const e = selfUpdateEnv({ [STORY_TO]: value });
      expect(e.storyTo, value).toBeUndefined();
      expect(e.problems).toEqual([`${STORY_TO} is not used: it must be the name of a local project (local:…)`]);
    }
    expect(selfUpdateEnv({ [STORY_TO]: "" })).toEqual({ problems: [] });
  });

  it("names the new settings without their values", () => {
    const e = selfUpdateEnv({ [RETRY]: "2468", [STORY_TO]: "local:app-0123abcd" });
    const line = envSummary(e)!;
    expect(line).toBe(`settings from the environment: ${RETRY}, ${STORY_TO}`);
    expect(line).not.toContain("2468");
    expect(line).not.toContain("app-0123abcd");
  });

  it("names what is set, never a command or an address", () => {
    const e = selfUpdateEnv({ [CHECK]: "1000", [STEPS]: JSON.stringify({ test: { cmd: "secret-command" } }), [ORIGIN]: "/secret/path" });
    expect(envSummary(e)).toBe(`settings from the environment: ${CHECK}, ${STEPS}, ${ORIGIN}`);
    expect(envSummary(selfUpdateEnv({ [CHECK]: "1000", [HEALTH]: "20000", [MAX]: "180000" }))).toBe(`settings from the environment: ${CHECK}, ${HEALTH}, ${MAX}`);
  });
});
