import { describe, expect, it } from "vitest";
import { configDefaults, type TestProjectInlineConfiguration } from "vitest/config";
import config from "../vitest.config.js";

const test = config.test!;
const projects = test.projects as TestProjectInlineConfiguration[];
const project = (name: string) => projects.find((p) => p.test?.name === name)!.test!;
const SCALE = "tests/index-scale.test.ts";

describe("vitest projects", () => {
  it("has no root include and two projects that extend the root", () => {
    expect(test.include).toBeUndefined();
    expect(projects.map((p) => p.test?.name)).toEqual(["main", "alone"]);
    expect(projects.map((p) => p.extends)).toEqual([true, true]);
  });

  it("main runs every test file but the index-scale test", () => {
    expect(project("main").include).toEqual(["tests/**/*.test.ts"]);
    expect(project("main").exclude).toEqual([...configDefaults.exclude, SCALE]);
  });

  it("alone runs only the index-scale test", () => {
    expect(project("alone").include).toEqual([SCALE]);
    expect(project("alone").exclude).toBeUndefined();
  });

  it("runs alone after main, with both orders above 0", () => {
    const main = project("main").sequence!.groupOrder!;
    const alone = project("alone").sequence!.groupOrder!;
    expect(main).toBeGreaterThan(0);
    expect(alone).toBeGreaterThan(main);
  });

  it("keeps the shared options at the root, where both projects inherit them", () => {
    expect(test.setupFiles).toEqual(["tests/setup.ts", "tests/setup-keychain.ts", "tests/setup-data-catalogue.ts"]);
    expect(test.sequence?.setupFiles).toBe("list");
    expect(test.globalSetup).toEqual(["tests/global-setup.ts"]);
    expect(test.maxWorkers).toBeGreaterThan(0);
    for (const p of projects) {
      for (const key of ["setupFiles", "globalSetup", "maxWorkers", "retry", "testTimeout", "hookTimeout"]) {
        expect(p.test).not.toHaveProperty(key);
      }
    }
  });
});
