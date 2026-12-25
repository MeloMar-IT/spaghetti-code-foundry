import { describe, expect, it } from "vitest";
import { PLUGIN_API_OLDEST, apiVersionProblem, parseApiVersion, pluginKindProblem } from "../src/plugins/api-version.js";

describe("apiVersionProblem", () => {
  it("accepts a plugin that declares nothing, or a version from the oldest supported up to ours", () => {
    expect(apiVersionProblem(undefined, "0.5")).toBeUndefined();
    for (const ok of ["0.5", "0.1", "0.3"]) expect(apiVersionProblem(ok, "0.5"), ok).toBeUndefined();
  });

  it("refuses a newer version and names what is needed and what the Foundry has", () => {
    expect(apiVersionProblem("0.6", "0.5")).toMatch(/^needs plugin API 0\.6, but this Foundry has plugin API 0\.5: /);
    expect(apiVersionProblem("1.0", "0.5")).toContain("needs plugin API 1.0, but this Foundry has plugin API 0.5");
    expect(apiVersionProblem("0.9", "0.5")).toContain("needs plugin API 0.9");
  });

  it("refuses a version older than the oldest supported one, and another major part", () => {
    expect(PLUGIN_API_OLDEST).toBe("0.1");
    expect(apiVersionProblem("0.0", "0.5")).toContain("supports 0.1 to 0.5 only");
    expect(apiVersionProblem("0.9", "1.2")).toContain("needs plugin API 0.9, but this Foundry has plugin API 1.2");
    expect(apiVersionProblem("1.0", "1.2", "1.0")).toBeUndefined();
    expect(apiVersionProblem("1.3", "1.2", "1.0")).toContain("needs plugin API 1.3");
  });

  it("refuses what is not written like a version, quickly, without repeating it", () => {
    const text = "x".repeat(10_000);
    for (const bad of [0.5, "0.5.0", "v0.5", "05.1", "", "0.5\n", " 0.5", null, {}, text]) {
      const p = apiVersionProblem(bad, "0.5");
      expect(p, String(bad).slice(0, 20)).toBe('declares an apiVersion that is not a version like "0.5"');
    }
  });
});

describe("parseApiVersion", () => {
  it("reads the two parts", () => {
    expect(parseApiVersion("0.5")).toEqual({ major: 0, minor: 5 });
    expect(parseApiVersion("12.340")).toEqual({ major: 12, minor: 340 });
    expect(parseApiVersion("0.05")).toBeUndefined();
  });
});

describe("pluginKindProblem", () => {
  it("accepts a missing kind and a short lower-case word", () => {
    for (const ok of [undefined, "audit", "work-source", "a", "a".repeat(40)]) expect(pluginKindProblem(ok)).toBeUndefined();
  });
  it("refuses everything else", () => {
    for (const bad of ["Audit", "a b", "", "a".repeat(41), 5, null, "-x", "1x", "a_b"]) {
      expect(pluginKindProblem(bad), String(bad)).toMatch(/^declares a kind that is not 1 to 40/);
    }
  });
});
