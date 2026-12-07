import { describe, expect, it } from "vitest";
import { configDefaults, type TestProjectInlineConfiguration } from "vitest/config";
import config, { LARGE_TESTS, REAL_KEYCHAIN_TEST, testProjects } from "../vitest.config.js";

const test = config.test!;
const projects = test.projects as TestProjectInlineConfiguration[];
const gated = testProjects({ SCF_TEST_LARGE: "1" });
const names = (list: TestProjectInlineConfiguration[]) => list.map((p) => p.test?.name);
const project = (name: string) => gated.find((p) => p.test?.name === name)!.test!;
const SCALE = "tests/index-scale.test.ts";

describe("vitest projects", () => {
  it("has no root include, and by default two projects that extend the root", () => {
    expect(test.include).toBeUndefined();
    expect(names(projects)).toEqual(["main", "alone"]);
    expect(projects.map((p) => p.extends)).toEqual([true, true]);
    expect(names(testProjects({}))).toEqual(["main", "alone"]);
  });

  it("defines the large lane only with SCF_TEST_LARGE=1", () => {
    expect(names(gated)).toEqual(["main", "alone", "large"]);
    expect(gated.map((p) => p.extends)).toEqual([true, true, true]);
    for (const value of ["0", ""]) expect(names(testProjects({ SCF_TEST_LARGE: value }))).toEqual(["main", "alone"]);
  });

  it("main runs every test file but the index-scale test and the large lane", () => {
    expect(LARGE_TESTS).toBe("tests/large/**/*.test.ts");
    expect(project("main").include).toEqual(["tests/**/*.test.ts"]);
    expect(REAL_KEYCHAIN_TEST).toBe("tests/keychain-real.test.ts");
    expect(project("main").exclude).toEqual([...configDefaults.exclude, SCALE, LARGE_TESTS, REAL_KEYCHAIN_TEST]);
  });

  it("alone runs only the index-scale test", () => {
    expect(project("alone").include).toEqual([SCALE]);
    expect(project("alone").exclude).toBeUndefined();
  });

  it("large runs only tests/large and the real Keychain test, with a longer test timeout", () => {
    expect(project("large").include).toEqual([LARGE_TESTS, REAL_KEYCHAIN_TEST]);
    for (const p of testProjects({})) expect(p.test?.include).not.toContain(REAL_KEYCHAIN_TEST);
    expect(project("large").exclude).toBeUndefined();
    expect(project("large").testTimeout).toBeGreaterThan(test.testTimeout!);
  });

  it("runs alone after main and large last, with all orders above 0", () => {
    const [main, alone, large] = ["main", "alone", "large"].map((name) => project(name).sequence!.groupOrder!);
    expect(main).toBeGreaterThan(0);
    expect(alone).toBeGreaterThan(main!);
    expect(large).toBeGreaterThan(alone!);
  });

  it("keeps the shared options at the root, where every project inherits them", () => {
    expect(test.setupFiles).toEqual(["tests/setup.ts", "tests/setup-keychain.ts", "tests/setup-data-catalogue.ts"]);
    expect(test.sequence?.setupFiles).toBe("list");
    expect(test.globalSetup).toEqual(["tests/global-setup.ts"]);
    expect(test.maxWorkers).toBeGreaterThan(0);
    for (const p of gated) {
      for (const key of ["setupFiles", "globalSetup", "maxWorkers", "retry", "hookTimeout"]) {
        expect(p.test).not.toHaveProperty(key);
      }
      if (p.test?.name !== "large") expect(p.test).not.toHaveProperty("testTimeout");
    }
  });
});
