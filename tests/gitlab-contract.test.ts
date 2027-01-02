import { describe, expect, it } from "vitest";
import { codePlatformContract } from "../src/code-platforms/contract-suite.js";
import { workSourceContract } from "../src/work-sources/contract-suite.js";
import { createGitlabClient, createGitlabPlatform, createGitlabSource } from "../plugins/gitlab/gitlab-plugin.js";
import { fakeGitlab, sha } from "./fixtures/fake-gitlab.js";

const ORIGIN = "https://gitlab.example.invalid";
const TOKEN = "placeholder-credential-0001";
const PROJECT = "group/sub/app";
const clientOf = (fake: ReturnType<typeof fakeGitlab>) => createGitlabClient({ origin: ORIGIN }, { token: () => TOKEN, fetch: fake.fetch });
const made: ReturnType<typeof fakeGitlab>[] = [];

function makeSource() {
  const fake = fakeGitlab({
    origin: ORIGIN,
    token: TOKEN,
    project: PROJECT,
    issues: [
      { iid: 1, title: "Open one", labels: ["factory"], state: "opened" },
      { iid: 2, title: "Closed one", labels: [], state: "closed" },
    ],
  });
  made.push(fake);
  const source = createGitlabSource({ project: PROJECT }, clientOf(fake));
  return { source, open: { id: 1, status: "factory" }, missing: 999, closed: 2 };
}

function makePlatform() {
  const fake = fakeGitlab({
    origin: ORIGIN,
    token: TOKEN,
    project: PROJECT,
    branches: { main: sha(1), "feature/x": sha(2) },
    pipelines: [{ id: 5, ref: "feature/x", sha: sha(2), jobs: [{ name: "test", status: "success" }] }],
  });
  made.push(fake);
  return { platform: createGitlabPlatform(clientOf(fake)), repo: PROJECT, head: "feature/x", base: "main", missing: 999, headCommit: sha(2), releaseTag: "v1.0.0" };
}

describe("work source contract against the fake GitLab", () => {
  for (const c of workSourceContract(makeSource)) it(c.name, () => c.run());
});

describe("code platform contract against the fake GitLab", () => {
  const cases = codePlatformContract(makePlatform);
  it("runs all 21 cases", () => {
    expect(cases).toHaveLength(21);
    expect(cases.map((c) => c.name)).toContain("publishes a draft, and latest answers it");
    expect(cases.map((c) => c.name)).toContain("uploads a file to a draft and removes it");
  });
  for (const c of cases) {
    it(c.name, async () => {
      await expect(c.run()).resolves.toBeUndefined();
    });
  }
});

describe("requests", () => {
  it("sent every request to the fake origin with the token and no redirects", () => {
    const all = made.flatMap((f) => f.requests);
    expect(all.length).toBeGreaterThan(20);
    expect(all.every((r) => r.url.startsWith(`${ORIGIN}/api/v4/`) && r.headers["private-token"] === TOKEN && r.redirect === "error")).toBe(true);
  });
  it("sent the writes of create and reopen", () => {
    const all = made.flatMap((f) => f.requests);
    expect(all.some((r) => r.method === "POST" && r.pathname.endsWith("/issues"))).toBe(true);
    expect(all.some((r) => r.method === "PUT" && (r.body as { state_event?: string }).state_event === "reopen")).toBe(true);
  });
});
