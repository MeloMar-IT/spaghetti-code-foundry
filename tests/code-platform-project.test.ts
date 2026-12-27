import { afterEach, describe, expect, it } from "vitest";
import { codePlatformLine, codePlatformProblems, codePlatformRefused, missingPlatformText, platformNameFor, projectPlatform } from "../src/code-platforms/project.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform, suppliedCodePlatform } from "../src/code-platforms/contract.js";
import { ConfigSchema } from "../src/config.js";
import { fakeCodePlatform } from "./fixtures/fake-code-platform.js";

afterEach(() => disposeCodePlatforms("test"));

const cfg = (repositories: Record<string, string> = {}) => ConfigSchema.parse({ code_platform: { repositories } });
const supplyFake = (): void => {
  const read = readCodePlatform(fakeCodePlatform().platform);
  if ("problem" in read) throw new Error(read.problem);
  supplyCodePlatform({ owner: "test", plugin: "p1", platform: read.platform, report: () => undefined });
};

describe("the config section", () => {
  it("defaults to no repositories", () => {
    expect(ConfigSchema.parse({}).code_platform).toEqual({ repositories: {} });
  });
  it("accepts a platform name and github", () => {
    expect(cfg({ "acme/app": "gitlab", "acme/web": "github" }).code_platform.repositories).toEqual({ "acme/app": "gitlab", "acme/web": "github" });
  });
  it("refuses bad keys, bad names and too many entries", () => {
    const ok = (repositories: Record<string, string>) => ConfigSchema.safeParse({ code_platform: { repositories } }).success;
    expect(ok({ "Acme/App": "gitlab" })).toBe(false);
    expect(ok({ app: "gitlab" })).toBe(false);
    expect(ok({ "acme/app": "GitLab" })).toBe(false);
    expect(ok({ "acme/app": "" })).toBe(false);
    expect(ok({ "acme/app": "a".repeat(41) })).toBe(false);
    expect(ok({ "acme/app.git": "gitlab" })).toBe(false);
    expect(ok(Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`acme/app${i}`, "gitlab"])))).toBe(false);
  });
});

describe("platformNameFor", () => {
  it("is github with no entry, an empty name or a name that is not a repository", () => {
    const c = cfg({ "acme/app": "gitlab" });
    for (const r of [undefined, "", "owner/repo", "acme/other", "__proto__", "constructor"]) expect(platformNameFor(c, r), String(r)).toBe("github");
  });
  it("ignores case, spaces and a trailing .git of the run's repository", () => {
    expect(platformNameFor(cfg({ "acme/app": "gitlab" }), " ACME/App.git ")).toBe("gitlab");
  });
  it("never lets a key with .git stand for a repository: the key is refused, so nothing resolves to github silently", () => {
    expect(ConfigSchema.safeParse({ code_platform: { repositories: { "acme/app.git": "nowhere" } } }).success).toBe(false);
    expect(codePlatformProblems(cfg({ "acme/app": "nowhere" }))).toHaveLength(1);
  });
});

describe("projectPlatform", () => {
  it("is github by default and for an explicit github, even when a lookup would answer", () => {
    supplyFake();
    const answer = () => suppliedCodePlatform("fake");
    expect(projectPlatform(cfg(), "acme/app", answer)).toEqual({ kind: "github" });
    expect(projectPlatform(cfg({ "acme/app": "github" }), "acme/app", answer)).toEqual({ kind: "github" });
  });
  it("is a plugin when one supplies the name", () => {
    supplyFake();
    expect(projectPlatform(cfg({ "acme/app": "fake" }), "acme/app").kind).toBe("plugin");
  });
  it("is missing, with the no-fallback text, when no plugin supplies the name", () => {
    const p = projectPlatform(cfg({ "acme/app": "nowhere" }), "acme/app");
    expect(p).toMatchObject({ kind: "missing", name: "nowhere", reason: missingPlatformText("nowhere") });
    expect(missingPlatformText("nowhere")).toContain('"nowhere"');
    expect(missingPlatformText("nowhere")).toContain("does not fall back to GitHub");
  });
});

describe("the refusal, the log line and the problems", () => {
  it("refuses only a missing platform", () => {
    supplyFake();
    expect(codePlatformRefused(cfg({ "acme/app": "nowhere" }), "acme/app")).toBe(missingPlatformText("nowhere"));
    expect(codePlatformRefused(cfg({ "acme/app": "fake" }), "acme/app")).toBeUndefined();
    expect(codePlatformRefused(cfg(), "acme/app")).toBeUndefined();
  });
  it("writes a line for a plugin platform only", () => {
    supplyFake();
    expect(codePlatformLine(cfg({ "acme/app": "fake" }), "acme/app")).toContain("reads checks and reviews and posts comments through it for the story commands of shell steps; the CI run commands and the other pull request commands are refused");
    expect(codePlatformLine(cfg({ "acme/app": "nowhere" }), "acme/app")).toBeUndefined();
    expect(codePlatformLine(cfg(), "acme/app")).toBeUndefined();
  });
  it("lists missing platforms by repository", () => {
    supplyFake();
    const problems = codePlatformProblems(cfg({ "zed/app": "nowhere", "acme/app": "other", "acme/web": "fake", "acme/gh": "github" }));
    expect(problems.map((p) => p.plugin)).toEqual(["config.yaml", "config.yaml"]);
    expect(problems[0]!.reason).toContain("code_platform.repositories.acme/app");
    expect(problems[0]!.reason).toContain('"other"');
    expect(problems[1]!.reason).toContain("zed/app");
  });
});
