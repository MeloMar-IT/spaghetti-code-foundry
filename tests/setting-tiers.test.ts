import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RepoWatcherSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { SETTING_TIERS, changeTier, settingTier, tierWhy } from "../src/repos/setting-tiers.js";

describe("every setting has a tier", () => {
  it("has an entry for every option of a repository watcher", () => {
    const missing = Object.keys(RepoWatcherSchema.shape).filter((k) => k !== "github_repo" && k !== "owner" && !Object.hasOwn(SETTING_TIERS, k));
    expect(missing).toEqual([]);
  });

  it("has an entry for every variable of the shipped flows that a run does not set itself", () => {
    const missing = new Set<string>();
    for (const f of readdirSync("flows").filter((n) => n.endsWith(".yaml"))) {
      const info = parseFlow(readFileSync(`flows/${f}`, "utf8"), f).var_info ?? {};
      for (const [name, v] of Object.entries(info)) {
        if (!v.set_by_run && !Object.hasOwn(SETTING_TIERS, `vars.${name}`)) missing.add(`vars.${name}`);
      }
    }
    expect([...missing].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([]);
  });

  it("gives every rule a reason, and every tier-1 rule a safe range", () => {
    for (const [path, r] of Object.entries(SETTING_TIERS)) {
      expect(r.why.length, path).toBeGreaterThan(0);
      if (r.tier === 1) expect(typeof r.safe, path).toBe("function");
    }
  });
});

describe("settingTier", () => {
  it("knows the examples of the issue", () => {
    for (const p of ["max_per_tick", "vars.test_slots", "vars.test_limit_large_sec", "restart_on_environment_failure"]) expect(settingTier(p), p).toBe(1);
    for (const p of ["vars.agent_env", "vars.main_branch", "vars.develop_branch", "vars.ref", "reference_repos", "vars.test_cmd"]) expect(settingTier(p), p).toBe(3);
    expect(settingTier("enabled")).toBe(2);
  });

  it("counts an unknown setting as tier 3, also a name from the object prototype", () => {
    expect(settingTier("vars.my_custom")).toBe(3);
    expect(settingTier("nope")).toBe(3);
    expect(settingTier("constructor")).toBe(3);
    expect(tierWhy("nope")).toBe("unknown setting");
  });
});

describe("changeTier", () => {
  it("keeps tier 1 inside the safe range and moves the rest to tier 2", () => {
    expect(changeTier("max_per_tick", 3)).toBe(1);
    expect(changeTier("max_per_tick", 50)).toBe(2);
    expect(changeTier("vars.test_slots", "4")).toBe(1);
    expect(changeTier("vars.test_slots", "0")).toBe(2);
    expect(changeTier("vars.test_slots", "x")).toBe(2);
    expect(changeTier("vars.test_slots", "1e3")).toBe(2);
    expect(changeTier("vars.test_slots", null)).toBe(2);
    expect(changeTier("restart_on_environment_failure", true)).toBe(1);
    expect(changeTier("restart_on_environment_failure", "yes")).toBe(2);
    expect(changeTier("vars.release_pr_waits", "60 120")).toBe(1);
    expect(changeTier("vars.release_pr_waits", "0")).toBe(2);
    expect(changeTier("vars.release_pr_waits", "1 2 3 4 5 6")).toBe(2);
  });

  it("never lowers tier 2 or 3", () => {
    expect(changeTier("vars.agent_env", "A=1")).toBe(3);
    expect(changeTier("enabled", false)).toBe(2);
    expect(changeTier("vars.unknown_x", 1)).toBe(3);
  });
});
