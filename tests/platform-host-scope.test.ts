import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, setRepoWorkspace } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { stepIsolated } from "../src/engine/isolation.js";
import { setLevel } from "../src/governance/autonomy-store.js";
import { limitingComponent, runAutonomyAtStart } from "../src/governance/run-autonomy.js";
import { placesOfName } from "../src/server/access-scope.js";
import { findScopedRepo, findScopedRunRepo } from "../src/server/workspace-scope.js";
import { workspaceForJob } from "../src/workspaces/index.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";
import { fakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const HOST = "gitlab.example.com";
const ann = { id: ANN, role: "user" as const };
const OK = { ownerOk: () => true };
const hostedConfig = ConfigSchema.parse({
  protected_branches: [],
  code_platform: { repositories: { "acme/app": "gitlab" } },
  code_platform_hosts: [{ platform: "gitlab", host: HOST }],
});
const githubConfig = ConfigSchema.parse({ protected_branches: [] });

let home: string;
let saved: string | undefined;
let kc: ReturnType<typeof fakeKeychain>;
beforeEach(() => {
  kc = fakeKeychain();
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "platform-host-scope-"));
  process.env.FACTORY_HOME = home;
  supplyWorkspaces({
    owner: "test",
    plugin: "test",
    store: { list: () => [{ id: "team-a", name: "A", members: [ANN] }, { id: "team-b", name: "B", members: [] }] },
    report: () => {},
  });
});
afterEach(() => {
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
  kc.remove();
});

const github = (owner = ANN) => addRepo(owner, { url: "https://github.com/acme/app", method: "https-token", username: "ann", token: "fake-namesake-token-1" }, OK);
const platform = (owner = ANN) => addRepo(owner, { url: `https://${HOST}/acme/app`, method: "https-token", username: "ann", token: "fake-platform-token-1" }, OK);
const inTeam = (id: string, workspace: string) => setRepoWorkspace(id, { workspace }, () => true);

describe("findScopedRunRepo", () => {
  it("finds the record on the platform host, and only on a hosted config", () => {
    const rec = platform();
    inTeam(rec.id, "team-a");
    expect(findScopedRunRepo(ann, "acme/app", hostedConfig, "unchecked")?.id).toBe(rec.id);
    expect(findScopedRunRepo(ann, "acme/app", githubConfig, "unchecked")).toBeUndefined();
  });

  it("does not find a record in a workspace the user is not in", () => {
    const rec = platform();
    inTeam(rec.id, "team-b");
    expect(findScopedRunRepo(ann, "acme/app", hostedConfig, "unchecked")).toBeUndefined();
    inTeam(rec.id, "team-a");
    expect(findScopedRunRepo(ann, "acme/app", hostedConfig, "unchecked")?.id).toBe(rec.id);
  });

  it("takes a github.com namesake only on a GitHub config", () => {
    const rec = github();
    inTeam(rec.id, "team-a");
    expect(findScopedRunRepo(ann, "acme/app", hostedConfig, "unchecked")).toBeUndefined();
    expect(findScopedRunRepo(ann, "acme/app", githubConfig, "unchecked")?.id).toBe(rec.id);
    expect(findScopedRepo(ann, "acme/app", "unchecked")?.id).toBe(rec.id);
  });
});

describe("a github.com namesake next to the platform record", () => {
  it.each([["github first"], ["platform first"]])("placesOfName uses the platform record (%s)", (order) => {
    let gh;
    let pl;
    if (order === "github first") {
      gh = github();
      pl = platform();
    } else {
      pl = platform();
      gh = github();
    }
    inTeam(gh.id, "team-a");
    inTeam(pl.id, "team-b");
    expect(placesOfName("acme/app", ANN, undefined, HOST)).toEqual([{ workspace: "team-b", repo: pl.id }]);
    expect(placesOfName("acme/app", ANN)).toEqual([{ workspace: order === "github first" ? "team-a" : "team-b", repo: order === "github first" ? gh.id : pl.id }]);
  });

  it("workspaceForJob gives the platform record's workspace with the host, the namesake's without", () => {
    const gh = github();
    const pl = platform();
    inTeam(gh.id, "team-a");
    inTeam(pl.id, "team-b");
    expect(workspaceForJob({ githubRepo: "acme/app", owner: ANN, host: HOST })).toBe("team-b");
    expect(workspaceForJob({ githubRepo: "acme/app", owner: ANN })).toBe("team-a");
    expect(workspaceForJob({ githubRepo: "acme/app", owner: ANN, host: "other.example.com" })).toBe("default");
  });

  it("the autonomy level comes from the platform record with the host, and from the namesake without", () => {
    const gh = github();
    const pl = platform();
    setLevel("repos", gh.id, "observe", "system:test");
    setLevel("repos", pl.id, "plan-only", "system:test");
    const flow = "some-flow";
    expect(runAutonomyAtStart({ githubRepo: "acme/app", flow, host: HOST }).autonomy.repository).toBe("plan-only");
    expect(runAutonomyAtStart({ githubRepo: "acme/app", flow }).autonomy.repository).toBe("observe");
    const run = { flow, vars: { github_repo: "acme/app" } };
    expect(limitingComponent(run, HOST)).toMatchObject({ kind: "repos", id: pl.id, level: "plan-only" });
    expect(limitingComponent(run)).toMatchObject({ kind: "repos", id: gh.id, level: "observe" });
  });
});

describe("stepIsolated", () => {
  it("is true on a platform repository whatever a github.com namesake of an admin holds", async () => {
    const admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
    addRepo(admin.id, { url: "https://github.com/acme/app", method: "none" }, OK);
    expect(stepIsolated(admin.id, "acme/app")).toBe(false);
    expect(stepIsolated(admin.id, "acme/app", undefined, githubConfig)).toBe(false);
    expect(stepIsolated(admin.id, "acme/app", undefined, hostedConfig)).toBe(true);
    expect(stepIsolated(undefined, "acme/app", undefined, hostedConfig)).toBe(true);
  });
});
