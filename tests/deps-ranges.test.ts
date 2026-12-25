import { describe, expect, it } from "vitest";
import { satisfies } from "../src/deps/ranges.js";

// Does a locked version satisfy the declared range (src/deps/ranges.ts)? undefined means "cannot tell" and never counts as a yes.

describe("npm ranges", () => {
  it.each([
    ["^1", "1.9.2", true], ["^1", "2.0.0", false], ["^1", "0.9.0", false],
    ["^2", "1.0.0", false], ["^0.2.3", "0.2.9", true], ["^0.2.3", "0.3.0", false], ["^0.0.3", "0.0.4", false], ["^0", "0.9.9", true],
    ["~1.2.3", "1.2.9", true], ["~1.2.3", "1.3.0", false], ["~1", "1.9.0", true],
    ["1.2.3", "1.2.3", true], ["1.2.3", "1.2.4", false], ["=1.2.3", "1.2.3", true], ["1.2", "1.2.7", true], ["1", "1.5.0", true], ["1", "2.0.0", false],
    ["1.x", "1.4.0", true], ["1.x", "2.0.0", false], ["*", "9.9.9", true], ["x", "0.0.1", true],
    [">=1.2.0", "1.2.0", true], [">=1.2.0", "1.1.9", false], [">1.2.0", "1.2.0", false], ["<2", "1.9.9", true], ["<2", "2.0.0", false], ["<=2", "2.5.0", true], ["<=2", "3.0.0", false],
    [">=1.0.0 <2.0.0", "1.5.0", true], [">=1.0.0 <2.0.0", "2.0.0", false], [">= 1.0.0", "1.0.0", true],
    ["^1 || ^3", "3.1.0", true], ["^1 || ^3", "2.1.0", false], ["1.0.0 - 2.0.0", "1.5.0", true], ["1.0.0 - 2.0.0", "2.0.1", false],
    ["", "1.0.0", true],
  ])("%s with %s is %s", (spec, version, want) => {
    expect(satisfies("npm", spec, version)).toBe(want);
  });

  it("answers undefined for tags, prereleases and shapes it does not read", () => {
    expect(satisfies("npm", "latest", "1.0.0")).toBeUndefined();
    expect(satisfies("npm", "^1.0.0-beta.1", "1.0.0")).toBeUndefined();
    expect(satisfies("npm", "^1", "1.0.0-beta.1")).toBeUndefined();
    expect(satisfies("npm", "^1", "")).toBeUndefined();
    expect(satisfies("npm", "1.x.3", "1.0.3")).toBeUndefined();
  });
});

describe("pip ranges and other tools", () => {
  it.each([
    [">=3.0,<4", "3.5", true], [">=3.0,<4", "4.0", false], ["==1.*", "1.7", true], ["==1.*", "2.0", false], ["!=1.5", "1.5", false],
    ["==1!1.*", "1.7", false], ["==1.*", "1!1.7", false], ["==1!1.*", "1!1.7", true], ["!=1!1.*", "1.7", true],
    ["~=1!2.2", "2.9", false], ["~=1!2.2", "1!2.9", true], ["~=1.4.5", "1.4.9", true], ["~=1.4.5", "1.5.0", false], ["~=2.2", "2.9", true], ["===1.0", "1.0", true], ["", "1.0", true],
  ])("%s with %s is %s", (spec, version, want) => {
    expect(satisfies("pip", spec, version)).toBe(want);
  });

  it("an empty spec (a managed version) accepts any version for Maven and Gradle; another spec is undefined", () => {
    expect(satisfies("maven", "", "1.2")).toBe(true);
    expect(satisfies("gradle", "", "1.2")).toBe(true);
    expect(satisfies("maven", "[1,2)", "1.5")).toBeUndefined();
    expect(satisfies("gradle", "2.+", "2.1")).toBeUndefined();
    expect(satisfies("go", "", "v1.0.0")).toBeUndefined();
    expect(satisfies("pip", "nonsense", "1.0")).toBeUndefined();
  });
});
