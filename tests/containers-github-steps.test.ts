// #2078: a fresh container run stops when its sign-in step cannot sign in. Unit tests: the record lookup and the flow loader are injected.
import { describe, expect, it, vi } from "vitest";
import { TOKEN_UNREADABLE } from "../src/auth/repos.js";
import { ConfigSchema } from "../src/config.js";
import { GITHUB_STEP_WHY, githubStepsStop, type GithubStepsDeps, type RecordLookup } from "../src/containers/github-steps.js";
import { SUB_FLOW_DEPTH } from "../src/containers/credentials.js";
import { parseFlow } from "../src/flow/load.js";

const flow = (steps: string, name = "t") => parseFlow(`name: ${name}\nsteps:\n${steps}`);
const PUSH = flow('  - {id: push, type: shell, repo_access: true, run: "true"}');
const flows: Record<string, ReturnType<typeof flow>> = {
  sub: PUSH,
  loop: flow("  - {id: a, type: flow, flow: loop}", "loop"),
};
const load = (name: string) => {
  const f = flows[name];
  if (!f) throw new Error("no such flow");
  return { flow: f, path: `/flows/${name}.yaml` };
};

function run(over: Partial<GithubStepsDeps> = {}, record?: ReturnType<RecordLookup>) {
  const find = vi.fn<RecordLookup>(() => record);
  const d: GithubStepsDeps = { flow: PUSH, config: ConfigSchema.parse({ protected_branches: [] }), repo: "/repo", vars: { github_repo: "acme/app" }, owner: "u1", source: undefined, load, maxDepth: SUB_FLOW_DEPTH, find, ...over };
  return { out: githubStepsStop(d), find };
}

describe("the sign-in step check of a fresh container run (#2078)", () => {
  it("stops with the step and the two ways out when the repository is not connected", () => {
    const { out } = run();
    expect(out).toContain("the step push signs in to the repository");
    expect(out).toContain(GITHUB_STEP_WHY.notConnected);
    expect(out).toContain("connect the repository with the GitHub App on its page");
    expect(out).toContain("switch run containers off (Settings, Run containers)");
  });

  it("stops for a record without a sign-in, a deploy key and an App without installation", () => {
    expect(run({}, { method: "none" }).out).toContain(GITHUB_STEP_WHY.noSignIn);
    expect(run({}, { method: "ssh-deploy-key" }).out).toContain(GITHUB_STEP_WHY.deployKey);
    expect(run({}, { method: "github-app" }).out).toContain(GITHUB_STEP_WHY.appNotInstalled);
  });

  it("stops for a run with no owner, without a lookup", () => {
    const { out, find } = run({ owner: undefined });
    expect(out).toContain(GITHUB_STEP_WHY.noOwner);
    expect(find).not.toHaveBeenCalled();
  });

  it("finds a step in a sub-flow and names its path", () => {
    const { out } = run({ flow: flow("  - {id: sub, type: flow, flow: sub}") });
    expect(out).toContain("the step sub/push");
  });

  it("does not stop for the GitHub App with an installation or a stored token", () => {
    expect(run({}, { method: "github-app", installationId: "77" }).out).toBeUndefined();
    expect(run({}, { method: "github-token" }).out).toBeUndefined();
    expect(run({}, { method: "https-token" }).out).toBeUndefined();
  });

  it("does not stop for a flow without a repo_access step, and does not look anything up", () => {
    const shell = run({ flow: flow('  - {id: a, type: shell, run: "true"}') });
    expect(shell.out).toBeUndefined();
    expect(shell.find).not.toHaveBeenCalled();
    expect(run({ flow: flow('  - {id: a, type: shell, github_tests: true, run: "true"}') }).out).toBeUndefined();
  });

  it("does not stop for the release sign-in step", () => {
    const rel = flow('  - {id: release_pr, type: shell, repo_access: true, run: "true"}', "release-daily");
    expect(run({ flow: rel, vars: { github_repo: "acme/app", release_pr_sign_in: "rel" } }).out).toBeUndefined();
  });

  it("does not stop without a GitHub repository, for a local project or a code platform host", () => {
    expect(run({ vars: { github_repo: "" } }).out).toBeUndefined();
    expect(run({ vars: { github_repo: "local:app-0123abcd" } }).out).toBeUndefined();
    const config = ConfigSchema.parse({ protected_branches: [], code_platform: { repositories: { "acme/app": "fake" } }, code_platform_hosts: [{ platform: "fake", host: "gitlab.example.com" }] });
    expect(run({ config }).out).toBeUndefined();
  });

  it("fails closed when the records cannot be read", () => {
    const find = vi.fn<RecordLookup>(() => {
      throw new Error("broken");
    });
    expect(run({ find }).out).toBe(TOKEN_UNREADABLE);
  });

  it("does not stop for a sub-flow that cannot load, ends for a flow that loads itself, and stops at the depth limit", () => {
    expect(run({ flow: flow("  - {id: x, type: flow, flow: missing}") }).out).toBeUndefined();
    expect(run({ flow: flows.loop as ReturnType<typeof flow> }).out).toBeUndefined();
    expect(run({ flow: flow("  - {id: sub, type: flow, flow: sub}"), maxDepth: 0 }).out).toBeUndefined();
  });
});
