import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { type ReleaseSignInDeps, releaseSignInAccess, releaseSignInRefused } from "../src/engine/release-sign-in.js";
import { explainError } from "../src/errors.js";
import { classifyFailure } from "../src/failure.js";
import { parseFlow } from "../src/flow/load.js";

// Which sign-in release_pr gets (#1688), with the credential store injected.
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
const step = flow.steps.find((s) => s.id === "release_pr")!;
const TOKEN = "not-a-real-token-1688";
const vars = { github_repo: "acme/app", release_pr_sign_in: "release-token" };
const deps: ReleaseSignInDeps = { list: () => [{ id: "c1", name: "release-token", type: "token" }], read: () => TOKEN };
const access = (o: { vars?: Record<string, string>; owner?: string | null; deps?: ReleaseSignInDeps; step?: typeof step; depth?: number; flow?: typeof flow } = {}) =>
  releaseSignInAccess(o.step ?? step, o.depth ?? 0, o.flow ?? flow, o.owner === null ? {} : { owner: o.owner ?? "u1" }, { ...vars, ...o.vars }, o.deps ?? deps);
const reasonOf = (o: Parameters<typeof access>[0]): string => {
  const a = access(o);
  return a?.kind === "refused" ? a.reason : "";
};

describe("releaseSignInAccess", () => {
  it("gives release_pr the owner's token for the repository", () => {
    expect(access()).toEqual({ kind: "token", token: TOKEN, url: "https://github.com/acme/app", username: "x-access-token" });
  });

  it("does not apply to another step, depth, flow, repository or an empty setting", () => {
    const other = flow.steps.find((s) => s.id === "handoff")!;
    expect(access({ step: other })).toBeUndefined();
    expect(access({ depth: 1 })).toBeUndefined();
    expect(access({ flow: { ...flow, name: "other" } })).toBeUndefined();
    expect(access({ vars: { release_pr_sign_in: "" } })).toBeUndefined();
    expect(access({ vars: { github_repo: "local:app" } })).toBeUndefined();
    expect(access({ step: { ...step, repo_access: false } as typeof step })).toBeUndefined();
  });

  it.each<[string, Parameters<typeof access>[0], string]>([
    ["a changed flow", { flow: { ...flow, description: "changed" } }, "this flow was changed"],
    ["no owner", { owner: null }, "this run has none"],
    ["a reserved name", { vars: { release_pr_sign_in: "repo:abc" } }, 'must not start with "repo:"'],
    ["a control character", { vars: { release_pr_sign_in: "a\u0007b" } }, "name is not valid"],
    ["no credential of that name", { deps: { ...deps, list: () => [] } }, 'the release sign-in "release-token" is not one of your stored tokens; '],
    ["an ssh key", { deps: { ...deps, list: () => [{ id: "c1", name: "release-token", type: "ssh-key" }] } }, "is not one of your stored tokens"],
    ["a token that cannot be read", { deps: { ...deps, read: () => { throw new Error(`boom ${TOKEN}`); } } }, 'the release sign-in "release-token" cannot be read'],
  ])("refuses %s with a plain message", (_name, o, part) => {
    const a = access(o);
    expect(a?.kind).toBe("refused");
    expect(reasonOf(o)).toContain(part);
    expect(reasonOf(o)).toMatch(/^the release sign-in\b/);
    expect(reasonOf(o)).toContain("release_pr_sign_in");
    expect(JSON.stringify(a)).not.toContain(TOKEN);
  });
});

describe("a release sign-in failure is explained", () => {
  it.each([
    reasonOf({ deps: { ...deps, list: () => [] } }),
    reasonOf({ deps: { ...deps, read: () => { throw new Error("x"); } } }),
    releaseSignInRefused("release-token"),
  ])("%s", (reason) => {
    const e = explainError(`step "release_pr" failed: ${reason}`);
    expect(e.why).toContain("release_pr_sign_in");
    expect(e.todo).toContain("set release_pr_sign_in");
    const failure = classifyFailure({ status: "failed", reason: `step "release_pr" failed: ${reason}`, history: [{ id: "release_pr", type: "shell", ok: false, output: reason, error: reason }] } as unknown as Parameters<typeof classifyFailure>[0]);
    expect(failure).toMatchObject({ cause: "factory", what: "the release pull request sign-in could not be used" });
    expect(failure?.fix).toContain("release_pr_sign_in");
  });

  it("starts the refusal with its own words", () => {
    expect(releaseSignInRefused("release-token")).toMatch(/^GitHub refused the release sign-in "release-token"; /);
  });
});
